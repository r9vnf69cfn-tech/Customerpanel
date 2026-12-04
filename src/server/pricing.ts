import "server-only";
import { audit } from "@/lib/audit";
import { addDays, formatDay, isoDay, today as todayFn } from "@/lib/dates";
import { db, type Db } from "@/lib/db";
import { ActionError } from "@/lib/errors";
import { formatMoney, formatQuantity } from "@/lib/money";
import type { Prisma } from "@/generated/prisma/client";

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
      summary: `Listenpreis „${service.name}“ ab ${formatDay(input.validFrom)}: ${formatMoney(input.unitPriceCents)}`,
      before: { unitPriceCents: previous?.unitPriceCents ?? null, validFrom: previous ? isoDay(previous.validFrom) : null, tiers: previous ? parseTiers(previous.tiers) : [] },
      after: { unitPriceCents: input.unitPriceCents, validFrom: isoDay(input.validFrom), tiers, note: input.note ?? null },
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

// ── Preisänderung mit Vorschau ──────────────────────────────────────────────
//
// Eine Preisänderung ist immer eine bewusste Handlung: erst zeigen, was sich ändert und
// welche Vorgänge berührt sein können, dann festlegen. Sie gilt ab einem Datum und nie
// rückwirkend. Versandte und angenommene Angebote, Aufträge, Verträge und Belege tragen
// ihren Preis in der eigenen Position und bleiben deshalb, wie sie sind.

/** Prüft Staffeln und ordnet sie nach Menge: jede Mindestmenge größer 0 und nur einmal. */
export function normalizeTiers(tiers: PriceTier[] | null | undefined): PriceTier[] {
  const list = (tiers ?? []).filter((t) => !!t && Number.isInteger(t.minQuantityMilli) && Number.isInteger(t.unitPriceCents));
  for (const t of list) {
    if (t.minQuantityMilli <= 0) throw new ActionError("Jede Staffel braucht eine Menge größer als 0.");
    if (t.unitPriceCents < 0) throw new ActionError("Ein Staffelpreis darf nicht negativ sein.");
  }
  const sorted = [...list].sort((a, b) => a.minQuantityMilli - b.minQuantityMilli);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].minQuantityMilli === sorted[i - 1].minQuantityMilli) {
      throw new ActionError(`Die Staffel „ab ${formatQuantity(sorted[i].minQuantityMilli)}“ kommt doppelt vor.`);
    }
  }
  return sorted;
}

/**
 * Die Staffeln, die den Preis tatsächlich ändern. Eine Staffel mit demselben Preis wie die
 * Stufe darunter (oder wie der Grundpreis) bewirkt nichts und entfällt – so bleibt sichtbar,
 * ab welcher Menge ein anderer Preis gilt, und ein neuer Grundpreis wird nicht von einer
 * gleichlautenden alten Staffel „ab 1“ überdeckt.
 */
export function effectiveTiers(unitPriceCents: number, tiers: PriceTier[]): PriceTier[] {
  const result: PriceTier[] = [];
  let below = unitPriceCents;
  for (const tier of [...tiers].sort((a, b) => a.minQuantityMilli - b.minQuantityMilli)) {
    if (tier.unitPriceCents === below) continue;
    result.push(tier);
    below = tier.unitPriceCents;
  }
  return result;
}

/** Einzelpreis einer Preisfassung für eine Menge (Grundpreis oder erreichte Staffel). */
export function priceForQuantity(version: { unitPriceCents: number; tiers?: unknown }, quantityMilli?: number | null): { unitPriceCents: number; source: "LIST" | "TIER" } {
  if (quantityMilli !== undefined && quantityMilli !== null) {
    const tier = effectiveTiers(version.unitPriceCents, parseTiers(version.tiers)).filter((t) => t.minQuantityMilli <= quantityMilli).pop();
    if (tier) return { unitPriceCents: tier.unitPriceCents, source: "TIER" };
  }
  return { unitPriceCents: version.unitPriceCents, source: "LIST" };
}

function sameTiers(a: PriceTier[], b: PriceTier[]): boolean {
  return a.length === b.length && a.every((t, i) => t.minQuantityMilli === b[i].minQuantityMilli && t.unitPriceCents === b[i].unitPriceCents);
}

export interface PriceChangeInput {
  serviceId: string;
  validFrom: Date;
  unitPriceCents: number;
  tiers?: PriceTier[];
  note?: string | null;
}

/** Was der Betrachter im Einzelnen sehen darf. Was er nicht sehen darf, wird nur gezählt. */
export interface PriceChangeScope {
  /** Angebote im Einzelnen zeigen (Recht „Vertrieb ansehen“). */
  quotes: boolean;
  orders: Prisma.OrderWhereInput;
  companies: Prisma.CompanyWhereInput;
}

const FULL_SCOPE: PriceChangeScope = { quotes: true, orders: {}, companies: {} };

export interface PriceChangePreview {
  service: { id: string; name: string; unit: string; pricingModel: string; billing: string; costKind: string; archived: boolean };
  /** Preis, der am Stichtag bisher gelten würde. */
  previous: { validFrom: Date; unitPriceCents: number; tiers: PriceTier[] } | null;
  proposed: { validFrom: Date; unitPriceCents: number; tiers: PriceTier[] };
  /** true: Am selben Tag gibt es bereits eine Fassung, sie würde ersetzt. */
  replacesSameDay: boolean;
  /** true: Preis und Staffeln entsprechen dem bisherigen Stand. */
  unchanged: boolean;
  /** true: Der Stichtag liegt vor heute – das ist nicht zulässig. */
  inPast: boolean;
  /** Später beginnende Fassungen: der neue Preis gilt nur bis zum Vortag der nächsten. */
  later: { validFrom: Date; unitPriceCents: number }[];
  /** Offene Entwürfe: können den neuen Preis bewusst übernehmen. */
  drafts: {
    quoteId: string;
    quoteNumber: string;
    versionNo: number;
    company: string;
    priceDate: Date;
    itemTitle: string;
    quantityMilli: number;
    currentCents: number;
    priceSource: string;
    /** Was die Übernahme der Preisliste ab dem Stichtag für diese Position ergäbe. */
    newCents: number;
    /** LIST/TIER: neuer Listenpreis · CUSTOMER: Kundenpreis hat Vorrang · MANUAL: manuell gesetzter Preis. */
    outcome: "LIST" | "TIER" | "CUSTOMER" | "MANUAL";
  }[];
  draftsHidden: number;
  /** Versandte Angebote: behalten die versandte Fassung. */
  sent: { quoteId: string; quoteNumber: string; versionNo: number; company: string; validUntil: Date | null; unitPriceCents: number }[];
  sentHidden: number;
  /** Positionen in angenommenen Angeboten (nur Anzahl – sie leben im Auftrag weiter). */
  acceptedCount: number;
  /** Laufende Aufträge mit dieser Leistung als einmalige Position: behalten den vereinbarten Preis. */
  orders: { orderId: string; number: string; company: string; title: string; unitPriceCents: number; quantityMilli: number }[];
  ordersHidden: number;
  /** Laufende Verträge: Preisänderung nur über eine eigene Vertragsänderung. */
  contracts: { contractId: string; orderId: string; number: string; company: string; title: string; monthlyCents: number }[];
  contractsHidden: number;
  /** Kundenpreise, die am Stichtag oder später gelten: haben Vorrang und bleiben unverändert. */
  customerPrices: { id: string; company: string; unitPriceCents: number; validFrom: Date; validUntil: Date | null }[];
  customerPricesHidden: number;
}

/** Zeigt, was eine Preisänderung bewirken würde. Speichert nichts. */
export async function previewPriceChange(client: Db, input: PriceChangeInput, reference: Date = todayFn(), scope: PriceChangeScope = FULL_SCOPE): Promise<PriceChangePreview> {
  const service = await client.service.findUnique({ where: { id: input.serviceId } });
  if (!service) throw new ActionError("Die Leistung wurde nicht gefunden.");
  const tiers = effectiveTiers(input.unitPriceCents, normalizeTiers(input.tiers));
  const proposed = { validFrom: input.validFrom, unitPriceCents: input.unitPriceCents, tiers };

  const versions = await client.priceVersion.findMany({ where: { serviceId: service.id }, orderBy: { validFrom: "asc" } });
  const previousRow = versions.filter((v) => v.validFrom <= input.validFrom).pop() ?? null;
  const previous = previousRow ? { validFrom: previousRow.validFrom, unitPriceCents: previousRow.unitPriceCents, tiers: effectiveTiers(previousRow.unitPriceCents, parseTiers(previousRow.tiers)) } : null;
  const later = versions.filter((v) => v.validFrom > input.validFrom).map((v) => ({ validFrom: v.validFrom, unitPriceCents: v.unitPriceCents }));

  const runningOrder: Prisma.OrderWhereInput = { status: { in: ["PREPARING", "ACTIVE", "PAUSED"] } };
  const [draftAll, draftItems, sentAll, sentItems, acceptedCount, orderAll, orderItems, contractAll, contracts, customerAll, customerRows] = await Promise.all([
    client.quoteItem.count({ where: { serviceId: service.id, quoteVersion: { status: "DRAFT" } } }),
    scope.quotes
      ? client.quoteItem.findMany({
          where: { serviceId: service.id, quoteVersion: { status: "DRAFT", quote: { company: scope.companies } } },
          include: { quoteVersion: { include: { quote: { include: { company: { select: { id: true, name: true } } } } } } },
          orderBy: [{ quoteVersion: { quote: { number: "asc" } } }, { sortOrder: "asc" }],
        })
      : Promise.resolve([]),
    client.quoteItem.count({ where: { serviceId: service.id, quoteVersion: { status: "SENT" } } }),
    scope.quotes
      ? client.quoteItem.findMany({
          where: { serviceId: service.id, quoteVersion: { status: "SENT", quote: { company: scope.companies } } },
          include: { quoteVersion: { include: { quote: { include: { company: { select: { name: true } } } } } } },
          orderBy: [{ quoteVersion: { quote: { number: "asc" } } }, { sortOrder: "asc" }],
        })
      : Promise.resolve([]),
    client.quoteItem.count({ where: { serviceId: service.id, quoteVersion: { status: "ACCEPTED" } } }),
    client.orderItem.count({ where: { serviceId: service.id, contract: null, costKind: { not: "MEDIA_BUDGET" }, order: runningOrder } }),
    client.orderItem.findMany({
      where: { serviceId: service.id, contract: null, costKind: { not: "MEDIA_BUDGET" }, order: { AND: [runningOrder, scope.orders] } },
      include: { order: { select: { id: true, number: true, company: { select: { name: true } } } } },
      orderBy: { order: { number: "asc" } },
    }),
    client.contract.count({ where: { orderItem: { serviceId: service.id }, status: { in: ["ACTIVE", "PAUSED"] } } }),
    client.contract.findMany({
      where: { orderItem: { serviceId: service.id }, status: { in: ["ACTIVE", "PAUSED"] }, order: scope.orders },
      include: { company: { select: { name: true } }, order: { select: { id: true, number: true } }, priceChanges: true },
      orderBy: { number: "asc" },
    }),
    client.customerPrice.count({ where: { serviceId: service.id, OR: [{ validUntil: null }, { validUntil: { gte: input.validFrom } }] } }),
    client.customerPrice.findMany({
      where: { serviceId: service.id, company: scope.companies, OR: [{ validUntil: null }, { validUntil: { gte: input.validFrom } }] },
      include: { company: { select: { id: true, name: true } } },
      orderBy: [{ company: { name: "asc" } }, { validFrom: "asc" }],
    }),
  ]);

  const customerAt = (companyId: string) =>
    customerRows
      .filter((c) => c.companyId === companyId && c.validFrom <= input.validFrom && (!c.validUntil || c.validUntil >= input.validFrom))
      .sort((a, b) => a.validFrom.getTime() - b.validFrom.getTime())
      .pop();

  return {
    service: { id: service.id, name: service.name, unit: service.unit, pricingModel: service.pricingModel, billing: service.billing, costKind: service.costKind, archived: !!service.archivedAt },
    previous,
    proposed,
    replacesSameDay: !!previousRow && isoDay(previousRow.validFrom) === isoDay(input.validFrom),
    unchanged: !!previous && previous.unitPriceCents === proposed.unitPriceCents && sameTiers(previous.tiers, tiers),
    inPast: input.validFrom < reference,
    later,
    drafts: draftItems.map((item) => {
      const company = item.quoteVersion.quote.company;
      const customer = customerAt(company.id);
      const list = priceForQuantity(proposed, item.quantityMilli);
      const outcome: PriceChangePreview["drafts"][number]["outcome"] = item.priceSource === "MANUAL" ? "MANUAL" : customer ? "CUSTOMER" : list.source;
      return {
        quoteId: item.quoteVersion.quoteId,
        quoteNumber: item.quoteVersion.quote.number,
        versionNo: item.quoteVersion.versionNo,
        company: company.name,
        priceDate: item.quoteVersion.priceDate,
        itemTitle: item.title,
        quantityMilli: item.quantityMilli,
        currentCents: item.unitPriceCents,
        priceSource: item.priceSource,
        newCents: customer ? customer.unitPriceCents : list.unitPriceCents,
        outcome,
      };
    }),
    draftsHidden: draftAll - draftItems.length,
    sent: sentItems.map((item) => ({
      quoteId: item.quoteVersion.quoteId,
      quoteNumber: item.quoteVersion.quote.number,
      versionNo: item.quoteVersion.versionNo,
      company: item.quoteVersion.quote.company.name,
      validUntil: item.quoteVersion.validUntil,
      unitPriceCents: item.unitPriceCents,
    })),
    sentHidden: sentAll - sentItems.length,
    acceptedCount,
    orders: orderItems.map((item) => ({ orderId: item.order.id, number: item.order.number, company: item.order.company.name, title: item.title, unitPriceCents: item.unitPriceCents, quantityMilli: item.quantityMilli })),
    ordersHidden: orderAll - orderItems.length,
    contracts: contracts.map((c) => {
      const change = c.priceChanges
        .filter((x) => x.status === "CONFIRMED" && x.effectiveFrom <= reference)
        .sort((a, b) => a.effectiveFrom.getTime() - b.effectiveFrom.getTime())
        .pop();
      return { contractId: c.id, orderId: c.order.id, number: c.number, company: c.company.name, title: c.title, monthlyCents: change ? change.newPriceCents : c.basePriceCents };
    }),
    contractsHidden: contractAll - contracts.length,
    customerPrices: customerRows.map((c) => ({ id: c.id, company: c.company.name, unitPriceCents: c.unitPriceCents, validFrom: c.validFrom, validUntil: c.validUntil })),
    customerPricesHidden: customerAll - customerRows.length,
  };
}

/**
 * Legt einen Listenpreis ab einem Datum fest – für die Oberfläche. Nie rückwirkend: Preise,
 * die bereits gegolten haben, sind festgeschrieben; korrigiert wird mit einem neuen Preis
 * ab heute oder später. Die Fassung des heutigen Tages und geplante Fassungen lassen sich
 * noch ändern.
 */
export async function changeListPrice(input: PriceChangeInput & { userId: string }, reference: Date = todayFn()) {
  if (input.validFrom < reference) {
    throw new ActionError("Preise gelten frühestens ab heute. Ein Preis, der schon gegolten hat, wird nicht rückwirkend geändert.", { validFrom: "Bitte heute oder ein späteres Datum wählen." });
  }
  if (!Number.isInteger(input.unitPriceCents) || input.unitPriceCents < 0) throw new ActionError("Bitte einen Preis angeben.", { unitPrice: "Bitte einen Preis angeben." });
  const tiers = effectiveTiers(input.unitPriceCents, normalizeTiers(input.tiers));
  return db.$transaction(async (tx) => {
    const service = await tx.service.findUnique({ where: { id: input.serviceId } });
    if (!service) throw new ActionError("Die Leistung wurde nicht gefunden.");
    if (service.archivedAt) throw new ActionError("Die Leistung ist archiviert. Stellen Sie sie wieder her, bevor Sie den Preis ändern.");
    const previous = await tx.priceVersion.findFirst({ where: { serviceId: service.id, validFrom: { lte: input.validFrom } }, orderBy: { validFrom: "desc" } });
    if (previous && previous.unitPriceCents === input.unitPriceCents && sameTiers(effectiveTiers(previous.unitPriceCents, parseTiers(previous.tiers)), tiers) && isoDay(previous.validFrom) !== isoDay(input.validFrom)) {
      throw new ActionError(`Der Preis entspricht dem bisherigen (${formatMoney(previous.unitPriceCents)} seit ${formatDay(previous.validFrom)}). Es wurde nichts geändert.`);
    }
    return setListPrice(tx, { serviceId: service.id, validFrom: input.validFrom, unitPriceCents: input.unitPriceCents, tiers, note: input.note ?? null, userId: input.userId });
  });
}

/** Nimmt einen geplanten Preis zurück, bevor er gilt. Was schon gegolten hat, bleibt stehen. */
export async function withdrawPlannedPrice(input: { priceVersionId: string; userId: string }, reference: Date = todayFn()) {
  return db.$transaction(async (tx) => {
    const version = await tx.priceVersion.findUnique({ where: { id: input.priceVersionId }, include: { service: true } });
    if (!version) throw new ActionError("Dieser Preis ist nicht mehr vorhanden.");
    if (version.validFrom <= reference) {
      throw new ActionError("Dieser Preis gilt bereits und bleibt als Teil der Preisgeschichte stehen. Legen Sie stattdessen einen neuen Preis ab heute oder später fest.");
    }
    await tx.priceVersion.delete({ where: { id: version.id } });
    await audit(
      {
        actorUserId: input.userId,
        action: "price.withdrawn",
        entityType: "Service",
        entityId: version.serviceId,
        summary: `Geplanter Listenpreis „${version.service.name}“ ab ${formatDay(version.validFrom)} zurückgenommen`,
        before: { unitPriceCents: version.unitPriceCents, validFrom: isoDay(version.validFrom), tiers: parseTiers(version.tiers), note: version.note },
      },
      tx,
    );
    return version;
  });
}

// ── Kundenindividuelle Preise ───────────────────────────────────────────────

export interface CustomerPriceInput {
  serviceId: string;
  companyId: string;
  unitPriceCents: number;
  validFrom: Date;
  validUntil?: Date | null;
  note?: string | null;
  userId: string;
}

/**
 * Vereinbart einen Kundenpreis ab einem Datum. Er hat für neue Angebote und Aufträge dieses
 * Kunden Vorrang vor dem Listenpreis. Ein bisher laufender Kundenpreis endet am Vortag;
 * laufende Verträge und bestehende Vorgänge bleiben unverändert.
 */
export async function setCustomerPrice(input: CustomerPriceInput, reference: Date = todayFn()) {
  if (input.validFrom < reference) throw new ActionError("Ein Kundenpreis gilt frühestens ab heute.", { validFrom: "Bitte heute oder ein späteres Datum wählen." });
  if (input.validUntil && input.validUntil < input.validFrom) throw new ActionError("Das Ende liegt vor dem Beginn.", { validUntil: "Bitte ein Datum ab dem Beginn wählen." });
  if (!Number.isInteger(input.unitPriceCents) || input.unitPriceCents < 0) throw new ActionError("Bitte einen Preis angeben.", { unitPrice: "Bitte einen Preis angeben." });
  return db.$transaction(async (tx) => {
    const [service, company] = await Promise.all([tx.service.findUnique({ where: { id: input.serviceId } }), tx.company.findUnique({ where: { id: input.companyId }, select: { id: true, name: true } })]);
    if (!service) throw new ActionError("Die Leistung wurde nicht gefunden.");
    if (!company) throw new ActionError("Der Kunde wurde nicht gefunden.", { companyId: "Bitte einen Kunden wählen." });
    const existing = await tx.customerPrice.findMany({ where: { serviceId: service.id, companyId: company.id }, orderBy: { validFrom: "asc" } });
    const sameDay = existing.find((e) => isoDay(e.validFrom) === isoDay(input.validFrom));
    // Später beginnende Kundenpreise würden sich mit einem neuen überschneiden: erst klären.
    const laterOverlap = existing.find((e) => e.validFrom > input.validFrom && (!input.validUntil || e.validFrom <= input.validUntil));
    if (laterOverlap) {
      throw new ActionError(`Für ${company.name} gibt es bereits einen Kundenpreis ab ${formatDay(laterOverlap.validFrom)}. Begrenzen Sie den neuen Preis auf die Zeit davor oder entfernen Sie den späteren zuerst.`, { validUntil: `Spätestens ${formatDay(addDays(laterOverlap.validFrom, -1))}.` });
    }
    const ended: { id: string; before: string | null; after: string }[] = [];
    for (const e of existing) {
      if (e.validFrom < input.validFrom && (!e.validUntil || e.validUntil >= input.validFrom)) {
        const until = addDays(input.validFrom, -1);
        await tx.customerPrice.update({ where: { id: e.id }, data: { validUntil: until } });
        ended.push({ id: e.id, before: e.validUntil ? isoDay(e.validUntil) : null, after: isoDay(until) });
      }
    }
    const data = { unitPriceCents: input.unitPriceCents, validFrom: input.validFrom, validUntil: input.validUntil ?? null, note: input.note?.trim() || null };
    const row = sameDay
      ? await tx.customerPrice.update({ where: { id: sameDay.id }, data })
      : await tx.customerPrice.create({ data: { ...data, serviceId: service.id, companyId: company.id, createdById: input.userId } });
    const previous = sameDay ?? existing.filter((e) => e.validFrom < input.validFrom).pop() ?? null;
    await audit(
      {
        actorUserId: input.userId,
        action: "customer_price.set",
        entityType: "Service",
        entityId: service.id,
        summary: `Kundenpreis „${service.name}“ für ${company.name} ab ${formatDay(input.validFrom)}: ${formatMoney(input.unitPriceCents)}`,
        before: previous ? { unitPriceCents: previous.unitPriceCents, validFrom: isoDay(previous.validFrom), validUntil: previous.validUntil ? isoDay(previous.validUntil) : null } : { unitPriceCents: null },
        after: { company: company.name, unitPriceCents: input.unitPriceCents, validFrom: isoDay(input.validFrom), validUntil: input.validUntil ? isoDay(input.validUntil) : null, note: data.note, endedPrevious: ended.length > 0 },
        companyId: company.id,
      },
      tx,
    );
    return row;
  });
}

/** Beendet einen laufenden Kundenpreis zu einem Datum (frühestens heute). */
export async function endCustomerPrice(input: { customerPriceId: string; validUntil: Date; userId: string }, reference: Date = todayFn()) {
  return db.$transaction(async (tx) => {
    const row = await tx.customerPrice.findUnique({ where: { id: input.customerPriceId }, include: { service: true, company: { select: { id: true, name: true } } } });
    if (!row) throw new ActionError("Dieser Kundenpreis ist nicht mehr vorhanden.");
    if (input.validUntil < reference) throw new ActionError("Ein Kundenpreis endet frühestens heute.", { validUntil: "Bitte heute oder ein späteres Datum wählen." });
    if (input.validUntil < row.validFrom) throw new ActionError("Das Ende liegt vor dem Beginn. Entfernen Sie den Kundenpreis stattdessen.", { validUntil: `Frühestens ${formatDay(row.validFrom)}.` });
    const updated = await tx.customerPrice.update({ where: { id: row.id }, data: { validUntil: input.validUntil } });
    await audit(
      {
        actorUserId: input.userId,
        action: "customer_price.ended",
        entityType: "Service",
        entityId: row.serviceId,
        summary: `Kundenpreis „${row.service.name}“ für ${row.company.name} endet am ${formatDay(input.validUntil)}`,
        before: { validUntil: row.validUntil ? isoDay(row.validUntil) : null },
        after: { company: row.company.name, validUntil: isoDay(input.validUntil) },
        companyId: row.companyId,
      },
      tx,
    );
    return updated;
  });
}

/** Entfernt einen Kundenpreis, der noch nicht begonnen hat. Laufende werden beendet, nicht gelöscht. */
export async function removeCustomerPrice(input: { customerPriceId: string; userId: string }, reference: Date = todayFn()) {
  return db.$transaction(async (tx) => {
    const row = await tx.customerPrice.findUnique({ where: { id: input.customerPriceId }, include: { service: true, company: { select: { id: true, name: true } } } });
    if (!row) throw new ActionError("Dieser Kundenpreis ist nicht mehr vorhanden.");
    if (row.validFrom <= reference) throw new ActionError("Dieser Kundenpreis gilt bereits. Beenden Sie ihn zu einem Datum – so bleibt nachvollziehbar, was vereinbart war.");
    await tx.customerPrice.delete({ where: { id: row.id } });
    await audit(
      {
        actorUserId: input.userId,
        action: "customer_price.removed",
        entityType: "Service",
        entityId: row.serviceId,
        summary: `Geplanter Kundenpreis „${row.service.name}“ für ${row.company.name} ab ${formatDay(row.validFrom)} entfernt`,
        before: { company: row.company.name, unitPriceCents: row.unitPriceCents, validFrom: isoDay(row.validFrom), validUntil: row.validUntil ? isoDay(row.validUntil) : null },
        companyId: row.companyId,
      },
      tx,
    );
    return row;
  });
}

export { db };
