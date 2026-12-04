import { daysBetween, formatDay, formatDayShort } from "@/lib/dates";

// Kleine Ausgabehilfen des Aufgabenreiters (ohne Serverbezug).

/** Minuten als „1:30“ – für enge Spalten; fehlende Werte bleiben „–“. */
export function hm(minutes: number | null | undefined): string {
  if (minutes === null || minutes === undefined) return "–";
  const abs = Math.abs(minutes);
  return `${minutes < 0 ? "−" : ""}${Math.floor(abs / 60)}:${String(abs % 60).padStart(2, "0")}`;
}

/** Kurze relative Angabe zur Frist: „heute“, „morgen“, „in 3 Tagen“, „seit 2 Tagen“. */
export function dueWords(date: Date, today: Date): string {
  const diff = daysBetween(today, date);
  if (diff === 0) return "heute";
  if (diff === 1) return "morgen";
  if (diff === -1) return "seit gestern";
  return diff > 1 ? `in ${diff} Tagen` : `seit ${-diff} Tagen`;
}

/** Datum mit Jahr nur, wenn es nicht das laufende ist – spart Breite in Listen. */
export function dayCompact(date: Date | null | undefined, today: Date): string {
  if (!date) return "–";
  return date.getUTCFullYear() === today.getUTCFullYear() ? formatDayShort(date) : formatDay(date);
}

/** „5 Werktage später“ / „2 Werktage früher“. */
export function shiftWords(days: number): string {
  const n = Math.abs(days);
  return `${n} ${n === 1 ? "Werktag" : "Werktage"} ${days > 0 ? "später" : "früher"}`;
}

/** Verschiebung gegenüber dem ursprünglichen Termin in Kalendertagen. */
export function slipWords(baseline: Date, planned: Date): string | null {
  const diff = daysBetween(baseline, planned);
  if (diff === 0) return null;
  const n = Math.abs(diff);
  return `${n} ${n === 1 ? "Tag" : "Tage"} ${diff > 0 ? "später" : "früher"}`;
}
