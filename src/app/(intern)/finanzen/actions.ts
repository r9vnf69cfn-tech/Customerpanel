"use server";

import { z } from "zod";
import { assertCompanyAccess, assertOrderAccess } from "@/lib/access";
import { formAction } from "@/lib/action";
import { formatDay, today } from "@/lib/dates";
import { db } from "@/lib/db";
import { formatMoney, parseMoney, parseQuantity } from "@/lib/money";
import { hasPermission } from "@/lib/permissions";
import { actionUser, ActionError, type SessionUser } from "@/lib/session";
import { zBool, zDay, zId, zInt, zMoney, zNullableText, zOptionalDay, zOptionalEmail, zOptionalId, zOptionalMoney, zOptionalText, zPercent, zStringList, zText, zVersion } from "@/lib/validation";
import {
  addBillablesToDraft,
  addManualLine,
  allocatePayment,
  cancelInvoice,
  createCorrectionDraft,
  createInvoiceDraft,
  createManualInvoiceDraft,
  deleteInvoiceDraft,
  deletePayment,
  finalizeInvoice,
  markBillableReady,
  openCents,
  publishInvoice,
  rebuildInvoiceDraft,
  recordPayment,
  recordPaymentPromise,
  refreshDraftAddress,
  removeAllocation,
  removeLine,
  sendReminder,
  setRemindersPaused,
  suggestAllocations,
  updateInvoiceDraft,
  updateLine,
  type AllocationInput,
  type AllocationSuggestion,
} from "@/server/billing";
import type { AddressSnapshot } from "@/server/documents/build";
import { assertInvoiceAccess, assertPaymentAccess, financeActor, invoiceScope } from "./scope";

// Aktionen der Finanzen. Jede Aktion prüft das Recht und den Zugriff auf genau den Beleg,
// bevor sie die Fachfunktion in `@/server/billing` aufruft. Entwürfe bearbeitet, wer
// Rechnungen vorbereiten darf; ausstellen, stornieren, Zahlungen buchen und Erinnerungen
// senden darf nur, wer Rechnungen ausstellen darf.

const zSignedQuantity = z.string({ error: "Bitte eine Menge angeben." }).transform((value, ctx) => {
  const milli = parseQuantity(value);
  if (milli === null || milli === 0 || Math.abs(milli) > 100_000_000) {
    ctx.addIssue({ code: "custom", message: "Bitte eine Menge ungleich 0 angeben." });
    return z.NEVER;
  }
  return milli;
});

/** Steuersatz in Basispunkten, wie ihn die Auswahl im Formular sendet (1900 = 19 %). */
const zTaxRate = zInt(0, 2700);

const lineFields = {
  title: zText(200, "Bitte die Position benennen."),
  description: zOptionalText(4000),
  quantity: zSignedQuantity,
  unit: zText(30, "Bitte eine Einheit angeben."),
  unitPrice: zMoney,
  discount: zPercent(10000),
  taxRate: zTaxRate,
  periodStart: zOptionalDay,
  periodEnd: zOptionalDay,
};

function checkPeriod(start: Date | null, end: Date | null, startField = "periodStart", endField = "periodEnd") {
  if (end && !start) throw new ActionError("Zum Ende des Leistungszeitraums fehlt der Beginn.", { [startField]: "Bitte den Beginn angeben." });
  if (start && end && end < start) throw new ActionError("Der Leistungszeitraum endet vor seinem Beginn.", { [endField]: "Das Ende liegt vor dem Beginn." });
}

async function invoiceOfLine(user: SessionUser, lineId: string) {
  const line = await db.invoiceLine.findUnique({ where: { id: lineId }, include: { invoice: { select: { id: true, type: true } } } });
  if (!line) throw new ActionError("Die Position wurde nicht gefunden. Möglicherweise wurde sie inzwischen entfernt.");
  await assertInvoiceAccess(user, line.invoiceId);
  return line;
}

async function assertBillableAccess(user: SessionUser, billableIds: string[]) {
  const billables = await db.billableItem.findMany({ where: { id: { in: billableIds } }, select: { orderId: true } });
  for (const orderId of new Set(billables.map((b) => b.orderId))) await assertOrderAccess(user, orderId);
}

// ── Entwürfe ────────────────────────────────────────────────────────────────

export const createDraftAction = formAction(z.object({ billableIds: zStringList }), async (data) => {
  const user = await actionUser("finance.prepare");
  if (data.billableIds.length === 0) throw new ActionError("Bitte wählen Sie mindestens eine abrechenbare Position.");
  await assertBillableAccess(user, data.billableIds);
  const invoice = await createInvoiceDraft({ billableIds: data.billableIds }, financeActor(user));
  return { redirectTo: `/finanzen/rechnungen/${invoice.id}` };
});

export const createFreeDraftAction = formAction(z.object({ companyId: zId, orderId: zOptionalId }), async (data) => {
  const user = await actionUser("finance.prepare");
  await assertCompanyAccess(user, data.companyId);
  if (data.orderId) await assertOrderAccess(user, data.orderId);
  const invoice = await createManualInvoiceDraft({ companyId: data.companyId, orderId: data.orderId ?? null }, financeActor(user));
  return { redirectTo: `/finanzen/rechnungen/${invoice.id}` };
});

export const updateDraftAction = formAction(
  z.object({
    invoiceId: zId,
    title: zText(120, "Bitte einen Titel angeben."),
    servicePeriodStart: zOptionalDay,
    servicePeriodEnd: zOptionalDay,
    paymentTermDays: zInt(0, 120),
    buyerReference: zNullableText(200),
    intro: zOptionalText(4000),
    outro: zOptionalText(4000),
    version: zVersion,
  }),
  async (data) => {
    const user = await actionUser("finance.prepare");
    await assertInvoiceAccess(user, data.invoiceId);
    checkPeriod(data.servicePeriodStart, data.servicePeriodEnd, "servicePeriodStart", "servicePeriodEnd");
    await updateInvoiceDraft(
      {
        invoiceId: data.invoiceId,
        patch: { title: data.title, servicePeriodStart: data.servicePeriodStart, servicePeriodEnd: data.servicePeriodEnd ?? data.servicePeriodStart, paymentTermDays: data.paymentTermDays, buyerReference: data.buyerReference, intro: data.intro, outro: data.outro },
        expectedVersion: data.version,
      },
      financeActor(user),
    );
    return { message: "Angaben gespeichert." };
  },
);

export const updateAddressAction = formAction(
  z.object({
    invoiceId: zId,
    recipient: zText(200, "Bitte den Empfänger angeben."),
    addressLine: zNullableText(200),
    street: zText(200, "Bitte Straße und Hausnummer angeben."),
    zip: zText(20, "Bitte die Postleitzahl angeben."),
    city: zText(120, "Bitte den Ort angeben."),
    country: zText(80, "Bitte das Land angeben."),
    countryCode: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/, "Bitte den zweistelligen Ländercode angeben, zum Beispiel DE."),
    email: zOptionalEmail,
    vatId: zNullableText(40),
    leitwegId: zNullableText(60),
    version: zVersion,
  }),
  async (data) => {
    const user = await actionUser("finance.prepare");
    await assertInvoiceAccess(user, data.invoiceId);
    const billingAddress: AddressSnapshot = { recipient: data.recipient, addressLine: data.addressLine, street: data.street, zip: data.zip, city: data.city, country: data.country, countryCode: data.countryCode, email: data.email, vatId: data.vatId, leitwegId: data.leitwegId };
    await updateInvoiceDraft({ invoiceId: data.invoiceId, patch: { billingAddress }, expectedVersion: data.version }, financeActor(user));
    return { message: "Rechnungsanschrift gespeichert." };
  },
);

export const refreshAddressAction = formAction(z.object({ invoiceId: zId, billingAddressId: zOptionalId }), async (data) => {
  const user = await actionUser("finance.prepare");
  await assertInvoiceAccess(user, data.invoiceId);
  if (data.billingAddressId) {
    const owned = await db.billingAddress.findFirst({ where: { id: data.billingAddressId, company: { invoices: { some: { id: data.invoiceId } } } }, select: { id: true } });
    if (!owned) throw new ActionError("Diese Rechnungsadresse gehört nicht zum Kunden der Rechnung.", { billingAddressId: "Bitte eine Adresse des Kunden wählen." });
  }
  await refreshDraftAddress(data.invoiceId, data.billingAddressId ?? null, financeActor(user));
  return { message: "Aktuelle Anschrift des Kunden übernommen." };
});

export const addLineAction = formAction(z.object({ invoiceId: zId, ...lineFields }), async (data) => {
  const user = await actionUser("finance.prepare");
  await assertInvoiceAccess(user, data.invoiceId);
  const invoice = await db.invoice.findUniqueOrThrow({ where: { id: data.invoiceId }, select: { type: true } });
  if (data.quantity < 0 && invoice.type !== "CORRECTION") throw new ActionError("Negative Mengen sind nur in einer Rechnungskorrektur möglich.", { quantity: "Bitte eine Menge über 0 angeben." });
  checkPeriod(data.periodStart, data.periodEnd);
  await addManualLine(
    { invoiceId: data.invoiceId, line: { title: data.title, description: data.description, quantityMilli: data.quantity, unit: data.unit, unitPriceCents: data.unitPrice, discountBp: data.discount, taxRateBp: data.taxRate, servicePeriodStart: data.periodStart, servicePeriodEnd: data.periodEnd ?? data.periodStart } },
    financeActor(user),
  );
  return { message: "Position ergänzt." };
});

/** Freie Position: alle Werte änderbar. */
export const updateManualLineAction = formAction(z.object({ lineId: zId, ...lineFields }), async (data) => {
  const user = await actionUser("finance.prepare");
  const line = await invoiceOfLine(user, data.lineId);
  if (data.quantity < 0 && line.invoice.type !== "CORRECTION") throw new ActionError("Negative Mengen sind nur in einer Rechnungskorrektur möglich.", { quantity: "Bitte eine Menge über 0 angeben." });
  checkPeriod(data.periodStart, data.periodEnd);
  await updateLine(
    { lineId: data.lineId, manual: { title: data.title, description: data.description, quantityMilli: data.quantity, unit: data.unit, unitPriceCents: data.unitPrice, discountBp: data.discount, taxRateBp: data.taxRate, servicePeriodStart: data.periodStart, servicePeriodEnd: data.periodEnd ?? data.periodStart } },
    financeActor(user),
  );
  return { message: "Position gespeichert." };
});

/** Vereinbarte Position: nur der Text ist änderbar, der Betrag stammt aus dem Auftrag. */
export const updateAgreedLineAction = formAction(z.object({ lineId: zId, title: zText(200, "Bitte die Position benennen."), description: zOptionalText(4000) }), async (data) => {
  const user = await actionUser("finance.prepare");
  await invoiceOfLine(user, data.lineId);
  await updateLine({ lineId: data.lineId, title: data.title, description: data.description }, financeActor(user));
  return { message: "Positionstext gespeichert." };
});

export const removeLineAction = formAction(z.object({ lineId: zId }), async (data) => {
  const user = await actionUser("finance.prepare");
  await invoiceOfLine(user, data.lineId);
  await removeLine(data.lineId, financeActor(user));
  return { message: "Position entfernt." };
});

export const addBillablesAction = formAction(z.object({ invoiceId: zId, billableIds: zStringList }), async (data) => {
  const user = await actionUser("finance.prepare");
  await assertInvoiceAccess(user, data.invoiceId);
  if (data.billableIds.length === 0) throw new ActionError("Bitte wählen Sie mindestens eine abrechenbare Position.");
  await assertBillableAccess(user, data.billableIds);
  await addBillablesToDraft({ invoiceId: data.invoiceId, billableIds: data.billableIds }, financeActor(user));
  return { message: data.billableIds.length === 1 ? "Position übernommen." : `${data.billableIds.length} Positionen übernommen.` };
});

export const rebuildDraftAction = formAction(z.object({ invoiceId: zId }), async (data) => {
  const user = await actionUser("finance.prepare");
  await assertInvoiceAccess(user, data.invoiceId);
  await rebuildInvoiceDraft(data.invoiceId, financeActor(user));
  return { message: "Positionen aus dem Auftrag neu aufgebaut." };
});

export const deleteDraftAction = formAction(z.object({ invoiceId: zId }), async (data) => {
  const user = await actionUser("finance.prepare");
  await assertInvoiceAccess(user, data.invoiceId);
  await deleteInvoiceDraft(data.invoiceId, financeActor(user));
  return { redirectTo: "/finanzen/rechnungen" };
});

// ── Ausstellen, veröffentlichen, stornieren, korrigieren ────────────────────

export const finalizeAction = formAction(z.object({ invoiceId: zId, version: zVersion, confirmed: zBool }), async (data) => {
  const user = await actionUser("finance.finalize");
  await assertInvoiceAccess(user, data.invoiceId);
  if (!data.confirmed) throw new ActionError("Bitte bestätigen Sie, dass die Rechnung jetzt ausgestellt werden soll.", { confirmed: "Ohne Bestätigung wird nichts ausgestellt." });
  const result = await finalizeInvoice({ invoiceId: data.invoiceId, expectedVersion: data.version }, financeActor(user));
  return { message: result.alreadyIssued ? `${result.invoice.title} ${result.invoice.number} war bereits ausgestellt.` : `${result.invoice.title} ${result.invoice.number} ausgestellt.` };
});

export const publishAction = formAction(z.object({ invoiceId: zId, notify: zBool }), async (data) => {
  const user = await actionUser("finance.view");
  if (!hasPermission(user, "finance.finalize") && !hasPermission(user, "portal.publish")) throw new ActionError("Für diese Aktion fehlt die Berechtigung.");
  await assertInvoiceAccess(user, data.invoiceId);
  await publishInvoice(data.invoiceId, financeActor(user), { notify: data.notify });
  return { message: data.notify ? "Im Kundenportal bereitgestellt, die Rechnungskontakte werden benachrichtigt." : "Im Kundenportal bereitgestellt." };
});

export const cancelAction = formAction(z.object({ invoiceId: zId, reason: zText(500, "Bitte nennen Sie den Grund des Stornos."), confirmed: zBool }), async (data) => {
  const user = await actionUser("finance.finalize");
  await assertInvoiceAccess(user, data.invoiceId);
  if (!data.confirmed) throw new ActionError("Bitte bestätigen Sie das Storno.", { confirmed: "Ohne Bestätigung wird nichts storniert." });
  const result = await cancelInvoice({ invoiceId: data.invoiceId, reason: data.reason }, financeActor(user));
  return { redirectTo: `/finanzen/rechnungen/${result.cancellationId}` };
});

export const correctionAction = formAction(
  z.object({
    invoiceId: zId,
    reason: zText(500, "Bitte nennen Sie den Grund der Korrektur."),
    direction: z.enum(["CREDIT", "CHARGE"], { error: "Bitte wählen Sie Gutschrift oder Nachberechnung." }),
    title: lineFields.title,
    description: lineFields.description,
    quantity: lineFields.quantity,
    unit: lineFields.unit,
    unitPrice: lineFields.unitPrice,
    taxRate: lineFields.taxRate,
  }),
  async (data) => {
    const user = await actionUser("finance.prepare");
    await assertInvoiceAccess(user, data.invoiceId);
    const quantityMilli = data.direction === "CREDIT" ? -Math.abs(data.quantity) : Math.abs(data.quantity);
    const correction = await createCorrectionDraft(
      { invoiceId: data.invoiceId, reason: data.reason, lines: [{ title: data.title, description: data.description, quantityMilli, unit: data.unit, unitPriceCents: data.unitPrice, taxRateBp: data.taxRate }] },
      financeActor(user),
    );
    return { redirectTo: `/finanzen/rechnungen/${correction.id}` };
  },
);

export const markReadyAction = formAction(z.object({ billableId: zId, reason: zText(300, "Bitte begründen Sie die vorzeitige Abrechnung.") }), async (data) => {
  const user = await actionUser("finance.prepare");
  await assertBillableAccess(user, [data.billableId]);
  await markBillableReady({ billableId: data.billableId, reason: data.reason }, financeActor(user));
  return { message: "Position zur Abrechnung freigegeben." };
});

// ── Zahlungen ───────────────────────────────────────────────────────────────

function parseAllocations(invoiceIds: string[], amounts: string[]): AllocationInput[] {
  const result: AllocationInput[] = [];
  invoiceIds.forEach((invoiceId, index) => {
    const raw = (amounts[index] ?? "").trim();
    if (!invoiceId || !raw) return;
    const cents = parseMoney(raw);
    if (cents === null || cents < 0) throw new ActionError("Ein zugeordneter Betrag ist keine gültige Zahl. Bitte prüfen Sie die Zuordnung.");
    if (cents > 0) result.push({ invoiceId, amountCents: cents });
  });
  return result;
}

const paymentFields = {
  receivedOn: zDay,
  amount: zMoney,
  method: zOptionalText(60),
  reference: zOptionalText(300),
  payerName: zOptionalText(200),
  note: zNullableText(1000),
};

function assertNotFuture(day: Date) {
  if (day > today()) throw new ActionError("Das Eingangsdatum liegt in der Zukunft.", { receivedOn: "Bitte das Datum des Zahlungseingangs angeben." });
}

/** Zahlungseingang mit Zuordnung auf eine oder mehrere Rechnungen (Sammelüberweisung). */
export const recordPaymentAction = formAction(z.object({ ...paymentFields, companyId: zOptionalId, allocInvoice: zStringList, allocAmount: zStringList }), async (data) => {
  const user = await actionUser("finance.finalize");
  assertNotFuture(data.receivedOn);
  if (data.companyId) await assertCompanyAccess(user, data.companyId);
  const allocations = parseAllocations(data.allocInvoice, data.allocAmount);
  for (const allocation of allocations) await assertInvoiceAccess(user, allocation.invoiceId);
  let companyId = data.companyId ?? null;
  if (!companyId && allocations.length) {
    const companies = await db.invoice.findMany({ where: { id: { in: allocations.map((a) => a.invoiceId) } }, select: { companyId: true }, distinct: ["companyId"] });
    if (companies.length === 1) companyId = companies[0].companyId;
  }
  const result = await recordPayment(
    { receivedOn: data.receivedOn, amountCents: data.amount, method: data.method || undefined, reference: data.reference, payerName: data.payerName, companyId, note: data.note, allocations },
    financeActor(user),
  );
  return { message: result.unallocatedCents > 0 ? `Zahlungseingang gebucht. ${formatMoney(result.unallocatedCents)} sind noch keiner Rechnung zugeordnet.` : "Zahlungseingang gebucht und zugeordnet." };
});

/** Zahlung direkt an einer Rechnung erfassen; ein Mehrbetrag bleibt als nicht zugeordnete Zahlung stehen. */
export const payInvoiceAction = formAction(z.object({ invoiceId: zId, ...paymentFields }), async (data) => {
  const user = await actionUser("finance.finalize");
  await assertInvoiceAccess(user, data.invoiceId);
  assertNotFuture(data.receivedOn);
  if (data.amount <= 0) throw new ActionError("Der Zahlungsbetrag muss größer als 0 sein.", { amount: "Bitte einen Betrag über 0 angeben." });
  const invoice = await db.invoice.findUniqueOrThrow({ where: { id: data.invoiceId } });
  const open = openCents(invoice);
  if (open <= 0) throw new ActionError("Diese Rechnung ist nicht offen.");
  const applied = Math.min(open, data.amount);
  const result = await recordPayment(
    { receivedOn: data.receivedOn, amountCents: data.amount, method: data.method || undefined, reference: data.reference || invoice.number || "", payerName: data.payerName, companyId: invoice.companyId, note: data.note, allocations: [{ invoiceId: invoice.id, amountCents: applied }] },
    financeActor(user),
  );
  const rest = open - applied;
  return {
    message:
      result.unallocatedCents > 0
        ? `Rechnung ausgeglichen. ${formatMoney(result.unallocatedCents)} Mehrbetrag stehen unter Zahlungen zur Zuordnung bereit.`
        : rest > 0
          ? `Teilzahlung gebucht. Offen sind noch ${formatMoney(rest)}.`
          : "Zahlung gebucht. Die Rechnung ist ausgeglichen.",
  };
});

export const allocatePaymentAction = formAction(z.object({ paymentId: zId, allocInvoice: zStringList, allocAmount: zStringList }), async (data) => {
  const user = await actionUser("finance.finalize");
  await assertPaymentAccess(user, data.paymentId);
  const allocations = parseAllocations(data.allocInvoice, data.allocAmount);
  if (allocations.length === 0) throw new ActionError("Bitte ordnen Sie mindestens einer Rechnung einen Betrag zu.");
  for (const allocation of allocations) await assertInvoiceAccess(user, allocation.invoiceId);
  const result = await allocatePayment({ paymentId: data.paymentId, allocations }, financeActor(user));
  return { message: result.unallocatedCents > 0 ? `Zugeordnet. ${formatMoney(result.unallocatedCents)} bleiben offen zur Zuordnung.` : "Zahlung vollständig zugeordnet." };
});

export const removeAllocationAction = formAction(z.object({ allocationId: zId }), async (data) => {
  const user = await actionUser("finance.finalize");
  const allocation = await db.paymentAllocation.findUnique({ where: { id: data.allocationId }, select: { invoiceId: true, paymentId: true } });
  if (!allocation) return { message: "Die Zuordnung war bereits gelöst." };
  await assertInvoiceAccess(user, allocation.invoiceId);
  await removeAllocation(data.allocationId, financeActor(user));
  return { message: "Zuordnung gelöst. Der Betrag ist wieder offen und die Zahlung nicht zugeordnet." };
});

export const deletePaymentAction = formAction(z.object({ paymentId: zId }), async (data) => {
  const user = await actionUser("finance.finalize");
  await assertPaymentAccess(user, data.paymentId);
  const result = await deletePayment(data.paymentId, financeActor(user));
  return { message: result.deleted ? "Zahlungseingang entfernt." : "Der Zahlungseingang war bereits entfernt." };
});

export type SuggestResult = { ok: true; suggestions: AllocationSuggestion[] } | { ok: false; error: string };

/** Vorschlag für die Zuordnung eines Zahlungseingangs. Liest nur, ändert nichts. */
export async function suggestAllocationsAction(input: { amount: string; reference: string; payerName: string; companyId: string }): Promise<SuggestResult> {
  try {
    const user = await actionUser("finance.view");
    const amountCents = parseMoney(input.amount ?? "");
    if (amountCents === null || amountCents <= 0) return { ok: false, error: "Bitte zuerst den eingegangenen Betrag angeben." };
    const companyId = input.companyId?.trim() || null;
    if (companyId) await assertCompanyAccess(user, companyId);
    const suggestions = await suggestAllocations(db, { amountCents, reference: String(input.reference ?? "").slice(0, 300), payerName: String(input.payerName ?? "").slice(0, 200), companyId });
    const visible = await db.invoice.findMany({ where: { id: { in: suggestions.map((s) => s.invoiceId) }, ...invoiceScope(user) }, select: { id: true } });
    const allowed = new Set(visible.map((v) => v.id));
    return { ok: true, suggestions: suggestions.filter((s) => allowed.has(s.invoiceId)) };
  } catch (error) {
    return { ok: false, error: error instanceof ActionError ? error.message : "Der Vorschlag konnte nicht ermittelt werden." };
  }
}

// ── Erinnerungen ────────────────────────────────────────────────────────────

export const sendReminderAction = formAction(z.object({ invoiceId: zId, level: zInt(1, 9) }), async (data) => {
  const user = await actionUser("finance.finalize");
  await assertInvoiceAccess(user, data.invoiceId);
  const result = await sendReminder({ invoiceId: data.invoiceId, level: data.level }, financeActor(user));
  return { message: result.sentTo ? `${data.level === 1 ? "Zahlungserinnerung" : `${data.level}. Mahnung`} an ${result.sentTo} versendet.` : "Erinnerung vermerkt – es ist keine E-Mail-Adresse für Rechnungen hinterlegt." };
});

export const promiseAction = formAction(z.object({ invoiceId: zId, promisedDate: zDay, amount: zOptionalMoney, note: zOptionalText(500) }), async (data) => {
  const user = await actionUser("finance.prepare", "finance.finalize");
  await assertInvoiceAccess(user, data.invoiceId);
  if (data.promisedDate < today()) throw new ActionError("Der zugesagte Termin liegt in der Vergangenheit.", { promisedDate: "Bitte ein Datum ab heute angeben." });
  await recordPaymentPromise({ invoiceId: data.invoiceId, promisedDate: data.promisedDate, amountCents: data.amount, note: data.note }, financeActor(user));
  return { message: `Zahlungszusage festgehalten. Erinnerungen ruhen bis ${formatDay(data.promisedDate)}.` };
});

export const pauseRemindersAction = formAction(z.object({ invoiceId: zId, paused: zBool, note: zNullableText(300) }), async (data) => {
  const user = await actionUser("finance.prepare", "finance.finalize");
  await assertInvoiceAccess(user, data.invoiceId);
  if (data.paused && !data.note) throw new ActionError("Bitte nennen Sie den Grund der Pause.", { note: "Der Grund erscheint an der Rechnung." });
  await setRemindersPaused({ invoiceId: data.invoiceId, paused: data.paused, note: data.note }, financeActor(user));
  return { message: data.paused ? "Erinnerungen pausiert." : "Erinnerungen laufen wieder." };
});
