"use server";

import { z } from "zod";
import { assertOrderAccess } from "@/lib/access";
import { ActionError, formAction } from "@/lib/action";
import { db } from "@/lib/db";
import { actionUser, type SessionUser } from "@/lib/session";
import { zBool, zId, zOptionalDay, zOptionalId, zOptionalText, zText } from "@/lib/validation";
import {
  acceptSitePage,
  addChecklistItem,
  addStandardLaunchPoints,
  archiveSitePage,
  createSitePage,
  moveSitePage,
  planWebsiteStage,
  releaseLaunch,
  removeChecklistItem,
  removePageField,
  reopenSitePage,
  restoreSitePage,
  reviewContent,
  saveContent,
  savePageField,
  setChecklistResult,
  setWebsiteStageDone,
  updateSitePage,
} from "@/server/website";

// Reiter „Website“. Inventar, Inhalte und Prüfpunkte verlangen `tasks.manage`, die Abnahme einer
// Seite `approvals.manage`; Archivieren, Meilensteine und die Launch-Freigabe `orders.manage`.
// Jede Aktion prüft den Zugriff auf genau diesen Auftrag; die Fachfunktionen prüfen, dass Seite,
// Feld und Prüfpunkt zu ihm gehören.

const actor = (user: SessionUser) => ({ userId: user.id, label: user.name });

async function worker(orderId: string, ...permissions: Parameters<typeof actionUser>) {
  const user = await actionUser(...(permissions.length ? permissions : (["tasks.manage"] as Parameters<typeof actionUser>)));
  await assertOrderAccess(user, orderId);
  return user;
}

/** Die Leistung muss zum Auftrag gehören – die ID allein aus dem Browser genügt nicht. */
async function assertItem(orderId: string, orderItemId: string) {
  const item = await db.orderItem.findFirst({ where: { id: orderItemId, orderId, domain: "WEBSITE" }, select: { id: true } });
  if (!item) throw new ActionError("Die Website-Leistung gehört nicht zu diesem Auftrag.");
}

// ── Inventar ────────────────────────────────────────────────────────────────

export const createPageAction = formAction(z.object({ orderId: zId, orderItemId: zId, title: zText(120, "Bitte der Seite einen Namen geben."), parentId: zOptionalId, slug: zOptionalText(80), goal: zOptionalText(500), ownerUserId: zOptionalId }), async (data) => {
  const user = await worker(data.orderId);
  await assertItem(data.orderId, data.orderItemId);
  const page = await createSitePage({ orderItemId: data.orderItemId, title: data.title, parentId: data.parentId ?? null, slug: data.slug ?? null, goal: data.goal ?? null, ownerUserId: data.ownerUserId ?? null }, actor(user));
  return { message: `Seite „${page.title}“ angelegt.`, redirectTo: `/auftraege/${data.orderId}/website/seite/${page.id}` };
});

export const updatePageAction = formAction(
  z.object({ orderId: zId, pageId: zId, title: zText(120, "Bitte der Seite einen Namen geben."), parentId: zOptionalId, slug: zOptionalText(80), goal: zOptionalText(500), ownerUserId: zOptionalId, seoTitle: zOptionalText(120), seoDescription: zOptionalText(300), notes: zOptionalText(2000), home: zBool }),
  async (data) => {
    const user = await worker(data.orderId);
    await updateSitePage(
      { orderId: data.orderId, pageId: data.pageId, patch: { title: data.title, goal: data.goal ?? "", ownerUserId: data.ownerUserId ?? null, seoTitle: data.seoTitle ?? "", seoDescription: data.seoDescription ?? "", notes: data.notes ?? "", ...(data.home ? {} : { parentId: data.parentId ?? null, slug: data.slug ?? "" }) } },
      actor(user),
    );
    return { message: "Angaben gespeichert." };
  },
);

export const movePageAction = formAction(z.object({ orderId: zId, pageId: zId, direction: z.enum(["up", "down"]) }), async (data) => {
  await worker(data.orderId);
  await moveSitePage(data);
});

export const archivePageAction = formAction(z.object({ orderId: zId, pageId: zId, reason: zText(300, "Bitte kurz begründen, warum die Seite entfällt.") }), async (data) => {
  const user = await worker(data.orderId, "orders.manage");
  await archiveSitePage(data, actor(user));
  return { message: "Seite archiviert.", redirectTo: `/auftraege/${data.orderId}/website?archiv=1` };
});

export const restorePageAction = formAction(z.object({ orderId: zId, pageId: zId }), async (data) => {
  const user = await worker(data.orderId, "orders.manage");
  await restoreSitePage(data, actor(user));
  return { message: "Seite wieder im Inventar." };
});

export const acceptPageAction = formAction(z.object({ orderId: zId, pageId: zId, acceptedBy: zText(120, "Bitte angeben, wer die Seite abgenommen hat."), note: zOptionalText(500) }), async (data) => {
  const user = await worker(data.orderId, "approvals.manage");
  const result = await acceptSitePage(data, actor(user));
  return { message: result.already ? "Die Seite war bereits abgenommen." : "Abnahme festgehalten." };
});

export const reopenPageAction = formAction(z.object({ orderId: zId, pageId: zId, reason: zText(300, "Bitte kurz begründen.") }), async (data) => {
  const user = await worker(data.orderId, "approvals.manage");
  await reopenSitePage(data, actor(user));
  return { message: "Abnahme zurückgenommen." };
});

// ── Inhaltsfelder und Inhalte ───────────────────────────────────────────────

export const saveFieldAction = formAction(z.object({ orderId: zId, pageId: zId, fieldKey: zOptionalId, label: zText(80, "Bitte das Feld benennen."), type: z.enum(["text", "longtext", "image"]), example: zOptionalText(600), required: zBool }), async (data) => {
  const user = await worker(data.orderId);
  await savePageField({ orderId: data.orderId, pageId: data.pageId, fieldKey: data.fieldKey ?? null, field: { label: data.label, type: data.type, example: data.example ?? null, required: data.required } }, actor(user));
  return { message: data.fieldKey ? "Feld gespeichert." : "Feld ergänzt. Der Kunde sieht es sofort im Portal." };
});

export const removeFieldAction = formAction(z.object({ orderId: zId, pageId: zId, fieldKey: zId }), async (data) => {
  const user = await worker(data.orderId);
  await removePageField(data, actor(user));
  return { message: "Feld entfernt." };
});

export const enterContentAction = formAction(z.object({ orderId: zId, pageId: zId, fieldKey: zId, value: z.string().max(12000).optional(), fileId: zOptionalId }), async (data) => {
  const user = await worker(data.orderId);
  await saveContent({ orderId: data.orderId, pageId: data.pageId, fieldKey: data.fieldKey, ...(data.value !== undefined ? { value: data.value } : {}), ...(data.fileId ? { fileId: data.fileId } : {}) }, actor(user));
  return { message: "Inhalt eingetragen." };
});

export const reviewContentAction = formAction(z.object({ orderId: zId, pageId: zId, fieldKey: zId, decision: z.enum(["ACCEPTED", "REVISE"]), feedback: zOptionalText(1000) }), async (data) => {
  const user = await worker(data.orderId);
  const result = await reviewContent({ ...data, feedback: data.feedback ?? null }, actor(user));
  if (data.decision === "ACCEPTED") return { message: "Inhalt angenommen." };
  return { message: result.mailed > 0 ? "Rückmeldung gesendet – der Kunde ist per E-Mail benachrichtigt." : "Rückmeldung steht für den Kunden im Portal am Feld." };
});

// ── Meilensteine ────────────────────────────────────────────────────────────

export const planStageAction = formAction(z.object({ orderId: zId, orderItemId: zId, stage: zId, plannedDate: zOptionalDay }), async (data) => {
  const user = await worker(data.orderId, "orders.manage");
  await assertItem(data.orderId, data.orderItemId);
  await planWebsiteStage({ orderItemId: data.orderItemId, stage: data.stage, plannedDate: data.plannedDate }, actor(user));
  return { message: "Termin gespeichert." };
});

export const stageDoneAction = formAction(z.object({ orderId: zId, orderItemId: zId, stage: zId, done: zBool }), async (data) => {
  const user = await worker(data.orderId, "orders.manage");
  await assertItem(data.orderId, data.orderItemId);
  await setWebsiteStageDone({ orderItemId: data.orderItemId, stage: data.stage, done: data.done }, actor(user));
  return { message: data.done ? "Als erreicht vermerkt." : "Wieder geöffnet." };
});

// ── Launch-Prüfliste ────────────────────────────────────────────────────────

export const checkResultAction = formAction(z.object({ orderId: zId, itemId: zId, result: z.enum(["OPEN", "PASSED", "FAILED", "NOT_APPLICABLE"]), note: zOptionalText(600), responsibleId: zOptionalId }), async (data) => {
  const user = await worker(data.orderId);
  const result = await setChecklistResult({ orderId: data.orderId, itemId: data.itemId, result: data.result, note: data.note ?? "", responsibleId: data.responsibleId ?? null }, actor(user));
  return { message: result.revoked ? "Gespeichert. Die Launch-Freigabe ist damit aufgehoben." : "Prüfpunkt gespeichert." };
});

export const addCheckAction = formAction(z.object({ orderId: zId, orderItemId: zId, title: zText(160, "Bitte den Prüfpunkt benennen.") }), async (data) => {
  const user = await worker(data.orderId);
  await assertItem(data.orderId, data.orderItemId);
  await addChecklistItem({ orderItemId: data.orderItemId, title: data.title }, actor(user));
  return { message: "Prüfpunkt ergänzt." };
});

export const removeCheckAction = formAction(z.object({ orderId: zId, itemId: zId }), async (data) => {
  const user = await worker(data.orderId);
  await removeChecklistItem(data, actor(user));
  return { message: "Prüfpunkt entfernt." };
});

export const addStandardChecksAction = formAction(z.object({ orderId: zId, orderItemId: zId }), async (data) => {
  const user = await worker(data.orderId);
  await assertItem(data.orderId, data.orderItemId);
  const result = await addStandardLaunchPoints(data.orderItemId, actor(user));
  return { message: result.added === 0 ? "Die Prüfliste war bereits vollständig." : `${result.added} ${result.added === 1 ? "Punkt" : "Punkte"} ergänzt.` };
});

export const releaseLaunchAction = formAction(z.object({ orderId: zId, orderItemId: zId }), async (data) => {
  const user = await worker(data.orderId, "orders.manage");
  await assertItem(data.orderId, data.orderItemId);
  const result = await releaseLaunch(data.orderItemId, actor(user));
  return { message: result.already ? "Der Launch war bereits freigegeben." : "Launch freigegeben." };
});
