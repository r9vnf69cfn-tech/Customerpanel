import "server-only";
import { redactEntry } from "@/lib/activity-view";
import { addDays, clock, formatDay, toDay, today as currentDay } from "@/lib/dates";
import { db } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import type { SessionUser } from "@/lib/session";
import { activityScope, excerpt, meetingScope, orderLabel, verlaufHref, type AssistantContext, type Entry, type EntryGroup } from "./context";

// Vorbereitung eines Kundengesprächs: was der Kunde entscheiden muss, was seit dem letzten
// Gespräch entschieden und fertig wurde, und welche Anliegen offen sind. Die Liste führt in den
// Termin bzw. in den Besprechungsmodus – sie legt selbst nichts an.

export interface MeetingBriefing {
  kind: "gespraech";
  asOf: Date;
  /** Seit diesem Tag gelten Entscheidungen und Ergebnisse als „neu“. */
  since: Date;
  sinceLabel: string;
  next: { id: string; title: string; day: Date; time: string; orderId: string | null } | null;
  last: { id: string; title: string; day: Date } | null;
  groups: EntryGroup[];
}

export async function meetingBriefing(user: SessionUser, ctx: AssistantContext, asOf: Date = currentDay()): Promise<MeetingBriefing> {
  const now = new Date();
  const [nextMeeting, lastMeeting] = await Promise.all([
    db.meeting.findFirst({ where: { AND: [meetingScope(ctx), { status: "PLANNED", scheduledAt: { gte: asOf } }] }, orderBy: { scheduledAt: "asc" }, select: { id: true, title: true, scheduledAt: true, orderId: true } }),
    db.meeting.findFirst({ where: { AND: [meetingScope(ctx), { status: "HELD" }] }, orderBy: { scheduledAt: "desc" }, select: { id: true, title: true, scheduledAt: true } }),
  ]);
  const since = lastMeeting ? toDay(lastMeeting.scheduledAt) : addDays(asOf, -30);
  const sinceLabel = lastMeeting ? `seit der Besprechung „${lastMeeting.title}“ am ${formatDay(since)}` : `in den letzten 30 Tagen (seit ${formatDay(since)})`;
  const support = hasPermission(user, "support.manage");

  const [approvals, changes, decisions, deliverables, milestones, requests, materials, commitments, tickets] = await Promise.all([
    db.approvalRequest.findMany({ where: { orderId: { in: ctx.focusIds }, status: "OPEN" }, orderBy: { requestedAt: "asc" }, select: { id: true, orderId: true, title: true, dueDate: true, requestedAt: true } }),
    db.changeRequest.findMany({ where: { orderId: { in: ctx.focusIds }, status: "OFFERED" }, orderBy: { offeredAt: "asc" }, select: { id: true, orderId: true, number: true, title: true, offeredAt: true } }),
    db.activity.findMany({ where: { AND: [activityScope(ctx), { type: "DECISION", occurredAt: { gte: since } }] }, orderBy: { occurredAt: "desc" }, take: 40, select: { id: true, title: true, body: true, occurredAt: true, orderId: true, authorUserId: true, linkUrl: true, linkLabel: true } }),
    db.deliverable.findMany({ where: { orderId: { in: ctx.focusIds }, OR: [{ approvedAt: { gte: since } }, { deliveredAt: { gte: since } }] }, orderBy: { sortOrder: "asc" }, take: 60, select: { id: true, orderId: true, title: true, status: true, approvedAt: true, deliveredAt: true } }),
    db.milestone.findMany({ where: { orderId: { in: ctx.focusIds }, doneAt: { gte: since } }, orderBy: { doneAt: "asc" }, select: { id: true, orderId: true, title: true, doneAt: true } }),
    db.activity.findMany({ where: { AND: [activityScope(ctx), { type: "CUSTOMER_REQUEST", doneAt: null }] }, orderBy: { occurredAt: "desc" }, take: 30, select: { id: true, title: true, body: true, occurredAt: true, orderId: true, authorUserId: true, linkUrl: true, linkLabel: true } }),
    db.materialRequest.findMany({ where: { orderId: { in: ctx.focusIds }, required: true, status: { in: ["REQUESTED", "UNSUITABLE", "REPLACEMENT_REQUESTED"] } }, orderBy: [{ neededBy: "asc" }, { sortOrder: "asc" }], take: 40, select: { id: true, orderId: true, title: true, neededBy: true, status: true } }),
    db.activity.findMany({ where: { AND: [activityScope(ctx), { type: "COMMITMENT", doneAt: null }] }, orderBy: { dueDate: "asc" }, take: 30, select: { id: true, title: true, body: true, orderId: true, dueDate: true, authorUserId: true, linkUrl: true, linkLabel: true } }),
    support
      ? db.ticket.findMany({ where: { companyId: ctx.company.id, status: { notIn: ["RESOLVED", "CLOSED", "DONE", "REJECTED"] }, OR: [{ orderId: { in: ctx.focusIds } }, ...(ctx.full ? [{ orderId: null }] : [])] }, orderBy: { createdAt: "asc" }, take: 20, select: { id: true, number: true, title: true, createdAt: true } })
      : [],
  ]);
  void now;

  const toDecide: Entry[] = [
    ...approvals.map((a): Entry => ({ id: `freigabe-${a.id}`, text: `Freigabe: ${excerpt(user, a.title) ?? ""}`, detail: null, day: a.dueDate, note: a.dueDate && a.dueDate < asOf ? "Frist überschritten" : "wartet auf den Kunden", tone: a.dueDate && a.dueDate < asOf ? "bad" : "warn", cents: null, source: { label: `Freigaben ${orderLabel(ctx, a.orderId)}`, href: `/auftraege/${a.orderId}/freigaben/${a.id}` } })),
    ...changes.map((c): Entry => ({ id: `nachtrag-${c.id}`, text: `Nachtrag ${c.number}: ${excerpt(user, c.title) ?? ""}`, detail: null, day: c.offeredAt ? toDay(c.offeredAt) : null, note: "angeboten, Bestätigung offen", tone: "warn", cents: null, source: { label: `Nachtrag ${c.number}`, href: `/auftraege/${c.orderId}/umfang#nachtrag-${c.id}` } })),
  ];
  const decided: Entry[] = decisions.map((a) => {
    const shown = redactEntry(user, a);
    return { id: a.id, text: shown.title, detail: excerpt(user, shown.body), day: toDay(a.occurredAt), note: null, tone: "neutral", cents: null, source: { label: `Verlauf ${orderLabel(ctx, a.orderId)}`, href: verlaufHref(ctx, a) } };
  });
  const results: Entry[] = [
    ...milestones.map((m): Entry => ({ id: `meilenstein-${m.id}`, text: `Meilenstein erreicht: ${m.title}`, detail: null, day: m.doneAt ? toDay(m.doneAt) : null, note: null, tone: "ok", cents: null, source: { label: `Meilensteine ${orderLabel(ctx, m.orderId)}`, href: `/auftraege/${m.orderId}/aufgaben` } })),
    ...deliverables.map((d): Entry => ({ id: `ergebnis-${d.id}`, text: excerpt(user, d.title) ?? "", detail: null, day: toDay((d.deliveredAt ?? d.approvedAt)!), note: d.deliveredAt ? "übergeben" : "freigegeben", tone: "ok", cents: null, source: { label: `Umfang ${orderLabel(ctx, d.orderId)}`, href: `/auftraege/${d.orderId}/umfang` } })),
  ];
  const concerns: Entry[] = [
    ...requests.map((a): Entry => {
      const shown = redactEntry(user, a);
      return { id: a.id, text: shown.title, detail: excerpt(user, shown.body), day: toDay(a.occurredAt), note: "Kundenwunsch, nicht abgeschlossen", tone: "warn", cents: null, source: { label: `Verlauf ${orderLabel(ctx, a.orderId)}`, href: verlaufHref(ctx, a) } };
    }),
    ...commitments.map((a): Entry => {
      const shown = redactEntry(user, a);
      const late = !!a.dueDate && a.dueDate < asOf;
      return { id: a.id, text: `Unsere Zusage: ${shown.title}`, detail: excerpt(user, shown.body), day: a.dueDate, note: late ? "überfällig" : "offen", tone: late ? "bad" : "warn", cents: null, source: { label: `Verlauf ${orderLabel(ctx, a.orderId)}`, href: verlaufHref(ctx, a) } };
    }),
    ...materials.map((m): Entry => ({ id: `material-${m.id}`, text: `Material fehlt: ${excerpt(user, m.title) ?? ""}`, detail: null, day: m.neededBy, note: m.status === "REQUESTED" ? (m.neededBy && m.neededBy < asOf ? "überfällig" : "angefordert") : "Ersatz nötig", tone: m.neededBy && m.neededBy < asOf ? "bad" : "warn", cents: null, source: { label: `Material ${orderLabel(ctx, m.orderId)}`, href: `/auftraege/${m.orderId}/material#material-${m.id}` } })),
    ...tickets.map((t): Entry => ({ id: `ticket-${t.id}`, text: `Ticket ${t.number}: ${excerpt(user, t.title) ?? ""}`, detail: null, day: toDay(t.createdAt), note: "offen", tone: "warn", cents: null, source: { label: "Support", href: `/support/${t.id}` } })),
  ];

  return {
    kind: "gespraech",
    asOf,
    since,
    sinceLabel,
    next: nextMeeting ? { id: nextMeeting.id, title: nextMeeting.title, day: toDay(nextMeeting.scheduledAt), time: clock(nextMeeting.scheduledAt), orderId: nextMeeting.orderId } : null,
    last: lastMeeting ? { id: lastMeeting.id, title: lastMeeting.title, day: since } : null,
    groups: [
      { key: "zu-entscheiden", title: "Das muss der Kunde entscheiden", empty: "Es liegt keine Freigabe und kein Nachtrag beim Kunden.", entries: toDecide },
      { key: "anliegen", title: "Offene Anliegen", empty: "Keine offenen Wünsche, Zusagen, Materialpunkte oder Tickets.", entries: concerns },
      { key: "ergebnisse", title: "Ergebnisse", empty: `Kein Meilenstein und kein Liefergegenstand wurde ${lastMeeting ? "seit der letzten Besprechung" : "in den letzten 30 Tagen"} fertig.`, entries: results },
      { key: "entschieden", title: "Entscheidungen", empty: `Keine Entscheidung ${lastMeeting ? "seit der letzten Besprechung" : "in den letzten 30 Tagen"} festgehalten.`, entries: decided },
    ],
  };
}
