"""
Entry point FastAPI - Web App gestione utenti e permessi granulari Samba.

Avvio (dalla cartella radice del progetto, che contiene il pacchetto app/):
    uvicorn app.main:app --host 0.0.0.0 --port 8000
(vedi anche smb-user-manager.service per systemd, oppure Dockerfile/docker-compose.yml
per l'esecuzione containerizzata)
"""
import csv
import io
import re
import threading
import time
from datetime import datetime
from pathlib import Path
from typing import Optional

from fastapi import FastAPI, Request, Depends, HTTPException, Body
from fastapi.responses import RedirectResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates

from . import acl_manager
from . import insights
from . import samba_manager
from . import smbconf_manager
from .auth import (
    authenticate_admin, create_session, destroy_session, get_current_admin,
    change_admin_password, verify_password, hash_password,
)
from .config import (
    SESSION_COOKIE_NAME, SESSION_COOKIE_SECURE, EXPIRY_CHECK_INTERVAL_SECONDS, SAMBA_GROUP,
    SMB_SHARE_SECTION, DEFAULT_ADMIN_PASSWORD,
)
from .database import init_db, db_cursor, log_action

BASE_DIR = Path(__file__).resolve().parent.parent
STATIC_DIR = BASE_DIR / "static"
TEMPLATES_DIR = BASE_DIR / "templates"

app = FastAPI(title="Samba User & Permission Manager")
app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")
templates = Jinja2Templates(directory=str(TEMPLATES_DIR))

USERNAME_RE = re.compile(r"^[a-z][a-z0-9_-]{1,31}$")


# --------------------------------------------------------------------------
# Helpers di autenticazione
# --------------------------------------------------------------------------
def require_admin_api(request: Request) -> str:
    admin = get_current_admin(request)
    if not admin:
        raise HTTPException(status_code=401, detail="Sessione non valida, effettuare il login.")
    return admin


def set_session_cookie(response, token: str):
    response.set_cookie(
        key=SESSION_COOKIE_NAME,
        value=token,
        httponly=True,
        samesite="lax",
        secure=SESSION_COOKIE_SECURE,
        max_age=60 * 60 * 12,
    )


# --------------------------------------------------------------------------
# Startup
# --------------------------------------------------------------------------
@app.on_event("startup")
def on_startup():
    init_db()
    t = threading.Thread(target=_expiry_watcher_loop, daemon=True)
    t.start()


def _expiry_watcher_loop():
    while True:
        try:
            _check_expired_accounts()
        except Exception as exc:  # non deve mai far crashare il thread
            print(f"[expiry-watcher] errore: {exc}")
        time.sleep(EXPIRY_CHECK_INTERVAL_SECONDS)


def _suspend_user_full(username: str, actor: str, action: str, details: str = ""):
    """Sospensione completa e coerente in OGNI punto dell'app che sospende
    un utente (manuale dalla dashboard, oppure automatica per scadenza):
    1) blocca il login Samba/Unix, 2) toglie l'accesso EFFETTIVO sul
    filesystem (le assegnazioni restano salvate in DB, cosi' la matrice
    permessi non si perde e viene ripristinata automaticamente al resume),
    3) chiude a forza eventuali sessioni SMB gia' stabilite (altrimenti un
    client gia' connesso continuerebbe ad accedere ai file nonostante la
    sospensione dell'account)."""
    samba_manager.disable_samba_user(username)
    acl_manager.revoke_all_filesystem_acls_for_user(username)
    samba_manager.disconnect_user_sessions(username)
    with db_cursor(commit=True) as cur:
        cur.execute("UPDATE users SET suspended = 1 WHERE username = ?", (username,))
    log_action(actor, action, username, details)


def _check_expired_accounts():
    # expiry_date ha granularita' data+ora ("YYYY-MM-DDTHH:MM"): il confronto
    # lessicografico su stringhe in questo formato equivale al confronto
    # cronologico (ISO 8601 e' ordinabile come stringa).
    now = datetime.now().strftime("%Y-%m-%dT%H:%M")
    with db_cursor() as cur:
        cur.execute(
            "SELECT username FROM users WHERE expiry_date IS NOT NULL AND expiry_date <= ? AND suspended = 0",
            (now,),
        )
        expired = [r["username"] for r in cur.fetchall()]
    for username in expired:
        try:
            _suspend_user_full(username, "system", "auto-suspend-expired", "Account scaduto: sospeso automaticamente")
        except Exception as exc:
            print(f"[expiry-watcher] impossibile sospendere {username}: {exc}")


# --------------------------------------------------------------------------
# Pagine HTML
# --------------------------------------------------------------------------
@app.get("/")
def root(request: Request):
    if get_current_admin(request):
        return RedirectResponse("/dashboard")
    return RedirectResponse("/login")


@app.get("/login")
def login_page(request: Request):
    if get_current_admin(request):
        return RedirectResponse("/dashboard")
    return templates.TemplateResponse("login.html", {"request": request})


def _admin_page(request: Request, template: str, page: str, **context):
    """Pagina riservata: rimanda al login se la sessione non e' valida."""
    admin = get_current_admin(request)
    if not admin:
        return RedirectResponse("/login")
    return templates.TemplateResponse(
        template,
        {"request": request, "admin": admin, "page": page, "share": SMB_SHARE_SECTION, **context},
    )


@app.get("/dashboard")
def dashboard_page(request: Request):
    return _admin_page(request, "dashboard.html", "users")


@app.get("/permissions/{username}")
def permissions_page(request: Request, username: str):
    return _admin_page(request, "permissions.html", "users", username=username)


@app.get("/folders")
def folders_page(request: Request):
    return _admin_page(request, "folders.html", "folders")


@app.get("/sessions")
def sessions_page(request: Request):
    return _admin_page(request, "sessions.html", "sessions")


@app.get("/activity")
def activity_page(request: Request):
    return _admin_page(request, "activity.html", "activity")


@app.get("/system")
def system_page(request: Request):
    return _admin_page(request, "system.html", "system")


# --------------------------------------------------------------------------
# API - Autenticazione
# --------------------------------------------------------------------------
# Freno ai tentativi a raffica: dopo LOGIN_MAX_FAILURES errori dallo stesso
# indirizzo si aspetta che escano dalla finestra. In memoria: un riavvio azzera.
LOGIN_MAX_FAILURES = 8
LOGIN_WINDOW_SECONDS = 300
_login_failures = {}
_login_lock = threading.Lock()


def _recent_failures(client: str) -> list:
    limit = time.monotonic() - LOGIN_WINDOW_SECONDS
    for key in [k for k, v in _login_failures.items() if v[-1] <= limit]:
        del _login_failures[key]
    return [t for t in _login_failures.get(client, []) if t > limit]


@app.post("/api/login")
def api_login(request: Request, payload: dict = Body(...)):
    client = request.client.host if request.client else "?"
    with _login_lock:
        if len(_recent_failures(client)) >= LOGIN_MAX_FAILURES:
            raise HTTPException(429, "Troppi tentativi falliti. Riprova tra qualche minuto.")
    username = (payload.get("username") or "").strip()
    password = payload.get("password") or ""
    if not username or not password:
        raise HTTPException(400, "Credenziali mancanti.")
    if not authenticate_admin(username, password):
        with _login_lock:
            _login_failures[client] = _recent_failures(client) + [time.monotonic()]
        raise HTTPException(401, "Username o password errati.")
    with _login_lock:
        _login_failures.pop(client, None)
    token = create_session(username)
    resp = JSONResponse({"ok": True})
    set_session_cookie(resp, token)
    log_action(username, "login", username)
    return resp


@app.post("/api/logout")
def api_logout(request: Request):
    token = request.cookies.get(SESSION_COOKIE_NAME)
    if token:
        destroy_session(token)
    resp = JSONResponse({"ok": True})
    resp.delete_cookie(SESSION_COOKIE_NAME)
    return resp


@app.post("/api/admin/change-password")
def api_change_admin_password(payload: dict = Body(...), admin: str = Depends(require_admin_api)):
    current = payload.get("current_password") or ""
    new = payload.get("new_password") or ""
    with db_cursor() as cur:
        cur.execute("SELECT password_hash FROM admins WHERE username = ?", (admin,))
        row = cur.fetchone()
    if not row or not verify_password(current, row["password_hash"]):
        raise HTTPException(400, "Password attuale errata.")
    if len(new) < 8:
        raise HTTPException(400, "La nuova password deve avere almeno 8 caratteri.")
    change_admin_password(admin, new)
    log_action(admin, "change-own-password", admin)
    return {"ok": True}


# --------------------------------------------------------------------------
# API - Gestione utenti
# --------------------------------------------------------------------------
@app.get("/api/users")
def api_list_users(admin: str = Depends(require_admin_api)):
    with db_cursor() as cur:
        cur.execute("SELECT username, created_at, expiry_date, suspended, notes FROM users ORDER BY username")
        rows = [dict(r) for r in cur.fetchall()]
        cur.execute("SELECT username, COUNT(*) AS n FROM permissions GROUP BY username")
        grants = {r["username"]: r["n"] for r in cur.fetchall()}
    # expiry_date ha granularita' data+ora: confronto coerente con
    # _check_expired_accounts (stringhe ISO 8601, ordinabili lessicograficamente).
    now = datetime.now().strftime("%Y-%m-%dT%H:%M")
    for r in rows:
        r["expired"] = bool(r["expiry_date"] and r["expiry_date"] <= now)
        r["uid"] = samba_manager.get_uid(r["username"])
        r["grants"] = grants.get(r["username"], 0)
    return {"users": rows}


@app.post("/api/users")
def api_create_user(payload: dict = Body(...), admin: str = Depends(require_admin_api)):
    username = (payload.get("username") or "").strip().lower()
    password = payload.get("password") or ""
    infinite = bool(payload.get("infinite"))
    expiry_date = None if infinite else (payload.get("expiry_date") or None)

    if not USERNAME_RE.match(username):
        raise HTTPException(400, "Username non valido (minuscolo, 2-32 caratteri, lettere/numeri/-/_).")
    if len(password) < 8:
        raise HTTPException(400, "La password deve avere almeno 8 caratteri.")
    if expiry_date:
        try:
            datetime.strptime(expiry_date, "%Y-%m-%dT%H:%M")
        except ValueError:
            raise HTTPException(400, "Formato data/ora di scadenza non valido (atteso: selettore data e ora).")

    with db_cursor() as cur:
        cur.execute("SELECT 1 FROM users WHERE username = ?", (username,))
        if cur.fetchone():
            raise HTTPException(409, "Utente gia' esistente.")

    try:
        samba_manager.create_linux_user(username)
        samba_manager.set_samba_password(username, password, new_user=True)
        if expiry_date:
            samba_manager.set_account_expiry(username, expiry_date)
    except samba_manager.SambaCommandError as exc:
        raise HTTPException(500, f"Errore di sistema durante la creazione utente: {exc}")

    with db_cursor(commit=True) as cur:
        cur.execute(
            "INSERT INTO users (username, expiry_date, suspended) VALUES (?, ?, 0)",
            (username, expiry_date),
        )
    log_action(admin, "create-user", username, f"expiry={expiry_date}")
    return {"ok": True, "username": username}


@app.post("/api/users/{username}/suspend")
def api_suspend_user(username: str, admin: str = Depends(require_admin_api)):
    _assert_user_exists(username)
    try:
        _suspend_user_full(username, admin, "suspend-user")
    except samba_manager.SambaCommandError as exc:
        raise HTTPException(500, str(exc))
    return {"ok": True}


@app.post("/api/users/{username}/resume")
def api_resume_user(username: str, admin: str = Depends(require_admin_api)):
    _assert_user_exists(username)
    try:
        samba_manager.enable_samba_user(username)
    except samba_manager.SambaCommandError as exc:
        raise HTTPException(500, str(exc))
    # Ripristina sul filesystem le assegnazioni granulari salvate in DB,
    # tolte dal disco (non dal DB) al momento della sospensione.
    acl_manager.restore_all_filesystem_acls_for_user(username)
    with db_cursor(commit=True) as cur:
        cur.execute("UPDATE users SET suspended = 0 WHERE username = ?", (username,))
    log_action(admin, "resume-user", username)
    return {"ok": True}


@app.post("/api/users/{username}/reset-password")
def api_reset_password(username: str, payload: dict = Body(...), admin: str = Depends(require_admin_api)):
    _assert_user_exists(username)
    new_password = payload.get("password") or ""
    if len(new_password) < 8:
        raise HTTPException(400, "La password deve avere almeno 8 caratteri.")
    try:
        samba_manager.reset_password(username, new_password)
    except samba_manager.SambaCommandError as exc:
        raise HTTPException(500, str(exc))
    log_action(admin, "reset-password", username)
    return {"ok": True}


@app.post("/api/users/{username}/expiry")
def api_set_expiry(username: str, payload: dict = Body(...), admin: str = Depends(require_admin_api)):
    _assert_user_exists(username)
    infinite = bool(payload.get("infinite"))
    expiry_date = None if infinite else (payload.get("expiry_date") or None)
    if expiry_date:
        try:
            datetime.strptime(expiry_date, "%Y-%m-%dT%H:%M")
        except ValueError:
            raise HTTPException(400, "Formato data/ora di scadenza non valido (atteso: selettore data e ora).")
    try:
        samba_manager.set_account_expiry(username, expiry_date)
    except samba_manager.SambaCommandError as exc:
        raise HTTPException(500, str(exc))
    with db_cursor(commit=True) as cur:
        cur.execute("UPDATE users SET expiry_date = ? WHERE username = ?", (expiry_date, username))
    log_action(admin, "set-expiry", username, f"expiry={expiry_date}")
    return {"ok": True}


@app.post("/api/users/{username}/notes")
def api_set_notes(username: str, payload: dict = Body(...), admin: str = Depends(require_admin_api)):
    _assert_user_exists(username)
    notes = str(payload.get("notes") or "").strip()
    if len(notes) > 200:
        raise HTTPException(400, "La nota puo' avere al massimo 200 caratteri.")
    with db_cursor(commit=True) as cur:
        cur.execute("UPDATE users SET notes = ? WHERE username = ?", (notes or None, username))
    log_action(admin, "set-notes", username)
    return {"ok": True}


@app.post("/api/users/{username}/clone")
def api_clone_user(username: str, payload: dict = Body(...), admin: str = Depends(require_admin_api)):
    """Crea un nuovo utente con username/password/scadenza indicati e gli
    copia TUTTE le assegnazioni esplicite (ACL reali + righe DB, comprese
    modalita' ricorsivo/solo-qui) dell'utente sorgente."""
    _assert_user_exists(username)
    new_username = (payload.get("new_username") or "").strip().lower()
    password = payload.get("password") or ""
    infinite = bool(payload.get("infinite"))
    expiry_date = None if infinite else (payload.get("expiry_date") or None)

    if not USERNAME_RE.match(new_username):
        raise HTTPException(400, "Username non valido (minuscolo, 2-32 caratteri, lettere/numeri/-/_).")
    if len(password) < 8:
        raise HTTPException(400, "La password deve avere almeno 8 caratteri.")
    if expiry_date:
        try:
            datetime.strptime(expiry_date, "%Y-%m-%dT%H:%M")
        except ValueError:
            raise HTTPException(400, "Formato data/ora di scadenza non valido (atteso: selettore data e ora).")

    with db_cursor() as cur:
        cur.execute("SELECT 1 FROM users WHERE username = ?", (new_username,))
        if cur.fetchone():
            raise HTTPException(409, "Utente gia' esistente.")

    try:
        samba_manager.create_linux_user(new_username)
        samba_manager.set_samba_password(new_username, password, new_user=True)
        if expiry_date:
            samba_manager.set_account_expiry(new_username, expiry_date)
    except samba_manager.SambaCommandError as exc:
        raise HTTPException(500, f"Errore di sistema durante la creazione utente: {exc}")

    with db_cursor(commit=True) as cur:
        cur.execute(
            "INSERT INTO users (username, expiry_date, suspended) VALUES (?, ?, 0)",
            (new_username, expiry_date),
        )

    copied = acl_manager.clone_permissions(username, new_username)

    log_action(admin, "clone-user", new_username, f"da={username} expiry={expiry_date} permessi_copiati={copied}")
    return {"ok": True, "username": new_username, "copied_permissions": copied}


@app.delete("/api/users/{username}")
def api_delete_user(username: str, admin: str = Depends(require_admin_api)):
    _assert_user_exists(username)
    # Chiude subito eventuali connessioni SMB gia' stabilite: altrimenti un
    # client gia' connesso continuerebbe a operare sui file anche dopo che
    # l'utente e' stato eliminato da Samba/Linux.
    samba_manager.disconnect_user_sessions(username)
    # IMPORTANTE: le ACL vanno rimosse PRIMA di eliminare l'utente Linux.
    # 'setfacl -x u:username' deve risolvere lo username in un UID (via
    # getpwnam): se l'utente e' gia' stato cancellato (deluser), la voce
    # 'u:username:...' non risolve piu' a nulla e setfacl fallisce in
    # silenzio, lasciando sul disco la vecchia ACL legata al vecchio UID
    # numerico. Se in futuro si ricrea un utente con lo stesso username e
    # Linux gli riassegna lo stesso UID (molto comune, e' il primo libero),
    # quella vecchia ACL "torna valida" e il nuovo utente eredita permessi
    # mai assegnati nel DB. Rimuovendo le ACL PRIMA della cancellazione
    # dell'account, setfacl risolve ancora correttamente lo username.
    acl_manager.remove_all_permissions_for_user(username)
    try:
        samba_manager.delete_user_completely(username)
    except Exception as exc:
        pass  # procede comunque con la pulizia lato DB
    with db_cursor(commit=True) as cur:
        cur.execute("DELETE FROM users WHERE username = ?", (username,))
    log_action(admin, "delete-user", username)
    return {"ok": True}


def _assert_user_exists(username: str):
    with db_cursor() as cur:
        cur.execute("SELECT 1 FROM users WHERE username = ?", (username,))
        if not cur.fetchone():
            raise HTTPException(404, "Utente non trovato.")


# --------------------------------------------------------------------------
# API - Albero cartelle (scansione dinamica) e permessi ACL
# --------------------------------------------------------------------------
@app.get("/api/tree")
def api_tree(path: str = "", user: str = "", admin: str = Depends(require_admin_api)):
    """Con 'user' ogni cartella riporta anche il permesso assegnato a
    quell'utente, cosi' l'albero mostra subito dove puo' entrare."""
    try:
        children = acl_manager.list_children(path)
    except acl_manager.AclError as exc:
        raise HTTPException(400, str(exc))
    if user:
        _assert_user_exists(user)
        for child in children:
            child["perm"] = acl_manager.get_effective_permission(user, child["path"])
    return {"path": path, "children": children}


@app.get("/api/tree/descendants")
def api_tree_descendants(path: str = "", admin: str = Depends(require_admin_api)):
    """Usato dalla UI per 'Seleziona tutte le sottocartelle': ritorna in un
    colpo solo tutti i percorsi ricorsivi sotto 'path', senza dover espandere
    manualmente ogni nodo dell'albero lazy-loaded."""
    try:
        descendants = acl_manager.list_all_descendants(path)
    except acl_manager.AclError as exc:
        raise HTTPException(400, str(exc))
    return {"path": path, "descendants": descendants}


@app.get("/api/permissions/{username}")
def api_get_permission(username: str, path: str = "", admin: str = Depends(require_admin_api)):
    _assert_user_exists(username)
    perm = acl_manager.get_effective_permission(username, path)
    return perm


@app.get("/api/permissions/{username}/all")
def api_get_all_permissions(username: str, admin: str = Depends(require_admin_api)):
    _assert_user_exists(username)
    return {"assignments": acl_manager.list_all_permissions_for_user(username)}


@app.post("/api/permissions/{username}/reset-inherit")
def api_reset_inherit_permission(username: str, payload: dict = Body(...), admin: str = Depends(require_admin_api)):
    """Elimina l'assegnazione esplicita su un percorso specifico (torna a
    ereditare da una cartella antenata), a differenza di un'assegnazione
    esplicita "0 permessi" impostata tramite l'endpoint normale con tutte
    le checkbox spente."""
    _assert_user_exists(username)
    path = payload.get("path", "")
    recursive = payload.get("recursive", True)
    result = acl_manager.remove_permissions(username, path, recursive=recursive)
    log_action(admin, "reset-inherit-permission", username, f"path={path} recursive={recursive}")
    return result


@app.post("/api/permissions/{username}/revoke-all")
def api_revoke_all_permissions(username: str, admin: str = Depends(require_admin_api)):
    """Revoca TUTTE le assegnazioni esplicite dell'utente su qualunque
    cartella/sottocartella (ACL sul filesystem + righe nel DB), senza
    toccare l'account Samba/Linux (a differenza dell'eliminazione utente)."""
    _assert_user_exists(username)
    acl_manager.remove_all_permissions_for_user(username)
    log_action(admin, "revoke-all-permissions", username)
    return {"ok": True}


@app.post("/api/permissions/{username}")
def api_set_permission(username: str, payload: dict = Body(...), admin: str = Depends(require_admin_api)):
    _assert_user_exists(username)
    path = payload.get("path", "")
    read = bool(payload.get("read"))
    write = bool(payload.get("write"))
    delete = bool(payload.get("delete"))
    recursive = payload.get("recursive", True)
    try:
        result = acl_manager.apply_permissions(username, path, read, write, delete, recursive=recursive)
    except acl_manager.AclError as exc:
        raise HTTPException(400, str(exc))
    log_action(admin, "set-permission", username, f"path={path} r={read} w={write} d={delete} recursive={recursive}")
    return result


# --------------------------------------------------------------------------
# API - Stato reale: accessi letti dal disco e connessioni SMB
# --------------------------------------------------------------------------
@app.get("/api/folders/matrix")
def api_folder_matrix(admin: str = Depends(require_admin_api)):
    try:
        return insights.folder_matrix()
    except acl_manager.AclError as exc:
        raise HTTPException(400, str(exc))


@app.get("/api/folders/access")
def api_folder_access(path: str = "", admin: str = Depends(require_admin_api)):
    try:
        return insights.folder_access(path)
    except acl_manager.AclError as exc:
        raise HTTPException(400, str(exc))


@app.get("/api/system/acl-check")
def api_acl_check(admin: str = Depends(require_admin_api)):
    return insights.check_assignments()


@app.get("/api/sessions")
def api_sessions(admin: str = Depends(require_admin_api)):
    return insights.list_sessions()


@app.post("/api/sessions/{username}/disconnect")
def api_disconnect(username: str, admin: str = Depends(require_admin_api)):
    _assert_user_exists(username)
    samba_manager.disconnect_user_sessions(username)
    log_action(admin, "disconnect-user", username)
    return {"ok": True}


@app.get("/api/system/default-password")
def api_default_password(admin: str = Depends(require_admin_api)):
    """True se l'amministratore collegato usa ancora la password iniziale,
    che e' pubblica nella documentazione del progetto."""
    with db_cursor() as cur:
        cur.execute("SELECT password_hash FROM admins WHERE username = ?", (admin,))
        row = cur.fetchone()
    candidates = {DEFAULT_ADMIN_PASSWORD, "ChangeMe123!"}
    return {"in_use": bool(row) and any(verify_password(p, row["password_hash"]) for p in candidates)}


# --------------------------------------------------------------------------
# API - Configurazione Samba (fix force user / valid users)
# --------------------------------------------------------------------------
@app.get("/api/system/smbconf-status")
def api_smbconf_status(admin: str = Depends(require_admin_api)):
    status = smbconf_manager.get_current_status()
    status["zfs_warning"] = acl_manager.check_zfs_acl_support()
    status["samba_group"] = SAMBA_GROUP
    return status


@app.post("/api/system/patch-smbconf")
def api_patch_smbconf(admin: str = Depends(require_admin_api)):
    try:
        result = smbconf_manager.patch_smb_conf()
    except smbconf_manager.SmbConfError as exc:
        raise HTTPException(500, str(exc))
    log_action(admin, "patch-smbconf", "smb.conf", str(result))
    return {"ok": True, **result}


# --------------------------------------------------------------------------
# API - Audit log
# --------------------------------------------------------------------------
def _audit_rows(limit: int, q: str) -> list:
    # LIKE con ESCAPE: '%' e '_' digitati nella ricerca valgono come testo.
    escaped = q.strip().replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    like = f"%{escaped}%"
    with db_cursor() as cur:
        cur.execute(
            """SELECT timestamp, admin_username, action, target, details FROM audit_log
               WHERE target LIKE ? ESCAPE '\\' OR details LIKE ? ESCAPE '\\'
                  OR action LIKE ? ESCAPE '\\' OR admin_username LIKE ? ESCAPE '\\'
               ORDER BY id DESC LIMIT ?""",
            (like, like, like, like, limit),
        )
        return [dict(r) for r in cur.fetchall()]


@app.get("/api/audit")
def api_audit(limit: int = 20, q: str = "", admin: str = Depends(require_admin_api)):
    return {"entries": _audit_rows(max(1, min(limit, 1000)), q)}


def _csv_cell(value) -> str:
    """Un nome di cartella che inizia con '=' o '+' verrebbe eseguito come
    formula dal foglio di calcolo: l'apostrofo lo rende testo."""
    text = "" if value is None else str(value)
    return "'" + text if text[:1] in ("=", "+", "-", "@", "\t", "\r") else text


@app.get("/api/audit.csv")
def api_audit_csv(q: str = "", admin: str = Depends(require_admin_api)):
    out = io.StringIO()
    writer = csv.writer(out, delimiter=";")
    writer.writerow(["data", "amministratore", "azione", "utente", "dettagli"])
    for row in _audit_rows(100000, q):
        writer.writerow([_csv_cell(v) for v in row.values()])
    # BOM: senza, Excel legge male le lettere accentate.
    return Response(
        "\ufeff" + out.getvalue(),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": 'attachment; filename="registro-samba.csv"'},
    )
