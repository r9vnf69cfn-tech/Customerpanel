import { beforeAll, describe, expect, it } from "vitest";
import { addDays, addMonths, isoDay, startOfMonth, today } from "@/lib/dates";
import { readStoredFile } from "@/lib/storage";
import {
  cancelInvoice,
  createInvoiceDraft,
  dueReminders,
  finalizeInvoice,
  orderFinance,
  recordPayment,
  recordPaymentPromise,
  sendReminder,
  suggestAllocations,
} from "@/server/billing";
import { applyChangeRequest, confirmChangeRequest, createChangeRequest, offerChangeRequest } from "@/server/changes";
import { buildXRechnung, isWellFormed, validateEInvoice } from "@/server/documents/xrechnung";
import type { InvoiceSnapshot } from "@/server/documents/types";
import type { BaseData } from "../prisma/seed/base";
import { actor, db, freshBase, mainOrder, type MainOrder } from "./helpers";

let base: BaseData;
let main: MainOrder;
let accounting: { userId: string; label: string };

beforeAll(async () => {
  base = await freshBase();
  main = await mainOrder(base);
  accounting = actor(base.users.accounting);
});

async function billable(kind: string) {
  return db.billableItem.findFirstOrThrow({ where: { orderId: main.orderId, kind } });
}

describe("Abnahme 7 und 8 – Anzahlung, parallele Ausstellung, eingefrorenes Dokument", () => {
  let depositId: string;
  let depositNumber: string;
  let pdfSha: string;

  it("bereitet die Teilrechnung über 1.440 € netto vor und lässt die Position in keinen zweiten Entwurf", async () => {
    const deposit = await billable("DEPOSIT");
    const draft = await createInvoiceDraft({ billableIds: [deposit.id] }, accounting);
    depositId = draft.id;
    const invoice = await db.invoice.findUniqueOrThrow({ where: { id: draft.id }, include: { lines: true } });
    expect(invoice.type).toBe("PARTIAL");
    expect(invoice.netCents).toBe(144000);
    expect(invoice.taxCents).toBe(27360);
    expect(invoice.grossCents).toBe(171360);
    expect(invoice.number).toBeNull();
    await expect(createInvoiceDraft({ billableIds: [deposit.id] }, accounting)).rejects.toThrow(/Rechnungsentwurf/);
  });

  it("stellt bei zwei gleichzeitigen Versuchen genau eine Rechnung mit einer Nummer aus", async () => {
    const results = await Promise.all([finalizeInvoice({ invoiceId: depositId }, accounting), finalizeInvoice({ invoiceId: depositId }, accounting)]);
    expect(results.filter((r) => r.alreadyIssued).length).toBe(1);
    const invoice = await db.invoice.findUniqueOrThrow({ where: { id: depositId } });
    expect(invoice.status).toBe("ISSUED");
    expect(invoice.number).toMatch(/^RE-\d{4}-0001$/);
    depositNumber = invoice.number!;
    expect(await db.invoice.count({ where: { number: { not: null } } })).toBe(1);
    const sequence = await db.numberSequence.findUniqueOrThrow({ where: { key: "INVOICE" } });
    expect(sequence.nextValue).toBe(2);
    expect((await billable("DEPOSIT")).status).toBe("INVOICED");
    const pdf = await db.fileAsset.findUniqueOrThrow({ where: { id: invoice.pdfFileId! } });
    pdfSha = pdf.sha256;
    expect(pdf.category).toBe("INVOICE_PDF");
    expect((await readStoredFile(pdf.storageKey)).subarray(0, 5).toString()).toBe("%PDF-");
  });

  it("legt eine gültige XRechnung zur Rechnung ab", async () => {
    const invoice = await db.invoice.findUniqueOrThrow({ where: { id: depositId } });
    expect(invoice.xmlFileId).toBeTruthy();
    const xml = (await readStoredFile((await db.fileAsset.findUniqueOrThrow({ where: { id: invoice.xmlFileId! } })).storageKey)).toString("utf8");
    expect(isWellFormed(xml)).toBe(true);
    expect(xml).toContain("<cbc:InvoiceTypeCode>326</cbc:InvoiceTypeCode>");
    expect(xml).toContain(`<cbc:ID>${invoice.number}</cbc:ID>`);
    expect(xml).toContain('<cbc:TaxInclusiveAmount currencyID="EUR">1713.60</cbc:TaxInclusiveAmount>');
    const figures = (invoice.snapshot as unknown as InvoiceSnapshot).figures;
    expect(validateEInvoice(figures)).toEqual([]);
    expect(buildXRechnung(figures).errors).toEqual([]);
  });

  it("ändert das ausgestellte Dokument nicht, wenn sich Adresse, Preis oder Agenturdaten später ändern", async () => {
    await db.billingAddress.updateMany({ where: { companyId: main.customer.company.id }, data: { street: "Neue Allee 99", city: "Hamburg" } });
    await db.company.update({ where: { id: main.customer.company.id }, data: { name: "Lindgrün Umbenannt AG" } });
    await db.agencySettings.update({ where: { id: "agency" }, data: { name: "Andere Agentur", street: "Woanders 1", iban: "DE89370400440532013000" } });
    await db.priceVersion.updateMany({ where: { serviceId: base.services.website.id }, data: { unitPriceCents: 999900 } });
    const invoice = await db.invoice.findUniqueOrThrow({ where: { id: depositId } });
    const snapshot = invoice.snapshot as unknown as InvoiceSnapshot;
    expect(snapshot.document.recipientLines.join(" ")).toContain("Am Mühlenbach 7");
    expect(snapshot.document.recipientLines.join(" ")).not.toContain("Neue Allee");
    expect(snapshot.document.agency.name).toBe("Shield Digital");
    expect(snapshot.figures.netCents).toBe(144000);
    const pdf = await db.fileAsset.findUniqueOrThrow({ where: { id: invoice.pdfFileId! } });
    expect(pdf.sha256).toBe(pdfSha);
    expect(invoice.netCents).toBe(144000);
    // Ein dritter Ausstellungsversuch liefert weiterhin dieselbe Rechnung
    const again = await finalizeInvoice({ invoiceId: depositId }, accounting);
    expect(again.alreadyIssued).toBe(true);
    expect(again.invoice.number).toBe(depositNumber);
    // Stammdaten zurücksetzen, damit die folgenden Tests mit den echten Werten arbeiten
    await db.agencySettings.update({ where: { id: "agency" }, data: { name: "Shield Digital", street: "Lindenstraße 14", iban: "DE02 1203 0000 0000 2020 51" } });
    await db.priceVersion.updateMany({ where: { serviceId: base.services.website.id }, data: { unitPriceCents: 480000 } });
  });
});

describe("Abnahme 9 – Teilzahlung, Sammelüberweisung, Zahlungszusage", () => {
  let depositId: string;
  let changeInvoiceId: string;

  it("mindert den offenen Betrag durch eine Teilzahlung", async () => {
    const deposit = await db.invoice.findFirstOrThrow({ where: { orderId: main.orderId, type: "PARTIAL" } });
    depositId = deposit.id;
    const result = await recordPayment({ receivedOn: today(), amountCents: 100000, reference: `Anzahlung ${deposit.number}`, payerName: "Lindgrün GmbH", companyId: main.customer.company.id, allocations: [{ invoiceId: deposit.id, amountCents: 100000 }] }, accounting);
    expect(result.unallocatedCents).toBe(0);
    const after = await db.invoice.findUniqueOrThrow({ where: { id: deposit.id } });
    expect(after.status).toBe("PARTIALLY_PAID");
    expect(after.paidCents).toBe(100000);
    expect(after.grossCents - after.paidCents).toBe(71360);
    // Mehr als offen lässt sich nicht zuordnen
    await expect(recordPayment({ receivedOn: today(), amountCents: 80000, allocations: [{ invoiceId: deposit.id, amountCents: 80000 }] }, accounting)).rejects.toThrow(/nur noch/);
  });

  it("gleicht mit einer Sammelüberweisung zwei Rechnungen aus", async () => {
    // Zweite Rechnung: bestätigter Nachtrag
    const lead = actor(base.users.lead);
    const change = await createChangeRequest({ orderId: main.orderId, title: "Zusätzliche Unterseite „Karriere“", addition: "Eine weitere Unterseite.", domain: "WEBSITE", unitPriceCents: 48000, unit: "Seite", deliverableTitles: ["Karriere"], deliverableKind: "PAGE" }, lead);
    await offerChangeRequest(change.id, lead);
    await confirmChangeRequest({ changeId: change.id, confirmedByName: "Marlene Hofstetter", method: "Telefon", note: "Am Telefon bestätigt, E-Mail folgt." }, lead);
    await applyChangeRequest(change.id, lead);
    const changeBillable = await db.billableItem.findUniqueOrThrow({ where: { uniqueKey: `change:${change.id}` } });
    const draft = await createInvoiceDraft({ billableIds: [changeBillable.id] }, accounting);
    await finalizeInvoice({ invoiceId: draft.id }, accounting);
    changeInvoiceId = draft.id;
    const changeInvoice = await db.invoice.findUniqueOrThrow({ where: { id: draft.id } });
    expect(changeInvoice.type).toBe("INVOICE");
    expect(changeInvoice.grossCents).toBe(57120);
    const deposit = await db.invoice.findUniqueOrThrow({ where: { id: depositId } });

    // Vorschlag aus dem Verwendungszweck: beide Rechnungsnummern erkannt
    const suggestions = await suggestAllocations(db, { amountCents: 71360 + 57120, reference: `${deposit.number} und ${changeInvoice.number}`, companyId: main.customer.company.id });
    expect(suggestions.map((a) => a.amountCents).sort()).toEqual([57120, 71360]);
    expect(suggestions[0].reason).toMatch(/Sammelüberweisung/);

    const result = await recordPayment({ receivedOn: today(), amountCents: 128480, reference: `${deposit.number} und ${changeInvoice.number}`, companyId: main.customer.company.id, allocations: suggestions.map((a) => ({ invoiceId: a.invoiceId, amountCents: a.amountCents })) }, accounting);
    expect(result.unallocatedCents).toBe(0);
    expect((await db.invoice.findUniqueOrThrow({ where: { id: depositId } })).status).toBe("PAID");
    expect((await db.invoice.findUniqueOrThrow({ where: { id: changeInvoiceId } })).status).toBe("PAID");
    expect(await db.paymentAllocation.count({ where: { paymentId: result.payment.id } })).toBe(2);
  });

  it("verbucht dieselbe importierte Zahlung nicht zweimal", async () => {
    const before = await db.payment.count();
    const input = { receivedOn: today(), amountCents: 1000, importKey: "bank:2026-12-01:0001", allocations: [] };
    const first = await recordPayment(input, accounting);
    const second = await recordPayment(input, accounting);
    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(true);
    expect(await db.payment.count()).toBe(before + 1);
  });

  it("pausiert die Mahnung durch eine Zahlungszusage", async () => {
    // Überfällige Rechnung: Schlussrechnung vorzeitig freigegeben und rückdatiert
    const final = await billable("FINAL");
    await db.billableItem.update({ where: { id: final.id }, data: { status: "READY", readyAt: new Date() } });
    const draft = await createInvoiceDraft({ billableIds: [final.id] }, accounting);
    await finalizeInvoice({ invoiceId: draft.id }, accounting);
    await db.invoice.update({ where: { id: draft.id }, data: { dueDate: addDays(today(), -10) } });
    // Wie alle Aufrufer: der Kalendertag der Agentur, kein Zeitpunkt (sonst kippt der Vergleich um Mitternacht).
    const now = today();
    let due = await dueReminders(db, now);
    expect(due.map((d) => [d.invoiceId, d.level])).toEqual([[draft.id, 1]]);
    await recordPaymentPromise({ invoiceId: draft.id, promisedDate: addDays(today(), 5), note: "Überweisung nach Monatsabschluss" }, accounting);
    due = await dueReminders(db, now);
    expect(due).toEqual([]);
    await expect(sendReminder({ invoiceId: draft.id, level: 1 }, accounting)).rejects.toThrow(/pausiert/);
    // Nach Ablauf der Zusage ist die Erinnerung wieder fällig – und geht je Stufe nur einmal hinaus
    await db.invoice.update({ where: { id: draft.id }, data: { remindersPausedUntil: addDays(today(), -1) } });
    expect((await dueReminders(db, now)).length).toBe(1);
    await sendReminder({ invoiceId: draft.id, level: 1 }, accounting);
    await expect(sendReminder({ invoiceId: draft.id, level: 1 }, accounting)).rejects.toThrow(/bereits versendet/);
    expect(await dueReminders(db, now)).toEqual([]);
  });

  it("berücksichtigt die Teilrechnung in der Schlussrechnung und rechnet nichts doppelt ab", async () => {
    const final = await db.invoice.findFirstOrThrow({ where: { orderId: main.orderId, type: "FINAL" }, include: { lines: { orderBy: { sortOrder: "asc" } } } });
    expect(final.lines.map((l) => [l.kind, l.netCents])).toEqual([
      ["ITEM", 480000],
      ["DEDUCTION", -144000],
    ]);
    expect(final.netCents).toBe(336000);
    expect(final.grossCents).toBe(399840);
    const invoices = await db.invoice.findMany({ where: { orderId: main.orderId, status: { not: "CANCELLED" }, type: { not: "CANCELLATION" } } });
    // Anzahlung + Nachtrag + Schlussrechnung = ursprünglicher Auftragswert + Nachtrag
    expect(invoices.reduce((sum, i) => sum + i.netCents, 0)).toBe(480000 + 48000);
    const finance = await orderFinance(db, main.orderId, new Date());
    expect(finance.invoicedNetCents).toBe(528000);
    expect(finance.readyCents).toBe(0);
    expect(finance.plannedCents).toBe(0);
    // Die Anzahlung kann nicht storniert werden, solange die Schlussrechnung sie abzieht
    const deposit = await db.invoice.findFirstOrThrow({ where: { orderId: main.orderId, type: "PARTIAL" } });
    await expect(cancelInvoice({ invoiceId: deposit.id, reason: "Test" }, accounting)).rejects.toThrow(/Schlussrechnung/);
  });

  it("storniert mit eigenem Beleg und Ursprungsbezug und gibt die Position wieder frei", async () => {
    const final = await db.invoice.findFirstOrThrow({ where: { orderId: main.orderId, type: "FINAL" } });
    const result = await cancelInvoice({ invoiceId: final.id, reason: "Leistungszeitraum falsch angegeben" }, accounting);
    const storno = await db.invoice.findUniqueOrThrow({ where: { id: result.cancellationId } });
    expect(storno.type).toBe("CANCELLATION");
    expect(storno.number).toMatch(/^RK-/);
    expect(storno.relatedInvoiceId).toBe(final.id);
    expect(storno.netCents).toBe(-336000);
    expect((await db.invoice.findUniqueOrThrow({ where: { id: final.id } })).status).toBe("CANCELLED");
    expect((await billable("FINAL")).status).toBe("READY");
    const finance = await orderFinance(db, main.orderId, new Date());
    expect(finance.invoicedNetCents).toBe(192000);
    expect(finance.readyCents).toBe(336000);
  });
});

describe("Abnahme 10 – wiederholter Monatslauf", () => {
  it("legt Aufgaben, Kontingent, Berichtszeitraum und abrechenbare Position je Monat genau einmal an", async () => {
    const { ensurePeriod, runMonthly } = await import("@/server/contracts");
    const { runScheduledTriggers } = await import("@/server/automation");
    const contract = await db.contract.findFirstOrThrow({ where: { orderId: main.orderId } });
    const periodStart = startOfMonth(contract.startDate);
    // Fünf parallele und zwei weitere nacheinander
    await Promise.all([1, 2, 3, 4, 5].map(() => ensurePeriod(contract.id, periodStart)));
    await ensurePeriod(contract.id, periodStart);
    await ensurePeriod(contract.id, periodStart);
    const periods = await db.contractPeriod.findMany({ where: { contractId: contract.id } });
    expect(periods).toHaveLength(1);
    expect(periods[0].priceCents).toBe(65000);
    expect(periods[0].includedMinutes).toBe(300);
    // Solange die Einrichtung der Kampagnen läuft, gibt es noch nichts laufend zu betreuen.
    expect(await db.task.count({ where: { contractPeriodId: periods[0].id } })).toBe(0);
    const { completeMilestone } = await import("@/server/tasks");
    for (const milestone of await db.milestone.findMany({ where: { orderItemId: contract.orderItemId, status: "PLANNED" } })) await completeMilestone({ milestoneId: milestone.id, force: true }, accounting);
    // Mit dem Abschluss der Einrichtung entstehen die Aufgaben des Monats – auch parallel nur einmal.
    await Promise.all([1, 2, 3].map(() => ensurePeriod(contract.id, periodStart)));
    expect(await db.task.count({ where: { contractPeriodId: periods[0].id } })).toBe(4);
    expect(await db.report.count({ where: { orderId: main.orderId } })).toBe(1);
    expect(await db.billableItem.count({ where: { sourceType: "CONTRACT_PERIOD", orderId: main.orderId } })).toBe(1);

    // Der zeitgesteuerte Lauf am Monatsersten – mehrfach und parallel
    const at = new Date(Date.UTC(periodStart.getUTCFullYear(), periodStart.getUTCMonth(), 1, 9, 0, 0));
    await Promise.all([runScheduledTriggers(at), runScheduledTriggers(at), runMonthly(at)]);
    await runScheduledTriggers(at);
    expect(await db.contractPeriod.count({ where: { contractId: contract.id } })).toBe(1);
    expect(await db.task.count({ where: { contractPeriodId: periods[0].id } })).toBe(4);
    expect(await db.report.count({ where: { orderId: main.orderId } })).toBe(1);
    expect(await db.billableItem.count({ where: { sourceType: "CONTRACT_PERIOD", orderId: main.orderId } })).toBe(1);
    expect(await db.invoice.count({ where: { lines: { some: { billableItem: { sourceType: "CONTRACT_PERIOD" } } } } })).toBe(0);

    // Folgemonat: genau ein weiterer Satz
    const next = addMonths(periodStart, 1);
    const atNext = new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth(), 1, 9, 0, 0));
    await Promise.all([runScheduledTriggers(atNext), runScheduledTriggers(atNext)]);
    expect(await db.contractPeriod.count({ where: { contractId: contract.id } })).toBe(2);
    expect(await db.task.count({ where: { contractPeriod: { contractId: contract.id } } })).toBe(8);
    expect(await db.report.count({ where: { orderId: main.orderId } })).toBe(2);
    const runs = await db.automationRun.findMany({ where: { rule: { key: "new_care_month" }, isTest: false } });
    expect(runs.map((r) => r.status).sort()).toEqual(["SUCCESS"]);
    expect(isoDay(next)).toBe(isoDay(startOfMonth(next)));
  });
});
