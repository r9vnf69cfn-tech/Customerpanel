import { lineNet, percentOf, totals, type Totals } from "@/lib/money";

// Angebotskalkulation. Reine Funktionen – im Editor (Browser) und auf dem Server identisch.

export interface CalcItem {
  id: string;
  title: string;
  quantityMilli: number;
  unitPriceCents: number;
  discountBp: number;
  taxRateBp: number;
  costKind: "FEE" | "THIRD_PARTY" | "MEDIA_BUDGET";
  mediaPayer?: "CLIENT_DIRECT" | "VIA_AGENCY" | null;
  billing: "ONE_TIME" | "MONTHLY";
  isOptional: boolean;
  optionGroup?: string | null;
  selected: boolean;
  plannedMinutes?: number | null;
  internalCostRateCents?: number | null;
  expectedExternalCostCents?: number | null;
}

/** Mediabudget, das der Kunde direkt an die Plattform zahlt, ist kein Rechnungsbestandteil. */
export function isDirectMedia(item: Pick<CalcItem, "costKind" | "mediaPayer">): boolean {
  return item.costKind === "MEDIA_BUDGET" && item.mediaPayer !== "VIA_AGENCY";
}

export interface QuoteTotals {
  /** Einmalige Leistungen der gewählten Positionen. */
  oneTime: Totals;
  /** Monatlich wiederkehrende Leistungen der gewählten Positionen. */
  monthly: Totals;
  /** Agenturhonorar (ohne Fremdkosten und Mediabudget). */
  feeOneTimeCents: number;
  feeMonthlyCents: number;
  /** Fremdkosten, die über die Agentur abgerechnet werden. */
  thirdPartyOneTimeCents: number;
  thirdPartyMonthlyCents: number;
  /** Mediabudget über die Agentur (durchlaufend) bzw. direkt an die Plattform. */
  mediaViaAgencyMonthlyCents: number;
  mediaDirectMonthlyCents: number;
  mediaDirectOneTimeCents: number;
  /** Nicht gewählte optionale Positionen. */
  optionalOneTimeCents: number;
  optionalMonthlyCents: number;
}

export function itemNet(item: Pick<CalcItem, "quantityMilli" | "unitPriceCents" | "discountBp">): number {
  return lineNet(item);
}

export function quoteTotals(items: CalcItem[]): QuoteTotals {
  const chosen = items.filter((i) => i.selected);
  const billable = chosen.filter((i) => !isDirectMedia(i));
  const sum = (list: CalcItem[]) => list.reduce((acc, i) => acc + itemNet(i), 0);
  const lines = (billing: CalcItem["billing"]) => billable.filter((i) => i.billing === billing).map((i) => ({ netCents: itemNet(i), taxRateBp: i.taxRateBp }));
  const unchosen = items.filter((i) => !i.selected && !isDirectMedia(i));
  return {
    oneTime: totals(lines("ONE_TIME")),
    monthly: totals(lines("MONTHLY")),
    feeOneTimeCents: sum(billable.filter((i) => i.billing === "ONE_TIME" && i.costKind === "FEE")),
    feeMonthlyCents: sum(billable.filter((i) => i.billing === "MONTHLY" && i.costKind === "FEE")),
    thirdPartyOneTimeCents: sum(billable.filter((i) => i.billing === "ONE_TIME" && i.costKind === "THIRD_PARTY")),
    thirdPartyMonthlyCents: sum(billable.filter((i) => i.billing === "MONTHLY" && i.costKind === "THIRD_PARTY")),
    mediaViaAgencyMonthlyCents: sum(billable.filter((i) => i.billing === "MONTHLY" && i.costKind === "MEDIA_BUDGET")),
    mediaDirectMonthlyCents: sum(chosen.filter((i) => i.billing === "MONTHLY" && isDirectMedia(i))),
    mediaDirectOneTimeCents: sum(chosen.filter((i) => i.billing === "ONE_TIME" && isDirectMedia(i))),
    optionalOneTimeCents: sum(unchosen.filter((i) => i.billing === "ONE_TIME")),
    optionalMonthlyCents: sum(unchosen.filter((i) => i.billing === "MONTHLY")),
  };
}

export interface ItemCosting {
  netCents: number;
  plannedMinutes: number | null;
  internalCostCents: number | null;
  externalCostCents: number | null;
  /** Deckungsbeitrag = Nettoerlös − interne Arbeitskosten − Fremdkosten; null, wenn Kosten fehlen. */
  marginCents: number | null;
  /** Erlös nach Fremdkosten je geplanter Stunde. */
  effectiveHourlyCents: number | null;
  missing: ("Zeitansatz" | "Kostensatz" | "Fremdkosten")[];
}

/** Interne Vorkalkulation einer Position. Fehlende Kosten werden benannt, nicht mit 0 angenommen. */
export function itemCosting(item: CalcItem): ItemCosting {
  const netCents = isDirectMedia(item) ? 0 : itemNet(item);
  const missing: ItemCosting["missing"] = [];
  const plannedMinutes = item.plannedMinutes ?? null;
  const isFee = item.costKind === "FEE";
  if (isFee && plannedMinutes === null) missing.push("Zeitansatz");
  if (isFee && (item.internalCostRateCents === null || item.internalCostRateCents === undefined)) missing.push("Kostensatz");
  if (item.costKind === "THIRD_PARTY" && (item.expectedExternalCostCents === null || item.expectedExternalCostCents === undefined)) missing.push("Fremdkosten");
  const internalCostCents =
    isFee && plannedMinutes !== null && item.internalCostRateCents != null ? Math.round((plannedMinutes * item.internalCostRateCents) / 60) : isFee ? null : 0;
  const externalCostCents = item.expectedExternalCostCents ?? (item.costKind === "THIRD_PARTY" ? null : 0);
  const marginCents = internalCostCents === null || externalCostCents === null ? null : netCents - internalCostCents - externalCostCents;
  const effectiveHourlyCents =
    isFee && plannedMinutes && plannedMinutes > 0 && externalCostCents !== null ? Math.round(((netCents - externalCostCents) * 60) / plannedMinutes) : null;
  return { netCents, plannedMinutes, internalCostCents, externalCostCents, marginCents, effectiveHourlyCents, missing };
}

export interface QuoteCosting {
  revenueCents: number;
  plannedMinutes: number;
  internalCostCents: number;
  externalCostCents: number;
  marginCents: number;
  marginBp: number | null;
  effectiveHourlyCents: number | null;
  /** true, wenn mindestens eine Position unvollständige Kostenangaben hat. */
  incomplete: boolean;
  missingItems: { title: string; missing: string[] }[];
}

/** Vorkalkulation über alle gewählten Positionen einer Abrechnungsart. */
export function quoteCosting(items: CalcItem[], billing: CalcItem["billing"]): QuoteCosting {
  const relevant = items.filter((i) => i.selected && i.billing === billing && !isDirectMedia(i) && !(i.costKind === "MEDIA_BUDGET"));
  let revenueCents = 0;
  let plannedMinutes = 0;
  let internalCostCents = 0;
  let externalCostCents = 0;
  const missingItems: QuoteCosting["missingItems"] = [];
  for (const item of relevant) {
    const c = itemCosting(item);
    revenueCents += c.netCents;
    plannedMinutes += c.plannedMinutes ?? 0;
    internalCostCents += c.internalCostCents ?? 0;
    externalCostCents += c.externalCostCents ?? 0;
    if (c.missing.length) missingItems.push({ title: item.title, missing: c.missing });
  }
  const marginCents = revenueCents - internalCostCents - externalCostCents;
  return {
    revenueCents,
    plannedMinutes,
    internalCostCents,
    externalCostCents,
    marginCents,
    marginBp: revenueCents > 0 ? Math.round((marginCents * 10000) / revenueCents) : null,
    effectiveHourlyCents: plannedMinutes > 0 ? Math.round(((revenueCents - externalCostCents) * 60) / plannedMinutes) : null,
    incomplete: missingItems.length > 0,
    missingItems,
  };
}

/**
 * Prüft eine Kundenauswahl: Pflichtpositionen sind immer gewählt, aus jeder Variantengruppe
 * genau eine, optionale Positionen frei.
 */
export function normalizeSelection(items: Pick<CalcItem, "id" | "isOptional" | "optionGroup" | "selected">[], chosenIds: string[]): { selectedIds: string[]; error: string | null } {
  const chosen = new Set(chosenIds);
  const selected: string[] = [];
  const groups = new Map<string, string[]>();
  for (const item of items) {
    if (item.optionGroup) {
      groups.set(item.optionGroup, [...(groups.get(item.optionGroup) ?? []), item.id]);
    } else if (!item.isOptional || chosen.has(item.id)) {
      selected.push(item.id);
    }
  }
  for (const [group, ids] of groups) {
    const picked = ids.filter((id) => chosen.has(id));
    const optionalGroup = items.filter((i) => i.optionGroup === group).every((i) => i.isOptional);
    if (picked.length > 1) return { selectedIds: [], error: "Bitte wählen Sie je Variante nur eine Möglichkeit." };
    if (picked.length === 0 && !optionalGroup) return { selectedIds: [], error: "Bitte wählen Sie eine der angebotenen Varianten." };
    selected.push(...picked);
  }
  return { selectedIds: selected, error: null };
}

export { percentOf };
