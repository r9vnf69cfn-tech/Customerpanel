// Feste Auswahlwerte und Bezeichnungen des Leistungskatalogs.
// Ohne Serverbezug, damit Seiten, Aktionen und Browserbausteine dieselben Werte nutzen.

export const DOMAINS = ["WEBSITE", "GOOGLE_ADS", "META_ADS", "CARE", "CONSULTING", "OTHER"] as const;
export const PRICING = ["FIXED", "HOURLY", "DAILY", "MONTHLY", "TIERED"] as const;
export const BILLING = ["ONE_TIME", "MONTHLY"] as const;
export const COST_KINDS = ["FEE", "THIRD_PARTY", "MEDIA_BUDGET"] as const;
export const MEDIA_PAYERS = ["CLIENT_DIRECT", "VIA_AGENCY"] as const;
export const DELIVERABLE_KINDS = ["PAGE", "CREATIVE", "OTHER"] as const;
export const PLAN_TRIGGERS = ["ORDER_START", "MILESTONE", "DATE", "COMPLETION"] as const;

export type PricingKey = (typeof PRICING)[number];
export type BillingKey = (typeof BILLING)[number];
export type CostKindKey = (typeof COST_KINDS)[number];

/** Übliche Einheit je Abrechnungsart – Vorschlag, frei überschreibbar. */
export const UNIT_BY_PRICING: Record<PricingKey, string> = { FIXED: "Pauschal", HOURLY: "Std.", DAILY: "Tag", MONTHLY: "Monat", TIERED: "Stück" };
export const UNIT_SUGGESTIONS = ["Pauschal", "Std.", "Tag", "Monat", "Stück", "Seite", "Motiv", "Lizenz"];

export const COST_KIND_HINT: Record<CostKindKey, string> = {
  FEE: "Leistung der Agentur. Zählt zum Agenturumsatz.",
  THIRD_PARTY: "Eingekaufte Leistung, die Sie weiterberechnen – zum Beispiel Lizenzen oder Fotografie.",
  MEDIA_BUDGET: "Werbegeld für Google, Meta und andere Plattformen. Kein Agenturhonorar.",
};

export const MEDIA_PAYER_LABEL: Record<(typeof MEDIA_PAYERS)[number], string> = {
  CLIENT_DIRECT: "Kunde zahlt direkt an die Plattform",
  VIA_AGENCY: "Agentur zahlt und berechnet weiter",
};

export const DELIVERABLE_KIND_LABEL: Record<string, string> = {
  PAGE: "Unterseite einer Website",
  CREATIVE: "Anzeigenmotiv",
  OTHER: "Sonstiges Ergebnis",
};

export const PLAN_TRIGGER_LABEL: Record<(typeof PLAN_TRIGGERS)[number], string> = {
  ORDER_START: "bei Auftragsstart",
  MILESTONE: "bei erreichtem Meilenstein",
  DATE: "Tage nach Auftragsstart",
  COMPLETION: "bei Abschluss",
};

/** „Festpreis“, „Stundensatz, monatlich“, „Monatspauschale“ … */
export function billingLabel(pricingModel: string, billing: string): string {
  const base = { FIXED: "Festpreis", HOURLY: "Stundensatz", DAILY: "Tagessatz", MONTHLY: "Monatspauschale", TIERED: "Staffelpreis" }[pricingModel] ?? pricingModel;
  return billing === "MONTHLY" && pricingModel !== "MONTHLY" ? `${base}, monatlich` : base;
}

const pct = new Intl.NumberFormat("de-DE", { maximumFractionDigits: 1 });
const eur = new Intl.NumberFormat("de-DE", { style: "currency", currency: "EUR" });

/** Abweichung zweier Preise als Text: „+ 600,00 € (+12,5 %)“, „− 15,00 € (−12,5 %)“ oder „unverändert“. */
export function deltaText(nowCents: number, beforeCents: number): string {
  const diff = nowCents - beforeCents;
  if (diff === 0) return "unverändert";
  const sign = diff > 0 ? "+" : "−";
  const share = beforeCents > 0 ? ` (${sign}${pct.format((Math.abs(diff) / beforeCents) * 100)} %)` : "";
  return `${sign} ${eur.format(Math.abs(diff) / 100)}${share}`;
}
