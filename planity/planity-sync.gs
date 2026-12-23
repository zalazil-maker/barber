/**
 * Luxury Barber — Planity → app sync
 *
 * Runs inside your Gmail (script.google.com). Every minute it looks for new
 * Planity notification emails and sends them to the shop's Cloudflare worker,
 * which adds the appointment to the app (or cancels it for "RDV annulé").
 *
 * Setup (once):
 *   1. Paste your Planity key below (the same value as PLANITY_KEY in Cloudflare).
 *   2. Choose the function "setup" at the top and click "Exécuter" (Run).
 *   3. Allow the access Google asks for.
 */

const PLANITY_KEY = "COLLEZ_VOTRE_CLE_ICI";
const WORKER_URL = "https://barbershop.ezalazil.workers.dev/api/planity/ingest";
const SEARCH = "from:planity.com subject:RDV";
const KEEP_IDS = 350; // processed email ids to remember (script storage is limited)

/** Run once: imports the upcoming Planity appointments and starts the
 *  every-minute check. Safe to run again (it never creates two timers). */
function setup() {
  // Checks for the placeholder word, not the whole placeholder, so a
  // find-and-replace of the placeholder can't turn this into "always fail".
  if (PLANITY_KEY.length < 12 || /COLLEZ/.test(PLANITY_KEY)) {
    throw new Error("Collez d'abord votre clé Planity en haut du script (ligne PLANITY_KEY).");
  }
  ScriptApp.getProjectTriggers()
    .filter((t) => t.getHandlerFunction() === "syncPlanity")
    .forEach((t) => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger("syncPlanity").timeBased().everyMinutes(1).create();
  const n = run_(SEARCH + " newer_than:45d", true);
  Logger.log("Import terminé : " + n + " email(s) Planity envoyés. La synchro tourne maintenant toutes les minutes.");
}

/** Called every minute by the timer. */
function syncPlanity() {
  // Quiet hours: no check from 1:00 to 8:59 (Paris time). Emails that
  // arrive overnight are picked up by the first run at 9:00.
  const hour = Number(Utilities.formatDate(new Date(), "Europe/Paris", "H"));
  if (hour >= 1 && hour < 9) return;
  run_(SEARCH + " newer_than:2d", false);
}

/** Stops the every-minute check. */
function stop() {
  ScriptApp.getProjectTriggers()
    .filter((t) => t.getHandlerFunction() === "syncPlanity")
    .forEach((t) => ScriptApp.deleteTrigger(t));
  Logger.log("Synchro arrêtée.");
}

/** Sends the last 3 days of Planity emails again, without notifications.
 *  Bookings that were read wrongly get fixed; the others are left alone. */
function renvoyer() {
  PropertiesService.getScriptProperties().deleteProperty("done");
  const n = run_(SEARCH + " newer_than:3d", true);
  Logger.log("Renvoi terminé : " + n + " email(s) Planity renvoyés.");
}

function run_(query, quiet) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return 0;
  try {
    const props = PropertiesService.getScriptProperties();
    const done = JSON.parse(props.getProperty("done") || "[]");
    const seen = new Set(done);

    const messages = [];
    GmailApp.search(query, 0, 200).forEach((thread) => {
      thread.getMessages().forEach((m) => {
        if (/planity\.com/i.test(m.getFrom()) && !seen.has(m.getId())) messages.push(m);
      });
    });
    // Oldest first, so a booking is created before its cancellation.
    messages.sort((a, b) => a.getDate() - b.getDate());

    let sent = 0;
    for (const m of messages) {
      const res = UrlFetchApp.fetch(WORKER_URL, {
        method: "post",
        contentType: "application/json",
        muteHttpExceptions: true,
        payload: JSON.stringify({
          key: PLANITY_KEY,
          id: m.getId(),
          subject: m.getSubject(),
          body: m.getPlainBody(),
          html: m.getBody(),
          quiet: quiet,
        }),
      });
      const code = res.getResponseCode();
      if (code === 401) throw new Error("Clé Planity refusée : vérifiez PLANITY_KEY ici et dans Cloudflare.");
      if (code !== 200) {
        Logger.log("Erreur " + code + " pour « " + m.getSubject() + " » : " + res.getContentText().slice(0, 200));
        continue; // retried on the next run
      }
      done.push(m.getId());
      sent++;
    }
    props.setProperty("done", JSON.stringify(done.slice(-KEEP_IDS)));
    return sent;
  } finally {
    lock.releaseLock();
  }
}
