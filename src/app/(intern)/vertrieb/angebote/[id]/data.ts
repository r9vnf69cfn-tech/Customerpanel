import "server-only";
import { notFound } from "next/navigation";
import { cache } from "react";
import { today as todayFn } from "@/lib/dates";
import { db } from "@/lib/db";
import { formatMoney, formatPercent, formatQuantity, lineNet } from "@/lib/money";
import { can, requirePermission } from "@/lib/session";
import { getAgency } from "@/lib/settings";
import { parseTiers, type PriceTier } from "@/server/pricing";
import { parsePaymentPlan, parseTemplate } from "@/server/template-types";
import { quoteScope } from "../data";

/** Lädt ein Angebot mit allen Fassungen – nur, wenn der Benutzer den Kunden sehen darf. */
export const loadQuoteFile = cache(async (quoteId: string) => {
  const user = await requirePermission("sales.view");
  const quote = await db.quote.findFirst({
    where: { id: quoteId, ...quoteScope(user) },
    include: {
      company: { select: { id: true, name: true, number: true } },
      contact: { select: { id: true, salutation: true, firstName: true, lastName: true, email: true, position: true, user: { select: { id: true, active: true } } } },
      brand: { select: { id: true, name: true } },
      lead: { select: { id: true, companyName: true, source: true, createdAt: true } },
      versions: { orderBy: { versionNo: "asc" }, include: { items: { orderBy: { sortOrder: "asc" } }, questions: { orderBy: { createdAt: "asc" } } } },
      orders: { select: { id: true, number: true, title: true, status: true, quoteVersionId: true } },
    },
  });
  if (!quote) notFound();
  const [agency, owner] = await Promise.all([getAgency(), quote.ownerId ? db.user.findUnique({ where: { id: quote.ownerId }, select: { id: true, name: true } }) : null]);
  return {
    user,
    quote,
    owner,
    agency,
    today: todayFn(agency.timezone),
    perms: {
      manage: can(user, "sales.manage"),
      margins: can(user, "finance.margins"),
      customers: can(user, "customers.view"),
      catalog: can(user, "catalog.manage"),
    },
  };
});

export type QuoteFile = Awaited<ReturnType<typeof loadQuoteFile>>;
export type QuoteVersionRow = QuoteFile["quote"]["versions"][number];
export type QuoteItemRow = QuoteVersionRow["items"][number];

export interface CatalogEntry {
  id: string;
  name: string;
  domain: string;
  description: string;
  unit: string;
  billing: "ONE_TIME" | "MONTHLY";
  costKind: "FEE" | "THIRD_PARTY" | "MEDIA_BUDGET";
  pricingModel: string;
  /** Listenpreis am Preisstichtag; null, wenn für diesen Tag noch kein Preis gilt. */
  listPriceCents: number | null;
  /** Individuell vereinbarter Preis dieses Kunden am Preisstichtag. */
  customerPriceCents: number | null;
  tiers: PriceTier[];
  optionalByDefault: boolean;
  variantGroup: string | null;
}

/** Der Katalog, wie er für diesen Kunden am Preisstichtag gilt (zur Anzeige im Auswahldialog). */
export async function loadCatalog(companyId: string, date: Date): Promise<CatalogEntry[]> {
  const [services, customerPrices] = await Promise.all([
    db.service.findMany({
      where: { archivedAt: null },
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
      include: { priceVersions: { where: { validFrom: { lte: date } }, orderBy: { validFrom: "desc" }, take: 1 } },
    }),
    db.customerPrice.findMany({ where: { companyId, validFrom: { lte: date }, OR: [{ validUntil: null }, { validUntil: { gte: date } }] }, orderBy: { validFrom: "desc" } }),
  ]);
  return services.map((service) => {
    const version = service.priceVersions[0] ?? null;
    const customer = customerPrices.find((c) => c.serviceId === service.id) ?? null;
    return {
      id: service.id,
      name: service.name,
      domain: service.domain,
      description: service.description,
      unit: service.unit,
      billing: service.billing,
      costKind: service.costKind,
      pricingModel: service.pricingModel,
      listPriceCents: version?.unitPriceCents ?? null,
      customerPriceCents: customer?.unitPriceCents ?? null,
      tiers: version ? parseTiers(version.tiers) : [],
      optionalByDefault: service.optionalByDefault,
      variantGroup: service.variantGroup,
    };
  });
}

export async function loadPackages() {
  return db.package.findMany({
    where: { archivedAt: null },
    orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
    include: { items: { orderBy: { sortOrder: "asc" }, include: { service: { select: { name: true, archivedAt: true, unit: true } } } } },
  });
}

/** Meilensteine aus den veröffentlichten Arbeitsabläufen der angebotenen Leistungen – für Zahlungspläne. */
export async function loadMilestoneOptions(serviceIds: string[]): Promise<{ key: string; title: string }[]> {
  if (serviceIds.length === 0) return [];
  const services = await db.service.findMany({
    where: { id: { in: serviceIds }, templateId: { not: null } },
    select: { template: { select: { versions: { where: { status: "PUBLISHED" }, orderBy: { versionNo: "desc" }, take: 1, select: { definition: true } } } } },
  });
  const options = new Map<string, string>();
  for (const service of services) {
    const definition = service.template?.versions[0]?.definition;
    if (!definition) continue;
    for (const milestone of parseTemplate(definition).milestones) if (!options.has(milestone.key)) options.set(milestone.key, milestone.title);
  }
  return [...options].map(([key, title]) => ({ key, title }));
}

export interface VersionChange {
  kind: "added" | "removed" | "changed";
  title: string;
  details: string[];
}

type DiffItem = Pick<QuoteItemRow, "serviceId" | "title" | "description" | "quantityMilli" | "unit" | "unitPriceCents" | "discountBp" | "taxRateBp" | "isOptional" | "optionGroup" | "selected" | "billing">;

/** Was sich zwischen zwei Fassungen an den Positionen geändert hat. */
export function diffVersions(previous: DiffItem[], next: DiffItem[]): VersionChange[] {
  const keyed = (items: DiffItem[]) => {
    const seen = new Map<string, number>();
    return items.map((item) => {
      const base = item.serviceId ?? `frei:${item.title}`;
      const n = seen.get(base) ?? 0;
      seen.set(base, n + 1);
      return [`${base}#${n}`, item] as const;
    });
  };
  const before = new Map(keyed(previous));
  const after = keyed(next);
  const changes: VersionChange[] = [];
  for (const [key, item] of after) {
    const old = before.get(key);
    if (!old) {
      changes.push({ kind: "added", title: item.title, details: [`${formatQuantity(item.quantityMilli)} ${item.unit} zu ${formatMoney(item.unitPriceCents)}`] });
      continue;
    }
    before.delete(key);
    const details: string[] = [];
    if (old.title !== item.title) details.push(`Bezeichnung: vorher „${old.title}“`);
    if (old.quantityMilli !== item.quantityMilli) details.push(`Menge ${formatQuantity(old.quantityMilli)} → ${formatQuantity(item.quantityMilli)}`);
    if (old.unitPriceCents !== item.unitPriceCents) details.push(`Einzelpreis ${formatMoney(old.unitPriceCents)} → ${formatMoney(item.unitPriceCents)}`);
    if (old.discountBp !== item.discountBp) details.push(`Rabatt ${formatPercent(old.discountBp)} → ${formatPercent(item.discountBp)}`);
    if (old.taxRateBp !== item.taxRateBp) details.push(`Umsatzsteuer ${formatPercent(old.taxRateBp)} → ${formatPercent(item.taxRateBp)}`);
    if (old.isOptional !== item.isOptional) details.push(item.isOptional ? "jetzt optional" : "jetzt fester Bestandteil");
    if ((old.optionGroup ?? "") !== (item.optionGroup ?? "")) details.push(item.optionGroup ? `Variante „${item.optionGroup}“` : "keine Variante mehr");
    if (old.selected !== item.selected) details.push(item.selected ? "jetzt vorgewählt" : "nicht mehr vorgewählt");
    if (old.description !== item.description) details.push("Beschreibung geändert");
    if (details.length === 0 && lineNet(old) !== lineNet(item)) details.push(`Netto ${formatMoney(lineNet(old))} → ${formatMoney(lineNet(item))}`);
    if (details.length) changes.push({ kind: "changed", title: item.title, details });
  }
  for (const item of before.values()) changes.push({ kind: "removed", title: item.title, details: [`${formatQuantity(item.quantityMilli)} ${item.unit} zu ${formatMoney(item.unitPriceCents)}`] });
  return changes;
}

export { parsePaymentPlan };
