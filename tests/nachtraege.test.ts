import { beforeAll, describe, expect, it } from "vitest";
import type { PortalViewer } from "@/lib/access";
import { addDays, isoDay, today } from "@/lib/dates";
import { logActivity } from "@/server/activity";
import { changePrefillFromActivity, changeSources, createChangeRequest, offerChangeRequest, portalChange, portalConfirmChange, portalDeclineChange, scheduleImpactPreview, withdrawChangeRequest } from "@/server/changes";
import { addHandoverItem, addSuggestedHandover, closingReview, orderLedger, parseClosingNotes, planFollowUp, publishHandover, removeHandoverItem, saveClosingNotes, setHandoverDone, setOrderContact, usedTemplates } from "@/server/order-admin";
import type { BaseData } from "../prisma/seed/base";
import { SECOND_CUSTOMER, createCustomer, type Customer } from "../prisma/seed/scenario";
import { actor, db, freshBase, mainOrder, type MainOrder } from "./helpers";

// Nachträge aus Sicht des Kunden (Abnahme 6), Stand je Leistung, Befugnisse je Auftrag und
// der Abschluss mit Übergabe, Rückblick und Wiedervorlage. Ergänzt tests/abnahme-auftrag.test.ts.

let base: BaseData;
let main: MainOrder;
let marlene: PortalViewer;
let tobias: PortalViewer;
let stranger: PortalViewer;

function viewerOf(customer: Customer, slot: string): PortalViewer {
  const c = customer.contacts[slot];
  return { contactId: c.id, companyId: customer.company.id, name: `${c.firstName} ${c.lastName}`, email: c.email ?? "", preview: false };
}

const jonas = () => actor(base.users.lead);

async function offeredChange(title: string) {
  const change = await createChangeRequest(
    { orderId: main.orderId, title, customerWish: "Uns fehlt eine Seite für Stellenanzeigen.", addition: `Gestaltung und Umsetzung: ${title}.`, serviceId: base.services["website-extra-page"].id, domain: "WEBSITE", unitPriceCents: 48000, unit: "Seite", extraMinutes: 300, scheduleImpactDays: 3, deliverableTitles: [title], deliverableKind: "PAGE" },
    jonas(),
  );
  await offerChangeRequest(change.id, jonas());
  return change;
}

beforeAll(async () => {
  base = await freshBase();
  main = await mainOrder(base);
  const other = await createCustomer({ ...SECOND_CUSTOMER, accountManagerId: base.users.lead.id });
  marlene = viewerOf(main.customer, "owner");
  tobias = viewerOf(main.customer, "marketing");
  stranger = viewerOf(other, "owner");
});

describe("Nachtrag aus einem Kundenwunsch", () => {
  it("übernimmt Text und Herkunft aus dem Verlaufseintrag", async () => {
    const wish = await logActivity({ type: "CUSTOMER_REQUEST", title: "Seite für Stellenanzeigen", body: "Wir suchen dringend zwei Gärtner.", orderId: main.orderId, authorLabel: "Marlene Hofstetter" });
    const prefill = await changePrefillFromActivity(db, main.orderId, wish.id);
    expect(prefill).toMatchObject({ title: "Seite für Stellenanzeigen", customerWish: "Wir suchen dringend zwei Gärtner.", sourceType: "ACTIVITY", sourceId: wish.id });
    expect(prefill!.sourceLabel).toContain("Marlene Hofstetter");
    // Ein Eintrag aus einem anderen Auftrag ist keine Herkunft
    expect(await changePrefillFromActivity(db, "anderer-auftrag", wish.id)).toBeNull();

    const draft = await createChangeRequest({ orderId: main.orderId, title: prefill!.title, customerWish: prefill!.customerWish, addition: "Unterseite mit zwei Stellenanzeigen.", domain: "WEBSITE", unitPriceCents: 48000, unit: "Seite", sourceType: prefill!.sourceType, sourceId: prefill!.sourceId }, jonas());
    const sources = await changeSources(db, [draft]);
    expect(sources.get(draft.id)?.href).toBe(`/auftraege/${main.orderId}/verlauf?eintrag=${wish.id}#eintrag-${wish.id}`);
    // Ein Entwurf erscheint nicht im Portal – auch nicht für die Geschäftsführung
    expect(await portalChange(marlene, main.orderId, draft.id)).toBeNull();
    await withdrawChangeRequest(draft.id, jonas());
    expect(await portalChange(marlene, main.orderId, draft.id)).toBeNull();
  });

  it("zeigt die Terminfolge vorab, ohne einen Termin zu ändern", async () => {
    const before = await db.milestone.findMany({ where: { orderId: main.orderId }, orderBy: { key: "asc" }, select: { key: true, plannedDate: true } });
    const shifts = await scheduleImpactPreview(db, { orderId: main.orderId, domain: "WEBSITE", scheduleImpactDays: 3 });
    expect(shifts.length).toBeGreaterThan(0);
    expect(shifts.some((s) => s.title === "Launch")).toBe(true);
    expect(shifts.every((s) => isoDay(s.to) > isoDay(s.from))).toBe(true);
    expect(await scheduleImpactPreview(db, { orderId: main.orderId, domain: "WEBSITE", scheduleImpactDays: 0 })).toEqual([]);
    const after = await db.milestone.findMany({ where: { orderId: main.orderId }, orderBy: { key: "asc" }, select: { key: true, plannedDate: true } });
    expect(after).toEqual(before);
  });
});

describe("Abnahme 6 – Nachtrag im Kundenportal", () => {
  let changeId: string;

  it("zeigt den angebotenen Nachtrag; den Preis sieht nur, wer über das Budget entscheidet", async () => {
    changeId = (await offeredChange("Karriere")).id;
    const forOwner = await portalChange(marlene, main.orderId, changeId);
    expect(forOwner).toMatchObject({ status: "OFFERED", seesPrice: true, mayDecide: true, applied: false, netCents: 48000, taxCents: 9120, grossCents: 57120, scheduleImpactDays: 3, deliverableTitles: ["Karriere"], deciders: ["Marlene Hofstetter"] });
    expect(forOwner!.agreedScope).toContain("Website mit sechs Unterseiten");
    expect(forOwner!.shifts.some((s) => s.title === "Launch")).toBe(true);
    expect(forOwner!.shifts.every((s) => s.customerVisible)).toBe(true);

    const forMarketing = await portalChange(tobias, main.orderId, changeId);
    expect(forMarketing).toMatchObject({ status: "OFFERED", seesPrice: false, mayDecide: false, unitPriceCents: null, netCents: null, taxCents: null, grossCents: null, deciders: ["Marlene Hofstetter"] });
    expect(forMarketing!.addition).toContain("Karriere");

    // Fremde Kontakte und fremde Aufträge: nicht vorhanden
    expect(await portalChange(stranger, main.orderId, changeId)).toBeNull();
    expect(await portalChange(marlene, "anderer-auftrag", changeId)).toBeNull();
    // In der Vorschau eines internen Benutzers lässt sich nichts entscheiden
    expect((await portalChange({ ...marlene, preview: true }, main.orderId, changeId))!.mayDecide).toBe(false);
  });

  it("ist vor der Bestätigung weder vereinbarte Leistung noch abrechenbar", async () => {
    expect(await db.orderItem.count({ where: { sourceChangeRequestId: changeId } })).toBe(0);
    expect(await db.billableItem.count({ where: { uniqueKey: `change:${changeId}` } })).toBe(0);
    const website = await db.orderItem.findFirstOrThrow({ where: { orderId: main.orderId, domain: "WEBSITE", costKind: "FEE" } });
    const budget = await db.orderItem.findFirstOrThrow({ where: { orderId: main.orderId, costKind: "MEDIA_BUDGET" } });
    const ledger = await orderLedger(db, main.orderId);
    expect(ledger.get(website.id)).toMatchObject({ deliverablesTotal: 6, plannedCents: 336000, readyCents: 144000, invoicedCents: 0, paidCents: 0 });
    // Werbebudget ist kein Honorar: kein Abrechnungsstand
    expect(ledger.get(budget.id)).toMatchObject({ plannedCents: 0, readyCents: 0, invoicedCents: 0, paidCents: 0 });
    expect([...ledger.values()].reduce((sum, row) => sum + row.plannedCents + row.readyCents, 0)).toBe(480000);
  });

  it("lässt nur bestätigen, wer das Budget freigibt", async () => {
    await expect(portalConfirmChange(tobias, { orderId: main.orderId, changeId, shownNetCents: 48000 })).rejects.toThrow(/Budget freigibt/);
    await expect(portalDeclineChange(tobias, { orderId: main.orderId, changeId, reason: "zu teuer" })).rejects.toThrow(/Budget freigibt/);
    await expect(portalConfirmChange(stranger, { orderId: main.orderId, changeId, shownNetCents: 48000 })).rejects.toThrow(/nicht vorhanden/);
    await expect(portalConfirmChange(marlene, { orderId: "anderer-auftrag", changeId, shownNetCents: 48000 })).rejects.toThrow(/nicht vorhanden/);
    // Ein anderer Betrag als der angezeigte wird nicht bestätigt
    await expect(portalConfirmChange(marlene, { orderId: main.orderId, changeId, shownNetCents: 40000 })).rejects.toThrow(/inzwischen geändert/);
    expect((await db.changeRequest.findUniqueOrThrow({ where: { id: changeId } })).status).toBe("OFFERED");
    expect(await db.orderItem.count({ where: { sourceChangeRequestId: changeId } })).toBe(0);
  });

  it("bestätigt genau einmal – auch bei doppeltem Klick", async () => {
    const input = { orderId: main.orderId, changeId, shownNetCents: 48000 };
    const results = await Promise.all([portalConfirmChange(marlene, input), portalConfirmChange(marlene, input)]);
    expect(results.every((r) => r.status === "CONFIRMED")).toBe(true);
    await portalConfirmChange(marlene, input);

    const change = await db.changeRequest.findUniqueOrThrow({ where: { id: changeId } });
    expect(change).toMatchObject({ status: "CONFIRMED", confirmedByName: "Marlene Hofstetter", confirmationMethod: "Kundenportal", confirmedByContactId: marlene.contactId });
    const items = await db.orderItem.findMany({ where: { sourceChangeRequestId: changeId } });
    expect(items).toHaveLength(1);
    const billables = await db.billableItem.findMany({ where: { uniqueKey: `change:${changeId}` } });
    expect(billables).toHaveLength(1);
    expect(billables[0].netCents).toBe(48000);
    expect(await db.activity.count({ where: { orderId: main.orderId, type: "DECISION", title: { contains: "bestätigt" } } })).toBe(1);

    // Jetzt vereinbart und abrechenbar – getrennt vom ursprünglichen Umfang
    const ledger = await orderLedger(db, main.orderId);
    expect(ledger.get(items[0].id)).toMatchObject({ deliverablesTotal: 1, readyCents: 48000, plannedCents: 0, invoicedCents: 0 });
    const view = await portalChange(marlene, main.orderId, changeId);
    expect(view).toMatchObject({ status: "CONFIRMED", applied: true, mayDecide: false, shifts: [] });
    await expect(portalDeclineChange(marlene, { orderId: main.orderId, changeId, reason: "doch nicht" })).rejects.toThrow(/nicht mehr offen/);
  });

  it("verlangt beim Ablehnen eine Begründung und lässt den Umfang unverändert", async () => {
    const second = await offeredChange("Galerie");
    await expect(portalDeclineChange(marlene, { orderId: main.orderId, changeId: second.id, reason: "   " })).rejects.toThrow(/Grund/);
    const declined = await portalDeclineChange(marlene, { orderId: main.orderId, changeId: second.id, reason: "Machen wir im Frühjahr." });
    expect(declined).toMatchObject({ status: "DECLINED", declineReason: "Machen wir im Frühjahr." });
    expect(await db.orderItem.count({ where: { sourceChangeRequestId: second.id } })).toBe(0);
    expect(await db.billableItem.count({ where: { uniqueKey: `change:${second.id}` } })).toBe(0);
    expect(await portalChange(tobias, main.orderId, second.id)).toMatchObject({ status: "DECLINED", mayDecide: false, declineReason: "Machen wir im Frühjahr." });
    await expect(portalConfirmChange(marlene, { orderId: main.orderId, changeId: second.id, shownNetCents: 48000 })).rejects.toThrow(/nicht mehr offen/);
  });

  it("lässt einen zurückgezogenen Nachtrag lesbar, aber nicht entscheidbar", async () => {
    const third = await offeredChange("Blog");
    await withdrawChangeRequest(third.id, jonas());
    expect(await portalChange(marlene, main.orderId, third.id)).toMatchObject({ status: "WITHDRAWN", mayDecide: false });
    await expect(portalConfirmChange(marlene, { orderId: main.orderId, changeId: third.id, shownNetCents: 48000 })).rejects.toThrow(/nicht mehr offen/);
    expect(await db.orderItem.count({ where: { sourceChangeRequestId: third.id } })).toBe(0);
  });
});

describe("Abschluss – Prüfung, Übergabe, Rückblick, Wiedervorlage", () => {
  it("nennt, was den Abschluss verhindert", async () => {
    const open = await offeredChange("Presse");
    const review = await closingReview(db, main.orderId);
    expect(review.canClose).toBe(false);
    expect(review.blocking.some((b) => b.startsWith("Laufende Betreuung"))).toBe(true);
    expect(review.blocking.some((b) => b.startsWith("Nicht entschiedene Nachträge"))).toBe(true);
    await withdrawChangeRequest(open.id, jonas());
    expect((await closingReview(db, main.orderId)).blocking.some((b) => b.startsWith("Nicht entschiedene Nachträge"))).toBe(false);
  });

  it("übernimmt die Vorschläge für die Übergabe genau einmal", async () => {
    const created = await addSuggestedHandover(main.orderId, jonas());
    expect(created).toBeGreaterThan(3);
    expect(await addSuggestedHandover(main.orderId, jonas())).toBe(0);
    const items = await db.handoverItem.findMany({ where: { orderId: main.orderId } });
    expect(items).toHaveLength(created);
    expect(items.some((i) => i.kind === "Zugang" && i.title === "Zugang zum Redaktionssystem übergeben")).toBe(true);
    expect(items.some((i) => i.kind === "Wartung" && i.title.startsWith("Betreuung läuft weiter"))).toBe(true);
    // Gleiche Bezeichnung wird nicht doppelt angelegt
    expect((await addHandoverItem({ orderId: main.orderId, kind: "Zugang", title: "Zugang zum Redaktionssystem übergeben" }, jonas())).created).toBe(false);
    await expect(addHandoverItem({ orderId: main.orderId, kind: "Anleitung", title: "Handbuch", url: "kein link" }, jonas())).rejects.toThrow(/vollständige Adresse/);
  });

  it("teilt dem Kunden nur erledigte Punkte mit – jeden genau einmal", async () => {
    const announcements = () => db.activity.findMany({ where: { orderId: main.orderId, title: { startsWith: "Übergabe:" } } });
    expect(await publishHandover(main.orderId, jonas())).toEqual({ published: 0 });
    const [first, second, third] = await db.handoverItem.findMany({ where: { orderId: main.orderId }, orderBy: { sortOrder: "asc" } });
    await setHandoverDone({ itemId: first.id, done: true }, jonas());
    await setHandoverDone({ itemId: second.id, done: true }, jonas());
    expect(await publishHandover(main.orderId, jonas())).toEqual({ published: 2 });
    expect(await publishHandover(main.orderId, jonas())).toEqual({ published: 0 });
    let posts = await announcements();
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ visibility: "CLIENT", title: "Übergabe: 2 Punkte für Sie zusammengestellt" });
    expect(posts[0].publishedAt).not.toBeNull();
    expect(posts[0].body).toContain(first.title);
    // Mitgeteiltes bleibt stehen
    await expect(removeHandoverItem(first.id, jonas())).rejects.toThrow(/bereits mitgeteilt/);
    await setHandoverDone({ itemId: third.id, done: true }, jonas());
    expect(await publishHandover(main.orderId, jonas())).toEqual({ published: 1 });
    posts = await announcements();
    expect(posts).toHaveLength(2);
  });

  it("teilt eine Datei erst mit, wenn sie für den Kunden freigegeben ist", async () => {
    const file = await db.fileAsset.create({ data: { storageKey: "test/uebergabe-styleguide.pdf", originalName: "Styleguide.pdf", mimeType: "application/pdf", sizeBytes: 12, sha256: "test-uebergabe", orderId: main.orderId, companyId: main.customer.company.id, visibility: "INTERNAL" } });
    const foreign = await db.fileAsset.create({ data: { storageKey: "test/fremd.pdf", originalName: "Fremd.pdf", mimeType: "application/pdf", sizeBytes: 12, sha256: "test-fremd", visibility: "INTERNAL" } });
    await expect(addHandoverItem({ orderId: main.orderId, kind: "Datei", title: "Fremde Datei", fileId: foreign.id }, jonas())).rejects.toThrow(/gehört nicht zum Auftrag/);
    const { item } = await addHandoverItem({ orderId: main.orderId, kind: "Datei", title: "Styleguide als PDF", fileId: file.id }, jonas());
    await setHandoverDone({ itemId: item.id, done: true }, jonas());
    await expect(publishHandover(main.orderId, jonas())).rejects.toThrow(/Noch nicht für den Kunden freigegeben: Styleguide.pdf/);
    expect((await db.handoverItem.findUniqueOrThrow({ where: { id: item.id } })).publishedAt).toBeNull();
    await db.fileAsset.update({ where: { id: file.id }, data: { visibility: "CLIENT", publishedAt: new Date() } });
    expect(await publishHandover(main.orderId, jonas())).toEqual({ published: 1 });
  });

  it("hält den Rückblick mit Vorschlägen je Vorlage und Fassung fest", async () => {
    const used = await usedTemplates(db, main.orderId);
    expect(used.length).toBeGreaterThanOrEqual(2);
    const website = used.find((t) => t.items.includes("Website mit sechs Unterseiten"))!;
    expect(website.versionNo).toBeGreaterThanOrEqual(1);
    expect(website.currentVersionNo).toBe(website.versionNo);

    const statusBefore = (await db.order.findUniqueOrThrow({ where: { id: main.orderId } })).status;
    const notes = { wentWell: "Material kam früh.", improve: "Texte früher anfordern.", customerFeedback: "Sehr zufrieden mit dem Ablauf.", templateNotes: [{ templateId: website.templateId, templateName: website.templateName, versionNo: website.versionNo, text: "Schätzung für die Texte war zu knapp." }] };
    expect(await saveClosingNotes({ orderId: main.orderId, notes }, jonas())).toEqual({ changed: true });
    expect(await saveClosingNotes({ orderId: main.orderId, notes }, jonas())).toEqual({ changed: false });
    const order = await db.order.findUniqueOrThrow({ where: { id: main.orderId } });
    expect(parseClosingNotes(order.closingNotes)).toMatchObject(notes);
    // Der Rückblick ändert nichts am Zustand des Auftrags
    expect(order.status).toBe(statusBefore);
    expect(await db.auditLog.count({ where: { orderId: main.orderId, action: "order.closing_notes" } })).toBe(1);
    // Leere Vorschläge werden nicht gespeichert
    expect(parseClosingNotes({ templateNotes: [{ templateId: "x", text: "   " }] }).templateNotes).toBeUndefined();
  });

  it("plant die Wiedervorlage für einen Folgeauftrag genau einmal", async () => {
    await expect(planFollowUp({ orderId: main.orderId, dueDate: addDays(today(), -1) }, jonas())).rejects.toThrow(/Vergangenheit/);
    const first = await planFollowUp({ orderId: main.orderId, dueDate: addDays(today(), 90), note: "Pflegevertrag ansprechen." }, jonas());
    expect(first.created).toBe(true);
    const second = await planFollowUp({ orderId: main.orderId, dueDate: addDays(today(), 120), note: "Pflegevertrag und Blog ansprechen." }, jonas());
    expect(second).toEqual({ activityId: first.activityId, created: false });
    const entries = await db.activity.findMany({ where: { orderId: main.orderId, type: "COMMITMENT", title: { startsWith: "Folgeauftrag ansprechen" } } });
    expect(entries).toHaveLength(1);
    expect(isoDay(entries[0].dueDate!)).toBe(isoDay(addDays(today(), 120)));
    expect(entries[0].body).toBe("Pflegevertrag und Blog ansprechen.");
    expect(entries[0].ownerUserId).toBe(base.users.lead.id);
    expect(entries[0].visibility).toBe("INTERNAL");
  });
});

describe("Befugnisse je Auftrag", () => {
  const rights = { portalAccess: false, canProvideMaterial: true, canApprove: true, canApproveBudget: true, receivesInvoices: true, seesReports: true };

  it("ohne Portalzugang bleiben nur Rechnungen; der letzte Portalkontakt bleibt erhalten", async () => {
    const row = await setOrderContact({ orderId: main.orderId, contactId: tobias.contactId, rights }, jonas());
    expect(row).toMatchObject({ portalAccess: false, canProvideMaterial: false, canApprove: false, canApproveBudget: false, receivesInvoices: true, seesReports: false });
    await setOrderContact({ orderId: main.orderId, contactId: main.customer.contacts.accounting.id, rights }, jonas());
    await expect(setOrderContact({ orderId: main.orderId, contactId: marlene.contactId, rights }, jonas())).rejects.toThrow(/Mindestens ein Kontakt mit Portalzugang/);
    // Wer keinen Portalzugang mehr hat, findet auch den Nachtrag nicht mehr
    const offered = await offeredChange("Team");
    expect(await portalChange(tobias, main.orderId, offered.id)).toBeNull();
    expect(await portalChange(marlene, main.orderId, offered.id)).toMatchObject({ mayDecide: true });
  });

  it("nennt niemanden, wenn keiner über das Budget entscheidet", async () => {
    await setOrderContact({ orderId: main.orderId, contactId: marlene.contactId, rights: { ...rights, portalAccess: true, canApproveBudget: false } }, jonas());
    const offered = await db.changeRequest.findFirstOrThrow({ where: { orderId: main.orderId, status: "OFFERED" } });
    expect(await portalChange(marlene, main.orderId, offered.id)).toMatchObject({ seesPrice: false, mayDecide: false, deciders: [], netCents: null });
    await expect(portalConfirmChange(marlene, { orderId: main.orderId, changeId: offered.id, shownNetCents: 48000 })).rejects.toThrow(/Budget freigibt/);
  });
});
