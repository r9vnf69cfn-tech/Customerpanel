import "server-only";
import { audit } from "@/lib/audit";
import { db, type Db } from "@/lib/db";
import { ActionError } from "@/lib/errors";
import { logActivity } from "@/server/activity";
import { queueMail } from "@/server/mail";

// Kundenupdates: vorbereitete Texte an den Kunden – aus einer Besprechung oder als Wochen- bzw.
// Monatsupdate. Sie entstehen als Entwurf, bleiben bearbeitbar und erreichen den Kunden erst
// durch eine bewusste Veröffentlichung (Verlauf im Portal und E-Mail an die Kontakte mit Zugang).

export const UPDATE_KINDS = { WEEKLY: "Wochenupdate", MONTHLY: "Monatsupdate", MEETING: "Besprechung", OTHER: "Update" } as const;
export type UpdateKind = keyof typeof UPDATE_KINDS;

export interface UpdateActor {
  userId: string;
  label: string;
}

const APP_URL = () => (process.env.APP_URL ?? "http://localhost:3000").replace(/\/$/, "");

export async function createUpdateDraft(
  input: { orderId: string; kind: UpdateKind; title: string; body: string; periodStart?: Date | null; periodEnd?: Date | null },
  actor: UpdateActor,
  client: Db = db,
) {
  return client.clientUpdate.create({
    data: { orderId: input.orderId, kind: input.kind, title: input.title.trim(), body: input.body.trim(), periodStart: input.periodStart ?? null, periodEnd: input.periodEnd ?? null, status: "DRAFT", createdById: actor.userId },
  });
}

/** Ändert Titel und Text eines Entwurfs. Veröffentlichte Updates bleiben, wie der Kunde sie erhalten hat. */
export async function saveClientUpdate(updateId: string, patch: { title: string; body: string }, actor: UpdateActor) {
  const update = await db.clientUpdate.findUnique({ where: { id: updateId } });
  if (!update) throw new ActionError("Das Update wurde nicht gefunden.");
  if (update.status !== "DRAFT") throw new ActionError("Das Update ist bereits veröffentlicht und lässt sich nicht mehr ändern.");
  if (!patch.title.trim()) throw new ActionError("Bitte einen Titel angeben.", { title: "Titel fehlt." });
  if (!patch.body.trim()) throw new ActionError("Bitte einen Text angeben.", { body: "Text fehlt." });
  const saved = await db.clientUpdate.update({ where: { id: update.id }, data: { title: patch.title.trim(), body: patch.body.trim() } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "client_update.edited", entityType: "ClientUpdate", entityId: update.id, orderId: update.orderId, summary: `Kundenupdate bearbeitet: ${saved.title}`, before: { title: update.title, body: update.body }, after: { title: saved.title, body: saved.body } });
  return saved;
}

/**
 * Veröffentlicht ein Update bewusst: Es erscheint im Verlauf des Kundenportals und geht als
 * Hinweis an die Kontakte mit Portalzugang. Wiederholtes Veröffentlichen ändert nichts.
 */
export async function publishClientUpdate(updateId: string, actor: UpdateActor) {
  const result = await db.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "ClientUpdate" WHERE id = ${updateId} FOR UPDATE`;
    if (locked.length === 0) throw new ActionError("Das Update wurde nicht gefunden.");
    const update = await tx.clientUpdate.findUniqueOrThrow({ where: { id: updateId }, include: { order: { select: { id: true, title: true, companyId: true } } } });
    if (update.status === "PUBLISHED") return { update, fresh: false };
    if (!update.title.trim() || !update.body.trim()) throw new ActionError("Titel und Text dürfen nicht leer sein.");
    const published = await tx.clientUpdate.update({ where: { id: update.id }, data: { status: "PUBLISHED", publishedAt: new Date(), publishedById: actor.userId } });
    await logActivity({ type: update.kind === "MEETING" ? "MEETING" : "STATUS", title: update.title, body: update.body, orderId: update.orderId, authorUserId: actor.userId, authorLabel: actor.label, clientVisible: true, meta: { clientUpdateId: update.id } }, tx);
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "client_update.published", entityType: "ClientUpdate", entityId: update.id, orderId: update.orderId, companyId: update.order.companyId, summary: `Kundenupdate veröffentlicht: ${update.title}` }, tx);
    return { update: { ...published, order: update.order }, fresh: true };
  });
  if (result.fresh) {
    const contacts = await db.orderContact.findMany({
      where: { orderId: result.update.orderId, portalAccess: true, contact: { archivedAt: null, email: { not: null } } },
      select: { contact: { select: { id: true, firstName: true, lastName: true, email: true } } },
    });
    for (const { contact } of contacts) {
      if (!contact.email) continue;
      await queueMail({
        to: contact.email,
        toName: `${contact.firstName} ${contact.lastName}`,
        subject: "Neues zu „{auftrag}“: {titel}",
        body: "Guten Tag,\n\nzu „{auftrag}“ gibt es ein Update von uns:\n\n{text}\n\nIm Kundenportal finden Sie es zusammen mit dem bisherigen Verlauf:\n{link}",
        vars: { auftrag: result.update.order.title, titel: result.update.title, text: result.update.body, link: `${APP_URL()}/portal/auftraege/${result.update.orderId}` },
        dedupeKey: `client_update.published:${result.update.id}:${contact.id}`,
        relatedType: "ClientUpdate",
        relatedId: result.update.id,
        companyId: result.update.order.companyId,
        orderId: result.update.orderId,
        createdById: actor.userId,
      });
    }
  }
  return result.update;
}

/** Verwirft einen Entwurf. Veröffentlichte Updates bleiben erhalten. */
export async function discardClientUpdate(updateId: string, actor: UpdateActor) {
  const update = await db.clientUpdate.findUnique({ where: { id: updateId } });
  if (!update) return null;
  if (update.status !== "DRAFT") throw new ActionError("Ein veröffentlichtes Update lässt sich nicht verwerfen.");
  await db.$transaction(async (tx) => {
    await tx.meeting.updateMany({ where: { clientUpdateId: update.id }, data: { clientUpdateId: null } });
    await tx.clientUpdate.delete({ where: { id: update.id } });
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "client_update.discarded", entityType: "ClientUpdate", entityId: update.id, orderId: update.orderId, summary: `Entwurf des Kundenupdates verworfen: ${update.title}` }, tx);
  });
  return update;
}

// ── Wochen- und Monatsupdates aus Projektdaten ──────────────────────────────

export interface UpdateFacts {
  done: string[];
  doing: string[];
  waiting: string[];
  dates: string[];
}

const dayFmt = new Intl.DateTimeFormat("de-DE", { day: "2-digit", month: "2-digit", year: "numeric", timeZone: "UTC" });
const utcDay = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));

/** Zeitraum eines Updates: die Kalenderwoche (Montag bis Sonntag) bzw. der Kalendermonat des Stichtags. */
export function updatePeriod(kind: "WEEKLY" | "MONTHLY", reference: Date): { start: Date; end: Date } {
  const ref = utcDay(reference);
  if (kind === "MONTHLY") return { start: new Date(Date.UTC(ref.getUTCFullYear(), ref.getUTCMonth(), 1)), end: new Date(Date.UTC(ref.getUTCFullYear(), ref.getUTCMonth() + 1, 0)) };
  const start = new Date(ref.getTime() - ((ref.getUTCDay() + 6) % 7) * 86400000);
  return { start, end: new Date(start.getTime() + 6 * 86400000) };
}

/** Tatsächlicher Stand des Auftrags für ein Update: erledigt, in Arbeit, wartet auf den Kunden, nächste Termine. */
export async function updateFacts(orderId: string, period: { start: Date; end: Date }, today: Date, client: Db = db): Promise<UpdateFacts> {
  const until = new Date(period.end.getTime() + 86400000);
  const horizon = new Date(today.getTime() + 30 * 86400000);
  const [doneTasks, doneMilestones, doing, material, approvals, changes, queries, milestones, meetings] = await Promise.all([
    client.task.findMany({ where: { orderId, status: "DONE", completedAt: { gte: period.start, lt: until } }, orderBy: { completedAt: "asc" }, select: { title: true }, take: 40 }),
    client.milestone.findMany({ where: { orderId, status: "DONE", customerVisible: true, doneAt: { gte: period.start, lt: until } }, select: { title: true } }),
    client.task.findMany({ where: { orderId, status: { in: ["DOING", "REVIEW"] } }, orderBy: { dueDate: "asc" }, select: { title: true, dueDate: true }, take: 20 }),
    client.materialRequest.findMany({ where: { orderId, required: true, status: { in: ["REQUESTED", "UNSUITABLE", "REPLACEMENT_REQUESTED"] } }, orderBy: { neededBy: "asc" }, select: { title: true, neededBy: true } }),
    client.approvalRequest.findMany({ where: { orderId, status: "OPEN" }, select: { title: true, dueDate: true } }),
    client.changeRequest.findMany({ where: { orderId, status: "OFFERED" }, select: { number: true, title: true } }),
    client.query.findMany({ where: { orderId, status: "OPEN", fromUserId: { not: null } }, select: { subject: true, dueDate: true } }),
    client.milestone.findMany({ where: { orderId, status: "PLANNED", customerVisible: true, plannedDate: { gte: today, lte: horizon } }, orderBy: { plannedDate: "asc" }, select: { title: true, plannedDate: true } }),
    client.meeting.findMany({ where: { orderId, status: "PLANNED", customerVisible: true, scheduledAt: { gte: today, lte: horizon } }, orderBy: { scheduledAt: "asc" }, select: { title: true, scheduledAt: true } }),
  ]);
  const until2 = (d: Date | null) => (d ? ` (bis ${dayFmt.format(d)})` : "");
  return {
    done: [...new Set([...doneMilestones.map((m) => m.title), ...doneTasks.map((t) => t.title)])],
    doing: doing.map((t) => `${t.title}${t.dueDate ? ` (geplant bis ${dayFmt.format(t.dueDate)})` : ""}`),
    waiting: [
      ...material.map((m) => `Material: ${m.title}${until2(m.neededBy)}`),
      ...approvals.map((a) => `Freigabe: ${a.title}${until2(a.dueDate)}`),
      ...changes.map((c) => `Nachtrag ${c.number}: ${c.title} – Ihre Bestätigung steht aus`),
      ...queries.map((q) => `Rückfrage: ${q.subject}${until2(q.dueDate)}`),
    ],
    dates: [...milestones.map((m) => ({ at: m.plannedDate!, text: `${dayFmt.format(m.plannedDate!)} – ${m.title}` })), ...meetings.map((m) => ({ at: m.scheduledAt, text: `${dayFmt.format(utcDay(m.scheduledAt))} – ${m.title}` }))].sort((a, b) => a.at.getTime() - b.at.getTime()).map((d) => d.text),
  };
}

export function updateText(facts: UpdateFacts): string {
  const block = (heading: string, lines: string[]) => (lines.length ? [`${heading}:`, ...lines.map((l) => `– ${l}`), ""] : []);
  const lines = [...block("Erledigt", facts.done), ...block("In Arbeit", facts.doing), ...block("Wartet auf Sie", facts.waiting), ...block("Nächste Termine", facts.dates)];
  return lines.join("\n").trim();
}

/**
 * Bereitet ein Wochen- oder Monatsupdate als Entwurf vor – aus dem tatsächlichen Stand des
 * Auftrags. Für denselben Auftrag und Zeitraum gibt es höchstens einen offenen Entwurf; ein
 * zweiter Aufruf führt zum vorhandenen. Veröffentlicht wird erst durch `publishClientUpdate`.
 */
export async function prepareClientUpdate(input: { orderId: string; kind: "WEEKLY" | "MONTHLY"; reference: Date; today: Date }, actor: UpdateActor) {
  const order = await db.order.findUnique({ where: { id: input.orderId }, select: { id: true, title: true } });
  if (!order) throw new ActionError("Der Auftrag wurde nicht gefunden.", { orderId: "Auftrag fehlt." });
  const period = updatePeriod(input.kind, input.reference);
  const existing = await db.clientUpdate.findFirst({ where: { orderId: order.id, kind: input.kind, periodStart: period.start, status: "DRAFT" } });
  if (existing) return { update: existing, created: false };
  const facts = await updateFacts(order.id, period, input.today);
  const body = updateText(facts);
  if (!body) throw new ActionError("Für diesen Zeitraum ist am Auftrag nichts erfasst – es gibt nichts, woraus sich ein Update vorbereiten ließe.");
  const label = input.kind === "WEEKLY" ? `Wochenupdate ${dayFmt.format(period.start)} – ${dayFmt.format(period.end)}` : `Monatsupdate ${new Intl.DateTimeFormat("de-DE", { month: "long", year: "numeric", timeZone: "UTC" }).format(period.start)}`;
  const update = await createUpdateDraft({ orderId: order.id, kind: input.kind, title: `${label}: ${order.title}`, body, periodStart: period.start, periodEnd: period.end }, actor);
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "client_update.prepared", entityType: "ClientUpdate", entityId: update.id, orderId: order.id, summary: `Kundenupdate vorbereitet: ${update.title}` });
  return { update, created: true };
}
