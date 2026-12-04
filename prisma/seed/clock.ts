// Erzählzeit für die Demodaten.
//
// Die Demo entsteht über dieselben Fachfunktionen wie im Betrieb – nur liegen ihre Ereignisse
// in der Vergangenheit. Während eines Schritts liefert `new Date()` den Zeitpunkt der Erzählung;
// Zeitstempel, die die Datenbank selbst setzt (Standardwert „jetzt“), werden nach dem Schritt
// um denselben Abstand zurückgelegt. Nur für `prisma/seed`, nie im Betrieb.
import { db } from "@/lib/db";
import { DEFAULT_TZ, addDays, isWeekend, isoDay, today, zonedInstant } from "@/lib/dates";

const RealDate = Date;
let offsetMs = 0;
let installed = false;

class StoryDate extends RealDate {
  constructor(...args: unknown[]) {
    if (args.length === 0) super(RealDate.now() + offsetMs);
    else super(...(args as [number]));
  }
  static now(): number {
    return RealDate.now() + offsetMs;
  }
  static [Symbol.hasInstance](value: unknown): boolean {
    return value instanceof RealDate;
  }
}

export function installStoryClock(): void {
  if (installed) return;
  (globalThis as { Date: DateConstructor }).Date = StoryDate as unknown as DateConstructor;
  installed = true;
}

export function uninstallStoryClock(): void {
  offsetMs = 0;
  (globalThis as { Date: DateConstructor }).Date = RealDate;
  installed = false;
}

let defaultColumns: { table: string; column: string }[] | null = null;

async function columnsWithNowDefault() {
  if (!defaultColumns) {
    const rows = await db.$queryRaw<{ table_name: string; column_name: string }[]>`
      SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND data_type LIKE 'timestamp%' AND column_default LIKE 'CURRENT_TIMESTAMP%' AND table_name <> '_prisma_migrations'`;
    defaultColumns = rows.map((r) => ({ table: r.table_name, column: r.column_name }));
  }
  return defaultColumns;
}

/**
 * Führt einen Schritt zu einem Zeitpunkt der Erzählung aus. Liegt der Zeitpunkt in der Zukunft
 * (z. B. „heute 14 Uhr“, während die Demo morgens entsteht), gilt der jetzige Augenblick.
 */
export async function at<T>(when: Date, step: () => Promise<T>): Promise<T> {
  installStoryClock();
  const realStart = RealDate.now();
  const target = Math.min(when.getTime(), realStart);
  offsetMs = target - realStart;
  try {
    return await step();
  } finally {
    if (offsetMs !== 0) {
      // Ein Aufruf je Schritt: alle von der Datenbank gesetzten „jetzt“-Zeitstempel zurücklegen.
      const since = new RealDate(realStart - 5).toISOString().replace("T", " ").replace("Z", "");
      const statements = (await columnsWithNowDefault())
        .map(({ table, column }) => `UPDATE "${table}" SET "${column}" = "${column}" + interval '${Math.round(offsetMs)} milliseconds' WHERE "${column}" >= timestamp '${since}';`)
        .join("\n");
      await db.$executeRawUnsafe(`DO $$ BEGIN\n${statements}\nEND $$;`);
    }
    offsetMs = 0;
  }
}

// ── Kalenderhilfen der Erzählung ───────────────────────────────────────────

let holidays = new Set<string>();

export async function loadHolidays(): Promise<void> {
  holidays = new Set((await db.holiday.findMany({ select: { date: true } })).map((h) => isoDay(h.date)));
}

function isWorkday(date: Date): boolean {
  return !isWeekend(date) && !holidays.has(isoDay(date));
}

/** Der Werktag an oder vor dem Tag. */
export function workdayOnOrBefore(date: Date): Date {
  let d = date;
  while (!isWorkday(d)) d = addDays(d, -1);
  return d;
}

/** Der Werktag an oder nach dem Tag. */
export function workdayOnOrAfter(date: Date): Date {
  let d = date;
  while (!isWorkday(d)) d = addDays(d, 1);
  return d;
}

/** n Werktage nach (oder bei negativem n vor) dem Tag. */
export function workdays(date: Date, n: number): Date {
  let d = date;
  let left = Math.abs(n);
  const step = n < 0 ? -1 : 1;
  while (left > 0) {
    d = addDays(d, step);
    if (isWorkday(d)) left--;
  }
  return d;
}

/** Heute – tatsächlich, unabhängig von der Erzählzeit. */
export function realToday(): Date {
  return today(DEFAULT_TZ, new RealDate());
}

/** Zeitpunkt an einem Kalendertag, Uhrzeit in der Zeitzone der Agentur. */
export function moment(dayDate: Date, time: string): Date {
  return zonedInstant(dayDate, time);
}

/** Werktag vor n Kalendertagen (auf den Werktag davor gelegt), mit Uhrzeit. */
export function ago(days: number, time = "10:00"): Date {
  return moment(workdayOnOrBefore(addDays(realToday(), -days)), time);
}

// ── Zeitleiste ─────────────────────────────────────────────────────────────

interface Step {
  at: Date;
  label: string;
  order: number;
  run: () => Promise<void>;
}

/**
 * Sammelt die Ereignisse aller Kunden und spielt sie in zeitlicher Reihenfolge ab. Dazwischen
 * läuft an jedem Kalendertag der Zeitgeber – wie im Betrieb. Ereignisse, die erst in der
 * Zukunft lägen, entfallen.
 */
export class Story {
  private steps: Step[] = [];

  add(at: Date, label: string, run: () => Promise<void>): void {
    this.steps.push({ at, label, order: this.steps.length, run });
  }

  async play(tick: (now: Date) => Promise<void>, tickTime = "06:30"): Promise<{ played: number; skipped: number; ticks: number }> {
    const realNow = RealDate.now();
    const due = this.steps.filter((s) => s.at.getTime() <= realNow).sort((a, b) => a.at.getTime() - b.at.getTime() || a.order - b.order);
    const skipped = this.steps.length - due.length;
    let ticks = 0;
    if (due.length === 0) return { played: 0, skipped, ticks };
    const all: Step[] = [...due];
    const last = realToday();
    for (let d = today(DEFAULT_TZ, due[0].at); d.getTime() <= last.getTime(); d = addDays(d, 1)) {
      const when = moment(d, tickTime);
      if (when.getTime() > realNow) break;
      all.push({ at: when, label: `Zeitgeber ${isoDay(d)}`, order: -1, run: () => tick(new Date()) });
      ticks++;
    }
    all.sort((a, b) => a.at.getTime() - b.at.getTime() || a.order - b.order);
    for (const step of all) {
      try {
        await at(step.at, step.run);
      } catch (error) {
        throw new Error(`Demodaten: Schritt „${step.label}“ (${step.at.toISOString()}) ist fehlgeschlagen: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
    }
    return { played: due.length, skipped, ticks };
  }
}

/**
 * Ein Zeitpunkt „heute“, der sicher schon vergangen ist: heute zur genannten Uhrzeit, oder –
 * wenn es dafür noch zu früh ist – am letzten Werktag davor.
 */
export function recent(time: string): Date {
  const now = RealDate.now();
  let d = realToday();
  if (!isWorkday(d) || moment(d, time).getTime() > now) d = workdays(d, -1);
  return moment(d, time);
}
