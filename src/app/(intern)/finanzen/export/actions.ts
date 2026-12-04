"use server";

import { z } from "zod";
import { ActionError, formAction } from "@/lib/action";
import { hasPermission } from "@/lib/permissions";
import { actionUser } from "@/lib/session";
import { zBool, zDay } from "@/lib/validation";
import { createAccountingExport } from "@/server/accounting-export";
import { expenseScope } from "../ausgaben/scope";
import { financeActor, invoiceScope, paymentScope } from "../scope";

/**
 * Erstellt den Buchhaltungsexport für einen Zeitraum. Rechte: „Daten exportieren“ und „Finanzen
 * ansehen“. Enthalten ist nur, was die Person selbst sehen darf; die Datei ruft nur sie ab.
 */
export const createExportAction = formAction(z.object({ from: zDay, to: zDay, documents: zBool }), async (data) => {
  const user = await actionUser("data.export");
  if (!hasPermission(user, "finance.view")) throw new ActionError("Für den Buchhaltungsexport fehlt das Recht, Finanzen anzusehen.");
  const { file, summary } = await createAccountingExport({ from: data.from, to: data.to, documents: data.documents }, financeActor(user), { invoices: invoiceScope(user), payments: paymentScope(user), expenses: expenseScope(user) });
  const missing = summary.documents.missing.length;
  return { message: missing ? `Export erstellt – ${missing} Belegdatei${missing === 1 ? "" : "en"} fehlen im Speicher (siehe Übersicht im Archiv).` : "Export erstellt. Die Datei steht im Protokoll zum Herunterladen bereit.", redirectTo: `/finanzen/export?von=${summary.from}&bis=${summary.to}&erstellt=${file.id}#protokoll` };
});
