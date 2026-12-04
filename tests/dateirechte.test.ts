import { beforeAll, describe, expect, it } from "vitest";
import type { PortalViewer } from "@/lib/access";
import { canUserViewFile, canViewerViewFile } from "@/lib/files";
import type { RoleKey } from "@/lib/permissions";
import type { SessionUser } from "@/lib/session";
import { storeFile } from "@/lib/storage";
import { ensureOrderConfirmation } from "@/server/order-docs";
import type { BaseData } from "../prisma/seed/base";
import { createCustomer, SECOND_CUSTOMER, type Customer } from "../prisma/seed/scenario";
import { actor, db, freshBase, mainOrder, type MainOrder } from "./helpers";

// Wer darf welche Datei öffnen? Dieselbe Prüfung gilt für Vorschau und Download.

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

let base: BaseData;
let main: MainOrder;
let other: Customer;

function viewerOf(customer: Customer, slot: string): PortalViewer {
  const c = customer.contacts[slot];
  return { contactId: c.id, companyId: customer.company.id, name: `${c.firstName} ${c.lastName}`, email: c.email ?? "", preview: false };
}

function sessionUser(slot: keyof BaseData["users"], role: RoleKey): SessionUser {
  const u = base.users[slot];
  return { id: u.id, name: u.name, email: u.email, role, title: null, extraPermissions: [], deniedPermissions: [], twoFactorEnabled: false, contactId: null, companyId: null, uiPrefs: {} };
}

beforeAll(async () => {
  base = await freshBase();
  main = await mainOrder(base);
  other = await createCustomer({ ...SECOND_CUSTOMER, accountManagerId: base.users.lead.id });
});

describe("Dateirechte", () => {
  it("zeigt die Auftragsbestätigung im Portal nur Kontakten mit Budget- oder Rechnungsbefugnis", async () => {
    const { file } = await ensureOrderConfirmation(main.orderId, actor(base.users.lead));
    expect(file).toMatchObject({ category: "ORDER_CONFIRMATION", visibility: "CLIENT" });
    const rights = await db.orderContact.findMany({ where: { orderId: main.orderId }, select: { contactId: true, canApproveBudget: true, receivesInvoices: true } });
    const of = (slot: string) => rights.find((r) => r.contactId === main.customer.contacts[slot].id);
    // Ausgangslage der Demodaten: Geschäftsführung entscheidet über Budget, Buchhaltung erhält Rechnungen, Marketing liefert zu.
    expect(of("owner")?.canApproveBudget).toBe(true);
    expect(of("accounting")?.receivesInvoices).toBe(true);
    expect(of("marketing")).toMatchObject({ canApproveBudget: false, receivesInvoices: false });

    expect(await canViewerViewFile(viewerOf(main.customer, "owner"), file)).toBe(true);
    expect(await canViewerViewFile(viewerOf(main.customer, "accounting"), file)).toBe(true);
    expect(await canViewerViewFile(viewerOf(main.customer, "marketing"), file)).toBe(false);
    expect(await canViewerViewFile(viewerOf(other, "owner"), file)).toBe(false);

    // Wird die Befugnis entzogen, endet auch der Zugriff auf das Dokument.
    await db.orderContact.updateMany({ where: { orderId: main.orderId, contactId: main.customer.contacts.accounting.id }, data: { receivesInvoices: false } });
    expect(await canViewerViewFile(viewerOf(main.customer, "accounting"), file)).toBe(false);
    await db.orderContact.updateMany({ where: { orderId: main.orderId, contactId: main.customer.contacts.accounting.id }, data: { receivesInvoices: true } });
  });

  it("zeigt die Auftragsbestätigung intern nur mit Finanz- oder Vertriebsrecht", async () => {
    const file = await db.fileAsset.findFirstOrThrow({ where: { orderId: main.orderId, category: "ORDER_CONFIRMATION" } });
    expect(await canUserViewFile(sessionUser("owner", "OWNER"), file)).toBe(true);
    expect(await canUserViewFile(sessionUser("lead", "PROJECT_LEAD"), file)).toBe(true);
    expect(await canUserViewFile(sessionUser("accounting", "ACCOUNTING"), file)).toBe(true);
    expect(await canUserViewFile(sessionUser("staff", "STAFF"), file)).toBe(false);
    expect(await canUserViewFile(sessionUser("freelancer", "FREELANCER"), file)).toBe(false);
  });

  it("hält interne Arbeitsdateien im Portal zurück, bis sie bewusst veröffentlicht sind", async () => {
    const marlene = viewerOf(main.customer, "owner");
    const tobias = viewerOf(main.customer, "marketing");
    const draft = await storeFile({ name: "entwurf-startseite.png", type: "image/png", buffer: PNG, category: "DESIGN", visibility: "INTERNAL", orderId: main.orderId, companyId: main.customer.company.id, uploadedByUserId: base.users.staff.id, uploaderLabel: "Lea Sommer" });
    expect(await canViewerViewFile(marlene, draft)).toBe(false);
    const published = await db.fileAsset.update({ where: { id: draft.id }, data: { visibility: "CLIENT", publishedAt: new Date() } });
    expect(await canViewerViewFile(marlene, published)).toBe(true);
    expect(await canViewerViewFile(tobias, published)).toBe(true);
    expect(await canViewerViewFile(viewerOf(other, "owner"), published)).toBe(false);

    // Was ein Kontakt selbst hochgeladen hat, sieht er – ein Kollege erst nach der Veröffentlichung.
    const upload = await storeFile({ name: "logo.png", type: "image/png", buffer: PNG, category: "MATERIAL", visibility: "INTERNAL", orderId: main.orderId, companyId: main.customer.company.id, uploadedByContactId: tobias.contactId, uploaderLabel: tobias.name });
    expect(await canViewerViewFile(tobias, upload)).toBe(true);
    expect(await canViewerViewFile(marlene, upload)).toBe(false);

    // Gelöschte Dateien öffnet niemand mehr.
    const deleted = await db.fileAsset.update({ where: { id: published.id }, data: { deletedAt: new Date() } });
    expect(await canViewerViewFile(marlene, deleted)).toBe(false);
    expect(await canUserViewFile(sessionUser("owner", "OWNER"), deleted)).toBe(false);
  });

  it("öffnet intern nur Dateien aus Aufträgen, die jemand sehen darf", async () => {
    const file = await storeFile({ name: "notiz.png", type: "image/png", buffer: PNG, category: "ATTACHMENT", visibility: "INTERNAL", orderId: main.orderId, companyId: main.customer.company.id, uploadedByUserId: base.users.lead.id, uploaderLabel: "Jonas Meier" });
    expect(await canUserViewFile(sessionUser("staff", "STAFF"), file)).toBe(true);
    // Freie Mitarbeitende ohne Zuordnung zum Auftrag sehen nichts; ein Kundenkonto nie über diesen Weg.
    expect(await canUserViewFile(sessionUser("freelancer", "FREELANCER"), file)).toBe(false);
    await db.orderMember.create({ data: { orderId: main.orderId, userId: base.users.freelancer.id } });
    expect(await canUserViewFile(sessionUser("freelancer", "FREELANCER"), file)).toBe(true);
    expect(await canUserViewFile({ ...sessionUser("freelancer", "CLIENT"), contactId: main.customer.contacts.owner.id, companyId: main.customer.company.id }, file)).toBe(false);
  });
});
