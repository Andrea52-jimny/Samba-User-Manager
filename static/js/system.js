/* Pagina Sistema: confronto permessi/disco, smb.conf, password admin. */

function folderLink(path) { return `<a href="/folders?path=${encodeURIComponent(path)}">${esc(showPath(path))}</a>`; }

const PROBLEMS = {
  mismatch: p => [`${esc(p.username)} su ${folderLink(p.path)}`, `Sul disco: ${LEVELS[levelOf(p.actual)].toLowerCase()}. Nell'app: ${LEVELS[levelOf(p.expected)].toLowerCase()}.`],
  unmapped: p => [folderLink(p.path), "Contiene il permesso di un utente sconosciuto al container: le modifiche qui falliscono finché non lo togli dall'host."],
  missing: p => [esc(showPath(p.path)), "La cartella non esiste più, ma il permesso è ancora salvato."],
  error: p => [esc(showPath(p.path)), esc(p.detail)],
};

async function checkAcl() {
  const el = $("#acl-check"), btn = $("#check-btn");
  btn.disabled = true;
  try {
    const { checked, folders, problems } = await apiGet("/api/system/acl-check");
    const scope = `${plural(checked, "permesso confrontato", "permessi confrontati")} in ${plural(folders, "cartella", "cartelle")}`;
    el.innerHTML = !checked ? `<p class="empty">Nessun permesso da controllare.</p>`
      : !problems.length ? `<p class="good">Il disco corrisponde a quello che hai impostato. ${scope}.</p>`
      : `<p class="muted">${scope}, ${plural(problems.length, "da controllare", "da controllare")}. Per riallineare una cartella, apri i permessi dell'utente e applicali di nuovo.</p>
         ${problems.map(p => { const [title, text] = PROBLEMS[p.kind](p); return `<div class="row"><div class="grow">${title}<small class="bad">${text}</small></div>${p.username ? `<a class="btn btn-sm" href="/permissions/${encodeURIComponent(p.username)}">Permessi</a>` : ""}</div>`; }).join("")}`;
  } catch (err) {
    el.innerHTML = `<p class="empty">${esc(err.message)}</p>`;
  }
  btn.disabled = false;
}

async function loadSmb() {
  const el = $("#smbconf-status");
  try {
    const s = await apiGet("/api/system/smbconf-status");
    let html;
    if (!s.exists) html = `<div class="note is-crit"><b>smb.conf non trovato</b><p>Controlla SMB_CONF_PATH.</p></div>`;
    else if (s.section_missing) html = `<div class="note is-crit"><b>La condivisione non è in smb.conf</b><p>Il nome in SMB_SHARE_SECTION deve essere uguale a quello della sezione.</p></div>`;
    else if (s.force_user_present) html = `<div class="note is-crit"><b>I permessi per utente non hanno effetto</b><p>La riga <code>force user</code> fa entrare tutti come la stessa persona.</p></div>`;
    else html = `<p class="good">Ogni persona entra con il proprio utente, quindi i permessi valgono.</p>`;
    if (s.valid_users_line) html += `<p class="hint" style="margin-top:8px"><code>${esc(s.valid_users_line)}</code></p>`;
    if (s.zfs_warning) html += `<div class="note is-crit"><b>ZFS senza supporto ai permessi</b><p>${esc(s.zfs_warning)}</p></div>`;
    el.innerHTML = html;
    $("#patch-smbconf-btn").hidden = !s.force_user_present;
  } catch (err) {
    el.innerHTML = `<p class="empty">${esc(err.message)}</p>`;
  }
}

async function loadPwd() {
  try {
    const { in_use } = await apiGet("/api/system/default-password");
    $("#pwd-warning").innerHTML = in_use ? `<div class="note is-crit"><b>È ancora la password iniziale</b><p>È scritta nella documentazione pubblica: cambiala adesso.</p></div>` : "";
  } catch (_) { /* avviso non essenziale */ }
}

$("#check-btn").addEventListener("click", checkAcl);
$("#patch-smbconf-btn").addEventListener("click", async () => {
  if (!confirm("Correggere smb.conf e ricaricare Samba? Prima viene salvata una copia.")) return;
  try {
    await apiPost("/api/system/patch-smbconf");
    toast("Configurazione corretta.");
    await loadSmb();
  } catch (err) { toast(err.message, "error"); }
});
$("#pwd-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    await apiPost("/api/admin/change-password", { current_password: $("#current-pwd").value, new_password: $("#new-pwd").value });
    $("#current-pwd").value = $("#new-pwd").value = "";
    toast("Password cambiata.");
    await loadPwd();
  } catch (err) { toast(err.message, "error"); }
});

Promise.all([checkAcl(), loadSmb(), loadPwd()]).then(() => {
  // Le sezioni si riempiono dopo: l'ancora dell'indirizzo va ricalcolata.
  if (location.hash) document.getElementById(location.hash.slice(1))?.scrollIntoView();
});
