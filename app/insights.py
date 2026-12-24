"""
Lettura in SOLA LETTURA dello stato reale: chi puo' davvero entrare in una
cartella, chi e' collegato adesso, dove disco e database non coincidono.

Il resto dell'app registra nel DB cio' che l'amministratore ha DECISO. Qui si
guarda cio' che c'e' davvero sul disco (getfacl) e lo si confronta: le due cose
possono divergere, ad esempio se una ACL viene cambiata via SSH, se un altro
container scrive nella stessa cartella con un idmap diverso, o se un permesso
ricorsivo sul genitore copre quello di una sottocartella.

Nessuna funzione di questo modulo modifica ACL, utenti o database.
"""
import json
import os
import pwd
import subprocess
from pathlib import Path
from typing import Optional

from . import acl_manager
from .config import ROOT_PATH
from .database import db_cursor

# (uid_t)-1: cosi' il kernel mostra una voce ACL il cui UID non e' mappabile
# nel container. Finche' resta li', ogni setfacl -m su quella cartella fallisce.
UNMAPPED_ID = 4294967295


# --------------------------------------------------------------------------
# ACL
# --------------------------------------------------------------------------
def parse_getfacl(text: str) -> dict:
    """Interpreta l'output di 'getfacl -n' per UN percorso (solo ACL di
    accesso, le righe 'default:' non decidono chi entra)."""
    acl = {"owner": None, "group": None, "user_obj": "---", "group_obj": "---",
           "other": "---", "mask": None, "users": {}, "groups": {}}
    for raw in text.splitlines():
        line = raw.strip()
        if line.startswith("# owner:"):
            acl["owner"] = int(line.split(":", 1)[1])
        elif line.startswith("# group:"):
            acl["group"] = int(line.split(":", 1)[1])
        if not line or line.startswith("#") or line.startswith("default:"):
            continue
        parts = line.split("\t")[0].split("#")[0].strip().split(":")
        if len(parts) != 3:
            continue
        tag, qualifier, perm = parts
        if tag == "user":
            if qualifier:
                acl["users"][int(qualifier)] = perm
            else:
                acl["user_obj"] = perm
        elif tag == "group":
            if qualifier:
                acl["groups"][int(qualifier)] = perm
            else:
                acl["group_obj"] = perm
        elif tag == "mask":
            acl["mask"] = perm
        elif tag == "other":
            acl["other"] = perm
    return acl


def read_acl(target: Path) -> dict:
    try:
        result = subprocess.run(
            ["getfacl", "-n", "-p", "--", str(target)],
            capture_output=True, text=True, timeout=10,
        )
    except (FileNotFoundError, subprocess.TimeoutExpired) as exc:
        raise acl_manager.AclError(f"getfacl non disponibile: {exc}")
    if result.returncode != 0:
        raise acl_manager.AclError(f"Lettura ACL fallita: {result.stderr.strip()}")
    return parse_getfacl(result.stdout)


def _bits(perm: str) -> set:
    return {c for c in perm if c in "rwx"}


def effective_bits(acl: dict, uid: int, gids: set) -> set:
    """Permessi effettivi con lo stesso ordine di valutazione del kernel:
    proprietario, voce nominale, gruppi, altri. La prima classe che
    corrisponde decide, e la mask limita voci nominali e gruppi."""
    if uid == acl["owner"]:
        return _bits(acl["user_obj"])
    mask = _bits(acl["mask"]) if acl["mask"] is not None else {"r", "w", "x"}
    if uid in acl["users"]:
        return _bits(acl["users"][uid]) & mask
    matching = [p for g, p in acl["groups"].items() if g in gids]
    if acl["group"] in gids:
        matching.append(acl["group_obj"])
    if matching:
        # Il kernel non unisce i gruppi, ma ne basta uno che conceda il
        # permesso richiesto: per un elenco leggibile l'unione e' equivalente.
        return set().union(*(_bits(p) for p in matching)) & mask
    return _bits(acl["other"])


def _access(bits: set) -> dict:
    # Su una cartella senza 'x' non si entra: gli altri bit non contano.
    enter = "x" in bits
    return {"read": enter and "r" in bits, "write": enter and "w" in bits}


def _app_users() -> list:
    with db_cursor() as cur:
        cur.execute("SELECT username, suspended FROM users ORDER BY username")
        rows = [dict(r) for r in cur.fetchall()]
    users = []
    for row in rows:
        try:
            entry = pwd.getpwnam(row["username"])
            uid, gids = entry.pw_uid, set(os.getgrouplist(row["username"], entry.pw_gid))
        except KeyError:
            uid, gids = None, set()
        users.append({"username": row["username"], "suspended": bool(row["suspended"]),
                      "uid": uid, "gids": gids})
    return users


def _ancestor_acls(relpath: str) -> list:
    """ACL di tutte le cartelle da attraversare per arrivare a relpath,
    radice della condivisione compresa, relpath esclusa."""
    parts = relpath.split("/") if relpath else []
    result = []
    for i in range(len(parts)):
        rel = "/".join(parts[:i])
        result.append((rel, read_acl(acl_manager.abs_path(rel))))
    return result


def _compare(user: dict, relpath: str, acl: dict, ancestors: list) -> dict:
    perm = acl_manager.get_effective_permission(user["username"], relpath)
    if user["suspended"]:
        expected = {"read": False, "write": False}
    else:
        expected = {"read": perm["read"], "write": perm["write"] or perm["delete"]}

    if user["uid"] is None:
        actual, blocked_at = {"read": False, "write": False}, None
    else:
        actual = _access(effective_bits(acl, user["uid"], user["gids"]))
        blocked_at = next(
            (rel for rel, anc in ancestors
             if "x" not in effective_bits(anc, user["uid"], user["gids"])), None)

    return {
        "username": user["username"],
        "uid": user["uid"],
        "suspended": user["suspended"],
        "expected": expected,
        "actual": actual,
        "inherited_from": perm["inherited_from"],
        "is_owner": user["uid"] is not None and user["uid"] == acl["owner"],
        "matches": expected == actual,
        # Cartella superiore che non si puo' attraversare: il permesso c'e',
        # ma navigando dalla radice della condivisione non ci si arriva.
        "blocked_at": blocked_at if any(actual.values()) else None,
    }


def _name_of(uid: int) -> Optional[str]:
    try:
        return pwd.getpwuid(uid).pw_name
    except (KeyError, OverflowError):
        return None


def folder_access(relpath: str) -> dict:
    """Chi puo' entrare in una cartella, letto dal disco."""
    safe = acl_manager.sanitize_relpath(relpath)
    target = acl_manager.abs_path(safe)
    if not target.is_dir():
        raise acl_manager.AclError("La cartella non esiste piu'.")
    acl = read_acl(target)
    users = _app_users()
    ancestors = _ancestor_acls(safe)
    known = {u["uid"] for u in users}

    foreign = []
    for uid, perm in acl["users"].items():
        if uid in known:
            continue
        name = None if uid == UNMAPPED_ID else _name_of(uid)
        kind = "unmapped" if uid == UNMAPPED_ID else ("system" if name else "orphan")
        foreign.append({"uid": uid, "name": name, "perm": perm, "kind": kind})

    return {
        "path": safe,
        "users": [_compare(u, safe, acl, ancestors) for u in users],
        "foreign": foreign,
        "everyone": _access(_bits(acl["other"])),
    }


def folder_matrix() -> dict:
    """Utenti x cartelle di primo livello, con i permessi reali."""
    users = _app_users()
    ancestors = [("", read_acl(acl_manager.abs_path("")))]
    folders = []
    for child in acl_manager.list_children(""):
        try:
            acl = read_acl(acl_manager.abs_path(child["path"]))
        except acl_manager.AclError as exc:
            folders.append({"name": child["name"], "path": child["path"], "error": str(exc)})
            continue
        cells = {}
        for user in users:
            row = _compare(user, child["path"], acl, ancestors)
            cells[user["username"]] = {**row["actual"], "matches": row["matches"]}
        folders.append({
            "name": child["name"], "path": child["path"], "cells": cells,
            "unmapped": UNMAPPED_ID in acl["users"],
        })
    return {
        "users": [{"username": u["username"], "suspended": u["suspended"]} for u in users],
        "folders": folders,
    }


def check_assignments() -> dict:
    """Confronta ogni assegnazione esplicita salvata nel DB con il disco."""
    with db_cursor() as cur:
        cur.execute("SELECT username, path FROM permissions ORDER BY path, username")
        rows = [dict(r) for r in cur.fetchall()]
    users = {u["username"]: u for u in _app_users()}
    acls, problems, checked = {}, [], 0
    for row in rows:
        user = users.get(row["username"])
        if user is None:
            continue
        path = row["path"]
        if path not in acls:
            try:
                target = acl_manager.abs_path(path)
                acls[path] = read_acl(target) if target.is_dir() else None
                if acls[path] and UNMAPPED_ID in acls[path]["users"]:
                    problems.append({"kind": "unmapped", "path": path})
            except acl_manager.AclError as exc:
                acls[path] = None
                problems.append({"kind": "error", "path": path, "detail": str(exc)})
            else:
                if acls[path] is None:
                    problems.append({"kind": "missing", "path": path})
        checked += 1
        if acls[path] is None:
            continue
        result = _compare(user, path, acls[path], [])
        if not result["matches"]:
            problems.append({"kind": "mismatch", "path": path, "username": user["username"],
                             "expected": result["expected"], "actual": result["actual"]})
    return {"checked": checked, "folders": len(acls), "problems": problems,
            "root": str(ROOT_PATH)}


# --------------------------------------------------------------------------
# Connessioni SMB
# --------------------------------------------------------------------------
def parse_smbstatus_json(text: str) -> list:
    data = json.loads(text)
    shares = {}
    for tcon in (data.get("tcons") or {}).values():
        shares.setdefault(tcon.get("session_id"), []).append(tcon)
    sessions = []
    for sid, s in (data.get("sessions") or {}).items():
        tcons = [t for t in shares.get(s.get("session_id", sid), []) if t.get("service") != "IPC$"]
        since = sorted(t["connected_at"] for t in tcons if t.get("connected_at"))
        sessions.append({
            "username": s.get("username"),
            "machine": s.get("remote_machine"),
            "protocol": s.get("session_dialect"),
            "encrypted": (s.get("encryption") or {}).get("degree", "none") != "none",
            "shares": sorted({t["service"] for t in tcons if t.get("service")}),
            "since": since[0] if since else None,
        })
    return sorted(sessions, key=lambda s: (s["username"] or "", s["machine"] or ""))


def parse_smbstatus_text(text: str) -> list:
    """Ripiego per versioni di smbstatus senza --json (prima della 4.17)."""
    sessions = []
    for line in text.splitlines():
        parts = line.split()
        if len(parts) >= 4 and parts[0].isdigit():
            sessions.append({"username": parts[1], "machine": parts[3], "protocol": None,
                             "encrypted": None, "shares": [], "since": None})
    return sessions


def list_sessions() -> dict:
    try:
        result = subprocess.run(["smbstatus", "--json"], capture_output=True, text=True, timeout=10)
        if result.returncode == 0:
            try:
                return {"available": True, "sessions": parse_smbstatus_json(result.stdout)}
            except ValueError:
                pass
        result = subprocess.run(["smbstatus", "-b"], capture_output=True, text=True, timeout=10)
    except (FileNotFoundError, subprocess.TimeoutExpired):
        return {"available": False, "sessions": []}
    return {"available": result.returncode == 0, "sessions": parse_smbstatus_text(result.stdout)}
