/* Pagina Registro: attivita' raggruppate per giorno, con ricerca. */

const LABELS = {
  "login": () => "Accesso all'app",
  "change-own-password": () => "Password dell'amministratore cambiata",
  "create-user": t => `${t} creato`,
  "clone-user": t => `${t} creato copiando un altro utente`,
  "delete-user": t => `${t} eliminato`,
  "suspend-user": t => `${t} sospeso`,
  "auto-suspend-expired": t => `${t} sospeso perché scaduto`,
  "resume-user": t => `${t} riattivato`,
  "reset-password": t => `Password di ${t} cambiata`,
  "set-expiry": t => `Scadenza di ${t} cambiata`,
  "set-notes": t => `Nota su ${t} cambiata`,
  "set-permission": t => `Permesso di ${t} cambiato`,
  "reset-inherit-permission": t => `Permesso di ${t} rimosso`,
  "revoke-all-permissions": t => `Tutti i permessi di ${t} revocati`,
  "disconnect-user": t => `${t} scollegato`,
  "patch-smbconf": () => "Configurazione di Samba corretta",
};

/* I dettagli sono salvati come "path=… r=True w=False d=False recursive=True". */
function details(e) {
  const perm = /^path=(.*) r=(\w+) w=(\w+) d=(\w+) recursive=(\w+)$/.exec(e.details || "");
  if (perm) {
    const on = v => v === "True";
    return `${showPath(perm[1])}: ${LEVELS[levelOf({ read: on(perm[2]), write: on(perm[3]), delete: on(perm[4]) })].toLowerCase()}${on(perm[5]) ? ", anche nelle sottocartelle" : ", solo qui"}`;
  }
  const inherit = /^path=(.*) recursive=\w+$/.exec(e.details || "");
  if (inherit) return showPath(inherit[1]);
  const clone = /^da=(\S+) .*permessi_copiati=(\d+)$/.exec(e.details || "");
  if (clone) return `da ${clone[1]}, ${plural(Number(clone[2]), "permesso copiato", "permessi copiati")}`;
  const expiry = /^expiry=(.*)$/.exec(e.details || "");
  if (expiry) return expiry[1] === "None" ? "nessuna scadenza" : `scade il ${formatDateTime(expiry[1])}`;
  return e.action === "auto-suspend-expired" ? "" : e.details || "";
}

let request = 0;
async function load() {
  const q = $("#search").value.trim(), id = ++request;
  $("#export").href = `/api/audit.csv?q=${encodeURIComponent(q)}`;
  try {
    const { entries } = await apiGet(`/api/audit?limit=300&q=${encodeURIComponent(q)}`);
    if (id !== request) return;
    let day = "", html = "";
    for (const e of entries) {
      const [date, time] = e.timestamp.split(" ");
      if (date !== day) {
        day = date;
        html += `<h2 class="day">${new Date(`${date}T12:00`).toLocaleDateString("it-IT", { weekday: "long", day: "numeric", month: "long", year: "numeric" })}</h2>`;
      }
      const more = details(e), label = LABELS[e.action] ? LABELS[e.action](e.target) : `${e.action} ${e.target || ""}`;
      html += `<div class="log-row"><time>${esc(time.slice(0, 5))}</time><div>${esc(label)}${more ? `<br><small>${esc(more)}</small>` : ""}</div><small>${esc(e.admin_username === "system" ? "automatico" : e.admin_username)}</small></div>`;
    }
    if (entries.length === 300) html += `<p class="hint" style="margin-top:14px">Qui vedi le ultime 300 voci. Il CSV le contiene tutte.</p>`;
    $("#log").innerHTML = html || `<p class="empty">${q ? "Nessuna voce corrisponde alla ricerca." : "Ancora nessuna attività."}</p>`;
  } catch (err) {
    $("#log").innerHTML = `<p class="empty">${esc(err.message)}</p>`;
  }
}

let timer;
$("#search").addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(load, 200); });
load();
