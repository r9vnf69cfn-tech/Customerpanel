import "server-only";
import { audit } from "@/lib/audit";
import { isoDay, today } from "@/lib/dates";
import { db } from "@/lib/db";
import { ActionError } from "@/lib/errors";
import { formatMoney } from "@/lib/money";

// Ausgaben (Eingangsrechnungen, Fremdkosten). Sie zählen in den Deckungsbeitrag des Auftrags
// und – sobald bezahlt – in die Liquidität.

export interface ExpenseActor {
  userId: string | null;
  label: string;
}

export const EXPENSE_CATEGORIES = ["Fremdleistung", "Lizenz", "Hosting und Domain", "Werbekosten", "Reisekosten", "Büro", "Sonstiges"] as const;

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
  if ((input.taxCents ?? 0) < 0) throw new ActionError("Die Umsatzsteuer kann nicht negativ sein.", { tax: "Bitte prüfen." });
  if (isoDay(input.date) > isoDay(today())) throw new ActionError("Das Belegdatum liegt in der Zukunft.", { date: "Bitte prüfen." });
}

/** Erfasst eine Ausgabe. Mit Auftrag zählt sie in dessen Ist-Kosten. */
export async function createExpense(input: ExpenseInput, actor: ExpenseActor) {
  validate(input);
  let companyId = input.companyId ?? null;
  if (input.orderId) {
    const order = await db.order.findUnique({ where: { id: input.orderId }, select: { companyId: true } });
    if (!order) throw new ActionError("Der Auftrag wurde nicht gefunden.", { orderId: "Bitte neu wählen." });
    companyId = order.companyId;
  }
  if (input.orderItemId) {
    const item = await db.orderItem.findUnique({ where: { id: input.orderItemId }, select: { orderId: true } });
    if (!item || item.orderId !== input.orderId) throw new ActionError("Die Leistung gehört nicht zu diesem Auftrag.");
  }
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
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "expense.created", entityType: "Expense", entityId: expense.id, summary: `Ausgabe erfasst: ${expense.vendor}, ${formatMoney(expense.netCents)} netto`, after: { vendor: expense.vendor, netCents: expense.netCents, orderId: expense.orderId } });
  return expense;
}
