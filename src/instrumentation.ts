// Startet beim Hochfahren des Servers den internen Zeitgeber – nur wenn INTERNAL_SCHEDULER=1
// gesetzt ist. Ohne die Angabe geschieht hier nichts; der Zeitgeber wird dann von außen über
// POST /api/cron/tick angestoßen.
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs" || process.env.INTERNAL_SCHEDULER !== "1") return;
  const { startInternalScheduler } = await import("@/server/jobs");
  startInternalScheduler();
}
