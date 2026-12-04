import "server-only";
import { addDays, addMonths, endOfMonth, formatDay, formatDayShort, formatMonth, isoWeek, startOfMonth, startOfWeek } from "@/lib/dates";
import type { Db } from "@/lib/db";
import { percentOf } from "@/lib/money";
import { openCents } from "@/server/billing";
import { contractPriceAt } from "@/server/contracts";
import type { Prisma } from "@/generated/prisma/client";

// Liquiditätsvorschau.
//
// Drei Größen stehen getrennt nebeneinander und werden nie vermischt:
//   · tatsächliche Zahlungen  – gebuchte Zahlungseingänge und bezahlte Ausgaben (Vergangenheit)
//   · fällige Forderungen     – ausgestellte, noch offene Rechnungen nach Fälligkeit
//   · geplante Abrechnung     – vereinbart, aber noch nicht berechnet (Entwürfe, abrechenbare
//                               Positionen, kommende Betreuungsmonate)
// Alles Künftige beruht auf Annahmen. Sie sind Eingaben der Funktion, stehen sichtbar auf der
// Seite und in der Adresse. Beträge sind brutto, weil Geld brutto fließt. Was das System nicht
// kennt (Gehälter, Miete, Steuern, Kontostand), wird nicht erfunden.

export interface LiquidityAssumptions {
  grid: "week" | "month";
  /** Zahl der Zeiträume ab dem laufenden. */
  periods: number;
  /** Kunden zahlen so viele Tage nach dem Fälligkeitstermin. */
  delayDays: number;
  /** Zahlungsziel für Rechnungen, die noch nicht gestellt sind. */
  termDays: number;
  /** Offene Ausgaben werden so viele Tage nach dem Belegdatum bezahlt. */
  expenseTermDays: number;
  /** Zahlungszusagen ersetzen den Fälligkeitstermin. */
  usePromises: boolean;
  /** Überfällige Forderungen: im laufenden Zeitraum erwarten oder nicht einrechnen. */
  overdue: "current" | "exclude";
  /** Laufende Betreuungsverträge über die bereits angelegten Monate hinaus fortschreiben. */
  recurring: boolean;
  /** Kontostand heute – freiwillige Angabe. Ohne sie zeigt die Vorschau nur die Veränderung. */
  startBalanceCents: number | null;
}

export const LIQUIDITY_DEFAULTS: LiquidityAssumptions = { grid: "week", periods: 12, delayDays: 0, termDays: 14, expenseTermDays: 14, usePromises: true, overdue: "exclude", recurring: true, startBalanceCents: null };

/** Zurückliegende Zeiträume, die zum Vergleich mit den tatsächlichen Zahlungen gezeigt werden. */
export const LIQUIDITY_PAST = { week: 4, month: 2 } as const;

/** Zugriffsfilter der Person, die die Vorschau ansieht. */
export interface LiquidityFilters {
  invoices?: Prisma.InvoiceWhereInput;
  billables?: Prisma.BillableItemWhereInput;
  payments?: Prisma.PaymentWhereInput;
  expenses?: Prisma.ExpenseWhereInput;
  contracts?: Prisma.ContractWhereInput;
}

export type LiquidityKind = "PAYMENT" | "RECEIVABLE" | "PROMISE" | "DRAFT" | "PLANNED" | "CONTRACT" | "EXPENSE_PAID" | "EXPENSE_OPEN";

export interface LiquidityItem {
  kind: LiquidityKind;
  date: Date;
  /** Immer positiv; die Art sagt, ob Zu- oder Abfluss. */
  amountCents: number;
  label: string;
  detail: string;
  href: string | null;
}

export interface LiquidityRow {
  start: Date;
  end: Date;
  label: string;
  past: boolean;
  current: boolean;
  /** Tatsächliche Zahlungseingänge. */
  receivedCents: number;
  /** Erwartet aus ausgestellten, offenen Rechnungen (inkl. Zahlungszusagen). */
  receivablesCents: number;
  /** Davon mit Zahlungszusage. */
  promisedCents: number;
  /** Erwartet aus geplanter Abrechnung. */
  plannedCents: number;
  /** Tatsächlich bezahlte Ausgaben. */
  expensesPaidCents: number;
  /** Erwartete Zahlung erfasster, noch offener Ausgaben. */
  expensesOpenCents: number;
  /** Tatsächlich: Eingänge abzüglich bezahlter Ausgaben. */
  actualNetCents: number;
  /** Erwartet: Forderungen und geplante Abrechnung abzüglich offener Ausgaben. */
  expectedNetCents: number;
  /** Erwartete Veränderung ab heute, aufsummiert (mit Kontostand: voraussichtlicher Stand). Für Vergangenes leer. */
  cumulativeCents: number | null;
  items: LiquidityItem[];
}

export interface LiquidityPreview {
  assumptions: LiquidityAssumptions;
  today: Date;
  rows: LiquidityRow[];
  /** Summen der laufenden und künftigen Zeiträume. */
  totals: { receivablesCents: number; plannedCents: number; expensesOpenCents: number; expectedNetCents: number };
  /** Summen der zurückliegenden Zeiträume samt laufendem bis heute. */
  actual: { receivedCents: number; expensesPaidCents: number };
  /** Was nicht in den Zeilen steht – jeweils mit Betrag und Zahl der Vorgänge. */
  outside: {
    overdue: { cents: number; count: number; items: LiquidityItem[] };
    undated: { cents: number; count: number; items: LiquidityItem[] };
    later: { cents: number; count: number };
  };
}

interface Bucketed extends LiquidityItem {
  /** Zu- oder Abfluss, tatsächlich oder erwartet. */
  column: "received" | "receivables" | "promised" | "planned" | "expensesPaid" | "expensesOpen";
}

const gross = (netCents: number, taxRateBp: number) => netCents + percentOf(netCents, taxRateBp);
const later = (a: Date, b: Date) => (a > b ? a : b);

/** Zeiträume der Vorschau: einige zurückliegende, der laufende und die kommenden. */
export function liquidityPeriods(today: Date, grid: "week" | "month", periods: number): { start: Date; end: Date; label: string; past: boolean; current: boolean }[] {
  const pastCount = LIQUIDITY_PAST[grid];
  const out: { start: Date; end: Date; label: string; past: boolean; current: boolean }[] = [];
  for (let i = -pastCount; i < periods; i++) {
    const start = grid === "week" ? addDays(startOfWeek(today), i * 7) : startOfMonth(addMonths(startOfMonth(today), i));
    const end = grid === "week" ? addDays(start, 6) : endOfMonth(start);
    out.push({ start, end, label: grid === "week" ? `KW ${isoWeek(start)} · ${formatDayShort(start)} – ${formatDayShort(end)}` : formatMonth(start), past: i < 0, current: i === 0 });
  }
  return out;
}

/** Baut die Vorschau aus dem Bestand und den Annahmen. Liest nur. */
export async function liquidityPreview(client: Db, today: Date, assumptions: LiquidityAssumptions, filters: LiquidityFilters = {}): Promise<LiquidityPreview> {
  const periods = liquidityPeriods(today, assumptions.grid, assumptions.periods);
  const first = periods[0].start;
  const last = periods[periods.length - 1].end;

  const [payments, receivables, drafts, billables, contracts, expensesPaid, expensesOpen] = await Promise.all([
    client.payment.findMany({ where: { AND: [filters.payments ?? {}, { receivedOn: { gte: first, lte: today } }] }, select: { id: true, receivedOn: true, amountCents: true, payerName: true, reference: true, company: { select: { name: true } } }, orderBy: { receivedOn: "asc" } }),
    client.invoice.findMany({
      where: { AND: [filters.invoices ?? {}, { status: { in: ["ISSUED", "PARTIALLY_PAID"] }, type: { not: "CANCELLATION" } }] },
      select: { id: true, number: true, title: true, status: true, type: true, issueDate: true, dueDate: true, paymentTermDays: true, grossCents: true, paidCents: true, creditedCents: true, company: { select: { name: true } }, promises: { where: { status: "OPEN" }, orderBy: { createdAt: "desc" }, take: 1, select: { promisedDate: true, amountCents: true } } },
    }),
    client.invoice.findMany({
      where: { AND: [filters.invoices ?? {}, { status: "DRAFT", type: { not: "CANCELLATION" }, grossCents: { gt: 0 } }] },
      select: { id: true, title: true, paymentTermDays: true, grossCents: true, company: { select: { name: true } } },
    }),
    client.billableItem.findMany({
      where: {
        AND: [
          filters.billables ?? {},
          { status: { in: ["READY", "PLANNED"] }, order: { status: { not: "CANCELLED" } } },
          // Was schon auf einem Entwurf oder einer gültigen Rechnung steht, zählt dort.
          { invoiceLines: { none: { invoice: { status: { in: ["DRAFT", "ISSUED", "PARTIALLY_PAID", "PAID"] }, type: { not: "CANCELLATION" } } } } },
        ],
      },
      select: { id: true, title: true, status: true, netCents: true, taxRateBp: true, plannedDate: true, orderId: true, milestone: { select: { plannedDate: true } }, order: { select: { number: true, company: { select: { name: true } } } } },
    }),
    assumptions.recurring
      ? client.contract.findMany({
          where: { AND: [filters.contracts ?? {}, { status: "ACTIVE", order: { status: { not: "CANCELLED" } } }] },
          select: { id: true, number: true, title: true, startDate: true, endDate: true, basePriceCents: true, taxRateBp: true, billInAdvance: true, orderId: true, company: { select: { name: true } }, priceChanges: { select: { status: true, effectiveFrom: true, newPriceCents: true } }, pauses: { select: { fromDate: true, toDate: true } }, periods: { where: { periodStart: { gte: addMonths(startOfMonth(today), -1) } }, select: { periodStart: true } } },
        })
      : [],
    client.expense.findMany({ where: { AND: [filters.expenses ?? {}, { paidOn: { gte: first, lte: last } }] }, select: { id: true, vendor: true, category: true, netCents: true, taxCents: true, paidOn: true, orderId: true } }),
    client.expense.findMany({ where: { AND: [filters.expenses ?? {}, { paidOn: null }] }, select: { id: true, vendor: true, category: true, netCents: true, taxCents: true, date: true, orderId: true } }),
  ]);

  const entries: Bucketed[] = [];
  const outside: LiquidityPreview["outside"] = { overdue: { cents: 0, count: 0, items: [] }, undated: { cents: 0, count: 0, items: [] }, later: { cents: 0, count: 0 } };

  // 1 · Tatsächliche Zahlungseingänge
  for (const payment of payments) {
    entries.push({ column: "received", kind: "PAYMENT", date: payment.receivedOn, amountCents: payment.amountCents, label: payment.payerName || payment.company?.name || "Zahler unbekannt", detail: payment.reference || "ohne Verwendungszweck", href: "/finanzen/zahlungen" });
  }

  // 2 · Fällige Forderungen: offene Rechnungen nach Fälligkeit, Zahlungszusagen zuerst
  for (const invoice of receivables) {
    let open = openCents(invoice);
    if (open <= 0) continue;
    const href = `/finanzen/rechnungen/${invoice.id}`;
    const label = `${invoice.number ?? invoice.title} · ${invoice.company.name}`;
    const promise = assumptions.usePromises ? invoice.promises[0] : undefined;
    if (promise && promise.promisedDate >= today) {
      const promised = Math.min(open, promise.amountCents ?? open);
      entries.push({ column: "promised", kind: "PROMISE", date: promise.promisedDate, amountCents: promised, label, detail: `zugesagt bis ${formatDay(promise.promisedDate)}`, href });
      open -= promised;
      if (open <= 0) continue;
    }
    const due = invoice.dueDate ?? (invoice.issueDate ? addDays(invoice.issueDate, invoice.paymentTermDays) : today);
    const expected = addDays(due, assumptions.delayDays);
    if (expected < today) {
      const item: LiquidityItem = { kind: "RECEIVABLE", date: due, amountCents: open, label, detail: `fällig seit ${formatDay(due)}`, href };
      if (assumptions.overdue === "exclude") {
        outside.overdue.cents += open;
        outside.overdue.count += 1;
        outside.overdue.items.push(item);
      } else entries.push({ ...item, column: "receivables", date: today, detail: `überfällig seit ${formatDay(due)} – im laufenden Zeitraum erwartet` });
    } else {
      entries.push({ column: "receivables", kind: "RECEIVABLE", date: expected, amountCents: open, label, detail: assumptions.delayDays > 0 ? `fällig ${formatDay(due)}, erwartet ${formatDay(expected)}` : `fällig ${formatDay(due)}`, href });
    }
  }

  // 3 · Geplante Abrechnung: Entwürfe, abrechenbare Positionen, kommende Betreuungsmonate
  for (const draft of drafts) {
    const expected = addDays(today, draft.paymentTermDays + assumptions.delayDays);
    entries.push({ column: "planned", kind: "DRAFT", date: expected, amountCents: draft.grossCents, label: `Rechnungsentwurf · ${draft.company.name}`, detail: `${draft.title} – noch nicht ausgestellt, Zahlungsziel ${draft.paymentTermDays} Tage`, href: `/finanzen/rechnungen/${draft.id}` });
  }
  for (const billable of billables) {
    const amount = gross(billable.netCents, billable.taxRateBp);
    if (amount <= 0) continue;
    const label = `${billable.title} · ${billable.order.company.name}`;
    const href = `/auftraege/${billable.orderId}/finanzen`;
    const planned = billable.status === "READY" ? today : (billable.milestone?.plannedDate ?? billable.plannedDate);
    if (!planned) {
      outside.undated.cents += amount;
      outside.undated.count += 1;
      outside.undated.items.push({ kind: "PLANNED", date: today, amountCents: amount, label, detail: `${billable.order.number} · ohne Termin`, href });
      continue;
    }
    const billing = later(planned, today);
    const expected = addDays(billing, assumptions.termDays + assumptions.delayDays);
    entries.push({ column: "planned", kind: "PLANNED", date: expected, amountCents: amount, label, detail: billable.status === "READY" ? `${billable.order.number} · abrechenbar, noch keine Rechnung` : `${billable.order.number} · abrechenbar voraussichtlich ${formatDay(planned)}`, href });
  }
  for (const contract of contracts) {
    const known = new Set(contract.periods.map((p) => p.periodStart.getTime()));
    // Monate, für die der Monatslauf noch keinen Zeitraum angelegt hat
    for (let month = startOfMonth(today); month <= last; month = startOfMonth(addMonths(month, 1))) {
      const periodEnd = endOfMonth(month);
      if (known.has(month.getTime())) continue;
      if (contract.startDate > periodEnd) continue;
      if (contract.endDate && contract.endDate < month) break;
      if (contract.pauses.some((p) => p.fromDate <= month && p.toDate >= periodEnd)) continue;
      const amount = gross(contractPriceAt(contract, month), contract.taxRateBp);
      if (amount <= 0) continue;
      const billing = later(contract.billInAdvance ? month : addDays(periodEnd, 1), today);
      const expected = addDays(billing, assumptions.termDays + assumptions.delayDays);
      entries.push({ column: "planned", kind: "CONTRACT", date: expected, amountCents: amount, label: `${contract.title} – ${formatMonth(month)} · ${contract.company.name}`, detail: `Vertrag ${contract.number} · fortgeschrieben, Abrechnung ${contract.billInAdvance ? "zu Monatsbeginn" : "nach Monatsende"}`, href: `/auftraege/${contract.orderId}/finanzen` });
    }
  }

  // 4 · Ausgaben: bezahlte nach Zahltag, offene nach angenommenem Zahltag
  for (const expense of expensesPaid) {
    if (!expense.paidOn) continue;
    entries.push({ column: "expensesPaid", kind: "EXPENSE_PAID", date: expense.paidOn, amountCents: expense.netCents + expense.taxCents, label: expense.vendor, detail: `${expense.category} · bezahlt am ${formatDay(expense.paidOn)}`, href: `/finanzen/ausgaben?q=${encodeURIComponent(expense.vendor)}` });
  }
  for (const expense of expensesOpen) {
    const expected = later(addDays(expense.date, assumptions.expenseTermDays), today);
    entries.push({ column: "expensesOpen", kind: "EXPENSE_OPEN", date: expected, amountCents: expense.netCents + expense.taxCents, label: expense.vendor, detail: `${expense.category} · Beleg vom ${formatDay(expense.date)}, noch nicht bezahlt`, href: "/finanzen/ausgaben?status=offen" });
  }

  const rows: LiquidityRow[] = periods.map((p) => ({ ...p, receivedCents: 0, receivablesCents: 0, promisedCents: 0, plannedCents: 0, expensesPaidCents: 0, expensesOpenCents: 0, actualNetCents: 0, expectedNetCents: 0, cumulativeCents: null, items: [] }));
  for (const entry of entries) {
    const { column, ...item } = entry;
    const row = rows.find((r) => item.date >= r.start && item.date <= r.end);
    if (!row) {
      // Verträge laufen ohne Ende weiter; „später“ nennt nur, was heute schon als Vorgang feststeht.
      if (item.date > last && column !== "received" && column !== "expensesPaid" && item.kind !== "CONTRACT") {
        outside.later.cents += column === "expensesOpen" ? -item.amountCents : item.amountCents;
        outside.later.count += 1;
      }
      continue;
    }
    if (column === "received") row.receivedCents += item.amountCents;
    else if (column === "receivables") row.receivablesCents += item.amountCents;
    else if (column === "promised") {
      row.receivablesCents += item.amountCents;
      row.promisedCents += item.amountCents;
    } else if (column === "planned") row.plannedCents += item.amountCents;
    else if (column === "expensesPaid") row.expensesPaidCents += item.amountCents;
    else row.expensesOpenCents += item.amountCents;
    row.items.push(item);
  }

  let running = assumptions.startBalanceCents ?? 0;
  for (const row of rows) {
    row.items.sort((a, b) => a.date.getTime() - b.date.getTime() || b.amountCents - a.amountCents);
    row.actualNetCents = row.receivedCents - row.expensesPaidCents;
    row.expectedNetCents = row.receivablesCents + row.plannedCents - row.expensesOpenCents;
    if (!row.past) {
      running += row.expectedNetCents;
      row.cumulativeCents = running;
    }
  }
  const future = rows.filter((r) => !r.past);
  return {
    assumptions,
    today,
    rows,
    totals: {
      receivablesCents: future.reduce((sum, r) => sum + r.receivablesCents, 0),
      plannedCents: future.reduce((sum, r) => sum + r.plannedCents, 0),
      expensesOpenCents: future.reduce((sum, r) => sum + r.expensesOpenCents, 0),
      expectedNetCents: future.reduce((sum, r) => sum + r.expectedNetCents, 0),
    },
    actual: { receivedCents: rows.reduce((sum, r) => sum + r.receivedCents, 0), expensesPaidCents: rows.reduce((sum, r) => sum + r.expensesPaidCents, 0) },
    outside,
  };
}
