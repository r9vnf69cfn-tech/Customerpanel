"use server";

import { z } from "zod";
import { formAction } from "@/lib/action";
import { actionUser, ActionError, type SessionUser } from "@/lib/session";
import { zVersion } from "@/lib/validation";
import { discardAgencyDraft, LOGO_MAX_BYTES, publishAgencyDraft, removeDraftLogo, saveAgencyDraft, uploadDraftLogo } from "@/server/settings";

// Aktionen zu Stammdaten und Dokumenten. Jede Aktion verlangt das Recht „Agentureinstellungen
// ändern“. Gespeichert wird immer nur der Entwurf; wirksam wird er erst durch „Veröffentlichen“.

const actor = (user: SessionUser) => ({ userId: user.id, label: user.name });
const zStamp = z.preprocess((v) => (typeof v === "string" ? v : ""), z.string().max(40));
const plural = (n: number) => `${n} ${n === 1 ? "Änderung" : "Änderungen"}`;

export const saveDraftAction = formAction(z.looseObject({ version: zVersion, draftStamp: zStamp }), async (data) => {
  const user = await actionUser("settings.agency");
  const { version, draftStamp, ...values } = data;
  const result = await saveAgencyDraft({ values, expectedVersion: version, expectedDraftStamp: draftStamp }, actor(user));
  if (result.changes === 0) return { message: "Die Angaben entsprechen dem veröffentlichten Stand – es gibt keinen Entwurf." };
  return { message: `Entwurf gespeichert (${plural(result.changes)}). Veröffentlicht ist noch nichts.` };
});

export const publishDraftAction = formAction(z.object({ version: zVersion, draftStamp: zStamp }), async (data) => {
  const user = await actionUser("settings.agency");
  const result = await publishAgencyDraft({ expectedVersion: data.version, expectedDraftStamp: data.draftStamp }, actor(user));
  if (result.published === 0) return { message: "Der Entwurf enthielt keine Abweichung mehr und wurde geschlossen." };
  return { message: `${plural(result.published)} veröffentlicht. Neue Belege, E-Mails und das Kundenportal verwenden ab jetzt den neuen Stand.` };
});

export const discardDraftAction = formAction(z.object({}), async () => {
  const user = await actionUser("settings.agency");
  await discardAgencyDraft(actor(user));
  return { message: "Entwurf verworfen. Es gilt weiter der veröffentlichte Stand." };
});

export const uploadLogoAction = formAction(z.looseObject({}), async (_data, formData) => {
  const user = await actionUser("settings.agency");
  const file = formData.get("logo");
  if (!(file instanceof File) || file.size === 0) throw new ActionError("Bitte wählen Sie eine Bilddatei aus.", { logo: "Bitte eine Datei wählen." });
  if (file.size > LOGO_MAX_BYTES) throw new ActionError("Das Logo ist zu groß (höchstens 2 MB).", { logo: "Höchstens 2 MB." });
  await uploadDraftLogo({ name: file.name, type: file.type, buffer: Buffer.from(await file.arrayBuffer()) }, actor(user));
  return { message: "Logo in den Entwurf übernommen. Auf Belegen erscheint es nach der Veröffentlichung." };
});

export const removeLogoAction = formAction(z.object({}), async () => {
  const user = await actionUser("settings.agency");
  await removeDraftLogo(actor(user));
  return { message: "Logo aus dem Entwurf entfernt." };
});
