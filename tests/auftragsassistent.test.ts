import { beforeAll, describe, expect, it } from "vitest";
import { addDays, isoDay, today } from "@/lib/dates";
import { createManualOrder, paymentPlanFromChoice, previewManualOrder, setOrderMember, type ManualOrderInput } from "@/server/order-admin";
import type { OrderPlan } from "@/server/orders";
import type { BaseData } from "../prisma/seed/base";
import { MAIN_CUSTOMER, SECOND_CUSTOMER, createCustomer, type Customer } from "../prisma/seed/scenario";
import { actor, db, freshBase } from "./helpers";

// Auftragsassistent: Vorschau und Anlage eines Auftrags ohne Angebot – Website mit Google Ads.
// Die Vorschau speichert nichts; die Anlage erzeugt genau die Teile, die die Vorschau zeigt.

let base: BaseData;
let customer: Customer;
let other: Customer;
let input: ManualOrderInput;
let plan: OrderPlan;
let orderId: string;

const jonas = () => actor(base.users.lead);

beforeAll(async () => {
  base = await freshBase();
  customer = await createCustomer({ ...MAIN_CUSTOMER, accountManagerId: base.users.lead.id });
  other = await createCustomer({ ...SECOND_CUSTOMER, accountManagerId: base.users.lead.id });
  input = {
    companyId: customer.company.id,
    title: "Neue Website und Google Ads",
    startDate: today(),
    leadUserId: base.users.lead.id,
    items: [{ serviceId: base.services["website"].id }, { serviceId: base.services["google-ads-care"].id }, { serviceId: base.services["google-ads-budget"].id }],
  };
});

describe("Auftragsassistent – Vorschau", () => {
  it("zeigt Leistungen, Meilensteine und Aufgaben aus den veröffentlichten Vorlagen, ohne zu speichern", async () => {
    plan = await previewManualOrder(db, input);
    expect(plan.kind).toBe("COMBINED");
    const website = plan.items.find((i) => i.serviceId === base.services["website"].id)!;
    expect(website).toMatchObject({ netCents: 480000, includedRevisions: 2, billing: "ONE_TIME" });
    expect(website.deliverables2).toHaveLength(6);
    expect(website.templateVersionId).toBeTruthy();
    expect(website.templateVersionNo).toBeGreaterThanOrEqual(1);
    expect(website.milestones.map((m) => m.title)).toContain("Launch");
    expect(website.tasks.length).toBeGreaterThan(5);
    expect(website.tasks.every((t) => isoDay(t.dueDate) >= isoDay(input.startDate))).toBe(true);
    const ads = plan.items.find((i) => i.serviceId === base.services["google-ads-care"].id)!;
    expect(ads).toMatchObject({ netCents: 65000, billing: "MONTHLY" });
    expect(ads.templateVersionId).toBeTruthy();
    expect(ads.tasks.length).toBeGreaterThan(0);
    expect(plan.targetDate).not.toBeNull();
    expect(await db.order.count()).toBe(0);
    expect(await db.task.count()).toBe(0);
  });

  it("stellt gemeinsame Fragen nur einmal und fordert Material und Zugänge je einmal an", () => {
    const questions = plan.briefing.sections.flatMap((s) => s.questions);
    expect(plan.briefing.questionCount).toBe(questions.length);
    expect(new Set(questions.map((q) => q.key)).size).toBe(questions.length);
    const facts = questions.map((q) => q.factKey).filter((k): k is string => !!k);
    expect(new Set(facts).size).toBe(facts.length);
    const shared = questions.filter((q) => q.sources.length > 1);
    expect(shared.length).toBeGreaterThan(0);
    expect(plan.briefing.sharedCount).toBe(shared.length);
    expect(shared.every((q) => q.sources.includes("Website mit sechs Unterseiten") && q.sources.includes("Google Ads Betreuung"))).toBe(true);
    expect(plan.materials.length).toBeGreaterThan(0);
    expect(new Set(plan.materials.map((m) => m.uid)).size).toBe(plan.materials.length);
    expect(plan.access.length).toBeGreaterThan(1);
    expect(new Set(plan.access.map((a) => a.kind)).size).toBe(plan.access.length);
    expect(plan.access.every((a) => a.existingId === null)).toBe(true);
  });

  it("plant Anzahlung, Schlussrechnung und Vertrag – das Werbebudget bleibt außen vor", () => {
    expect(plan.billables.map((b) => [b.trigger, b.netCents])).toEqual([
      ["ORDER_START", 144000],
      ["COMPLETION", 336000],
    ]);
    expect(plan.contracts).toHaveLength(1);
    expect(plan.contracts[0]).toMatchObject({ title: "Google Ads Betreuung", basePriceCents: 65000 });
    expect(plan.mediaBudgets).toHaveLength(1);
    expect(plan.mediaBudgets[0]).toMatchObject({ monthlyCents: 200000, payer: "CLIENT_DIRECT" });
    expect(plan.billables.some((b) => b.itemRef === plan.mediaBudgets[0].itemRef)).toBe(false);
  });

  it("rechnet mit Menge, abweichendem Preis und gewähltem Zahlungsplan", async () => {
    const pages = await previewManualOrder(db, { ...input, items: [{ serviceId: base.services["website-extra-page"].id, quantityMilli: 3000 }] });
    expect(pages.kind).toBe("PROJECT");
    expect(pages.items[0].netCents).toBe(144000);
    const cheaper = await previewManualOrder(db, { ...input, items: [{ serviceId: base.services["website-extra-page"].id, quantityMilli: 3000, unitPriceCents: 45000 }] });
    expect(cheaper.items[0].netCents).toBe(135000);

    const half = await previewManualOrder(db, { ...input, paymentPlan: paymentPlanFromChoice("anzahlung", 50) });
    expect(half.billables.map((b) => [b.title.split(" – ")[0], b.netCents])).toEqual([
      ["Anzahlung 50 %", 240000],
      ["Schlussrechnung", 240000],
    ]);
    const atEnd = await previewManualOrder(db, { ...input, paymentPlan: paymentPlanFromChoice("abschluss", 30) });
    expect(atEnd.billables.map((b) => [b.trigger, b.netCents])).toEqual([["COMPLETION", 480000]]);
    expect(paymentPlanFromChoice("vorgabe", 30)).toEqual([]);
    expect(() => paymentPlanFromChoice("anzahlung", 0)).toThrow(/zwischen 1 und 99/);
    expect(() => paymentPlanFromChoice("anzahlung", 100)).toThrow(/zwischen 1 und 99/);
  });
});

describe("Auftragsassistent – Anlage", () => {
  it("lehnt unvollständige oder fremde Angaben ab und legt dabei nichts an", async () => {
    await expect(createManualOrder({ ...input, title: "   " }, jonas())).rejects.toThrow(/Titel/);
    await expect(createManualOrder({ ...input, items: [] }, jonas())).rejects.toThrow(/mindestens eine Leistung/);
    await expect(createManualOrder({ ...input, primaryContactId: other.contacts.owner.id }, jonas())).rejects.toThrow(/gehört nicht zum Kunden/);
    await expect(createManualOrder({ ...input, leadUserId: base.users.freelancer.id }, jonas())).rejects.toThrow(/Verantwortlich/);
    await expect(createManualOrder({ ...input, paymentPlan: [{ label: "Anzahlung", percentBp: 4000, trigger: "ORDER_START" }] }, jonas())).rejects.toThrow(/statt 100 %/);
    await expect(createManualOrder({ ...input, items: [{ serviceId: "gibt-es-nicht" }] }, jonas())).rejects.toThrow(/nicht mehr im Katalog/);
    expect(await db.order.count()).toBe(0);
  });

  it("legt die Akte mit genau den Teilen der Vorschau an", async () => {
    const created = await createManualOrder({ ...input, primaryContactId: customer.contacts.owner.id }, jonas());
    orderId = created.id;
    const order = await db.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: true, contacts: true } });
    expect(order).toMatchObject({ status: "ACTIVE", kind: "COMBINED", title: "Neue Website und Google Ads", leadUserId: base.users.lead.id, companyId: customer.company.id });
    expect(isoDay(order.startDate)).toBe(isoDay(today()));
    expect(order.items).toHaveLength(3);
    expect(order.contacts.some((c) => c.contactId === customer.contacts.owner.id && c.portalAccess)).toBe(true);

    expect(await db.task.count({ where: { orderId } })).toBe(plan.items.reduce((sum, i) => sum + i.tasks.length, 0));
    expect(await db.milestone.count({ where: { orderId } })).toBe(plan.items.reduce((sum, i) => sum + i.milestones.length, 0));
    expect(await db.sitePage.count({ where: { orderItem: { orderId } } })).toBe(6);
    expect(await db.materialRequest.count({ where: { orderId } })).toBe(plan.materials.length);
    expect(await db.accessGrant.count({ where: { orderId } })).toBe(plan.access.length);
    const briefings = await db.briefing.findMany({ where: { orderId } });
    expect(briefings).toHaveLength(1);

    const billables = await db.billableItem.findMany({ where: { orderId }, orderBy: { netCents: "asc" } });
    expect(billables.map((b) => b.netCents)).toEqual([144000, 336000]);
    expect(billables.some((b) => b.costKind === "MEDIA_BUDGET")).toBe(false);
    const contracts = await db.contract.findMany({ where: { orderId } });
    expect(contracts).toHaveLength(1);
    expect(contracts[0].basePriceCents).toBe(65000);
    expect(await db.invoice.count({ where: { orderId } })).toBe(0);
    expect(await db.auditLog.count({ where: { orderId, action: "order.created" } })).toBe(1);
  });

  it("merkt sich die Fassung der verwendeten Vorlagen", async () => {
    const items = await db.orderItem.findMany({ where: { orderId }, include: { templateVersion: { include: { template: true } } } });
    const website = items.find((i) => i.serviceId === base.services["website"].id)!;
    const planned = plan.items.find((i) => i.serviceId === base.services["website"].id)!;
    expect(website.templateVersionId).toBe(planned.templateVersionId);
    expect(website.templateVersion?.status).toBe("PUBLISHED");
    expect(website.includedRevisions).toBe(2);
    const ads = items.find((i) => i.serviceId === base.services["google-ads-care"].id)!;
    expect(ads.templateVersionId).toBeTruthy();
    expect(ads.templateVersionId).not.toBe(website.templateVersionId);
  });

  it("erkennt beim nächsten Auftrag vorhandene Zugänge des Kunden wieder", async () => {
    const grant = await db.accessGrant.findFirstOrThrow({ where: { orderId } });
    await db.accessGrant.update({ where: { id: grant.id }, data: { status: "ACTIVE" } });
    const next = await previewManualOrder(db, { ...input, items: [{ serviceId: base.services["website"].id }] });
    const reused = next.access.find((a) => a.kind === grant.kind);
    if (reused) expect(reused.existingId).toBe(grant.id);
    // Für einen anderen Kunden gilt der Zugang nicht
    const foreign = await previewManualOrder(db, { ...input, companyId: other.company.id, items: [{ serviceId: base.services["website"].id }] });
    expect(foreign.access.every((a) => a.existingId === null)).toBe(true);
  });

  it("lässt einen Auftrag mit späterem Start in Vorbereitung", async () => {
    const later = await createManualOrder({ ...input, companyId: other.company.id, title: "Meta Ads Kampagnenstart", startDate: addDays(today(), 14), items: [{ serviceId: base.services["meta-ads-start"].id }] }, jonas());
    const order = await db.order.findUniqueOrThrow({ where: { id: later.id } });
    expect(order).toMatchObject({ status: "PREPARING", kind: "PROJECT" });
    expect(await db.orderItem.count({ where: { orderId: later.id, status: "IN_PROGRESS" } })).toBe(0);

    // Freie Mitarbeitende arbeiten in genau einem Auftrag
    await setOrderMember({ orderId, userId: base.users.freelancer.id, role: "Entwicklung" }, jonas());
    await expect(setOrderMember({ orderId: later.id, userId: base.users.freelancer.id, role: "Entwicklung" }, jonas())).rejects.toThrow(/genau einen Auftrag/);
    expect(await db.orderMember.count({ where: { userId: base.users.freelancer.id } })).toBe(1);
  });
});
