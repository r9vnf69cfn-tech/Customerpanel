import { beforeAll, describe, expect, it } from "vitest";
import { addDays, today } from "@/lib/dates";
import { readStoredFile } from "@/lib/storage";
import {
  addBillablesToDraft,
  addManualLine,
  cancelInvoice,
  createInvoiceDraft,
  createManualInvoiceDraft,
  deletePayment,
  dueReminders,
  finalizeInvoice,
  finalizeProblems,
  markBillableReady,
  recordPayment,
  recordPaymentPromise,
  refreshDueBillables,
  reminderOverview,
  removeAllocation,
  sendReminder,
  setRemindersPaused,
  unallocatedPayments,
} from "@/server/billing";
import type { InvoiceSnapshot } from "@/server/documents/types";
import { isWellFormed, validateEInvoice } from "@/server/documents/xrechnung";
import type { BaseData } from "../prisma/seed/base";
import { actor, db, freshBase, mainOrder, type MainOrder } from "./helpers";

// Rechnungen und Zahlungen: freie Entwürfe, Schlussrechnung als E-Rechnung, Erinnerungsstufen,
// nicht zugeordnete Zahlungseingänge. Ergänzt tests/abnahme-finanzen.test.ts.

let base: BaseData;
let main: MainOrder;
let accounting: { userId: string; label: string };
/** Erste ausgestellte Rechnung des Auftrags (Anzahlung und freie Position) – Grundlage der späteren Abschnitte. */
let firstInvoiceId: string;

beforeAll(async () => {
  base = await freshBase();
  main = await mainOrder(base);
  accounting = actor(base.users.accounting);
});

async function billable(kind: string) {
  return db.billableItem.findFirstOrThrow({ where: { orderId: main.orderId, kind } });
}

describe("Freier Rechnungsentwurf", () => {
  let draftId: string;

  it("entsteht leer, lässt sich so nicht ausstellen und nimmt freie Positionen auf", async () => {
    const draft = await createManualInvoiceDraft({ companyId: main.customer.company.id, orderId: main.orderId }, accounting);
    draftId = draft.id;
    expect(draft.status).toBe("DRAFT");
    expect(draft.number).toBeNull();
    expect(draft.type).toBe("INVOICE");
    expect(await finalizeProblems(db, draft.id)).toContain("Die Rechnung enthält keine Position.");
    await expect(finalizeInvoice({ invoiceId: draft.id }, accounting)).rejects.toThrow(/keine Position/);

    await addManualLine({ invoiceId: draft.id, line: { title: "Workshop vor Ort", quantityMilli: 2500, unit: "Std.", unitPriceCents: 12000, taxRateBp: 1900 } }, accounting);
    const invoice = await db.invoice.findUniqueOrThrow({ where: { id: draft.id }, include: { lines: true } });
    expect(invoice.netCents).toBe(30000);
    expect(invoice.grossCents).toBe(35700);
    expect(invoice.lines[0].billableItemId).toBeNull();
    expect(await finalizeProblems(db, draft.id)).toEqual([]);
    const log = await db.auditLog.findMany({ where: { entityType: "Invoice", entityId: draft.id }, select: { action: true } });
    expect(log.map((l) => l.action).sort()).toEqual(["invoice.draft_created", "invoice.manual_line"]);
  });

  it("weist einen Auftrag eines anderen Kunden zurück", async () => {
    const other = await db.company.create({ data: { name: "Fremde Firma GmbH", number: "K-90001" } });
    await expect(createManualInvoiceDraft({ companyId: other.id, orderId: main.orderId }, accounting)).rejects.toThrow(/gehört nicht zu diesem Kunden/);
  });

  it("übernimmt eine abrechenbare Position mit Ursprung – und nie auf zwei Entwürfe", async () => {
    const deposit = await billable("DEPOSIT");
    await addBillablesToDraft({ invoiceId: draftId, billableIds: [deposit.id] }, accounting);
    const invoice = await db.invoice.findUniqueOrThrow({ where: { id: draftId }, include: { lines: { orderBy: { sortOrder: "asc" } } } });
    const agreed = invoice.lines.find((l) => l.billableItemId === deposit.id);
    expect(agreed?.netCents).toBe(144000);
    expect(agreed?.sourceLabel).toBeTruthy();
    expect(invoice.netCents).toBe(174000);
    // Vereinbarte Positionen stehen vor den freien Zeilen
    expect(invoice.lines.map((l) => !!l.billableItemId)).toEqual([true, false]);
    // Wiederholung legt nichts doppelt an; in einen zweiten Entwurf gerät die Position nicht
    await addBillablesToDraft({ invoiceId: draftId, billableIds: [deposit.id] }, accounting);
    expect(await db.invoiceLine.count({ where: { invoiceId: draftId } })).toBe(2);
    await expect(createInvoiceDraft({ billableIds: [deposit.id] }, accounting)).rejects.toThrow(/Rechnungsentwurf/);
    const second = await createManualInvoiceDraft({ companyId: main.customer.company.id }, accounting);
    await expect(addBillablesToDraft({ invoiceId: second.id, billableIds: [deposit.id] }, accounting)).rejects.toThrow(/anderen Rechnungsentwurf/);
    // Geplante Positionen sind nicht übernehmbar
    const final = await billable("FINAL");
    expect(final.status).toBe("PLANNED");
    await expect(addBillablesToDraft({ invoiceId: draftId, billableIds: [final.id] }, accounting)).rejects.toThrow();
  });

  it("stellt den gemischten Entwurf aus und markiert die vereinbarte Position als berechnet", async () => {
    const result = await finalizeInvoice({ invoiceId: draftId }, accounting);
    expect(result.alreadyIssued).toBe(false);
    expect(result.invoice.number).toMatch(/^RE-\d{4}-0001$/);
    firstInvoiceId = draftId;
    expect((await billable("DEPOSIT")).status).toBe("INVOICED");
    await expect(addManualLine({ invoiceId: draftId, line: { title: "Nachtrag", quantityMilli: 1000, unit: "Pauschal", unitPriceCents: 100, taxRateBp: 1900 } }, accounting)).rejects.toThrow(/nur im Entwurf/);
  });
});

describe("Schlussrechnung als E-Rechnung", () => {
  let finalId: string;

  it("zieht die Teilrechnung mit negativer Menge und positivem Einzelpreis ab und erzeugt eine gültige XRechnung", async () => {
    const final = await billable("FINAL");
    await markBillableReady({ billableId: final.id, reason: "Abnahme im Termin bestätigt" }, accounting);
    const draft = await createInvoiceDraft({ billableIds: [final.id] }, accounting);
    finalId = draft.id;
    const lines = await db.invoiceLine.findMany({ where: { invoiceId: draft.id }, orderBy: { sortOrder: "asc" } });
    expect(lines.map((l) => [l.kind, l.quantityMilli, l.unitPriceCents, l.netCents])).toEqual([
      ["ITEM", 1000, 480000, 480000],
      ["DEDUCTION", -1000, 144000, -144000],
    ]);
    const issued = await finalizeInvoice({ invoiceId: draft.id }, accounting);
    expect(issued.invoice.netCents).toBe(336000);
    expect(issued.invoice.grossCents).toBe(399840);
    const invoice = await db.invoice.findUniqueOrThrow({ where: { id: draft.id } });
    const figures = (invoice.snapshot as unknown as InvoiceSnapshot).figures;
    expect(validateEInvoice(figures)).toEqual([]);
    expect(invoice.xmlFileId).toBeTruthy();
    const xml = (await readStoredFile((await db.fileAsset.findUniqueOrThrow({ where: { id: invoice.xmlFileId! } })).storageKey)).toString("utf8");
    expect(isWellFormed(xml)).toBe(true);
    expect(xml).toContain('<cbc:PriceAmount currencyID="EUR">1440.00</cbc:PriceAmount>');
    expect(xml).not.toContain('<cbc:PriceAmount currencyID="EUR">-');
    expect(xml).toContain('<cbc:TaxInclusiveAmount currencyID="EUR">3998.40</cbc:TaxInclusiveAmount>');
  });

  it("kehrt beim Storno alle Zeilen um, ohne negative Einzelpreise", async () => {
    const result = await cancelInvoice({ invoiceId: finalId, reason: "Leistungsdatum falsch" }, accounting);
    const storno = await db.invoice.findUniqueOrThrow({ where: { id: result.cancellationId }, include: { lines: { orderBy: { sortOrder: "asc" } } } });
    expect(storno.netCents).toBe(-336000);
    expect(storno.lines.map((l) => [l.quantityMilli, l.unitPriceCents, l.netCents])).toEqual([
      [-1000, 480000, -480000],
      [1000, 144000, 144000],
    ]);
    expect((await billable("FINAL")).status).toBe("READY");
    // Der Stornobeleg ist selbst eine E-Rechnung: Belegart 384 mit Bezug auf die stornierte Rechnung.
    expect(storno.xmlFileId).toBeTruthy();
    const xml = (await readStoredFile((await db.fileAsset.findUniqueOrThrow({ where: { id: storno.xmlFileId! } })).storageKey)).toString("utf8");
    const original = await db.invoice.findUniqueOrThrow({ where: { id: finalId } });
    expect(isWellFormed(xml)).toBe(true);
    expect(xml).toContain("<cbc:InvoiceTypeCode>384</cbc:InvoiceTypeCode>");
    expect(xml).toContain(`<cac:InvoiceDocumentReference><cbc:ID>${original.number}</cbc:ID>`);
    expect(xml).not.toContain('<cbc:PriceAmount currencyID="EUR">-');
  });
});

describe("Erinnerungsstufen", () => {
  let invoiceId: string;

  it("zeigt je überfälliger Rechnung die nächste Stufe und wann sie fällig ist", async () => {
    invoiceId = firstInvoiceId;
    // Noch nicht überfällig: keine Zeile, keine Erinnerung möglich
    expect(await reminderOverview(db, today(), { id: invoiceId })).toEqual([]);
    await expect(sendReminder({ invoiceId, level: 1 }, accounting)).rejects.toThrow(/noch nicht überfällig/);

    await db.invoice.update({ where: { id: invoiceId }, data: { dueDate: addDays(today(), -3) } });
    let [row] = await reminderOverview(db, today(), { id: invoiceId });
    expect(row).toMatchObject({ daysOverdue: 3, nextLevel: 1, nextLevelInDays: 4, due: false, paused: false, sent: [] });
    expect(row.recipient).toMatch(/@lindgruen-gartenbau\.example$/);

    await db.invoice.update({ where: { id: invoiceId }, data: { dueDate: addDays(today(), -8) } });
    [row] = await reminderOverview(db, today(), { id: invoiceId });
    expect(row).toMatchObject({ daysOverdue: 8, nextLevel: 1, nextLevelInDays: 0, due: true });
  });

  it("hält die Reihenfolge der Stufen ein und versendet jede nur einmal", async () => {
    await expect(sendReminder({ invoiceId, level: 2 }, accounting)).rejects.toThrow(/steht noch die 1\. Erinnerung aus/);
    await expect(sendReminder({ invoiceId, level: 9 }, accounting)).rejects.toThrow(/nicht vorgesehen/);
    const sent = await sendReminder({ invoiceId, level: 1 }, accounting);
    expect(sent.sentTo).toMatch(/@lindgruen-gartenbau\.example$/);
    await expect(sendReminder({ invoiceId, level: 1 }, accounting)).rejects.toThrow(/bereits versendet/);
    const [row] = await reminderOverview(db, today(), { id: invoiceId });
    expect(row.sent.map((s) => s.level)).toEqual([1]);
    // Frist laut Regel wäre in 13 Tagen; der Abstand zur gerade versendeten Erinnerung (14 Tage) geht vor
    expect(row).toMatchObject({ nextLevel: 2, nextLevelInDays: 14, due: false });
    expect(row.nextLevelFrom).toEqual(addDays(today(), 14));
    expect(await db.outboxMessage.count({ where: { relatedType: "Invoice", relatedId: invoiceId } })).toBe(1);
  });

  it("ruht bei Zahlungszusage und bei Pause – und zeigt beides in der Übersicht", async () => {
    await db.invoice.update({ where: { id: invoiceId }, data: { dueDate: addDays(today(), -30) } });
    let [row] = await reminderOverview(db, today(), { id: invoiceId });
    // 30 Tage überfällig, aber die erste Erinnerung ging erst heute hinaus: Die Mahnung wartet den Abstand ab
    expect(row).toMatchObject({ nextLevel: 2, due: false, nextLevelInDays: 14 });
    expect(await dueReminders(db, new Date())).toEqual([]);
    await db.invoiceReminder.updateMany({ where: { invoiceId }, data: { sentAt: addDays(new Date(), -20) } });
    [row] = await reminderOverview(db, today(), { id: invoiceId });
    expect(row).toMatchObject({ nextLevel: 2, due: true, nextLevelInDays: 0 });
    expect((await dueReminders(db, new Date())).map((d) => [d.invoiceId, d.level])).toEqual([[invoiceId, 2]]);

    await recordPaymentPromise({ invoiceId, promisedDate: addDays(today(), 4), amountCents: 20000, note: "Telefonat mit der Buchhaltung" }, accounting);
    [row] = await reminderOverview(db, today(), { id: invoiceId });
    expect(row).toMatchObject({ due: false, paused: true });
    expect(row.promise).toMatchObject({ amountCents: 20000, note: "Telefonat mit der Buchhaltung" });
    await expect(sendReminder({ invoiceId, level: 2 }, accounting)).rejects.toThrow(/pausiert/);

    // Pause aufheben nimmt auch die Frist der Zusage zurück
    await setRemindersPaused({ invoiceId, paused: false }, accounting);
    [row] = await reminderOverview(db, today(), { id: invoiceId });
    expect(row).toMatchObject({ due: true, paused: false });
    await setRemindersPaused({ invoiceId, paused: true, note: "Reklamation in Klärung" }, accounting);
    [row] = await reminderOverview(db, today(), { id: invoiceId });
    expect(row).toMatchObject({ due: false, paused: true, pauseNote: "Reklamation in Klärung" });
    await setRemindersPaused({ invoiceId, paused: false }, accounting);
  });

  it("pausiert nur offene, vorhandene Rechnungen", async () => {
    await expect(setRemindersPaused({ invoiceId: "gibt-es-nicht", paused: true, note: "x" }, accounting)).rejects.toThrow(/nicht gefunden/);
    const storno = await db.invoice.findFirstOrThrow({ where: { type: "CANCELLATION" } });
    await expect(setRemindersPaused({ invoiceId: storno.id, paused: true, note: "x" }, accounting)).rejects.toThrow(/nicht offen/);
  });
});

describe("Zahlungseingänge ohne oder mit teilweiser Zuordnung", () => {
  let invoiceId: string;
  let paymentId: string;

  it("führt einen Eingang ohne Zuordnung als offenen Rest und protokolliert ihn", async () => {
    invoiceId = firstInvoiceId;
    const result = await recordPayment({ receivedOn: today(), amountCents: 50000, reference: "ohne Nummer", payerName: "Unbekannt", allocations: [] }, accounting);
    paymentId = result.payment.id;
    expect(result.unallocatedCents).toBe(50000);
    expect(await unallocatedPayments(db)).toEqual([{ paymentId, freeCents: 50000 }]);
    expect(await db.auditLog.count({ where: { entityType: "Payment", entityId: paymentId, action: "payment.recorded" } })).toBe(1);
  });

  it("zeigt nach einer Teilzuordnung nur noch den Rest", async () => {
    const second = await recordPayment({ receivedOn: today(), amountCents: 30000, reference: "Abschlag", payerName: "Lindgrün", companyId: main.customer.company.id, allocations: [{ invoiceId, amountCents: 20000 }] }, accounting);
    expect(second.unallocatedCents).toBe(10000);
    const free = await unallocatedPayments(db);
    expect(free).toContainEqual({ paymentId: second.payment.id, freeCents: 10000 });
    expect(free).toContainEqual({ paymentId, freeCents: 50000 });
    const invoice = await db.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
    expect(invoice.status).toBe("PARTIALLY_PAID");
    expect(invoice.paidCents).toBe(20000);

    // Ein zugeordneter Eingang lässt sich nicht entfernen – erst die Zuordnung lösen
    await expect(deletePayment(second.payment.id, accounting)).rejects.toThrow(/zuerst die Zuordnungen/);
    const allocation = await db.paymentAllocation.findFirstOrThrow({ where: { paymentId: second.payment.id } });
    await removeAllocation(allocation.id, accounting);
    const reopened = await db.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
    expect(reopened.status).toBe("ISSUED");
    expect(reopened.paidCents).toBe(0);
    expect((await deletePayment(second.payment.id, accounting)).deleted).toBe(true);
    expect(await db.payment.count({ where: { id: second.payment.id } })).toBe(0);
    expect(await db.auditLog.count({ where: { entityType: "Payment", entityId: second.payment.id, action: "payment.deleted" } })).toBe(1);
    // Wiederholung ändert nichts
    expect((await deletePayment(second.payment.id, accounting)).deleted).toBe(false);
  });
});

describe("Zahlungsschritte mit Termin", () => {
  it("werden am Termin abrechenbar, ohne dass ein Beleg entsteht", async () => {
    const final = await billable("FINAL");
    await db.billableItem.update({ where: { id: final.id }, data: { status: "PLANNED", readyAt: null, trigger: "DATE", plannedDate: addDays(today(), 1) } });
    const before = await db.invoice.count();
    expect(await refreshDueBillables(db, today())).toBe(0);
    expect((await billable("FINAL")).status).toBe("PLANNED");
    await db.billableItem.update({ where: { id: final.id }, data: { plannedDate: today() } });
    expect(await refreshDueBillables(db, today())).toBe(1);
    expect((await billable("FINAL")).status).toBe("READY");
    expect(await refreshDueBillables(db, today())).toBe(0);
    expect(await db.invoice.count()).toBe(before);
  });
});
