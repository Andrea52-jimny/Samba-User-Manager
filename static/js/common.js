/* Utility condivise da tutte le pagine dell'app. */

const $ = (sel, root = document) => root.querySelector(sel);

async function apiFetch(url, options = {}) {
  const opts = Object.assign({ credentials: "same-origin" }, options);
  opts.headers = Object.assign({ "Content-Type": "application/json" }, options.headers || {});
  let res;
  try { res = await fetch(url, opts); }
  catch (_) { throw new Error("Il server non risponde. Controlla che il container sia acceso."); }
  let data = null;
  try { data = await res.json(); } catch (_) { /* nessun corpo */ }
  if (res.status === 401 && url !== "/api/login") {
    location.href = "/login";
    throw new Error("Sessione scaduta.");
  }
  if (!res.ok) {
    throw new Error(data && typeof data.detail === "string" ? data.detail : `Errore del server (${res.status}).`);
  }
  return data;
}
function apiGet(url) { return apiFetch(url); }
function apiPost(url, body) { return apiFetch(url, { method: "POST", body: JSON.stringify(body || {}) }); }
function apiDelete(url) { return apiFetch(url, { method: "DELETE" }); }

/* Vale anche dentro gli attributi: i nomi delle cartelle possono contenere
   virgolette, e chiunque scriva nella condivisione puo' crearli. */
function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function plural(n, one, many) { return `${n} ${n === 1 ? one : many}`; }

function toast(message, type = "info") {
  const el = document.createElement("div");
  el.className = `toast${type === "error" ? " is-error" : ""}`;
  el.textContent = message;
  $("#toasts").appendChild(el);
  setTimeout(() => el.remove(), type === "error" ? 8000 : 3500);
}

async function copyText(text, done) {
  // navigator.clipboard esiste solo in HTTPS; in LAN l'app gira spesso in HTTP.
  try {
    await navigator.clipboard.writeText(text);
  } catch (_) {
    const area = document.createElement("textarea");
    area.value = text;
    (document.querySelector("dialog[open]") || document.body).appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    if (!ok) { toast("Copia non riuscita: seleziona il testo a mano.", "error"); return; }
  }
  toast(done);
}

/* ---------- Livelli di accesso ---------- */
const LEVELS = {
  write: "Lettura e modifica",
  read: "Sola lettura",
  drop: "Solo caricamento",
  none: "Nessun accesso",
};
function levelOf(p) {
  const write = p.write || p.delete;
  return p.read ? (write ? "write" : "read") : (write ? "drop" : "none");
}
function levelIcon(level, title = LEVELS[level], extra = "") {
  return `<i class="lv ${extra}" data-level="${level}" role="img" aria-label="${esc(title)}" title="${esc(title)}"></i>`;
}
function showPath(path) { return path ? "/" + path : "tutta la condivisione"; }

/* ---------- Date ---------- */
function formatDateTime(value) {
  return new Date(value).toLocaleString("it-IT", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
}

/* ---------- Albero cartelle, letto dal disco un livello alla volta ---------- */
function folderTree(container, { user = "", checkable = false, onSelect, onCheck, isChecked = () => false } = {}) {
  let selected = null;   // riga evidenziata
  let current = null;    // percorso da rievidenziare dopo una ricarica

  async function fill(box, path) {
    const query = new URLSearchParams({ path });
    if (user) query.set("user", user);
    const { children } = await apiGet(`/api/tree?${query}`);
    box.replaceChildren(...children.map(node));
    if (!children.length) box.innerHTML = `<p class="hint">Nessuna sottocartella.</p>`;
  }

  function node(child) {
    const el = document.createElement("div");
    el.dataset.path = child.path;
    const inherited = child.perm && child.perm.inherited_from !== null;
    const level = child.perm ? levelOf(child.perm) : null;
    el.innerHTML = `<div class="t-row">
        ${checkable ? `<input type="checkbox" aria-label="Seleziona ${esc(child.name)}">` : ""}
        <button type="button" class="t-caret" aria-expanded="false" aria-label="Apri ${esc(child.name)}" ${child.has_children ? "" : "disabled"}><svg class="i"><use href="#i-caret"/></svg></button>
        <button type="button" class="t-name" title="${esc(child.name)}">${esc(child.name)}</button>
        ${level ? levelIcon(level, LEVELS[level] + (inherited ? ", ereditato" : ""), inherited ? "is-inherited" : "") : ""}
      </div>`;
    const row = el.firstElementChild, caret = $(".t-caret", row), box = $("input", row);
    if (box) {
      box.checked = isChecked(child.path);
      box.addEventListener("change", () => onCheck(child.path, box.checked));
    }
    let kids = null;
    el.expand = async () => {
      if (!kids) {
        kids = document.createElement("div");
        kids.className = "t-kids";
        kids.innerHTML = `<p class="hint">Lettura…</p>`;
        el.appendChild(kids);
        try { await fill(kids, child.path); }
        catch (err) { kids.remove(); kids = null; toast(err.message, "error"); return; }
      }
      kids.hidden = false;
      caret.setAttribute("aria-expanded", "true");
    };
    caret.addEventListener("click", () => {
      if (caret.getAttribute("aria-expanded") === "false") { el.expand(); return; }
      kids.hidden = true;
      caret.setAttribute("aria-expanded", "false");
    });
    $(".t-name", row).addEventListener("click", () => {
      if (selected) selected.classList.remove("selected");
      selected = row;
      row.classList.add("selected");
      onSelect(child.path);
    });
    if (child.path === current) { selected = row; row.classList.add("selected"); }
    return el;
  }

  return {
    async load() {
      // Dopo una modifica si ricarica tenendo aperte le stesse cartelle.
      const open = [...container.querySelectorAll('.t-caret[aria-expanded="true"]')].map(c => c.closest("[data-path]").dataset.path);
      current = selected ? selected.parentElement.dataset.path : null;
      const scroll = container.scrollTop;
      try {
        await fill(container, "");
        for (const path of open) {
          const el = [...container.querySelectorAll("[data-path]")].find(n => n.dataset.path === path);
          if (el) await el.expand();
        }
        container.scrollTop = scroll;
      } catch (err) {
        container.innerHTML = `<div class="note is-crit"><b>Non riesco a leggere le cartelle</b><p>${esc(err.message)}</p></div>`;
      }
    },
    syncChecks() {
      container.querySelectorAll(".t-row input").forEach(b => { b.checked = isChecked(b.closest("[data-path]").dataset.path); });
    },
  };
}

/* ---------- Barra laterale ---------- */
if ($("#theme-btn")) {
  $("#theme-btn").addEventListener("click", () => {
    const root = document.documentElement;
    root.dataset.theme = root.dataset.theme === "dark" ? "light" : "dark";
    try { localStorage.setItem("hl-theme", root.dataset.theme); } catch (_) { /* navigazione privata */ }
  });
  $("#logout-btn").addEventListener("click", async () => {
    try { await apiPost("/api/logout"); } catch (_) { /* si esce comunque */ }
    location.href = "/login";
  });
}
