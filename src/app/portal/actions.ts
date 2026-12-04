"use server";

import { cookies } from "next/headers";
import { z } from "zod";
import { getPortalViewer, portalActor, PREVIEW_COOKIE_NAME } from "@/lib/access";
import { dataAction, formAction } from "@/lib/action";
import { zId, zOptionalText, zStringList, zText } from "@/lib/validation";
import {
  portalAccessInvited,
  portalAnswerQuery,
  portalAskQuestion,
  portalConfirmAnswer,
  portalDeliverMaterial,
  portalMaterialUnavailable,
  portalSaveAnswer,
  portalSubmitBriefing,
} from "@/server/portal";

// Aktionen des Kundenportals. Jede Aktion ermittelt den Kontakt aus der Sitzung
// (`portalActor`, in der Vorschau gesperrt) und übergibt ihn an die Fachfunktion, die den
// Zugriff auf den konkreten Datensatz prüft. IDs aus dem Formular sind kein Zugriffsnachweis.

/** Beendet die Vorschau eines internen Benutzers und führt zurück zur Kundenakte. */
export const endPreviewAction = formAction(z.object({}), async () => {
  const viewer = await getPortalViewer();
  (await cookies()).delete(PREVIEW_COOKIE_NAME);
  return { redirectTo: viewer?.preview ? `/kunden/${viewer.companyId}/kontakte` : "/" };
});

// ── Briefing ───────────────────────────────────────────────────────────────

const zQuestionKey = z.string().min(1).max(200);

/** Automatisches Speichern einer einzelnen Antwort. */
export const saveAnswerAction = dataAction(z.object({ briefingId: zId, questionKey: zQuestionKey, value: z.unknown() }), async (data) => {
  const viewer = await portalActor();
  const saved = await portalSaveAnswer(viewer, data);
  return { data: { value: saved.value, savedAt: saved.savedAt.toISOString() } };
});

/** „Stimmt noch“ für eine übernommene Angabe. */
export const confirmAnswerAction = dataAction(z.object({ briefingId: zId, questionKey: zQuestionKey }), async (data) => {
  const viewer = await portalActor();
  await portalConfirmAnswer(viewer, data);
  return { data: { savedAt: new Date().toISOString() } };
});

export const submitBriefingAction = dataAction(z.object({ briefingId: zId }), async (data) => {
  const viewer = await portalActor();
  const result = await portalSubmitBriefing(viewer, data.briefingId);
  return { message: result.already ? "Das Briefing war bereits abgesendet." : "Briefing abgesendet. Vielen Dank – wir prüfen Ihre Angaben." };
});

// ── Material und Zugänge ───────────────────────────────────────────────────

export const deliverMaterialAction = formAction(z.object({ materialRequestId: zId, files: zStringList, note: zOptionalText(1000) }), async (data) => {
  const viewer = await portalActor();
  const result = await portalDeliverMaterial(viewer, { materialRequestId: data.materialRequestId, fileIds: data.files, note: data.note });
  return { message: result.files === 1 ? "Datei übermittelt. Wir prüfen sie und melden uns." : `${result.files} Dateien übermittelt. Wir prüfen sie und melden uns.` };
});

export const materialUnavailableAction = formAction(z.object({ materialRequestId: zId, note: zText(1000, "Bitte kurz begründen.") }), async (data) => {
  const viewer = await portalActor();
  await portalMaterialUnavailable(viewer, data);
  return { message: "Vermerkt: Dieses Material liegt nicht vor." };
});

export const accessInvitedAction = formAction(z.object({ accessGrantId: zId, externalId: zOptionalText(80), note: zOptionalText(500) }), async (data) => {
  const viewer = await portalActor();
  await portalAccessInvited(viewer, data);
  return { message: "Danke. Wir nehmen die Einladung an und prüfen den Zugriff." };
});

// ── Rückfragen ─────────────────────────────────────────────────────────────

export const answerQueryAction = formAction(
  z.object({ queryId: zId, answer: zText(5000, "Bitte schreiben Sie eine Antwort."), newValue: z.union([z.string().max(5000), z.array(z.string().max(500)).max(50)]).optional() }),
  async (data) => {
    const viewer = await portalActor();
    // Eine berichtigte Angabe ersetzt die Antwort im Briefing nur, wenn der Kontakt sie ausgefüllt hat.
    const corrected = Array.isArray(data.newValue) ? data.newValue.length > 0 : !!data.newValue?.trim();
    await portalAnswerQuery(viewer, { queryId: data.queryId, answer: data.answer, ...(corrected ? { newValue: data.newValue } : {}) });
    return { message: corrected ? "Antwort gesendet, die Angabe im Briefing ist berichtigt." : "Antwort gesendet." };
  },
);

export const askQuestionAction = formAction(z.object({ orderId: zId, subject: zText(160, "Bitte einen kurzen Betreff angeben."), body: zText(5000, "Bitte beschreiben Sie Ihre Frage.") }), async (data) => {
  const viewer = await portalActor();
  await portalAskQuestion(viewer, data);
  return { message: "Frage gesendet. Wir antworten Ihnen hier im Portal." };
});
