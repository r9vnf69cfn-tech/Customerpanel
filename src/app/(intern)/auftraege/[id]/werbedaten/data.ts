import "server-only";
import { addDays, addMonths, endOfMonth, startOfMonth } from "@/lib/dates";
import { db } from "@/lib/db";
import { accountStatus, adsAlerts, adsContext, dailyTotals, sumPeriod, type AdsPlatform } from "@/server/ads-data";

// Abfragen der Seite „Werbedaten“. Der Auftrag ist bereits über `loadOrderFile` geprüft; gelesen
// werden nur Konten, die Leistungen dieses Auftrags zugeordnet sind.

export const RANGES = ["30", "monat", "vormonat", "alles"] as const;
export type RangeKey = (typeof RANGES)[number];
export const RANGE_LABEL: Record<RangeKey, string> = { "30": "Letzte 30 Tage", monat: "Laufender Monat", vormonat: "Vormonat", alles: "Gesamter Zeitraum" };

export function rangeDates(range: RangeKey, today: Date, first: Date | null): { from: Date; to: Date } {
  if (range === "monat") return { from: startOfMonth(today), to: today };
  if (range === "vormonat") {
    const month = addMonths(startOfMonth(today), -1);
    return { from: month, to: endOfMonth(month) };
  }
  if (range === "alles") return { from: first ?? addDays(today, -29), to: today };
  return { from: addDays(today, -29), to: today };
}

export const PAGE_SIZE = 50;

export async function loadWerbedaten(orderId: string, platform: AdsPlatform, today: Date, filter: { range: RangeKey; campaign: string | null; page: number }) {
  const context = await adsContext(orderId, platform);
  const ids = context.accounts.map((a) => a.id);
  const [status, alerts] = await Promise.all([accountStatus(ids, today), adsAlerts(context, today)]);
  const first = status.map((s) => s.firstDate).filter((d): d is Date => !!d).sort((a, b) => a.getTime() - b.getTime())[0] ?? null;
  const { from, to } = rangeDates(filter.range, today, first);
  const where = { adsAccountId: { in: ids }, date: { gte: from, lte: to }, ...(filter.campaign !== null ? { entityKey: filter.campaign } : {}) };
  const [rows, total, campaigns, all, batches] = await Promise.all([
    db.metricDaily.findMany({ where, orderBy: [{ date: "desc" }, { entityLabel: "asc" }], skip: (filter.page - 1) * PAGE_SIZE, take: PAGE_SIZE }),
    db.metricDaily.count({ where }),
    db.metricDaily.groupBy({ by: ["entityKey", "entityLabel"], where: { adsAccountId: { in: ids } }, orderBy: { entityKey: "asc" } }),
    db.metricDaily.findMany({ where, select: { date: true, entityKey: true, source: true, impressions: true, clicks: true, costCents: true, conversions: true, conversionValueCents: true, reach: true } }),
    db.importBatch.findMany({ where: { scopeKey: { in: ids }, status: "COMMITTED" }, orderBy: { committedAt: "desc" }, take: 8 }),
  ]);
  const creators = await db.user.findMany({ where: { id: { in: batches.map((b) => b.createdById).filter((id): id is string => !!id) } }, select: { id: true, name: true } });
  // Zeitraum der Summen: vorhandene Daten zählen, Tage ohne Daten werden als fehlend genannt.
  const totals = sumPeriod(dailyTotals(all), from, to);
  const campaignOptions = [...new Map(campaigns.map((c) => [c.entityKey, c.entityLabel ?? (c.entityKey ? c.entityKey : "Konto gesamt")])).entries()].map(([value, label]) => ({ value: value || "-", label }));
  return { context, status, alerts, from, to, rows, total, totals, campaignOptions, batches: batches.map((b) => ({ ...b, createdBy: creators.find((u) => u.id === b.createdById)?.name ?? null })) };
}
