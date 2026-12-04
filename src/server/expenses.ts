import "server-only";
import { audit, changedFields } from "@/lib/audit";
import { formatDay, isoDay, today } from "@/lib/dates";
import { db, type Db } from "@/lib/db";
import { ActionError } from "@/lib/errors";
import { formatMoney } from "@/lib/money";
import type { Prisma } from "@/generated/prisma/client";

// Ausgaben (Eingangsrechnungen, Fremdkosten). Sie zählen in den Deckungsbeitrag des Auftrags
// und – sobald bezahlt – in die Liquidität. Ausgelegtes Werbebudget (Kategorie „Werbekosten“)
// ist ein durchlaufender Posten: Es zählt in die Liquidität, aber nie in den Ertrag.

export interface ExpenseActor {
  userId: string | null;
  label: string;
}

export const EXPENSE_CATEGORIES = ["Freelancer", "Fremdleistung", "Produktion", "Lizenz", "Hosting und Domain", "Werbekosten", "Reisekosten", "Büro", "Sonstiges"] as const;

/** Kategorie für Werbebudget, das die Agentur für den Kunden an eine Plattform zahlt. */
export const PASS_THROUGH_CATEGORY = "Werbekosten";

/** Dateitypen, die als Beleg einer Ausgabe taugen. */
export const RECEIPT_TYPES = ["application/pdf", "image/jpeg", "image/png", "image/webp"] as const;

export interface ExpenseInput {
  vendor: string;
  category: string;
  description?: string;
  date: Date;
  netCents: number;
  taxCents?: number;
  vendorInvoiceNo?: string | null;
  orderId?: string | null;
  orderItemId?: string | null;
  companyId?: string | null;
  receiptFileId?: string | null;
  paidOn?: Date | null;
  rebillable?: boolean;
}

function validate(input: ExpenseInput) {
  if (!input.vendor.trim()) throw new ActionError("Bitte den Lieferanten angeben.", { vendor: "Lieferant fehlt." });
  if (!Number.isInteger(input.netCents) || input.netCents <= 0) throw new ActionError("Bitte einen Nettobetrag über 0 angeben.", { net: "Betrag fehlt." });
  if (!Number.isInteger(input.taxCents ?? 0) || (input.taxCents ?? 0) < 0) throw new ActionError("Die Umsatzsteuer kann nicht negativ sein.", { tax: "Bitte prüfen." });
  if ((input.taxCents ?? 0) > input.netCents) throw new ActionError("Die Umsatzsteuer ist höher als der Nettobetrag.", { tax: "Bitte prüfen." });
  if (isoDay(input.date) > isoDay(today())) throw new ActionError("Das Belegdatum liegt in der Zukunft.", { date: "Bitte prüfen." });
  if (input.paidOn && isoDay(input.paidOn) > isoDay(today())) throw new ActionError("„Bezahlt am“ liegt in der Zukunft. Tragen Sie die Zahlung ein, sobald sie ausgeführt ist.", { paidOn: "Bitte prüfen." });
}

/** Auftrag und Leistung prüfen; die Firma folgt dem Auftrag. */
async function resolveTarget(input: ExpenseInput, client: Db): Promise<string | null> {
  let companyId = input.companyId ?? null;
  if (input.orderId) {
    const order = await client.order.findUnique({ where: { id: input.orderId }, select: { companyId: true } });
    if (!order) throw new ActionError("Der Auftrag wurde nicht gefunden.", { orderId: "Bitte neu wählen." });
    companyId = order.companyId;
  } else if (companyId) {
    const company = await client.company.findUnique({ where: { id: companyId }, select: { id: true } });
    if (!company) throw new ActionError("Der Kunde wurde nicht gefunden.", { companyId: "Bitte neu wählen." });
  }
  if (input.orderItemId) {
    const item = await client.orderItem.findUnique({ where: { id: input.orderItemId }, select: { orderId: true } });
    if (!item || item.orderId !== input.orderId) throw new ActionError("Die Leistung gehört nicht zu diesem Auftrag.");
  }
  return companyId;
}

/**
 * Ein Beleg ist eine frisch hochgeladene Datei der Kategorie „Beleg“, die noch an keiner anderen
 * Ausgabe hängt. Eine Datei-ID aus dem Browser allein genügt nicht: Neu angehängt wird nur, was
 * die handelnde Person selbst hochgeladen hat.
 */
async function checkReceipt(fileId: string, expenseId: string | null, actor: ExpenseActor, client: Db) {
  const file = await client.fileAsset.findUnique({ where: { id: fileId }, select: { id: true, category: true, deletedAt: true, mimeType: true, uploadedByUserId: true } });
  const problem = { receiptFileId: "Bitte den Beleg erneut hochladen." };
  if (!file || file.deletedAt || file.category !== "RECEIPT") throw new ActionError("Der Beleg wurde nicht gefunden. Bitte laden Sie ihn erneut hoch.", problem);
  if (!(RECEIPT_TYPES as readonly string[]).includes(file.mimeType)) throw new ActionError("Als Beleg eignen sich PDF-Dateien und Bilder (JPG, PNG, WebP).", problem);
  if (actor.userId && file.uploadedByUserId !== actor.userId) throw new ActionError("Dieser Beleg wurde nicht von Ihnen hochgeladen. Bitte laden Sie ihn erneut hoch.", problem);
  const other = await client.expense.findFirst({ where: { receiptFileId: fileId, ...(expenseId ? { id: { not: expenseId } } : {}) }, select: { id: true } });
  if (other) throw new ActionError("Dieser Beleg hängt bereits an einer anderen Ausgabe.", problem);
}

const snapshot = (e: { vendor: string; category: string; description: string; date: Date; netCents: number; taxCents: number; vendorInvoiceNo: string | null; orderId: string | null; companyId: string | null; receiptFileId: string | null; paidOn: Date | null; rebillable: boolean }) => ({
  vendor: e.vendor,
  category: e.category,
  description: e.description,
  date: isoDay(e.date),
  netCents: e.netCents,
  taxCents: e.taxCents,
  vendorInvoiceNo: e.vendorInvoiceNo,
  orderId: e.orderId,
  companyId: e.companyId,
  receiptFileId: e.receiptFileId,
  paidOn: e.paidOn ? isoDay(e.paidOn) : null,
  rebillable: e.rebillable,
});

/** Erfasst eine Ausgabe. Mit Auftrag zählt sie in dessen Ist-Kosten. */
export async function createExpense(input: ExpenseInput, actor: ExpenseActor) {
  validate(input);
  const companyId = await resolveTarget(input, db);
  if (input.receiptFileId) await checkReceipt(input.receiptFileId, null, actor, db);
  const expense = await db.expense.create({
    data: {
      vendor: input.vendor.trim(),
      category: input.category || "Sonstiges",
      description: input.description?.trim() ?? "",
      date: input.date,
      netCents: input.netCents,
      taxCents: input.taxCents ?? 0,
      vendorInvoiceNo: input.vendorInvoiceNo?.trim() || null,
      orderId: input.orderId ?? null,
      orderItemId: input.orderItemId ?? null,
      companyId,
      receiptFileId: input.receiptFileId ?? null,
      paidOn: input.paidOn ?? null,
      rebillable: input.rebillable ?? false,
      createdById: actor.userId,
    },
  });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "expense.created", entityType: "Expense", entityId: expense.id, summary: `Ausgabe erfasst: ${expense.vendor}, ${formatMoney(expense.netCents)} netto`, after: snapshot(expense), companyId: expense.companyId, orderId: expense.orderId });
  return expense;
}

/** Ändert eine Ausgabe. Jede Änderung steht mit altem und neuem Wert im Protokoll. */
export async function updateExpense(expenseId: string, input: ExpenseInput, actor: ExpenseActor) {
  validate(input);
  return db.$transaction(async (tx) => {
    const before = await tx.expense.findUnique({ where: { id: expenseId } });
    if (!before) throw new ActionError("Die Ausgabe wurde nicht gefunden.");
    const companyId = await resolveTarget(input, tx);
    const receiptFileId = input.receiptFileId === undefined ? before.receiptFileId : input.receiptFileId;
    if (receiptFileId && receiptFileId !== before.receiptFileId) await checkReceipt(receiptFileId, expenseId, actor, tx);
    const expense = await tx.expense.update({
      where: { id: expenseId },
      data: {
        vendor: input.vendor.trim(),
        category: input.category || "Sonstiges",
        description: input.description?.trim() ?? "",
        date: input.date,
        netCents: input.netCents,
        taxCents: input.taxCents ?? 0,
        vendorInvoiceNo: input.vendorInvoiceNo?.trim() || null,
        orderId: input.orderId ?? null,
        orderItemId: input.orderId && input.orderId === before.orderId ? (input.orderItemId ?? before.orderItemId) : (input.orderItemId ?? null),
        companyId,
        receiptFileId,
        paidOn: input.paidOn ?? null,
        rebillable: input.rebillable ?? false,
      },
    });
    // Ein ersetzter Beleg wird nicht mehr gebraucht.
    if (before.receiptFileId && before.receiptFileId !== expense.receiptFileId) await tx.fileAsset.updateMany({ where: { id: before.receiptFileId, category: "RECEIPT" }, data: { deletedAt: new Date() } });
    const diff = changedFields(snapshot(before), snapshot(expense));
    if (diff) await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "expense.updated", entityType: "Expense", entityId: expense.id, summary: `Ausgabe geändert: ${expense.vendor}, ${formatMoney(expense.netCents)} netto`, before: diff.before, after: diff.after, companyId: expense.companyId, orderId: expense.orderId }, tx);
    return expense;
  });
}

/** Trägt ein, wann eine Ausgabe bezahlt wurde – oder nimmt die Zahlung zurück. */
export async function setExpensePaid(expenseId: string, paidOn: Date | null, actor: ExpenseActor) {
  if (paidOn && isoDay(paidOn) > isoDay(today())) throw new ActionError("„Bezahlt am“ liegt in der Zukunft.", { paidOn: "Bitte prüfen." });
  return db.$transaction(async (tx) => {
    const before = await tx.expense.findUnique({ where: { id: expenseId } });
    if (!before) throw new ActionError("Die Ausgabe wurde nicht gefunden.");
    if (isoDay(before.paidOn) === isoDay(paidOn)) return before;
    const expense = await tx.expense.update({ where: { id: expenseId }, data: { paidOn } });
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: paidOn ? "expense.paid" : "expense.unpaid", entityType: "Expense", entityId: expense.id, summary: paidOn ? `Ausgabe ${expense.vendor} als bezahlt eingetragen (${formatDay(paidOn)})` : `Zahlung der Ausgabe ${expense.vendor} zurückgenommen`, before: { paidOn: before.paidOn ? isoDay(before.paidOn) : null }, after: { paidOn: paidOn ? isoDay(paidOn) : null }, companyId: expense.companyId, orderId: expense.orderId }, tx);
    return expense;
  });
}

/** Entfernt eine irrtümlich erfasste Ausgabe samt Beleg. Der vollständige Stand bleibt im Protokoll. */
export async function deleteExpense(expenseId: string, actor: ExpenseActor) {
  return db.$transaction(async (tx) => {
    const expense = await tx.expense.findUnique({ where: { id: expenseId } });
    if (!expense) return null;
    await tx.expense.delete({ where: { id: expenseId } });
    if (expense.receiptFileId) await tx.fileAsset.updateMany({ where: { id: expense.receiptFileId, category: "RECEIPT" }, data: { deletedAt: new Date() } });
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "expense.deleted", entityType: "Expense", entityId: expense.id, summary: `Ausgabe entfernt: ${expense.vendor}, ${formatMoney(expense.netCents)} netto vom ${formatDay(expense.date)}`, before: snapshot(expense), companyId: expense.companyId, orderId: expense.orderId }, tx);
    return expense;
  });
}

export interface ExpenseTotals {
  count: number;
  netCents: number;
  taxCents: number;
  grossCents: number;
  /** Brutto der noch nicht bezahlten Ausgaben. */
  unpaidGrossCents: number;
  unpaidCount: number;
}

/** Summen einer Auswahl von Ausgaben. */
export async function expenseTotals(client: Db, where: Prisma.ExpenseWhereInput): Promise<ExpenseTotals> {
  const [all, unpaid] = await Promise.all([
    client.expense.aggregate({ where, _sum: { netCents: true, taxCents: true }, _count: true }),
    client.expense.aggregate({ where: { AND: [where, { paidOn: null }] }, _sum: { netCents: true, taxCents: true }, _count: true }),
  ]);
  const netCents = all._sum.netCents ?? 0;
  const taxCents = all._sum.taxCents ?? 0;
  return { count: all._count, netCents, taxCents, grossCents: netCents + taxCents, unpaidGrossCents: (unpaid._sum.netCents ?? 0) + (unpaid._sum.taxCents ?? 0), unpaidCount: unpaid._count };
}

export interface OrderExpenseRow {
  /** `null` steht für Ausgaben ohne Auftrag. */
  orderId: string | null;
  count: number;
  netCents: number;
  taxCents: number;
  unpaidGrossCents: number;
  /** Davon durchlaufendes Werbebudget (netto) – kein Aufwand des Auftrags. */
  passThroughNetCents: number;
  byCategory: { category: string; netCents: number; count: number }[];
}

/** Auswertung je Auftrag: Summe, offene Zahlungen und Verteilung auf Kategorien – höchste Kosten zuerst. */
export async function expensesByOrder(client: Db, where: Prisma.ExpenseWhereInput): Promise<OrderExpenseRow[]> {
  const [groups, unpaid] = await Promise.all([
    client.expense.groupBy({ by: ["orderId", "category"], where, _sum: { netCents: true, taxCents: true }, _count: true }),
    client.expense.groupBy({ by: ["orderId"], where: { AND: [where, { paidOn: null }] }, _sum: { netCents: true, taxCents: true } }),
  ]);
  const open = new Map(unpaid.map((u) => [u.orderId, (u._sum.netCents ?? 0) + (u._sum.taxCents ?? 0)]));
  const rows = new Map<string | null, OrderExpenseRow>();
  for (const group of groups) {
    const row = rows.get(group.orderId) ?? { orderId: group.orderId, count: 0, netCents: 0, taxCents: 0, unpaidGrossCents: open.get(group.orderId) ?? 0, passThroughNetCents: 0, byCategory: [] };
    const net = group._sum.netCents ?? 0;
    row.count += group._count;
    row.netCents += net;
    row.taxCents += group._sum.taxCents ?? 0;
    if (group.category === PASS_THROUGH_CATEGORY) row.passThroughNetCents += net;
    row.byCategory.push({ category: group.category, netCents: net, count: group._count });
    rows.set(group.orderId, row);
  }
  return [...rows.values()].map((row) => ({ ...row, byCategory: row.byCategory.sort((a, b) => b.netCents - a.netCents) })).sort((a, b) => b.netCents - a.netCents);
}
