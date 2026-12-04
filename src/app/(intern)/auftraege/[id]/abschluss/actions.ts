"use server";

import { z } from "zod";
import { assertOrderAccess } from "@/lib/access";
import { formAction } from "@/lib/action";
import { db } from "@/lib/db";
import { actionUser, ActionError, type SessionUser } from "@/lib/session";
import { zBool, zDay, zId, zOptionalId, zOptionalText, zText, zUrlOptional, zVersion } from "@/lib/validation";
import { HANDOVER_KINDS, addHandoverItem, addSuggestedHandover, cancelOrder, completeOrder, parseClosingNotes, planFollowUp, publishHandover, removeHandoverItem, saveClosingNotes, setHandoverDone, usedTemplates } from "@/server/order-admin";

// Abschluss eines Auftrags: Übergabe, Rückblick, Wiedervorlage, Abschließen und Stornieren.
// Jede Aktion verlangt `orders.manage` und den Zugriff auf genau diesen Auftrag; dem Kunden
// mitteilen darf nur, wer im Portal veröffentlichen darf.

const actor = (user: SessionUser) => ({ userId: user.id, label: user.name });

async function orderOfHandover(itemId: string): Promise<string> {
  const item = await db.handoverItem.findUnique({ where: { id: itemId }, select: { orderId: true } });
  if (!item) throw new ActionError("Der Punkt wurde nicht gefunden.");
  return item.orderId;
}

export const addHandoverAction = formAction(
  z.object({ orderId: zId, kind: z.enum(HANDOVER_KINDS), title: zText(200, "Bitte benennen Sie, was übergeben wird."), description: zOptionalText(1000), fileId: zOptionalId, url: zUrlOptional }),
  async (data) => {
    const user = await actionUser("orders.manage");
    await assertOrderAccess(user, data.orderId);
    const { created } = await addHandoverItem(data, actor(user));
    if (!created) throw new ActionError("Ein Punkt mit dieser Bezeichnung steht bereits im Übergabepaket.", { title: "Schon vorhanden." });
    return { message: "Zur Übergabe hinzugefügt." };
  },
);

export const addSuggestedAction = formAction(z.object({ orderId: zId }), async (data) => {
  const user = await actionUser("orders.manage");
  await assertOrderAccess(user, data.orderId);
  const created = await addSuggestedHandover(data.orderId, actor(user));
  return { message: created === 0 ? "Alle Vorschläge stehen bereits im Übergabepaket." : created === 1 ? "1 Vorschlag übernommen." : `${created} Vorschläge übernommen.` };
});

export const toggleHandoverAction = formAction(z.object({ itemId: zId, done: zBool }), async (data) => {
  const user = await actionUser("orders.manage");
  await assertOrderAccess(user, await orderOfHandover(data.itemId));
  await setHandoverDone(data, actor(user));
  return { message: data.done ? "Als erledigt markiert." : "Wieder offen." };
});

export const removeHandoverAction = formAction(z.object({ itemId: zId }), async (data) => {
  const user = await actionUser("orders.manage");
  await assertOrderAccess(user, await orderOfHandover(data.itemId));
  await removeHandoverItem(data.itemId, actor(user));
  return { message: "Aus der Übergabe entfernt." };
});

/** Erledigte Punkte erscheinen im Projektverlauf des Portals – eine bewusste Veröffentlichung. */
export const publishHandoverAction = formAction(z.object({ orderId: zId }), async (data) => {
  const user = await actionUser("portal.publish");
  await assertOrderAccess(user, data.orderId);
  const { published } = await publishHandover(data.orderId, actor(user));
  if (published === 0) throw new ActionError("Es gibt keinen erledigten Punkt, der dem Kunden noch nicht mitgeteilt wurde.");
  return { message: published === 1 ? "1 Punkt steht jetzt im Kundenportal." : `${published} Punkte stehen jetzt im Kundenportal.` };
});

export const saveNotesAction = formAction(
  z.object({
    orderId: zId,
    wentWell: zOptionalText(2000),
    improve: zOptionalText(2000),
    customerFeedback: zOptionalText(2000),
    templateId: z.array(z.string().max(64)).max(20).optional(),
    templateText: z.array(z.string().max(2000, "Höchstens 2.000 Zeichen.")).max(20).optional(),
  }),
  async (data) => {
    const user = await actionUser("orders.manage");
    await assertOrderAccess(user, data.orderId);
    const order = await db.order.findUnique({ where: { id: data.orderId }, select: { closingNotes: true } });
    // Vorlage und Fassung stammen vom Server, nicht aus dem Formular.
    const used = await usedTemplates(db, data.orderId);
    const templateNotes = (data.templateId ?? []).flatMap((templateId, index) => {
      const template = used.find((t) => t.templateId === templateId);
      const text = (data.templateText?.[index] ?? "").trim();
      return template && text ? [{ templateId, templateName: template.templateName, versionNo: template.versionNo, text }] : [];
    });
    const { changed } = await saveClosingNotes(
      { orderId: data.orderId, notes: { ...parseClosingNotes(order?.closingNotes), wentWell: data.wentWell, improve: data.improve, customerFeedback: data.customerFeedback, templateNotes } },
      actor(user),
    );
    return { message: changed ? "Rückblick gespeichert." : "Keine Änderung." };
  },
);

export const planFollowUpAction = formAction(z.object({ orderId: zId, dueDate: zDay, note: zOptionalText(1000) }), async (data) => {
  const user = await actionUser("orders.manage");
  await assertOrderAccess(user, data.orderId);
  const { created } = await planFollowUp(data, actor(user));
  return { message: created ? "Wiedervorlage angelegt. Sie erscheint zum Termin in „Heute“." : "Wiedervorlage geändert." };
});

export const completeOrderAction = formAction(
  z.object({ orderId: zId, version: zVersion, summary: zText(1000, "Bitte halten Sie in einem Satz fest, womit der Auftrag endet."), confirm: zBool }),
  async (data) => {
    const user = await actionUser("orders.manage");
    await assertOrderAccess(user, data.orderId);
    if (!data.confirm) throw new ActionError("Bitte bestätigen Sie, dass Sie den Auftrag bewusst abschließen.", { confirm: "Bestätigung fehlt." });
    const order = await db.order.findUnique({ where: { id: data.orderId }, select: { closingNotes: true } });
    const result = await completeOrder({ orderId: data.orderId, expectedVersion: data.version, notes: { ...parseClosingNotes(order?.closingNotes), summary: data.summary } }, actor(user));
    if (result.already) return { message: "Der Auftrag war bereits abgeschlossen." };
    return { message: result.readyCount > 0 ? `Auftrag abgeschlossen. ${result.readyCount === 1 ? "1 Position ist" : `${result.readyCount} Positionen sind`} jetzt abrechenbar.` : "Auftrag abgeschlossen." };
  },
);

export const cancelOrderAction = formAction(
  z.object({ orderId: zId, reason: zText(1000, "Bitte nennen Sie den Grund der Stornierung."), confirm: zBool }),
  async (data) => {
    const user = await actionUser("orders.manage");
    await assertOrderAccess(user, data.orderId);
    if (!data.confirm) throw new ActionError("Bitte bestätigen Sie die Stornierung.", { confirm: "Bestätigung fehlt." });
    await cancelOrder({ orderId: data.orderId, reason: data.reason }, actor(user));
    return { message: "Auftrag storniert." };
  },
);
