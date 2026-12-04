// Demodaten für Shield Digital. Ausschließlich fiktive Firmen, Personen und Beträge.
//
// Aufruf: npm run db:seed
// Leert die Datenbank und den Dateispeicher und baut die Demo neu auf. Die Vorgänge entstehen
// über dieselben Fachfunktionen wie im Betrieb und liegen relativ zum heutigen Tag – die Demo
// sieht deshalb an jedem Tag gleich aktuell aus.
import { mkdir, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { addDays, day } from "@/lib/dates";
import { db } from "@/lib/db";
import { DEMO_PASSWORD, DEMO_USERS, resetDatabase, seedBase } from "./seed/base";
import { at, moment, realToday, uninstallStoryClock } from "./seed/clock";
import { playDemo } from "./seed/demo";

/** Entfernt die Dateien der vorherigen Demo; die Datenbank kennt sie nach dem Leeren nicht mehr. */
async function clearStorage(): Promise<void> {
  const root = path.resolve(process.env.STORAGE_DIR ?? "./storage");
  await mkdir(root, { recursive: true });
  for (const entry of await readdir(root)) {
    if (entry.startsWith(".")) continue;
    await rm(path.join(root, entry), { recursive: true, force: true });
  }
}

async function main() {
  const startedAt = performance.now();
  const T = realToday();
  await resetDatabase();
  await clearStorage();

  // Die Agentur gibt es schon länger als ihre Vorgänge.
  const base = await at(moment(addDays(T, -420), "09:00"), () => seedBase({ priceFrom: day(addDays(T, -300).getUTCFullYear(), 1, 1) }));
  const result = await playDemo(base);
  uninstallStoryClock();

  const [companies, orders, invoices, tasks, files] = await Promise.all([db.company.count(), db.order.count(), db.invoice.count(), db.task.count(), db.fileAsset.count()]);
  const seconds = Math.round((performance.now() - startedAt) / 100) / 10;
  console.log(`Demodaten angelegt in ${seconds} s: ${result.played} Schritte, ${result.ticks} Tagesläufe${result.skipped ? `, ${result.skipped} Schritte liegen noch in der Zukunft` : ""}.`);
  console.log(`${companies} Firmen, ${orders} Aufträge, ${invoices} Rechnungen, ${tasks} Aufgaben, ${files} Dateien.`);
  console.log("");
  console.log(`Anmeldung (Passwort für alle: ${DEMO_PASSWORD})`);
  for (const user of DEMO_USERS) console.log(`  ${user.title.padEnd(18)} ${user.email}`);
  const clients = await db.user.findMany({ where: { role: "CLIENT" }, include: { contact: { include: { company: true } } }, orderBy: { createdAt: "asc" } });
  for (const user of clients) console.log(`  ${"Kundenkontakt".padEnd(18)} ${user.email}  (${user.name}, ${user.contact?.company.name ?? "–"})`);
}

main()
  .then(() => db.$disconnect())
  .catch(async (error) => {
    uninstallStoryClock();
    console.error(error);
    await db.$disconnect();
    process.exit(1);
  });
