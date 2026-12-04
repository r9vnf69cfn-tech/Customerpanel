"use server";

import { z } from "zod";
import { ActionError, formAction } from "@/lib/action";
import { db } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import { actionUser, type SessionUser } from "@/lib/session";
import { zId } from "@/lib/validation";
import { commitPaymentImport, discardPaymentImport, previewPaymentImport, resumePaymentImport, startPaymentImport, updateImportMapping, type Delimiter } from "@/server/payment-import";
import { financeActor } from "../../scope";

// Zahlungsimport. Recht: „Rechnungen ausstellen“ (finance.finalize) – dasselbe wie für das Buchen
// eines einzelnen Zahlungseingangs. Ein Kontoauszug betrifft alle Kunden, deshalb braucht der
// Import zusätzlich die Sicht auf alle Kunden.

const BASE = "/finanzen/zahlungen/import";
const MAX_BYTES = 700_000;

async function importUser(): Promise<SessionUser> {
  const user = await actionUser("finance.finalize");
  if (!hasPermission(user, "finance.view") || !hasPermission(user, "customers.view")) throw new ActionError("Für den Zahlungsimport fehlt die Berechtigung.");
  return user;
}

/** Liest Bankdateien als UTF-8; ältere Exporte in Windows-1252 werden erkannt. */
function decode(buffer: ArrayBuffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    return new TextDecoder("windows-1252").decode(buffer);
  }
}

/** Datei einlesen und einen Stapel zur Prüfung anlegen. Bucht nichts. */
export const uploadImportAction = formAction(z.object({}), async (_data, formData) => {
  const user = await importUser();
  const file = formData.get("file");
  if (!(file instanceof File) || file.size === 0) throw new ActionError("Bitte wählen Sie eine CSV-Datei aus.", { file: "Datei fehlt." });
  if (file.size > MAX_BYTES) throw new ActionError("Die Datei ist größer als 700 KB. Bitte exportieren Sie einen kürzeren Zeitraum aus dem Online-Banking.", { file: "Zu groß." });
  if (!/\.(csv|txt)$/i.test(file.name)) throw new ActionError("Erwartet wird eine CSV-Datei (Endung .csv oder .txt).", { file: "Kein CSV." });
  const batch = await startPaymentImport({ fileName: file.name, text: decode(await file.arrayBuffer()) }, financeActor(user));
  return { message: "Datei eingelesen. Bitte prüfen Sie die Vorschau.", redirectTo: `${BASE}?stapel=${batch.id}` };
});

const zColumn = z.preprocess((v) => (v === "" || v === null || v === undefined ? null : Number(v)), z.number().int().min(0).max(200).nullable());

/** Speichert die Spaltenzuordnung; die Vorschau rechnet danach neu. */
export const saveMappingAction = formAction(
  z.object({ batchId: zId, delimiter: z.enum(["semikolon", "komma", "tab"]), headerLine: z.coerce.number().int().min(0).max(50), date: zColumn, amount: zColumn, payer: zColumn, reference: zColumn, decimal: z.enum([",", "."]) }),
  async (data) => {
    const user = await importUser();
    const delimiter: Delimiter = data.delimiter === "semikolon" ? ";" : data.delimiter === "komma" ? "," : "\t";
    if (data.date === null || data.amount === null) throw new ActionError("Datum und Betrag brauchen je eine Spalte.", { [data.date === null ? "date" : "amount"]: "Bitte wählen." });
    await updateImportMapping(data.batchId, { delimiter, headerLine: data.headerLine, date: data.date, amount: data.amount, payer: data.payer, reference: data.reference, decimal: data.decimal }, financeActor(user));
    return { message: "Zuordnung gespeichert. Die Vorschau ist neu berechnet." };
  },
);

const zLines = z.preprocess((v) => (v === undefined ? [] : v), z.array(z.coerce.number().int().min(1).max(100_000)).max(1000));

/**
 * Bucht die ausgewählten Zeilen. Zuordnungen kommen nicht aus dem Browser: Für jede Zeile mit
 * Haken bei „zuordnen“ gilt der Vorschlag der serverseitig neu berechneten Vorschau.
 */
export const commitImportAction = formAction(z.object({ batchId: zId, lines: zLines, alloc: zLines }), async (data) => {
  const user = await importUser();
  if (data.lines.length === 0) throw new ActionError("Es ist keine Zeile zum Buchen ausgewählt.");
  const preview = await previewPaymentImport(db, data.batchId);
  if (!preview) throw new ActionError("Dieser Import wurde nicht gefunden.");
  const wanted = new Set(data.alloc);
  const allowed = new Set(preview.rows.filter((r) => r.status === "READY" || r.status === "POSSIBLE_DUPLICATE").map((r) => r.line));
  const lines = data.lines.filter((l) => allowed.has(l));
  if (lines.length === 0 && preview.batch.status === "PREVIEW") throw new ActionError("Die ausgewählten Zeilen lassen sich nicht buchen. Bitte laden Sie die Seite neu.");
  const allocations = preview.rows.filter((r) => lines.includes(r.line) && wanted.has(r.line)).flatMap((r) => r.suggestion.map((s) => ({ line: r.line, invoiceId: s.invoiceId, amountCents: s.amountCents })));
  const outcome = await commitPaymentImport({ batchId: data.batchId, lines, allocations }, financeActor(user));
  const parts = [`${outcome.imported} ${outcome.imported === 1 ? "Eingang" : "Eingänge"} gebucht`, outcome.skipped ? `${outcome.skipped} übersprungen` : null, outcome.failed ? `${outcome.failed} fehlerhaft` : null].filter(Boolean);
  return { message: `${parts.join(", ")}.`, redirectTo: `${BASE}?stapel=${data.batchId}` };
});

/** Verwirft einen noch nicht gebuchten Stapel samt Dateiinhalt. */
export const discardImportAction = formAction(z.object({ batchId: zId }), async (data) => {
  const user = await importUser();
  await discardPaymentImport(data.batchId, financeActor(user));
  return { message: "Import verworfen. Es wurde nichts gebucht.", redirectTo: BASE };
});

/** Holt einen unterbrochenen Lauf zurück in die Vorschau. */
export const resumeImportAction = formAction(z.object({ batchId: zId }), async (data) => {
  const user = await importUser();
  await resumePaymentImport(data.batchId, financeActor(user));
  return { message: "Der Import steht wieder in der Vorschau." };
});
