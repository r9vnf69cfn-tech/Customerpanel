import "server-only";
import { redactText } from "@/lib/activity-view";
import { orderScope } from "@/lib/access";
import { addDays, toDay } from "@/lib/dates";
import { db } from "@/lib/db";
import type { SessionUser } from "@/lib/session";
import { openBlockers } from "@/server/blockers";
import { blockerSentence } from "@/server/today";

// Vertretungsansicht: der Stand der Aufträge einer Person – für Urlaub und Krankheit.
// Gezeigt wird nur, was der Betrachter auch in der Akte sehen dürfte.

const OPEN_ORDER = ["PREPARING", "ACTIVE", "PAUSED"] as const;
const OPEN_TASK = ["TODO", "DOING", "REVIEW"] as const;

/** Erster Absatz eines Eintrags, gekürzt – genug, um den Stand zu verstehen. */
function excerpt(body: string): string | null {
  const text = body.trim().split(/\n\s*\n/)[0]?.replace(/\s+/g, " ").trim() ?? "";
  if (!text) return null;
  return text.length > 220 ? `${text.slice(0, 217).trimEnd()} …` : text;
}

export interface CoverOrder {
  id: string;
  number: string;
  title: string;
  company: string;
  role: string;
  nextStep: { text: string; due: Date | null; owner: string | null } | null;
  lastEntry: { title: string; excerpt: string | null; at: Date; author: string | null } | null;
  commitments: { id: string; title: string; due: Date; owner: string | null; overdue: boolean }[];
  contact: { name: string; role: string | null; phone: string | null; email: string | null } | null;
  risks: { sentence: string; since: Date; href: string; waitingOn: "CLIENT" | "AGENCY" }[];
  nextMilestone: { title: string; date: Date; late: boolean } | null;
  nextMeeting: { id: string; title: string; at: Date } | null;
  tasks: { id: string; title: string; due: Date | null; overdue: boolean; href: string }[];
}

export async function loadCover(viewer: SessionUser, personId: string, range: { from: Date; to: Date }, today: Date): Promise<CoverOrder[]> {
  const orders = await db.order.findMany({
    where: {
      AND: [
        orderScope(viewer),
        { status: { in: [...OPEN_ORDER] } },
        { OR: [{ leadUserId: personId }, { members: { some: { userId: personId } } }, { tasks: { some: { assigneeId: personId, status: { in: [...OPEN_TASK] } } } }] },
      ],
    },
    orderBy: { number: "asc" },
    select: {
      id: true,
      number: true,
      title: true,
      leadUserId: true,
      nextStep: true,
      nextStepDue: true,
      nextStepOwnerId: true,
      company: { select: { name: true } },
      members: { where: { userId: personId }, select: { role: true } },
      contacts: { select: { roleLabel: true, canApprove: true, contact: { select: { firstName: true, lastName: true, phone: true, mobile: true, email: true, isPrimary: true, archivedAt: true } } } },
    },
  });
  if (orders.length === 0) return [];
  const ids = orders.map((o) => o.id);
  const horizon = addDays(range.to, 7);
  const [activities, commitments, blockers, milestones, meetings, tasks, owners] = await Promise.all([
    db.activity.findMany({ where: { orderId: { in: ids }, type: { notIn: ["SYSTEM", "COMMITMENT"] } }, orderBy: { occurredAt: "desc" }, take: ids.length * 12, select: { orderId: true, title: true, body: true, occurredAt: true, authorLabel: true } }),
    db.activity.findMany({ where: { orderId: { in: ids }, type: "COMMITMENT", doneAt: null, dueDate: { not: null } }, orderBy: { dueDate: "asc" }, select: { id: true, orderId: true, title: true, dueDate: true, ownerUserId: true } }),
    openBlockers(db, { orderIds: ids }),
    db.milestone.findMany({ where: { orderId: { in: ids }, status: "PLANNED", plannedDate: { not: null } }, orderBy: { plannedDate: "asc" }, select: { orderId: true, title: true, plannedDate: true } }),
    db.meeting.findMany({ where: { orderId: { in: ids }, status: "PLANNED", scheduledAt: { gte: new Date(today.getTime() - 12 * 3600 * 1000) } }, orderBy: { scheduledAt: "asc" }, select: { id: true, orderId: true, title: true, scheduledAt: true } }),
    db.task.findMany({ where: { orderId: { in: ids }, assigneeId: personId, status: { in: [...OPEN_TASK] }, OR: [{ dueDate: null }, { dueDate: { lte: horizon } }] }, orderBy: [{ dueDate: "asc" }, { title: "asc" }], select: { id: true, orderId: true, title: true, dueDate: true } }),
    db.user.findMany({ where: { role: { not: "CLIENT" } }, select: { id: true, name: true } }),
  ]);
  const ownerName = new Map(owners.map((o) => [o.id, o.name]));

  return orders.map((order) => {
    const last = activities.find((a) => a.orderId === order.id) ?? null;
    const contacts = order.contacts.filter((c) => !c.contact.archivedAt);
    const main = contacts.find((c) => c.contact.isPrimary) ?? contacts.find((c) => c.canApprove) ?? contacts[0] ?? null;
    // Je Ursache ein Satz – dieselbe Ursache kann mehrere Aufgaben aufhalten.
    const causes = [...new Map(blockers.filter((b) => b.orderId === order.id).map((b) => [b.href, b])).values()].sort((a, b) => a.since.getTime() - b.since.getTime());
    const milestone = milestones.find((m) => m.orderId === order.id) ?? null;
    const meeting = meetings.find((m) => m.orderId === order.id) ?? null;
    return {
      id: order.id,
      number: order.number,
      title: order.title,
      company: order.company.name,
      role: order.leadUserId === personId ? "verantwortlich" : (order.members[0]?.role ?? "Aufgaben im Auftrag"),
      nextStep: order.nextStep ? { text: order.nextStep, due: order.nextStepDue, owner: order.nextStepOwnerId ? (ownerName.get(order.nextStepOwnerId) ?? null) : null } : null,
      lastEntry: last ? { title: redactText(viewer, last.title), excerpt: excerpt(redactText(viewer, last.body)), at: toDay(last.occurredAt), author: last.authorLabel } : null,
      commitments: commitments.filter((c) => c.orderId === order.id).slice(0, 3).map((c) => ({ id: c.id, title: redactText(viewer, c.title), due: c.dueDate!, owner: c.ownerUserId ? (ownerName.get(c.ownerUserId) ?? null) : null, overdue: c.dueDate! < today })),
      contact: main ? { name: `${main.contact.firstName} ${main.contact.lastName}`, role: main.roleLabel, phone: main.contact.phone ?? main.contact.mobile, email: main.contact.email } : null,
      risks: causes.slice(0, 4).map((b) => ({ sentence: blockerSentence(b), since: b.since, href: b.href, waitingOn: b.waitingOn })),
      nextMilestone: milestone ? { title: milestone.title, date: milestone.plannedDate!, late: milestone.plannedDate! < today } : null,
      nextMeeting: meeting ? { id: meeting.id, title: meeting.title, at: meeting.scheduledAt } : null,
      tasks: tasks.filter((t) => t.orderId === order.id).map((t) => ({ id: t.id, title: t.title, due: t.dueDate, overdue: !!t.dueDate && t.dueDate < today, href: `/auftraege/${order.id}/aufgaben?aufgabe=${t.id}#aufgabe-${t.id}` })),
    };
  });
}
