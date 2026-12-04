import { strFromU8, unzipSync } from "fflate";
import { beforeAll, describe, expect, it } from "vitest";
import { addDays, formatDay, isoDay, startOfMonth, today } from "@/lib/dates";
import { canUserViewFile } from "@/lib/files";
import type { RoleKey } from "@/lib/permissions";
import type { SessionUser } from "@/lib/session";
import { storeFile } from "@/lib/storage";
import { buildAccountingExport, checkXRechnung, createAccountingExport, exportLog, toCsv } from "@/server/accounting-export";
import { addManualLine, allocatePayment, createInvoiceDraft, createManualInvoiceDraft, finalizeInvoice, orderFinance, recordPayment, recordPaymentPromise } from "@/server/billing";
import type { InvoiceSnapshot } from "@/server/documents/types";
import { buildXRechnung } from "@/server/documents/xrechnung";
import { createExpense, deleteExpense, expensesByOrder, expenseTotals, setExpensePaid, updateExpense } from "@/server/expenses";
import { LIQUIDITY_DEFAULTS, liquidityPeriods, liquidityPreview, type LiquidityAssumptions } from "@/server/liquidity";
import { commitPaymentImport, detectMapping, parseAmount, parseBankDate, parseCsv, previewPaymentImport, startPaymentImport, updateImportMapping } from "@/server/payment-import";
import { projectProfit } from "@/server/project-profit";
import type { BaseData } from "../prisma/seed/base";
import { actor, db, freshBase, mainOrder, type MainOrder } from "./helpers";

// Finanzen II: Ausgaben, Projektertrag, Liquiditätsvorschau, Buchhaltungsexport und Zahlungsimport.
// Die Abschnitte bauen aufeinander auf (ein Auftrag, eine Anzahlungsrechnung, eine Rechnung über
// durchlaufendes Werbebudget).

let base: BaseData;
let main: MainOrder;
let accounting: { userId: string; label: string };
let depositInvoiceId: string;
let depositNumber: string;
let mediaInvoiceId: string;
let freelancerExpenseId: string;
const now = today();
const PDF = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n");

function sessionUser(slot: keyof BaseData["users"], role: RoleKey): SessionUser {
  const u = base.users[slot];
  return { id: u.id, name: u.name, email: u.email, role, title: null, extraPermissions: [], deniedPermissions: [], twoFactorEnabled: false, contactId: null, companyId: null, uiPrefs: {} };
}

const receipt = (userId: string) => storeFile({ name: "eingangsrechnung.pdf", type: "application/pdf", buffer: PDF, category: "RECEIPT", uploadedByUserId: userId, trusted: true });

beforeAll(async () => {
  base = await freshBase();
  main = await mainOrder(base);
  accounting = actor(base.users.accounting);

  // Anzahlung der Website berechnen und ausstellen
  const deposit = await db.billableItem.findFirstOrThrow({ where: { orderId: main.orderId, kind: "DEPOSIT" } });
  const draft = await createInvoiceDraft({ billableIds: [deposit.id] }, accounting);
  const issued = await finalizeInvoice({ invoiceId: draft.id }, accounting);
  depositInvoiceId = issued.invoice.id;
  depositNumber = issued.invoice.number!;

  // Werbebudget, das ausnahmsweise über die Agentur läuft: durchlaufender Posten
  const mediaDraft = await createManualInvoiceDraft({ companyId: main.customer.company.id, orderId: main.orderId }, accounting);
  await addManualLine({ invoiceId: mediaDraft.id, line: { title: "Werbebudget Google Ads (verauslagt)", quantityMilli: 1000, unit: "pauschal", unitPriceCents: 30000, taxRateBp: 1900, costKind: "MEDIA_BUDGET" } }, accounting);
  mediaInvoiceId = (await finalizeInvoice({ invoiceId: mediaDraft.id }, accounting)).invoice.id;
});

describe("Ausgaben", () => {
  it("entstehen mit Beleg, zählen je Auftrag und lassen sich ändern, bezahlen und entfernen", async () => {
    const file = await receipt(accounting.userId);
    const expense = await createExpense({ vendor: "Timo Aksoy Webentwicklung", category: "Freelancer", description: "Umsetzung Startseite", date: addDays(now, -3), netCents: 50000, taxCents: 9500, vendorInvoiceNo: "TA-118", orderId: main.orderId, receiptFileId: file.id }, accounting);
    freelancerExpenseId = expense.id;
    expect(expense.companyId).toBe(main.customer.company.id);
    expect(expense.paidOn).toBeNull();

    // Derselbe Beleg kann nicht an einer zweiten Ausgabe hängen, ein fremder Upload gar nicht.
    await expect(createExpense({ vendor: "Doppelt", category: "Sonstiges", date: now, netCents: 100, receiptFileId: file.id }, accounting)).rejects.toThrow(/bereits an einer anderen Ausgabe/);
    const foreign = await receipt(base.users.lead.id);
    await expect(createExpense({ vendor: "Fremd", category: "Sonstiges", date: now, netCents: 100, receiptFileId: foreign.id }, accounting)).rejects.toThrow(/nicht von Ihnen hochgeladen/);
    const other = await storeFile({ name: "logo.png", type: "image/png", buffer: PDF, category: "MATERIAL", uploadedByUserId: accounting.userId, trusted: true });
    await expect(createExpense({ vendor: "Kein Beleg", category: "Sonstiges", date: now, netCents: 100, receiptFileId: other.id }, accounting)).rejects.toThrow(/Beleg wurde nicht gefunden/);
    await expect(createExpense({ vendor: "Zukunft", category: "Sonstiges", date: addDays(now, 2), netCents: 100 }, accounting)).rejects.toThrow(/Zukunft/);

    // Ausgelegtes Werbebudget und eine allgemeine Ausgabe ohne Auftrag
    await createExpense({ vendor: "Google Ireland Ltd.", category: "Werbekosten", date: addDays(now, -2), netCents: 30000, taxCents: 0, orderId: main.orderId, paidOn: addDays(now, -2) }, accounting);
    const office = await createExpense({ vendor: "Papier & Co.", category: "Büro", date: addDays(now, -1), netCents: 4000, taxCents: 760 }, accounting);

    const updated = await updateExpense(office.id, { vendor: "Papier & Co. KG", category: "Büro", date: addDays(now, -1), netCents: 4200, taxCents: 798 }, accounting);
    expect(updated.netCents).toBe(4200);
    const paid = await setExpensePaid(office.id, now, accounting);
    expect(isoDay(paid.paidOn)).toBe(isoDay(now));
    await expect(setExpensePaid(office.id, addDays(now, 1), accounting)).rejects.toThrow(/Zukunft/);

    const totals = await expenseTotals(db, {});
    expect(totals).toMatchObject({ count: 3, netCents: 84200, taxCents: 10298, unpaidGrossCents: 59500, unpaidCount: 1 });
    const byOrder = await expensesByOrder(db, {});
    const row = byOrder.find((r) => r.orderId === main.orderId)!;
    expect(row).toMatchObject({ count: 2, netCents: 80000, unpaidGrossCents: 59500, passThroughNetCents: 30000 });
    expect(byOrder.find((r) => r.orderId === null)).toMatchObject({ count: 1, netCents: 4200, unpaidGrossCents: 0 });

    await deleteExpense(office.id, accounting);
    expect(await db.expense.count()).toBe(2);
    const log = await db.auditLog.findMany({ where: { entityType: "Expense", entityId: office.id }, select: { action: true } });
    expect(log.map((l) => l.action).sort()).toEqual(["expense.created", "expense.deleted", "expense.paid", "expense.updated"]);
  });
});

describe("Projektertrag", () => {
  it("trennt Ertrag und Liquidität – Werbebudget ist nie Agenturumsatz", async () => {
    // Zeiten: mit Kostensatz, ohne Kostensatz und als „intern“ gebucht
    await db.user.update({ where: { id: base.users.staff.id }, data: { costRateCents: null } });
    await db.timeEntry.createMany({
      data: [
        { userId: base.users.lead.id, date: addDays(now, -2), minutes: 300, kind: "BILLABLE", orderId: main.orderId, costRateCents: 6000 },
        { userId: base.users.staff.id, date: addDays(now, -2), minutes: 120, kind: "BILLABLE", orderId: main.orderId, costRateCents: null },
        { userId: base.users.lead.id, date: addDays(now, -1), minutes: 60, kind: "INTERNAL", orderId: main.orderId, costRateCents: 6000 },
      ],
    });
    const profit = await projectProfit(db, main.orderId, now);
    const finance = await orderFinance(db, main.orderId, now);

    // Vereinbart: Website einmalig, Betreuung je Monat. Die 2.000 € Werbebudget zahlt der Kunde direkt.
    expect(profit.agreed.oneTimeCents).toBe(480000);
    expect(profit.agreed.monthlyFeeCents).toBe(65000);
    expect(profit.media.directMonthlyCents).toBe(200000);
    expect(profit.planned.revenueCents).toBe(480000);

    // Umsatz ist nur die Anzahlung. Das über die Agentur berechnete Budget steht getrennt …
    expect(profit.actual.revenueCents).toBe(144000);
    expect(profit.media.invoicedNetCents).toBe(30000);
    expect(profit.actual.revenueCents).toBe(finance.invoicedNetCents - 30000);
    // … und das ausgelegte Budget ist kein Aufwand des Auftrags.
    expect(profit.media.spentNetCents).toBe(30000);
    expect(profit.actual.externalCents).toBe(50000);
    expect(profit.expenses).toEqual([
      { category: "Freelancer", netCents: 50000, count: 1, passThrough: false },
      { category: "Werbekosten", netCents: 30000, count: 1, passThrough: true },
    ]);

    // Arbeitskosten: Zeit × Kostensatz; Zeit ohne Satz fehlt sichtbar, statt als 0 zu zählen.
    expect(profit.actual.labourCents).toBe(30000);
    expect(profit.actual.unratedMinutes).toBe(120);
    expect(profit.actual.internalMinutes).toBe(60);
    expect(profit.actual.complete).toBe(false);
    expect(profit.labour).toEqual([
      { userId: base.users.lead.id, name: base.users.lead.name, minutes: 300, costCents: 30000, unratedMinutes: 0, rateCents: 6000 },
      { userId: base.users.staff.id, name: base.users.staff.name, minutes: 120, costCents: 0, unratedMinutes: 120, rateCents: null },
    ]);
    expect(profit.missing).toContain("Kostensatz für einen Teil der erfassten Zeit");
    expect(profit.actual.marginCents).toBe(144000 - 30000 - 50000);

    // Liquidität: brutto berechnet, noch nichts eingegangen
    expect(profit.cash).toMatchObject({ invoicedGrossCents: 171360 + 35700, paidCents: 0, openCents: 207060, expenseOpenGrossCents: 59500, expensePaidGrossCents: 30000 });

    // Eine Teilzahlung ändert die Liquidität, aber nicht den Ertrag.
    await recordPayment({ receivedOn: now, amountCents: 100000, payerName: "Lindgrün Garten- und Landschaftsbau GmbH", reference: `Abschlag ${depositNumber}`, allocations: [{ invoiceId: depositInvoiceId, amountCents: 100000 }] }, accounting);
    const after = await projectProfit(db, main.orderId, now);
    expect(after.cash).toMatchObject({ paidCents: 100000, openCents: 107060 });
    expect(after.cash.payments).toEqual([expect.objectContaining({ amountCents: 100000, invoiceId: depositInvoiceId, invoiceNumber: depositNumber })]);
    expect(after.actual.marginCents).toBe(profit.actual.marginCents);
    expect(after.actual.revenueCents).toBe(144000);
  });
});

describe("Liquiditätsvorschau", () => {
  const assume = (patch: Partial<LiquidityAssumptions> = {}): LiquidityAssumptions => ({ ...LIQUIDITY_DEFAULTS, ...patch });
  const itemsOf = (preview: Awaited<ReturnType<typeof liquidityPreview>>, kind: string) => preview.rows.flatMap((r) => r.items.filter((i) => i.kind === kind));

  it("bildet Zeiträume: zurückliegende, den laufenden und die kommenden", () => {
    const weeks = liquidityPeriods(now, "week", 12);
    expect(weeks).toHaveLength(16);
    expect(weeks.filter((w) => w.current)).toHaveLength(1);
    expect(weeks[4].start <= now && weeks[4].end >= now).toBe(true);
    const months = liquidityPeriods(now, "month", 6);
    expect(months).toHaveLength(8);
    expect(isoDay(months[2].start)).toBe(isoDay(startOfMonth(now)));
  });

  it("hält tatsächliche Zahlungen, fällige Forderungen und geplante Abrechnung getrennt", async () => {
    const preview = await liquidityPreview(db, now, assume());
    const current = preview.rows.find((r) => r.current)!;
    expect(current.receivedCents).toBe(100000);
    expect(current.expensesPaidCents).toBe(30000);
    expect(current.actualNetCents).toBe(70000);

    // Offene Rechnungen stehen zum Fälligkeitstermin, brutto und nur mit dem offenen Rest.
    const receivables = itemsOf(preview, "RECEIVABLE");
    expect(receivables.map((r) => r.amountCents).sort((a, b) => a - b)).toEqual([35700, 71360]);
    const deposit = await db.invoice.findUniqueOrThrow({ where: { id: depositInvoiceId } });
    expect(isoDay(receivables.find((r) => r.amountCents === 71360)!.date)).toBe(isoDay(deposit.dueDate));
    expect(preview.totals.receivablesCents + preview.outside.later.cents).toBeGreaterThanOrEqual(107060 - 59500);

    // Die offene Ausgabe fließt 14 Tage nach dem Belegdatum ab.
    const open = itemsOf(preview, "EXPENSE_OPEN");
    expect(open).toHaveLength(1);
    expect(open[0].amountCents).toBe(59500);
    expect(isoDay(open[0].date)).toBe(isoDay(addDays(now, 11)));

    // Geplante Abrechnung enthält nichts, was schon berechnet ist.
    const planned = [...itemsOf(preview, "PLANNED"), ...preview.outside.undated.items];
    expect(planned.every((p) => !p.label.startsWith("Anzahlung") || p.amountCents !== 171360)).toBe(true);
    const invoicedBillables = await db.billableItem.count({ where: { orderId: main.orderId, status: "INVOICED" } });
    expect(invoicedBillables).toBe(1);
    // Kumuliert: ohne Kontostand nur die Veränderung, mit Kontostand der voraussichtliche Stand.
    expect(current.cumulativeCents).toBe(current.expectedNetCents);
    const withBalance = await liquidityPreview(db, now, assume({ startBalanceCents: 1000000 }));
    expect(withBalance.rows.find((r) => r.current)!.cumulativeCents).toBe(1000000 + current.expectedNetCents);
    expect(preview.rows.filter((r) => r.past).every((r) => r.cumulativeCents === null)).toBe(true);
  });

  it("verschiebt Erwartungen mit den Annahmen: Zahlungsverzug, Überfälliges, Zusagen, Verträge", async () => {
    const deposit = await db.invoice.findUniqueOrThrow({ where: { id: depositInvoiceId } });
    const delayed = await liquidityPreview(db, now, assume({ delayDays: 30 }));
    expect(isoDay(itemsOf(delayed, "RECEIVABLE").find((r) => r.amountCents === 71360)!.date)).toBe(isoDay(addDays(deposit.dueDate!, 30)));

    // Überfällige Forderung: standardmäßig nicht eingerechnet, aber ausgewiesen.
    await db.invoice.update({ where: { id: mediaInvoiceId }, data: { dueDate: addDays(now, -10) } });
    const excluded = await liquidityPreview(db, now, assume());
    expect(excluded.outside.overdue).toMatchObject({ cents: 35700, count: 1 });
    expect(itemsOf(excluded, "RECEIVABLE").map((r) => r.amountCents)).toEqual([71360]);
    const counted = await liquidityPreview(db, now, assume({ overdue: "current" }));
    expect(counted.outside.overdue.cents).toBe(0);
    expect(counted.rows.find((r) => r.current)!.receivablesCents).toBeGreaterThanOrEqual(35700);

    // Eine Zahlungszusage ersetzt den Fälligkeitstermin für den zugesagten Betrag.
    await recordPaymentPromise({ invoiceId: mediaInvoiceId, promisedDate: addDays(now, 20), amountCents: 20000 }, accounting);
    const promised = await liquidityPreview(db, now, assume());
    const promise = itemsOf(promised, "PROMISE");
    expect(promise).toHaveLength(1);
    expect(promise[0]).toMatchObject({ amountCents: 20000 });
    expect(isoDay(promise[0].date)).toBe(isoDay(addDays(now, 20)));
    expect(promised.outside.overdue.cents).toBe(15700);
    expect(promised.rows.reduce((sum, r) => sum + r.promisedCents, 0)).toBe(20000);
    const ignored = await liquidityPreview(db, now, assume({ usePromises: false }));
    expect(itemsOf(ignored, "PROMISE")).toHaveLength(0);
    expect(ignored.outside.overdue.cents).toBe(35700);

    // Ein Rechnungsentwurf zählt zur geplanten Abrechnung – mit seinem Zahlungsziel.
    const draft = await createManualInvoiceDraft({ companyId: main.customer.company.id, orderId: main.orderId }, accounting);
    await addManualLine({ invoiceId: draft.id, line: { title: "Fotoshooting", quantityMilli: 1000, unit: "pauschal", unitPriceCents: 10000, taxRateBp: 1900 } }, accounting);
    const withDraft = await liquidityPreview(db, now, assume());
    const draftRow = await db.invoice.findUniqueOrThrow({ where: { id: draft.id } });
    const drafts = itemsOf(withDraft, "DRAFT");
    expect(drafts).toHaveLength(1);
    expect(drafts[0].amountCents).toBe(11900);
    expect(isoDay(drafts[0].date)).toBe(isoDay(addDays(now, draftRow.paymentTermDays)));
    await db.invoice.delete({ where: { id: draft.id } });

    // Laufende Betreuung wird nur fortgeschrieben, wenn die Annahme eingeschaltet ist.
    const contract = await db.contract.findFirstOrThrow({ where: { orderId: main.orderId } });
    await db.contract.update({ where: { id: contract.id }, data: { status: "ACTIVE", startDate: startOfMonth(now) } });
    const months = await liquidityPreview(db, now, assume({ grid: "month", periods: 6 }));
    const projected = itemsOf(months, "CONTRACT");
    expect(projected.length).toBeGreaterThanOrEqual(4);
    expect(projected.every((p) => p.amountCents === 77350)).toBe(true);
    expect(itemsOf(await liquidityPreview(db, now, assume({ grid: "month", periods: 6, recurring: false })), "CONTRACT")).toHaveLength(0);
    // Jede Zeile rechnet nachvollziehbar: Summe der Vorgänge = Spaltenwerte.
    for (const row of months.rows) {
      const sum = (kinds: string[]) => row.items.filter((i) => kinds.includes(i.kind)).reduce((acc, i) => acc + i.amountCents, 0);
      expect(sum(["PAYMENT"])).toBe(row.receivedCents);
      expect(sum(["RECEIVABLE", "PROMISE"])).toBe(row.receivablesCents);
      expect(sum(["PLANNED", "DRAFT", "CONTRACT"])).toBe(row.plannedCents);
      expect(sum(["EXPENSE_OPEN"])).toBe(row.expensesOpenCents);
      expect(row.expectedNetCents).toBe(row.receivablesCents + row.plannedCents - row.expensesOpenCents);
    }
  });
});

describe("Buchhaltungsexport", () => {
  const period = () => ({ from: startOfMonth(addDays(now, -31)), to: now });
  const cents = (value: string) => parseAmount(value, ",") ?? NaN;
  const table = (files: Record<string, Uint8Array>, name: string) => {
    const [header, ...rows] = parseCsv(strFromU8(files[name]), ";");
    return rows.map((row) => Object.fromEntries(header.map((h, i) => [h, row[i] ?? ""])));
  };

  it("schützt Tabellenprogramme vor Formeln und setzt Sonderzeichen korrekt", () => {
    const csv = toCsv(["Lieferant", "Betrag"], [["=SUMME(A1:A9)", { raw: "-12,50" }], ['Müller; "Söhne"', 3]]);
    expect(csv.startsWith("﻿Lieferant;Betrag\r\n")).toBe(true);
    expect(csv).toContain("'=SUMME(A1:A9);-12,50\r\n");
    expect(csv).toContain('"Müller; ""Söhne""";3\r\n');
  });

  it("liefert Belege, Zahlungen, Zuordnungen und Ausgaben – die Summen stimmen mit den Belegen überein", async () => {
    const built = await buildAccountingExport(db, period(), {}, { createdBy: "Test" });
    const files = unzipSync(built.zip);
    expect(Object.keys(files).sort()).toEqual(built.entries);
    for (const name of ["rechnungen.csv", "rechnungspositionen.csv", "steuer.csv", "zahlungen.csv", "zuordnungen.csv", "ausgaben.csv", "pruefung.csv", "uebersicht.txt"]) expect(built.entries).toContain(name);

    const invoices = await db.invoice.findMany({ where: { status: { not: "DRAFT" } }, include: { lines: true } });
    expect(invoices).toHaveLength(2);
    const rows = table(files, "rechnungen.csv");
    expect(rows).toHaveLength(2);
    for (const invoice of invoices) {
      const row = rows.find((r) => r.Belegnummer === invoice.number)!;
      expect(cents(row.Netto)).toBe(invoice.netCents);
      expect(cents(row.Steuer)).toBe(invoice.taxCents);
      expect(cents(row.Brutto)).toBe(invoice.grossCents);
      expect(cents(row.Bezahlt)).toBe(invoice.paidCents);
      expect(cents(row.Offen)).toBe(invoice.grossCents - invoice.paidCents - invoice.creditedCents);
      expect(row.Belegdatum).toBe(formatDay(invoice.issueDate));
      expect(row.Kunde).toBe(main.customer.company.name);
      // Das ausgestellte PDF liegt unter der Belegnummer bei.
      expect(row.PDF).toBe(`belege/${invoice.number}.pdf`);
      expect(strFromU8(files[row.PDF].slice(0, 5))).toBe("%PDF-");
      const positions = table(files, "rechnungspositionen.csv").filter((p) => p.Belegnummer === invoice.number);
      expect(positions.reduce((sum, p) => sum + cents(p.Netto), 0)).toBe(invoice.netCents);
      const tax = table(files, "steuer.csv").filter((t) => t.Belegnummer === invoice.number);
      expect(tax.reduce((sum, t) => sum + cents(t.Steuer), 0)).toBe(invoice.taxCents);
    }
    expect(built.summary.invoices).toEqual({ count: 2, netCents: 174000, taxCents: 33060, grossCents: 207060 });
    expect(table(files, "rechnungspositionen.csv").find((p) => p.Bezeichnung.startsWith("Werbebudget"))!.Kostenart).toBe("Werbebudget (durchlaufend)");

    // Zahlungen und Zuordnungen
    const payments = table(files, "zahlungen.csv");
    expect(payments).toHaveLength(1);
    expect(cents(payments[0].Betrag)).toBe(100000);
    expect(cents(payments[0]["Nicht zugeordnet"])).toBe(0);
    const allocations = table(files, "zuordnungen.csv");
    expect(allocations).toEqual([expect.objectContaining({ Belegnummer: depositNumber, Zahlung: payments[0].Zahlung })]);
    expect(cents(allocations[0].Betrag)).toBe(100000);
    expect(built.summary.payments).toEqual({ count: 1, amountCents: 100000, allocatedCents: 100000, unallocatedCents: 0 });

    // Ausgaben mit Eingangsbeleg
    const expenses = table(files, "ausgaben.csv");
    expect(expenses).toHaveLength(2);
    expect(expenses.reduce((sum, e) => sum + cents(e.Netto), 0)).toBe(80000);
    expect(expenses.reduce((sum, e) => sum + cents(e.Brutto), 0)).toBe(89500);
    const withReceipt = expenses.find((e) => e.Lieferant.startsWith("Timo"))!;
    expect(withReceipt.Beleg).toMatch(/^eingangsbelege\/\d{4}-\d{2}-\d{2}_Timo_Aksoy_Webentwicklung_.+\.pdf$/);
    expect(files[withReceipt.Beleg]).toBeDefined();
    expect(built.summary.documents).toMatchObject({ pdf: 2, receipts: 1, missing: [] });

    // Belegprüfung: kein Beleg mit Fehler; E-Rechnungen sind gültig oder begründet nicht erzeugt.
    expect(built.checks).toHaveLength(2);
    for (const check of built.checks) {
      expect(check.issues).toEqual([]);
      expect(check.pdf).toBe("OK");
      if (check.xml === "NONE") expect(check.notes.length).toBe(1);
      else expect(check.xml).toBe("OK");
    }
    expect(strFromU8(files["uebersicht.txt"])).toContain("Belege (nach Belegdatum): 2 · netto 1740,00 EUR");

    // Ohne Belegdateien bleiben nur die Tabellen.
    const lean = await buildAccountingExport(db, period(), {}, { documents: false });
    expect(lean.entries.some((e) => e.startsWith("belege/"))).toBe(false);
    expect(lean.summary.invoices).toEqual(built.summary.invoices);
  });

  it("erkennt eine E-Rechnung, deren Beträge nicht zum Beleg passen", async () => {
    const invoice = await db.invoice.findUniqueOrThrow({ where: { id: depositInvoiceId } });
    const figures = (invoice.snapshot as unknown as InvoiceSnapshot).figures;
    const complete = { ...figures, buyer: { ...figures.buyer, leitwegId: figures.buyer.leitwegId ?? "04011000-12345-06", email: figures.buyer.email ?? "buchhaltung@lindgruen-gartenbau.example" } };
    const built = buildXRechnung(complete);
    expect(built.errors).toEqual([]);
    expect(checkXRechnung(built.xml, complete)).toEqual([]);
    expect(checkXRechnung(built.xml.replace(">1713.60<", ">1713.61<"), complete)).toEqual(expect.arrayContaining(["Der Bruttobetrag in der E-Rechnung weicht ab."]));
    expect(checkXRechnung(built.xml.replace(/<\/[^>]+>\s*$/, ""), complete)).toEqual(["Die XML-Datei ist nicht wohlgeformt."]);
    expect(checkXRechnung(built.xml, { ...complete, number: "RE-0000-0000" })).toContain("Die Belegnummer in der E-Rechnung weicht ab.");
  });

  it("legt die Datei privat ab, protokolliert den Export und weist leere Zeiträume zurück", async () => {
    const created = await createAccountingExport(period(), accounting);
    expect(created.file).toMatchObject({ category: "EXPORT", visibility: "INTERNAL", uploadedByUserId: accounting.userId, mimeType: "application/zip" });
    expect(created.file.originalName).toBe(`Buchhaltung_${isoDay(period().from)}_bis_${isoDay(now)}.zip`);
    // Nur wer exportiert hat, kann die Datei abrufen – auch die Inhaberin nicht.
    const file = await db.fileAsset.findUniqueOrThrow({ where: { id: created.file.id } });
    expect(await canUserViewFile(sessionUser("accounting", "ACCOUNTING"), file)).toBe(true);
    expect(await canUserViewFile(sessionUser("owner", "OWNER"), file)).toBe(false);
    expect(await canUserViewFile(sessionUser("lead", "PROJECT_LEAD"), file)).toBe(false);

    const log = await exportLog(db);
    expect(log.total).toBe(1);
    expect(log.rows[0]).toMatchObject({ actorUserId: accounting.userId, fileId: created.file.id, fileAvailable: true });
    expect(log.rows[0].summary?.invoices.grossCents).toBe(207060);
    const entry = await db.auditLog.findFirstOrThrow({ where: { action: "export.accounting" } });
    expect(entry.summary).toContain("2 Belege, 1 Zahlungen, 2 Ausgaben");

    await expect(createAccountingExport({ from: addDays(now, -800), to: addDays(now, -790) }, accounting)).rejects.toThrow(/keine Belege/);
    await expect(createAccountingExport({ from: now, to: addDays(now, -1) }, accounting)).rejects.toThrow(/vor dem Anfang/);
    await expect(createAccountingExport({ from: addDays(now, -500), to: now }, accounting)).rejects.toThrow(/höchstens ein Jahr/);
    // Ein eingeschränkter Zugriffsfilter verkleinert den Export.
    const restricted = await buildAccountingExport(db, period(), { invoices: { id: depositInvoiceId }, payments: { id: "keine" }, expenses: { id: freelancerExpenseId } });
    expect(restricted.summary).toMatchObject({ invoices: { count: 1, grossCents: 171360 }, payments: { count: 0 }, expenses: { count: 1 } });
  });
});

describe("Zahlungsimport", () => {
  const d = formatDay(addDays(now, -1));
  const csv = () =>
    [
      "Kontoumsätze;;;;",
      "Buchungstag;Valutadatum;Beguenstigter/Zahlungspflichtiger;Verwendungszweck;Betrag (EUR)",
      `${d};${d};Lindgrün Garten- und Landschaftsbau GmbH;Restbetrag Rechnung ${depositNumber};713,60`,
      `${d};${d};Unbekannt KG;Danke;50,00`,
      `${d};${d};Stadtwerke Bonn;Abschlag Strom;-120,00`,
      `31.02.2026;${d};Kaputt GmbH;Datum gibt es nicht;10,00`,
      `${d};${d};Jemand;"Betrag mit drei Stellen; und Semikolon";12,345`,
      `${d};${d};Unbekannt KG;Danke;50,00`,
      "",
    ].join("\r\n");
  let batchId: string;

  it("liest Beträge, Datumsangaben und CSV-Zellen streng", () => {
    expect(parseAmount("1.234,56", ",")).toBe(123456);
    expect(parseAmount("1,234.56", ".")).toBe(123456);
    expect(parseAmount("-12,00", ",")).toBe(-1200);
    expect(parseAmount("12,00-", ",")).toBe(-1200);
    expect(parseAmount("1 234,5 €", ",")).toBe(123450);
    expect(parseAmount("1234,5 EUR", ",")).toBe(123450);
    expect(parseAmount("1.5", ",")).toBeNull();
    expect(parseAmount("12,345", ",")).toBeNull();
    expect(parseAmount("zwölf", ",")).toBeNull();
    expect(isoDay(parseBankDate("04.12.2026"))).toBe("2026-12-04");
    expect(isoDay(parseBankDate("4.12.26"))).toBe("2026-12-04");
    expect(isoDay(parseBankDate("2026-12-04"))).toBe("2026-12-04");
    expect(parseBankDate("31.02.2026")).toBeNull();
    expect(parseBankDate("12/2026")).toBeNull();
    expect(parseCsv('a;"b; ""c""";d\r\n"zwei\nZeilen";;x', ";")).toEqual([["a", 'b; "c"', "d"], ["zwei\nZeilen", "", "x"]]);
    expect(detectMapping(csv())).toEqual({ delimiter: ";", headerLine: 2, date: 0, amount: 4, payer: 2, reference: 3, decimal: "," });
  });

  it("zeigt eine Vorschau mit Fehlerbericht und Zuordnungsvorschlag – ohne etwas zu buchen", async () => {
    const before = await db.payment.count();
    const batch = await startPaymentImport({ fileName: "umsaetze-dezember.csv", text: csv() }, accounting);
    batchId = batch.id;
    expect(batch.status).toBe("PREVIEW");
    const preview = (await previewPaymentImport(db, batch.id))!;
    expect(await db.payment.count()).toBe(before);
    expect(preview.counts).toEqual({ ready: 3, possible: 0, duplicate: 0, outgoing: 1, error: 2 });
    expect(preview.readyCents).toBe(81360);
    expect(preview.columns).toEqual(["Buchungstag", "Valutadatum", "Beguenstigter/Zahlungspflichtiger", "Verwendungszweck", "Betrag (EUR)"]);

    const [rest, first, outgoing, badDate, badAmount, second] = preview.rows;
    expect(rest).toMatchObject({ line: 3, status: "READY", amountCents: 71360, confident: true, companyId: main.customer.company.id });
    expect(rest.suggestion).toEqual([expect.objectContaining({ invoiceId: depositInvoiceId, amountCents: 71360, reason: "Rechnungsnummer im Verwendungszweck" })]);
    expect(first).toMatchObject({ status: "READY", suggestion: [], confident: false, companyId: null });
    expect(outgoing.status).toBe("OUTGOING");
    expect(badDate).toMatchObject({ line: 6, status: "ERROR" });
    expect(badDate.message).toMatch(/Datum „31\.02\.2026“ ist nicht lesbar/);
    expect(badAmount.message).toMatch(/Betrag „12,345“ ist nicht lesbar/);
    // Zwei gleichlautende Zeilen sind zwei Zahlungen – mit verschiedenen Schlüsseln.
    expect(second.status).toBe("READY");
    expect(second.importKey).not.toBe(first.importKey);

    // Falsche Zuordnung wird abgelehnt; mit dem falschen Dezimalzeichen fällt fast jede Zeile sichtbar durch.
    await expect(updateImportMapping(batch.id, { ...preview.mapping, amount: 9 }, accounting)).rejects.toThrow(/gibt es in dieser Datei nicht/);
    await expect(updateImportMapping(batch.id, { ...preview.mapping, payer: preview.mapping.amount }, accounting)).rejects.toThrow(/mehrfach zugeordnet/);
    await updateImportMapping(batch.id, { ...preview.mapping, decimal: "." }, accounting);
    expect((await previewPaymentImport(db, batch.id))!.counts).toMatchObject({ ready: 1, outgoing: 0, error: 5 });
    await updateImportMapping(batch.id, preview.mapping, accounting);
  });

  it("bucht erst nach Bestätigung – und nie doppelt, auch nicht bei wiederholtem oder gleichzeitigem Lauf", async () => {
    const preview = (await previewPaymentImport(db, batchId))!;
    const ready = preview.rows.filter((r) => r.status === "READY");
    const input = { batchId, lines: ready.map((r) => r.line), allocations: ready.flatMap((r) => (r.confident ? r.suggestion.map((s) => ({ line: r.line, invoiceId: s.invoiceId, amountCents: s.amountCents })) : [])) };
    const before = await db.payment.count();
    const runs = await Promise.allSettled([commitPaymentImport(input, accounting), commitPaymentImport(input, accounting)]);
    expect(runs.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(runs.filter((r) => r.status === "rejected")).toHaveLength(1);
    const outcome = (runs.find((r) => r.status === "fulfilled") as PromiseFulfilledResult<Awaited<ReturnType<typeof commitPaymentImport>>>).value;
    expect(outcome).toMatchObject({ imported: 3, importedCents: 81360, skipped: 1, failed: 2, unallocated: 2 });
    expect(await db.payment.count()).toBe(before + 3);

    // Die Anzahlungsrechnung ist ausgeglichen; die Zahlung trägt Stapel und Kunde.
    const deposit = await db.invoice.findUniqueOrThrow({ where: { id: depositInvoiceId } });
    expect(deposit).toMatchObject({ status: "PAID", paidCents: 171360 });
    const booked = await db.payment.findMany({ where: { importBatchId: batchId }, orderBy: { amountCents: "desc" } });
    expect(booked).toHaveLength(3);
    expect(booked[0]).toMatchObject({ amountCents: 71360, companyId: main.customer.company.id, payerName: "Lindgrün Garten- und Landschaftsbau GmbH" });
    expect(booked[0].note).toContain("Zeile 3");
    expect(new Set(booked.map((p) => p.importKey)).size).toBe(3);

    // Der Stapel hält das Ergebnis je Zeile fest, nicht aber den Dateiinhalt.
    const batch = await db.importBatch.findUniqueOrThrow({ where: { id: batchId } });
    expect(batch).toMatchObject({ status: "COMMITTED", rowsTotal: 6, rowsImported: 3, rowsSkipped: 1, rowsFailed: 2 });
    expect((batch.mapping as { text: string | null }).text).toBeNull();
    expect(batch.errors).toHaveLength(3);
    const report = (await previewPaymentImport(db, batchId))!;
    expect(report.result!.filter((r) => r.status === "IMPORTED")).toHaveLength(3);
    await expect(commitPaymentImport(input, accounting)).rejects.toThrow(/bereits gebucht/);
    expect(await db.auditLog.count({ where: { action: "payment.import_committed", entityId: batchId } })).toBe(1);

    // Dieselbe Datei noch einmal: alles ist als bereits importiert erkannt, nichts entsteht doppelt.
    const again = await startPaymentImport({ fileName: "umsaetze-dezember.csv", text: csv() }, accounting);
    const second = (await previewPaymentImport(db, again.id))!;
    expect(second.sameFile?.id).toBe(batchId);
    expect(second.counts).toMatchObject({ ready: 0, duplicate: 3 });
    const forced = await commitPaymentImport({ batchId: again.id, lines: second.rows.map((r) => r.line), allocations: [] }, accounting);
    expect(forced).toMatchObject({ imported: 0, skipped: 4, failed: 2 });
    expect(await db.payment.count()).toBe(before + 3);

    // Ein überlappender Auszug mit einer neuen Zeile bucht nur die neue.
    const overlap = `Buchungstag;Name;Verwendungszweck;Betrag\r\n${d};Unbekannt KG;Danke;50,00\r\n${d};Unbekannt KG;Danke;50,00\r\n${formatDay(now)};Neue Kundin;Vorkasse;25,00\r\n`;
    const third = await startPaymentImport({ fileName: "umsaetze-ueberlappend.csv", text: overlap }, accounting);
    const thirdPreview = (await previewPaymentImport(db, third.id))!;
    expect(thirdPreview.counts).toMatchObject({ ready: 1, duplicate: 2 });
    const thirdOutcome = await commitPaymentImport({ batchId: third.id, lines: thirdPreview.rows.map((r) => r.line), allocations: [] }, accounting);
    expect(thirdOutcome).toMatchObject({ imported: 1, importedCents: 2500, skipped: 2 });
    expect(await db.payment.count()).toBe(before + 4);
  });

  it("warnt vor einem möglichen Doppel zu einem von Hand erfassten Eingang und bucht eine veraltete Zuordnung nicht", async () => {
    // Von Hand erfasst – ohne Importschlüssel
    await recordPayment({ receivedOn: addDays(now, -1), amountCents: 35700, payerName: "Lindgrün Garten- und Landschaftsbau GmbH", reference: "Werbebudget", allocations: [] }, accounting);
    const media = await db.invoice.findUniqueOrThrow({ where: { id: mediaInvoiceId } });
    const text = `Buchungstag;Name;Verwendungszweck;Betrag\r\n${d};Lindgrün Garten- und Landschaftsbau GmbH;${media.number};357,00\r\n`;
    const batch = await startPaymentImport({ fileName: "nachzuegler.csv", text }, accounting);
    const preview = (await previewPaymentImport(db, batch.id))!;
    expect(preview.counts).toMatchObject({ ready: 0, possible: 1 });
    expect(preview.rows[0]).toMatchObject({ status: "POSSIBLE_DUPLICATE", confident: true });
    expect(preview.rows[0].existing?.amountCents).toBe(35700);
    expect(preview.rows[0].suggestion[0]).toMatchObject({ invoiceId: mediaInvoiceId, amountCents: 35700 });

    // Zwischen Vorschau und Buchung wird die Rechnung anderweitig beglichen: Der Eingang wird
    // gebucht, bleibt aber nicht zugeordnet – nichts wird überzahlt.
    const manual = await db.payment.findFirstOrThrow({ where: { reference: "Werbebudget" } });
    await allocatePayment({ paymentId: manual.id, allocations: [{ invoiceId: mediaInvoiceId, amountCents: 35700 }] }, accounting);
    const outcome = await commitPaymentImport({ batchId: batch.id, lines: [preview.rows[0].line], allocations: preview.rows[0].suggestion.map((s) => ({ line: preview.rows[0].line, invoiceId: s.invoiceId, amountCents: s.amountCents })) }, accounting);
    expect(outcome).toMatchObject({ imported: 1, unallocated: 1 });
    expect(outcome.result[0].message).toMatch(/Zuordnung nicht möglich/);
    expect(await db.invoice.findUniqueOrThrow({ where: { id: mediaInvoiceId } })).toMatchObject({ status: "PAID", paidCents: 35700 });
  });
});
