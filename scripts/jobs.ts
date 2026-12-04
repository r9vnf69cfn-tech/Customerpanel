// Ein Zeitgeber-Lauf von der Kommandozeile: `npm run jobs`.
// Dieselbe Funktion wie `POST /api/cron/tick`; eine Sperre in der Datenbank verhindert parallele Läufe.
import { db } from "@/lib/db";
import { runTick } from "@/server/jobs";

async function main() {
  const result = await runTick();
  if (!result.ran) {
    console.log("Ein anderer Lauf ist gerade aktiv – nichts ausgeführt.");
    return;
  }
  for (const step of result.steps) console.log(`${step.ok ? "ok    " : "FEHLER"} ${step.label}: ${step.detail}`);
  if (!result.ok) process.exitCode = 1;
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
