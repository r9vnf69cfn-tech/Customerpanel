"use server";

import { z } from "zod";
import { assertOrderAccess } from "@/lib/access";
import { ActionError, formAction } from "@/lib/action";
import { formatDay, formatMonth, isoDay, startOfMonth, today } from "@/lib/dates";
import { db } from "@/lib/db";
import { formatDuration } from "@/lib/money";
import { actionUser, can, type SessionUser } from "@/lib/session";
import { zBool, zDay, zHours, zId, zInt, zMoney, zOptionalHours, zOptionalId, zOptionalMoney, zOptionalText, zText, zVersion } from "@/lib/validation";
import {
  approveExtraBudget,
  confirmPriceChange,
  decideExtraBudget,
  ensurePeriod,
  pauseContract,
  proposePriceChange,
  rejectPriceChange,
  removePause,
  requestExtraBudget,
  terminateContract,
  updateContractTerms,
  withdrawExtraBudgetRequest,
  withdrawTermination,
  type ContractTermsPatch,
} from "@/server/contracts";
import { setTaskStatus } from "@/server/tasks";

// Betreuung eines Auftrags. Jede Aktion verlangt „Aufträge führen“ und den Zugriff auf genau den
// Auftrag, zu dem Vertrag, Zeitraum oder Anfrage gehören – die IDs aus dem Formular sind kein
// Nachweis. Preisänderungen brauchen zusätzlich „Finanzen ansehen“ und eine dokumentierte Bestätigung.

const actor = (user: SessionUser) => ({ userId: user.id, label: user.name });
const METHODS = ["E-Mail", "Telefon", "Vor Ort", "Schriftlich"] as const;
const zMethod = z.enum(METHODS, { error: "Bitte wählen Sie, auf welchem Weg zugestimmt wurde." });
const zAcknowledged = zBool.refine((v) => v, "Bitte bestätigen Sie, dass die Zustimmung vorliegt.");

async function contractOf(user: SessionUser, contractId: string) {
  const contract = await db.contract.findUnique({ where: { id: contractId }, select: { id: true, orderId: true } });
  if (!contract) throw new ActionError("Der Vertrag wurde nicht gefunden.");
  await assertOrderAccess(user, contract.orderId);
  return contract;
}

async function periodOf(user: SessionUser, periodId: string) {
  const period = await db.contractPeriod.findUnique({ where: { id: periodId }, select: { id: true, periodStart: true, contract: { select: { id: true, orderId: true } } } });
  if (!period) throw new ActionError("Der Zeitraum wurde nicht gefunden.");
  await assertOrderAccess(user, period.contract.orderId);
  return period;
}

async function requestOf(user: SessionUser, requestId: string) {
  const activity = await db.activity.findUnique({ where: { id: requestId }, select: { id: true, orderId: true } });
  if (!activity?.orderId) throw new ActionError("Die Anfrage wurde nicht gefunden.");
  await assertOrderAccess(user, activity.orderId);
}

/** Preisänderungen: „Aufträge führen“ und „Finanzen ansehen“ zusammen. */
async function priceUser() {
  const user = await actionUser("orders.manage");
  if (!can(user, "finance.view")) throw new ActionError("Für Preisänderungen fehlt das Recht „Finanzen ansehen“.");
  return user;
}

export const ensurePeriodAction = formAction(z.object({ contractId: zId }), async (data) => {
  const user = await actionUser("orders.manage");
  const contract = await contractOf(user, data.contractId);
  const now = today();
  const result = await ensurePeriod(contract.id, now);
  if (!result.period) throw new ActionError(result.skipped ?? "Der Zeitraum konnte nicht angelegt werden.");
  return { message: result.created ? `Zeitraum ${formatMonth(now)} angelegt.` : `Zeitraum ${formatMonth(now)} ist vollständig.` };
});

export const updateTermsAction = formAction(
  z.object({
    contractId: zId,
    version: zVersion,
    includedServices: zOptionalText(2000),
    includedHours: zOptionalHours,
    rolloverPolicy: z.enum(["EXPIRE", "CARRY_OVER"], { error: "Bitte wählen." }),
    rolloverMaxHours: zOptionalHours,
    overagePolicy: z.enum(["APPROVAL", "BILL", "GOODWILL"], { error: "Bitte wählen." }),
    overageRate: zOptionalMoney,
    portalDisplay: z.enum(["HOURS", "PERCENT", "HIDDEN"], { error: "Bitte wählen." }),
    responsibleUserId: zOptionalId,
    minTermMonths: zInt(0, 120),
    noticeDays: zInt(0, 365),
    renewalMonths: zInt(1, 60),
    reminderDaysBeforeEnd: zInt(0, 365),
  }),
  async (data, formData) => {
    const user = await actionUser("orders.manage");
    const contract = await contractOf(user, data.contractId);
    const patch: ContractTermsPatch = {
      includedServices: data.includedServices ?? "",
      includedMinutes: data.includedHours,
      rolloverPolicy: data.rolloverPolicy,
      rolloverMaxMinutes: data.rolloverPolicy === "CARRY_OVER" ? data.rolloverMaxHours : undefined,
      overagePolicy: data.overagePolicy,
      portalDisplay: data.portalDisplay,
      responsibleUserId: data.responsibleUserId ?? null,
      minTermMonths: data.minTermMonths,
      noticeDays: data.noticeDays,
      renewalMonths: data.renewalMonths,
      reminderDaysBeforeEnd: data.reminderDaysBeforeEnd,
    };
    // Der Stundensatz für Mehrarbeit ist ein Preis: Er steht nur mit Finanzrecht im Formular und wird nur dann übernommen.
    if (can(user, "finance.view") && formData.has("overageRate")) patch.overageRateCents = data.overageRate;
    await updateContractTerms({ contractId: contract.id, patch, expectedVersion: data.version }, actor(user));
    return { message: "Vertrag gespeichert." };
  },
);

export const proposePriceAction = formAction(z.object({ contractId: zId, newPrice: zMoney, effectiveFrom: zDay, reason: zText(500, "Bitte den Anlass der Änderung angeben.") }), async (data) => {
  const user = await priceUser();
  const contract = await contractOf(user, data.contractId);
  await proposePriceChange({ contractId: contract.id, newPriceCents: data.newPrice, effectiveFrom: data.effectiveFrom, reason: data.reason }, actor(user));
  return { message: `Preisänderung ab ${formatDay(data.effectiveFrom)} vorgeschlagen. Sie gilt erst nach dokumentierter Bestätigung.` };
});

async function changeOf(user: SessionUser, changeId: string) {
  const change = await db.contractPriceChange.findUnique({ where: { id: changeId }, select: { id: true, contract: { select: { orderId: true } } } });
  if (!change) throw new ActionError("Die Preisänderung wurde nicht gefunden.");
  await assertOrderAccess(user, change.contract.orderId);
  return change;
}

export const confirmPriceAction = formAction(
  z.object({ changeId: zId, confirmedByName: zText(120, "Bitte angeben, wer beim Kunden bestätigt hat."), method: zMethod, note: zOptionalText(1000), acknowledged: zAcknowledged }),
  async (data) => {
    const user = await priceUser();
    const change = await changeOf(user, data.changeId);
    await confirmPriceChange({ changeId: change.id, confirmedByName: data.confirmedByName, method: data.method, note: data.note ?? null }, actor(user));
    return { message: "Bestätigung dokumentiert. Der neue Preis gilt ab dem Wirksamkeitsdatum." };
  },
);

export const rejectPriceAction = formAction(z.object({ changeId: zId, note: zOptionalText(1000) }), async (data) => {
  const user = await priceUser();
  const change = await changeOf(user, data.changeId);
  await rejectPriceChange({ changeId: change.id, note: data.note ?? null }, actor(user));
  return { message: "Preisänderung verworfen. Es gilt weiter der bisherige Preis." };
});

export const pauseAction = formAction(z.object({ contractId: zId, fromDate: zDay, toDate: zDay, reason: zText(500, "Bitte den Grund der Pause angeben.") }), async (data) => {
  const user = await actionUser("orders.manage");
  const contract = await contractOf(user, data.contractId);
  const pause = await pauseContract({ contractId: contract.id, fromDate: data.fromDate, toDate: data.toDate, reason: data.reason }, actor(user));
  return { message: `Pause eingetragen: ${formatMonth(pause.fromDate)}${isoDay(startOfMonth(pause.toDate)) === isoDay(pause.fromDate) ? "" : ` bis ${formatMonth(pause.toDate)}`}.` };
});

export const removePauseAction = formAction(z.object({ pauseId: zId }), async (data) => {
  const user = await actionUser("orders.manage");
  const pause = await db.contractPause.findUnique({ where: { id: data.pauseId }, select: { id: true, contract: { select: { orderId: true } } } });
  if (!pause) throw new ActionError("Die Pause wurde nicht gefunden.");
  await assertOrderAccess(user, pause.contract.orderId);
  await removePause({ pauseId: pause.id }, actor(user));
  return { message: "Pause aufgehoben." };
});

export const terminateAction = formAction(z.object({ contractId: zId, endDate: zDay, note: zText(1000, "Bitte festhalten, wer wann und wie gekündigt hat."), mutual: zBool }), async (data) => {
  const user = await actionUser("orders.manage");
  const contract = await contractOf(user, data.contractId);
  const updated = await terminateContract({ contractId: contract.id, endDate: data.endDate, note: data.note, mutual: data.mutual }, actor(user));
  return { message: `Kündigung erfasst. Der Vertrag endet am ${formatDay(updated.endDate)}.` };
});

export const withdrawTerminationAction = formAction(z.object({ contractId: zId, note: zOptionalText(1000) }), async (data) => {
  const user = await actionUser("orders.manage");
  const contract = await contractOf(user, data.contractId);
  await withdrawTermination({ contractId: contract.id, note: data.note ?? null }, actor(user));
  return { message: "Kündigung zurückgenommen. Der Vertrag läuft weiter." };
});

export const requestExtraAction = formAction(z.object({ periodId: zId, hours: zHours, reason: zText(500, "Bitte kurz begründen, wofür die Zeit gebraucht wird.") }), async (data) => {
  const user = await actionUser("orders.manage");
  const period = await periodOf(user, data.periodId);
  await requestExtraBudget({ periodId: period.id, minutes: data.hours, reason: data.reason }, actor(user));
  return { message: `${formatDuration(data.hours)} Zusatzbudget angefragt. Der Kunde sieht die Anfrage im Portal.` };
});

export const approveExtraAction = formAction(z.object({ periodId: zId, hours: zHours, approvedByName: zText(120, "Bitte angeben, wer beim Kunden zugestimmt hat."), method: zMethod, acknowledged: zAcknowledged }), async (data) => {
  const user = await actionUser("orders.manage");
  const period = await periodOf(user, data.periodId);
  await approveExtraBudget({ periodId: period.id, minutes: data.hours, approvedByName: data.approvedByName, method: data.method }, actor(user));
  return { message: `${formatDuration(data.hours)} Zusatzbudget für ${formatMonth(period.periodStart)} freigegeben.` };
});

export const documentExtraDecisionAction = formAction(z.object({ requestId: zId, decidedByName: zText(120, "Bitte angeben, wer beim Kunden entschieden hat."), method: zMethod, decision: z.enum(["approve", "decline"]), acknowledged: zAcknowledged }), async (data) => {
  const user = await actionUser("orders.manage");
  await requestOf(user, data.requestId);
  const result = await decideExtraBudget({ requestId: data.requestId, approve: data.decision === "approve", decidedByName: data.decidedByName, method: data.method }, actor(user));
  return { message: !result.changed ? "Die Anfrage war bereits entschieden." : data.decision === "approve" ? "Freigabe dokumentiert. Das Zusatzbudget steht bereit." : "Ablehnung dokumentiert." };
});

export const withdrawExtraAction = formAction(z.object({ requestId: zId }), async (data) => {
  const user = await actionUser("orders.manage");
  await requestOf(user, data.requestId);
  await withdrawExtraBudgetRequest({ requestId: data.requestId }, actor(user));
  return { message: "Anfrage zurückgezogen." };
});

/** Priorisieren: Eine wiederkehrende Aufgabe setzt in diesem Monat aus – oder wird wieder aufgenommen. */
export const setPeriodTaskAction = formAction(z.object({ taskId: zId, mode: z.enum(["skip", "resume"]) }), async (data) => {
  const user = await actionUser("tasks.manage", "orders.manage");
  const task = await db.task.findUnique({ where: { id: data.taskId }, select: { id: true, orderId: true, contractPeriodId: true } });
  if (!task?.orderId || !task.contractPeriodId) throw new ActionError("Die Aufgabe gehört zu keinem Betreuungsmonat.");
  await assertOrderAccess(user, task.orderId);
  await setTaskStatus({ taskId: task.id, status: data.mode === "skip" ? "CANCELLED" : "TODO" }, actor(user));
  return { message: data.mode === "skip" ? "Die Aufgabe setzt in diesem Monat aus." : "Die Aufgabe ist wieder eingeplant." };
});
