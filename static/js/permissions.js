/* Permessi di un utente: albero con il livello di ogni cartella a sinistra,
   scelta del permesso a destra. Con le caselle si agisce su piu' cartelle. */

const api = `/api/permissions/${encodeURIComponent(TARGET_USERNAME)}`;
const checked = new Set();
let selectedPath = null;

const tree = folderTree($("#tree-root"), {
  user: TARGET_USERNAME,
  checkable: true,
  isChecked: path => checked.has(path),
  onCheck: (path, on) => { if (on) checked.add(path); else checked.delete(path); refreshPanel(); },
  onSelect: path => { selectedPath = path; refreshPanel(); },
});

function targets() {
  return checked.size ? [...checked] : selectedPath !== null ? [selectedPath] : [];
}

function setLevel(level) {
  document.querySelectorAll('[name="level"]').forEach(r => { r.checked = r.value === level; });
}

/* Quello che c'e' sul disco puo' non bastare o non coincidere. */
function showDiskWarning(real) {
  const el = $("#disk-warning");
  el.hidden = true;
  if (!real) return;
  if (!real.matches) {
    el.innerHTML = `<b>Sul disco è diverso</b><p>Ora ha: ${LEVELS[levelOf(real.actual)].toLowerCase()}. Applica di nuovo il permesso per riallinearlo.</p>`;
    el.hidden = false;
  } else if (real.blocked_at !== null) {
    const above = esc(showPath(real.blocked_at));
    el.innerHTML = `<b>Non riesce ad arrivarci</b><p>Non può attraversare ${above}. Dagli Sola lettura su ${above}, senza applicarla alle sottocartelle.</p>`;
    el.hidden = false;
  }
}

let request = 0;
async function refreshPanel() {
  const list = targets(), id = ++request;
  $("#perm-form").hidden = !list.length;
  $("#disk-warning").hidden = true;
  $("#selection-tools").hidden = !list.length;
  $("#clear-selection-btn").hidden = !checked.size;
  $("#select-children-btn").hidden = selectedPath === null;
  if (!list.length) {
    $("#target-title").textContent = "Scegli una cartella";
    $("#target-note").textContent = "Clicca una cartella per vederne il permesso. Con le caselle ne scegli più di una.";
    return;
  }
  if (list.length > 1) {
    $("#target-title").textContent = `${list.length} cartelle scelte`;
    $("#target-note").textContent = "Il permesso sostituisce quello attuale in tutte.";
    $("#inherit-btn").hidden = false;
    setLevel(null);
    return;
  }
  $("#target-title").textContent = showPath(list[0]);
  try {
    const path = encodeURIComponent(list[0]);
    const [perm, all, disk] = await Promise.all([apiGet(`${api}?path=${path}`), apiGet(`${api}/all`),
      apiGet(`/api/folders/access?path=${path}`).catch(() => null)]);
    if (id !== request) return;  // nel frattempo e' stata scelta un'altra cartella
    const own = all.assignments.find(a => a.path === list[0]);
    setLevel(levelOf(perm));
    $("#inherit-btn").hidden = !own;
    $("#target-note").textContent = own ? (own.recursive ? "Permesso impostato qui e nelle sottocartelle." : "Permesso impostato solo qui.")
      : perm.inherited_from !== null ? `Ereditato da ${showPath(perm.inherited_from)}.`
      : "Nessun permesso impostato, né qui né sopra.";
    showDiskWarning(disk && disk.users.find(u => u.username === TARGET_USERNAME));
  } catch (err) { toast(err.message, "error"); }
}

function recursiveHint() {
  $("#recursive-hint").textContent = $("#recursive").checked
    ? "Sostituisce i permessi diversi già dati alle sottocartelle."
    : "Le sottocartelle esistenti non cambiano.";
}

/* Una richiesta alla volta: setfacl su alberi annidati in parallelo si
   sovrapporrebbe. Le cartelle superiori vanno prima delle loro sottocartelle. */
async function runOnTargets(button, busyText, call, doneText) {
  const list = targets().sort(), label = button.textContent;
  const buttons = [$("#apply-btn"), $("#inherit-btn")];
  buttons.forEach(b => { b.disabled = true; });
  let ok = 0;
  for (const path of list) {
    button.textContent = list.length > 1 ? `${busyText} ${ok + 1} di ${list.length}…` : `${busyText}…`;
    try { await call(path); ok++; }
    catch (err) { toast(`${showPath(path)}: ${err.message}`, "error"); }
  }
  buttons.forEach(b => { b.disabled = false; });
  button.textContent = label;
  if (ok) toast(list.length > 1 ? `${doneText} su ${plural(ok, "cartella", "cartelle")}.` : `${doneText} su ${showPath(list[0])}.`);
  await reload();
}

async function loadAssignments() {
  const el = $("#assignments-list");
  try {
    const { assignments } = await apiGet(`${api}/all`);
    $("#revoke-all-btn").hidden = !assignments.length;
    $("#summary").textContent = assignments.length
      ? `Può entrare solo dove l'icona è piena o mezza piena. ${plural(assignments.length, "permesso impostato", "permessi impostati")}.`
      : "Non ha ancora permessi. Scegli una cartella per dargliene uno.";
    el.innerHTML = assignments.map(a => {
      const level = levelOf({ read: a.can_read, write: a.can_write, delete: a.can_delete });
      return `<div class="row">${levelIcon(level)}<div class="grow">${esc(showPath(a.path))}<small>${LEVELS[level]}${a.recursive ? ", anche nelle sottocartelle" : ", solo qui"}</small></div></div>`;
    }).join("") || `<p class="empty">Nessuno.</p>`;
  } catch (err) {
    el.innerHTML = `<p class="empty">${esc(err.message)}</p>`;
  }
}

async function reload() {
  await Promise.all([tree.load(), loadAssignments(), refreshPanel()]);
}

$("#perm-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const picked = $('[name="level"]:checked');
  if (!picked) { toast("Scegli un permesso.", "error"); return; }
  const read = ["read", "write"].includes(picked.value), write = ["write", "drop"].includes(picked.value);
  // Su Linux chi scrive in una cartella puo' anche eliminare: e' lo stesso
  // bit, quindi 'delete' segue sempre 'write'.
  runOnTargets($("#apply-btn"), "Applico",
    path => apiPost(api, { path, read, write, delete: write, recursive: $("#recursive").checked }), `${LEVELS[picked.value]} applicato`);
});

$("#inherit-btn").addEventListener("click", () => {
  if (!confirm("Togliere il permesso impostato qui e in tutte le sottocartelle? Varrà quello della cartella superiore, se c'è.")) return;
  runOnTargets($("#inherit-btn"), "Rimuovo", path => apiPost(`${api}/reset-inherit`, { path, recursive: true }), "Permesso rimosso");
});

$("#select-children-btn").addEventListener("click", async (e) => {
  e.target.disabled = true;
  try {
    const { descendants } = await apiGet(`/api/tree/descendants?path=${encodeURIComponent(selectedPath)}`);
    [selectedPath, ...descendants].forEach(p => checked.add(p));
    tree.syncChecks();
    refreshPanel();
  } catch (err) { toast(err.message, "error"); }
  e.target.disabled = false;
});
$("#clear-selection-btn").addEventListener("click", () => { checked.clear(); tree.syncChecks(); refreshPanel(); });
$("#refresh-tree-btn").addEventListener("click", reload);
$("#recursive").addEventListener("change", recursiveHint);
$("#revoke-all-btn").addEventListener("click", async () => {
  if (!confirm(`Togliere a ${TARGET_USERNAME} l'accesso a tutte le cartelle? Non si può annullare.`)) return;
  try {
    await apiPost(`${api}/revoke-all`);
    toast(`Tutti i permessi di ${TARGET_USERNAME} sono stati tolti.`);
    await reload();
  } catch (err) { toast(err.message, "error"); }
});

recursiveHint();
reload();
