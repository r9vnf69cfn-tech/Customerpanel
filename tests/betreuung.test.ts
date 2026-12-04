import { beforeAll, describe, expect, it } from "vitest";
import { addDays, addMonths, endOfMonth, isoDay, startOfMonth, today } from "@/lib/dates";
import { ConflictError } from "@/lib/errors";
import { createInvoiceDraft, finalizeInvoice } from "@/server/billing";
import {
  approveExtraBudget,
  closeEndedPeriods,
  confirmPriceChange,
  contractEndReview,
  contractPriceAt,
  contractReminders,
  contractTerm,
  decideExtraBudget,
  earliestEnd,
  ensurePeriod,
  extraBudgetRequests,
  nextPeriodStart,
  pauseContract,
  periodUsage,
  portalCare,
  portalDecideExtraBudget,
  portalDecidePriceChange,
  priceChangePreview,
  proposePriceChange,
  rejectPriceChange,
  removePause,
  requestExtraBudget,
  runMonthly,
  terminateContract,
  updateContractTerms,
  withdrawExtraBudgetRequest,
  withdrawTermination,
} from "@/server/contracts";
import { logTime } from "@/server/time";
import type { BaseData } from "../prisma/seed/base";
import { createCustomer, draftSingleQuote, SECOND_CUSTOMER, sendAndAccept, type Customer } from "../prisma/seed/scenario";
import { actor, db, freshBase, mainOrder, type MainOrder } from "./helpers";

// Betreuungsverträge: Preisänderung (Abnahme 3), Kontingent und Zusatzbudget, Übertrag, Pause,
// Laufzeit und Kündigung, Schlussprüfung, Erinnerungen und der Monatslauf zum neuen Preis.

let base: BaseData;
let main: MainOrder;
let second: Customer;
let orderB: string;
let contractA: string;
let contractB: string;
let itemA: string;
let itemB: string;
let lead: { userId: string; label: string };
let accounting: { userId: string; label: string };
let customer: { userId: string | null; contactId: string; label: string };

const now = today();
/** Monatserster relativ zum laufenden Monat. */
const m = (offset: number) => startOfMonth(addMonths(startOfMonth(now), offset));
const day = (y: number, month: number, d: number) => new Date(Date.UTC(y, month - 1, d));

async function period(contractId: string, offset: number) {
  return db.contractPeriod.findUniqueOrThrow({ where: { contractId_periodStart: { contractId, periodStart: m(offset) } }, include: { billableItem: true } });
}

async function prices(contractId: string) {
  const periods = await db.contractPeriod.findMany({ where: { contractId }, orderBy: { periodStart: "asc" }, include: { billableItem: true } });
  return periods.map((p) => `${isoDay(p.periodStart)}:${p.priceCents}:${p.billableItem?.unitPriceCents}:${p.billableItem?.netCents}`);
}

beforeAll(async () => {
  base = await freshBase();
  main = await mainOrder(base);
  lead = actor(base.users.lead);
  accounting = actor(base.users.accounting);
  const owner = main.customer.contacts.owner;
  customer = { userId: owner.userId, contactId: owner.id, label: `${owner.firstName} ${owner.lastName}` };
  second = await createCustomer({ ...SECOND_CUSTOMER, accountManagerId: base.users.lead.id });
  const draft = await draftSingleQuote(base, second, "google-ads-care", "Google Ads Betreuung");
  orderB = (await sendAndAccept(base, second, draft)).id;
  const a = await db.contract.findFirstOrThrow({ where: { orderId: main.orderId } });
  const b = await db.contract.findFirstOrThrow({ where: { orderId: orderB } });
  contractA = a.id;
  contractB = b.id;
  itemA = a.orderItemId!;
  itemB = b.orderItemId!;
  // Beide Kunden werden seit zwei Monaten betreut.
  await db.contract.updateMany({ where: { id: { in: [contractA, contractB] } }, data: { startDate: m(-2) } });
  for (const offset of [-2, -1, 0]) {
    await ensurePeriod(contractA, m(offset));
    await ensurePeriod(contractB, m(offset));
  }
});

describe("Abnahme 3 – Preisänderung für genau einen laufenden Kunden", () => {
  let invoiceId: string;
  let invoiceNumber: string;
  let changeId: string;

  it("Ausgangslage: beide Kunden zahlen 650 € im Monat, der älteste Monat des einen ist abgerechnet", async () => {
    await closeEndedPeriods(new Date());
    const oldest = await period(contractA, -2);
    expect(oldest.priceCents).toBe(65000);
    expect(oldest.status).toBe("CLOSED");
    expect(oldest.billableItem?.status).toBe("READY");
    const draft = await createInvoiceDraft({ billableIds: [oldest.billableItemId!] }, accounting);
    await finalizeInvoice({ invoiceId: draft.id }, accounting);
    const invoice = await db.invoice.findUniqueOrThrow({ where: { id: draft.id }, include: { lines: true } });
    expect(invoice.status).toBe("ISSUED");
    expect(invoice.lines.map((l) => l.netCents)).toEqual([65000]);
    expect(invoice.grossCents).toBe(77350);
    invoiceId = invoice.id;
    invoiceNumber = invoice.number!;
    expect(await prices(contractA)).toEqual(await prices(contractA));
    for (const id of [contractA, contractB]) expect((await db.contractPeriod.findMany({ where: { contractId: id } })).every((p) => p.priceCents === 65000)).toBe(true);
  });

  it("lässt eine Änderung nur ab einem Monatsersten und frühestens ab dem nächsten vereinbarten Monat zu", async () => {
    const reason = "Erweiterte Kampagnenstruktur";
    await expect(proposePriceChange({ contractId: contractA, newPriceCents: 75000, effectiveFrom: addDays(m(1), 14), reason }, lead)).rejects.toThrow(/Monatsersten/);
    await expect(proposePriceChange({ contractId: contractA, newPriceCents: 75000, effectiveFrom: m(0), reason }, lead)).rejects.toThrow(/frühestens/);
    await expect(proposePriceChange({ contractId: contractA, newPriceCents: 65000, effectiveFrom: m(1), reason }, lead)).rejects.toThrow(/entspricht/);
    expect(await db.contractPriceChange.count()).toBe(0);
  });

  it("schlägt 750 € ab dem nächsten Monat vor – bis zur Bestätigung gilt überall der alte Preis", async () => {
    const contract = await db.contract.findUniqueOrThrow({ where: { id: contractA } });
    const next = nextPeriodStart(contract, now);
    expect(isoDay(next)).toBe(isoDay(m(1)));
    const change = await proposePriceChange({ contractId: contractA, newPriceCents: 75000, effectiveFrom: next, reason: "Erweiterte Kampagnenstruktur" }, lead);
    changeId = change.id;
    expect(change.status).toBe("PROPOSED");
    expect(change.oldPriceCents).toBe(65000);
    // Der Folgemonat wird schon vor der Bestätigung angelegt: noch zum alten Preis.
    const ahead = await ensurePeriod(contractA, m(1));
    expect(ahead.period?.priceCents).toBe(65000);
    await expect(proposePriceChange({ contractId: contractA, newPriceCents: 80000, effectiveFrom: next, reason: "Zweiter Versuch" }, lead)).rejects.toThrow(/offene Preisänderung/);

    const preview = await priceChangePreview(db, { contractId: contractA, newPriceCents: 75000, effectiveFrom: next });
    expect(preview.oldPriceCents).toBe(65000);
    expect(preview.adjusted.map((p) => isoDay(p.periodStart))).toEqual([isoDay(m(1))]);
    expect(preview.unchanged.map((p) => isoDay(p.periodStart))).toEqual([isoDay(m(-2)), isoDay(m(-1)), isoDay(m(0))]);
    expect(preview.unchanged[0]).toMatchObject({ invoiced: true, invoiceNumbers: [invoiceNumber] });
    expect(preview.unchanged[2]).toMatchObject({ invoiced: false, invoiceNumbers: [] });
  });

  it("wirkt nach doppelter Bestätigung genau einmal: nur dieser Kunde, nur ab dem Wirksamkeitsmonat", async () => {
    const invoiceBefore = JSON.stringify(await db.invoice.findUniqueOrThrow({ where: { id: invoiceId }, include: { lines: { orderBy: { sortOrder: "asc" } } } }));
    await ensurePeriod(contractB, m(1));
    const otherBefore = await prices(contractB);

    const confirm = () => confirmPriceChange({ changeId, confirmedByName: "Marlene Hofstetter", method: "E-Mail", note: "Bestätigung per E-Mail vom Kunden" }, lead);
    const results = await Promise.all([confirm(), confirm()]);
    expect(results.map((r) => r.status)).toEqual(["CONFIRMED", "CONFIRMED"]);
    await confirm();

    const change = await db.contractPriceChange.findUniqueOrThrow({ where: { id: changeId } });
    expect(change).toMatchObject({ status: "CONFIRMED", confirmedByName: "Marlene Hofstetter", confirmationMethod: "E-Mail", confirmationNote: "Bestätigung per E-Mail vom Kunden" });
    expect(change.confirmedAt).not.toBeNull();
    expect(await db.auditLog.count({ where: { action: "contract.price_confirmed", entityId: contractA } })).toBe(1);
    expect(await db.activity.count({ where: { orderId: main.orderId, title: { contains: "Preisänderung" } } })).toBe(1);

    // Frühere Monate und der laufende Monat bleiben bei 650 €, der Wirksamkeitsmonat trägt 750 €.
    expect(await prices(contractA)).toEqual([
      `${isoDay(m(-2))}:65000:65000:65000`,
      `${isoDay(m(-1))}:65000:65000:65000`,
      `${isoDay(m(0))}:65000:65000:65000`,
      `${isoDay(m(1))}:75000:75000:75000`,
    ]);
    // Der ausgestellte Beleg ist unverändert.
    expect(JSON.stringify(await db.invoice.findUniqueOrThrow({ where: { id: invoiceId }, include: { lines: { orderBy: { sortOrder: "asc" } } } }))).toBe(invoiceBefore);
    // Der andere Kunde ist nicht betroffen – auch nicht im Wirksamkeitsmonat.
    expect(await prices(contractB)).toEqual(otherBefore);
    expect(otherBefore[otherBefore.length - 1]).toBe(`${isoDay(m(1))}:65000:65000:65000`);
    expect(await db.contractPriceChange.count({ where: { contractId: contractB } })).toBe(0);

    // Neu angelegte Monate: beim einen Kunden 750 €, beim anderen weiter 650 €.
    expect((await ensurePeriod(contractA, m(2))).period?.priceCents).toBe(75000);
    const a = await db.contract.findUniqueOrThrow({ where: { id: contractA }, include: { priceChanges: true } });
    const b = await db.contract.findUniqueOrThrow({ where: { id: contractB }, include: { priceChanges: true } });
    expect(a.basePriceCents).toBe(65000);
    expect(contractPriceAt(a, m(0))).toBe(65000);
    expect(contractPriceAt(a, m(1))).toBe(75000);
    expect(contractPriceAt(b, m(1))).toBe(65000);
  });

  it("verwirft einen Vorschlag ohne Wirkung und schützt bereits abgerechnete Monate", async () => {
    const proposal = await proposePriceChange({ contractId: contractB, newPriceCents: 70000, effectiveFrom: m(2), reason: "Anpassung" }, lead);
    await rejectPriceChange({ changeId: proposal.id, note: "Kunde möchte beim bisherigen Umfang bleiben" }, lead);
    expect((await db.contractPriceChange.findUniqueOrThrow({ where: { id: proposal.id } })).status).toBe("REJECTED");
    await expect(confirmPriceChange({ changeId: proposal.id, confirmedByName: "Selin Yıldız", method: "Telefon" }, lead)).rejects.toThrow(/nicht mehr offen/);
    const b = await db.contract.findUniqueOrThrow({ where: { id: contractB }, include: { priceChanges: true } });
    expect(contractPriceAt(b, m(2))).toBe(65000);

    // Ist der Wirksamkeitsmonat schon abgerechnet, braucht es ein späteres Datum.
    const ahead = await period(contractB, 1);
    await db.billableItem.update({ where: { id: ahead.billableItemId! }, data: { status: "INVOICED" } });
    await expect(proposePriceChange({ contractId: contractB, newPriceCents: 70000, effectiveFrom: m(1), reason: "Anpassung" }, lead)).rejects.toThrow(/bereits abgerechnet/);
    await db.billableItem.update({ where: { id: ahead.billableItemId! }, data: { status: "PLANNED" } });
  });

  it("hält fest, wenn der Kunde selbst im Portal bestätigt", async () => {
    const proposal = await proposePriceChange({ contractId: contractA, newPriceCents: 80000, effectiveFrom: m(3), reason: "Zweite Kampagne" }, lead);
    await confirmPriceChange({ changeId: proposal.id, confirmedByName: customer.label, method: "Kundenportal" }, customer);
    const entry = await db.auditLog.findFirstOrThrow({ where: { action: "contract.price_confirmed", entityId: contractA }, orderBy: { at: "desc" } });
    expect(entry.actorContactId).toBe(customer.contactId);
    expect(entry.actorUserId).toBeNull();
    const a = await db.contract.findUniqueOrThrow({ where: { id: contractA }, include: { priceChanges: true } });
    expect(contractPriceAt(a, m(2))).toBe(75000);
    expect(contractPriceAt(a, m(3))).toBe(80000);
    expect((await period(contractA, 2)).priceCents).toBe(75000);
  });
});

describe("Kontingent, erwartete Überschreitung und Zusatzbudget", () => {
  let periodId: string;
  const book = (minutes: number, kind: "BILLABLE" | "INTERNAL" | "GOODWILL", description: string) =>
    logTime({ userId: lead.userId, date: now, minutes, description, kind, orderItemId: itemA }, lead);

  it("zählt nur abrechenbare Zeit gegen das Kontingent und erkennt die erwartete Überschreitung", async () => {
    periodId = (await period(contractA, 0)).id;
    await book(240, "BILLABLE", "Kampagnenstruktur überarbeitet");
    await book(45, "GOODWILL", "Nachbesserung ohne Berechnung");
    await book(30, "INTERNAL", "Interne Abstimmung");
    let usage = await periodUsage(db, periodId, now);
    expect(usage).toMatchObject({ availableMinutes: 300, usedMinutes: 240, goodwillMinutes: 45, internalMinutes: 30, remainingMinutes: 60 });
    // Eine offene Aufgabe mit 90 Minuten Schätzung passt nicht mehr ins Kontingent.
    await db.task.create({ data: { orderId: main.orderId, orderItemId: itemA, contractPeriodId: periodId, title: "Anzeigengruppen neu aufbauen", estimateMinutes: 90 } });
    usage = await periodUsage(db, periodId, now);
    expect(usage.openTaskMinutes).toBeGreaterThanOrEqual(90);
    expect(usage.forecastMinutes).toBeGreaterThanOrEqual(330);
    expect(usage.overrunExpected).toBe(true);
  });

  it("fragt Zusatzbudget beim Kunden an: je Zeitraum eine offene Anfrage, ohne Beträge im Verlauf", async () => {
    const request = await requestExtraBudget({ periodId, minutes: 120, reason: "Zusätzliche Kampagne zum Saisonstart" }, lead);
    expect(request).toMatchObject({ status: "OPEN", minutes: 120, periodId, contractId: contractA });
    await expect(requestExtraBudget({ periodId, minutes: 60, reason: "Noch eine Anfrage" }, lead)).rejects.toThrow(/wartet bereits/);
    await expect(requestExtraBudget({ periodId, minutes: 0, reason: "Ohne Dauer" }, lead)).rejects.toThrow(/über 0/);
    const activity = await db.activity.findUniqueOrThrow({ where: { id: request.id } });
    expect(activity.visibility).toBe("CLIENT");
    expect(`${activity.title} ${activity.body}`).not.toMatch(/€|EUR/);
    expect((await periodUsage(db, periodId, now)).extraApprovedMinutes).toBe(0);
  });

  it("erhöht das Budget bei doppelter Freigabe genau einmal und hält fest, wer zugestimmt hat", async () => {
    const [request] = await extraBudgetRequests(db, { orderId: main.orderId, periodId });
    const decide = () => decideExtraBudget({ requestId: request.id, approve: true, decidedByName: customer.label, method: "Kundenportal" }, customer);
    const results = await Promise.all([decide(), decide()]);
    expect(results.filter((r) => r.changed)).toHaveLength(1);
    expect((await decide()).changed).toBe(false);

    const usage = await periodUsage(db, periodId, now);
    expect(usage).toMatchObject({ extraApprovedMinutes: 120, availableMinutes: 420, remainingMinutes: 180 });
    const contract = await db.contract.findUniqueOrThrow({ where: { id: contractA } });
    const extras = await db.billableItem.findMany({ where: { sourceType: "EXTRA_BUDGET", sourceId: periodId } });
    if (contract.overageRateCents) expect(extras.map((e) => e.netCents)).toEqual([Math.round((120 * contract.overageRateCents) / 60)]);
    else expect(extras).toHaveLength(0);

    const [decided] = await extraBudgetRequests(db, { orderId: main.orderId, periodId });
    expect(decided).toMatchObject({ status: "APPROVED", decidedByName: customer.label, method: "Kundenportal" });
    expect(decided.decidedAt).not.toBeNull();
    const audits = await db.auditLog.findMany({ where: { action: "contract.extra_budget", entityId: periodId } });
    expect(audits).toHaveLength(1);
    expect(audits[0].actorContactId).toBe(customer.contactId);
    await expect(decideExtraBudget({ requestId: request.id, approve: false, decidedByName: customer.label, method: "Kundenportal" }, customer)).rejects.toThrow(/bereits freigegeben/);
  });

  it("ändert bei Ablehnung und Rücknahme nichts am Budget", async () => {
    const declined = await requestExtraBudget({ periodId, minutes: 60, reason: "Weitere Anzeigentexte" }, lead);
    const result = await decideExtraBudget({ requestId: declined.id, approve: false, decidedByName: customer.label, method: "Kundenportal", note: "Bitte erst im nächsten Monat" }, customer);
    expect(result.request).toMatchObject({ status: "DECLINED", note: "Bitte erst im nächsten Monat" });
    const withdrawn = await requestExtraBudget({ periodId, minutes: 90, reason: "Neue Zielgruppe" }, lead);
    expect((await withdrawExtraBudgetRequest({ requestId: withdrawn.id }, lead)).status).toBe("WITHDRAWN");
    await expect(decideExtraBudget({ requestId: withdrawn.id, approve: true, decidedByName: customer.label, method: "Kundenportal" }, customer)).rejects.toThrow(/zurückgezogen/);
    expect((await periodUsage(db, periodId, now)).extraApprovedMinutes).toBe(120);
  });

  it("dokumentiert eine telefonische Freigabe mit Person und Weg", async () => {
    await approveExtraBudget({ periodId, minutes: 30, approvedByName: "Marlene Hofstetter", method: "Telefon" }, lead);
    expect((await periodUsage(db, periodId, now)).extraApprovedMinutes).toBe(150);
    const audit = await db.auditLog.findFirstOrThrow({ where: { action: "contract.extra_budget", entityId: periodId }, orderBy: { at: "desc" } });
    expect(audit.after).toMatchObject({ minutes: 30, approvedByName: "Marlene Hofstetter", method: "Telefon" });
    expect(audit.actorUserId).toBe(lead.userId);
  });
});

describe("Vertragsbedingungen: Verfall, Übertrag und Mehrarbeit je Vertrag", () => {
  it("ändert Bedingungen nur auf dem aktuellen Stand und protokolliert vorher und nachher", async () => {
    const before = await db.contract.findUniqueOrThrow({ where: { id: contractB } });
    await expect(updateContractTerms({ contractId: contractB, patch: { noticeDays: 60 }, expectedVersion: before.lockVersion + 5 }, lead)).rejects.toBeInstanceOf(ConflictError);
    await expect(updateContractTerms({ contractId: contractB, patch: { renewalMonths: 0 } }, lead)).rejects.toThrow(/1 bis 60/);
    await expect(updateContractTerms({ contractId: contractB, patch: { overagePolicy: "BILL", overageRateCents: null } }, lead)).rejects.toThrow(/Stundensatz/);
    const updated = await updateContractTerms(
      { contractId: contractB, patch: { rolloverPolicy: "CARRY_OVER", rolloverMaxMinutes: 90, overagePolicy: "BILL", overageRateCents: 10500, responsibleUserId: base.users.staff.id }, expectedVersion: before.lockVersion },
      lead,
    );
    expect(updated.lockVersion).toBe(before.lockVersion + 1);
    expect(updated.basePriceCents).toBe(before.basePriceCents);
    const audit = await db.auditLog.findFirstOrThrow({ where: { action: "contract.terms_changed", entityId: contractB } });
    expect(audit.after).toMatchObject({ rolloverPolicy: "CARRY_OVER", rolloverMaxMinutes: 90, overagePolicy: "BILL" });
    // Im Verlauf steht, was sich geändert hat – ohne Beträge.
    const activity = await db.activity.findFirstOrThrow({ where: { orderId: orderB, title: { contains: "geändert" } } });
    expect(activity.body).toContain("Stundensatz für Mehrarbeit");
    expect(activity.body).not.toMatch(/€|105/);
    // Ohne Änderung bleibt die Fassung, wie sie ist.
    expect((await updateContractTerms({ contractId: contractB, patch: { noticeDays: updated.noticeDays } }, lead)).lockVersion).toBe(updated.lockVersion);
  });

  it("überträgt nicht genutzte Zeit bis zur Obergrenze – ohne Vereinbarung verfällt sie", async () => {
    const carried = await ensurePeriod(contractB, m(2));
    expect(carried.period).toMatchObject({ includedMinutes: 300, carriedOverMinutes: 90 });
    expect((await period(contractA, 2)).carriedOverMinutes).toBe(0);
  });
});

describe("Pause", () => {
  it("gilt für ganze Monate: keine Aufgaben, kein Kontingent, keine Abrechnung", async () => {
    const pause = await pauseContract({ contractId: contractB, fromDate: addDays(m(3), 10), toDate: addDays(m(4), 5), reason: "Betriebsferien" }, lead);
    expect(isoDay(pause.fromDate)).toBe(isoDay(m(3)));
    expect(isoDay(pause.toDate)).toBe(isoDay(endOfMonth(m(4))));
    const skipped = await ensurePeriod(contractB, m(3));
    expect(skipped.period).toBeNull();
    expect(skipped.skipped).toMatch(/pausiert/);
    expect(await db.contractPeriod.count({ where: { contractId: contractB, periodStart: { gte: m(3), lte: m(4) } } })).toBe(0);
    const contract = await db.contract.findUniqueOrThrow({ where: { id: contractB }, include: { pauses: true, priceChanges: true } });
    const kinds = contractReminders(contract, now).map((r) => `${r.kind}:${isoDay(r.date)}`);
    expect(kinds).toContain(`PAUSE_START:${isoDay(m(3))}`);
    expect(kinds).toContain(`PAUSE_END:${isoDay(endOfMonth(m(4)))}`);
  });

  it("überschneidet sich nicht und gilt nicht rückwirkend für angelegte Monate", async () => {
    await expect(pauseContract({ contractId: contractB, fromDate: m(4), toDate: m(5), reason: "Verlängerung" }, lead)).rejects.toThrow(/überschneidet/);
    await expect(pauseContract({ contractId: contractB, fromDate: m(0), toDate: m(0), reason: "Rückwirkend" }, lead)).rejects.toThrow(/bereits angelegt/);
    await expect(pauseContract({ contractId: contractB, fromDate: m(6), toDate: m(5), reason: "Verdreht" }, lead)).rejects.toThrow(/vor dem Beginn/);
    await expect(pauseContract({ contractId: contractB, fromDate: m(6), toDate: m(6), reason: " " }, lead)).rejects.toThrow(/Grund/);
    expect(await db.contractPause.count({ where: { contractId: contractB } })).toBe(1);
  });

  it("lässt sich aufheben – danach entsteht der Monat wieder genau einmal", async () => {
    const pause = await db.contractPause.findFirstOrThrow({ where: { contractId: contractB } });
    await removePause({ pauseId: pause.id }, lead);
    const results = await Promise.all([ensurePeriod(contractB, m(3)), ensurePeriod(contractB, m(3))]);
    expect(results.every((r) => r.period)).toBe(true);
    expect(await db.contractPeriod.count({ where: { contractId: contractB, periodStart: m(3) } })).toBe(1);
  });
});

describe("Laufzeit, Kündigung und Schlussprüfung", () => {
  const monthly = { startDate: day(2026, 8, 1), minTermMonths: 3, noticeDays: 30, renewalMonths: 1 };
  const yearly = { startDate: day(2026, 8, 1), minTermMonths: 12, noticeDays: 30, renewalMonths: 12 };

  it("berechnet das früheste Ende aus Mindestlaufzeit, Frist und Verlängerung", () => {
    expect(isoDay(earliestEnd(monthly, day(2026, 8, 10)))).toBe("2026-10-31");
    expect(isoDay(earliestEnd(monthly, day(2026, 12, 4)))).toBe("2027-01-31");
    expect(isoDay(earliestEnd(yearly, day(2026, 12, 4)))).toBe("2027-07-31");
    // Nach Ablauf der Frist verlängert sich der Jahresvertrag um zwölf Monate.
    expect(isoDay(earliestEnd(yearly, day(2027, 7, 2)))).toBe("2028-07-31");
    // Ohne Angabe der Verlängerung gilt Monat für Monat.
    expect(isoDay(earliestEnd({ startDate: day(2026, 8, 1), minTermMonths: 0, noticeDays: 14 }, day(2026, 12, 4)))).toBe("2026-12-31");

    const running = contractTerm(monthly, day(2026, 12, 4));
    expect(running).toMatchObject({ monthly: true, minTermOver: true, renewalFixed: true });
    expect(isoDay(running.minTermEnd!)).toBe("2026-10-31");
    expect(isoDay(running.termEnd)).toBe("2026-12-31");
    const late = contractTerm(yearly, day(2027, 7, 2));
    expect(late).toMatchObject({ monthly: false, renewalFixed: true, renewalMonths: 12 });
    expect(isoDay(late.termEnd)).toBe("2027-07-31");
    expect(isoDay(late.nextRenewal!)).toBe("2027-08-01");
    expect(isoDay(late.noticeDeadline)).toBe("2028-07-01");
  });

  it("erinnert an Fristende und Verlängerung – nur mit Terminen, die sich aus dem Vertrag ergeben", () => {
    const fields = { status: "ACTIVE", endDate: null, reminderDaysBeforeEnd: 45, pauses: [], priceChanges: [] };
    const reminders = contractReminders({ ...yearly, ...fields }, day(2027, 5, 20));
    expect(reminders.map((r) => `${r.kind}:${isoDay(r.date)}:${r.due}`)).toEqual(["NOTICE_DEADLINE:2027-07-01:true", "RENEWAL:2027-08-01:false"]);
    expect(contractReminders({ ...monthly, ...fields }, day(2026, 12, 4))).toEqual([]);
    const ending = contractReminders({ ...yearly, ...fields, endDate: day(2027, 7, 31) }, day(2027, 7, 1));
    expect(ending.map((r) => `${r.kind}:${isoDay(r.date)}:${r.due}`)).toEqual(["END:2027-07-31:true"]);
    expect(contractReminders({ ...yearly, ...fields, status: "ENDED" }, day(2027, 5, 20))).toEqual([]);
    const open = contractReminders({ ...monthly, ...fields, priceChanges: [{ status: "PROPOSED", effectiveFrom: day(2027, 1, 1) }] }, day(2026, 12, 4));
    expect(open.map((r) => `${r.kind}:${isoDay(r.date)}`)).toEqual(["PRICE_OPEN:2027-01-01"]);
  });

  it("nimmt eine Kündigung nur zum frühesten Ende an – früher nur einvernehmlich", async () => {
    const contract = await db.contract.findUniqueOrThrow({ where: { id: contractB } });
    const earliest = earliestEnd(contract, now);
    const early = endOfMonth(m(0));
    if (early < earliest) await expect(terminateContract({ contractId: contractB, endDate: early, note: "Kündigung per E-Mail" }, lead)).rejects.toThrow(/frühestens/);
    await expect(terminateContract({ contractId: contractB, endDate: m(-1), note: "Rückwirkend", mutual: true }, lead)).rejects.toThrow(/abgeschlossenen Monat/);
    const ended = await terminateContract({ contractId: contractB, endDate: addDays(earliest, -3), note: "Kündigung per E-Mail vom Kunden" }, lead);
    expect(isoDay(ended.endDate!)).toBe(isoDay(earliest));
    expect(ended.terminatedAt).not.toBeNull();
    const after = await ensurePeriod(contractB, addMonths(startOfMonth(earliest), 1));
    expect(after.period).toBeNull();
    expect(after.skipped).toMatch(/beendet/);
    const loaded = await db.contract.findUniqueOrThrow({ where: { id: contractB }, include: { pauses: true, priceChanges: true } });
    expect(contractReminders(loaded, now).map((r) => r.kind)).toContain("END");
    expect(contractTerm(loaded, now).nextRenewal).toBeNull();
  });

  it("zeigt vor Vertragsende offene Aufgaben, Guthaben, letzten Bericht und noch nicht Abgerechnetes", async () => {
    const review = await contractEndReview(db, contractB, now);
    expect(review.openTasks.length).toBeGreaterThan(0);
    expect(review.remainingMinutes).toBe(300);
    expect(review.lastReport).not.toBeNull();
    expect(review.uninvoiced.length).toBeGreaterThan(0);
    expect(review.uninvoiced.every((u) => u.status !== "INVOICED")).toBe(true);
  });

  it("nimmt die Kündigung zurück – der Vertrag verlängert sich wieder wie vereinbart", async () => {
    const restored = await withdrawTermination({ contractId: contractB, note: "Kunde bleibt" }, lead);
    expect(restored.endDate).toBeNull();
    expect(restored.terminatedAt).toBeNull();
    expect(await db.auditLog.count({ where: { action: "contract.termination_withdrawn", entityId: contractB } })).toBe(1);
    if (endOfMonth(m(0)) < earliestEnd(restored, now)) {
      const mutual = await terminateContract({ contractId: contractB, endDate: m(0), note: "Einvernehmlich zum Monatsende", mutual: true }, lead);
      expect(isoDay(mutual.endDate!)).toBe(isoDay(endOfMonth(m(0))));
      await withdrawTermination({ contractId: contractB }, lead);
    }
  });
});

describe("Monatslauf nach der Preisänderung", () => {
  it("legt je Vertrag genau einen Satz an, zum jeweils gültigen Preis, und berechnet vereinbarte Mehrarbeit einmal", async () => {
    // Der zweite Kunde verbraucht im laufenden Monat eine Stunde mehr als vereinbart (Mehrarbeit wird berechnet).
    await logTime({ userId: lead.userId, date: now, minutes: 360, description: "Kontoumbau", kind: "BILLABLE", orderItemId: itemB }, lead);
    const at = new Date(Date.UTC(m(1).getUTCFullYear(), m(1).getUTCMonth(), 1, 9, 0, 0));
    await Promise.all([runMonthly(at), runMonthly(at)]);
    await runMonthly(at);

    for (const id of [contractA, contractB]) {
      expect(await db.contractPeriod.count({ where: { contractId: id, periodStart: m(1) } })).toBe(1);
      expect(await db.billableItem.count({ where: { uniqueKey: `period:${id}:${isoDay(m(1))}` } })).toBe(1);
    }
    expect(await db.report.count({ where: { orderId: main.orderId, periodStart: m(1) } })).toBe(1);
    expect((await period(contractA, 1)).billableItem).toMatchObject({ unitPriceCents: 75000, netCents: 75000 });
    expect((await period(contractB, 1)).billableItem).toMatchObject({ unitPriceCents: 65000, netCents: 65000 });
    expect((await period(contractA, 0)).priceCents).toBe(65000);

    const closedB = await period(contractB, 0);
    expect(closedB.status).toBe("CLOSED");
    const overage = await db.billableItem.findMany({ where: { sourceType: "CONTRACT_OVERAGE" } });
    expect(overage).toHaveLength(1);
    expect(overage[0]).toMatchObject({ sourceId: closedB.id, netCents: 10500, quantityMilli: 1000, status: "READY", orderId: orderB });
  });
});

describe("Kundenportal: nur wer über das Budget entscheidet, sieht Preise und bestätigt", () => {
  let viewer: { contactId: string; companyId: string; name: string; email: string | null; preview: boolean };

  async function budgetRight(allowed: boolean) {
    const where = { orderId: orderB, contactId: viewer.contactId };
    const changed = await db.orderContact.updateMany({ where, data: { portalAccess: true, canApproveBudget: allowed } });
    if (changed.count === 0) await db.orderContact.create({ data: { ...where, portalAccess: true, canApproveBudget: allowed } });
  }

  it("zeigt die angebotene Preisänderung ohne Befugnis ohne Betrag und lässt nicht entscheiden", async () => {
    const owner = second.contacts.owner;
    viewer = { contactId: owner.id, companyId: second.company.id, name: `${owner.firstName} ${owner.lastName}`, email: owner.email, preview: false };
    await budgetRight(false);
    const proposal = await proposePriceChange({ contractId: contractB, newPriceCents: 70000, effectiveFrom: m(3), reason: "Erweiterter Umfang" }, lead);

    const seen = await portalCare(viewer, orderB, now);
    expect(seen?.mayDecide).toBe(false);
    expect(seen?.contracts[0].priceChange).toMatchObject({ id: proposal.id, oldPriceCents: null, newPriceCents: null });
    expect(seen?.contracts[0].priceCents).toBeNull();
    await expect(portalDecidePriceChange(viewer, { orderId: orderB, changeId: proposal.id, confirm: true, shownPriceCents: 70000 })).rejects.toThrow(/andere Person/);

    // Ein Kontakt eines anderen Kunden erreicht den Auftrag gar nicht.
    const stranger = { ...viewer, contactId: customer.contactId, companyId: main.customer.company.id };
    expect(await portalCare(stranger, orderB, now)).toBeNull();
    await expect(portalDecidePriceChange(stranger, { orderId: orderB, changeId: proposal.id, confirm: true, shownPriceCents: 70000 })).rejects.toThrow(/nicht gefunden/);
    // Auch nicht über den eigenen Auftrag mit der fremden Änderung.
    await expect(portalDecidePriceChange({ ...stranger, name: customer.label }, { orderId: main.orderId, changeId: proposal.id, confirm: true, shownPriceCents: 70000 })).rejects.toThrow(/nicht gefunden/);
  });

  it("bestätigt mit Befugnis genau den angezeigten Preis – doppelt bestätigt wirkt einmal", async () => {
    await budgetRight(true);
    const seen = await portalCare(viewer, orderB, now);
    const change = seen!.contracts[0].priceChange!;
    expect(change).toMatchObject({ oldPriceCents: 65000, newPriceCents: 70000 });
    await expect(portalDecidePriceChange(viewer, { orderId: orderB, changeId: change.id, confirm: true, shownPriceCents: 69000 })).rejects.toThrow(/inzwischen geändert/);

    await Promise.all([1, 2].map(() => portalDecidePriceChange(viewer, { orderId: orderB, changeId: change.id, confirm: true, shownPriceCents: 70000 })));
    await portalDecidePriceChange(viewer, { orderId: orderB, changeId: change.id, confirm: true, shownPriceCents: 70000 });
    expect(await db.auditLog.count({ where: { action: "contract.price_confirmed", entityId: contractB } })).toBe(1);
    const b = await db.contract.findUniqueOrThrow({ where: { id: contractB }, include: { priceChanges: true } });
    expect(contractPriceAt(b, m(2))).toBe(65000);
    expect(contractPriceAt(b, m(3))).toBe(70000);
    expect((await period(contractB, 1)).priceCents).toBe(65000);
    // Der Verlauf ist für alle am Auftrag lesbar: kein Betrag im Text.
    const entry = await db.activity.findFirstOrThrow({ where: { orderId: orderB, title: { contains: "Preisänderung" } }, orderBy: { occurredAt: "desc" } });
    expect(`${entry.title} ${entry.body}`).not.toMatch(/€|700|650/);
  });

  it("gibt Zusatzbudget im Portal frei – die zweite Freigabe ändert nichts mehr", async () => {
    const next = await period(contractB, 1);
    const request = await requestExtraBudget({ periodId: next.id, minutes: 60, reason: "Zusätzliche Anzeigengruppe" }, lead);
    await budgetRight(false);
    await expect(portalDecideExtraBudget(viewer, { orderId: orderB, requestId: request.id, approve: true })).rejects.toThrow(/andere Person/);
    await expect(portalDecideExtraBudget({ ...viewer, contactId: customer.contactId, companyId: main.customer.company.id }, { orderId: main.orderId, requestId: request.id, approve: true })).rejects.toThrow(/nicht gefunden/);
    await budgetRight(true);
    const first = await portalDecideExtraBudget(viewer, { orderId: orderB, requestId: request.id, approve: true });
    const again = await portalDecideExtraBudget(viewer, { orderId: orderB, requestId: request.id, approve: true });
    expect(first.changed).toBe(true);
    expect(again.changed).toBe(false);
    expect((await period(contractB, 1)).extraApprovedMinutes).toBe(next.extraApprovedMinutes + 60);
    expect(first.request).toMatchObject({ status: "APPROVED", decidedByName: viewer.name, method: "Kundenportal" });
  });
});
