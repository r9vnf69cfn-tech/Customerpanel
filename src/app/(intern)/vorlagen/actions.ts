"use server";

import { z } from "zod";
import { assertOrderAccess, orderScope } from "@/lib/access";
import { dataAction, formAction } from "@/lib/action";
import { db } from "@/lib/db";
import { actionUser, ActionError, type SessionUser } from "@/lib/session";
import { zId, zOptionalText, zStringList, zText, zVersion } from "@/lib/validation";
import {
  adoptSuggestion,
  applyTransfer,
  createTemplate,
  discardEmailDraft,
  discardTemplateDraft,
  publishEmailDraft,
  publishTemplateDraft,
  saveEmailDraft,
  saveTemplateDraft,
  sendTestEmail,
  type SaveDraftResult,
} from "@/server/templates";

// Aktionen zu Vorlagen. Jede Aktion verlangt das Recht „Vorlagen bearbeiten“. Gespeichert wird
// immer ein Entwurf; wirksam wird er erst durch „Veröffentlichen“. Die Übernahme auf einen
// Auftrag prüft zusätzlich den Zugriff auf genau diesen Auftrag.

const actor = (user: SessionUser) => ({ userId: user.id, label: user.name });
const zStamp = z.preprocess((v) => (typeof v === "string" && v ? v : undefined), z.string().max(40).optional());
const DOMAINS = ["WEBSITE", "GOOGLE_ADS", "META_ADS", "CARE", "CONSULTING", "OTHER"] as const;

export const saveTemplateDraftAction = dataAction(z.object({ templateId: zId, version: z.number().int().nullable(), definition: z.unknown() }), async (data) => {
  const user = await actionUser("templates.manage");
  const result: SaveDraftResult = await saveTemplateDraft({ templateId: data.templateId, definition: data.definition, expectedVersion: data.version }, actor(user));
  const message = !result.draft
    ? "Der Stand entspricht der veröffentlichten Fassung – es gibt keinen Entwurf."
    : result.issues.length
      ? `Entwurf gespeichert. ${result.issues.length === 1 ? "Ein Fehler ist" : `${result.issues.length} Fehler sind`} vor der Veröffentlichung noch zu beheben.`
      : `Entwurf für Fassung ${result.versionNo} gespeichert. Veröffentlicht ist noch nichts.`;
  return { message, data: result };
});

export const discardTemplateDraftAction = formAction(z.object({ templateId: zId }), async (data) => {
  const user = await actionUser("templates.manage");
  const result = await discardTemplateDraft(data.templateId, actor(user));
  return { message: result.discarded ? "Entwurf verworfen. Es gilt weiter die veröffentlichte Fassung." : "Es gab keinen Entwurf." };
});

export const publishTemplateAction = formAction(z.object({ templateId: zId, version: zVersion, changeNote: zText(400, "Bitte halten Sie kurz fest, was sich ändert.") }), async (data) => {
  const user = await actionUser("templates.manage");
  const result = await publishTemplateDraft({ templateId: data.templateId, changeNote: data.changeNote, expectedVersion: data.version }, actor(user));
  const services = result.services.length ? ` Korrekturrunden angepasst bei: ${result.services.join(", ")}.` : "";
  return { message: `Fassung ${result.versionNo} veröffentlicht. Neue Aufträge verwenden sie ab jetzt; bestehende behalten ihre Fassung.${services}` };
});

export const createTemplateAction = formAction(z.object({ name: zText(120, "Bitte einen Namen angeben."), domain: z.enum(DOMAINS, { error: "Bitte einen Bereich wählen." }), description: zOptionalText(400) }), async (data) => {
  const user = await actionUser("templates.manage");
  const template = await createTemplate({ name: data.name, domain: data.domain, description: data.description ?? "" }, actor(user));
  return { message: `Vorlage „${template.name}“ angelegt.`, redirectTo: `/vorlagen/${template.id}` };
});

export const applyTransferAction = formAction(z.object({ templateId: zId, orderItemId: zId, pick: zStringList }), async (data) => {
  const user = await actionUser("templates.manage");
  const item = await db.orderItem.findUnique({ where: { id: data.orderItemId }, select: { orderId: true, templateVersion: { select: { templateId: true } } } });
  if (!item || item.templateVersion?.templateId !== data.templateId) throw new ActionError("Diese Leistung gehört nicht zu dieser Vorlage.");
  await assertOrderAccess(user, item.orderId);
  if (data.pick.length === 0) throw new ActionError("Bitte wählen Sie mindestens einen Teil aus, der übernommen werden soll.");
  const result = await applyTransfer({ orderItemId: data.orderItemId, pick: data.pick }, actor(user));
  if (result.applied === 0) return { message: `In ${result.orderNumber} war nichts mehr zu ergänzen.` };
  return { message: `${result.applied} ${result.applied === 1 ? "Teil" : "Teile"} in ${result.orderNumber} übernommen. Vorhandenes wurde nicht verändert.` };
});

export const adoptSuggestionAction = formAction(z.object({ templateId: zId, suggestionId: zText(300) }), async (data) => {
  const user = await actionUser("templates.manage");
  const result = await adoptSuggestion({ templateId: data.templateId, suggestionId: data.suggestionId }, orderScope(user), actor(user));
  if (!result.added) return { message: "Dieser Vorschlag steht bereits in der Vorlage oder im Entwurf." };
  return { message: `„${result.title}“ steht jetzt als Aufgabe im Entwurf. Frist und Zuständigkeit können Sie im Editor anpassen.` };
});

// ── E-Mail-Vorlagen ──────────────────────────────────────────────────────────

const zMailText = (max: number) => z.preprocess((v) => (typeof v === "string" ? v : ""), z.string().max(max, `Höchstens ${max} Zeichen.`));

export const saveEmailDraftAction = formAction(z.object({ key: zId, subject: zMailText(400), body: zMailText(8000), stamp: zStamp }), async (data) => {
  const user = await actionUser("templates.manage");
  const result = await saveEmailDraft({ key: data.key, subject: data.subject, body: data.body, expectedStamp: data.stamp }, actor(user));
  return { message: result.draft ? "Entwurf gespeichert. Versendet wird weiter der veröffentlichte Text." : "Der Text entspricht dem veröffentlichten Stand – es gibt keinen Entwurf." };
});

export const publishEmailAction = formAction(z.object({ key: zId, stamp: zStamp }), async (data) => {
  const user = await actionUser("templates.manage");
  const result = await publishEmailDraft({ key: data.key, expectedStamp: data.stamp }, actor(user));
  return { message: `„${result.name}“ veröffentlicht. Neue Nachrichten verwenden den neuen Text.` };
});

export const discardEmailAction = formAction(z.object({ key: zId }), async (data) => {
  const user = await actionUser("templates.manage");
  const result = await discardEmailDraft({ key: data.key }, actor(user));
  return { message: result.discarded ? "Entwurf verworfen." : "Es gab keinen Entwurf." };
});

export const sendTestEmailAction = formAction(z.object({ key: zId }), async (data) => {
  const user = await actionUser("templates.manage");
  const result = await sendTestEmail({ key: data.key }, { ...actor(user), email: user.email });
  const what = result.draft ? "Der Entwurf" : "Der veröffentlichte Text";
  return { message: result.mode === "TEST" ? `${what} liegt mit Beispielwerten im Testpostfach (an ${result.to}).` : `${what} wurde mit Beispielwerten an ${result.to} gesendet.` };
});
