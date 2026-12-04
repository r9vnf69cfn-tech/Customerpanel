import "server-only";
import { lineNet } from "@/lib/money";
import { isDirectMedia, quoteTotals, type CalcItem, type QuoteTotals } from "@/lib/quote-calc";
import { priceForQuantity } from "@/server/pricing";
import type { Prisma } from "@/generated/prisma/client";

// Pakete lesen und so durchrechnen, wie sie in ein Angebot kommen: Preise zum heutigen
// Listenpreis, Vorauswahl nach denselben Regeln wie `addPackage` in `@/server/quotes`.

export const packageInclude = {
  items: {
    orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
    include: { service: { include: { priceVersions: { orderBy: { validFrom: "asc" } } } } },
  },
} satisfies Prisma.PackageInclude;

export type PackageWithItems = Prisma.PackageGetPayload<{ include: typeof packageInclude }>;

export interface PackageLine {
  id: string;
  serviceId: string;
  name: string;
  variantLabel: string | null;
  unit: string;
  billing: "ONE_TIME" | "MONTHLY";
  costKind: "FEE" | "THIRD_PARTY" | "MEDIA_BUDGET";
  quantityMilli: number;
  minQuantityMilli: number | null;
  discountBp: number;
  /** Am Paket festgelegt. */
  ownOptional: boolean;
  ownGroup: string | null;
  /** Wie die Position ins Angebot kommt – Paket oder Vorgabe der Leistung. */
  isOptional: boolean;
  optionGroup: string | null;
  /** Im neuen Angebot vorgewählt. */
  selected: boolean;
  /** Heutiger Listenpreis für diese Menge; `null`, wenn heute keiner gilt. */
  unitPriceCents: number | null;
  /** Der Preis stammt aus einer Mengenstaffel. */
  tiered: boolean;
  netCents: number | null;
  /** Werbebudget, das der Kunde direkt an die Plattform zahlt – nicht Teil der Rechnung. */
  directMedia: boolean;
  serviceArchived: boolean;
}

export interface PackageView {
  lines: PackageLine[];
  totals: QuoteTotals;
  /** Positionen, für die heute kein Listenpreis gilt – sie fehlen in den Summen. */
  unpriced: number;
}

export function packageView(pkg: PackageWithItems, today: Date): PackageView {
  const chosenGroups = new Set<string>();
  const lines: PackageLine[] = pkg.items.map((entry) => {
    const service = entry.service;
    const version = service.priceVersions.filter((v) => v.validFrom <= today).pop() ?? null;
    const price = version ? priceForQuantity(version, entry.quantityMilli) : null;
    const optionGroup = entry.optionGroup ?? service.variantGroup ?? null;
    const isOptional = entry.isOptional || service.optionalByDefault;
    let selected = !isOptional;
    if (optionGroup) {
      // Pflichtvariante: die erste ist vorgewählt. Optionale Variante: nichts ist vorgewählt.
      selected = !isOptional && !chosenGroups.has(optionGroup);
      if (selected) chosenGroups.add(optionGroup);
    }
    return {
      id: entry.id,
      serviceId: service.id,
      name: service.name,
      variantLabel: service.variantLabel,
      unit: service.unit,
      billing: service.billing,
      costKind: service.costKind,
      quantityMilli: entry.quantityMilli,
      minQuantityMilli: service.minQuantityMilli,
      discountBp: entry.discountBp,
      ownOptional: entry.isOptional,
      ownGroup: entry.optionGroup,
      isOptional,
      optionGroup,
      selected,
      unitPriceCents: price?.unitPriceCents ?? null,
      tiered: price?.source === "TIER",
      netCents: price ? lineNet({ quantityMilli: entry.quantityMilli, unitPriceCents: price.unitPriceCents, discountBp: entry.discountBp }) : null,
      directMedia: isDirectMedia(service),
      serviceArchived: !!service.archivedAt,
    };
  });
  const calc: CalcItem[] = pkg.items.flatMap((entry, index) => {
    const line = lines[index];
    if (line.unitPriceCents === null) return [];
    return [
      {
        id: line.id,
        title: line.name,
        quantityMilli: line.quantityMilli,
        unitPriceCents: line.unitPriceCents,
        discountBp: line.discountBp,
        taxRateBp: entry.service.taxRateBp,
        costKind: line.costKind,
        mediaPayer: entry.service.mediaPayer,
        billing: line.billing,
        isOptional: line.isOptional,
        optionGroup: line.optionGroup,
        selected: line.selected,
      },
    ];
  });
  return { lines, totals: quoteTotals(calc), unpriced: lines.filter((l) => l.unitPriceCents === null).length };
}
