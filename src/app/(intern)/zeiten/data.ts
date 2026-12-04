import "server-only";
import { companyScope, orderScope } from "@/lib/access";
import { isoDay } from "@/lib/dates";
import { db } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import type { SessionUser } from "@/lib/session";
import { timeScope } from "@/server/time";
import type { Prisma, TimeKind } from "@/generated/prisma/client";

// Abfragen der Zeiterfassung. Jede Abfrage trägt `timeScope(user)` bzw. `orderScope(user)`:
// eigene Zeiten sieht jede Person, fremde nur mit „Alle Zeiten ansehen“.

export interface BookingOrder {
  id: string;
  number: string;
  title: string;
  company: string;
  items: { id: string; title: string; care: boolean }[];
  tasks: { id: string; title: string; itemId: string | null }[];
}

export interface BookingOptions {
  orders: BookingOrder[];
  companies: { id: string; name: string }[];
  /** Freie Mitarbeitende buchen ausschließlich auf ihren Auftrag. */
  requireOrder: boolean;
}

/** Aufträge, Leistungen, Aufgaben und Kunden, auf die diese Person buchen darf. */
export async function loadBookingOptions(user: SessionUser): Promise<BookingOptions> {
  const requireOrder = user.role === "FREELANCER";
  const [orders, companies] = await Promise.all([
    db.order.findMany({
      where: { AND: [orderScope(user), { status: { in: ["PREPARING", "ACTIVE", "PAUSED"] } }] },
      orderBy: { number: "desc" },
      take: 150,
      select: {
        id: true,
        number: true,
        title: true,
        company: { select: { name: true } },
        items: { where: { status: { not: "CANCELLED" }, costKind: { not: "MEDIA_BUDGET" } }, orderBy: { sortOrder: "asc" }, select: { id: true, title: true, contract: { select: { id: true } } } },
        tasks: { where: { status: { in: ["TODO", "DOING", "REVIEW"] } }, orderBy: [{ dueDate: "asc" }, { title: "asc" }], take: 80, select: { id: true, title: true, orderItemId: true } },
      },
    }),
    requireOrder ? [] : db.company.findMany({ where: companyScope(user), orderBy: { name: "asc" }, take: 400, select: { id: true, name: true } }),
  ]);
  return {
    orders: orders.map((o) => ({
      id: o.id,
      number: o.number,
      title: o.title,
      company: o.company.name,
      items: o.items.map((i) => ({ id: i.id, title: i.title, care: !!i.contract })),
      tasks: o.tasks.map((t) => ({ id: t.id, title: t.title, itemId: t.orderItemId })),
    })),
    companies,
    requireOrder,
  };
}

export interface EntryRow {
  id: string;
  date: string;
  minutes: number;
  description: string;
  kind: TimeKind;
  activityType: string;
  userId: string;
  userName: string;
  orderId: string | null;
  orderNumber: string | null;
  orderTitle: string | null;
  orderItemId: string | null;
  itemTitle: string | null;
  taskId: string | null;
  taskTitle: string | null;
  companyId: string | null;
  company: string | null;
  /** Zählt gegen das Kontingent eines Betreuungsmonats. */
  care: boolean;
  /** Bereits abgerechnet – nicht mehr änderbar. */
  billed: boolean;
}

const ENTRY_SELECT = {
  id: true,
  date: true,
  minutes: true,
  description: true,
  kind: true,
  activityType: true,
  userId: true,
  companyId: true,
  orderId: true,
  orderItemId: true,
  taskId: true,
  contractPeriodId: true,
  billedKey: true,
  user: { select: { name: true } },
  order: { select: { number: true, title: true, company: { select: { name: true } } } },
  orderItem: { select: { title: true } },
  task: { select: { title: true } },
} satisfies Prisma.TimeEntrySelect;

type EntryRecord = Prisma.TimeEntryGetPayload<{ select: typeof ENTRY_SELECT }>;

async function toRows(user: SessionUser, entries: EntryRecord[]): Promise<EntryRow[]> {
  // Einträge ohne Auftrag tragen nur die Kundennummer – der Name kommt aus den sichtbaren Kunden.
  const loose = [...new Set(entries.filter((e) => !e.order && e.companyId).map((e) => e.companyId as string))];
  const names = loose.length ? await db.company.findMany({ where: { AND: [{ id: { in: loose } }, companyScope(user)] }, select: { id: true, name: true } }) : [];
  const nameOf = new Map(names.map((c) => [c.id, c.name]));
  return entries.map((e) => ({
    id: e.id,
    date: isoDay(e.date),
    minutes: e.minutes,
    description: e.description,
    kind: e.kind,
    activityType: e.activityType,
    userId: e.userId,
    userName: e.user.name,
    orderId: e.orderId,
    orderNumber: e.order?.number ?? null,
    orderTitle: e.order?.title ?? null,
    orderItemId: e.orderItemId,
    itemTitle: e.orderItem?.title ?? null,
    taskId: e.taskId,
    taskTitle: e.task?.title ?? null,
    companyId: e.companyId,
    company: e.order?.company.name ?? (e.companyId ? (nameOf.get(e.companyId) ?? null) : null),
    care: !!e.contractPeriodId,
    billed: !!e.billedKey,
  }));
}

/** Gebuchte Einträge einer Person in einer Woche. */
export async function loadWeekEntries(user: SessionUser, personId: string, weekStart: Date, weekEnd: Date): Promise<EntryRow[]> {
  const entries = await db.timeEntry.findMany({
    where: { AND: [timeScope(user), { userId: personId, running: false, date: { gte: weekStart, lte: weekEnd } }] },
    orderBy: [{ date: "asc" }, { createdAt: "asc" }],
    select: ENTRY_SELECT,
  });
  return toRows(user, entries);
}

export interface ListFilter {
  person?: string;
  company?: string;
  order?: string;
  kind?: TimeKind;
  from?: Date | null;
  to?: Date | null;
  page: number;
  pageSize: number;
}

/** Gefilterte Liste aller sichtbaren Einträge, seitenweise, mit Summen über die ganze Auswahl. */
export async function loadEntryList(user: SessionUser, filter: ListFilter) {
  const where: Prisma.TimeEntryWhereInput = {
    AND: [
      timeScope(user),
      { running: false },
      filter.person ? { userId: filter.person } : {},
      filter.company ? { companyId: filter.company } : {},
      filter.order ? { orderId: filter.order } : {},
      filter.kind ? { kind: filter.kind } : {},
      filter.from || filter.to ? { date: { ...(filter.from ? { gte: filter.from } : {}), ...(filter.to ? { lte: filter.to } : {}) } } : {},
    ],
  };
  const [entries, total, sums] = await Promise.all([
    db.timeEntry.findMany({ where, orderBy: [{ date: "desc" }, { createdAt: "desc" }], skip: (filter.page - 1) * filter.pageSize, take: filter.pageSize, select: ENTRY_SELECT }),
    db.timeEntry.count({ where }),
    db.timeEntry.groupBy({ by: ["kind"], where, _sum: { minutes: true } }),
  ]);
  const sumOf = (kind: TimeKind) => sums.find((s) => s.kind === kind)?._sum.minutes ?? 0;
  return {
    rows: await toRows(user, entries),
    total,
    sums: { billable: sumOf("BILLABLE"), internal: sumOf("INTERNAL"), goodwill: sumOf("GOODWILL"), total: sumOf("BILLABLE") + sumOf("INTERNAL") + sumOf("GOODWILL") },
  };
}

/** Auswahl für die Filter der Liste: Personen (nur mit „Alle Zeiten ansehen“), Kunden und Aufträge im eigenen Zugriff. */
export async function loadFilterOptions(user: SessionUser) {
  const viewAll = hasPermission(user, "time.view_all");
  const [people, companies, orders] = await Promise.all([
    viewAll ? db.user.findMany({ where: { active: true, role: { not: "CLIENT" } }, orderBy: { name: "asc" }, select: { id: true, name: true } }) : [],
    db.company.findMany({ where: { AND: [companyScope(user), { orders: { some: {} } }] }, orderBy: { name: "asc" }, take: 400, select: { id: true, name: true } }),
    db.order.findMany({ where: orderScope(user), orderBy: { number: "desc" }, take: 300, select: { id: true, number: true, title: true } }),
  ]);
  return { people, companies, orders };
}
