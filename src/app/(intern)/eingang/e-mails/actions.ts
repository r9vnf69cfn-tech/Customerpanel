"use server";

import { z } from "zod";
import { assertOrderAccess } from "@/lib/access";
import { formAction } from "@/lib/action";
import { db } from "@/lib/db";
import { actionUser } from "@/lib/session";
import { zId } from "@/lib/validation";
import { assignInboundEmail, discardInboundEmail, inboundScopeFor, restoreInboundEmail } from "@/server/inbound";

// Eingehende E-Mails zuordnen oder verwerfen. Sichtbar und änderbar ist nur, was der eigene
// Zugriff erlaubt; zugeordnet wird nur an Aufträge, auf die man zugreifen darf.

export const assignEmailAction = formAction(z.object({ id: zId, orderId: z.string().trim().min(1, "Bitte einen Auftrag wählen.").max(64) }), async (data) => {
  const user = await actionUser();
  await assertOrderAccess(user, data.orderId);
  const result = await assignInboundEmail({ id: data.id, orderId: data.orderId }, user, await inboundScopeFor(user));
  const order = await db.order.findUnique({ where: { id: data.orderId }, select: { number: true } });
  return { message: result.changed ? `Zugeordnet: Die E-Mail steht jetzt im Verlauf von ${order?.number ?? "dem Auftrag"}.` : "Die E-Mail war diesem Auftrag bereits zugeordnet." };
});

export const discardEmailAction = formAction(z.object({ id: zId }), async (data) => {
  const user = await actionUser();
  await discardInboundEmail({ id: data.id }, user, await inboundScopeFor(user));
  return { message: "Verworfen. Die E-Mail bleibt unter „Verworfen“ einsehbar." };
});

export const restoreEmailAction = formAction(z.object({ id: zId }), async (data) => {
  const user = await actionUser();
  await restoreInboundEmail({ id: data.id }, user, await inboundScopeFor(user));
  return { message: "Die E-Mail ist wieder zu prüfen." };
});
