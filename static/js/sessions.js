/* Pagina Collegati: connessioni SMB aperte in questo momento. */

let managed = new Set();

async function load() {
  const el = $("#sessions");
  try {
    const [{ available, sessions }, { users }] = await Promise.all([apiGet("/api/sessions"), apiGet("/api/users")]);
    managed = new Set(users.map(u => u.username));
    if (!available) {
      $("#verdict").textContent = "Collegati adesso";
      el.innerHTML = `<div class="note"><b>Samba non risponde</b><p>Non riesco a leggere le connessioni. Controlla che smbd sia attivo.</p></div>`;
      return;
    }
    $("#verdict").textContent = sessions.length ? plural(sessions.length, "collegamento attivo", "collegamenti attivi") : "Nessuno collegato";
    el.innerHTML = sessions.map(s => {
      const facts = [s.machine, s.shares.join(", "), (s.protocol || "").replace("SMB", "SMB ").replace("_", "."), s.encrypted ? "cifrato" : ""].filter(Boolean);
      return `<div class="row"><div class="grow"><b>${esc(s.username)}</b><small>${esc(facts.join(" · "))}</small>${s.since ? `<small>dal ${esc(formatDateTime(s.since))}</small>` : ""}</div>
        ${managed.has(s.username) ? `<button type="button" class="btn btn-sm" data-user="${esc(s.username)}">Scollega</button>` : `<span class="hint">Non gestito dall'app</span>`}</div>`;
    }).join("") || `<p class="empty">Quando qualcuno apre la condivisione, compare qui.</p>`;
  } catch (err) {
    el.innerHTML = `<p class="empty">${esc(err.message)}</p>`;
  }
}

$("#sessions").addEventListener("click", async (e) => {
  const username = e.target.dataset.user;
  if (!username || !confirm(`Scollegare ${username}? I file che sta salvando potrebbero restare incompleti.`)) return;
  try {
    await apiPost(`/api/sessions/${encodeURIComponent(username)}/disconnect`);
    toast(`${username} scollegato.`);
    setTimeout(load, 400);
  } catch (err) { toast(err.message, "error"); }
});

load();
setInterval(() => { if (!document.hidden) load(); }, 10000);
