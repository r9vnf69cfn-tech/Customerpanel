"use server";

import { z } from "zod";
import { assertOrderAccess } from "@/lib/access";
import { formAction } from "@/lib/action";
import { actionUser, type SessionUser } from "@/lib/session";
import { zBool, zId, zNullableText, zOptionalText } from "@/lib/validation";
import { removeOrderContact, removeOrderMember, setOrderContact, setOrderMember } from "@/server/order-admin";

// Team und Ansprechpartner eines Auftrags. Wer hier zugeordnet ist, sieht den Auftrag –
// deshalb verlangt jede Änderung `orders.manage` und den Zugriff auf genau diesen Auftrag.

const actor = (user: SessionUser) => ({ userId: user.id, label: user.name });

export const setMemberAction = formAction(z.object({ orderId: zId, userId: zId, role: zOptionalText(60) }), async (data) => {
  const user = await actionUser("orders.manage");
  await assertOrderAccess(user, data.orderId);
  await setOrderMember({ orderId: data.orderId, userId: data.userId, role: data.role }, actor(user));
  return { message: "Team gespeichert." };
});

export const removeMemberAction = formAction(z.object({ orderId: zId, userId: zId }), async (data) => {
  const user = await actionUser("orders.manage");
  await assertOrderAccess(user, data.orderId);
  await removeOrderMember({ orderId: data.orderId, userId: data.userId }, actor(user));
  return { message: "Aus dem Team entfernt." };
});

export const setContactAction = formAction(
  z.object({ orderId: zId, contactId: zId, roleLabel: zNullableText(80), portalAccess: zBool, canProvideMaterial: zBool, canApprove: zBool, canApproveBudget: zBool, receivesInvoices: zBool, seesReports: zBool }),
  async (data) => {
    const user = await actionUser("orders.manage");
    await assertOrderAccess(user, data.orderId);
    const { orderId, contactId, ...rights } = data;
    await setOrderContact({ orderId, contactId, rights }, actor(user));
    return { message: "Befugnisse gespeichert." };
  },
);

export const removeContactAction = formAction(z.object({ orderId: zId, contactId: zId }), async (data) => {
  const user = await actionUser("orders.manage");
  await assertOrderAccess(user, data.orderId);
  await removeOrderContact({ orderId: data.orderId, contactId: data.contactId }, actor(user));
  return { message: "Ansprechpartner aus dem Auftrag entfernt." };
});
