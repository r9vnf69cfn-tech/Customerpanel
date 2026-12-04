import "server-only";
import { audit } from "@/lib/audit";
import { clock, formatDay, formatDayLong, isoDay, parseDay, toDay, zonedInstant } from "@/lib/dates";
import { db, type Db } from "@/lib/db";
import { ActionError } from "@/lib/errors";
import { logActivity } from "@/server/activity";
import { createUpdateDraft } from "@/server/client-updates";
import { notify } from "@/server/notify";
import { createTask } from "@/server/tasks";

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

// ── Besprechungsmodus ──────────────────────────────────────────────────────
// Während der Besprechung entstehen Ergebnisse an den Gesprächspunkten. Erst der Abschluss macht
// daraus Aufgaben, Zusagen und Entscheidungen im Verlauf, ein bearbeitbares Protokoll und – auf
// Wunsch – den Entwurf eines Kundenupdates. Der Abschluss wirkt genau einmal.

export const OUTCOME_KINDS = { DECISION: "Entscheidung", TASK: "Aufgabe", COMMITMENT: "Zusage", NOTE: "Notiz" } as const;
export type OutcomeKind = keyof typeof OUTCOME_KINDS;

export interface MeetingOutcome {
  id: string;
  kind: OutcomeKind;
  text: string;
  /** Titel des Gesprächspunkts, zu dem das Ergebnis gehört. */
  topic: string | null;
  assigneeId: string | null;
  assigneeName: string | null;
  /** Frist als ISO-Tag. */
  dueDate: string | null;
  /** Nach dem Abschluss: die Aufgabe bzw. der Verlaufseintrag, der daraus entstanden ist. */
  taskId: string | null;
  activityId: string | null;
}

export function parseOutcomes(value: unknown): MeetingOutcome[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry, index) => {
    if (!entry || typeof entry !== "object") return [];
    const e = entry as Record<string, unknown>;
    if (typeof e.text !== "string" || !e.text.trim()) return [];
    const kind = typeof e.kind === "string" && e.kind in OUTCOME_KINDS ? (e.kind as OutcomeKind) : "NOTE";
    const text = (key: string) => (typeof e[key] === "string" && e[key] ? (e[key] as string) : null);
    return [{ id: text("id") ?? `alt-${index}`, kind, text: e.text.trim(), topic: text("topic"), assigneeId: text("assigneeId"), assigneeName: text("assigneeName"), dueDate: text("dueDate"), taskId: text("taskId"), activityId: text("activityId") }];
  });
}

type Tx = Parameters<Parameters<typeof db.$transaction>[0]>[0];

/** Lädt die Besprechung mit Zeilensperre, damit gleichzeitige Eingaben einander nicht überschreiben. */
async function lockMeeting(tx: Tx, meetingId: string) {
  const locked = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "Meeting" WHERE id = ${meetingId} FOR UPDATE`;
  if (locked.length === 0) throw new ActionError("Die Besprechung wurde nicht gefunden.");
  return tx.meeting.findUniqueOrThrow({ where: { id: meetingId } });
}

function assertRunning(meeting: { status: string }) {
  if (meeting.status === "CANCELLED") throw new ActionError("Die Besprechung ist abgesagt.");
  if (meeting.status !== "PLANNED") throw new ActionError("Die Besprechung ist bereits abgeschlossen. Änderungen stehen jetzt im Protokoll.");
}

/** Hakt einen Gesprächspunkt als besprochen ab (oder nimmt den Haken zurück). */
export async function setAgendaPointDone(meetingId: string, index: number, done: boolean) {
  return db.$transaction(async (tx) => {
    const meeting = await lockMeeting(tx, meetingId);
    assertRunning(meeting);
    const agenda = parseAgenda(meeting.agenda);
    if (!agenda[index]) throw new ActionError("Diesen Gesprächspunkt gibt es nicht mehr.");
    agenda[index] = { ...agenda[index], done };
    return tx.meeting.update({ where: { id: meeting.id }, data: { agenda: agenda as object[] } });
  });
}

/** Ergänzt während der Besprechung einen Gesprächspunkt. */
export async function addAgendaPoint(meetingId: string, title: string) {
  const text = title.trim();
  if (!text) throw new ActionError("Bitte den Gesprächspunkt benennen.", { title: "Fehlt." });
  return db.$transaction(async (tx) => {
    const meeting = await lockMeeting(tx, meetingId);
    assertRunning(meeting);
    const agenda = parseAgenda(meeting.agenda);
    if (agenda.length >= 40) throw new ActionError("Mehr als 40 Gesprächspunkte lassen sich nicht führen.");
    if (agenda.some((point) => point.title === text)) throw new ActionError("Diesen Gesprächspunkt gibt es schon.", { title: "Schon vorhanden." });
    return tx.meeting.update({ where: { id: meeting.id }, data: { agenda: [...agenda, { title: text, done: false }] as object[] } });
  });
}

export interface OutcomeInput {
  kind: OutcomeKind;
  text: string;
  topic?: string | null;
  assigneeId?: string | null;
  dueDate?: Date | null;
}

/** Hält ein Ergebnis fest. Aufgaben und Zusagen entstehen erst beim Abschluss der Besprechung. */
export async function addOutcome(meetingId: string, input: OutcomeInput): Promise<MeetingOutcome> {
  const text = input.text.trim();
  if (!text) throw new ActionError("Bitte das Ergebnis in einem Satz festhalten.", { text: "Fehlt." });
  if (!(input.kind in OUTCOME_KINDS)) throw new ActionError("Diese Art gibt es nicht.", { kind: "Bitte wählen." });
  const needsOwner = input.kind === "TASK" || input.kind === "COMMITMENT";
  const assignee = needsOwner && input.assigneeId ? await db.user.findFirst({ where: { id: input.assigneeId, active: true, role: { not: "CLIENT" } }, select: { id: true, name: true } }) : null;
  if (needsOwner && input.assigneeId && !assignee) throw new ActionError("Die zuständige Person wurde nicht gefunden.", { assigneeId: "Bitte neu wählen." });
  if (input.kind === "COMMITMENT" && !input.dueDate) throw new ActionError("Eine Zusage braucht einen Termin.", { dueDate: "Bis wann?" });
  return db.$transaction(async (tx) => {
    const meeting = await lockMeeting(tx, meetingId);
    assertRunning(meeting);
    const outcomes = parseOutcomes(meeting.outcomes);
    if (outcomes.length >= 200) throw new ActionError("Mehr als 200 Ergebnisse lassen sich nicht festhalten.");
    const topic = input.topic && parseAgenda(meeting.agenda).some((point) => point.title === input.topic) ? input.topic : null;
    const outcome: MeetingOutcome = {
      id: `e${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`,
      kind: input.kind,
      text,
      topic,
      assigneeId: assignee?.id ?? null,
      assigneeName: assignee?.name ?? null,
      dueDate: needsOwner && input.dueDate ? isoDay(input.dueDate) : null,
      taskId: null,
      activityId: null,
    };
    await tx.meeting.update({ where: { id: meeting.id }, data: { outcomes: [...outcomes, outcome] as object[] } });
    return outcome;
  });
}

export async function removeOutcome(meetingId: string, outcomeId: string) {
  return db.$transaction(async (tx) => {
    const meeting = await lockMeeting(tx, meetingId);
    assertRunning(meeting);
    const outcomes = parseOutcomes(meeting.outcomes);
    return tx.meeting.update({ where: { id: meeting.id }, data: { outcomes: outcomes.filter((o) => o.id !== outcomeId) as object[] } });
  });
}

function outcomeLine(outcome: MeetingOutcome): string {
  const who = outcome.kind === "TASK" || outcome.kind === "COMMITMENT" ? [outcome.assigneeName, outcome.dueDate ? `bis ${formatDay(parseDay(outcome.dueDate)!)}` : null].filter(Boolean).join(", ") : "";
  return `${OUTCOME_KINDS[outcome.kind]}: ${outcome.text}${who ? ` (${who})` : ""}`;
}

interface ProtocolSource {
  title: string;
  scheduledAt: Date;
  durationMinutes: number;
  location: string | null;
  participants: MeetingParticipant[];
  agenda: AgendaPoint[];
  outcomes: MeetingOutcome[];
  order: { number: string; title: string } | null;
  company: string | null;
}

/** Protokoll als Text – Ausgangspunkt zum Bearbeiten, nichts wird hinzugedichtet. */
export function buildProtocol(m: ProtocolSource): string {
  const end = new Date(m.scheduledAt.getTime() + m.durationMinutes * 60000);
  const lines: string[] = [`Besprechung: ${m.title}`, `${formatDayLong(toDay(m.scheduledAt))}, ${clock(m.scheduledAt)}–${clock(end)} Uhr${m.location ? ` · ${m.location}` : ""}`];
  if (m.order) lines.push(`Auftrag: ${m.order.number} · ${m.order.title}`);
  else if (m.company) lines.push(`Kunde: ${m.company}`);
  const client = m.participants.filter((p) => p.kind === "Kunde").map((p) => p.name);
  const agency = m.participants.filter((p) => p.kind === "Agentur").map((p) => p.name);
  if (client.length || agency.length) lines.push(`Teilnehmende: ${[client.length ? `${client.join(", ")} (${m.company ?? "Kunde"})` : null, agency.length ? `${agency.join(", ")} (Agentur)` : null].filter(Boolean).join("; ")}`);
  if (m.agenda.length) {
    lines.push("", "Gesprächspunkte");
    m.agenda.forEach((point, index) => {
      lines.push(`${index + 1}. ${point.title}${point.done ? "" : " – nicht besprochen"}`);
      for (const outcome of m.outcomes.filter((o) => o.topic === point.title)) lines.push(`   – ${outcomeLine(outcome)}`);
    });
  }
  const topics = new Set(m.agenda.map((point) => point.title));
  const loose = m.outcomes.filter((o) => !o.topic || !topics.has(o.topic));
  if (loose.length) {
    lines.push("", m.agenda.length ? "Weitere Ergebnisse" : "Ergebnisse");
    for (const outcome of loose) lines.push(`– ${outcomeLine(outcome)}`);
  }
  if (m.agenda.length === 0 && m.outcomes.length === 0) lines.push("", "Es wurden keine Ergebnisse festgehalten.");
  return lines.join("\n");
}

/** Zusammenfassung für den Kunden: Entscheidungen, was die Agentur übernimmt, was offen blieb. Notizen bleiben intern. */
export function buildClientSummary(m: ProtocolSource, signature: string): string {
  const day = formatDay(toDay(m.scheduledAt));
  const lines: string[] = ["Guten Tag,", "", `hier die Zusammenfassung unserer Besprechung „${m.title}“ vom ${day}.`];
  const decisions = m.outcomes.filter((o) => o.kind === "DECISION");
  const ours = m.outcomes.filter((o) => o.kind === "TASK" || o.kind === "COMMITMENT");
  const discussed = m.agenda.filter((point) => point.done);
  const open = m.agenda.filter((point) => !point.done);
  if (decisions.length) lines.push("", "Entschieden", ...decisions.map((o) => `– ${o.text}`));
  if (ours.length) lines.push("", "Das übernehmen wir", ...ours.map((o) => `– ${o.text}${o.dueDate ? ` (bis ${formatDay(parseDay(o.dueDate)!)})` : ""}`));
  if (discussed.length) lines.push("", "Besprochen", ...discussed.map((point) => `– ${point.title}`));
  if (open.length) lines.push("", "Offen geblieben", ...open.map((point) => `– ${point.title}`));
  lines.push("", "Viele Grüße", signature);
  return lines.join("\n");
}

async function protocolSource(client: Db, meeting: { title: string; scheduledAt: Date; durationMinutes: number; location: string | null; participants: unknown; agenda: unknown; orderId: string | null; companyId: string | null }, outcomes: MeetingOutcome[]): Promise<ProtocolSource> {
  const [order, company] = await Promise.all([
    meeting.orderId ? client.order.findUnique({ where: { id: meeting.orderId }, select: { number: true, title: true } }) : Promise.resolve(null),
    meeting.companyId ? client.company.findUnique({ where: { id: meeting.companyId }, select: { name: true } }) : Promise.resolve(null),
  ]);
  return { title: meeting.title, scheduledAt: meeting.scheduledAt, durationMinutes: meeting.durationMinutes, location: meeting.location, participants: parseParticipants(meeting.participants), agenda: parseAgenda(meeting.agenda), outcomes, order, company: company?.name ?? null };
}

/**
 * Schließt die Besprechung ab: Aufgaben, Zusagen und Entscheidungen entstehen, das Protokoll wird
 * erzeugt und – wenn gewünscht und ein Auftrag vorhanden ist – ein Kundenupdate als Entwurf.
 * Wiederholtes Abschließen legt nichts doppelt an.
 */
export async function concludeMeeting(meetingId: string, opts: { clientUpdate: boolean }, actor: MeetingActor) {
  return db.$transaction(async (tx) => {
    const meeting = await lockMeeting(tx, meetingId);
    if (meeting.status === "HELD") return { meeting, fresh: false };
    assertRunning(meeting);
    const outcomes = parseOutcomes(meeting.outcomes);
    const origin = `Aus der Besprechung „${meeting.title}“ vom ${formatDay(toDay(meeting.scheduledAt))}.`;
    const link = { linkUrl: `/kalender/termin/${meeting.id}`, linkLabel: "Protokoll öffnen" };
    for (const outcome of outcomes) {
      const due = outcome.dueDate ? parseDay(outcome.dueDate) : null;
      if (outcome.kind === "TASK" && !outcome.taskId) {
        const sourceId = `${meeting.id}:${outcome.id}`;
        const existing = await tx.task.findFirst({ where: { sourceType: "MEETING", sourceId }, select: { id: true } });
        const task = existing ?? (await createTask({ orderId: meeting.orderId, title: outcome.text, description: origin, assigneeId: outcome.assigneeId, dueDate: due, sourceType: "MEETING", sourceId }, actor, tx));
        outcome.taskId = task.id;
      } else if (outcome.kind === "COMMITMENT" && !outcome.activityId) {
        const activity = await logActivity({ type: "COMMITMENT", title: outcome.text, body: origin, orderId: meeting.orderId, companyId: meeting.companyId, authorUserId: actor.userId, authorLabel: actor.label, dueDate: due, ownerUserId: outcome.assigneeId ?? actor.userId, ...link }, tx);
        outcome.activityId = activity.id;
      } else if (outcome.kind === "DECISION" && !outcome.activityId && (meeting.orderId || meeting.companyId)) {
        const activity = await logActivity({ type: "DECISION", title: outcome.text, body: origin, orderId: meeting.orderId, companyId: meeting.companyId, authorUserId: actor.userId, authorLabel: actor.label, ...link }, tx);
        outcome.activityId = activity.id;
      }
    }
    const source = await protocolSource(tx, meeting, outcomes);
    let clientUpdateId = meeting.clientUpdateId;
    if (opts.clientUpdate && meeting.orderId && !clientUpdateId) {
      const day = toDay(meeting.scheduledAt);
      const update = await createUpdateDraft({ orderId: meeting.orderId, kind: "MEETING", title: `Besprechung vom ${formatDay(day)}: ${meeting.title}`, body: buildClientSummary(source, actor.label), periodStart: day, periodEnd: day }, actor, tx);
      clientUpdateId = update.id;
    }
    const held = await tx.meeting.update({ where: { id: meeting.id }, data: { status: "HELD", heldAt: new Date(), outcomes: outcomes as object[], protocol: buildProtocol(source), clientUpdateId } });
    const count = (kind: OutcomeKind, one: string, many: string) => {
      const n = outcomes.filter((o) => o.kind === kind).length;
      return n === 0 ? null : `${n} ${n === 1 ? one : many}`;
    };
    const summary = [count("DECISION", "Entscheidung", "Entscheidungen"), count("TASK", "Aufgabe", "Aufgaben"), count("COMMITMENT", "Zusage", "Zusagen")].filter(Boolean).join(", ");
    if (meeting.orderId || meeting.companyId) {
      await logActivity({ type: "MEETING", title: `Besprechung gehalten: ${meeting.title}`, body: summary || "Ohne festgehaltene Ergebnisse.", orderId: meeting.orderId, companyId: meeting.companyId, authorUserId: actor.userId, authorLabel: actor.label, ...link }, tx);
    }
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "meeting.held", entityType: "Meeting", entityId: meeting.id, orderId: meeting.orderId, companyId: meeting.companyId, summary: `Besprechung abgeschlossen: ${meeting.title}${summary ? ` – ${summary}` : ""}` }, tx);
    return { meeting: held, fresh: true };
  });
}

/** Ändert das Protokoll einer abgeschlossenen Besprechung; der vorherige Text bleibt im Änderungsprotokoll. */
export async function updateProtocol(meetingId: string, protocol: string, actor: MeetingActor) {
  const meeting = await db.meeting.findUnique({ where: { id: meetingId } });
  if (!meeting) throw new ActionError("Die Besprechung wurde nicht gefunden.");
  if (meeting.status !== "HELD") throw new ActionError("Das Protokoll entsteht mit dem Abschluss der Besprechung.");
  const text = protocol.trim();
  if (!text) throw new ActionError("Das Protokoll darf nicht leer sein.", { protocol: "Text fehlt." });
  if (text === meeting.protocol) return meeting;
  const saved = await db.meeting.update({ where: { id: meeting.id }, data: { protocol: text } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "meeting.protocol_edited", entityType: "Meeting", entityId: meeting.id, orderId: meeting.orderId, companyId: meeting.companyId, summary: `Protokoll bearbeitet: ${meeting.title}`, before: { protocol: meeting.protocol }, after: { protocol: text } });
  return saved;
}

/** Bereitet nachträglich ein Kundenupdate aus der gehaltenen Besprechung vor (als Entwurf). */
export async function prepareMeetingUpdate(meetingId: string, actor: MeetingActor) {
  return db.$transaction(async (tx) => {
    const meeting = await lockMeeting(tx, meetingId);
    if (meeting.status !== "HELD") throw new ActionError("Ein Kundenupdate entsteht erst nach der Besprechung.");
    if (!meeting.orderId) throw new ActionError("Ein Kundenupdate braucht einen Auftrag.");
    if (meeting.clientUpdateId) return meeting;
    const day = toDay(meeting.scheduledAt);
    const source = await protocolSource(tx, meeting, parseOutcomes(meeting.outcomes));
    const update = await createUpdateDraft({ orderId: meeting.orderId, kind: "MEETING", title: `Besprechung vom ${formatDay(day)}: ${meeting.title}`, body: buildClientSummary(source, actor.label), periodStart: day, periodEnd: day }, actor, tx);
    return tx.meeting.update({ where: { id: meeting.id }, data: { clientUpdateId: update.id } });
  });
}
