import { parseMoney, parseQuantity } from "@/lib/money";
import type { PriceTier } from "@/server/pricing";

/**
 * Liest Staffelzeilen aus zwei gleich langen Listen (Menge, Preis) in deutscher Schreibweise.
 * Leere Zeilen werden übergangen; eine halb ausgefüllte Zeile ist ein Fehler.
 */
export function readTiers(quantities: string[], prices: string[]): { tiers: PriceTier[]; error: string | null } {
  const tiers: PriceTier[] = [];
  const rows = Math.max(quantities.length, prices.length);
  for (let i = 0; i < rows; i++) {
    const quantity = (quantities[i] ?? "").trim();
    const price = (prices[i] ?? "").trim();
    if (!quantity && !price) continue;
    const minQuantityMilli = quantity ? parseQuantity(quantity) : null;
    const unitPriceCents = price ? parseMoney(price) : null;
    if (minQuantityMilli === null || minQuantityMilli <= 0) return { tiers: [], error: `Staffel ${i + 1}: Bitte eine Menge größer als 0 angeben.` };
    if (unitPriceCents === null || unitPriceCents < 0) return { tiers: [], error: `Staffel ${i + 1}: Bitte einen Preis angeben, zum Beispiel 195,00.` };
    tiers.push({ minQuantityMilli, unitPriceCents });
  }
  return { tiers, error: null };
}

/** Einzelwert oder Liste eines Adressparameters als Liste. */
export function listParam(value: string | string[] | undefined): string[] {
  return value === undefined ? [] : Array.isArray(value) ? value : [value];
}
