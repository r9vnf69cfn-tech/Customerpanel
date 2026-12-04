import { strFromU8, unzipSync } from "fflate";
import { beforeAll, describe, expect, it } from "vitest";
import { ActionError } from "@/lib/errors";
import { canUserViewFile } from "@/lib/files";
import type { RoleKey } from "@/lib/permissions";
import type { SessionUser } from "@/lib/session";
import { storedFileExists, storeFile } from "@/lib/storage";
import { logActivity } from "@/server/activity";
import { archiveCompany } from "@/server/customers";
import { buildCustomerExport, createCustomerExport, customerExportLog, discardExportFile } from "@/server/data-export";
import {
  archiveOrder,
  completeCustomerOffboarding,
  completeStaffOffboarding,
  customerOffboardingCheck,
  handOverWork,
  loadRetention,
  restoreArchivedCompany,
  restoreOrder,
  retentionPreview,
  revokeCustomerPortalAccess,
  runRetention,
  saveRetention,
  staffOffboardingCheck,
  startCustomerOffboarding,
} from "@/server/retention";
import type { BaseData } from "../prisma/seed/base";
import { createCustomer, SECOND_CUSTOMER, type Customer } from "../prisma/seed/scenario";
import { actor, db, freshBase, mainOrder, type MainOrder } from "./helpers";

// Daten und Betrieb: Kundenexport, Archiv, Aufbewahrung, Offboarding.

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

let base: BaseData;
let main: MainOrder;
let other: Customer;

function sessionUser(slot: keyof BaseData["users"], role: RoleKey): SessionUser {
  const u = base.users[slot];
  return { id: u.id, name: u.name, email: u.email, role, title: null, extraPermissions: [], deniedPermissions: [], twoFactorEnabled: false, contactId: null, companyId: null, uiPrefs: {} };
}

async function rejected(run: () => Promise<unknown>): Promise<ActionError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof ActionError) return error;
    throw error;
  }
  throw new Error("Erwartet wurde eine Ablehnung.");
}

const owner = () => actor(base.users.owner);

beforeAll(async () => {
  base = await freshBase();
  main = await mainOrder(base);
  other = await createCustomer({ ...SECOND_CUSTOMER, accountManagerId: base.users.lead.id });
});

describe("Kundenexport", () => {
  it("enthält nur Daten des gewählten Kunden und ohne Freigabe nichts Internes", async () => {
    const mine = main.customer.company;
    await storeFile({ name: "logo-freigegeben.png", type: "image/png", buffer: PNG, category: "DESIGN", visibility: "CLIENT", companyId: mine.id, orderId: main.orderId, uploaderLabel: "Test" });
    await storeFile({ name: "interne-skizze.png", type: "image/png", buffer: PNG, category: "DESIGN", visibility: "INTERNAL", companyId: mine.id, orderId: main.orderId, uploaderLabel: "Test" });
    await storeFile({ name: "fremdes-logo.png", type: "image/png", buffer: PNG, category: "DESIGN", visibility: "CLIENT", companyId: other.company.id, uploaderLabel: "Test" });
    await logActivity({ type: "NOTE", title: "Interne Einschätzung GEHEIMNOTIZ", companyId: mine.id, orderId: main.orderId, authorLabel: "Test" });
    await logActivity({ type: "NOTE", title: "Abstimmung zum Starttermin", companyId: mine.id, orderId: main.orderId, authorLabel: "Test", clientVisible: true });
    await logActivity({ type: "NOTE", title: "Notiz beim anderen Kunden FREMDNOTIZ", companyId: other.company.id, authorLabel: "Test", clientVisible: true });

    const built = await buildCustomerExport(db, mine.id);
    const files = unzipSync(built.zip);
    const names = Object.keys(files);
    expect(names.length).toBeGreaterThan(10);
    // Alles liegt in einem Ordner mit der Kundennummer.
    expect(names.every((n) => n.startsWith(`${mine.number}_`))).toBe(true);
    const text = names.filter((n) => /\.(csv|json|txt)$/.test(n)).map((n) => strFromU8(files[n])).join("\n");
    expect(text).toContain(mine.name);
    expect(text).toContain("Abstimmung zum Starttermin");
    // Nichts vom anderen Kunden.
    expect(text).not.toContain(other.company.name);
    expect(text).not.toContain("FREMDNOTIZ");
    expect(text).not.toContain(other.contacts.owner.email ?? "kein-treffer");
    expect(names.some((n) => n.includes("fremdes-logo"))).toBe(false);
    // Ohne „intern“: keine internen Notizen und Dateien, nie Kostensätze.
    expect(text).not.toContain("GEHEIMNOTIZ");
    expect(names.some((n) => n.includes("interne-skizze"))).toBe(false);
    expect(names.some((n) => n.endsWith("logo-freigegeben.png"))).toBe(true);
    expect(text).not.toMatch(/costRate|Kostensatz[^e]|passwor[dt]"|tokenHash/i);
    expect(built.summary.counts.orders).toBe(1);

    const json = JSON.parse(strFromU8(files[names.find((n) => n.endsWith("daten.json"))!]));
    expect(json.kunde.nummer).toBe(mine.number);
    expect(json.auftraege).toHaveLength(1);
    expect(json.auftraege[0].leistungen.length).toBeGreaterThan(0);
    expect(json.kontakte.length).toBe(Object.keys(main.customer.contacts).length);

    const internal = await buildCustomerExport(db, mine.id, { internal: true });
    const internalFiles = unzipSync(internal.zip);
    const internalText = Object.keys(internalFiles).filter((n) => n.endsWith(".csv")).map((n) => strFromU8(internalFiles[n])).join("\n");
    expect(internalText).toContain("GEHEIMNOTIZ");
    expect(internalText).not.toContain("FREMDNOTIZ");
    expect(Object.keys(internalFiles).some((n) => n.includes("interne-skizze"))).toBe(true);

    const withoutFiles = await buildCustomerExport(db, mine.id, { files: false });
    expect(Object.keys(unzipSync(withoutFiles.zip)).some((n) => n.endsWith(".png"))).toBe(false);
  });

  it("legt die Datei nur für die exportierende Person ab und protokolliert den Export", async () => {
    const { file, summary } = await createCustomerExport({ companyId: main.customer.company.id }, actor(base.users.accounting));
    expect(file).toMatchObject({ category: "EXPORT", visibility: "INTERNAL", uploadedByUserId: base.users.accounting.id, companyId: null });
    expect(summary.companyId).toBe(main.customer.company.id);
    expect(await canUserViewFile(sessionUser("accounting", "ACCOUNTING"), file)).toBe(true);
    // Auch die Inhaberin kann die Datei einer anderen Person nicht abrufen.
    expect(await canUserViewFile(sessionUser("owner", "OWNER"), file)).toBe(false);
    expect(await canUserViewFile(sessionUser("staff", "STAFF"), file)).toBe(false);

    const log = await customerExportLog(db, { companyId: main.customer.company.id });
    expect(log[0]).toMatchObject({ fileId: file.id, actorUserId: base.users.accounting.id, companyName: main.customer.company.name, internal: false, fileAvailable: true });
    expect(await customerExportLog(db, { companyId: other.company.id })).toHaveLength(0);
    const entry = await db.auditLog.findFirstOrThrow({ where: { action: "export.customer", entityId: file.id } });
    expect(entry.companyId).toBe(main.customer.company.id);
    expect(JSON.stringify(entry)).not.toMatch(/password|secret/i);

    // Nur die eigene Datei lässt sich löschen; der Protokolleintrag bleibt.
    expect((await rejected(() => discardExportFile(file.id, owner()))).message).toContain("anderen Person");
    expect(await discardExportFile(file.id, actor(base.users.accounting))).toEqual({ changed: true });
    expect(await storedFileExists(file.storageKey)).toBe(false);
    expect((await customerExportLog(db, { companyId: main.customer.company.id }))[0].fileAvailable).toBe(false);
  });
});

describe("Aufbewahrung", () => {
  it("speichert Fristen in ihren Grenzen und lässt andere Angaben im Feld unberührt", async () => {
    await db.agencySettings.update({ where: { id: "agency" }, data: { retention: { security: { invitationDays: 9 } } } });
    expect((await rejected(() => saveRetention({ documentYears: 5, projectFileYears: 3, leadMonths: 24, outboxDays: 180, exportDays: 30 }, owner()))).fieldErrors).toHaveProperty("documentYears");
    expect(await saveRetention({ documentYears: 10, projectFileYears: 2, leadMonths: 12, outboxDays: 90, exportDays: 14 }, owner())).toEqual({ changed: true });
    expect(await saveRetention({ documentYears: 10, projectFileYears: 2, leadMonths: 12, outboxDays: 90, exportDays: 14 }, owner())).toEqual({ changed: false });
    expect(await loadRetention()).toMatchObject({ projectFileYears: 2, leadMonths: 12, outboxDays: 90, exportDays: 14 });
    const row = await db.agencySettings.findUniqueOrThrow({ where: { id: "agency" } });
    expect((row.retention as { security: { invitationDays: number } }).security.invitationDays).toBe(9);
    expect(await db.auditLog.count({ where: { action: "retention.updated" } })).toBe(1);
  });

  it("zeigt in der Vorschau, was fällig ist, und löscht erst mit bestätigtem Lauf – Belege nie", async () => {
    // Ein stornierter Altauftrag mit Projektdatei, einer vorgelegten Fassung bleibt außen vor.
    const company = other.company;
    const order = await db.order.create({ data: { number: "AU-ALT-1", title: "Altauftrag", companyId: company.id, status: "CANCELLED" } });
    await db.$executeRaw`UPDATE "Order" SET "updatedAt" = now() - interval '5 years' WHERE "id" = ${order.id}`;
    const oldFile = await storeFile({ name: "altes-material.png", type: "image/png", buffer: PNG, category: "MATERIAL", companyId: company.id, orderId: order.id });
    const receipt = await storeFile({ name: "RE-ALT.pdf", type: "application/pdf", buffer: Buffer.from("%PDF-1.4 alt"), category: "INVOICE_PDF", companyId: company.id, orderId: order.id, trusted: true });
    const runningFile = await storeFile({ name: "laufend.png", type: "image/png", buffer: PNG, category: "MATERIAL", companyId: main.customer.company.id, orderId: main.orderId });
    const stage = await db.pipelineStage.findFirstOrThrow();
    const lead = await db.lead.create({ data: { companyName: "Bäckerei Alt", contactName: "Erika Alt", email: "erika@baeckerei-alt.example", phone: "0221 000", message: "Bitte Angebot", stageId: stage.id, status: "LOST", closedAt: new Date(Date.now() - 3 * 365 * 86400000) } });
    const freshLead = await db.lead.create({ data: { companyName: "Bäckerei Neu", contactName: "Nora Neu", email: "nora@baeckerei-neu.example", stageId: stage.id, status: "LOST", closedAt: new Date() } });
    await db.outboxMessage.create({ data: { toEmail: "alt@kunde.example", subject: "Alt", bodyText: "…", status: "SENT", createdAt: new Date(Date.now() - 400 * 86400000) } });
    const invoicesBefore = await db.invoice.count();

    const preview = await retentionPreview(db);
    const count = (key: string) => preview.rules.find((r) => r.key === key)!.count;
    expect(count("files")).toBe(1);
    expect(count("leads")).toBe(1);
    expect(count("outbox")).toBe(1);
    expect(preview.rules.find((r) => r.key === "files")!.samples[0]).toContain("altes-material.png");
    // Die Vorschau ändert nichts.
    expect((await db.fileAsset.findUniqueOrThrow({ where: { id: oldFile.id } })).deletedAt).toBeNull();

    // Abweichende Zahlen: nichts geschieht.
    expect((await rejected(() => runRetention({ rules: ["files"], expected: { files: 7 } }, owner()))).message).toContain("nicht mehr aktuell");
    expect((await rejected(() => runRetention({ rules: [], expected: {} }, owner()))).message).toContain("mindestens eine Regel");
    expect(await storedFileExists(oldFile.storageKey)).toBe(true);

    const result = await runRetention({ rules: ["files", "leads", "outbox"], expected: { files: 1, leads: 1, outbox: 1 } }, owner());
    expect(result.counts).toMatchObject({ files: 1, leads: 1, outbox: 1, customers: 0 });
    expect((await db.fileAsset.findUniqueOrThrow({ where: { id: oldFile.id } })).deletedAt).not.toBeNull();
    expect(await storedFileExists(oldFile.storageKey)).toBe(false);
    // Beleg und Datei eines laufenden Auftrags bleiben.
    expect(await storedFileExists(receipt.storageKey)).toBe(true);
    expect(await storedFileExists(runningFile.storageKey)).toBe(true);
    expect(await db.invoice.count()).toBe(invoicesBefore);
    expect(await db.lead.findUniqueOrThrow({ where: { id: lead.id } })).toMatchObject({ contactName: "", email: null, phone: null, message: null });
    expect((await db.lead.findUniqueOrThrow({ where: { id: freshLead.id } })).email).toBe("nora@baeckerei-neu.example");
    expect(await db.outboxMessage.count({ where: { subject: "Alt" } })).toBe(0);
    const run = await db.auditLog.findFirstOrThrow({ where: { action: "retention.run" } });
    expect(run.actorUserId).toBe(base.users.owner.id);

    // Ein zweiter Lauf findet nichts mehr.
    const again = await retentionPreview(db);
    expect(again.rules.map((r) => r.count)).toEqual([0, 0, 0, 0, 0]);
  });
});

describe("Archiv", () => {
  it("blendet Aufträge und Kunden aus, ohne etwas zu löschen", async () => {
    const order = await db.order.findFirstOrThrow({ where: { number: "AU-ALT-1" } });
    expect((await rejected(() => archiveOrder(main.orderId, owner()))).message).toContain("läuft noch");
    const tasksBefore = await db.task.count();
    const filesBefore = await db.fileAsset.count();
    expect(await archiveOrder(order.id, owner())).toEqual({ changed: true });
    expect(await archiveOrder(order.id, owner())).toEqual({ changed: false });
    expect((await db.order.findUniqueOrThrow({ where: { id: order.id } })).archivedAt).not.toBeNull();
    // Die Arbeitsliste (archivedAt: null) zeigt ihn nicht mehr, die Daten sind vollständig da.
    expect(await db.order.count({ where: { archivedAt: null, id: order.id } })).toBe(0);
    expect(await db.task.count()).toBe(tasksBefore);
    expect(await db.fileAsset.count()).toBe(filesBefore);
    expect(await db.auditLog.count({ where: { action: "order.archived", orderId: order.id } })).toBe(1);
    expect(await restoreOrder(order.id, owner())).toEqual({ changed: true });
    expect((await db.order.findUniqueOrThrow({ where: { id: order.id } })).archivedAt).toBeNull();
  });
});

describe("Offboarding", () => {
  it("führt einen Kunden durch die Prüfliste und entzieht die Zugänge", async () => {
    const companyId = other.company.id;
    const contactIds = Object.values(other.contacts).map((c) => c.id);
    const portalUsers = await db.user.findMany({ where: { contactId: { in: contactIds } } });
    expect(portalUsers.length).toBeGreaterThan(0);
    expect(portalUsers.every((u) => u.active)).toBe(true);
    await db.session.create({ data: { userId: portalUsers[0].id, token: "offboarding-test", expiresAt: new Date(Date.now() + 86400000) } });

    let check = await customerOffboardingCheck(db, companyId);
    expect(check.portalAccess.length).toBe(portalUsers.length);
    expect(check.lastExport).toBeNull();
    expect((await rejected(() => completeCustomerOffboarding({ companyId }, owner()))).message).toContain("Beginnen Sie zuerst");

    expect(await startCustomerOffboarding(companyId, owner())).toEqual({ changed: true });
    expect(await startCustomerOffboarding(companyId, owner())).toEqual({ changed: false });
    expect((await rejected(() => completeCustomerOffboarding({ companyId }, owner()))).message).toContain("Portalzugänge");

    const revoked = await revokeCustomerPortalAccess(companyId, owner());
    expect(revoked.locked).toBe(portalUsers.length);
    expect(await db.user.count({ where: { contactId: { in: contactIds }, active: true } })).toBe(0);
    expect(await db.session.count({ where: { userId: { in: portalUsers.map((u) => u.id) } } })).toBe(0);
    // Zugänge des anderen Kunden bleiben unberührt.
    expect(await db.user.count({ where: { contactId: { in: Object.values(main.customer.contacts).map((c) => c.id) }, active: true } })).toBeGreaterThan(0);
    expect(await revokeCustomerPortalAccess(companyId, owner())).toEqual({ locked: 0, invitations: 0 });

    expect((await rejected(() => completeCustomerOffboarding({ companyId }, owner()))).message).toContain("Kundenexport");
    await createCustomerExport({ companyId }, owner());
    check = await customerOffboardingCheck(db, companyId);
    expect(check.blocking).toEqual([]);

    const now = new Date(Date.UTC(2026, 11, 4, 10));
    const done = await completeCustomerOffboarding({ companyId }, owner(), now);
    expect(done.changed).toBe(true);
    // Zehn Jahre ab Schluss des Kalenderjahres.
    expect(done.deleteAfter?.toISOString().slice(0, 10)).toBe("2037-01-01");
    const company = await db.company.findUniqueOrThrow({ where: { id: companyId } });
    expect(company.archivedAt).not.toBeNull();
    expect(company.status).toBe("ARCHIVED");
    expect(await db.contact.count({ where: { companyId } })).toBe(contactIds.length);
    expect(await db.auditLog.count({ where: { action: "company.offboarded", companyId } })).toBe(1);

    // Vor Ablauf ist nichts fällig; danach anonymisiert erst ein bestätigter Lauf – Belege bleiben.
    expect((await retentionPreview(db, now)).rules.find((r) => r.key === "customers")!.count).toBe(0);
    const later = new Date(Date.UTC(2037, 0, 2));
    const preview = await retentionPreview(db, later);
    expect(preview.rules.find((r) => r.key === "customers")!.count).toBe(1);
    const invoicesBefore = await db.invoice.count();
    const ordersBefore = await db.order.count({ where: { companyId } });
    const expected = Object.fromEntries(preview.rules.map((r) => [r.key, r.count]));
    await runRetention({ rules: ["customers"], expected }, owner(), later);
    const contacts = await db.contact.findMany({ where: { companyId } });
    expect(contacts.every((c) => c.email === null && c.lastName === "Ehemaliger Kontakt" && c.archivedAt)).toBe(true);
    expect((await db.user.findMany({ where: { contactId: { in: contactIds } } })).every((u) => !u.active && u.email.endsWith("@anonym.invalid"))).toBe(true);
    expect(await db.account.count({ where: { userId: { in: portalUsers.map((u) => u.id) } } })).toBe(0);
    expect(await db.invoice.count()).toBe(invoicesBefore);
    expect(await db.order.count({ where: { companyId } })).toBe(ordersBefore);
    expect(await db.auditLog.count({ where: { action: "company.anonymized", companyId } })).toBe(1);
  });

  it("holt einen archivierten Kunden samt Löschdatum zurück", async () => {
    const extra = await createCustomer({ ...SECOND_CUSTOMER, name: "Rückkehrer GmbH", contacts: SECOND_CUSTOMER.contacts.map((c) => ({ ...c, email: c.email ? `r.${c.email}` : c.email })) });
    await archiveCompany(extra.company.id, owner());
    await db.company.update({ where: { id: extra.company.id }, data: { deleteAfter: new Date(Date.UTC(2037, 0, 1)), offboardingAt: new Date() } });
    const restored = await restoreArchivedCompany(extra.company.id, owner());
    expect(restored.archivedAt).toBeNull();
    expect(await db.company.findUniqueOrThrow({ where: { id: extra.company.id } })).toMatchObject({ deleteAfter: null, offboardingAt: null });
  });

  it("übergibt die Arbeit eines Mitarbeitenden und sperrt dann den Zugang", async () => {
    const from = base.users.staff;
    const to = base.users.lead;
    const tasks = await db.task.findMany({ where: { orderId: main.orderId, status: "TODO" }, take: 3 });
    expect(tasks.length).toBe(3);
    await db.task.updateMany({ where: { id: { in: tasks.map((t) => t.id) } }, data: { assigneeId: from.id } });
    const doneTask = await db.task.create({ data: { orderId: main.orderId, title: "Erledigt", status: "DONE", assigneeId: from.id, completedAt: new Date() } });
    await db.order.update({ where: { id: main.orderId }, data: { nextStepOwnerId: from.id } });
    await db.session.create({ data: { userId: from.id, token: "staff-offboarding", expiresAt: new Date(Date.now() + 86400000) } });

    const before = await staffOffboardingCheck(db, from.id);
    expect(before.openTasks).toBeGreaterThanOrEqual(3);
    expect(before.total).toBeGreaterThanOrEqual(4);
    expect((await rejected(() => completeStaffOffboarding({ userId: from.id }, owner()))).message).toContain("Übergeben Sie diese zuerst");
    expect((await rejected(() => handOverWork({ fromUserId: from.id, toUserId: from.id }, owner()))).fieldErrors).toHaveProperty("toUserId");
    expect((await rejected(() => handOverWork({ fromUserId: from.id, toUserId: base.users.freelancer.id }, owner()))).fieldErrors).toHaveProperty("toUserId");

    const counts = await handOverWork({ fromUserId: from.id, toUserId: to.id }, owner());
    expect(counts.tasks).toBe(before.openTasks);
    expect(counts.nextSteps).toBe(1);
    expect(await db.task.count({ where: { id: { in: tasks.map((t) => t.id) }, assigneeId: to.id } })).toBe(3);
    // Erledigtes bleibt bei der Person.
    expect((await db.task.findUniqueOrThrow({ where: { id: doneTask.id } })).assigneeId).toBe(from.id);
    expect((await staffOffboardingCheck(db, from.id)).total).toBe(0);

    expect(await completeStaffOffboarding({ userId: from.id }, owner())).toEqual({ changed: true });
    expect((await db.user.findUniqueOrThrow({ where: { id: from.id } })).active).toBe(false);
    expect(await db.session.count({ where: { userId: from.id } })).toBe(0);
    expect(await db.auditLog.count({ where: { action: { in: ["user.work_handed_over", "user.deactivated"] }, entityId: from.id } })).toBe(2);
  });
});
