// Datumslogik.
//
// Kalendertage (Fälligkeiten, Leistungszeiträume) werden als Date auf 00:00 UTC geführt
// und in der Datenbank als DATE gespeichert. Zeitpunkte (Freigabe um 14:32) sind echte
// Zeitstempel und werden in der Zeitzone der Agentur dargestellt.

export const DEFAULT_TZ = "Europe/Berlin";

/** Kalendertag aus Jahr, Monat (1–12), Tag. */
export function day(year: number, month: number, dayOfMonth: number): Date {
  return new Date(Date.UTC(year, month - 1, dayOfMonth));
}

/** "2026-12-04" → Kalendertag. Liefert null bei ungültiger Eingabe. */
export function parseDay(input: string | null | undefined): Date | null {
  if (!input) return null;
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(input.trim());
  const de = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(input.trim());
  let y: number, m: number, d: number;
  if (iso) [y, m, d] = [Number(iso[1]), Number(iso[2]), Number(iso[3])];
  else if (de) [y, m, d] = [Number(de[3]), Number(de[2]), Number(de[1])];
  else return null;
  const date = day(y, m, d);
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  return date;
}

/** Kalendertag → "2026-12-04" */
export function isoDay(date: Date | null | undefined): string {
  if (!date) return "";
  return date.toISOString().slice(0, 10);
}

/** Der heutige Kalendertag in der Zeitzone der Agentur. */
export function today(timeZone: string = DEFAULT_TZ, now: Date = new Date()): Date {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  return parseDay(parts)!;
}

/** Zeitpunkt → Kalendertag in der Zeitzone der Agentur. */
export function toDay(instant: Date, timeZone: string = DEFAULT_TZ): Date {
  return today(timeZone, instant);
}

/** Uhrzeit "HH:MM" eines Zeitpunkts in der Zeitzone der Agentur. */
export function clock(instant: Date, timeZone: string = DEFAULT_TZ): string {
  return new Intl.DateTimeFormat("de-DE", { timeZone, hour: "2-digit", minute: "2-digit", hour12: false }).format(instant);
}

/** Kalendertag + Uhrzeit in der Agenturzeitzone → Zeitpunkt (UTC). */
export function zonedInstant(dayDate: Date, time: string, timeZone: string = DEFAULT_TZ): Date {
  const [h, m] = time.split(":").map(Number);
  const guess = new Date(Date.UTC(dayDate.getUTCFullYear(), dayDate.getUTCMonth(), dayDate.getUTCDate(), h, m ?? 0));
  // Versatz der Zeitzone zu diesem Zeitpunkt bestimmen und einmal nachkorrigieren (Sommerzeit).
  const offset = (instant: Date) => {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone, hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
    }).formatToParts(instant);
    const get = (type: string) => Number(parts.find((p) => p.type === type)!.value);
    const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour") % 24, get("minute"), get("second"));
    return asUtc - instant.getTime();
  };
  const first = new Date(guess.getTime() - offset(guess));
  return new Date(guess.getTime() - offset(first));
}

export function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * 86400000);
}

/** Monate addieren; der Tag wird auf das Monatsende begrenzt (31.01. + 1 Monat = 28./29.02.). */
export function addMonths(date: Date, months: number): Date {
  const y = date.getUTCFullYear();
  const m = date.getUTCMonth() + months;
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(date.getUTCDate(), lastDay)));
}

export function startOfMonth(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
}

export function endOfMonth(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0));
}

/** Montag der Woche. */
export function startOfWeek(date: Date): Date {
  const weekday = (date.getUTCDay() + 6) % 7;
  return addDays(date, -weekday);
}

export function daysBetween(from: Date, to: Date): number {
  return Math.round((to.getTime() - from.getTime()) / 86400000);
}

export function isSameDay(a: Date | null | undefined, b: Date | null | undefined): boolean {
  return !!a && !!b && isoDay(a) === isoDay(b);
}

export function isWeekend(date: Date): boolean {
  const d = date.getUTCDay();
  return d === 0 || d === 6;
}

/** ISO-Kalenderwoche. */
export function isoWeek(date: Date): number {
  const d = new Date(date.getTime());
  d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  return Math.ceil(((d.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
}

/** Arbeitstage addieren (Wochenenden und übergebene Feiertage zählen nicht). */
export function addBusinessDays(date: Date, days: number, holidays: Set<string> = new Set()): Date {
  let current = date;
  let remaining = Math.abs(days);
  const step = days < 0 ? -1 : 1;
  while (remaining > 0) {
    current = addDays(current, step);
    if (!isWeekend(current) && !holidays.has(isoDay(current))) remaining--;
  }
  return current;
}

/** Nächster Arbeitstag, falls der Tag auf Wochenende oder Feiertag fällt. */
export function nextBusinessDay(date: Date, holidays: Set<string> = new Set()): Date {
  let current = date;
  while (isWeekend(current) || holidays.has(isoDay(current))) current = addDays(current, 1);
  return current;
}

// ── Ausgabe ────────────────────────────────────────────────────────────────

const WEEKDAYS_SHORT = ["So", "Mo", "Di", "Mi", "Do", "Fr", "Sa"];
const WEEKDAYS_LONG = ["Sonntag", "Montag", "Dienstag", "Mittwoch", "Donnerstag", "Freitag", "Samstag"];
const MONTHS = ["Januar", "Februar", "März", "April", "Mai", "Juni", "Juli", "August", "September", "Oktober", "November", "Dezember"];
const MONTHS_SHORT = ["Jan.", "Feb.", "März", "Apr.", "Mai", "Juni", "Juli", "Aug.", "Sep.", "Okt.", "Nov.", "Dez."];

const pad = (n: number) => String(n).padStart(2, "0");

/** Kalendertag → "04.12.2026" */
export function formatDay(date: Date | null | undefined, fallback = "–"): string {
  if (!date) return fallback;
  return `${pad(date.getUTCDate())}.${pad(date.getUTCMonth() + 1)}.${date.getUTCFullYear()}`;
}

/** Kalendertag → "04.12." */
export function formatDayShort(date: Date | null | undefined, fallback = "–"): string {
  if (!date) return fallback;
  return `${pad(date.getUTCDate())}.${pad(date.getUTCMonth() + 1)}.`;
}

/** Kalendertag → "Fr, 04.12." */
export function formatDayWeekday(date: Date | null | undefined, fallback = "–"): string {
  if (!date) return fallback;
  return `${WEEKDAYS_SHORT[date.getUTCDay()]}, ${formatDayShort(date)}`;
}

/** Kalendertag → "Freitag, 4. Dezember 2026" */
export function formatDayLong(date: Date | null | undefined, fallback = "–"): string {
  if (!date) return fallback;
  return `${WEEKDAYS_LONG[date.getUTCDay()]}, ${date.getUTCDate()}. ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
}

/** Kalendertag → "Dezember 2026" */
export function formatMonth(date: Date | null | undefined, fallback = "–"): string {
  if (!date) return fallback;
  return `${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
}

export function formatMonthShort(date: Date): string {
  return `${MONTHS_SHORT[date.getUTCMonth()]} ${String(date.getUTCFullYear()).slice(2)}`;
}

/** Zeitpunkt → "04.12.2026, 14:32" in der Agenturzeitzone */
export function formatInstant(instant: Date | null | undefined, timeZone: string = DEFAULT_TZ, fallback = "–"): string {
  if (!instant) return fallback;
  return `${formatDay(toDay(instant, timeZone))}, ${clock(instant, timeZone)}`;
}

/** Zeitraum → "01.12.–31.12.2026" */
export function formatPeriod(from: Date | null | undefined, to: Date | null | undefined): string {
  if (!from && !to) return "–";
  if (from && to) {
    if (from.getUTCFullYear() === to.getUTCFullYear()) return `${formatDayShort(from)}–${formatDay(to)}`;
    return `${formatDay(from)}–${formatDay(to)}`;
  }
  return from ? `ab ${formatDay(from)}` : `bis ${formatDay(to)}`;
}

/**
 * Relative Angabe zu heute: "heute", "morgen", "in 3 Tagen", "seit 5 Tagen überfällig".
 * `mode: "since"` beschreibt eine Dauer ("seit 5 Tagen").
 */
export function relativeDay(date: Date | null | undefined, reference: Date, mode: "due" | "since" = "due"): string {
  if (!date) return "";
  const diff = daysBetween(reference, date);
  if (mode === "since") {
    const n = -diff;
    if (n <= 0) return "seit heute";
    if (n === 1) return "seit gestern";
    return `seit ${n} Tagen`;
  }
  if (diff === 0) return "heute";
  if (diff === 1) return "morgen";
  if (diff === -1) return "gestern fällig";
  if (diff > 1) return `in ${diff} Tagen`;
  return `seit ${-diff} Tagen überfällig`;
}
