import { beforeAll, describe, expect, it } from "vitest";
import { loadFileDetail, loadFilesPage, type FileFilters } from "@/app/(intern)/auftraege/[id]/dateien/data";
import type { PortalViewer } from "@/lib/access";
import { hashToken } from "@/lib/crypto";
import { canUserViewFile, canViewerViewFile } from "@/lib/files";
import type { RoleKey } from "@/lib/permissions";
import type { SessionUser } from "@/lib/session";
import { storeFile } from "@/lib/storage";
import { openBlockers } from "@/server/blockers";
import { addFileVersion, createDownloadGrant, deleteFile, fileUploads, GRANT_MAX_DAYS, GRANT_MAX_DOWNLOADS, lookupDownloadGrant, publishFile, redeemDownloadGrant, revokeDownloadGrant, unpublishFile, updateFile, versionsOf } from "@/server/files";
import { checkMaterial, receiveMaterial } from "@/server/onboarding";
import { setOrderMember } from "@/server/order-admin";
import { ensureOrderConfirmation } from "@/server/order-docs";
import type { BaseData } from "../prisma/seed/base";
import { createCustomer, draftMetaQuote, SECOND_CUSTOMER, sendAndAccept, type Customer } from "../prisma/seed/scenario";
import { actor, db, freshBase, mainOrder, type MainOrder } from "./helpers";

// Reiter „Dateien“ der Auftragsakte: ablegen, Versionen, bewusst veröffentlichen und zurücknehmen,
// Downloadlinks mit Ablauf – und wer eine Datei nicht erhält.
// Die Tests bauen aufeinander auf (ein Auftrag, eine Ablage).

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
const PDF = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n");
const ALL: FileFilters = { q: "", category: "", clientOnly: false, page: 1, selectedId: null };
const RECORDS = ["INVOICE_PDF", "EINVOICE", "RECEIPT", "QUOTE_PDF", "EXPORT"];

let base: BaseData;
let main: MainOrder;
let other: Customer;
/** Ein zweiter Auftrag eines anderen Kunden – seine Dateien dürfen nirgends auftauchen. */
let otherOrderId: string;
let marlene: PortalViewer;
let tobias: PortalViewer;
let stranger: PortalViewer;
/** Fassungen der Datei „Startseite“ in der Reihenfolge ihres Entstehens. */
const versions: string[] = [];
/** Eine veröffentlichte Datei für die Rechteprüfung. */
let handoverId: string;

function viewerOf(customer: Customer, slot: string): PortalViewer {
  const c = customer.contacts[slot];
  return { contactId: c.id, companyId: customer.company.id, name: `${c.firstName} ${c.lastName}`, email: c.email ?? "", preview: false };
}

function sessionUser(slot: keyof BaseData["users"], role: RoleKey): SessionUser {
  const u = base.users[slot];
  return { id: u.id, name: u.name, email: u.email, role, title: null, extraPermissions: [], deniedPermissions: [], twoFactorEnabled: false, contactId: null, companyId: null, uiPrefs: {} };
}

const jonas = () => actor(base.users.lead);
const lea = () => actor(base.users.staff);
const fileOf = (id: string) => db.fileAsset.findUniqueOrThrow({ where: { id } });

/** Datei so, wie sie der Upload der Agenturoberfläche ablegt: intern und lose im Auftrag. */
async function upload(slot: "lead" | "staff", name: string, opts: { pdf?: boolean; orderId?: string; companyId?: string; category?: string } = {}) {
  const user = base.users[slot];
  return storeFile({
    name,
    type: opts.pdf ? "application/pdf" : "image/png",
    buffer: opts.pdf ? PDF : PNG,
    category: opts.category ?? "ATTACHMENT",
    visibility: "INTERNAL",
    orderId: opts.orderId ?? main.orderId,
    companyId: opts.companyId ?? main.customer.company.id,
    uploadedByUserId: user.id,
    uploaderLabel: user.name,
  });
}

/** Vom System erzeugter Beleg (Rechnung, Angebot …) am Auftrag. */
async function record(category: string, name: string) {
  return storeFile({ name, type: "application/pdf", buffer: PDF, category, orderId: main.orderId, companyId: main.customer.company.id, trusted: true });
}

beforeAll(async () => {
  base = await freshBase();
  main = await mainOrder(base);
  other = await createCustomer({ ...SECOND_CUSTOMER, accountManagerId: base.users.lead.id });
  otherOrderId = (await sendAndAccept(base, other, await draftMetaQuote(base, other))).id;
  marlene = viewerOf(main.customer, "owner");
  tobias = viewerOf(main.customer, "marketing");
  stranger = viewerOf(other, "owner");
});

describe("Dateiablage – ablegen und Versionen", () => {
  it("legt Hochgeladenes intern in der gewählten Ablage ab", async () => {
    const a = await upload("staff", "moodboard.png");
    const b = await upload("staff", "sitemap.pdf", { pdf: true });
    const result = await fileUploads({ orderId: main.orderId, fileIds: [a.id, b.id], category: "DESIGN", note: "  Erster Stand  " }, lea());
    expect(result.files.map((f) => [f.name, f.versionNo])).toEqual([["moodboard.png", 1], ["sitemap.pdf", 1]]);
    for (const id of [a.id, b.id]) expect(await fileOf(id)).toMatchObject({ category: "DESIGN", visibility: "INTERNAL", publishedAt: null, note: "Erster Stand" });
    // Der Kunde sieht davon nichts – weder die Datei noch den Eintrag im Verlauf.
    expect(await canViewerViewFile(marlene, await fileOf(a.id))).toBe(false);
    const entry = await db.activity.findFirstOrThrow({ where: { orderId: main.orderId, type: "FILE", linkUrl: `/auftraege/${main.orderId}/dateien?datei=${a.id}` } });
    expect(entry).toMatchObject({ visibility: "INTERNAL", title: "2 Dateien abgelegt", authorUserId: base.users.staff.id });
  });

  it("nimmt nur eigene, frische Uploads dieses Auftrags an", async () => {
    const mine = await upload("staff", "notiz.png");
    // Den Upload einer Kollegin kann niemand anderes einsortieren.
    await expect(fileUploads({ orderId: main.orderId, fileIds: [mine.id], category: "DOCUMENT" }, jonas())).rejects.toThrow(/nicht gefunden/);
    // Eine Datei aus einem anderen Auftrag gelangt nicht in diesen.
    const foreign = await upload("staff", "fremd.png", { orderId: otherOrderId, companyId: other.company.id });
    await expect(fileUploads({ orderId: main.orderId, fileIds: [foreign.id], category: "DOCUMENT" }, lea())).rejects.toThrow(/nicht gefunden/);
    expect((await fileOf(foreign.id)).orderId).toBe(otherOrderId);
    // Belege und Material haben eigene Wege – als Ablage stehen sie nicht zur Wahl.
    for (const category of ["INVOICE_PDF", "MATERIAL", "PROOF", "ORDER_CONFIRMATION"]) await expect(fileUploads({ orderId: main.orderId, fileIds: [mine.id], category }, lea())).rejects.toThrow(/Diese Ablage gibt es nicht/);
    await expect(fileUploads({ orderId: main.orderId, fileIds: [], category: "DOCUMENT" }, lea())).rejects.toThrow(/mindestens eine Datei/);
    expect((await fileOf(mine.id)).category).toBe("ATTACHMENT");
  });

  it("führt gleichnamige Dateien als Versionen; frühere Fassungen bleiben abrufbar", async () => {
    const first = await upload("staff", "startseite.png");
    await fileUploads({ orderId: main.orderId, fileIds: [first.id], category: "DESIGN" }, lea());
    // Groß- und Kleinschreibung trennt keine Versionsreihe.
    const second = await upload("lead", "Startseite.PNG");
    expect((await fileUploads({ orderId: main.orderId, fileIds: [second.id], category: "DESIGN" }, jonas())).files[0].versionNo).toBe(2);
    // Derselbe Name in einer anderen Ablage ist eine eigene Datei.
    const elsewhere = await upload("staff", "startseite.png");
    expect((await fileUploads({ orderId: main.orderId, fileIds: [elsewhere.id], category: "CONTENT" }, lea())).files[0].versionNo).toBe(1);

    const next = await upload("staff", "startseite-final.png");
    const third = await addFileVersion({ orderId: main.orderId, fileId: second.id, newFileId: next.id, note: "Mit neuem Titelbild" }, lea());
    expect(third).toEqual({ fileId: next.id, versionNo: 3, previousPublished: false });
    // Die neue Fassung übernimmt Name und Ablage der bisherigen.
    expect(await fileOf(next.id)).toMatchObject({ originalName: "Startseite.PNG", category: "DESIGN", note: "Mit neuem Titelbild", visibility: "INTERNAL" });
    expect(await db.auditLog.count({ where: { action: "file.version.added", entityId: next.id } })).toBe(1);

    versions.push(first.id, second.id, next.id);
    const chain = await versionsOf(await fileOf(first.id));
    expect(chain.map((f) => f.id)).toEqual(versions);
    for (const file of chain) expect(await canUserViewFile(sessionUser("staff", "STAFF"), file)).toBe(true);
  });

  it("„Neue Version“ verlangt denselben Dateityp und einen eigenen, frischen Upload", async () => {
    const pdf = await upload("staff", "startseite.pdf", { pdf: true });
    await expect(addFileVersion({ orderId: main.orderId, fileId: versions[2], newFileId: pdf.id }, lea())).rejects.toThrow(/denselben Dateityp haben \(PNG\)/);
    // Der Fehlversuch bleibt nicht als lose Datei in der Ablage liegen.
    expect((await fileOf(pdf.id)).deletedAt).not.toBeNull();
    await expect(addFileVersion({ orderId: main.orderId, fileId: versions[2], newFileId: versions[2] }, lea())).rejects.toThrow(/nicht gefunden/);
    const foreign = await upload("staff", "fremd-2.png", { orderId: otherOrderId, companyId: other.company.id });
    await expect(addFileVersion({ orderId: main.orderId, fileId: versions[2], newFileId: foreign.id }, lea())).rejects.toThrow(/nicht gefunden/);
    await expect(addFileVersion({ orderId: otherOrderId, fileId: versions[2], newFileId: foreign.id }, lea())).rejects.toThrow(/nicht gefunden/);
    expect(await versionsOf(await fileOf(versions[0]))).toHaveLength(3);
  });

  it("benennt alle Fassungen gemeinsam um und lässt keine zwei Dateien gleichen Namens zu", async () => {
    const renamed = await updateFile({ orderId: main.orderId, fileId: versions[2], name: "Startseite Entwurf", note: "Mit neuem Titelbild" }, lea());
    // Die Endung bleibt, wie sie ist – der Dateityp ändert sich durch Umbenennen nicht.
    expect(renamed.originalName).toBe("Startseite Entwurf.png");
    const chain = await versionsOf(renamed);
    expect(chain.map((f) => f.id)).toEqual(versions);
    expect(new Set(chain.map((f) => f.originalName))).toEqual(new Set(["Startseite Entwurf.png"]));
    expect(await db.auditLog.count({ where: { action: "file.updated", entityId: versions[2] } })).toBe(1);

    // „moodboard.png“ liegt schon in dieser Ablage.
    await expect(updateFile({ orderId: main.orderId, fileId: versions[2], name: "Moodboard" }, lea())).rejects.toThrow(/gibt es bereits eine Datei/);
    // Verschieben nimmt alle Fassungen mit.
    await updateFile({ orderId: main.orderId, fileId: versions[2], name: "Startseite Entwurf.png", category: "HANDOVER" }, lea());
    expect((await versionsOf(await fileOf(versions[0]))).map((f) => f.category)).toEqual(["HANDOVER", "HANDOVER", "HANDOVER"]);
    await updateFile({ orderId: main.orderId, fileId: versions[2], name: "Startseite Entwurf.png", category: "DESIGN" }, lea());
    await expect(updateFile({ orderId: main.orderId, fileId: versions[2], name: "Startseite Entwurf.png", category: "INVOICE_PDF" }, lea())).rejects.toThrow(/Diese Ablage gibt es nicht/);
    // Ohne Änderung entsteht kein Protokolleintrag.
    const before = await db.auditLog.count({ where: { action: "file.updated", entityId: versions[2] } });
    await updateFile({ orderId: main.orderId, fileId: versions[2], name: "Startseite Entwurf.png", note: "Mit neuem Titelbild" }, lea());
    expect(await db.auditLog.count({ where: { action: "file.updated", entityId: versions[2] } })).toBe(before);
  });
});

describe("Veröffentlichen und zurücknehmen", () => {
  it("veröffentlicht bewusst – mit Protokoll, wer und wann", async () => {
    const id = versions[1];
    expect(await canViewerViewFile(marlene, await fileOf(id))).toBe(false);
    expect(await publishFile({ orderId: main.orderId, fileId: id }, jonas())).toEqual({ fileId: id, already: false, replaced: 0 });
    const published = await fileOf(id);
    expect(published).toMatchObject({ visibility: "CLIENT", publishedById: base.users.lead.id });
    expect(published.publishedAt).not.toBeNull();
    // Die Kontakte des Auftrags sehen genau diese Fassung – die übrigen bleiben intern.
    expect(await canViewerViewFile(marlene, published)).toBe(true);
    expect(await canViewerViewFile(tobias, published)).toBe(true);
    expect(await canViewerViewFile(marlene, await fileOf(versions[0]))).toBe(false);
    expect(await canViewerViewFile(marlene, await fileOf(versions[2]))).toBe(false);

    const log = await db.auditLog.findMany({ where: { action: "file.published", entityId: id } });
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ actorUserId: base.users.lead.id, actorLabel: base.users.lead.name, orderId: main.orderId });
    expect(log[0].summary).toContain("Version 2");
    const entry = await db.activity.findFirstOrThrow({ where: { orderId: main.orderId, linkUrl: `/api/dateien/${id}` } });
    expect(entry.visibility).toBe("CLIENT");

    // Wiederholen ändert nichts: kein zweiter Eintrag, die erste Veröffentlichung bleibt stehen.
    expect((await publishFile({ orderId: main.orderId, fileId: id }, lea())).already).toBe(true);
    expect(await db.auditLog.count({ where: { action: "file.published", entityId: id } })).toBe(1);
    expect((await fileOf(id)).publishedById).toBe(base.users.lead.id);
  });

  it("eine neue Fassung erreicht den Kunden erst, wenn sie selbst veröffentlicht wird", async () => {
    const fresh = await upload("staff", "startseite-v4.png");
    const added = await addFileVersion({ orderId: main.orderId, fileId: versions[2], newFileId: fresh.id }, lea());
    expect(added).toMatchObject({ versionNo: 4, previousPublished: true });
    versions.push(fresh.id);
    expect(await canViewerViewFile(marlene, await fileOf(fresh.id))).toBe(false);
    expect(await canViewerViewFile(marlene, await fileOf(versions[1]))).toBe(true);

    // Der Kunde sieht immer genau eine Fassung: Die bisherige wird zurückgenommen.
    expect(await publishFile({ orderId: main.orderId, fileId: fresh.id }, jonas())).toEqual({ fileId: fresh.id, already: false, replaced: 1 });
    expect(await fileOf(versions[1])).toMatchObject({ visibility: "INTERNAL", publishedAt: null, publishedById: null });
    expect(await canViewerViewFile(marlene, await fileOf(versions[1]))).toBe(false);
    expect(await canViewerViewFile(marlene, await fileOf(fresh.id))).toBe(true);
    const replaced = await db.auditLog.findMany({ where: { action: "file.unpublished", entityId: versions[1] } });
    expect(replaced).toHaveLength(1);
    expect(replaced[0].summary).toContain("durch Version 4 ersetzt");
    // Der Hinweis im Verlauf des Kunden zeigt nicht länger auf die alte Fassung.
    expect((await db.activity.findFirstOrThrow({ where: { orderId: main.orderId, linkUrl: `/api/dateien/${versions[1]}` } })).visibility).toBe("INTERNAL");
  });

  it("nimmt die Veröffentlichung zurück", async () => {
    const id = versions[3];
    expect(await unpublishFile({ orderId: main.orderId, fileId: id }, jonas())).toEqual({ fileId: id, already: false });
    const file = await fileOf(id);
    expect(file).toMatchObject({ visibility: "INTERNAL", publishedAt: null, publishedById: null });
    expect(await canViewerViewFile(marlene, file)).toBe(false);
    expect(await canViewerViewFile(tobias, file)).toBe(false);
    // Intern bleibt die Datei, was sie war.
    expect(await canUserViewFile(sessionUser("staff", "STAFF"), file)).toBe(true);
    const log = await db.auditLog.findMany({ where: { action: "file.unpublished", entityId: id } });
    expect(log).toHaveLength(1);
    expect(log[0].actorUserId).toBe(base.users.lead.id);
    expect((await db.activity.findFirstOrThrow({ where: { orderId: main.orderId, linkUrl: `/api/dateien/${id}` } })).visibility).toBe("INTERNAL");

    expect((await unpublishFile({ orderId: main.orderId, fileId: id }, jonas())).already).toBe(true);
    expect(await db.auditLog.count({ where: { action: "file.unpublished", entityId: id } })).toBe(1);
  });

  it("Entwürfe, Belege und Dateien anderer Aufträge gehen nicht über die Ablage hinaus", async () => {
    const proof = await upload("staff", "entwurf-startseite.png", { category: "PROOF" });
    await expect(publishFile({ orderId: main.orderId, fileId: proof.id }, jonas())).rejects.toThrow(/über eine Freigabe vorgelegt/);
    expect((await fileOf(proof.id)).visibility).toBe("INTERNAL");

    const invoice = await record("INVOICE_PDF", "RE-2026-0001.pdf");
    await expect(publishFile({ orderId: main.orderId, fileId: invoice.id }, jonas())).rejects.toThrow(/Belege werden nicht über die Dateiablage verwaltet/);
    await expect(updateFile({ orderId: main.orderId, fileId: invoice.id, name: "rechnung" }, jonas())).rejects.toThrow(/Belege/);
    await expect(deleteFile({ orderId: main.orderId, fileId: invoice.id }, jonas(), { mayManage: true })).rejects.toThrow(/Belege/);
    await expect(createDownloadGrant({ orderId: main.orderId, fileId: invoice.id, days: 7, maxDownloads: 3 }, jonas())).rejects.toThrow(/Belege werden nicht über Downloadlinks/);
    expect(await db.downloadGrant.count({ where: { fileId: invoice.id } })).toBe(0);

    const { file: confirmation } = await ensureOrderConfirmation(main.orderId, jonas());
    await expect(unpublishFile({ orderId: main.orderId, fileId: confirmation.id }, jonas())).rejects.toThrow(/Auftragsbestätigung ist ein Beleg/);
    await expect(createDownloadGrant({ orderId: main.orderId, fileId: confirmation.id, days: 7, maxDownloads: 3 }, jonas())).rejects.toThrow(/Belege werden nicht über Downloadlinks/);

    // Eine Datei-ID aus einem anderen Auftrag ist kein Zugriffsnachweis.
    const foreign = await upload("lead", "angebot-fotos.png", { orderId: otherOrderId, companyId: other.company.id });
    await expect(publishFile({ orderId: main.orderId, fileId: foreign.id }, jonas())).rejects.toThrow(/nicht gefunden/);
    await expect(createDownloadGrant({ orderId: main.orderId, fileId: foreign.id, days: 1, maxDownloads: 1 }, jonas())).rejects.toThrow(/nicht gefunden/);
    await expect(deleteFile({ orderId: main.orderId, fileId: foreign.id }, jonas(), { mayManage: true })).rejects.toThrow(/nicht gefunden/);
    expect(await fileOf(foreign.id)).toMatchObject({ visibility: "INTERNAL", deletedAt: null });
  });
});

describe("Downloadlinks", () => {
  const usedCount = async (grantId: string) => (await db.downloadGrant.findUniqueOrThrow({ where: { id: grantId } })).usedCount;

  it("zählen jeden Abruf und enden an der Obergrenze", async () => {
    const fileId = versions[3];
    const grant = await createDownloadGrant({ orderId: main.orderId, fileId, days: 7, maxDownloads: 2 }, jonas());
    // Gespeichert ist nur der Hash des Kennzeichens – auch im Protokoll steht es nicht.
    const row = await db.downloadGrant.findUniqueOrThrow({ where: { id: grant.grantId } });
    expect(row.tokenHash).toBe(hashToken(grant.token));
    expect(JSON.stringify([row, await db.auditLog.findMany({ where: { action: "file.grant.created", entityId: fileId } })])).not.toContain(grant.token);
    expect(row.createdById).toBe(base.users.lead.id);

    // Die Seite ansehen verbraucht nichts.
    expect(await lookupDownloadGrant(grant.token)).toMatchObject({ state: "ACTIVE", remaining: 2, file: { originalName: "Startseite Entwurf.png", mimeType: "image/png" } });
    expect(await usedCount(grant.grantId)).toBe(0);

    expect((await redeemDownloadGrant(grant.token))?.id).toBe(fileId);
    expect((await redeemDownloadGrant(grant.token))?.id).toBe(fileId);
    expect(await redeemDownloadGrant(grant.token)).toBeNull();
    expect(await lookupDownloadGrant(grant.token)).toMatchObject({ state: "USED_UP", remaining: 0 });
    expect(await usedCount(grant.grantId)).toBe(2);
  });

  it("laufen ab", async () => {
    const grant = await createDownloadGrant({ orderId: main.orderId, fileId: versions[3], days: 1, maxDownloads: 5 }, jonas());
    const hours = (grant.expiresAt.getTime() - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(23.9);
    expect(hours).toBeLessThanOrEqual(24);
    expect((await redeemDownloadGrant(grant.token))?.id).toBe(versions[3]);

    await db.downloadGrant.update({ where: { id: grant.grantId }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect(await redeemDownloadGrant(grant.token)).toBeNull();
    expect(await lookupDownloadGrant(grant.token)).toMatchObject({ state: "EXPIRED" });
    expect(await usedCount(grant.grantId)).toBe(1);
  });

  it("lassen sich sofort widerrufen", async () => {
    const grant = await createDownloadGrant({ orderId: main.orderId, fileId: versions[3], days: 14, maxDownloads: 5 }, jonas());
    expect((await redeemDownloadGrant(grant.token))?.id).toBe(versions[3]);
    // Widerrufen geht nur im Auftrag der Datei.
    await expect(revokeDownloadGrant({ orderId: otherOrderId, grantId: grant.grantId }, jonas())).rejects.toThrow(/nicht gefunden/);
    expect((await redeemDownloadGrant(grant.token))?.id).toBe(versions[3]);

    expect(await revokeDownloadGrant({ orderId: main.orderId, grantId: grant.grantId }, lea())).toEqual({ already: false });
    expect(await redeemDownloadGrant(grant.token)).toBeNull();
    expect(await lookupDownloadGrant(grant.token)).toMatchObject({ state: "REVOKED" });
    expect(await usedCount(grant.grantId)).toBe(2);
    expect(await revokeDownloadGrant({ orderId: main.orderId, grantId: grant.grantId }, lea())).toEqual({ already: true });
    const log = await db.auditLog.findMany({ where: { action: "file.grant.revoked", entityId: versions[3] } });
    expect(log).toHaveLength(1);
    expect(log[0].summary).toContain("2 von 5 Abrufen genutzt");
  });

  it("überschreiten die Obergrenze auch bei gleichzeitigen Abrufen nicht", async () => {
    const grant = await createDownloadGrant({ orderId: main.orderId, fileId: versions[3], days: 7, maxDownloads: 3 }, jonas());
    const results = await Promise.all(Array.from({ length: 8 }, () => redeemDownloadGrant(grant.token)));
    expect(results.filter(Boolean)).toHaveLength(3);
    expect(await usedCount(grant.grantId)).toBe(3);
  });

  it("gelten höchstens 30 Tage und 50 Abrufe; unbekannte Kennzeichen führen nirgends hin", async () => {
    const input = { orderId: main.orderId, fileId: versions[3] };
    await expect(createDownloadGrant({ ...input, days: GRANT_MAX_DAYS + 1, maxDownloads: 1 }, jonas())).rejects.toThrow(/höchstens 30 Tage/);
    await expect(createDownloadGrant({ ...input, days: 0, maxDownloads: 1 }, jonas())).rejects.toThrow(/höchstens 30 Tage/);
    await expect(createDownloadGrant({ ...input, days: 7, maxDownloads: GRANT_MAX_DOWNLOADS + 1 }, jonas())).rejects.toThrow(/1 bis 50 Abrufe/);
    await expect(createDownloadGrant({ ...input, days: 7, maxDownloads: 0 }, jonas())).rejects.toThrow(/1 bis 50 Abrufe/);
    for (const token of ["", "gibt-es-nicht", "x".repeat(500)]) {
      expect(await lookupDownloadGrant(token)).toBeNull();
      expect(await redeemDownloadGrant(token)).toBeNull();
    }
  });
});

describe("Wer eine Datei nicht erhält", () => {
  it("fremde Kontakte und freie Mitarbeitende außerhalb ihres Auftrags", async () => {
    const draft = await upload("staff", "uebergabe.pdf", { pdf: true });
    await fileUploads({ orderId: main.orderId, fileIds: [draft.id], category: "HANDOVER" }, lea());
    await publishFile({ orderId: main.orderId, fileId: draft.id }, jonas());
    handoverId = draft.id;
    const published = await fileOf(handoverId);
    const internal = await fileOf(versions[3]);

    // Kontakt eines anderen Kunden: weder die interne noch die veröffentlichte Datei.
    expect(await canViewerViewFile(stranger, internal)).toBe(false);
    expect(await canViewerViewFile(stranger, published)).toBe(false);
    // Kontakt des Auftrags: nur die veröffentlichte.
    expect(await canViewerViewFile(marlene, internal)).toBe(false);
    expect(await canViewerViewFile(marlene, published)).toBe(true);
    // Kontakt desselben Kunden ohne Portalzugang zu diesem Auftrag: nichts.
    await db.orderContact.updateMany({ where: { orderId: main.orderId, contactId: tobias.contactId }, data: { portalAccess: false } });
    expect(await canViewerViewFile(tobias, published)).toBe(false);
    await db.orderContact.updateMany({ where: { orderId: main.orderId, contactId: tobias.contactId }, data: { portalAccess: true } });
    expect(await canViewerViewFile(tobias, published)).toBe(true);

    // Freie Mitarbeit ohne Zuordnung sieht nichts.
    const timo = sessionUser("freelancer", "FREELANCER");
    expect(await canUserViewFile(timo, internal)).toBe(false);
    expect(await canUserViewFile(timo, published)).toBe(false);
    // Im eigenen Auftrag ja – in jedem anderen weiterhin nicht.
    await setOrderMember({ orderId: otherOrderId, userId: base.users.freelancer.id, role: "Umsetzung" }, jonas());
    const own = await upload("lead", "kampagnenbilder.png", { orderId: otherOrderId, companyId: other.company.id });
    expect(await canUserViewFile(timo, own)).toBe(true);
    expect(await canUserViewFile(timo, internal)).toBe(false);
    expect(await canUserViewFile(timo, published)).toBe(false);
    // Die Auftragsbestätigung nennt Preise: auch im eigenen Auftrag nicht für freie Mitarbeit.
    const { file: confirmation } = await ensureOrderConfirmation(otherOrderId, jonas());
    expect(await canUserViewFile(timo, confirmation)).toBe(false);
    // Ein Kundenkonto öffnet über den internen Weg nie etwas.
    expect(await canUserViewFile({ ...sessionUser("freelancer", "CLIENT"), contactId: marlene.contactId, companyId: marlene.companyId }, published)).toBe(false);
  });
});

describe("Ablage des Auftrags", () => {
  it("zeigt weder Belege noch Dateien anderer Aufträge", async () => {
    const records = [];
    for (const category of RECORDS) records.push(await record(category, `${category.toLowerCase()}.pdf`));
    const foreign = await db.fileAsset.findMany({ where: { orderId: otherOrderId }, select: { id: true } });
    expect(foreign.length).toBeGreaterThan(0);

    const page = await loadFilesPage(main.orderId, ALL, { withConfirmation: false });
    const shown = page.docs.flatMap((doc) => doc.versions.map((v) => v.file));
    expect(page.total).toBe(page.all);
    expect(shown.length).toBeGreaterThan(0);
    expect(shown.filter((f) => RECORDS.includes(f.category) || f.category === "ORDER_CONFIRMATION")).toEqual([]);
    const ids = new Set(shown.map((f) => f.id));
    for (const file of [...records, ...foreign]) expect(ids.has(file.id)).toBe(false);
    expect(await db.fileAsset.count({ where: { id: { in: [...ids] }, orderId: { not: main.orderId } } })).toBe(0);

    // Auch die direkte Adresse einer solchen Datei öffnet nichts.
    for (const id of [records[0].id, foreign[0].id]) {
      const direct = await loadFilesPage(main.orderId, { ...ALL, selectedId: id }, { withConfirmation: true });
      expect(direct.selected).toBeNull();
      expect(direct.missing).toBe(true);
    }

    // Die Auftragsbestätigung erscheint nur mit Finanz- oder Vertriebsrecht – als Beleg, nicht als Arbeitsdatei.
    const withRecord = await loadFilesPage(main.orderId, ALL, { withConfirmation: true });
    const confirmation = withRecord.docs.filter((doc) => doc.current.category === "ORDER_CONFIRMATION");
    expect(confirmation).toHaveLength(1);
    expect(confirmation[0].kind).toBe("record");
    expect(withRecord.docs.some((doc) => RECORDS.includes(doc.current.category))).toBe(false);
    expect(withRecord.all).toBe(page.all + 1);
  });

  it("fasst Fassungen zu einer Zeile zusammen und filtert nach Sichtbarkeit, Ablage und Suche", async () => {
    const page = await loadFilesPage(main.orderId, ALL, { withConfirmation: false });
    const doc = page.docs.find((d) => d.current.id === versions[3]);
    expect(doc).toBeDefined();
    expect(doc!.versionNo).toBe(4);
    expect(doc!.versions.map((v) => [v.no, v.file.id])).toEqual([[4, versions[3]], [3, versions[2]], [2, versions[1]], [1, versions[0]]]);
    expect(doc!.published).toBeNull();
    expect(doc!.kind).toBe("work");
    // Jede Fassung steht genau einmal in der Liste.
    expect(page.docs.filter((d) => d.versions.some((v) => versions.includes(v.file.id)))).toHaveLength(1);

    // „Für Kunden sichtbar“: nur, was veröffentlicht ist.
    const visible = await loadFilesPage(main.orderId, { ...ALL, clientOnly: true }, { withConfirmation: false });
    expect(visible.docs.map((d) => d.current.id)).toEqual([handoverId]);
    expect(visible.publishedCount).toBe(1);
    expect(visible.total).toBe(1);
    expect(visible.all).toBe(page.all);

    const design = await loadFilesPage(main.orderId, { ...ALL, category: "DESIGN" }, { withConfirmation: false });
    expect(design.docs.length).toBeGreaterThan(1);
    expect(design.docs.every((d) => d.current.category === "DESIGN")).toBe(true);
    expect(design.categoryCounts.get("DESIGN")).toBe(design.total);

    // Die Suche findet auch die Notiz einer Fassung.
    const found = await loadFilesPage(main.orderId, { ...ALL, q: "titelbild" }, { withConfirmation: false });
    expect(found.docs.map((d) => d.current.id)).toEqual([versions[3]]);
    expect((await loadFilesPage(main.orderId, { ...ALL, q: "gibt es nicht" }, { withConfirmation: false })).total).toBe(0);

    // Die Adresse einer früheren Fassung öffnet die Datei mit all ihren Fassungen.
    const older = await loadFilesPage(main.orderId, { ...ALL, selectedId: versions[1] }, { withConfirmation: false });
    expect(older.selected?.current.id).toBe(versions[3]);
    const detail = await loadFileDetail(main.orderId, older.selected!);
    expect(detail.grants.map((g) => g.state).sort()).toEqual(["EXPIRED", "REVOKED", "USED_UP", "USED_UP"]);
    expect(detail.grants.every((g) => g.versionNo === 4 && g.createdBy === base.users.lead.name)).toBe(true);
    expect(detail.log.some((entry) => entry.action === "file.published")).toBe(true);
    expect(detail.log.some((entry) => entry.action === "file.unpublished")).toBe(true);
  });
});

describe("Löschen", () => {
  it("darf, wer hochgeladen hat oder den Auftrag führt; Downloadlinks enden sofort", async () => {
    const file = await upload("staff", "alt.png");
    await fileUploads({ orderId: main.orderId, fileIds: [file.id], category: "DOCUMENT" }, lea());
    const grant = await createDownloadGrant({ orderId: main.orderId, fileId: file.id, days: 7, maxDownloads: 5 }, jonas());
    await expect(deleteFile({ orderId: main.orderId, fileId: file.id }, jonas(), { mayManage: false })).rejects.toThrow(/Löschen kann nur/);
    expect((await fileOf(file.id)).deletedAt).toBeNull();

    expect(await deleteFile({ orderId: main.orderId, fileId: file.id }, lea(), { mayManage: false })).toEqual({ name: "alt.png", wasPublished: false });
    const deleted = await fileOf(file.id);
    expect(deleted.deletedAt).not.toBeNull();
    expect(await canUserViewFile(sessionUser("owner", "OWNER"), deleted)).toBe(false);
    // Hinter dem Link steht nichts mehr – nicht einmal der Dateiname.
    expect(await redeemDownloadGrant(grant.token)).toBeNull();
    expect(await lookupDownloadGrant(grant.token)).toBeNull();
    expect((await db.downloadGrant.findUniqueOrThrow({ where: { id: grant.grantId } })).revokedAt).not.toBeNull();
    expect(await db.auditLog.count({ where: { action: "file.deleted", entityId: file.id } })).toBe(1);
    const page = await loadFilesPage(main.orderId, { ...ALL, selectedId: file.id }, { withConfirmation: false });
    expect(page.missing).toBe(true);
    await expect(deleteFile({ orderId: main.orderId, fileId: file.id }, lea(), { mayManage: false })).rejects.toThrow(/nicht gefunden/);
  });

  it("eine veröffentlichte Datei verschwindet auch für den Kunden", async () => {
    expect(await deleteFile({ orderId: main.orderId, fileId: handoverId }, jonas(), { mayManage: true })).toEqual({ name: "uebergabe.pdf", wasPublished: true });
    expect(await canViewerViewFile(marlene, await fileOf(handoverId))).toBe(false);
    expect((await db.activity.findFirstOrThrow({ where: { orderId: main.orderId, linkUrl: `/api/dateien/${handoverId}` } })).visibility).toBe("INTERNAL");
  });

  it("nach dem Löschen der neuesten Fassung gilt die vorherige; die Zählung bleibt stabil", async () => {
    await deleteFile({ orderId: main.orderId, fileId: versions[3] }, jonas(), { mayManage: true });
    const page = await loadFilesPage(main.orderId, ALL, { withConfirmation: false });
    const doc = page.docs.find((d) => d.current.id === versions[2]);
    expect(doc?.versionNo).toBe(3);
    expect(doc?.versions.map((v) => v.no)).toEqual([3, 2, 1]);
    // Eine weitere Fassung bekommt die nächste freie Nummer, nicht die der gelöschten.
    const fresh = await upload("staff", "startseite-v5.png");
    expect((await addFileVersion({ orderId: main.orderId, fileId: versions[2], newFileId: fresh.id }, lea())).versionNo).toBe(5);
  });

  it("Material: ohne Datei ist nichts eingegangen; Geprüftes bleibt in der Akte", async () => {
    const material = await db.materialRequest.findFirstOrThrow({ where: { orderId: main.orderId, status: "REQUESTED", blockers: { some: {} } }, orderBy: { sortOrder: "asc" } });
    const file = await upload("staff", "logo.png", { category: "MATERIAL" });
    await receiveMaterial({ materialRequestId: material.id, fileIds: [file.id] }, lea());
    expect((await db.materialRequest.findUniqueOrThrow({ where: { id: material.id } })).status).toBe("RECEIVED");

    // Material führt keine Versionen, bleibt bei seiner Anforderung und geht nicht über die Ablage zum Kunden.
    const extra = await upload("staff", "logo-2.png");
    await expect(addFileVersion({ orderId: main.orderId, fileId: file.id, newFileId: extra.id }, lea())).rejects.toThrow(/Material führt keine Versionen/);
    await expect(updateFile({ orderId: main.orderId, fileId: file.id, name: "logo.png", category: "DESIGN" }, lea())).rejects.toThrow(/bleibt bei seiner Anforderung/);
    const page = await loadFilesPage(main.orderId, { ...ALL, selectedId: file.id }, { withConfirmation: false });
    expect(page.selected?.kind).toBe("material");
    expect(page.selected?.current.materialRequest?.id).toBe(material.id);

    // Die einzige Datei gelöscht: Die Anforderung steht wieder beim Kunden.
    await deleteFile({ orderId: main.orderId, fileId: file.id }, lea(), { mayManage: false });
    const reopened = await db.materialRequest.findUniqueOrThrow({ where: { id: material.id } });
    expect(reopened).toMatchObject({ status: "REQUESTED", receivedAt: null });
    const waiting = (await openBlockers(db, { orderId: main.orderId })).filter((b) => b.targetId === material.id);
    expect(waiting.length).toBeGreaterThan(0);
    expect(waiting.every((b) => b.waitingOn === "CLIENT")).toBe(true);

    // Geprüftes Material gehört zur Akte.
    const again = await upload("staff", "logo-final.png", { category: "MATERIAL" });
    await receiveMaterial({ materialRequestId: material.id, fileIds: [again.id] }, lea());
    await checkMaterial({ materialRequestId: material.id, result: "CHECKED" }, lea());
    await expect(deleteFile({ orderId: main.orderId, fileId: again.id }, jonas(), { mayManage: true })).rejects.toThrow(/ist geprüft/);
    expect((await fileOf(again.id)).deletedAt).toBeNull();
  });
});
