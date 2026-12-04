"use server";

import { z } from "zod";
import { assertOrderAccess } from "@/lib/access";
import { formAction } from "@/lib/action";
import { db } from "@/lib/db";
import { actionUser, ActionError, type SessionUser } from "@/lib/session";
import { zId, zInt, zNullableText, zOptionalDay, zOptionalId, zOptionalText, zText, zVersion } from "@/lib/validation";
import { logActivity } from "@/server/activity";
import { pauseOrder, startOrder, updateOrderHeader } from "@/server/order-admin";

// Aktionen am Kopf der Auftragsakte. Jede Aktion prüft Recht und Zugriff auf genau diesen
// Auftrag, bevor sie die Fachfunktion aufruft.

const actor = (user: SessionUser) => ({ userId: user.id, label: user.name });

async function memberOrNull(orderId: string, userId: string | undefined): Promise<string | null> {
  if (!userId) return null;
  const member = await db.orderMember.findFirst({ where: { orderId, userId } });
  const lead = await db.order.findFirst({ where: { id: orderId, leadUserId: userId }, select: { id: true } });
  if (!member && !lead) throw new ActionError("Diese Person gehört nicht zum Team des Auftrags.", { nextStepOwnerId: "Bitte eine Person aus dem Team wählen." });
  return userId;
}

export const setNextStepAction = formAction(
  z.object({ orderId: zId, nextStep: zNullableText(240), nextStepDue: zOptionalDay, nextStepOwnerId: zOptionalId, version: zVersion }),
  async (data) => {
    const user = await actionUser("orders.manage", "tasks.manage");
    await assertOrderAccess(user, data.orderId);
    const ownerId = await memberOrNull(data.orderId, data.nextStepOwnerId);
    await updateOrderHeader({ orderId: data.orderId, patch: { nextStep: data.nextStep, nextStepDue: data.nextStep ? data.nextStepDue : null, nextStepOwnerId: data.nextStep ? ownerId : null }, expectedVersion: data.version }, actor(user));
    return { message: data.nextStep ? "Nächster Schritt gespeichert." : "Nächster Schritt entfernt." };
  },
);

export const updateHeaderAction = formAction(
  z.object({
    orderId: zId,
    title: zText(160, "Bitte einen Titel angeben."),
    promisedOutcome: zOptionalText(600),
    leadUserId: zId,
    targetDate: zOptionalDay,
    paymentTermDays: zInt(0, 120),
    internalNotes: zNullableText(4000),
    version: zVersion,
  }),
  async (data) => {
    const user = await actionUser("orders.manage");
    await assertOrderAccess(user, data.orderId);
    const lead = await db.user.findFirst({ where: { id: data.leadUserId, active: true, role: { in: ["OWNER", "PROJECT_LEAD", "STAFF"] } }, select: { id: true } });
    if (!lead) throw new ActionError("Verantwortlich kann nur eine aktive Person aus der Agentur sein.", { leadUserId: "Bitte eine Person wählen." });
    await updateOrderHeader(
      { orderId: data.orderId, patch: { title: data.title, promisedOutcome: data.promisedOutcome, leadUserId: data.leadUserId, targetDate: data.targetDate, paymentTermDays: data.paymentTermDays, internalNotes: data.internalNotes }, expectedVersion: data.version },
      actor(user),
    );
    return { message: "Auftrag gespeichert." };
  },
);

export const startOrderAction = formAction(z.object({ orderId: zId }), async (data) => {
  const user = await actionUser("orders.manage");
  await assertOrderAccess(user, data.orderId);
  await startOrder(data.orderId, actor(user));
  return { message: "Der Auftrag läuft." };
});

export const pauseOrderAction = formAction(z.object({ orderId: zId, reason: zText(500, "Bitte nennen Sie den Grund der Pause.") }), async (data) => {
  const user = await actionUser("orders.manage");
  await assertOrderAccess(user, data.orderId);
  await pauseOrder({ orderId: data.orderId, reason: data.reason }, actor(user));
  return { message: "Der Auftrag ist pausiert." };
});

/** Notiz, Telefonat, Zusage oder Kundenwunsch im Verlauf des Auftrags festhalten. */
export const addNoteAction = formAction(
  z.object({
    orderId: zId,
    type: z.enum(["NOTE", "CALL", "DECISION", "COMMITMENT", "CUSTOMER_REQUEST"]),
    title: zText(200, "Bitte kurz benennen, worum es geht."),
    body: zOptionalText(4000),
    dueDate: zOptionalDay,
  }),
  async (data) => {
    const user = await actionUser();
    await assertOrderAccess(user, data.orderId);
    await logActivity({
      type: data.type,
      title: data.title,
      body: data.body,
      orderId: data.orderId,
      authorUserId: user.id,
      authorLabel: user.name,
      dueDate: data.type === "COMMITMENT" ? data.dueDate : null,
      ownerUserId: data.type === "COMMITMENT" ? user.id : null,
    });
    return { message: "Im Verlauf festgehalten." };
  },
);
