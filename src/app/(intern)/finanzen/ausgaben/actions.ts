"use server";

import { z } from "zod";
import { assertOrderAccess } from "@/lib/access";
import { ActionError, formAction } from "@/lib/action";
import { db } from "@/lib/db";
import { actionUser } from "@/lib/session";
import { zBool, zDay, zId, zMoney, zOptionalDay, zOptionalId, zOptionalMoney, zOptionalText, zText } from "@/lib/validation";
import { createExpense, deleteExpense, EXPENSE_CATEGORIES, setExpensePaid, updateExpense } from "@/server/expenses";
import { financeActor } from "../scope";
import { assertExpenseAccess } from "./scope";

// Ausgaben erfassen und pflegen. Recht: „Rechnungen vorbereiten“ (finance.prepare) – wer nur
// einsehen darf, ändert nichts. Der Zugriff auf Auftrag und Ausgabe wird je Datensatz geprüft.

const fields = {
  vendor: zText(200, "Bitte den Lieferanten angeben."),
  category: zText(60, "Bitte eine Kategorie wählen."),
  description: zOptionalText(500),
  date: zDay,
  net: zMoney,
  tax: zOptionalMoney,
  vendorInvoiceNo: zOptionalText(80),
  orderId: zOptionalId,
  receiptFileId: zOptionalId,
  removeReceipt: zBool,
  paidOn: zOptionalDay,
  rebillable: zBool,
};

/** Legt eine Ausgabe an oder ändert sie. */
export const saveExpenseAction = formAction(z.object({ expenseId: zOptionalId, ...fields }), async (data) => {
  const user = await actionUser("finance.prepare");
  if (data.orderId) await assertOrderAccess(user, data.orderId);
  if (data.expenseId) await assertExpenseAccess(user, data.expenseId);
  // Neue Kategorien entstehen nicht nebenbei; eine ältere bleibt an ihrer Ausgabe erhalten.
  const known = (EXPENSE_CATEGORIES as readonly string[]).includes(data.category) || (!!data.expenseId && (await db.expense.count({ where: { id: data.expenseId, category: data.category } })) > 0);
  if (!known) throw new ActionError("Bitte eine Kategorie aus der Liste wählen.", { category: "Unbekannte Kategorie." });
  const input = {
    vendor: data.vendor,
    category: data.category,
    description: data.description,
    date: data.date,
    netCents: data.net,
    taxCents: data.tax ?? 0,
    vendorInvoiceNo: data.vendorInvoiceNo,
    orderId: data.orderId ?? null,
    paidOn: data.paidOn,
    rebillable: data.rebillable,
  };
  if (data.expenseId) {
    // Ohne neuen Upload bleibt der vorhandene Beleg, außer er wird ausdrücklich entfernt.
    await updateExpense(data.expenseId, { ...input, receiptFileId: data.receiptFileId ?? (data.removeReceipt ? null : undefined) }, financeActor(user));
    return { message: "Ausgabe gespeichert." };
  }
  await createExpense({ ...input, receiptFileId: data.receiptFileId ?? null }, financeActor(user));
  return { message: "Ausgabe erfasst." };
});

/** Trägt den Zahltag ein; ohne Datum gilt die Ausgabe wieder als offen. */
export const setExpensePaidAction = formAction(z.object({ expenseId: zId, paidOn: zOptionalDay }), async (data) => {
  const user = await actionUser("finance.prepare");
  await assertExpenseAccess(user, data.expenseId);
  await setExpensePaid(data.expenseId, data.paidOn, financeActor(user));
  return { message: data.paidOn ? "Zahlung eingetragen." : "Die Ausgabe gilt wieder als offen." };
});

/** Entfernt eine irrtümlich erfasste Ausgabe. */
export const deleteExpenseAction = formAction(z.object({ expenseId: zId, back: zOptionalText(600) }), async (data) => {
  const user = await actionUser("finance.prepare");
  await assertExpenseAccess(user, data.expenseId);
  await deleteExpense(data.expenseId, financeActor(user));
  // Zurück zur Liste mit denselben Filtern – nur innerhalb dieser Seite.
  return data.back.startsWith("/finanzen/ausgaben") ? { message: "Ausgabe entfernt.", redirectTo: data.back } : { message: "Ausgabe entfernt." };
});
