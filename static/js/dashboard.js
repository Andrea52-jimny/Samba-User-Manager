/* Pagina Utenti: elenco, ricerca, creazione, scadenze, sospensione. */

const SOON_DAYS = 7;
let users = [];
let online = new Set();
let filter = "all";
let target = null;       // utente su cui agisce la finestra aperta
let resumeAfter = false; // riattiva l'utente dopo aver salvato la scadenza

/* ---------- Password e scadenze ---------- */
function randomPassword() {
  // 56 caratteri senza quelli ambigui (0/O, 1/l/I). Si scartano i valori
  // oltre l'ultimo multiplo intero, altrimenti alcune lettere uscirebbero di piu'.
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
  const limit = 256 - (256 % chars.length);
  let out = "";
  while (out.length < 16) {
    for (const byte of crypto.getRandomValues(new Uint8Array(32))) {
      if (byte < limit && out.length < 16) out += chars[byte % chars.length];
    }
  }
  return out.replace(/(.{4})(?=.)/g, "$1-");
}

// Formato di <input type="datetime-local">: ora locale, "YYYY-MM-DDTHH:MM".
function toLocalInput(date) {
  const d = new Date(date);
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().slice(0, 16);
}
function inDays(n) { const d = new Date(); d.setDate(d.getDate() + n); return d; }
function daysLeft(u) { return u.expiry_date ? (new Date(u.expiry_date) - Date.now()) / 86400000 : Infinity; }
function isSoon(u) { return !u.suspended && !u.expired && daysLeft(u) <= SOON_DAYS; }

function setExpiryFields(id, value) {
  $(`#${id}-infinite`).checked = !value;
  $(`#${id}-when`).hidden = !value;
  $(`#${id}-date`).value = value || toLocalInput(inDays(30));
}
function readExpiry(id) {
  if ($(`#${id}-infinite`).checked) return { infinite: true, expiry_date: null };
  const value = $(`#${id}-date`).value;
  if (!value) throw new Error("Scegli data e ora di scadenza.");
  if (new Date(value) <= new Date()) throw new Error("La scadenza è già passata: scegli una data futura.");
  return { infinite: false, expiry_date: value };
}

/* ---------- Elenco ---------- */
const FILTERS = {
  all: ["Tutti", () => true],
  active: ["Attivi", u => !u.suspended && !u.expired],
  soon: ["In scadenza", isSoon],
  off: ["Sospesi", u => u.suspended || u.expired],
};

function statusChip(u) {
  if (u.expired) return `<span class="st warn">Scaduto</span>`;
  if (u.suspended) return `<span class="st off">Sospeso</span>`;
  return `<span class="st ok">Attivo</span>`;
}

function expiryCell(u) {
  if (!u.expiry_date) return `<div class="u-exp muted">Senza scadenza</div>`;
  const left = daysLeft(u);
  const hint = left <= 0 ? "" : left < 1 ? "meno di un giorno" : `tra ${plural(Math.floor(left), "giorno", "giorni")}`;
  return `<div class="u-exp${isSoon(u) ? " is-warn" : ""}">${formatDateTime(u.expiry_date)}${hint ? `<small>${hint}</small>` : ""}</div>`;
}

function userRow(u) {
  const name = esc(u.username), url = `/permissions/${encodeURIComponent(u.username)}`;
  return `<div class="u-row${u.suspended ? " is-off" : ""}" data-user="${name}">
    <div class="u-name"><a href="${url}">${name}</a>${online.has(u.username) ? `<i class="u-live" role="img" aria-label="Collegato adesso" title="Collegato adesso"></i>` : ""}${u.notes ? `<small>${esc(u.notes)}</small>` : ""}</div>
    <div>${statusChip(u)}</div>
    ${expiryCell(u)}
    <div class="u-n${u.grants ? "" : " muted"}">${u.grants || "Nessuna"}</div>
    <div class="u-uid">${u.uid == null ? `<span class="muted" title="Non esiste nel sistema">–</span>` : `<button type="button" class="uid" data-do="uid" title="Copia l'UID">${u.uid}</button>`}</div>
    <div class="u-act"><a class="btn btn-sm" href="${url}">Permessi</a>
      <details class="menu"><summary class="icon-btn" aria-label="Altre azioni per ${name}"><svg class="i"><use href="#i-more"/></svg></summary><div>
        <button type="button" data-do="toggle">${u.suspended ? "Riattiva" : "Sospendi"}</button>
        <button type="button" data-do="expiry">Cambia scadenza</button>
        <button type="button" data-do="reset">Cambia password</button>
        <button type="button" data-do="notes">${u.notes ? "Modifica nota" : "Aggiungi nota"}</button>
        <button type="button" data-do="clone">Copia in un nuovo utente</button>
        <button type="button" data-do="delete" class="danger">Elimina</button>
      </div></details></div>
  </div>`;
}

function render() {
  const active = users.filter(FILTERS.active[1]).length;
  $("#verdict").textContent = !users.length ? "Nessun utente"
    : active === users.length ? plural(active, "utente attivo", "utenti attivi")
    : `${plural(active, "utente attivo", "utenti attivi")} su ${users.length}`;

  $("#filters").innerHTML = Object.entries(FILTERS).map(([id, [label, test]]) =>
    `<button type="button" data-filter="${id}" aria-pressed="${id === filter}">${label} ${users.filter(test).length}</button>`).join("");

  const q = $("#search").value.trim().toLowerCase();
  const shown = users.filter(FILTERS[filter][1]).filter(u => !q || `${u.username} ${u.notes || ""}`.toLowerCase().includes(q));
  $("#users").innerHTML = shown.map(userRow).join("") || `<p class="empty">${users.length ? "Nessun utente corrisponde alla ricerca." : "Crea il primo utente, poi scegli in quali cartelle può entrare."}</p>`;
}

async function loadUsers() {
  try {
    const [list, live] = await Promise.all([apiGet("/api/users"), apiGet("/api/sessions").catch(() => ({ sessions: [] }))]);
    users = list.users;
    online = new Set(live.sessions.map(s => s.username));
    render();
  } catch (err) {
    if (!users.length) $("#users").innerHTML = `<p class="empty">${esc(err.message)}</p>`;
  }
}

/* Avvisi in cima: solo quello che richiede un intervento. */
async function loadIssues() {
  const [smb, pwd, acl] = await Promise.all(
    ["/api/system/smbconf-status", "/api/system/default-password", "/api/system/acl-check"].map(u => apiGet(u).catch(() => null)));
  const out = [];
  if (pwd && pwd.in_use) out.push(["is-crit", "/system#h-pwd", "Usi ancora la password iniziale"]);
  if (smb && smb.force_user_present) out.push(["is-crit", "/system#h-smb", "I permessi per utente non hanno effetto"]);
  if (smb && smb.zfs_warning) out.push(["is-crit", "/system#h-smb", "ZFS senza supporto ai permessi"]);
  if (acl && acl.problems.length) out.push(["", "/system#h-acl", plural(acl.problems.length, "permesso da controllare", "permessi da controllare")]);
  $("#issues").innerHTML = out.map(([cls, href, text]) => `<li class="${cls}"><a href="${href}">${text}</a></li>`).join("");
}

/* ---------- Finestre ---------- */
function openDialog(id, user) {
  target = user || null;
  const dialog = $(`#${id}-dialog`);
  dialog.querySelectorAll("[data-user]").forEach(el => { el.textContent = user ? user.username : ""; });
  const error = $(".form-error", dialog);
  if (error) error.hidden = true;
  dialog.showModal();
}

function onSubmit(id, action) {
  const dialog = $(`#${id}-dialog`), form = $("form", dialog), submit = $(".actions button:not([data-close])", form);
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const error = $(".form-error", dialog);
    error.hidden = true;
    submit.disabled = true;
    try {
      const after = await action();
      dialog.close();
      if (after) after();
      await loadUsers();
    } catch (err) {
      error.textContent = err.message;
      error.hidden = false;
    } finally {
      submit.disabled = false;
    }
  });
}
const userUrl = (u, action = "") => `/api/users/${encodeURIComponent(u.username)}${action}`;

function openCreate(source) {
  $("#create-title").textContent = source ? `Copia ${source.username}` : "Nuovo utente";
  $("#create-sub").textContent = source ? "Il nuovo utente avrà gli stessi permessi sulle cartelle." : "";
  $("#create-name").value = "";
  $("#create-password").value = randomPassword();
  setExpiryFields("create", null);
  openDialog("create", source);
}

function showCard(title, username, password) {
  $("#card-title").textContent = title;
  $("#card-text").textContent = `Windows: \\\\${location.hostname}\\${SHARE}\nMac e Linux: smb://${location.hostname}/${SHARE}\nUtente: ${username}\nPassword: ${password}`;
  $("#card-perms").href = `/permissions/${encodeURIComponent(username)}`;
  $("#card-dialog").showModal();
}

onSubmit("create", async () => {
  const username = $("#create-name").value.trim().toLowerCase(), password = $("#create-password").value;
  const expiry = readExpiry("create");
  if (target) {
    const res = await apiPost(userUrl(target, "/clone"), { new_username: username, password, ...expiry });
    return () => showCard(`${username} creato, con ${plural(res.copied_permissions, "permesso copiato", "permessi copiati")}`, username, password);
  }
  await apiPost("/api/users", { username, password, ...expiry });
  return () => showCard(`${username} creato`, username, password);
});

onSubmit("reset", async () => {
  const { username } = target, password = $("#reset-password").value;
  await apiPost(userUrl(target, "/reset-password"), { password });
  return () => showCard(`Password di ${username} cambiata`, username, password);
});

onSubmit("expiry", async () => {
  await apiPost(userUrl(target, "/expiry"), readExpiry("expiry"));
  if (resumeAfter) await apiPost(userUrl(target, "/resume"));
  toast(resumeAfter ? `${target.username} riattivato.` : `Scadenza di ${target.username} salvata.`);
});

onSubmit("notes", async () => {
  await apiPost(userUrl(target, "/notes"), { notes: $("#notes-text").value });
  toast("Nota salvata.");
});

onSubmit("delete", async () => {
  await apiDelete(userUrl(target));
  toast(`${target.username} eliminato.`);
});

const ACTIONS = {
  uid: u => copyText(String(u.uid), `UID ${u.uid} copiato.`),
  clone: u => openCreate(u),
  reset: u => { $("#reset-password").value = randomPassword(); openDialog("reset", u); },
  notes: u => { $("#notes-text").value = u.notes || ""; openDialog("notes", u); },
  delete: u => openDialog("delete", u),
  expiry: (u, resume = false) => {
    resumeAfter = resume;
    setExpiryFields("expiry", resume ? toLocalInput(inDays(30)) : u.expiry_date);
    $("#expiry-sub").textContent = resume ? "L'account è scaduto: senza una nuova data verrebbe sospeso di nuovo entro un minuto." : "";
    $("#expiry-submit").textContent = resume ? "Salva e riattiva" : "Salva scadenza";
    openDialog("expiry", u);
  },
  toggle: async u => {
    if (u.suspended && u.expired) { ACTIONS.expiry(u, true); return; }
    try {
      await apiPost(userUrl(u, u.suspended ? "/resume" : "/suspend"));
      toast(u.suspended ? `${u.username} riattivato.` : `${u.username} sospeso e scollegato. I permessi restano salvati.`);
      await loadUsers();
    } catch (err) { toast(err.message, "error"); }
  },
};

/* ---------- Eventi ---------- */
$("#users").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-do]");
  if (!btn) return;
  const user = users.find(u => u.username === btn.closest("[data-user]").dataset.user);
  const menu = btn.closest("details");
  if (menu) menu.open = false;
  if (user) ACTIONS[btn.dataset.do](user);
});
$("#users").addEventListener("toggle", (e) => {
  if (!e.target.open) return;
  document.querySelectorAll(".menu[open]").forEach(m => { if (m !== e.target) m.open = false; });
  // Vicino al fondo il menu si apre verso l'alto.
  const list = $("div", e.target);
  list.classList.remove("up");
  const bottom = innerWidth <= 860 ? innerHeight - 70 : innerHeight;
  const above = e.target.getBoundingClientRect().top;
  if (list.getBoundingClientRect().bottom > bottom && above > list.offsetHeight) list.classList.add("up");
}, true);
document.addEventListener("click", (e) => {
  document.querySelectorAll(".menu[open]").forEach(m => { if (!m.contains(e.target)) m.open = false; });
});
document.addEventListener("keydown", (e) => {
  const menu = $(".menu[open]");
  if (e.key === "Escape" && menu) { menu.open = false; $("summary", menu).focus(); }
});
$("#filters").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-filter]");
  if (btn) { filter = btn.dataset.filter; render(); }
});
$("#search").addEventListener("input", render);
$("#new-btn").addEventListener("click", () => openCreate(null));
$("#card-copy").addEventListener("click", () => copyText($("#card-text").textContent, "Dati copiati."));
document.querySelectorAll("[data-close]").forEach(b => b.addEventListener("click", () => b.closest("dialog").close()));
document.querySelectorAll("[data-generate]").forEach(b => b.addEventListener("click", () => { $(`#${b.dataset.generate}`).value = randomPassword(); }));
["create", "expiry"].forEach(id => $(`#${id}-infinite`).addEventListener("change", (e) => { $(`#${id}-when`).hidden = e.target.checked; }));
document.querySelectorAll(".quick").forEach(q => q.addEventListener("click", (e) => {
  if (e.target.dataset.days) $(`#${q.dataset.for}`).value = toLocalInput(inDays(Number(e.target.dataset.days)));
}));

loadUsers();
loadIssues();
setInterval(() => { if (!document.hidden && !$(".menu[open]")) loadUsers(); }, 30000);
