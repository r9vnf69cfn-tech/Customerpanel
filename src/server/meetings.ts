import "server-only";
import { audit } from "@/lib/audit";
import { clock, formatDay, toDay, zonedInstant } from "@/lib/dates";
import { db } from "@/lib/db";
import { ActionError } from "@/lib/errors";
import { logActivity } from "@/server/activity";
import { notify } from "@/server/notify";

// Besprechungen und Kundentermine. Der Termin steht im Kalender, in der Tagesansicht und –
// wenn für Kunden sichtbar – im Kundenportal. Protokoll und Ergebnisse entstehen im Besprechungsmodus.

export interface MeetingActor {
  userId: string;
  label: string;
}

export interface MeetingParticipant {
  name: string;
  kind: "Kunde" | "Agentur";
  userId?: string;
  contactId?: string;
}

export interface AgendaPoint {
  title: string;
  done: boolean;
}

export interface MeetingInput {
  title: string;
  orderId?: string | null;
  companyId?: string | null;
  day: Date;
  /** Uhrzeit in der Agenturzeitzone, „HH:MM“. */
  time: string;
  durationMinutes: number;
  location?: string | null;
  ownerUserId?: string | null;
  /** Interne Teilnehmende. */
  userIds?: string[];
  /** Teilnehmende Kontakte des Kunden. */
  contactIds?: string[];
  agenda?: string[];
  customerVisible?: boolean;
}

export function parseParticipants(value: unknown): MeetingParticipant[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const e = entry as Record<string, unknown>;
    if (typeof e.name !== "string" || !e.name.trim()) return [];
    return [{ name: e.name, kind: e.kind === "Kunde" ? "Kunde" : "Agentur", userId: typeof e.userId === "string" ? e.userId : undefined, contactId: typeof e.contactId === "string" ? e.contactId : undefined } satisfies MeetingParticipant];
  });
}

export function parseAgenda(value: unknown): AgendaPoint[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (typeof entry === "string") return entry.trim() ? [{ title: entry.trim(), done: false }] : [];
    if (!entry || typeof entry !== "object") return [];
    const e = entry as Record<string, unknown>;
    return typeof e.title === "string" && e.title.trim() ? [{ title: e.title.trim(), done: e.done === true }] : [];
  });
}

/** Der Verweis in den internen Kalender gehört nicht in Einträge, die der Kunde im Portal sieht. */
function internalLink(meeting: { id: string; customerVisible: boolean }) {
  return meeting.customerVisible ? {} : { linkUrl: `/kalender/termin/${meeting.id}`, linkLabel: "Termin öffnen" };
}

async function resolve(input: MeetingInput) {
  if (!input.title.trim()) throw new ActionError("Bitte einen Titel angeben.", { title: "Titel fehlt." });
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(input.time)) throw new ActionError("Bitte eine Uhrzeit angeben, zum Beispiel 10:00.", { time: "Uhrzeit fehlt." });
  if (!Number.isInteger(input.durationMinutes) || input.durationMinutes < 5 || input.durationMinutes > 12 * 60) throw new ActionError("Die Dauer liegt zwischen 5 Minuten und 12 Stunden.", { duration: "Bitte prüfen." });
  let companyId = input.companyId ?? null;
  if (input.orderId) {
    const order = await db.order.findUnique({ where: { id: input.orderId }, select: { companyId: true } });
    if (!order) throw new ActionError("Der Auftrag wurde nicht gefunden.", { target: "Bitte neu wählen." });
    companyId = order.companyId;
  }
  const [users, contacts] = await Promise.all([
    input.userIds?.length ? db.user.findMany({ where: { id: { in: input.userIds }, active: true, role: { not: "CLIENT" } }, select: { id: true, name: true } }) : Promise.resolve([]),
    input.contactIds?.length && companyId ? db.contact.findMany({ where: { id: { in: input.contactIds }, companyId }, select: { id: true, firstName: true, lastName: true } }) : Promise.resolve([]),
  ]);
  const participants: MeetingParticipant[] = [
    ...contacts.map((c) => ({ name: `${c.firstName} ${c.lastName}`, kind: "Kunde" as const, contactId: c.id })),
    ...users.map((u) => ({ name: u.name, kind: "Agentur" as const, userId: u.id })),
  ];
  return { companyId, participants, users, scheduledAt: zonedInstant(input.day, input.time) };
}

/** Plant eine Besprechung und informiert die internen Teilnehmenden. */
export async function createMeeting(input: MeetingInput, actor: MeetingActor) {
  const { companyId, participants, users, scheduledAt } = await resolve(input);
  const meeting = await db.meeting.create({
    data: {
      title: input.title.trim(),
      orderId: input.orderId ?? null,
      companyId,
      scheduledAt,
      durationMinutes: input.durationMinutes,
      location: input.location?.trim() || null,
      ownerUserId: input.ownerUserId ?? actor.userId,
      participants: participants as object[],
      agenda: (input.agenda ?? []).map((title) => title.trim()).filter(Boolean).map((title) => ({ title, done: false })),
      customerVisible: input.customerVisible ?? true,
    },
  });
  const when = `${formatDay(input.day)}, ${input.time} Uhr`;
  if (meeting.orderId || meeting.companyId) {
    await logActivity({ type: "MEETING", title: `Besprechung geplant: ${meeting.title}`, body: `${when}${meeting.location ? ` · ${meeting.location}` : ""}`, orderId: meeting.orderId, companyId: meeting.companyId, authorUserId: actor.userId, authorLabel: actor.label, clientVisible: meeting.customerVisible, ...internalLink(meeting) });
  }
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "meeting.created", entityType: "Meeting", entityId: meeting.id, orderId: meeting.orderId, companyId: meeting.companyId, summary: `Besprechung geplant: ${meeting.title}, ${when}` });
  for (const user of users) {
    if (user.id === actor.userId) continue;
    await notify({ userId: user.id, type: "ASSIGNMENT", title: `Besprechung: ${meeting.title}`, body: `${when}${meeting.location ? ` · ${meeting.location}` : ""}`, link: `/kalender/termin/${meeting.id}` });
  }
  return meeting;
}

/** Ändert Termin, Ort, Teilnehmende oder Tagesordnung einer geplanten Besprechung. */
export async function updateMeeting(meetingId: string, input: MeetingInput, actor: MeetingActor) {
  const existing = await db.meeting.findUnique({ where: { id: meetingId } });
  if (!existing) throw new ActionError("Die Besprechung wurde nicht gefunden.");
  if (existing.status !== "PLANNED") throw new ActionError("Nur geplante Besprechungen lassen sich ändern.");
  const { participants, users, scheduledAt } = await resolve({ ...input, orderId: existing.orderId, companyId: existing.companyId });
  const done = new Map(parseAgenda(existing.agenda).map((point) => [point.title, point.done]));
  const moved = existing.scheduledAt.getTime() !== scheduledAt.getTime();
  const meeting = await db.meeting.update({
    where: { id: existing.id },
    data: {
      title: input.title.trim(),
      scheduledAt,
      durationMinutes: input.durationMinutes,
      location: input.location?.trim() || null,
      ownerUserId: input.ownerUserId ?? existing.ownerUserId,
      participants: participants as object[],
      agenda: (input.agenda ?? []).map((title) => title.trim()).filter(Boolean).map((title) => ({ title, done: done.get(title) ?? false })),
      customerVisible: input.customerVisible ?? existing.customerVisible,
    },
  });
  if (moved) {
    const from = `${formatDay(toDay(existing.scheduledAt))}, ${clock(existing.scheduledAt)} Uhr`;
    const to = `${formatDay(input.day)}, ${input.time} Uhr`;
    if (meeting.orderId || meeting.companyId) {
      await logActivity({ type: "MEETING", title: `Besprechung verschoben: ${meeting.title}`, body: `${from} → ${to}`, orderId: meeting.orderId, companyId: meeting.companyId, authorUserId: actor.userId, authorLabel: actor.label, clientVisible: meeting.customerVisible, ...internalLink(meeting) });
    }
    for (const user of users) {
      if (user.id === actor.userId) continue;
      await notify({ userId: user.id, type: "SYSTEM", title: `Besprechung verschoben: ${meeting.title}`, body: `${from} → ${to}`, link: `/kalender/termin/${meeting.id}` });
    }
  }
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "meeting.updated", entityType: "Meeting", entityId: meeting.id, orderId: meeting.orderId, companyId: meeting.companyId, summary: `Besprechung geändert: ${meeting.title}`, before: { scheduledAt: existing.scheduledAt, location: existing.location }, after: { scheduledAt: meeting.scheduledAt, location: meeting.location } });
  return meeting;
}

/** Sagt eine geplante Besprechung ab. Wiederholtes Absagen ändert nichts. */
export async function cancelMeeting(meetingId: string, reason: string, actor: MeetingActor) {
  const existing = await db.meeting.findUnique({ where: { id: meetingId } });
  if (!existing) throw new ActionError("Die Besprechung wurde nicht gefunden.");
  if (existing.status === "CANCELLED") return existing;
  if (existing.status !== "PLANNED") throw new ActionError("Eine Besprechung, die stattgefunden hat, lässt sich nicht absagen.");
  const meeting = await db.meeting.update({ where: { id: existing.id }, data: { status: "CANCELLED" } });
  const when = `${formatDay(toDay(existing.scheduledAt))}, ${clock(existing.scheduledAt)} Uhr`;
  if (meeting.orderId || meeting.companyId) {
    await logActivity({ type: "MEETING", title: `Besprechung abgesagt: ${meeting.title}`, body: [when, reason.trim()].filter(Boolean).join(" · "), orderId: meeting.orderId, companyId: meeting.companyId, authorUserId: actor.userId, authorLabel: actor.label, clientVisible: meeting.customerVisible });
  }
  for (const participant of parseParticipants(existing.participants)) {
    if (!participant.userId || participant.userId === actor.userId) continue;
    await notify({ userId: participant.userId, type: "SYSTEM", title: `Besprechung abgesagt: ${meeting.title}`, body: [when, reason.trim()].filter(Boolean).join(" · "), link: `/kalender` });
  }
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "meeting.cancelled", entityType: "Meeting", entityId: meeting.id, orderId: meeting.orderId, companyId: meeting.companyId, summary: `Besprechung abgesagt: ${meeting.title}, ${when}${reason.trim() ? ` – ${reason.trim()}` : ""}` });
  return meeting;
}
