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
