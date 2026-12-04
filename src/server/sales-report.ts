import "server-only";
import { addDays, daysBetween, toDay, zonedInstant } from "@/lib/dates";
import { db } from "@/lib/db";
import { isDirectMedia, itemNet } from "@/lib/quote-calc";
import type { Prisma } from "@/generated/prisma/client";

// Vertriebsauswertung. Grundlage sind die Anfragen, die im Zeitraum eingegangen sind, und die
// Angebote, die im Zeitraum angenommen wurden. Zusammengeführte und unerwünschte Anfragen
// zählen nicht. Wo nichts entschieden ist, bleibt die Quote leer – nie 0 %.

export interface SalesPeriod {
  /** Kalendertage, beide einschließlich. */
  from: Date;
  to: Date;
}

/** Zeitpunkte, zwischen denen ein Ereignis liegen muss, um in den Zeitraum zu fallen (Ortszeit der Agentur). */
export function periodBounds(period: SalesPeriod): { gte: Date; lt: Date } {
  return { gte: zonedInstant(period.from, "00:00"), lt: zonedInstant(addDays(period.to, 1), "00:00") };
}

/** Filter für die Anfragen, die in die Auswertung eingehen – dieselbe Bedingung nutzt die Liste dahinter. */
export function reportLeadWhere(period: SalesPeriod): Prisma.LeadWhereInput {
  return { status: { in: ["OPEN", "WON", "LOST"] }, createdAt: periodBounds(period) };
}

export interface RateRow {
  key: string;
  label: string;
  received: number;
  open: number;
  won: number;
  lost: number;
  /** Gewonnen ÷ entschieden, in Basispunkten; null, solange nichts entschieden ist. */
  closeRateBp: number | null;
}

export interface SoldRow {
  key: string;
  title: string;
  /** Anzahl angenommener Angebote, die diese Leistung enthalten. */
  quotes: number;
  oneTimeNetCents: number;
  monthlyNetCents: number;
}

export interface SalesReport {
  period: SalesPeriod;
  total: RateRow;
  bySource: RateRow[];
  /** Angefragte Leistungen; eine Anfrage kann mehrere nennen. */
  byRequested: RateRow[];
  byReason: { key: string; label: string; count: number }[];
  daysToClose: { count: number; median: number | null; shortest: number | null; longest: number | null };
  sold: SoldRow[];
  acceptedQuotes: number;
}

const rate = (won: number, lost: number) => (won + lost > 0 ? Math.round((won * 10000) / (won + lost)) : null);

function rateRows<T>(leads: T[], keysOf: (lead: T) => string[], statusOf: (lead: T) => string): RateRow[] {
  const rows = new Map<string, RateRow>();
  for (const lead of leads) {
    for (const key of keysOf(lead)) {
      const row = rows.get(key) ?? { key, label: key, received: 0, open: 0, won: 0, lost: 0, closeRateBp: null };
      row.received += 1;
      const status = statusOf(lead);
      if (status === "WON") row.won += 1;
      else if (status === "LOST") row.lost += 1;
      else row.open += 1;
      rows.set(key, row);
    }
  }
  return [...rows.values()].map((row) => ({ ...row, closeRateBp: rate(row.won, row.lost) })).sort((a, b) => b.received - a.received || a.label.localeCompare(b.label, "de"));
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}

/** Schlüssel einer verkauften Leistung: die Katalogleistung, sonst der Titel der freien Position. */
export function soldKey(item: { serviceId: string | null; title: string }): string {
  return item.serviceId ? `s:${item.serviceId}` : `t:${item.title.trim().toLowerCase()}`;
}

export const NO_SERVICE = "(keine Leistung genannt)";

async function acceptedVersions(period: SalesPeriod, quoteScope: Prisma.QuoteWhereInput) {
  return db.quoteVersion.findMany({
    where: { status: "ACCEPTED", acceptedAt: periodBounds(period), quote: quoteScope },
    orderBy: { acceptedAt: "desc" },
    select: {
      id: true,
      versionNo: true,
      acceptedAt: true,
      confirmedNetCents: true,
      confirmedMonthlyNetCents: true,
      quote: { select: { id: true, number: true, title: true, company: { select: { name: true } } } },
      items: { where: { selected: true }, select: { serviceId: true, title: true, quantityMilli: true, unitPriceCents: true, discountBp: true, billing: true, costKind: true, mediaPayer: true, service: { select: { name: true } } } },
    },
  });
}

/**
 * Auswertung für einen Zeitraum. `quoteScope` begrenzt die Angebote auf das, was der Betrachter
 * sehen darf (Kunden in seinem Zugriff).
 */
export async function loadSalesReport(period: SalesPeriod, quoteScope: Prisma.QuoteWhereInput): Promise<SalesReport> {
  const [leads, versions] = await Promise.all([
    db.lead.findMany({ where: reportLeadWhere(period), select: { id: true, source: true, services: true, status: true, createdAt: true, closedAt: true, lostReasonId: true, lostReason: { select: { label: true } } } }),
    acceptedVersions(period, quoteScope),
  ]);
  const status = (lead: { status: string }) => lead.status;
  const [total] = rateRows(leads, () => ["alle"], status);
  const byReason = new Map<string, { key: string; label: string; count: number }>();
  for (const lead of leads) {
    if (lead.status !== "LOST") continue;
    const key = lead.lostReasonId ?? "ohne";
    const row = byReason.get(key) ?? { key, label: lead.lostReason?.label ?? "Ohne Angabe", count: 0 };
    row.count += 1;
    byReason.set(key, row);
  }
  const days = leads.filter((l) => l.status === "WON" && l.closedAt).map((l) => Math.max(0, daysBetween(toDay(l.createdAt), toDay(l.closedAt!))));

  const sold = new Map<string, SoldRow & { ids: Set<string> }>();
  for (const version of versions) {
    for (const item of version.items) {
      if (isDirectMedia(item)) continue;
      const key = soldKey(item);
      const row = sold.get(key) ?? { key, title: item.service?.name ?? item.title, quotes: 0, oneTimeNetCents: 0, monthlyNetCents: 0, ids: new Set<string>() };
      if (!row.ids.has(version.id)) {
        row.ids.add(version.id);
        row.quotes += 1;
      }
      if (item.billing === "MONTHLY") row.monthlyNetCents += itemNet(item);
      else row.oneTimeNetCents += itemNet(item);
      sold.set(key, row);
    }
  }

  return {
    period,
    total: total ?? { key: "alle", label: "alle", received: 0, open: 0, won: 0, lost: 0, closeRateBp: null },
    bySource: rateRows(leads, (l) => [l.source], status),
    byRequested: rateRows(leads, (l) => (l.services.length > 0 ? l.services : [NO_SERVICE]), status),
    byReason: [...byReason.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, "de")),
    daysToClose: { count: days.length, median: median(days), shortest: days.length ? Math.min(...days) : null, longest: days.length ? Math.max(...days) : null },
    sold: [...sold.values()].map(({ ids: _ids, ...row }) => row).sort((a, b) => b.quotes - a.quotes || b.oneTimeNetCents + b.monthlyNetCents - (a.oneTimeNetCents + a.monthlyNetCents)),
    acceptedQuotes: versions.length,
  };
}

export interface SoldQuote {
  quoteId: string;
  number: string;
  title: string;
  company: string;
  versionNo: number;
  acceptedAt: Date;
  oneTimeNetCents: number | null;
  monthlyNetCents: number | null;
}

/** Die angenommenen Angebote hinter einer Zahl der Auswertung – alle oder die mit einer bestimmten Leistung. */
export async function soldQuotes(period: SalesPeriod, quoteScope: Prisma.QuoteWhereInput, key?: string | null): Promise<SoldQuote[]> {
  const versions = await acceptedVersions(period, quoteScope);
  return versions
    .filter((v) => !key || v.items.some((i) => !isDirectMedia(i) && soldKey(i) === key))
    .map((v) => ({ quoteId: v.quote.id, number: v.quote.number, title: v.quote.title, company: v.quote.company.name, versionNo: v.versionNo, acceptedAt: v.acceptedAt!, oneTimeNetCents: v.confirmedNetCents, monthlyNetCents: v.confirmedMonthlyNetCents }));
}
