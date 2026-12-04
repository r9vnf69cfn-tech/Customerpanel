import { beforeAll, describe, expect, it } from "vitest";
import { addDays, isoDay, today } from "@/lib/dates";
import { ConflictError } from "@/lib/errors";
import {
  addPackageItem,
  archiveService,
  createPackage,
  createService,
  duplicatePackage,
  duplicateService,
  movePackageItem,
  restoreService,
  setServiceDeliverables,
  setServicePaymentPlan,
  updateService,
  type ServiceMaster,
} from "@/server/catalog";
import {
  applyPriceListUpdate,
  changeListPrice,
  effectiveTiers,
  endCustomerPrice,
  normalizeTiers,
  parseTiers,
  previewPriceChange,
  previewPriceListUpdate,
  priceForQuantity,
  removeCustomerPrice,
  resolvePrice,
  setCustomerPrice,
  withdrawPlannedPrice,
} from "@/server/pricing";
import { addServiceItem, sendQuote } from "@/server/quotes";
import { parseDeliverables } from "@/server/template-types";
import type { BaseData } from "../prisma/seed/base";
import { createCustomer, draftMainQuote, draftSingleQuote, quoteItems, SECOND_CUSTOMER, staff, type Customer, type DraftQuote } from "../prisma/seed/scenario";
import { actor, db, freshBase, mainOrder, type MainOrder } from "./helpers";

let base: BaseData;
let main: MainOrder;
let second: Customer;
let oldDraft: DraftQuote;
const T = today();

const owner = () => actor(base.users.owner);

beforeAll(async () => {
  base = await freshBase();
  // Bestehender Auftrag des Hauptkunden: Website für 4.800 €.
  main = await mainOrder(base);
  // Älterer offener Entwurf eines zweiten Kunden mit derselben Leistung.
  second = await createCustomer({ ...SECOND_CUSTOMER, accountManagerId: base.users.lead.id });
  oldDraft = await draftMainQuote(base, second, { title: "Website für die Rösterei" });
  await db.quoteVersion.update({ where: { id: oldDraft.versionId }, data: { priceDate: addDays(T, -21) } });
});

describe("Abnahme 2 – Website-Listenpreis von 4.800 € auf 5.400 €", () => {
  it("zeigt vor dem Speichern alten und neuen Preis und die betroffenen Vorgänge – und speichert nichts", async () => {
    const preview = await previewPriceChange(db, { serviceId: base.services["website"].id, validFrom: T, unitPriceCents: 540000 }, T);
    expect(preview.previous?.unitPriceCents).toBe(480000);
    expect(preview.proposed.unitPriceCents).toBe(540000);
    expect(preview.unchanged).toBe(false);
    expect(preview.inPast).toBe(false);
    // Offener Entwurf: könnte bewusst übernehmen.
    expect(preview.drafts).toHaveLength(1);
    expect(preview.drafts[0]).toMatchObject({ company: second.company.name, currentCents: 480000, newCents: 540000, outcome: "LIST" });
    // Laufender Auftrag: behält den vereinbarten Preis.
    expect(preview.orders).toHaveLength(1);
    expect(preview.orders[0]).toMatchObject({ unitPriceCents: 480000 });
    expect(preview.acceptedCount).toBe(1);
    expect(preview.sent).toHaveLength(0);
    expect(preview.contracts).toHaveLength(0);
    expect(await db.priceVersion.count({ where: { serviceId: base.services["website"].id } })).toBe(1);
  });

  it("zählt nur, was der Betrachter nicht im Einzelnen sehen darf", async () => {
    const preview = await previewPriceChange(db, { serviceId: base.services["website"].id, validFrom: T, unitPriceCents: 540000 }, T, { quotes: false, orders: { id: "keiner" }, companies: {} });
    expect(preview.drafts).toHaveLength(0);
    expect(preview.draftsHidden).toBe(1);
    expect(preview.orders).toHaveLength(0);
    expect(preview.ordersHidden).toBe(1);
  });

  it("legt einen Preis nie rückwirkend fest", async () => {
    await expect(changeListPrice({ serviceId: base.services["website"].id, validFrom: addDays(T, -1), unitPriceCents: 540000, userId: base.users.owner.id }, T)).rejects.toThrow(/frühestens ab heute/);
    await expect(changeListPrice({ serviceId: base.services["website"].id, validFrom: T, unitPriceCents: 480000, userId: base.users.owner.id }, T)).rejects.toThrow(/entspricht dem bisherigen/);
  });

  it("speichert die neue Preisfassung mit Person, Zeitpunkt und vorherigem Wert", async () => {
    await changeListPrice({ serviceId: base.services["website"].id, validFrom: T, unitPriceCents: 540000, note: "Preisliste 2027", userId: base.users.owner.id }, T);
    const versions = await db.priceVersion.findMany({ where: { serviceId: base.services["website"].id }, orderBy: { validFrom: "asc" } });
    expect(versions.map((v) => v.unitPriceCents)).toEqual([480000, 540000]);
    const log = await db.auditLog.findFirstOrThrow({ where: { entityType: "Service", entityId: base.services["website"].id, action: "price.set" }, orderBy: { at: "desc" } });
    expect(log.actorUserId).toBe(base.users.owner.id);
    expect(log.before).toMatchObject({ unitPriceCents: 480000 });
    expect(log.after).toMatchObject({ unitPriceCents: 540000, validFrom: isoDay(T) });
  });

  it("gilt ab dem Stichtag: davor der alte, danach der neue Preis", async () => {
    const before = await resolvePrice(db, { serviceId: base.services["website"].id, date: addDays(T, -1) });
    const after = await resolvePrice(db, { serviceId: base.services["website"].id, date: T });
    expect(before.unitPriceCents).toBe(480000);
    expect(after.unitPriceCents).toBe(540000);
  });

  it("neue Angebote übernehmen den neuen Preis", async () => {
    const fresh = await draftSingleQuote(base, second, "website", "Zweite Website");
    expect(fresh.items["website"].unitPriceCents).toBe(540000);
  });

  it("der bestehende Auftrag bleibt bei 4.800 €", async () => {
    const item = await db.orderItem.findFirstOrThrow({ where: { orderId: main.orderId, serviceId: base.services["website"].id } });
    expect(item.unitPriceCents).toBe(480000);
    expect(item.netCents).toBe(480000);
    const billables = await db.billableItem.findMany({ where: { orderItemId: item.id }, orderBy: { sortOrder: "asc" } });
    expect(billables.map((b) => b.netCents)).toEqual([144000, 336000]);
    const accepted = await db.quoteItem.findFirstOrThrow({ where: { quoteVersionId: main.versionId, serviceId: base.services["website"].id } });
    expect(accepted.unitPriceCents).toBe(480000);
  });

  it("der ältere offene Entwurf sieht die Differenz je Position, bevor er sie übernimmt", async () => {
    expect((await quoteItems(oldDraft.versionId))["website"].unitPriceCents).toBe(480000);
    const rows = await previewPriceListUpdate(db, oldDraft.versionId, T);
    const website = rows.find((r) => r.itemId === oldDraft.items["website"].id)!;
    expect(website).toMatchObject({ currentCents: 480000, newCents: 540000, changed: true, manual: false });
    expect(rows.filter((r) => r.changed)).toHaveLength(1);
    // Die Vorschau ändert nichts.
    expect((await quoteItems(oldDraft.versionId))["website"].unitPriceCents).toBe(480000);

    const changes = await applyPriceListUpdate(db, { quoteVersionId: oldDraft.versionId, itemIds: [website.itemId], date: T, userId: base.users.lead.id });
    expect(changes).toEqual([{ title: "Website mit sechs Unterseiten", before: 480000, after: 540000 }]);
    expect((await quoteItems(oldDraft.versionId))["website"].unitPriceCents).toBe(540000);
    const version = await db.quoteVersion.findUniqueOrThrow({ where: { id: oldDraft.versionId } });
    expect(isoDay(version.priceDate)).toBe(isoDay(T));
  });

  it("ein versandtes Angebot behält seine Fassung", async () => {
    const sent = await draftSingleQuote(base, second, "consulting", "Beratungstag");
    await sendQuote({ versionId: sent.versionId }, staff(base.users.lead));
    await changeListPrice({ serviceId: base.services["consulting"].id, validFrom: T, unitPriceCents: 13500, userId: base.users.owner.id }, T);
    const preview = await previewPriceChange(db, { serviceId: base.services["consulting"].id, validFrom: addDays(T, 30), unitPriceCents: 14000 }, T);
    expect(preview.sent).toHaveLength(1);
    expect(preview.sent[0].unitPriceCents).toBe(12000);
    await expect(applyPriceListUpdate(db, { quoteVersionId: sent.versionId, itemIds: [sent.items["consulting"].id], date: T, userId: base.users.lead.id })).rejects.toThrow(/Nur Entwürfe/);
    expect((await quoteItems(sent.versionId))["consulting"].unitPriceCents).toBe(12000);
  });
});

describe("Staffeln, geplante Preise und Kundenpreise", () => {
  it("wählt die Staffel nach Menge", async () => {
    const id = base.services["meta-creatives"].id;
    expect((await resolvePrice(db, { serviceId: id, date: T, quantityMilli: 3000 })).unitPriceCents).toBe(22000);
    expect((await resolvePrice(db, { serviceId: id, date: T, quantityMilli: 4000 })).unitPriceCents).toBe(19500);
    expect((await resolvePrice(db, { serviceId: id, date: T, quantityMilli: 12000 })).unitPriceCents).toBe(17000);
  });

  it("lehnt widersprüchliche Staffeln ab und ordnet sie nach Menge", () => {
    expect(() => normalizeTiers([{ minQuantityMilli: 4000, unitPriceCents: 100 }, { minQuantityMilli: 4000, unitPriceCents: 90 }])).toThrow(/doppelt/);
    expect(() => normalizeTiers([{ minQuantityMilli: 0, unitPriceCents: 100 }])).toThrow(/größer als 0/);
    expect(normalizeTiers([{ minQuantityMilli: 8000, unitPriceCents: 1 }, { minQuantityMilli: 4000, unitPriceCents: 2 }]).map((t) => t.minQuantityMilli)).toEqual([4000, 8000]);
  });

  it("eine Staffel ohne eigene Wirkung überdeckt keinen neuen Grundpreis", async () => {
    const tiers = [
      { minQuantityMilli: 1000, unitPriceCents: 22000 },
      { minQuantityMilli: 4000, unitPriceCents: 19500 },
      { minQuantityMilli: 8000, unitPriceCents: 19500 },
    ];
    expect(effectiveTiers(22000, tiers)).toEqual([{ minQuantityMilli: 4000, unitPriceCents: 19500 }]);
    expect(priceForQuantity({ unitPriceCents: 22000, tiers }, 2000)).toEqual({ unitPriceCents: 22000, source: "LIST" });
    expect(priceForQuantity({ unitPriceCents: 22000, tiers }, 9000)).toEqual({ unitPriceCents: 19500, source: "TIER" });

    const id = base.services["meta-creatives"].id;
    const current = await db.priceVersion.findFirstOrThrow({ where: { serviceId: id } });
    const stored = effectiveTiers(current.unitPriceCents, parseTiers(current.tiers));
    const day = addDays(T, 30);
    // Gleicher Grundpreis und gleiche wirksame Staffeln: Es gibt nichts festzulegen.
    expect((await previewPriceChange(db, { serviceId: id, validFrom: day, unitPriceCents: current.unitPriceCents, tiers: stored }, T)).unchanged).toBe(true);
    await expect(changeListPrice({ serviceId: id, validFrom: day, unitPriceCents: current.unitPriceCents, tiers: stored, userId: base.users.owner.id }, T)).rejects.toThrow(/entspricht dem bisherigen/);
    // Neuer Grundpreis, Staffeln wie bisher: Kleine Mengen kosten den neuen Grundpreis, die Staffeln bleiben.
    const preview = await previewPriceChange(db, { serviceId: id, validFrom: day, unitPriceCents: 23000, tiers: [{ minQuantityMilli: 1000, unitPriceCents: 23000 }, ...stored] }, T);
    expect(preview.unchanged).toBe(false);
    expect(preview.proposed.tiers).toEqual(stored);
    const planned = await changeListPrice({ serviceId: id, validFrom: day, unitPriceCents: 23000, tiers: [{ minQuantityMilli: 1000, unitPriceCents: 23000 }, ...stored], userId: base.users.owner.id }, T);
    expect((await resolvePrice(db, { serviceId: id, date: day, quantityMilli: 1000 })).unitPriceCents).toBe(23000);
    expect((await resolvePrice(db, { serviceId: id, date: day, quantityMilli: 4000 })).unitPriceCents).toBe(19500);
    expect((await resolvePrice(db, { serviceId: id, date: T, quantityMilli: 1000 })).unitPriceCents).toBe(22000);
    await withdrawPlannedPrice({ priceVersionId: planned.id, userId: base.users.owner.id }, T);
  });

  it("ein geplanter Preis lässt sich zurücknehmen, ein geltender nicht", async () => {
    const id = base.services["workshop"].id;
    const planned = await changeListPrice({ serviceId: id, validFrom: addDays(T, 60), unitPriceCents: 150000, userId: base.users.owner.id }, T);
    expect((await resolvePrice(db, { serviceId: id, date: T })).unitPriceCents).toBe(140000);
    expect((await resolvePrice(db, { serviceId: id, date: addDays(T, 60) })).unitPriceCents).toBe(150000);
    await withdrawPlannedPrice({ priceVersionId: planned.id, userId: base.users.owner.id }, T);
    expect((await resolvePrice(db, { serviceId: id, date: addDays(T, 60) })).unitPriceCents).toBe(140000);
    const current = await db.priceVersion.findFirstOrThrow({ where: { serviceId: id } });
    await expect(withdrawPlannedPrice({ priceVersionId: current.id, userId: base.users.owner.id }, T)).rejects.toThrow(/gilt bereits/);
    const log = await db.auditLog.findFirstOrThrow({ where: { entityId: id, action: "price.withdrawn" } });
    expect(log.before).toMatchObject({ unitPriceCents: 150000 });
  });

  it("ein Kundenpreis hat für genau diesen Kunden Vorrang und endet, wenn ein neuer beginnt", async () => {
    const id = base.services["website-extra-page"].id;
    const first = await setCustomerPrice({ serviceId: id, companyId: second.company.id, unitPriceCents: 42000, validFrom: T, note: "Rahmenvereinbarung", userId: base.users.owner.id }, T);
    expect(await resolvePrice(db, { serviceId: id, companyId: second.company.id, date: T })).toMatchObject({ unitPriceCents: 42000, listPriceCents: 48000, source: "CUSTOMER" });
    expect(await resolvePrice(db, { serviceId: id, companyId: main.customer.company.id, date: T })).toMatchObject({ unitPriceCents: 48000, source: "LIST" });

    const next = await setCustomerPrice({ serviceId: id, companyId: second.company.id, unitPriceCents: 40000, validFrom: addDays(T, 30), userId: base.users.owner.id }, T);
    const ended = await db.customerPrice.findUniqueOrThrow({ where: { id: first.id } });
    expect(isoDay(ended.validUntil)).toBe(isoDay(addDays(T, 29)));
    expect((await resolvePrice(db, { serviceId: id, companyId: second.company.id, date: addDays(T, 10) })).unitPriceCents).toBe(42000);
    expect((await resolvePrice(db, { serviceId: id, companyId: second.company.id, date: addDays(T, 30) })).unitPriceCents).toBe(40000);

    // Die Preisvorschau weist Kundenpreise aus: sie bleiben von einer Listenpreisänderung unberührt.
    const preview = await previewPriceChange(db, { serviceId: id, validFrom: addDays(T, 5), unitPriceCents: 52000 }, T);
    expect(preview.customerPrices.map((c) => c.unitPriceCents)).toEqual([42000, 40000]);

    await expect(setCustomerPrice({ serviceId: id, companyId: second.company.id, unitPriceCents: 1, validFrom: addDays(T, 20), userId: base.users.owner.id }, T)).rejects.toThrow(/bereits einen Kundenpreis/);
    await expect(setCustomerPrice({ serviceId: id, companyId: second.company.id, unitPriceCents: 1, validFrom: addDays(T, -3), userId: base.users.owner.id }, T)).rejects.toThrow(/frühestens ab heute/);

    await endCustomerPrice({ customerPriceId: next.id, validUntil: addDays(T, 59), userId: base.users.owner.id }, T);
    expect((await resolvePrice(db, { serviceId: id, companyId: second.company.id, date: addDays(T, 60) })).unitPriceCents).toBe(48000);
    await expect(removeCustomerPrice({ customerPriceId: first.id, userId: base.users.owner.id }, T)).rejects.toThrow(/gilt bereits/);
    await removeCustomerPrice({ customerPriceId: next.id, userId: base.users.owner.id }, T);
    expect(await db.customerPrice.count({ where: { serviceId: id } })).toBe(1);
  });

  it("ein Entwurf mit Kundenpreis übernähme den Kundenpreis, nicht den neuen Listenpreis", async () => {
    const id = base.services["website-extra-page"].id;
    const preview = await previewPriceChange(db, { serviceId: id, validFrom: addDays(T, 5), unitPriceCents: 52000 }, T);
    const row = preview.drafts.find((d) => d.quoteId === oldDraft.quoteId)!;
    expect(row).toMatchObject({ outcome: "CUSTOMER", newCents: 42000, currentCents: 48000 });
  });
});

describe("Katalog pflegen", () => {
  const master = (patch: Partial<ServiceMaster> = {}): ServiceMaster => ({
    name: "Landingpage",
    domain: "WEBSITE",
    description: "Eine Seite für eine Kampagne.",
    exclusions: "",
    unit: "Pauschal",
    pricingModel: "FIXED",
    billing: "ONE_TIME",
    costKind: "FEE",
    mediaPayer: null,
    taxRateBp: 1900,
    minQuantityMilli: null,
    defaultQuantityMilli: 1000,
    includedRevisions: 1,
    optionalByDefault: false,
    variantGroup: null,
    variantLabel: null,
    templateId: null,
    ...patch,
  });

  it("legt eine Leistung mit erstem Listenpreis an und prüft die Angaben", async () => {
    const service = await createService({ master: master(), costing: { plannedMinutes: 600, internalCostRateCents: 5500, expectedExternalCostCents: null }, price: { unitPriceCents: 120000, validFrom: T } }, owner());
    expect(service.key).toBe("landingpage");
    expect((await resolvePrice(db, { serviceId: service.id, date: T })).unitPriceCents).toBe(120000);
    await expect(createService({ master: master(), price: { unitPriceCents: 1, validFrom: T } }, owner())).rejects.toThrow(/markierten Felder/);
    await expect(createService({ master: master({ name: "Hosting", pricingModel: "MONTHLY", billing: "ONE_TIME" }), price: { unitPriceCents: 1, validFrom: T } }, owner())).rejects.toThrow(/markierten Felder/);
    await expect(createService({ master: master({ name: "Budget", costKind: "MEDIA_BUDGET" }), price: { unitPriceCents: 1, validFrom: T } }, owner())).rejects.toThrow(/markierten Felder/);
  });

  it("protokolliert Änderungen mit vorherigem Wert und erkennt gleichzeitiges Bearbeiten", async () => {
    const service = await db.service.findUniqueOrThrow({ where: { key: "landingpage" } });
    const result = await updateService({ serviceId: service.id, master: master({ includedRevisions: 3, unit: "Seite" }), expectedVersion: service.lockVersion }, owner());
    expect(result.changed).toBe(true);
    const log = await db.auditLog.findFirstOrThrow({ where: { entityId: service.id, action: "service.updated" } });
    expect(log.before).toEqual({ includedRevisions: 1, unit: "Pauschal" });
    expect(log.after).toEqual({ includedRevisions: 3, unit: "Seite" });
    // Ohne Angabe zur Kalkulation bleibt sie unangetastet.
    expect((await db.service.findUniqueOrThrow({ where: { id: service.id } })).plannedMinutes).toBe(600);
    await expect(updateService({ serviceId: service.id, master: master({ includedRevisions: 4 }), expectedVersion: service.lockVersion }, owner())).rejects.toBeInstanceOf(ConflictError);
    const same = await updateService({ serviceId: service.id, master: master({ includedRevisions: 3, unit: "Seite" }) }, owner());
    expect(same.changed).toBe(false);
  });

  it("Änderungen an Korrekturrunden wirken auf neue Angebote, der bestehende Auftrag behält seinen Stand", async () => {
    const website = await db.service.findUniqueOrThrow({ where: { id: base.services["website"].id } });
    const current: ServiceMaster = {
      name: website.name, domain: website.domain, description: website.description, exclusions: website.exclusions, unit: website.unit, pricingModel: website.pricingModel, billing: website.billing,
      costKind: website.costKind, mediaPayer: website.mediaPayer, taxRateBp: website.taxRateBp, minQuantityMilli: website.minQuantityMilli, defaultQuantityMilli: website.defaultQuantityMilli,
      includedRevisions: 3, optionalByDefault: website.optionalByDefault, variantGroup: website.variantGroup, variantLabel: website.variantLabel, templateId: website.templateId,
    };
    await updateService({ serviceId: website.id, master: current, expectedVersion: website.lockVersion }, owner());
    const existing = await db.orderItem.findFirstOrThrow({ where: { orderId: main.orderId, serviceId: website.id } });
    expect(existing.includedRevisions).toBe(2);
    const fresh = await draftSingleQuote(base, second, "website", "Website mit drei Korrekturrunden");
    const item = await db.quoteItem.findUniqueOrThrow({ where: { id: fresh.items["website"].id } });
    expect(item.includedRevisions).toBe(3);
  });

  it("Liefergegenstände behalten ihre Kennung und lassen höchstens so viele Einzeltitel zu wie Stück", async () => {
    const service = await db.service.findUniqueOrThrow({ where: { key: "landingpage" } });
    const updated = await setServiceDeliverables({ serviceId: service.id, deliverables: [{ key: "", title: "Landingpage", kind: "PAGE", count: 1 }, { key: "", title: "Landingpage", kind: "PAGE", perUnit: true }] }, owner());
    expect(parseDeliverables(updated.deliverables).map((d) => d.key)).toEqual(["landingpage", "landingpage-2"]);
    await expect(setServiceDeliverables({ serviceId: service.id, deliverables: [{ key: "x", title: "Seite", kind: "PAGE", count: 2, unitTitles: ["A", "B", "C"] }] }, owner())).rejects.toThrow(/Einzeltitel/);
  });

  it("ein Zahlungsplan ergibt 100 % und kennt nur Meilensteine der Arbeitsvorlage", async () => {
    const website = await db.service.findUniqueOrThrow({ where: { id: base.services["website"].id } });
    await expect(setServicePaymentPlan({ serviceId: website.id, steps: [{ label: "Anzahlung", percentBp: 4000, trigger: "ORDER_START" }, { label: "Rest", percentBp: 5000, trigger: "COMPLETION" }] }, owner())).rejects.toThrow(/statt 100/);
    await expect(setServicePaymentPlan({ serviceId: website.id, steps: [{ label: "Bei Design", percentBp: 5000, trigger: "MILESTONE", milestoneKey: "gibt-es-nicht" }, { label: "Rest", percentBp: 5000, trigger: "COMPLETION" }] }, owner())).rejects.toThrow(/Meilenstein/);
    const saved = await setServicePaymentPlan({ serviceId: website.id, steps: [{ label: "Anzahlung 40 %", percentBp: 4000, trigger: "ORDER_START" }, { label: "Schlussrechnung", percentBp: 6000, trigger: "COMPLETION" }] }, owner());
    expect(saved.defaultPaymentPlan).toEqual([{ label: "Anzahlung 40 %", percentBp: 4000, trigger: "ORDER_START" }, { label: "Schlussrechnung", percentBp: 6000, trigger: "COMPLETION" }]);
    // Der bestehende Auftrag behält 30 % / 70 %.
    const item = await db.orderItem.findFirstOrThrow({ where: { orderId: main.orderId, serviceId: website.id } });
    const billables = await db.billableItem.findMany({ where: { orderItemId: item.id }, orderBy: { sortOrder: "asc" } });
    expect(billables.map((b) => b.netCents)).toEqual([144000, 336000]);
    await expect(setServicePaymentPlan({ serviceId: base.services["google-ads-care"].id, steps: [{ label: "x", percentBp: 10000, trigger: "COMPLETION" }] }, owner())).rejects.toThrow(/einmalig/);
  });

  it("dupliziert mit dem heutigen Preis – ohne geplante Preise und Kundenpreise", async () => {
    const id = base.services["website-extra-page"].id;
    await changeListPrice({ serviceId: id, validFrom: addDays(T, 90), unitPriceCents: 52000, userId: base.users.owner.id }, T);
    const copy = await duplicateService(id, owner(), T);
    expect(copy.name).toBe("Zusätzliche Unterseite (Kopie)");
    expect(copy.key).not.toBe("website-extra-page");
    const versions = await db.priceVersion.findMany({ where: { serviceId: copy.id } });
    expect(versions.map((v) => [isoDay(v.validFrom), v.unitPriceCents])).toEqual([[isoDay(T), 48000]]);
    expect(await db.customerPrice.count({ where: { serviceId: copy.id } })).toBe(0);
    expect(parseDeliverables(copy.deliverables)).toEqual(parseDeliverables((await db.service.findUniqueOrThrow({ where: { id } })).deliverables));
  });

  it("archivieren nimmt die Leistung aus Katalog und Paketen, bestehende Vorgänge bleiben lesbar; wiederherstellen macht sie wieder nutzbar", async () => {
    const id = base.services["website-extra-page"].id;
    const result = await archiveService(id, owner());
    expect(result.removedFrom).toEqual(["Website und Google Ads"]);
    expect(await db.packageItem.count({ where: { serviceId: id } })).toBe(0);
    await expect(addServiceItem({ versionId: oldDraft.versionId, serviceId: id }, staff(base.users.lead))).rejects.toThrow(/nicht mehr im Katalog/);
    // Die Position im älteren Entwurf bleibt bestehen.
    expect((await quoteItems(oldDraft.versionId))["website-extra-page"]).toBeTruthy();
    await restoreService(id, owner());
    const again = await draftSingleQuote(base, second, "website-extra-page", "Eine Seite mehr");
    expect(again.items["website-extra-page"].unitPriceCents).toBe(42000);
  });

  it("Pakete: Positionen mit Mindestmenge, ohne Dopplung, in fester Reihenfolge; Kopie ohne archivierte Leistungen", async () => {
    const pkg = await createPackage({ name: "Website klein", description: "" }, owner());
    await expect(createPackage({ name: "website klein", description: "" }, owner())).rejects.toThrow(/bereits ein Paket/);
    const a = await addPackageItem({ packageId: pkg.id, serviceId: base.services["website"].id, quantityMilli: 1000, discountBp: 0, isOptional: false, optionGroup: null }, owner());
    const b = await addPackageItem({ packageId: pkg.id, serviceId: base.services["meta-creatives"].id, quantityMilli: 4000, discountBp: 500, isOptional: true, optionGroup: null }, owner());
    await expect(addPackageItem({ packageId: pkg.id, serviceId: base.services["website"].id, quantityMilli: 1000, discountBp: 0, isOptional: false, optionGroup: null }, owner())).rejects.toThrow(/bereits Teil/);
    await expect(addPackageItem({ packageId: pkg.id, serviceId: base.services["website-extra-page"].id, quantityMilli: 500, discountBp: 0, isOptional: false, optionGroup: null }, owner())).rejects.toThrow(/Mindestmenge/);
    await movePackageItem(b.id, -1);
    const order = await db.packageItem.findMany({ where: { packageId: pkg.id }, orderBy: { sortOrder: "asc" } });
    expect(order.map((i) => i.id)).toEqual([b.id, a.id]);
    await archiveService(base.services["meta-creatives"].id, owner());
    const copy = await duplicatePackage(pkg.id, owner());
    expect(copy.name).toBe("Website klein (Kopie)");
    expect(await db.packageItem.count({ where: { packageId: copy.id } })).toBe(1);
    await restoreService(base.services["meta-creatives"].id, owner());
  });
});
