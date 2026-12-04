import "server-only";
import type { Db } from "@/lib/db";
import { orderFinance, openCents } from "@/server/billing";
import { PASS_THROUGH_CATEGORY } from "@/server/expenses";

// Projektertrag eines Auftrags.
//
// Zwei Sichten bleiben getrennt: Der Ertrag (netto) vergleicht Honorar mit Arbeits- und
// Fremdkosten – unabhängig davon, ob schon Geld geflossen ist. Die Liquidität (brutto) zeigt,
// was berechnet, eingegangen und noch offen ist.
//
// Werbebudget ist nie Agenturumsatz: Zahlt der Kunde direkt an die Plattform, taucht es in keiner
// Zahl auf. Läuft es über die Agentur, ist es ein durchlaufender Posten – die berechneten
// Budgetpositionen und das ausgelegte Budget (Ausgaben der Kategorie „Werbekosten“) stehen
// getrennt und zählen weder zum Umsatz noch zu den Fremdkosten.

export interface ProfitLabourRow {
  userId: string;
  name: string;
  minutes: number;
  /** Kosten der Zeit mit Kostensatz. */
  costCents: number;
  /** Zeit ohne Kostensatz – fehlt in den Kosten und wird nicht als 0 gerechnet. */
  unratedMinutes: number;
  /** Kostensatz je Stunde, wenn für alle Einträge derselbe gilt. */
  rateCents: number | null;
}

export interface ProfitExpenseRow {
  category: string;
  netCents: number;
  count: number;
  /** Durchlaufendes Werbebudget – kein Aufwand des Auftrags. */
  passThrough: boolean;
}

export interface ProfitPaymentRow {
  allocationId: string;
  receivedOn: Date;
  amountCents: number;
  invoiceId: string;
  invoiceNumber: string | null;
}

export interface ProjectProfit {
  /** Vereinbart (netto), ohne Werbebudget. */
  agreed: { originalFeeCents: number; changeFeeCents: number; thirdPartyCents: number; oneTimeCents: number; monthlyFeeCents: number };
  /** Kalkulation der laufenden Betreuung je Monat – nur, wenn es laufende Leistungen gibt. */
  monthlyPlan: { feeCents: number; minutes: number | null; labourCents: number | null; marginCents: number | null } | null;
  /** Werbebudget: nie Umsatz. */
  media: { directMonthlyCents: number; viaAgencyMonthlyCents: number; invoicedNetCents: number; spentNetCents: number };
  /** Voraussichtlich: Kalkulation der einmaligen Leistungen. `null` = es fehlt eine Angabe. */
  planned: { revenueCents: number | null; minutes: number | null; labourCents: number | null; externalCents: number | null; marginCents: number | null; marginBp: number | null };
  /** Tatsächlich: bisher berechnet, erfasst und gebucht. */
  actual: {
    revenueCents: number;
    oneTimeRevenueCents: number;
    recurringRevenueCents: number;
    minutes: number;
    labourCents: number;
    unratedMinutes: number;
    /** Als „intern“ gebuchte Zeit am Auftrag – zählt nicht in die Arbeitskosten des Auftrags. */
    internalMinutes: number;
    externalCents: number;
    marginCents: number;
    marginBp: number | null;
    /** Falsch, solange Zeit ohne Kostensatz erfasst ist. */
    complete: boolean;
  };
  labour: ProfitLabourRow[];
  expenses: ProfitExpenseRow[];
  /** Liquidität (brutto). */
  cash: { invoicedGrossCents: number; paidCents: number; openCents: number; overdueCents: number; expensePaidGrossCents: number; expenseOpenGrossCents: number; payments: ProfitPaymentRow[] };
  missing: string[];
}

const bp = (part: number, whole: number): number | null => (whole > 0 ? Math.round((part * 10000) / whole) : null);

/** Ertrag und Liquidität eines Auftrags mit den Vorgängen hinter jeder Zahl. */
export async function projectProfit(client: Db, orderId: string, now: Date): Promise<ProjectProfit> {
  const [finance, items, invoices, expenses, entries] = await Promise.all([
    orderFinance(client, orderId, now),
    client.orderItem.findMany({ where: { orderId, status: { not: "CANCELLED" }, billing: "MONTHLY", costKind: "FEE" }, select: { title: true, netCents: true, plannedMinutes: true, internalCostRateCents: true } }),
    client.invoice.findMany({
      where: { orderId, status: { in: ["ISSUED", "PARTIALLY_PAID", "PAID"] }, type: { not: "CANCELLATION" } },
      select: {
        id: true,
        number: true,
        status: true,
        type: true,
        dueDate: true,
        grossCents: true,
        paidCents: true,
        creditedCents: true,
        lines: { select: { netCents: true, costKind: true, billableItem: { select: { sourceType: true } } } },
        allocations: { select: { id: true, amountCents: true, payment: { select: { receivedOn: true } } } },
      },
    }),
    client.expense.findMany({ where: { orderId }, select: { category: true, netCents: true, taxCents: true, paidOn: true } }),
    client.timeEntry.findMany({ where: { orderId }, select: { userId: true, minutes: true, kind: true, costRateCents: true, user: { select: { name: true, costRateCents: true } } } }),
  ]);

  // Umsatz: berechnete Positionen ohne Werbebudget, getrennt nach einmalig und laufend.
  let mediaInvoiced = 0;
  let recurring = 0;
  let oneTime = 0;
  for (const invoice of invoices) {
    for (const line of invoice.lines) {
      if (line.costKind === "MEDIA_BUDGET") mediaInvoiced += line.netCents;
      else if (line.billableItem && ["CONTRACT_PERIOD", "EXTRA_BUDGET"].includes(line.billableItem.sourceType)) recurring += line.netCents;
      else oneTime += line.netCents;
    }
  }
  const revenueCents = oneTime + recurring;

  // Arbeitszeit je Person. „Intern“ gebuchte Zeit zählt wie in der Abrechnung nicht zum Auftrag.
  const people = new Map<string, ProfitLabourRow & { rates: Set<number | null> }>();
  let internalMinutes = 0;
  for (const entry of entries) {
    if (entry.kind === "INTERNAL") {
      internalMinutes += entry.minutes;
      continue;
    }
    const row = people.get(entry.userId) ?? { userId: entry.userId, name: entry.user.name, minutes: 0, costCents: 0, unratedMinutes: 0, rateCents: null, rates: new Set<number | null>() };
    const rate = entry.costRateCents ?? entry.user.costRateCents ?? null;
    row.minutes += entry.minutes;
    if (rate === null) row.unratedMinutes += entry.minutes;
    else row.costCents += Math.round((entry.minutes * rate) / 60);
    row.rates.add(rate);
    people.set(entry.userId, row);
  }
  const labour: ProfitLabourRow[] = [...people.values()]
    .map(({ rates, ...row }) => ({ ...row, rateCents: rates.size === 1 ? ([...rates][0] ?? null) : null }))
    .sort((a, b) => b.minutes - a.minutes);

  // Fremdkosten je Kategorie; ausgelegtes Werbebudget steht getrennt.
  const categories = new Map<string, ProfitExpenseRow>();
  let expensePaidGross = 0;
  let expenseOpenGross = 0;
  for (const expense of expenses) {
    const row = categories.get(expense.category) ?? { category: expense.category, netCents: 0, count: 0, passThrough: expense.category === PASS_THROUGH_CATEGORY };
    row.netCents += expense.netCents;
    row.count += 1;
    categories.set(expense.category, row);
    if (expense.paidOn) expensePaidGross += expense.netCents + expense.taxCents;
    else expenseOpenGross += expense.netCents + expense.taxCents;
  }
  const expenseRows = [...categories.values()].sort((a, b) => Number(a.passThrough) - Number(b.passThrough) || b.netCents - a.netCents);
  const spentMedia = expenseRows.filter((r) => r.passThrough).reduce((sum, r) => sum + r.netCents, 0);
  const externalCents = expenseRows.filter((r) => !r.passThrough).reduce((sum, r) => sum + r.netCents, 0);

  // Kalkulation der laufenden Betreuung je Monat
  let monthlyPlan: ProjectProfit["monthlyPlan"] = null;
  if (items.length > 0) {
    const feeCents = items.reduce((sum, i) => sum + i.netCents, 0);
    const minutes = items.every((i) => i.plannedMinutes !== null) ? items.reduce((sum, i) => sum + (i.plannedMinutes ?? 0), 0) : null;
    const labourCents = items.every((i) => i.plannedMinutes !== null && i.internalCostRateCents !== null) ? items.reduce((sum, i) => sum + Math.round(((i.plannedMinutes ?? 0) * (i.internalCostRateCents ?? 0)) / 60), 0) : null;
    monthlyPlan = { feeCents, minutes, labourCents, marginCents: labourCents === null ? null : feeCents - labourCents };
  }

  const oneTimeAgreed = finance.originalFeeCents + finance.changeFeeCents + finance.thirdPartyCents;
  const plannedRevenue = oneTimeAgreed > 0 ? oneTimeAgreed : null;
  const plannedMargin = plannedRevenue === null || finance.plannedLabourCents === null || finance.expectedExternalCents === null ? null : plannedRevenue - finance.plannedLabourCents - finance.expectedExternalCents;
  const marginCents = revenueCents - finance.actualLabourCents - externalCents;

  const payments: ProfitPaymentRow[] = invoices
    .flatMap((invoice) => invoice.allocations.map((a) => ({ allocationId: a.id, receivedOn: a.payment.receivedOn, amountCents: a.amountCents, invoiceId: invoice.id, invoiceNumber: invoice.number })))
    .sort((a, b) => b.receivedOn.getTime() - a.receivedOn.getTime());

  return {
    agreed: { originalFeeCents: finance.originalFeeCents, changeFeeCents: finance.changeFeeCents, thirdPartyCents: finance.thirdPartyCents, oneTimeCents: oneTimeAgreed, monthlyFeeCents: finance.monthlyFeeCents },
    monthlyPlan,
    media: { directMonthlyCents: finance.mediaDirectMonthlyCents, viaAgencyMonthlyCents: finance.mediaViaAgencyMonthlyCents, invoicedNetCents: mediaInvoiced, spentNetCents: spentMedia },
    planned: {
      revenueCents: plannedRevenue,
      minutes: plannedRevenue === null ? null : finance.plannedMinutes,
      labourCents: plannedRevenue === null ? null : finance.plannedLabourCents,
      externalCents: plannedRevenue === null ? null : finance.expectedExternalCents,
      marginCents: plannedMargin,
      marginBp: plannedMargin === null || plannedRevenue === null ? null : bp(plannedMargin, plannedRevenue),
    },
    actual: {
      revenueCents,
      oneTimeRevenueCents: oneTime,
      recurringRevenueCents: recurring,
      minutes: finance.actualMinutes,
      labourCents: finance.actualLabourCents,
      unratedMinutes: finance.unratedMinutes,
      internalMinutes,
      externalCents,
      marginCents,
      marginBp: bp(marginCents, revenueCents),
      complete: finance.unratedMinutes === 0,
    },
    labour,
    expenses: expenseRows,
    cash: {
      invoicedGrossCents: invoices.reduce((sum, i) => sum + i.grossCents, 0),
      paidCents: invoices.reduce((sum, i) => sum + i.paidCents, 0),
      openCents: invoices.reduce((sum, i) => sum + openCents(i), 0),
      overdueCents: invoices.filter((i) => i.dueDate && i.dueDate < now).reduce((sum, i) => sum + openCents(i), 0),
      expensePaidGrossCents: expensePaidGross,
      expenseOpenGrossCents: expenseOpenGross,
      payments,
    },
    missing: finance.missing,
  };
}
