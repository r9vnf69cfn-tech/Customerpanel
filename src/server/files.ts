import "server-only";
import { audit } from "@/lib/audit";
import { hashToken, newToken } from "@/lib/crypto";
import { formatDay, toDay } from "@/lib/dates";
import { db, type Db } from "@/lib/db";
import { ActionError } from "@/lib/errors";
import { FILE_CATEGORY } from "@/lib/labels";
import { ALLOWED_TYPES, sanitizeFileName } from "@/lib/storage";
import { logActivity } from "@/server/activity";
import { reevaluateBlockers } from "@/server/blockers";
import type { FileAsset } from "@/generated/prisma/client";

// Dateiablage eines Auftrags: Versionen, Veröffentlichung, Downloadfreigaben, Löschen.
//
// Arbeitsdateien sind intern. Der Kunde sieht eine Datei erst, wenn jemand sie bewusst
// veröffentlicht – wer und wann, steht im Protokoll und lässt sich zurücknehmen. Außenstehende
// erhalten eine Datei nur über einen Downloadlink mit Ablaufdatum und begrenzter Zahl von
// Abrufen; gespeichert wird davon nur der Hash des Kennzeichens.
//
// Versionen: Das Datenmodell kennt keine Verknüpfung zwischen Fassungen. Eine Versionsreihe
// sind deshalb alle Dateien eines Auftrags mit gleicher Ablage und gleichem Namen, die älteste
// ist Version 1. „Neue Version“ legt die neue Datei unter dem Namen der bisherigen ab.

export interface FileActor {
  userId: string;
  label: string;
}

/** Belege laufen über eigene, gesondert geprüfte Wege und erscheinen nie in der Dateiablage. */
export const FINANCE_FILE_CATEGORIES: readonly string[] = ["INVOICE_PDF", "EINVOICE", "RECEIPT", "QUOTE_PDF", "EXPORT"];

/** Ablagen, in die Arbeitsdateien von Hand gelegt werden. */
export const UPLOAD_CATEGORIES = ["DESIGN", "CONTENT", "DOCUMENT", "BRAND", "REPORT", "HANDOVER", "SCREENSHOT", "ATTACHMENT"] as const;
export type UploadCategory = (typeof UPLOAD_CATEGORIES)[number];

/** Diese Dateien führen ihre Fassungen an anderer Stelle (Materialanforderung, Freigabe) oder entstehen aus dem System. */
const NO_VERSION_CATEGORIES = new Set(["MATERIAL", "PROOF", "ORDER_CONFIRMATION", "BRIEFING"]);

type VersionSubject = Pick<FileAsset, "category" | "originalName" | "materialRequestId">;

/** Schlüssel der Versionsreihe; `null`, wenn die Datei keine Versionen führt. */
export function versionKey(file: VersionSubject): string | null {
  if (file.materialRequestId || NO_VERSION_CATEGORIES.has(file.category) || FINANCE_FILE_CATEGORIES.includes(file.category)) return null;
  return `${file.category}\n${file.originalName.toLowerCase()}`;
}

/** Entwürfe gehen über Freigaben zum Kunden, Belege über die Finanzwege – beides nicht über die Dateiablage. */
function assertManaged(file: Pick<FileAsset, "category">, what: string): void {
  if (FINANCE_FILE_CATEGORIES.includes(file.category)) throw new ActionError("Belege werden nicht über die Dateiablage verwaltet.");
  if (file.category === "ORDER_CONFIRMATION") throw new ActionError(`Die Auftragsbestätigung ist ein Beleg des Auftrags und lässt sich hier nicht ${what}.`);
  if (file.category === "PROOF") throw new ActionError(`Diese Datei gehört zu einem Entwurf. Entwürfe werden über eine Freigabe vorgelegt und lassen sich hier nicht ${what}.`);
}

/** Die Datei muss zu genau diesem Auftrag gehören – die Zugriffsprüfung auf den Auftrag ist Sache des Aufrufers. */
async function orderFile(input: { fileId: string; orderId: string }, client: Db = db): Promise<FileAsset> {
  const file = await client.fileAsset.findFirst({ where: { id: input.fileId, orderId: input.orderId, deletedAt: null } });
  if (!file) throw new ActionError("Die Datei wurde nicht gefunden. Möglicherweise wurde sie inzwischen gelöscht.");
  return file;
}

/** Alle Fassungen einer Datei, älteste zuerst – auch gelöschte, damit die Zählung stabil bleibt. */
export async function versionsOf(file: Pick<FileAsset, "id" | "orderId" | "category" | "originalName" | "materialRequestId">, client: Db = db): Promise<FileAsset[]> {
  if (!file.orderId || versionKey(file) === null) return client.fileAsset.findMany({ where: { id: file.id } });
  return client.fileAsset.findMany({
    where: { orderId: file.orderId, category: file.category, materialRequestId: null, originalName: { equals: file.originalName, mode: "insensitive" } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/** Nimmt Einträge im Verlauf zurück, die den Kunden auf diese Datei verweisen. */
async function withdrawFileActivities(client: Db, file: Pick<FileAsset, "id" | "orderId">): Promise<void> {
  if (!file.orderId) return;
  await client.activity.updateMany({ where: { orderId: file.orderId, visibility: "CLIENT", linkUrl: `/api/dateien/${file.id}` }, data: { visibility: "INTERNAL", publishedAt: null, publishedById: null } });
}

// ── Ablegen ────────────────────────────────────────────────────────────────

/**
 * Ordnet frisch hochgeladene Dateien einer Ablage zu. Trägt eine Datei den Namen einer
 * vorhandenen, wird sie deren neue Version – das Ergebnis nennt die Versionsnummer.
 */
export async function fileUploads(input: { orderId: string; fileIds: string[]; category: string; note?: string | null }, actor: FileActor) {
  if (!(UPLOAD_CATEGORIES as readonly string[]).includes(input.category)) throw new ActionError("Diese Ablage gibt es nicht.", { category: "Bitte eine Ablage wählen." });
  if (input.fileIds.length === 0) throw new ActionError("Bitte laden Sie mindestens eine Datei hoch.");
  // Nur eigene, noch nicht anderweitig verwendete Uploads dieses Auftrags.
  const fresh = await db.fileAsset.findMany({
    where: { id: { in: input.fileIds }, orderId: input.orderId, deletedAt: null, uploadedByUserId: actor.userId, materialRequestId: null, category: { in: [...UPLOAD_CATEGORIES] }, proofVersions: { none: {} }, brandAssets: { none: {} } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  if (fresh.length === 0) throw new ActionError("Die hochgeladenen Dateien wurden nicht gefunden. Bitte laden Sie sie erneut hoch.");
  const note = input.note?.trim() || null;
  await db.fileAsset.updateMany({ where: { id: { in: fresh.map((f) => f.id) } }, data: { category: input.category, ...(note ? { note } : {}) } });
  const files: { id: string; name: string; versionNo: number }[] = [];
  for (const file of fresh) {
    const chain = await versionsOf({ ...file, category: input.category });
    files.push({ id: file.id, name: file.originalName, versionNo: Math.max(1, chain.findIndex((v) => v.id === file.id) + 1) });
  }
  await logActivity({
    type: "FILE",
    title: files.length === 1 ? `Datei abgelegt: ${files[0].name}` : `${files.length} Dateien abgelegt`,
    body: `${FILE_CATEGORY[input.category] ?? input.category}${files.length > 1 ? `: ${files.slice(0, 6).map((f) => f.name).join(", ")}${files.length > 6 ? " …" : ""}` : ""}${files.some((f) => f.versionNo > 1) ? ` · ${files.filter((f) => f.versionNo > 1).map((f) => `${f.name} als Version ${f.versionNo}`).join(", ")}` : ""}`,
    orderId: input.orderId,
    authorUserId: actor.userId,
    authorLabel: actor.label,
    linkUrl: `/auftraege/${input.orderId}/dateien?datei=${files[0].id}`,
    linkLabel: files.length === 1 ? "Datei ansehen" : "Dateien ansehen",
  });
  return { files };
}

/** Legt eine hochgeladene Datei als neue Version einer vorhandenen ab. Die bisherigen Fassungen bleiben abrufbar. */
export async function addFileVersion(input: { orderId: string; fileId: string; newFileId: string; note?: string | null }, actor: FileActor) {
  const previous = await orderFile(input);
  if (versionKey(previous) === null) throw new ActionError(previous.materialRequestId ? "Material führt keine Versionen. Fordern Sie Ersatz an oder fügen Sie der Anforderung eine weitere Datei hinzu." : "Für diese Datei gibt es keine Versionen.");
  const fresh = await db.fileAsset.findFirst({
    where: { id: input.newFileId, orderId: input.orderId, deletedAt: null, uploadedByUserId: actor.userId, materialRequestId: null, category: { in: [...UPLOAD_CATEGORIES] }, proofVersions: { none: {} }, brandAssets: { none: {} } },
  });
  if (!fresh || fresh.id === previous.id) throw new ActionError("Die hochgeladene Datei wurde nicht gefunden. Bitte laden Sie sie erneut hoch.", { newFileId: "Bitte eine Datei hochladen." });
  if (fresh.mimeType !== previous.mimeType) {
    // Der Fehlversuch soll nicht als lose Datei in der Ablage liegen bleiben.
    await db.fileAsset.update({ where: { id: fresh.id }, data: { deletedAt: new Date() } });
    const label = ALLOWED_TYPES[previous.mimeType]?.label ?? (extensionOf(previous.originalName).toUpperCase() || "gleicher Typ");
    throw new ActionError(`Eine neue Version muss denselben Dateityp haben (${label}). Ein anderes Format legen Sie bitte als eigene Datei ab.`, { newFileId: `Bitte eine Datei vom Typ ${label} wählen.` });
  }
  const note = input.note?.trim() || null;
  const result = await db.$transaction(async (tx) => {
    await tx.fileAsset.update({ where: { id: fresh.id }, data: { originalName: previous.originalName, category: previous.category, note } });
    const chain = await versionsOf(previous, tx);
    const no = chain.findIndex((v) => v.id === fresh.id) + 1;
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "file.version.added", entityType: "FileAsset", entityId: fresh.id, summary: `Version ${no} von „${previous.originalName}“ abgelegt`, after: { versionNo: no, previousFileId: previous.id }, companyId: previous.companyId, orderId: input.orderId }, tx);
    await logActivity({ type: "FILE", title: `Neue Version: ${previous.originalName} (Version ${no})`, body: note ?? "", orderId: input.orderId, authorUserId: actor.userId, authorLabel: actor.label, linkUrl: `/auftraege/${input.orderId}/dateien?datei=${fresh.id}`, linkLabel: "Datei ansehen" }, tx);
    // Sieht der Kunde eine frühere Fassung, bleibt es dabei – bis die neue bewusst veröffentlicht wird.
    return { no, published: chain.some((v) => v.id !== fresh.id && !v.deletedAt && v.visibility === "CLIENT" && !!v.publishedAt) };
  });
  return { fileId: fresh.id, versionNo: result.no, previousPublished: result.published };
}

/** Name, Ablage und Notiz einer Datei ändern. Der Dateityp bleibt, wie er ist. */
export async function updateFile(input: { orderId: string; fileId: string; name: string; category?: string | null; note?: string | null }, actor: FileActor) {
  const file = await orderFile(input);
  assertManaged(file, "ändern");
  const extension = extensionOf(file.originalName);
  if (!input.name.trim()) throw new ActionError("Bitte einen Dateinamen angeben.", { name: "Name fehlt." });
  let name = sanitizeFileName(input.name.trim());
  if (extension && extensionOf(name) !== extension) name = `${name}.${extension}`;
  let category = file.category;
  if (input.category && input.category !== file.category) {
    if (file.materialRequestId || file.category === "MATERIAL" || file.category === "BRIEFING") throw new ActionError("Material bleibt bei seiner Anforderung und kann nicht in eine andere Ablage verschoben werden.", { category: "Nicht änderbar." });
    if (!(UPLOAD_CATEGORIES as readonly string[]).includes(input.category)) throw new ActionError("Diese Ablage gibt es nicht.", { category: "Bitte eine Ablage wählen." });
    category = input.category;
  }
  const note = input.note === undefined ? file.note : input.note?.trim() || null;
  if (name === file.originalName && category === file.category && note === file.note) return file;
  // Die Fassungen einer Datei gehören über Name und Ablage zusammen: Umbenennen und Verschieben
  // gelten deshalb für alle Fassungen – sonst zerfiele die Versionsreihe.
  const chain = versionKey(file) === null ? [file] : await versionsOf(file);
  if (versionKey({ ...file, originalName: name, category }) !== null && (name.toLowerCase() !== file.originalName.toLowerCase() || category !== file.category)) {
    const taken = await db.fileAsset.findFirst({
      where: { orderId: input.orderId, category, materialRequestId: null, deletedAt: null, originalName: { equals: name, mode: "insensitive" }, id: { notIn: chain.map((v) => v.id) } },
      select: { id: true },
    });
    if (taken) throw new ActionError(`In dieser Ablage gibt es bereits eine Datei „${name}“. Wählen Sie einen anderen Namen oder legen Sie die Datei dort als neue Version ab.`, { name: "Dieser Name ist bereits vergeben." });
  }
  const updated = await db.$transaction(async (tx) => {
    const others = chain.filter((v) => v.id !== file.id).map((v) => v.id);
    if (others.length > 0) await tx.fileAsset.updateMany({ where: { id: { in: others } }, data: { originalName: name, category } });
    return tx.fileAsset.update({ where: { id: file.id }, data: { originalName: name, category, note } });
  });
  await audit({
    actorUserId: actor.userId,
    actorLabel: actor.label,
    action: "file.updated",
    entityType: "FileAsset",
    entityId: file.id,
    summary: name !== file.originalName ? `Datei umbenannt: „${file.originalName}“ → „${name}“` : category !== file.category ? `Datei verschoben nach „${FILE_CATEGORY[category] ?? category}“: ${name}` : `Notiz zur Datei geändert: ${name}`,
    before: { name: file.originalName, category: file.category, note: file.note },
    after: { name, category, note },
    companyId: file.companyId,
    orderId: input.orderId,
  });
  return updated;
}

// ── Veröffentlichen ────────────────────────────────────────────────────────

/**
 * Macht eine Datei für die Kontakte des Auftrags im Portal sichtbar. Eine früher veröffentlichte
 * Fassung derselben Datei wird dabei zurückgenommen – der Kunde sieht immer genau eine Fassung.
 */
export async function publishFile(input: { orderId: string; fileId: string }, actor: FileActor) {
  const file = await orderFile(input);
  assertManaged(file, "veröffentlichen");
  if (file.visibility === "CLIENT" && file.publishedAt) return { fileId: file.id, already: true, replaced: 0 };
  const chain = await versionsOf(file);
  const versionNo = chain.findIndex((v) => v.id === file.id) + 1;
  const replaced = chain.filter((v) => v.id !== file.id && !v.deletedAt && v.visibility === "CLIENT");
  const now = new Date();
  await db.$transaction(async (tx) => {
    for (const older of replaced) {
      await tx.fileAsset.update({ where: { id: older.id }, data: { visibility: "INTERNAL", publishedAt: null, publishedById: null } });
      await withdrawFileActivities(tx, older);
      await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "file.unpublished", entityType: "FileAsset", entityId: older.id, summary: `Veröffentlichung zurückgenommen, durch Version ${versionNo} ersetzt: ${older.originalName}`, before: { visibility: "CLIENT" }, after: { visibility: "INTERNAL", replacedBy: file.id }, companyId: older.companyId, orderId: input.orderId }, tx);
    }
    await tx.fileAsset.update({ where: { id: file.id }, data: { visibility: "CLIENT", publishedAt: now, publishedById: actor.userId } });
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "file.published", entityType: "FileAsset", entityId: file.id, summary: `Für den Kunden veröffentlicht: ${file.originalName}${chain.length > 1 ? ` (Version ${versionNo})` : ""}`, before: { visibility: file.visibility }, after: { visibility: "CLIENT" }, companyId: file.companyId, orderId: input.orderId }, tx);
    await logActivity(
      { type: "FILE", title: `Datei bereitgestellt: ${file.originalName}`, body: chain.length > 1 ? `Version ${versionNo}${replaced.length ? " – ersetzt die bisherige Fassung" : ""}` : "", orderId: input.orderId, authorUserId: actor.userId, authorLabel: actor.label, clientVisible: true, linkUrl: `/api/dateien/${file.id}`, linkLabel: "Datei öffnen" },
      tx,
    );
  });
  return { fileId: file.id, already: false, replaced: replaced.length };
}

/** Nimmt die Veröffentlichung zurück. Wer die Datei selbst hochgeladen hat, sieht sie weiterhin. */
export async function unpublishFile(input: { orderId: string; fileId: string }, actor: FileActor) {
  const file = await orderFile(input);
  assertManaged(file, "zurücknehmen");
  if (file.visibility !== "CLIENT") return { fileId: file.id, already: true };
  await db.$transaction(async (tx) => {
    await tx.fileAsset.update({ where: { id: file.id }, data: { visibility: "INTERNAL", publishedAt: null, publishedById: null } });
    await withdrawFileActivities(tx, file);
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "file.unpublished", entityType: "FileAsset", entityId: file.id, summary: `Veröffentlichung zurückgenommen: ${file.originalName}`, before: { visibility: "CLIENT", publishedAt: file.publishedAt }, after: { visibility: "INTERNAL" }, companyId: file.companyId, orderId: input.orderId }, tx);
    await logActivity({ type: "FILE", title: `Veröffentlichung zurückgenommen: ${file.originalName}`, orderId: input.orderId, authorUserId: actor.userId, authorLabel: actor.label, linkUrl: `/auftraege/${input.orderId}/dateien?datei=${file.id}`, linkLabel: "Datei ansehen" }, tx);
  });
  return { fileId: file.id, already: false };
}

// ── Löschen ────────────────────────────────────────────────────────────────

/**
 * Entfernt eine Datei aus der Ablage. Sie ist danach weder intern noch für den Kunden abrufbar,
 * offene Downloadlinks sind widerrufen. `mayManage`: Projektleitung darf fremde Dateien löschen.
 */
export async function deleteFile(input: { orderId: string; fileId: string }, actor: FileActor, opts: { mayManage: boolean }) {
  const file = await orderFile(input);
  assertManaged(file, "löschen");
  if (!opts.mayManage && file.uploadedByUserId !== actor.userId) throw new ActionError("Löschen kann nur, wer die Datei hochgeladen hat, oder die Projektleitung.");
  const material = file.materialRequestId ? await db.materialRequest.findUnique({ where: { id: file.materialRequestId }, select: { id: true, status: true, title: true } }) : null;
  if (material?.status === "CHECKED") throw new ActionError(`„${material.title}“ ist geprüft – die Dateien dazu bleiben in der Akte. Fordern Sie bei Bedarf Ersatz an.`);
  if ((await db.brandAsset.count({ where: { fileId: file.id } })) > 0) throw new ActionError("Die Datei wird im Markenprofil des Kunden verwendet und kann hier nicht gelöscht werden.");
  const now = new Date();
  await db.$transaction(async (tx) => {
    await tx.fileAsset.update({ where: { id: file.id }, data: { deletedAt: now } });
    await tx.downloadGrant.updateMany({ where: { fileId: file.id, revokedAt: null }, data: { revokedAt: now } });
    await withdrawFileActivities(tx, file);
    if (material && material.status === "RECEIVED" && (await tx.fileAsset.count({ where: { materialRequestId: material.id, deletedAt: null } })) === 0) {
      // Ohne Datei ist nichts eingegangen: Die Anforderung steht wieder beim Kunden.
      await tx.materialRequest.update({ where: { id: material.id }, data: { status: "REQUESTED", receivedAt: null } });
      await reevaluateBlockers(tx, input.orderId);
    }
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "file.deleted", entityType: "FileAsset", entityId: file.id, summary: `Datei gelöscht: ${file.originalName}`, before: { name: file.originalName, category: file.category, visibility: file.visibility, sizeBytes: file.sizeBytes }, companyId: file.companyId, orderId: input.orderId }, tx);
  });
  return { name: file.originalName, wasPublished: file.visibility === "CLIENT" };
}

// ── Downloadfreigaben ──────────────────────────────────────────────────────

export const GRANT_MAX_DAYS = 30;
export const GRANT_MAX_DOWNLOADS = 50;

export type GrantState = "ACTIVE" | "EXPIRED" | "USED_UP" | "REVOKED";

export function grantState(grant: { expiresAt: Date; maxDownloads: number; usedCount: number; revokedAt: Date | null }, now: Date = new Date()): GrantState {
  if (grant.revokedAt) return "REVOKED";
  if (grant.expiresAt.getTime() <= now.getTime()) return "EXPIRED";
  if (grant.usedCount >= grant.maxDownloads) return "USED_UP";
  return "ACTIVE";
}

/**
 * Erstellt einen Downloadlink für Außenstehende. Das Kennzeichen wird nur hier einmal
 * zurückgegeben; gespeichert ist allein sein Hash.
 */
export async function createDownloadGrant(input: { orderId: string; fileId: string; days: number; maxDownloads: number }, actor: FileActor) {
  const file = await orderFile(input);
  if (FINANCE_FILE_CATEGORIES.includes(file.category) || file.category === "ORDER_CONFIRMATION") throw new ActionError("Belege werden nicht über Downloadlinks weitergegeben.");
  if (!Number.isInteger(input.days) || input.days < 1 || input.days > GRANT_MAX_DAYS) throw new ActionError(`Ein Downloadlink gilt höchstens ${GRANT_MAX_DAYS} Tage.`, { days: `Bitte 1 bis ${GRANT_MAX_DAYS} Tage angeben.` });
  if (!Number.isInteger(input.maxDownloads) || input.maxDownloads < 1 || input.maxDownloads > GRANT_MAX_DOWNLOADS) throw new ActionError(`Möglich sind 1 bis ${GRANT_MAX_DOWNLOADS} Abrufe.`, { maxDownloads: `Bitte 1 bis ${GRANT_MAX_DOWNLOADS} angeben.` });
  const token = newToken(32);
  const expiresAt = new Date(Date.now() + input.days * 86_400_000);
  const grant = await db.downloadGrant.create({ data: { tokenHash: hashToken(token), fileId: file.id, expiresAt, maxDownloads: input.maxDownloads, createdById: actor.userId } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "file.grant.created", entityType: "FileAsset", entityId: file.id, summary: `Downloadlink erstellt: ${file.originalName} (gültig bis ${formatDay(toDay(expiresAt))}, höchstens ${input.maxDownloads} ${input.maxDownloads === 1 ? "Abruf" : "Abrufe"})`, after: { grantId: grant.id, expiresAt, maxDownloads: input.maxDownloads }, companyId: file.companyId, orderId: input.orderId });
  return { grantId: grant.id, token, expiresAt, maxDownloads: grant.maxDownloads };
}

/** Widerruft einen Downloadlink sofort. Wiederholtes Widerrufen ändert nichts. */
export async function revokeDownloadGrant(input: { orderId: string; grantId: string }, actor: FileActor) {
  const grant = await db.downloadGrant.findFirst({ where: { id: input.grantId, file: { orderId: input.orderId } }, include: { file: { select: { id: true, originalName: true, companyId: true } } } });
  if (!grant) throw new ActionError("Der Downloadlink wurde nicht gefunden.");
  if (grant.revokedAt) return { already: true };
  await db.downloadGrant.update({ where: { id: grant.id }, data: { revokedAt: new Date() } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "file.grant.revoked", entityType: "FileAsset", entityId: grant.file.id, summary: `Downloadlink widerrufen: ${grant.file.originalName} (${grant.usedCount} von ${grant.maxDownloads} Abrufen genutzt)`, before: { grantId: grant.id, usedCount: grant.usedCount }, companyId: grant.file.companyId, orderId: input.orderId });
  return { already: false };
}

export interface GrantView {
  state: GrantState;
  file: { originalName: string; mimeType: string; sizeBytes: number };
  expiresAt: Date;
  remaining: number;
}

/** Was hinter einem Downloadlink steht – ohne ihn zu verbrauchen. Unbekannte Kennzeichen und gelöschte Dateien sind nicht unterscheidbar. */
export async function lookupDownloadGrant(token: string): Promise<GrantView | null> {
  if (!token || token.length > 200) return null;
  const grant = await db.downloadGrant.findUnique({ where: { tokenHash: hashToken(token) }, include: { file: { select: { originalName: true, mimeType: true, sizeBytes: true, deletedAt: true } } } });
  if (!grant || grant.file.deletedAt) return null;
  return { state: grantState(grant), file: { originalName: grant.file.originalName, mimeType: grant.file.mimeType, sizeBytes: grant.file.sizeBytes }, expiresAt: grant.expiresAt, remaining: Math.max(0, grant.maxDownloads - grant.usedCount) };
}

/**
 * Löst einen Abruf ein: zählt ihn und liefert die Datei – oder `null`, wenn der Link nicht
 * (mehr) gilt. Die Bedingung wird in einer einzigen Anweisung geprüft und gezählt, damit
 * gleichzeitige Abrufe die Obergrenze nicht überschreiten.
 */
export async function redeemDownloadGrant(token: string): Promise<FileAsset | null> {
  if (!token || token.length > 200) return null;
  const tokenHash = hashToken(token);
  const grant = await db.downloadGrant.findUnique({ where: { tokenHash }, include: { file: true } });
  if (!grant || grant.file.deletedAt) return null;
  const counted = await db.downloadGrant.updateMany({
    where: { id: grant.id, revokedAt: null, expiresAt: { gt: new Date() }, usedCount: { lt: db.downloadGrant.fields.maxDownloads } },
    data: { usedCount: { increment: 1 } },
  });
  return counted.count === 1 ? grant.file : null;
}
