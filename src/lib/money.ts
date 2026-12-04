// Festkomma-Arithmetik für Beträge, Mengen und Prozentsätze.
//
//   Beträge   in Cent          (Ganzzahl)
//   Mengen    in Tausendsteln  (1000 = 1,000 Einheiten)
//   Prozente  in Basispunkten  (1900 = 19,00 %)
//
// Gerundet wird kaufmännisch (ab 0,5 vom Betrag weg), und zwar genau an drei Stellen:
//   1. Positionswert        = Menge × Einzelpreis
//   2. Positionsrabatt      = Positionswert × Rabatt
//   3. Steuer je Steuersatz = Summe der Nettowerte dieses Satzes × Steuersatz
// Alle Zwischenschritte laufen über BigInt und sind damit frei von Gleitkommafehlern.

export const MILLI = 1000;
export const BP = 10000;

/** Kaufmännische Division mit Rundung (0,5 wird vom Nullpunkt weg gerundet). */
export function divRound(numerator: bigint, denominator: bigint): bigint {
  if (denominator === 0n) throw new Error("Division durch null");
  const negative = numerator < 0n !== denominator < 0n;
  const n = numerator < 0n ? -numerator : numerator;
  const d = denominator < 0n ? -denominator : denominator;
  const q = (2n * n + d) / (2n * d);
  return negative ? -q : q;
}

function toSafeNumber(value: bigint): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < -BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error("Betrag außerhalb des darstellbaren Bereichs");
  }
  return Number(value);
}

/** Menge × Einzelpreis, auf ganze Cent gerundet. */
export function lineGross(quantityMilli: number, unitPriceCents: number): number {
  return toSafeNumber(divRound(BigInt(quantityMilli) * BigInt(unitPriceCents), BigInt(MILLI)));
}

/** Anteil eines Betrags in Basispunkten, auf ganze Cent gerundet. */
export function percentOf(amountCents: number, bp: number): number {
  return toSafeNumber(divRound(BigInt(amountCents) * BigInt(bp), BigInt(BP)));
}

export interface LineInput {
  quantityMilli: number;
  unitPriceCents: number;
  discountBp?: number;
}

/** Nettowert einer Position nach Rabatt. */
export function lineNet(line: LineInput): number {
  const gross = lineGross(line.quantityMilli, line.unitPriceCents);
  const discount = line.discountBp ? percentOf(gross, line.discountBp) : 0;
  return gross - discount;
}

/** Rabattbetrag einer Position. */
export function lineDiscount(line: LineInput): number {
  const gross = lineGross(line.quantityMilli, line.unitPriceCents);
  return line.discountBp ? percentOf(gross, line.discountBp) : 0;
}

export interface TaxGroup {
  taxRateBp: number;
  netCents: number;
  taxCents: number;
}

export interface Totals {
  netCents: number;
  taxCents: number;
  grossCents: number;
  taxGroups: TaxGroup[];
}

/**
 * Summiert Nettowerte je Steuersatz und berechnet die Steuer einmal je Satz.
 * So entspricht die Steuer der Summe auf dem Beleg und nicht der Summe gerundeter Einzelsteuern.
 */
export function totals(lines: { netCents: number; taxRateBp: number }[]): Totals {
  const byRate = new Map<number, number>();
  for (const line of lines) {
    byRate.set(line.taxRateBp, (byRate.get(line.taxRateBp) ?? 0) + line.netCents);
  }
  const taxGroups: TaxGroup[] = [...byRate.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([taxRateBp, netCents]) => ({ taxRateBp, netCents, taxCents: percentOf(netCents, taxRateBp) }));
  const netCents = taxGroups.reduce((sum, g) => sum + g.netCents, 0);
  const taxCents = taxGroups.reduce((sum, g) => sum + g.taxCents, 0);
  return { netCents, taxCents, grossCents: netCents + taxCents, taxGroups };
}

/**
 * Teilt einen Betrag nach Basispunkten auf. Der letzte Anteil erhält den Rundungsrest,
 * damit die Summe der Teile immer exakt dem Ausgangsbetrag entspricht.
 */
export function splitByShares(amountCents: number, sharesBp: number[]): number[] {
  const total = sharesBp.reduce((a, b) => a + b, 0);
  if (total !== BP) throw new Error("Die Anteile müssen zusammen 100 % ergeben");
  const parts: number[] = [];
  let assigned = 0;
  sharesBp.forEach((share, index) => {
    if (index === sharesBp.length - 1) {
      parts.push(amountCents - assigned);
    } else {
      const part = percentOf(amountCents, share);
      parts.push(part);
      assigned += part;
    }
  });
  return parts;
}

// ── Eingabe: deutsche Schreibweise → Festkomma ──────────────────────────────

function parseDecimal(input: string, fractionDigits: number): number | null {
  let s = input.trim().replace(/\s|€|%| /g, "");
  if (s === "") return null;
  // Deutsche Schreibweise: Punkt als Tausendertrenner, Komma als Dezimalzeichen.
  // Ein einzelner Punkt mit höchstens `fractionDigits` Nachkommastellen wird als Dezimalpunkt akzeptiert.
  if (s.includes(",")) {
    s = s.replace(/\./g, "").replace(",", ".");
  } else if ((s.match(/\./g) ?? []).length > 1) {
    s = s.replace(/\./g, "");
  } else if (/^-?\d{1,3}\.\d{3}$/.test(s) && fractionDigits < 3) {
    s = s.replace(".", "");
  }
  if (!/^-?\d+(\.\d+)?$/.test(s)) return null;
  const negative = s.startsWith("-");
  const [intPart, fracPartRaw = ""] = s.replace("-", "").split(".");
  const fracPadded = (fracPartRaw + "0".repeat(fractionDigits + 1)).slice(0, fractionDigits + 1);
  const scale = 10n ** BigInt(fractionDigits);
  let value = BigInt(intPart) * scale + BigInt(fracPadded.slice(0, fractionDigits) || "0");
  if (Number(fracPadded[fractionDigits]) >= 5) value += 1n;
  const result = toSafeNumber(value);
  return negative ? -result : result;
}

/** "1.234,56" → 123456 (Cent). Liefert null bei ungültiger Eingabe. */
export function parseMoney(input: string): number | null {
  return parseDecimal(input, 2);
}

/** "1,5" → 1500 (Tausendstel). */
export function parseQuantity(input: string): number | null {
  return parseDecimal(input, 3);
}

/** "19" oder "7,5" → 1900 bzw. 750 (Basispunkte). */
export function parsePercent(input: string): number | null {
  return parseDecimal(input, 2);
}

/** "1,5" Stunden → 90 Minuten; "1:30" → 90. */
export function parseHours(input: string): number | null {
  const s = input.trim();
  const clock = /^(\d{1,3}):([0-5]\d)$/.exec(s);
  if (clock) return Number(clock[1]) * 60 + Number(clock[2]);
  const milli = parseDecimal(s.replace(/h$/i, ""), 3);
  if (milli === null) return null;
  return toSafeNumber(divRound(BigInt(milli) * 60n, 1000n));
}

// ── Ausgabe ────────────────────────────────────────────────────────────────

const moneyFormat = new Intl.NumberFormat("de-DE", { style: "currency", currency: "EUR" });
const plainMoneyFormat = new Intl.NumberFormat("de-DE", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** 123456 → "1.234,56 €" */
export function formatMoney(cents: number | null | undefined, fallback = "–"): string {
  if (cents === null || cents === undefined) return fallback;
  return moneyFormat.format(cents / 100);
}

/** 123456 → "1.234,56" (ohne Währungszeichen, für Eingabefelder und Tabellen) */
export function formatMoneyPlain(cents: number | null | undefined, fallback = ""): string {
  if (cents === null || cents === undefined) return fallback;
  return plainMoneyFormat.format(cents / 100);
}

/** 1500 → "1,5"; 1000 → "1" */
export function formatQuantity(milli: number | null | undefined, fallback = ""): string {
  if (milli === null || milli === undefined) return fallback;
  return new Intl.NumberFormat("de-DE", { maximumFractionDigits: 3 }).format(milli / MILLI);
}

/** 1900 → "19 %"; 750 → "7,5 %" */
export function formatPercent(bp: number | null | undefined, fallback = "–"): string {
  if (bp === null || bp === undefined) return fallback;
  return `${new Intl.NumberFormat("de-DE", { maximumFractionDigits: 2 }).format(bp / 100)} %`;
}

/** 90 → "1:30 Std."; 0 → "0:00 Std." */
export function formatDuration(minutes: number | null | undefined, fallback = "–"): string {
  if (minutes === null || minutes === undefined) return fallback;
  const sign = minutes < 0 ? "−" : "";
  const abs = Math.abs(minutes);
  return `${sign}${Math.floor(abs / 60)}:${String(abs % 60).padStart(2, "0")} Std.`;
}

/** 90 → "1,5"; für Stundenfelder */
export function formatHoursDecimal(minutes: number | null | undefined, fallback = ""): string {
  if (minutes === null || minutes === undefined) return fallback;
  return new Intl.NumberFormat("de-DE", { maximumFractionDigits: 2 }).format(minutes / 60);
}
