"use server";

import { z } from "zod";
import { assertOrderAccess } from "@/lib/access";
import { ActionError, formAction } from "@/lib/action";
import { db } from "@/lib/db";
import { actionUser, type SessionUser } from "@/lib/session";
import { zId, zOptionalDay, zOptionalId, zOptionalText, zText } from "@/lib/validation";
import { completeCommitment, logActivity, publishActivity, unpublishActivity } from "@/server/activity";

// Aktionen des Reiters „Verlauf“. Schreiben und Zusagen abhaken dürfen alle, die am Auftrag
// arbeiten; für den Kunden sichtbar machen nur, wer veröffentlichen darf (`portal.publish`).

const actor = (user: SessionUser) => ({ userId: user.id, label: user.name });

const ENTRY_TYPES = ["NOTE", "CALL", "MEETING", "DECISION", "COMMITMENT", "CUSTOMER_REQUEST"] as const;

/** Der Eintrag muss zu genau diesem Auftrag gehören – die Kennung aus dem Browser allein genügt nicht. */
async function entryOf(orderId: string, activityId: string) {
  const activity = await db.activity.findFirst({ where: { id: activityId, orderId }, select: { id: true, type: true, title: true, doneAt: true } });
  if (!activity) throw new ActionError("Der Eintrag gehört nicht zu diesem Auftrag.");
  return activity;
}

export const addEntryAction = formAction(
  z.object({
    orderId: zId,
    type: z.enum(ENTRY_TYPES),
    title: zText(200, "Bitte kurz benennen, worum es geht."),
    body: zOptionalText(4000),
    dueDate: zOptionalDay,
    ownerUserId: zOptionalId,
  }),
  async (data) => {
    const user = await actionUser();
    await assertOrderAccess(user, data.orderId);
    let ownerUserId: string | null = null;
    if (data.type === "COMMITMENT") {
      if (!data.dueDate) throw new ActionError("Eine Zusage braucht einen Termin.", { dueDate: "Bis wann ist es zugesagt?" });
      ownerUserId = data.ownerUserId ?? user.id;
      if (ownerUserId !== user.id) {
        // Zuständig sein kann, wer am Auftrag arbeitet.
        const owner = await db.user.findFirst({ where: { id: ownerUserId, active: true, role: { not: "CLIENT" }, OR: [{ memberships: { some: { orderId: data.orderId } } }, { ledOrders: { some: { id: data.orderId } } }] }, select: { id: true } });
        if (!owner) throw new ActionError("Diese Person arbeitet nicht an diesem Auftrag.", { ownerUserId: "Bitte neu wählen." });
      }
    }
    const entry = await logActivity({
      type: data.type,
      title: data.title,
      body: data.body,
      orderId: data.orderId,
      authorUserId: user.id,
      authorLabel: user.name,
      dueDate: data.type === "COMMITMENT" ? data.dueDate : null,
      ownerUserId,
    });
    return { message: data.type === "COMMITMENT" ? "Zusage festgehalten. Sie erscheint zum Termin in „Heute“." : "Im Verlauf festgehalten – intern.", data: { id: entry.id } };
  },
);

export const completeCommitmentAction = formAction(z.object({ orderId: zId, activityId: zId }), async (data) => {
  const user = await actionUser();
  await assertOrderAccess(user, data.orderId);
  const entry = await entryOf(data.orderId, data.activityId);
  if (entry.type !== "COMMITMENT") throw new ActionError("Dieser Eintrag ist keine Zusage.");
  if (entry.doneAt) return { message: "Die Zusage ist bereits erledigt." };
  await completeCommitment(entry.id, actor(user));
  return { message: `Zusage erledigt: ${entry.title}` };
});

export const publishEntryAction = formAction(z.object({ orderId: zId, activityId: zId }), async (data) => {
  const user = await actionUser("portal.publish");
  await assertOrderAccess(user, data.orderId);
  const entry = await entryOf(data.orderId, data.activityId);
  await publishActivity(entry.id, actor(user));
  return { message: "Der Eintrag ist jetzt im Kundenportal sichtbar." };
});

export const unpublishEntryAction = formAction(z.object({ orderId: zId, activityId: zId }), async (data) => {
  const user = await actionUser("portal.publish");
  await assertOrderAccess(user, data.orderId);
  const entry = await entryOf(data.orderId, data.activityId);
  await unpublishActivity(entry.id, actor(user));
  return { message: "Der Eintrag ist wieder nur intern sichtbar." };
});
