import "server-only";
import type { Tx } from "@/lib/db";

export type SequenceKey = "CUSTOMER" | "QUOTE" | "ORDER" | "INVOICE" | "CREDIT" | "CHANGE" | "CONTRACT" | "TICKET";

export const SEQUENCE_DEFAULTS: Record<SequenceKey, { label: string; pattern: string; yearlyReset: boolean }> = {
  CUSTOMER: { label: "Kundennummer", pattern: "K-{00000}", yearlyReset: false },
  QUOTE: { label: "Angebot", pattern: "AN-{JJJJ}-{0000}", yearlyReset: true },
  ORDER: { label: "Auftrag", pattern: "AU-{JJJJ}-{0000}", yearlyReset: true },
  INVOICE: { label: "Rechnung", pattern: "RE-{JJJJ}-{0000}", yearlyReset: true },
  CREDIT: { label: "Storno und Korrektur", pattern: "RK-{JJJJ}-{0000}", yearlyReset: true },
  CHANGE: { label: "Nachtrag", pattern: "NT-{JJJJ}-{000}", yearlyReset: true },
  CONTRACT: { label: "Vertrag", pattern: "V-{JJJJ}-{000}", yearlyReset: true },
  TICKET: { label: "Ticket", pattern: "T-{00000}", yearlyReset: false },
};

/** Setzt Jahr und laufende Nummer in ein Muster wie "RE-{JJJJ}-{0000}" ein. */
export function renderNumber(pattern: string, value: number, year: number): string {
  return pattern
    .replace(/\{JJJJ\}/g, String(year))
    .replace(/\{JJ\}/g, String(year).slice(2))
    .replace(/\{(0+)\}/g, (_, zeros: string) => String(value).padStart(zeros.length, "0"));
}

/** Prüft ein Muster: Es muss genau einen Zähler-Platzhalter enthalten. */
export function validatePattern(pattern: string): string | null {
  const counters = pattern.match(/\{0+\}/g) ?? [];
  if (counters.length !== 1) return "Das Muster braucht genau einen Zähler, zum Beispiel {0000}.";
  if (/[{}]/.test(pattern.replace(/\{JJJJ\}|\{JJ\}|\{0+\}/g, ""))) return "Unbekannter Platzhalter. Erlaubt sind {JJJJ}, {JJ} und {0000}.";
  if (pattern.length > 40) return "Das Muster ist zu lang.";
  return null;
}

/**
 * Vergibt die nächste Nummer eines Nummernkreises.
 *
 * Muss in einer Transaktion laufen: Die Zeile des Nummernkreises wird gesperrt (FOR UPDATE),
 * parallele Vergaben warten und erhalten die Folgenummer. Bricht die Transaktion ab,
 * wird auch die Nummer nicht verbraucht – der Kreis bleibt lückenlos.
 */
export async function nextNumber(tx: Tx, key: SequenceKey, forDate: Date = new Date()): Promise<string> {
  const year = forDate.getUTCFullYear();
  const defaults = SEQUENCE_DEFAULTS[key];
  await tx.$executeRaw`
    INSERT INTO "NumberSequence" ("key", "label", "pattern", "nextValue", "yearlyReset", "currentYear")
    VALUES (${key}, ${defaults.label}, ${defaults.pattern}, 1, ${defaults.yearlyReset}, ${year})
    ON CONFLICT ("key") DO NOTHING`;
  const rows = await tx.$queryRaw<{ pattern: string; nextValue: number; yearlyReset: boolean; currentYear: number | null }[]>`
    SELECT "pattern", "nextValue", "yearlyReset", "currentYear" FROM "NumberSequence" WHERE "key" = ${key} FOR UPDATE`;
  const seq = rows[0];
  let value = seq.nextValue;
  if (seq.yearlyReset && seq.currentYear !== year) value = 1;
  await tx.numberSequence.update({ where: { key }, data: { nextValue: value + 1, currentYear: year } });
  return renderNumber(seq.pattern, value, year);
}
