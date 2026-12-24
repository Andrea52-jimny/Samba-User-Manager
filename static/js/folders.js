/* Pagina Cartelle: chi puo' entrare dove, letto dalle ACL sul disco. */

const tree = folderTree($("#tree-root"), { onSelect: showFolder });

async function loadMatrix() {
  const el = $("#matrix");
  try {
    const { users, folders } = await apiGet("/api/folders/matrix");
    if (!users.length || !folders.length) {
      el.innerHTML = `<p class="empty">${users.length ? "La condivisione non contiene cartelle." : "Non ci sono ancora utenti."}</p>`;
      return;
    }
    el.innerHTML = `<table class="matrix"><thead><tr><th scope="col">Cartella</th>${users.map(u =>
      `<th scope="col" class="${u.suspended ? "off" : ""}"><a href="/permissions/${encodeURIComponent(u.username)}"${u.suspended ? ` title="Sospeso"` : ""}>${esc(u.username)}</a></th>`).join("")}</tr></thead>
      <tbody>${folders.map(f => `<tr><th scope="row"><button type="button" data-path="${esc(f.path)}" title="${esc(f.name)}">${esc(f.name)}</button></th>${
        f.error ? `<td colspan="${users.length}" class="muted" title="${esc(f.error)}">Non leggibile</td>`
        : users.map(u => {
          const c = f.cells[u.username], level = levelOf(c);
          return `<td class="${c.matches ? "" : "differs"}">${levelIcon(level, `${u.username}: ${LEVELS[level]}${c.matches ? "" : ", diverso da quanto impostato"}`)}</td>`;
        }).join("")}</tr>`).join("")}</tbody></table>`;
  } catch (err) {
    el.innerHTML = `<p class="empty">${esc(err.message)}</p>`;
  }
}

function userLine(u) {
  const level = levelOf(u.actual), notes = [];
  if (u.suspended) notes.push("sospeso");
  if (u.inherited_from !== null) notes.push(`ereditato da ${showPath(u.inherited_from)}`);
  if (u.is_owner) notes.push("proprietario della cartella");
  const problems = [];
  if (!u.matches) problems.push(`Nell'app risulta: ${LEVELS[levelOf(u.expected)].toLowerCase()}`);
  if (u.blocked_at !== null) problems.push(`Non può attraversare ${showPath(u.blocked_at)}, quindi da lì non ci arriva`);
  return `<div class="row">${levelIcon(level)}<div class="grow"><a href="/permissions/${encodeURIComponent(u.username)}">${esc(u.username)}</a>
    <small>${esc([LEVELS[level], ...notes].join(", "))}</small>${problems.map(p => `<small class="bad">${esc(p)}.</small>`).join("")}</div></div>`;
}

let request = 0;
async function showFolder(path) {
  const el = $("#detail"), id = ++request;
  try {
    const data = await apiGet(`/api/folders/access?path=${encodeURIComponent(path)}`);
    if (id !== request) return;
    const inside = data.users.filter(u => levelOf(u.actual) !== "none" || !u.matches);
    const outside = data.users.filter(u => !inside.includes(u));
    let html = `<h2>${esc(showPath(data.path))}</h2>`;
    const unmapped = data.foreign.some(f => f.kind === "unmapped");
    if (unmapped) html += `<div class="note is-crit"><b>Permesso di un utente sconosciuto al container</b><p>Finché resta, ogni modifica ai permessi di questa cartella fallisce. Di solito lo scrive un altro container con un idmap diverso, e si toglie dall'host.</p></div>`;
    if (data.everyone.read || data.everyone.write) html += `<div class="note"><b>Aperta a tutti</b><p>Chi non ha un permesso suo entra comunque: ${LEVELS[levelOf(data.everyone)].toLowerCase()}. Si chiude da sola appena imposti un permesso qui.</p></div>`;
    html += inside.map(userLine).join("") || `<p class="empty">Nessun utente dell'app può entrare.</p>`;
    html += data.foreign.filter(f => f.kind !== "unmapped").map(f => `<div class="row"><span class="st off">${f.kind === "orphan" ? "Orfano" : "Di sistema"}</span><div class="grow">${esc(f.name || `UID ${f.uid}`)}<small>${f.kind === "orphan" ? "Permesso di un utente che non esiste più" : "Utente non gestito dall'app"} (${esc(f.perm)})</small></div></div>`).join("");
    if (outside.length) html += `<p class="hint" style="margin-top:14px">Non entrano: ${outside.map(u => esc(u.username)).join(", ")}.</p>`;
    el.innerHTML = html;
  } catch (err) {
    el.innerHTML = `<p class="empty">${esc(err.message)}</p>`;
  }
}

$("#matrix").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-path]");
  if (!btn) return;
  showFolder(btn.dataset.path);
  $("#detail").scrollIntoView({ block: "nearest", behavior: "smooth" });
});

loadMatrix();
tree.load();
const wanted = new URLSearchParams(location.search).get("path");
if (wanted !== null) showFolder(wanted).then(() => $("#detail").scrollIntoView({ block: "center" }));
