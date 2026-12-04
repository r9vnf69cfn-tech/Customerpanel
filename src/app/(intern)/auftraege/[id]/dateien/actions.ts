"use server";

import { z } from "zod";
import { assertOrderAccess } from "@/lib/access";
import { ActionError, formAction } from "@/lib/action";
import { formatDay, toDay } from "@/lib/dates";
import { db } from "@/lib/db";
import { plural } from "@/lib/format";
import { hasPermission } from "@/lib/permissions";
import { actionUser, type SessionUser } from "@/lib/session";
import { zId, zInt, zNullableText, zOptionalText, zStringList, zText } from "@/lib/validation";
import { addFileVersion, createDownloadGrant, deleteFile, fileUploads, GRANT_MAX_DAYS, GRANT_MAX_DOWNLOADS, publishFile, revokeDownloadGrant, unpublishFile, updateFile } from "@/server/files";

// Aktionen des Reiters „Dateien“. Jede Aktion prüft das Recht und den Zugriff auf genau diesen
// Auftrag; dass die Datei zu diesem Auftrag gehört, prüft die Fachfunktion bei jedem Aufruf.
//
// Ablegen und neue Versionen: alle, die am Auftrag arbeiten (auch freie Mitarbeitende im eigenen
// Auftrag). Veröffentlichen, Zurücknehmen und Downloadlinks: nur mit `portal.publish`.

const actor = (user: SessionUser) => ({ userId: user.id, label: user.name });

async function worker(orderId: string): Promise<SessionUser> {
  const user = await actionUser();
  await assertOrderAccess(user, orderId);
  return user;
}

async function publisher(orderId: string): Promise<SessionUser> {
  const user = await actionUser("portal.publish");
  await assertOrderAccess(user, orderId);
  return user;
}

function assertNotUploading(formData: FormData) {
  if (formData.get("__uploading")) throw new ActionError("Eine Datei wird noch übertragen. Bitte warten Sie einen Moment und speichern Sie dann erneut.");
}

export const uploadFilesAction = formAction(z.object({ orderId: zId, category: zText(40, "Bitte eine Ablage wählen."), fileIds: zStringList, note: zNullableText(500) }), async (data, formData) => {
  const user = await worker(data.orderId);
  assertNotUploading(formData);
  if (data.fileIds.length === 0) throw new ActionError("Bitte laden Sie mindestens eine Datei hoch.", { fileIds: "Datei fehlt." });
  const result = await fileUploads({ orderId: data.orderId, fileIds: data.fileIds, category: data.category, note: data.note }, actor(user));
  const versions = result.files.filter((f) => f.versionNo > 1);
  const base = `${plural(result.files.length, "Datei", "Dateien")} abgelegt – intern, für den Kunden nicht sichtbar.`;
  return { message: versions.length > 0 ? `${base} ${versions.map((f) => `„${f.name}“ ist Version ${f.versionNo}`).join(", ")}.` : base, data: { fileIds: result.files.map((f) => f.id) } };
});

export const newVersionAction = formAction(z.object({ orderId: zId, fileId: zId, newFileId: zOptionalText(64), note: zNullableText(500) }), async (data, formData) => {
  const user = await worker(data.orderId);
  assertNotUploading(formData);
  if (!data.newFileId) throw new ActionError("Bitte laden Sie die neue Fassung hoch.", { newFileId: "Datei fehlt." });
  const result = await addFileVersion({ orderId: data.orderId, fileId: data.fileId, newFileId: data.newFileId, note: data.note }, actor(user));
  return {
    message: result.previousPublished ? `Version ${result.versionNo} abgelegt. Der Kunde sieht weiterhin die bisher veröffentlichte Fassung – veröffentlichen Sie die neue bewusst.` : `Version ${result.versionNo} abgelegt. Die früheren Fassungen bleiben abrufbar.`,
    data: { fileId: result.fileId },
  };
});

/** Umbenennen, verschieben, Notiz: wer die Datei hochgeladen hat oder Aufgaben bzw. den Auftrag führt. */
export const updateFileAction = formAction(z.object({ orderId: zId, fileId: zId, name: zText(180, "Bitte einen Dateinamen angeben."), category: zOptionalText(40), note: zNullableText(500) }), async (data) => {
  const user = await worker(data.orderId);
  if (!hasPermission(user, "orders.manage") && !hasPermission(user, "tasks.manage")) {
    const own = await db.fileAsset.findFirst({ where: { id: data.fileId, orderId: data.orderId, uploadedByUserId: user.id }, select: { id: true } });
    if (!own) throw new ActionError("Ändern kann nur, wer die Datei hochgeladen hat, oder die Projektleitung.");
  }
  await updateFile({ orderId: data.orderId, fileId: data.fileId, name: data.name, category: data.category || null, note: data.note }, actor(user));
  return { message: "Datei gespeichert." };
});

export const publishFileAction = formAction(z.object({ orderId: zId, fileId: zId }), async (data) => {
  const user = await publisher(data.orderId);
  const result = await publishFile({ orderId: data.orderId, fileId: data.fileId }, actor(user));
  if (result.already) return { message: "Die Datei ist bereits für den Kunden sichtbar." };
  return { message: result.replaced > 0 ? "Veröffentlicht. Die bisher sichtbare Fassung ist zurückgenommen." : "Veröffentlicht. Die Kontakte des Auftrags sehen die Datei jetzt im Portal." };
});

export const unpublishFileAction = formAction(z.object({ orderId: zId, fileId: zId }), async (data) => {
  const user = await publisher(data.orderId);
  const result = await unpublishFile({ orderId: data.orderId, fileId: data.fileId }, actor(user));
  return { message: result.already ? "Die Datei ist bereits intern." : "Veröffentlichung zurückgenommen. Die Datei ist wieder nur intern sichtbar." };
});

export const deleteFileAction = formAction(z.object({ orderId: zId, fileId: zId }), async (data) => {
  const user = await worker(data.orderId);
  const result = await deleteFile({ orderId: data.orderId, fileId: data.fileId }, actor(user), { mayManage: hasPermission(user, "orders.manage") });
  return { message: result.wasPublished ? `„${result.name}“ gelöscht. Der Kunde sieht die Datei nicht mehr.` : `„${result.name}“ gelöscht.`, redirectTo: `/auftraege/${data.orderId}/dateien` };
});

/** Downloadlink für Außenstehende. Die Adresse erscheint genau einmal – gespeichert ist nur ihr Hash. */
export const createGrantAction = formAction(z.object({ orderId: zId, fileId: zId, days: zInt(1, GRANT_MAX_DAYS), maxDownloads: zInt(1, GRANT_MAX_DOWNLOADS) }), async (data) => {
  const user = await publisher(data.orderId);
  const grant = await createDownloadGrant({ orderId: data.orderId, fileId: data.fileId, days: data.days, maxDownloads: data.maxDownloads }, actor(user));
  return {
    message: "Downloadlink erstellt.",
    data: { path: `/download/${grant.token}`, expires: formatDay(toDay(grant.expiresAt)), maxDownloads: grant.maxDownloads },
  };
});

export const revokeGrantAction = formAction(z.object({ orderId: zId, grantId: zId }), async (data) => {
  const user = await publisher(data.orderId);
  const result = await revokeDownloadGrant({ orderId: data.orderId, grantId: data.grantId }, actor(user));
  return { message: result.already ? "Der Downloadlink war bereits widerrufen." : "Downloadlink widerrufen. Er lässt sich ab sofort nicht mehr abrufen." };
});
