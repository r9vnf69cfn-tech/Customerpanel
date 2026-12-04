import "server-only";
import { audit } from "@/lib/audit";
import { isoDay } from "@/lib/dates";
import { db, type Db } from "@/lib/db";
import { ActionError } from "@/lib/errors";

// Preisermittlung mit Gültigkeit.
//
//   Listenpreis   = jüngste Preisversion der Leistung mit „gültig ab“ ≤ Stichtag
//   Staffelpreis  = Stufe der Preisversion, deren Mindestmenge erreicht ist
//   Kundenpreis   = individueller Preis des Kunden, der am Stichtag gilt (hat Vorrang)
//
// Angebote speichern den ermittelten Preis in der Position. Spätere Preisänderungen
// wirken deshalb nie rückwirkend auf versandte Angebote, Aufträge oder Belege.

export interface PriceTier {
  minQuantityMilli: number;
  unitPriceCents: number;
}

export interface ResolvedPrice {
  unitPriceCents: number | null;
  listPriceCents: number | null;
  source: "LIST" | "TIER" | "CUSTOMER" | "NONE";
  priceVersionId: string | null;
  validFrom: Date | null;
}

export function parseTiers(raw: unknown): PriceTier[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((t): t is PriceTier => !!t && typeof t === "object" && Number.isInteger((t as PriceTier).minQuantityMilli) && Number.isInteger((t as PriceTier).unitPriceCents))
    .sort((a, b) => a.minQuantityMilli - b.minQuantityMilli);
}

export async function resolvePrice(
  client: Db,
  input: { serviceId: string; companyId?: string | null; date: Date; quantityMilli?: number },
): Promise<ResolvedPrice> {
  const version = await client.priceVersion.findFirst({
    where: { serviceId: input.serviceId, validFrom: { lte: input.date } },
    orderBy: { validFrom: "desc" },
  });
  let listPriceCents = version?.unitPriceCents ?? null;
  let source: ResolvedPrice["source"] = version ? "LIST" : "NONE";
  if (version && input.quantityMilli !== undefined) {
    const tier = parseTiers(version.tiers).filter((t) => t.minQuantityMilli <= input.quantityMilli!).pop();
    if (tier) {
      listPriceCents = tier.unitPriceCents;
      source = "TIER";
    }
  }
  if (input.companyId) {
    const customer = await client.customerPrice.findFirst({
      where: {
        serviceId: input.serviceId,
        companyId: input.companyId,
        validFrom: { lte: input.date },
        OR: [{ validUntil: null }, { validUntil: { gte: input.date } }],
      },
      orderBy: { validFrom: "desc" },
    });
    if (customer) {
      return { unitPriceCents: customer.unitPriceCents, listPriceCents, source: "CUSTOMER", priceVersionId: version?.id ?? null, validFrom: customer.validFrom };
    }
  }
  return { unitPriceCents: listPriceCents, listPriceCents, source, priceVersionId: version?.id ?? null, validFrom: version?.validFrom ?? null };
}

/** Aktueller und künftige Listenpreise einer Leistung. */
export async function priceTimeline(client: Db, serviceId: string, reference: Date) {
  const versions = await client.priceVersion.findMany({ where: { serviceId }, orderBy: { validFrom: "asc" } });
  const current = versions.filter((v) => v.validFrom <= reference).pop() ?? null;
  const upcoming = versions.filter((v) => v.validFrom > reference);
  return { versions, current, upcoming };
}

export interface PriceImpact {
  drafts: { quoteId: string; quoteNumber: string; versionId: string; versionNo: number; company: string; itemId: string; currentCents: number; priceSource: string }[];
  sentQuotes: number;
  activeOrderItems: number;
  activeContracts: number;
  customerPrices: number;
}

/** Welche Vorgänge berührt eine Preisänderung? Nur offene Entwürfe können den neuen Preis übernehmen. */
export async function priceChangeImpact(client: Db, serviceId: string): Promise<PriceImpact> {
  const [draftItems, sentQuotes, activeOrderItems, activeContracts, customerPrices] = await Promise.all([
    client.quoteItem.findMany({
      where: { serviceId, quoteVersion: { status: "DRAFT" } },
      include: { quoteVersion: { include: { quote: { include: { company: { select: { name: true } } } } } } },
    }),
    client.quoteItem.count({ where: { serviceId, quoteVersion: { status: "SENT" } } }),
    client.orderItem.count({ where: { serviceId, order: { status: { in: ["PREPARING", "ACTIVE", "PAUSED"] } } } }),
    client.contract.count({ where: { orderItem: { serviceId }, status: { in: ["ACTIVE", "PAUSED"] } } }),
    client.customerPrice.count({ where: { serviceId } }),
  ]);
  return {
    drafts: draftItems.map((item) => ({
      quoteId: item.quoteVersion.quoteId,
      quoteNumber: item.quoteVersion.quote.number,
      versionId: item.quoteVersionId,
      versionNo: item.quoteVersion.versionNo,
      company: item.quoteVersion.quote.company.name,
      itemId: item.id,
      currentCents: item.unitPriceCents,
      priceSource: item.priceSource,
    })),
    sentQuotes,
    activeOrderItems,
    activeContracts,
    customerPrices,
  };
}

/** Legt eine Preisversion mit Gültigkeitsdatum an oder ändert die Version dieses Tages. */
export async function setListPrice(
  client: Db,
  input: { serviceId: string; validFrom: Date; unitPriceCents: number; tiers?: PriceTier[]; note?: string | null; userId: string },
) {
  const service = await client.service.findUnique({ where: { id: input.serviceId } });
  if (!service) throw new ActionError("Die Leistung wurde nicht gefunden.");
  const previous = await client.priceVersion.findFirst({
    where: { serviceId: input.serviceId, validFrom: { lte: input.validFrom } },
    orderBy: { validFrom: "desc" },
  });
  const tiers = (input.tiers ?? []).filter((t) => t.minQuantityMilli > 0).sort((a, b) => a.minQuantityMilli - b.minQuantityMilli);
  const version = await client.priceVersion.upsert({
    where: { serviceId_validFrom: { serviceId: input.serviceId, validFrom: input.validFrom } },
    create: {
      serviceId: input.serviceId,
      validFrom: input.validFrom,
      unitPriceCents: input.unitPriceCents,
      tiers: tiers.length ? (tiers as unknown as object) : undefined,
      note: input.note ?? null,
      createdById: input.userId,
    },
    update: { unitPriceCents: input.unitPriceCents, tiers: tiers.length ? (tiers as unknown as object) : [], note: input.note ?? null },
  });
  await audit(
    {
      actorUserId: input.userId,
      action: "price.set",
      entityType: "Service",
      entityId: input.serviceId,
      summary: `Listenpreis „${service.name}“ ab ${isoDay(input.validFrom)}`,
      before: { unitPriceCents: previous?.unitPriceCents ?? null, validFrom: previous ? isoDay(previous.validFrom) : null },
      after: { unitPriceCents: input.unitPriceCents, validFrom: isoDay(input.validFrom), tiers },
    },
    client,
  );
  return version;
}

export interface PriceUpdateRow {
  itemId: string;
  title: string;
  quantityMilli: number;
  currentCents: number;
  currentSource: string;
  newCents: number | null;
  newSource: string;
  /** Manuell abweichende Preise werden angezeigt, aber nicht automatisch überschrieben. */
  manual: boolean;
  changed: boolean;
}

/** Zeigt je Position, was die Übernahme der am Stichtag gültigen Preisliste ändern würde. */
export async function previewPriceListUpdate(client: Db, quoteVersionId: string, date: Date): Promise<PriceUpdateRow[]> {
  const version = await client.quoteVersion.findUnique({
    where: { id: quoteVersionId },
    include: { quote: true, items: { orderBy: { sortOrder: "asc" } } },
  });
  if (!version) throw new ActionError("Das Angebot wurde nicht gefunden.");
  const rows: PriceUpdateRow[] = [];
  for (const item of version.items) {
    if (!item.serviceId) continue;
    const resolved = await resolvePrice(client, { serviceId: item.serviceId, companyId: version.quote.companyId, date, quantityMilli: item.quantityMilli });
    const manual = item.priceSource === "MANUAL";
    rows.push({
      itemId: item.id,
      title: item.title,
      quantityMilli: item.quantityMilli,
      currentCents: item.unitPriceCents,
      currentSource: item.priceSource,
      newCents: resolved.unitPriceCents,
      newSource: resolved.source,
      manual,
      changed: resolved.unitPriceCents !== null && resolved.unitPriceCents !== item.unitPriceCents,
    });
  }
  return rows;
}

/** Übernimmt die Preisliste für ausgewählte Positionen eines Entwurfs. */
export async function applyPriceListUpdate(client: Db, input: { quoteVersionId: string; itemIds: string[]; date: Date; userId: string }) {
  const version = await client.quoteVersion.findUnique({ where: { id: input.quoteVersionId }, include: { quote: true, items: true } });
  if (!version) throw new ActionError("Das Angebot wurde nicht gefunden.");
  if (version.status !== "DRAFT") {
    throw new ActionError("Nur Entwürfe können neue Preise übernehmen. Für ein versandtes Angebot legen Sie bitte eine neue Version an.");
  }
  const changes: { title: string; before: number; after: number }[] = [];
  for (const item of version.items) {
    if (!item.serviceId || !input.itemIds.includes(item.id)) continue;
    const resolved = await resolvePrice(client, { serviceId: item.serviceId, companyId: version.quote.companyId, date: input.date, quantityMilli: item.quantityMilli });
    if (resolved.unitPriceCents === null) continue;
    if (resolved.unitPriceCents !== item.unitPriceCents || item.priceSource === "MANUAL") {
      changes.push({ title: item.title, before: item.unitPriceCents, after: resolved.unitPriceCents });
    }
    await client.quoteItem.update({
      where: { id: item.id },
      data: { unitPriceCents: resolved.unitPriceCents, listPriceCents: resolved.listPriceCents, priceVersionId: resolved.priceVersionId, priceSource: resolved.source },
    });
  }
  await client.quoteVersion.update({ where: { id: version.id }, data: { priceDate: input.date, lockVersion: { increment: 1 } } });
  await audit(
    {
      actorUserId: input.userId,
      action: "quote.prices_updated",
      entityType: "QuoteVersion",
      entityId: version.id,
      summary: `Preisliste vom ${isoDay(input.date)} in ${version.quote.number} (Version ${version.versionNo}) übernommen`,
      after: { changes },
      companyId: version.quote.companyId,
    },
    client,
  );
  return changes;
}

export { db };
