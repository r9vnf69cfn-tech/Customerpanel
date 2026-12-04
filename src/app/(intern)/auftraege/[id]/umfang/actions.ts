"use server";

import { z } from "zod";
import { assertOrderAccess } from "@/lib/access";
import { formAction } from "@/lib/action";
import { db } from "@/lib/db";
import { actionUser, ActionError, type SessionUser } from "@/lib/session";
import { zBool, zId, zInt, zLines, zMoney, zOptionalHours, zOptionalId, zOptionalText, zQuantity, zText, zVersion } from "@/lib/validation";
import { applyChangeRequest, changePrefillFromActivity, confirmChangeRequest, createChangeRequest, declineChangeRequest, offerChangeRequest, updateChangeRequest, withdrawChangeRequest } from "@/server/changes";
import { acceptOrderItem } from "@/server/order-admin";

// Aktionen am Umfang eines Auftrags: Nachträge anlegen, anbieten, Bestätigung dokumentieren,
// übernehmen – und einzelne Leistungen abnehmen. Jede Aktion verlangt `orders.manage` und
// prüft den Zugriff auf den Auftrag, zu dem der Datensatz gehört.

const actor = (user: SessionUser) => ({ userId: user.id, label: user.name });

const DOMAINS = ["WEBSITE", "GOOGLE_ADS", "META_ADS", "CARE", "CONSULTING", "OTHER"] as const;
const KINDS = ["PAGE", "CREATIVE", "OTHER"] as const;

const changeFields = {
  title: zText(160, "Bitte geben Sie dem Nachtrag einen Titel."),
  customerWish: zOptionalText(4000),
  agreedScope: zOptionalText(4000),
  addition: zOptionalText(4000),
  serviceId: zOptionalId,
  domain: z.enum(DOMAINS, { error: "Bitte einen Bereich wählen." }),
  quantity: zQuantity,
  unit: zText(40, "Bitte eine Einheit angeben."),
  unitPrice: zMoney,
  extraHours: zOptionalHours,
  scheduleImpactDays: zInt(0, 250),
  deliverableTitles: zLines(30),
  deliverableKind: z.enum(KINDS),
};

async function changeFor(user: SessionUser, changeId: string) {
  const change = await db.changeRequest.findUnique({ where: { id: changeId }, select: { id: true, orderId: true, number: true } });
  if (!change) throw new ActionError("Der Nachtrag wurde nicht gefunden.");
  await assertOrderAccess(user, change.orderId);
  return change;
}

async function oneTimeService(serviceId: string | undefined) {
  if (!serviceId) return null;
  const service = await db.service.findFirst({ where: { id: serviceId, archivedAt: null, costKind: { not: "MEDIA_BUDGET" } }, select: { id: true } });
  if (!service) throw new ActionError("Diese Leistung ist nicht mehr im Katalog.", { serviceId: "Bitte eine andere Leistung wählen." });
  return service.id;
}

export const createChangeAction = formAction(z.object({ orderId: zId, wunsch: zOptionalId, ...changeFields }), async (data) => {
  const user = await actionUser("orders.manage");
  await assertOrderAccess(user, data.orderId);
  const serviceId = await oneTimeService(data.serviceId);
  // Die Herkunft wird nur übernommen, wenn der Verlaufseintrag wirklich zu diesem Auftrag gehört.
  const source = data.wunsch ? await changePrefillFromActivity(db, data.orderId, data.wunsch) : null;
  const change = await createChangeRequest(
    {
      orderId: data.orderId,
      title: data.title,
      customerWish: data.customerWish,
      agreedScope: data.agreedScope || undefined,
      addition: data.addition,
      serviceId,
      domain: data.domain,
      quantityMilli: data.quantity,
      unit: data.unit,
      unitPriceCents: data.unitPrice,
      extraMinutes: data.extraHours,
      scheduleImpactDays: data.scheduleImpactDays,
      deliverableTitles: data.deliverableTitles,
      deliverableKind: data.deliverableKind,
      sourceType: source?.sourceType ?? null,
      sourceId: source?.sourceId ?? null,
    },
    actor(user),
  );
  return { message: `Nachtrag ${change.number} als Entwurf angelegt.`, redirectTo: `/auftraege/${data.orderId}/umfang#nachtrag-${change.id}` };
});

export const updateChangeAction = formAction(z.object({ changeId: zId, version: zVersion, ...changeFields }), async (data) => {
  const user = await actionUser("orders.manage");
  const change = await changeFor(user, data.changeId);
  const serviceId = await oneTimeService(data.serviceId);
  await updateChangeRequest(
    {
      changeId: change.id,
      expectedVersion: data.version,
      patch: {
        title: data.title,
        customerWish: data.customerWish,
        agreedScope: data.agreedScope,
        addition: data.addition,
        serviceId,
        domain: data.domain,
        quantityMilli: data.quantity,
        unit: data.unit,
        unitPriceCents: data.unitPrice,
        extraMinutes: data.extraHours,
        scheduleImpactDays: data.scheduleImpactDays,
        deliverableTitles: data.deliverableTitles,
        deliverableKind: data.deliverableKind,
      },
    },
    actor(user),
  );
  return { message: `Nachtrag ${change.number} gespeichert.`, redirectTo: `/auftraege/${change.orderId}/umfang#nachtrag-${change.id}` };
});

export const offerChangeAction = formAction(z.object({ changeId: zId }), async (data) => {
  const user = await actionUser("orders.manage");
  const change = await changeFor(user, data.changeId);
  await offerChangeRequest(change.id, actor(user));
  return { message: `Nachtrag ${change.number} liegt dem Kunden vor.` };
});

export const confirmChangeAction = formAction(
  z.object({
    changeId: zId,
    version: zVersion,
    confirmedByName: zText(120, "Bitte angeben, wer beim Kunden bestätigt hat."),
    method: z.enum(["E-Mail", "Telefon", "Vor Ort", "Schriftlich"], { error: "Bitte angeben, wie bestätigt wurde." }),
    note: zText(1000, "Bitte kurz festhalten, wann und wie die Bestätigung kam."),
  }),
  async (data) => {
    const user = await actionUser("orders.manage");
    const change = await changeFor(user, data.changeId);
    await confirmChangeRequest({ changeId: change.id, confirmedByName: data.confirmedByName, method: data.method, note: data.note, expectedVersion: data.version }, actor(user));
    return { message: `Bestätigung zu ${change.number} dokumentiert.` };
  },
);

export const declineChangeAction = formAction(z.object({ changeId: zId, reason: zText(1000, "Bitte den Grund der Ablehnung festhalten.") }), async (data) => {
  const user = await actionUser("orders.manage");
  const change = await changeFor(user, data.changeId);
  await declineChangeRequest({ changeId: change.id, reason: data.reason }, actor(user));
  return { message: `Ablehnung zu ${change.number} dokumentiert.` };
});

export const withdrawChangeAction = formAction(z.object({ changeId: zId }), async (data) => {
  const user = await actionUser("orders.manage");
  const change = await changeFor(user, data.changeId);
  await withdrawChangeRequest(change.id, actor(user));
  return { message: `Nachtrag ${change.number} zurückgezogen.`, redirectTo: `/auftraege/${change.orderId}/umfang#nachtraege` };
});

/** Von Hand übernehmen – für den Fall, dass die Regel „Nachtrag bestätigt“ pausiert ist. */
export const applyChangeAction = formAction(z.object({ changeId: zId }), async (data) => {
  const user = await actionUser("orders.manage");
  const change = await changeFor(user, data.changeId);
  const result = await applyChangeRequest(change.id, actor(user));
  return { message: result.applied ? `Nachtrag ${change.number} ist jetzt Teil des Auftrags.` : `Nachtrag ${change.number} war bereits übernommen.` };
});

export const acceptItemAction = formAction(
  z.object({ orderItemId: zId, acceptedByName: zOptionalText(120), note: zOptionalText(1000), force: zBool }),
  async (data) => {
    const user = await actionUser("orders.manage");
    const item = await db.orderItem.findUnique({ where: { id: data.orderItemId }, select: { orderId: true, title: true } });
    if (!item) throw new ActionError("Die Leistung wurde nicht gefunden.");
    await assertOrderAccess(user, item.orderId);
    const result = await acceptOrderItem({ orderItemId: data.orderItemId, acceptedByName: data.acceptedByName || null, note: data.note || null, force: data.force }, actor(user));
    return { message: result.already ? "Die Leistung war bereits abgenommen." : result.readyCount > 0 ? `„${item.title}“ abgenommen. ${result.readyCount === 1 ? "Eine Position ist" : `${result.readyCount} Positionen sind`} jetzt abrechenbar.` : `„${item.title}“ abgenommen.` };
  },
);
