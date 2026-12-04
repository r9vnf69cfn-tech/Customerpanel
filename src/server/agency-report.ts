import "server-only";
import { invoiceScope } from "@/app/(intern)/finanzen/scope";
import type { Prisma } from "@/generated/prisma/client";
import { companyScope, orderScope } from "@/lib/access";
import { addDays, daysBetween, isoDay } from "@/lib/dates";
import { db } from "@/lib/db";
import { DOMAIN } from "@/lib/labels";
import { hasPermission } from "@/lib/permissions";
import type { SessionUser } from "@/lib/session";
import { PASS_THROUGH_CATEGORY } from "@/server/expenses";
import { timeScope } from "@/server/time";

// Agenturauswertung für einen Zeitraum.
//
// Umsatz        = Nettobeträge der Positionen aller ausgestellten Belege mit Belegdatum im
//                 Zeitraum (Stornos und Korrekturen mit ihrem Vorzeichen) – ohne Werbebudget.
//                 Werbebudget ist nie Umsatz: Zahlt der Kunde direkt an die Plattform, gibt es
//                 dazu keinen Beleg; läuft es über die Agentur, steht es getrennt als
//                 durchlaufender Posten.
// Deckungsbeitrag = Umsatz − Arbeitskosten (erfasste Zeit × Kostensatz, ohne „intern“) −
//                 Fremdkosten (Ausgaben ohne durchlaufendes Werbebudget). Zeit ohne Kostensatz
//                 fehlt in den Kosten und wird ausgewiesen, nicht als 0 gerechnet.
// Jede Zahl lässt sich auf Belege, Zeiteinträge oder Vorgänge zurückführen (`detail`-Funktionen).

export interface AgencyPeriod {
  from: Date;
  to: Date;
}

export interface AgencyPerms {
  finance: boolean;
  margins: boolean;
  allTimes: boolean;
}

export function agencyPerms(user: SessionUser): AgencyPerms {
  return { finance: hasPermission(user, "finance.view"), margins: hasPermission(user, "finance.margins"), allTimes: hasPermission(user, "time.view_all") };
}

export const NO_DOMAIN = "NONE";
const domainLabel = (key: string) => (key === NO_DOMAIN ? "Ohne Leistung" : (DOMAIN[key] ?? key));

export interface RevenueLine {
  invoiceId: string;
  invoiceNumber: string | null;
  invoiceType: string;
  issueDate: Date;
  companyId: string;
  company: string;
  orderId: string | null;
  orderNumber: string | null;
  domain: string;
  title: string;
  netCents: number;
  /** Durchlaufendes Werbebudget – kein Umsatz. */
  media: boolean;
}

export interface GroupRow {
  key: string;
  label: string;
  revenueCents: number | null;
  /** Nur mit Recht „Kalkulation ansehen“. */
  labourCents: number | null;
  externalCents: number | null;
  marginCents: number | null;
  marginBp: number | null;
  minutes: number;
  unratedMinutes: number;
}

export interface HoursRow {
  key: string;
  orderId: string;
  orderNumber: string;
  company: string;
  itemId: string | null;
  title: string;
  domain: string;
  monthly: boolean;
  /** Geplant: einmalige Leistung insgesamt, laufende Leistung je angefangenem Monat des Zeitraums. `null` = keine Planung hinterlegt. */
  plannedMinutes: number | null;
  /** Vergleichswert zur Planung: einmalig alles bis zum Ende des Zeitraums, laufend die Zeit im Zeitraum. */
  actualMinutes: number;
  /** Davon im gewählten Zeitraum erfasst. */
  periodMinutes: number;
}

export interface RevisionRow {
  orderId: string;
  orderNumber: string;
  company: string;
  title: string;
  included: number;
  used: number;
  inPeriod: number;
  uncounted: number;
}

export interface BlockerRow {
  id: string;
  orderId: string;
  orderNumber: string;
  company: string;
  kind: string;
  what: string;
  blocks: string | null;
  days: number;
  href: string;
}

export interface UtilizationRow {
  userId: string;
  name: string;
  /** Verfügbare Zeit bis höchstens heute: Arbeitstage ohne Feiertage und Abwesenheiten. */
  availableMinutes: number;
  absentDays: number;
  billableMinutes: number;
  goodwillMinutes: number;
  internalMinutes: number;
}

export interface AgencyReport {
  period: AgencyPeriod;
  perms: AgencyPerms;
  revenue: { totalCents: number; mediaCents: number; invoiceNetCents: number; invoiceCount: number; lines: RevenueLine[] } | null;
  margin: { labourCents: number; externalCents: number; marginCents: number; marginBp: number | null; unratedMinutes: number } | null;
  byCustomer: GroupRow[];
  byDomain: GroupRow[];
  hours: HoursRow[];
  revisions: RevisionRow[];
  blockers: { open: BlockerRow[]; byKind: { kind: string; count: number; oldestDays: number }[]; resolvedInPeriod: number; resolvedAvgDays: number | null };
  utilization: UtilizationRow[];
}

const bp = (part: number, whole: number): number | null => (whole > 0 ? Math.round((part * 10000) / whole) : null);

function monthsTouched(from: Date, to: Date): number {
  if (to.getTime() < from.getTime()) return 0;
  return (to.getUTCFullYear() - from.getUTCFullYear()) * 12 + to.getUTCMonth() - from.getUTCMonth() + 1;
}

function timeWhere(user: SessionUser, period: AgencyPeriod): Prisma.TimeEntryWhereInput {
  return { AND: [timeScope(user), { OR: [{ orderId: null }, { order: { is: orderScope(user) } }] }], running: false, date: { gte: period.from, lte: period.to } };
}

/** Positionen der Belege im Zeitraum, mit Kunde und Leistungsbereich. */
async function revenueLines(user: SessionUser, period: AgencyPeriod): Promise<{ lines: RevenueLine[]; invoiceNetCents: number; invoiceCount: number }> {
  const invoices = await db.invoice.findMany({
    where: { AND: [invoiceScope(user), { status: { not: "DRAFT" }, issueDate: { gte: period.from, lte: period.to } }] },
    orderBy: [{ issueDate: "asc" }, { number: "asc" }],
    select: {
      id: true,
      number: true,
      type: true,
      issueDate: true,
      netCents: true,
      companyId: true,
      company: { select: { name: true } },
      order: { select: { id: true, number: true } },
      lines: { orderBy: { sortOrder: "asc" }, select: { title: true, netCents: true, costKind: true, kind: true, orderItemId: true, billableItem: { select: { orderItemId: true } } } },
    },
  });
  const itemIds = [...new Set(invoices.flatMap((i) => i.lines.map((l) => l.orderItemId ?? l.billableItem?.orderItemId)).filter((id): id is string => !!id))];
  const items = itemIds.length ? await db.orderItem.findMany({ where: { id: { in: itemIds } }, select: { id: true, domain: true } }) : [];
  const domainOf = new Map(items.map((i) => [i.id, i.domain as string]));
  const lines: RevenueLine[] = [];
  for (const invoice of invoices) {
    for (const line of invoice.lines) {
      if (line.kind === "INFO") continue;
      const itemId = line.orderItemId ?? line.billableItem?.orderItemId ?? null;
      lines.push({
        invoiceId: invoice.id,
        invoiceNumber: invoice.number,
        invoiceType: invoice.type,
        issueDate: invoice.issueDate!,
        companyId: invoice.companyId,
        company: invoice.company.name,
        orderId: invoice.order?.id ?? null,
        orderNumber: invoice.order?.number ?? null,
        domain: (itemId && domainOf.get(itemId)) || NO_DOMAIN,
        title: line.title,
        netCents: line.netCents,
        media: line.costKind === "MEDIA_BUDGET",
      });
    }
  }
  return { lines, invoiceNetCents: invoices.reduce((sum, i) => sum + i.netCents, 0), invoiceCount: invoices.length };
}

export async function loadAgencyReport(user: SessionUser, period: AgencyPeriod, today: Date): Promise<AgencyReport> {
  const perms = agencyPerms(user);
  const scopedOrder: Prisma.OrderWhereInput = { AND: [orderScope(user), { company: companyScope(user) }] };
  const [revenueData, entries, expenses, items, cumulative, rounds, blockers, resolved, people, absences, holidays] = await Promise.all([
    perms.finance ? revenueLines(user, period) : Promise.resolve(null),
    db.timeEntry.findMany({
      where: timeWhere(user, period),
      select: { userId: true, minutes: true, kind: true, costRateCents: true, orderItemId: true, orderId: true, companyId: true, user: { select: { costRateCents: true } }, order: { select: { companyId: true } }, orderItem: { select: { domain: true } } },
    }),
    perms.margins
      ? db.expense.findMany({ where: { date: { gte: period.from, lte: period.to }, OR: [{ orderId: null }, { order: { is: orderScope(user) } }] }, select: { netCents: true, category: true, companyId: true, order: { select: { companyId: true } }, orderItem: { select: { domain: true } } } })
      : Promise.resolve([]),
    db.orderItem.findMany({
      where: { status: { not: "CANCELLED" }, costKind: "FEE", order: { AND: [scopedOrder, { status: { not: "CANCELLED" } }] }, OR: [{ plannedMinutes: { not: null } }, { timeEntries: { some: { date: { lte: period.to } } } }] },
      select: { id: true, title: true, domain: true, billing: true, plannedMinutes: true, includedRevisions: true, startDate: true, endDate: true, order: { select: { id: true, number: true, status: true, startDate: true, completedAt: true, company: { select: { name: true } } } } },
    }),
    db.timeEntry.groupBy({ by: ["orderItemId"], where: { AND: [timeScope(user), { order: { is: orderScope(user) } }], running: false, kind: { not: "INTERNAL" }, orderItemId: { not: null }, date: { lte: period.to } }, _sum: { minutes: true } }),
    db.revisionRound.findMany({ where: { openedAt: { lt: addDays(period.to, 1) }, orderItem: { order: scopedOrder } }, select: { orderItemId: true, countsAgainstIncluded: true, openedAt: true } }),
    db.blocker.findMany({
      where: { resolvedAt: null, order: scopedOrder },
      orderBy: { createdAt: "asc" },
      select: {
        id: true,
        createdAt: true,
        note: true,
        materialRequestId: true,
        accessGrantId: true,
        queryId: true,
        approvalRequestId: true,
        briefingId: true,
        materialRequest: { select: { title: true } },
        query: { select: { subject: true } },
        approvalRequest: { select: { title: true } },
        task: { select: { title: true } },
        milestone: { select: { title: true } },
        order: { select: { id: true, number: true, company: { select: { name: true } } } },
      },
    }),
    db.blocker.findMany({ where: { resolvedAt: { gte: period.from, lt: addDays(period.to, 1) }, order: scopedOrder }, select: { createdAt: true, resolvedAt: true } }),
    db.user.findMany({ where: { active: true, role: { in: ["OWNER", "PROJECT_LEAD", "STAFF", "ACCOUNTING", "FREELANCER"] }, ...(perms.allTimes ? {} : { id: user.id }) }, orderBy: { name: "asc" }, select: { id: true, name: true, weeklyMinutes: true } }),
    db.absence.findMany({ where: { toDate: { gte: period.from }, fromDate: { lte: period.to } }, select: { userId: true, fromDate: true, toDate: true } }),
    db.holiday.findMany({ where: { date: { gte: period.from, lte: period.to } }, select: { date: true } }),
  ]);

  // ── Umsatz und Deckungsbeitrag je Kunde und Leistungsbereich ──
  const groups = { customer: new Map<string, GroupRow>(), domain: new Map<string, GroupRow>() };
  const group = (kind: "customer" | "domain", key: string, label: string): GroupRow => {
    const map = groups[kind];
    let row = map.get(key);
    if (!row) {
      row = { key, label, revenueCents: perms.finance ? 0 : null, labourCents: perms.margins ? 0 : null, externalCents: perms.margins ? 0 : null, marginCents: null, marginBp: null, minutes: 0, unratedMinutes: 0 };
      map.set(key, row);
    }
    return row;
  };
  let totalCents = 0;
  let mediaCents = 0;
  for (const line of revenueData?.lines ?? []) {
    if (line.media) {
      mediaCents += line.netCents;
      continue;
    }
    totalCents += line.netCents;
    group("customer", line.companyId, line.company).revenueCents! += line.netCents;
    group("domain", line.domain, domainLabel(line.domain)).revenueCents! += line.netCents;
  }

  const companyIds = [...new Set([...entries.map((e) => e.order?.companyId ?? e.companyId), ...expenses.map((e) => e.order?.companyId ?? e.companyId)].filter((id): id is string => !!id))];
  const companies = companyIds.length ? await db.company.findMany({ where: { AND: [companyScope(user), { id: { in: companyIds } }] }, select: { id: true, name: true } }) : [];
  const companyName = new Map(companies.map((c) => [c.id, c.name]));
  const NO_CUSTOMER = "NONE";

  let labourCents = 0;
  let unratedMinutes = 0;
  const perUser = new Map<string, { billable: number; goodwill: number; internal: number }>();
  for (const entry of entries) {
    const mine = perUser.get(entry.userId) ?? { billable: 0, goodwill: 0, internal: 0 };
    if (entry.kind === "INTERNAL") mine.internal += entry.minutes;
    else if (entry.kind === "GOODWILL") mine.goodwill += entry.minutes;
    else mine.billable += entry.minutes;
    perUser.set(entry.userId, mine);
    if (entry.kind === "INTERNAL") continue; // interne Zeit zählt nicht zu den Arbeitskosten der Aufträge
    const companyId = entry.order?.companyId ?? entry.companyId;
    const customer = companyId && companyName.has(companyId) ? group("customer", companyId, companyName.get(companyId)!) : group("customer", NO_CUSTOMER, "Ohne Kunde");
    const domainKey = entry.orderItem?.domain ?? NO_DOMAIN;
    const domain = group("domain", domainKey, domainLabel(domainKey));
    const rate = entry.costRateCents ?? entry.user.costRateCents ?? null;
    for (const row of [customer, domain]) {
      row.minutes += entry.minutes;
      if (rate === null) row.unratedMinutes += entry.minutes;
      else if (row.labourCents !== null) row.labourCents += Math.round((entry.minutes * rate) / 60);
    }
    if (rate === null) unratedMinutes += entry.minutes;
    else labourCents += Math.round((entry.minutes * rate) / 60);
  }
  let externalCents = 0;
  for (const expense of expenses) {
    if (expense.category === PASS_THROUGH_CATEGORY) continue; // ausgelegtes Werbebudget ist kein Aufwand
    externalCents += expense.netCents;
    const companyId = expense.order?.companyId ?? expense.companyId;
    const customer = companyId && companyName.has(companyId) ? group("customer", companyId, companyName.get(companyId)!) : group("customer", NO_CUSTOMER, "Ohne Kunde");
    const domainKey = expense.orderItem?.domain ?? NO_DOMAIN;
    customer.externalCents! += expense.netCents;
    group("domain", domainKey, domainLabel(domainKey)).externalCents! += expense.netCents;
  }
  const finish = (rows: GroupRow[]) => {
    for (const row of rows) {
      if (perms.finance && perms.margins) {
        row.marginCents = row.revenueCents! - row.labourCents! - row.externalCents!;
        row.marginBp = bp(row.marginCents, row.revenueCents!);
      }
    }
    return rows.sort((a, b) => (b.revenueCents ?? 0) - (a.revenueCents ?? 0) || b.minutes - a.minutes || a.label.localeCompare(b.label, "de"));
  };
  const marginCents = totalCents - labourCents - externalCents;

  // ── Geplante gegenüber tatsächlichen Stunden je Leistung ──
  const cumulativeOf = new Map(cumulative.map((c) => [c.orderItemId!, c._sum.minutes ?? 0]));
  const periodOf = new Map<string, number>();
  const looseOf = new Map<string, number>();
  for (const entry of entries) {
    if (entry.kind === "INTERNAL") continue;
    if (entry.orderItemId) periodOf.set(entry.orderItemId, (periodOf.get(entry.orderItemId) ?? 0) + entry.minutes);
    else if (entry.orderId) looseOf.set(entry.orderId, (looseOf.get(entry.orderId) ?? 0) + entry.minutes);
  }
  const hours: HoursRow[] = [];
  for (const item of items) {
    const monthly = item.billing === "MONTHLY";
    const inPeriod = periodOf.get(item.id) ?? 0;
    const total = cumulativeOf.get(item.id) ?? 0;
    let planned: number | null = item.plannedMinutes;
    if (monthly && planned !== null) {
      const start = item.startDate ?? item.order.startDate ?? period.from;
      const from = start.getTime() > period.from.getTime() ? start : period.from;
      const to = item.endDate && item.endDate.getTime() < period.to.getTime() ? item.endDate : period.to;
      planned = planned * monthsTouched(from, to);
    }
    const actual = monthly ? inPeriod : total;
    // Abgeschlossene Aufträge ohne Zeit im Zeitraum gehören nicht in die Auswertung des Zeitraums.
    if (inPeriod === 0 && (item.order.status === "COMPLETED" || (monthly && !planned) || (!monthly && total === 0 && item.order.status !== "ACTIVE"))) continue;
    hours.push({ key: item.id, orderId: item.order.id, orderNumber: item.order.number, company: item.order.company.name, itemId: item.id, title: item.title, domain: item.domain, monthly, plannedMinutes: planned, actualMinutes: actual, periodMinutes: inPeriod });
  }
  if (looseOf.size) {
    const orders = await db.order.findMany({ where: { AND: [scopedOrder, { id: { in: [...looseOf.keys()] } }] }, select: { id: true, number: true, company: { select: { name: true } } } });
    for (const order of orders) hours.push({ key: `auftrag-${order.id}`, orderId: order.id, orderNumber: order.number, company: order.company.name, itemId: null, title: "Ohne Zuordnung zu einer Leistung", domain: NO_DOMAIN, monthly: false, plannedMinutes: null, actualMinutes: looseOf.get(order.id)!, periodMinutes: looseOf.get(order.id)! });
  }
  hours.sort((a, b) => a.orderNumber.localeCompare(b.orderNumber) || Number(a.itemId === null) - Number(b.itemId === null) || a.title.localeCompare(b.title, "de"));

  // ── Korrekturrunden ──
  const revisions: RevisionRow[] = [];
  for (const item of items) {
    const mine = rounds.filter((r) => r.orderItemId === item.id);
    if (item.includedRevisions === 0 && mine.length === 0) continue;
    revisions.push({
      orderId: item.order.id,
      orderNumber: item.order.number,
      company: item.order.company.name,
      title: item.title,
      included: item.includedRevisions,
      used: mine.filter((r) => r.countsAgainstIncluded).length,
      inPeriod: mine.filter((r) => r.openedAt.getTime() >= period.from.getTime()).length,
      uncounted: mine.filter((r) => !r.countsAgainstIncluded).length,
    });
  }
  revisions.sort((a, b) => b.used - b.included - (a.used - a.included) || a.orderNumber.localeCompare(b.orderNumber));

  // ── Engpässe: was Arbeit gerade aufhält ──
  const open: BlockerRow[] = blockers.map((b) => {
    const base = `/auftraege/${b.order.id}`;
    const [kind, what, href] = b.materialRequestId
      ? ["Material", b.materialRequest?.title ?? "Material", `${base}/material#material-${b.materialRequestId}`]
      : b.accessGrantId
        ? ["Zugang", "Zugang des Kunden", `${base}/material#zugang-${b.accessGrantId}`]
        : b.queryId
          ? ["Rückfrage", b.query?.subject ?? "Rückfrage", `${base}/material#rueckfrage-${b.queryId}`]
          : b.approvalRequestId
            ? ["Freigabe", b.approvalRequest?.title ?? "Freigabe", `${base}/freigaben/${b.approvalRequestId}`]
            : b.briefingId
              ? ["Briefing", "Briefing des Kunden", `${base}/material#briefing`]
              : ["Sonstiges", b.note ?? "Blockierung", base];
    return { id: b.id, orderId: b.order.id, orderNumber: b.order.number, company: b.order.company.name, kind, what, blocks: b.task?.title ?? b.milestone?.title ?? null, days: Math.max(0, daysBetween(b.createdAt, today)), href };
  });
  const kinds = new Map<string, { kind: string; count: number; oldestDays: number }>();
  for (const row of open) {
    const k = kinds.get(row.kind) ?? { kind: row.kind, count: 0, oldestDays: 0 };
    k.count++;
    k.oldestDays = Math.max(k.oldestDays, row.days);
    kinds.set(row.kind, k);
  }
  const resolvedDays = resolved.map((r) => Math.max(0, daysBetween(r.createdAt, r.resolvedAt!)));

  // ── Auslastung ──
  const end = period.to.getTime() > today.getTime() ? today : period.to;
  const holidaySet = new Set(holidays.map((h) => isoDay(h.date)));
  const utilization: UtilizationRow[] = people.map((person) => {
    const mine = absences.filter((a) => a.userId === person.id);
    let workDays = 0;
    let absentDays = 0;
    for (let d = period.from; d.getTime() <= end.getTime(); d = addDays(d, 1)) {
      const weekday = d.getUTCDay();
      if (weekday === 0 || weekday === 6 || holidaySet.has(isoDay(d))) continue;
      if (mine.some((a) => a.fromDate.getTime() <= d.getTime() && d.getTime() <= a.toDate.getTime())) absentDays++;
      else workDays++;
    }
    const booked = perUser.get(person.id) ?? { billable: 0, goodwill: 0, internal: 0 };
    return { userId: person.id, name: person.name, availableMinutes: Math.round((person.weeklyMinutes / 5) * workDays), absentDays, billableMinutes: booked.billable, goodwillMinutes: booked.goodwill, internalMinutes: booked.internal };
  });

  return {
    period,
    perms,
    revenue: revenueData ? { totalCents, mediaCents, invoiceNetCents: revenueData.invoiceNetCents, invoiceCount: revenueData.invoiceCount, lines: revenueData.lines } : null,
    margin: perms.finance && perms.margins ? { labourCents, externalCents, marginCents, marginBp: bp(marginCents, totalCents), unratedMinutes } : null,
    byCustomer: finish([...groups.customer.values()]),
    byDomain: finish([...groups.domain.values()]),
    hours,
    revisions,
    blockers: { open, byKind: [...kinds.values()].sort((a, b) => b.count - a.count), resolvedInPeriod: resolved.length, resolvedAvgDays: resolvedDays.length ? Math.round((resolvedDays.reduce((s, d) => s + d, 0) * 10) / resolvedDays.length) / 10 : null },
    utilization,
  };
}

export interface TimeDetailRow {
  id: string;
  date: Date;
  person: string;
  userId: string;
  minutes: number;
  kind: string;
  activity: string;
  description: string;
  order: { id: string; number: string } | null;
  item: string | null;
  /** Nur mit Recht „Kalkulation ansehen“. */
  costCents: number | null;
}

/** Zeiteinträge hinter einer Zahl der Auswertung. */
export async function timeDetail(user: SessionUser, period: AgencyPeriod, filter: { orderItemId?: string; orderId?: string; userId?: string; companyId?: string; domain?: string; cumulative?: boolean }): Promise<TimeDetailRow[]> {
  const margins = hasPermission(user, "finance.margins");
  const base = timeWhere(user, filter.cumulative ? { from: new Date(0), to: period.to } : period);
  const where: Prisma.TimeEntryWhereInput = {
    ...base,
    ...(filter.orderItemId ? { orderItemId: filter.orderItemId } : {}),
    ...(filter.orderId ? { orderId: filter.orderId, orderItemId: null } : {}),
    ...(filter.userId ? { userId: filter.userId } : {}),
    ...(filter.companyId ? { kind: { not: "INTERNAL" }, AND: [...(base.AND as Prisma.TimeEntryWhereInput[]), { OR: [{ order: { is: { companyId: filter.companyId } } }, { orderId: null, companyId: filter.companyId }] }] } : {}),
    ...(filter.domain ? { kind: { not: "INTERNAL" }, ...(filter.domain === NO_DOMAIN ? { orderItemId: null } : { orderItem: { is: { domain: filter.domain as never } } }) } : {}),
  };
  const rows = await db.timeEntry.findMany({
    where,
    orderBy: [{ date: "desc" }, { createdAt: "desc" }],
    take: 300,
    select: { id: true, date: true, minutes: true, kind: true, activityType: true, description: true, costRateCents: true, userId: true, user: { select: { name: true, costRateCents: true } }, order: { select: { id: true, number: true } }, orderItem: { select: { title: true } } },
  });
  return rows.map((r) => {
    const rate = r.costRateCents ?? r.user.costRateCents ?? null;
    return { id: r.id, date: r.date, person: r.user.name, userId: r.userId, minutes: r.minutes, kind: r.kind, activity: r.activityType, description: r.description, order: r.order, item: r.orderItem?.title ?? null, costCents: margins && rate !== null && r.kind !== "INTERNAL" ? Math.round((r.minutes * rate) / 60) : null };
  });
}
