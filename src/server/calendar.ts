import "server-only";
import { companyScope, orderScope } from "@/lib/access";
import { redactText } from "@/lib/activity-view";
import { clock, isoDay, toDay, zonedInstant } from "@/lib/dates";
import { db } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import type { SessionUser } from "@/lib/session";
import type { Prisma } from "@/generated/prisma/client";
import { parseParticipants } from "@/server/meetings";

// Kalender der Agentur: Termine aus den Vorgängen, nicht neu gepflegt. Jede Art wird mit dem
// Zugriffsfilter ihres Bereichs geladen; Finanztermine nur mit Finanzrecht, Wiedervorlagen nur
// mit Vertriebsrecht.
// In ODER-Verknüpfungen steht der Zugriffsfilter als `{ order: { is: … } }`: ein leerer Filter
// (voller Zugriff) zählt bei Prisma innerhalb von `OR` sonst als „trifft nie zu“.

export const CALENDAR_KINDS = {
  MEETING: "Besprechungen",
  MILESTONE: "Meilensteine",
  TASK: "Aufgaben",
  COMMITMENT: "Zusagen",
  START: "Projektstarts",
  FOLLOW_UP: "Wiedervorlagen",
  INVOICING: "Abrechnung",
  CONTRACT: "Verträge und Verlängerungen",
  ABSENCE: "Abwesenheiten",
} as const;

export type CalendarKind = keyof typeof CALENDAR_KINDS | "HOLIDAY";

export interface CalendarEntry {
  key: string;
  kind: CalendarKind;
  day: Date;
  /** Letzter Tag bei mehrtägigen Einträgen (Abwesenheiten). */
  endDay: Date | null;
  time: string | null;
  title: string;
  context: string | null;
  person: string | null;
  href: string | null;
  /** Erledigt bzw. gehalten – im Kalender zurückgenommen dargestellt. */
  done: boolean;
  /** Termin überschritten und noch offen. */
  late: boolean;
  meetingId: string | null;
}

/** Arten, die der Benutzer überhaupt sehen darf. */
export function calendarKindsFor(user: SessionUser): (keyof typeof CALENDAR_KINDS)[] {
  const kinds: (keyof typeof CALENDAR_KINDS)[] = ["MEETING", "MILESTONE", "TASK", "COMMITMENT", "START"];
  if (hasPermission(user, "sales.view")) kinds.push("FOLLOW_UP");
  if (hasPermission(user, "finance.view")) kinds.push("INVOICING");
  if (hasPermission(user, "orders.view_all") || hasPermission(user, "support.manage")) kinds.push("CONTRACT");
  kinds.push("ABSENCE");
  return kinds;
}

export interface CalendarOptions {
  from: Date;
  to: Date;
  /** Nur was den Benutzer selbst betrifft. */
  mine: boolean;
  kinds: (keyof typeof CALENDAR_KINDS)[];
  today: Date;
}

export async function loadCalendar(user: SessionUser, opts: CalendarOptions): Promise<CalendarEntry[]> {
  const { from, to, mine, today } = opts;
  const allowed = new Set(calendarKindsFor(user));
  const want = (kind: keyof typeof CALENDAR_KINDS) => allowed.has(kind) && opts.kinds.includes(kind);
  const scope = orderScope(user);
  const mineOrders: Prisma.OrderWhereInput = { OR: [{ leadUserId: user.id }, { members: { some: { userId: user.id } } }] };
  const orders: Prisma.OrderWhereInput = mine ? { AND: [scope, mineOrders] } : scope;
  const companies = companyScope(user);
  const seesTeam = hasPermission(user, "capacity.view");
  // Zeitpunkte: der Zeitraum in der Agenturzeitzone.
  const fromInstant = zonedInstant(from, "00:00");
  const toInstant = zonedInstant(to, "23:59");
  const none = Promise.resolve([] as never[]);

  const [holidays, meetings, milestones, tasks, commitments, starts, followUps, billables, invoices, contracts, renewals, absences] = await Promise.all([
    db.holiday.findMany({ where: { date: { gte: from, lte: to } }, select: { id: true, date: true, name: true } }),
    want("MEETING")
      ? db.meeting.findMany({
          where: {
            scheduledAt: { gte: fromInstant, lte: toInstant },
            status: { not: "CANCELLED" },
            AND: [{ OR: [{ order: { is: scope } }, { orderId: null, company: { is: companies } }, { ownerUserId: user.id }] }, ...(mine ? [{ OR: [{ ownerUserId: user.id }, { order: { is: mineOrders } }] }] : [])],
          },
          orderBy: { scheduledAt: "asc" },
          select: { id: true, title: true, scheduledAt: true, durationMinutes: true, status: true, location: true, participants: true, ownerUserId: true, orderId: true, order: { select: { number: true } }, company: { select: { name: true } } },
        })
      : none,
    want("MILESTONE")
      ? db.milestone.findMany({
          where: { plannedDate: { gte: from, lte: to }, status: { not: "CANCELLED" }, order: orders },
          orderBy: { plannedDate: "asc" },
          select: { id: true, title: true, plannedDate: true, status: true, orderId: true, order: { select: { number: true, company: { select: { name: true } } } } },
        })
      : none,
    want("TASK")
      ? db.task.findMany({
          where: {
            dueDate: { gte: from, lte: to },
            status: { not: "CANCELLED" },
            ...(mine ? { assigneeId: user.id } : { OR: [{ order: { is: scope } }, { orderId: null, ...(seesTeam || hasPermission(user, "tasks.manage") ? {} : { assigneeId: user.id }) }] }),
          },
          orderBy: [{ dueDate: "asc" }, { title: "asc" }],
          take: 600,
          select: { id: true, title: true, dueDate: true, status: true, orderId: true, assigneeId: true, assignee: { select: { name: true } }, order: { select: { number: true, company: { select: { name: true } } } } },
        })
      : none,
    want("COMMITMENT")
      ? db.activity.findMany({
          where: { type: "COMMITMENT", dueDate: { gte: from, lte: to }, ...(mine ? { ownerUserId: user.id } : { OR: [{ order: { is: scope } }, { orderId: null, company: { is: companies } }, { ownerUserId: user.id }] }) },
          orderBy: { dueDate: "asc" },
          select: { id: true, title: true, dueDate: true, doneAt: true, orderId: true, companyId: true, ownerUserId: true, order: { select: { number: true } }, company: { select: { name: true } } },
        })
      : none,
    want("START")
      ? db.order.findMany({ where: { AND: [orders, { startDate: { gte: from, lte: to }, status: { not: "CANCELLED" } }] }, select: { id: true, number: true, title: true, startDate: true, status: true, company: { select: { name: true } } } })
      : none,
    want("FOLLOW_UP")
      ? db.lead.findMany({ where: { status: "OPEN", followUpAt: { gte: from, lte: to }, ...(mine ? { ownerId: user.id } : {}) }, orderBy: { followUpAt: "asc" }, select: { id: true, companyName: true, nextStep: true, followUpAt: true, owner: { select: { name: true } } } })
      : none,
    want("INVOICING") && !mine
      ? db.billableItem.findMany({
          where: { status: { in: ["PLANNED", "READY"] }, costKind: { not: "MEDIA_BUDGET" }, plannedDate: { gte: from, lte: to }, order: scope },
          orderBy: { plannedDate: "asc" },
          take: 200,
          select: { id: true, title: true, plannedDate: true, orderId: true, order: { select: { number: true, company: { select: { name: true } } } } },
        })
      : none,
    want("INVOICING") && !mine
      ? db.invoice.findMany({
          where: { status: { in: ["ISSUED", "PARTIALLY_PAID"] }, type: { not: "CANCELLATION" }, dueDate: { gte: from, lte: to }, company: companies },
          orderBy: { dueDate: "asc" },
          take: 200,
          select: { id: true, number: true, dueDate: true, company: { select: { name: true } } },
        })
      : none,
    want("CONTRACT")
      ? db.contract.findMany({ where: { endDate: { gte: from, lte: to }, status: { in: ["ACTIVE", "PAUSED", "TERMINATED"] }, order: orders }, select: { id: true, title: true, endDate: true, orderId: true, order: { select: { number: true, company: { select: { name: true } } } } } })
      : none,
    want("CONTRACT") && hasPermission(user, "support.manage") && !mine
      ? db.renewal.findMany({ where: { doneAt: null, renewsOn: { gte: from, lte: to }, managedSite: { company: companies } }, orderBy: { renewsOn: "asc" }, take: 200, select: { id: true, name: true, renewsOn: true, payer: true, managedSite: { select: { company: { select: { name: true } } } } } })
      : none,
    want("ABSENCE")
      ? db.absence.findMany({ where: { toDate: { gte: from }, fromDate: { lte: to }, ...(mine || !seesTeam ? { userId: user.id } : {}) }, orderBy: { fromDate: "asc" }, select: { id: true, fromDate: true, toDate: true, kind: true, user: { select: { id: true, name: true } } } })
      : none,
  ]);

  const entries: CalendarEntry[] = [];
  const base = { endDay: null, time: null, context: null, person: null, href: null, done: false, late: false, meetingId: null };
  for (const h of holidays) entries.push({ ...base, key: `feiertag-${h.id}`, kind: "HOLIDAY", day: h.date, title: h.name });
  for (const m of meetings) {
    const people = parseParticipants(m.participants);
    entries.push({
      ...base,
      key: `termin-${m.id}`,
      kind: "MEETING",
      day: toDay(m.scheduledAt),
      time: clock(m.scheduledAt),
      title: m.title,
      context: [m.order?.number, m.company?.name].filter(Boolean).join(" · ") || null,
      person: people.length ? people.map((p) => p.name).join(", ") : null,
      href: `/kalender/termin/${m.id}`,
      done: m.status === "HELD",
      meetingId: m.id,
    });
  }
  for (const ms of milestones) {
    entries.push({ ...base, key: `meilenstein-${ms.id}`, kind: "MILESTONE", day: ms.plannedDate!, title: ms.title, context: `${ms.order.number} · ${ms.order.company.name}`, href: `/auftraege/${ms.orderId}`, done: ms.status === "DONE", late: ms.status === "PLANNED" && ms.plannedDate! < today });
  }
  for (const t of tasks) {
    entries.push({
      ...base,
      key: `aufgabe-${t.id}`,
      kind: "TASK",
      day: t.dueDate!,
      title: t.title,
      context: t.order ? `${t.order.number} · ${t.order.company.name}` : "Intern",
      person: t.assignee?.name ?? null,
      href: t.orderId ? `/auftraege/${t.orderId}/aufgaben?aufgabe=${t.id}#aufgabe-${t.id}` : t.assigneeId === user.id ? `/heute?aufgabe=${t.id}#aufgabe-${t.id}` : null,
      done: t.status === "DONE",
      late: t.status !== "DONE" && t.dueDate! < today,
    });
  }
  for (const c of commitments) {
    entries.push({
      ...base,
      key: `zusage-${c.id}`,
      kind: "COMMITMENT",
      day: c.dueDate!,
      title: redactText(user, c.title),
      context: [c.order?.number, c.company?.name].filter(Boolean).join(" · ") || null,
      href: c.orderId ? `/auftraege/${c.orderId}/verlauf#eintrag-${c.id}` : c.companyId ? `/kunden/${c.companyId}/verlauf` : null,
      done: !!c.doneAt,
      late: !c.doneAt && c.dueDate! < today,
    });
  }
  for (const o of starts) entries.push({ ...base, key: `start-${o.id}`, kind: "START", day: o.startDate!, title: `Start: ${o.title}`, context: `${o.number} · ${o.company.name}`, href: `/auftraege/${o.id}`, done: o.status !== "PREPARING" });
  for (const l of followUps) entries.push({ ...base, key: `wiedervorlage-${l.id}`, kind: "FOLLOW_UP", day: l.followUpAt!, title: l.nextStep ? `${l.companyName}: ${l.nextStep}` : `Wiedervorlage ${l.companyName}`, person: l.owner?.name ?? null, href: `/vertrieb/anfragen/${l.id}`, late: l.followUpAt! < today });
  for (const b of billables) entries.push({ ...base, key: `abrechnung-${b.id}`, kind: "INVOICING", day: b.plannedDate!, title: `Abrechnung geplant: ${b.title}`, context: `${b.order.number} · ${b.order.company.name}`, href: `/auftraege/${b.orderId}/finanzen`, late: b.plannedDate! < today });
  for (const i of invoices) entries.push({ ...base, key: `rechnung-${i.id}`, kind: "INVOICING", day: i.dueDate!, title: `${i.number} fällig`, context: i.company.name, href: `/finanzen/rechnungen/${i.id}`, late: i.dueDate! < today });
  for (const c of contracts) entries.push({ ...base, key: `vertrag-${c.id}`, kind: "CONTRACT", day: c.endDate!, title: `${c.title} endet`, context: `${c.order.number} · ${c.order.company.name}`, href: `/auftraege/${c.orderId}/betreuung` });
  for (const r of renewals) entries.push({ ...base, key: `verlaengerung-${r.id}`, kind: "CONTRACT", day: r.renewsOn, title: `${r.name} verlängert sich`, context: `${r.managedSite.company.name} · zahlt: ${r.payer}`, href: "/support" });
  for (const a of absences) {
    entries.push({ ...base, key: `abwesenheit-${a.id}`, kind: "ABSENCE", day: a.fromDate < from ? from : a.fromDate, endDay: a.toDate > to ? to : a.toDate, title: `${a.user.name}: ${a.kind}`, person: a.user.name, href: seesTeam || a.user.id === user.id ? "/kalender/auslastung" : null });
  }

  const ORDER: Record<CalendarKind, number> = { HOLIDAY: 0, ABSENCE: 1, MEETING: 2, MILESTONE: 3, START: 4, COMMITMENT: 5, FOLLOW_UP: 6, TASK: 7, INVOICING: 8, CONTRACT: 9 };
  return entries.sort((a, b) => isoDay(a.day).localeCompare(isoDay(b.day)) || (a.time ?? "").localeCompare(b.time ?? "") || ORDER[a.kind] - ORDER[b.kind] || a.title.localeCompare(b.title, "de"));
}
