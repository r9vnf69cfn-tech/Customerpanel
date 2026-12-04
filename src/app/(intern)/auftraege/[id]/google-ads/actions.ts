"use server";

import { z } from "zod";
import { assertOrderAccess } from "@/lib/access";
import { formAction } from "@/lib/action";
import { today } from "@/lib/dates";
import { hasPermission } from "@/lib/permissions";
import { ActionError, actionUser, type SessionUser } from "@/lib/session";
import { zBool, zDay, zId, zLines, zMoney, zOptionalDay, zOptionalId, zOptionalMoney, zOptionalText, zStringList, zText } from "@/lib/validation";
import {
  addCopyComment,
  addLead,
  CAMPAIGN_STATUSES,
  changeBudget,
  CHECK_RESULTS,
  evaluateOptimization,
  LEAD_QUALITIES,
  moveAdGroup,
  moveCampaign,
  rateLead,
  recordCheckResult,
  removeAdCopy,
  removeAdGroup,
  removeConversionCheck,
  removeCopyComment,
  saveAdCopy,
  saveAdGroup,
  saveCampaign,
  saveConversionCheck,
  saveOptimization,
  setCampaignStatus,
  submitCopiesForApproval,
  withdrawBudgetChange,
} from "@/server/ads";

// Arbeitsbereich Google Ads. Alle Aktionen ändern ausschließlich Planung und Dokumentation im
// Panel – es gibt keinen Weg, von hier aus etwas im Werbekonto zu ändern oder Geld auszugeben.
// Arbeitsinhalte verlangen `tasks.manage`, Budgetänderungen `orders.manage`, die Vorlage beim
// Kunden `approvals.manage`; dazu jeweils den Zugriff auf genau diesen Auftrag.

const actor = (user: SessionUser) => ({ userId: user.id, label: user.name });
const zDirection = z.enum(["up", "down"]);

async function worker(orderId: string, ...permissions: Parameters<typeof actionUser>) {
  const user = await actionUser(...(permissions.length ? permissions : (["tasks.manage"] as Parameters<typeof actionUser>)));
  await assertOrderAccess(user, orderId);
  return user;
}

// ── Kampagnenplan ───────────────────────────────────────────────────────────

export const saveCampaignAction = formAction(
  z.object({ orderId: zId, orderItemId: zId, campaignId: zOptionalId, name: zText(120, "Bitte der Kampagne einen Namen geben."), channel: zOptionalText(40), goal: zOptionalText(300), regions: zOptionalText(300), dailyBudget: zOptionalMoney, notes: zOptionalText(2000), negatives: zLines(300) }),
  async (data) => {
    const user = await worker(data.orderId);
    const result = await saveCampaign({ orderId: data.orderId, orderItemId: data.orderItemId, campaignId: data.campaignId, name: data.name, channel: data.channel, goal: data.goal, regions: data.regions, dailyBudgetCents: data.dailyBudget, notes: data.notes, negativeLines: data.negatives }, actor(user));
    return { message: result.created ? "Kampagne in den Plan aufgenommen." : "Kampagne gespeichert." };
  },
);

export const campaignStatusAction = formAction(z.object({ orderId: zId, campaignId: zId, status: z.enum(CAMPAIGN_STATUSES) }), async (data) => {
  const user = await worker(data.orderId);
  await setCampaignStatus(data, actor(user));
  return { message: data.status === "LIVE" ? "Start vermerkt. Im Werbekonto ändert sich dadurch nichts." : data.status === "ARCHIVED" ? "Kampagne archiviert." : "Stand im Plan geändert." };
});

export const moveCampaignAction = formAction(z.object({ orderId: zId, campaignId: zId, direction: zDirection }), async (data) => {
  await worker(data.orderId);
  await moveCampaign(data);
});

export const saveAdGroupAction = formAction(
  z.object({ orderId: zId, campaignId: zId, adGroupId: zOptionalId, name: zText(120, "Bitte der Anzeigengruppe einen Namen geben."), intent: zOptionalText(500), landingUrl: zOptionalText(500), keywords: zLines(300), negatives: zLines(300) }),
  async (data) => {
    const user = await worker(data.orderId);
    const result = await saveAdGroup({ orderId: data.orderId, campaignId: data.campaignId, adGroupId: data.adGroupId, name: data.name, intent: data.intent, landingUrl: data.landingUrl, keywordLines: data.keywords, negativeLines: data.negatives }, actor(user));
    return { message: result.created ? "Anzeigengruppe angelegt." : "Anzeigengruppe gespeichert." };
  },
);

export const moveAdGroupAction = formAction(z.object({ orderId: zId, adGroupId: zId, direction: zDirection }), async (data) => {
  await worker(data.orderId);
  await moveAdGroup(data);
});

export const removeAdGroupAction = formAction(z.object({ orderId: zId, adGroupId: zId }), async (data) => {
  const user = await worker(data.orderId);
  await removeAdGroup(data, actor(user));
  return { message: "Anzeigengruppe aus dem Plan entfernt." };
});

// ── Textwerkstatt ───────────────────────────────────────────────────────────

export const saveCopyAction = formAction(
  z.object({ orderId: zId, adGroupId: zId, copyId: zOptionalId, label: zOptionalText(60), headlines: zStringList, descriptions: zStringList, path1: zOptionalText(60), path2: zOptionalText(60), finalUrl: zOptionalText(2100), expectedUpdatedAt: zOptionalText(40) }),
  async (data) => {
    const user = await worker(data.orderId);
    const result = await saveAdCopy({ orderId: data.orderId, adGroupId: data.adGroupId, copyId: data.copyId, label: data.label, headlines: data.headlines, descriptions: data.descriptions, path1: data.path1 ?? "", path2: data.path2 ?? "", finalUrl: data.finalUrl ?? "", expectedUpdatedAt: data.expectedUpdatedAt }, actor(user));
    return { message: result.created ? "Variante angelegt." : result.reopened ? "Gespeichert. Die Freigabe gilt für die neue Fassung nicht mehr – bitte erneut vorlegen." : result.changed ? "Text gespeichert." : "Keine Änderung." };
  },
);

export const removeCopyAction = formAction(z.object({ orderId: zId, copyId: zId }), async (data) => {
  const user = await worker(data.orderId);
  await removeAdCopy(data, actor(user));
  return { message: "Variante entfernt." };
});

export const addCopyCommentAction = formAction(z.object({ orderId: zId, copyId: zId, body: zText(1000, "Bitte einen Kommentar schreiben.") }), async (data) => {
  const user = await worker(data.orderId);
  await addCopyComment(data, actor(user));
  return { message: "Kommentar gespeichert. Er ist nur intern sichtbar." };
});

export const removeCopyCommentAction = formAction(z.object({ orderId: zId, copyId: zId, commentId: zId }), async (data) => {
  const user = await worker(data.orderId);
  await removeCopyComment({ ...data, allowForeign: hasPermission(user, "orders.manage") }, actor(user));
  return { message: "Kommentar entfernt." };
});

export const submitCopiesAction = formAction(z.object({ orderId: zId, orderItemId: zId, copyIds: zStringList, title: zOptionalText(160), message: zOptionalText(2000), dueDate: zOptionalDay }), async (data) => {
  const user = await worker(data.orderId, "approvals.manage");
  const { request, count } = await submitCopiesForApproval({ orderId: data.orderId, orderItemId: data.orderItemId, copyIds: data.copyIds, title: data.title, message: data.message, dueDate: data.dueDate }, actor(user));
  return { message: `${count === 1 ? "Der Text liegt" : `${count} Texte liegen`} dem Kunden jetzt zur Freigabe vor.`, redirectTo: `/auftraege/${data.orderId}/freigaben/${request.id}` };
});

// ── Prüfprotokoll ───────────────────────────────────────────────────────────

export const saveCheckAction = formAction(z.object({ orderId: zId, orderItemId: zId, checkId: zOptionalId, kind: zText(40, "Bitte die Art wählen."), name: zText(160, "Bitte beschreiben, was geprüft wird."), notes: zOptionalText(1000) }), async (data) => {
  const user = await worker(data.orderId);
  const result = await saveConversionCheck({ orderId: data.orderId, orderItemId: data.orderItemId, checkId: data.checkId, kind: data.kind, name: data.name, notes: data.notes }, actor(user));
  return { message: result.created ? "Prüfung ins Protokoll aufgenommen." : "Prüfung gespeichert." };
});

export const recordCheckAction = formAction(
  z.object({ orderId: zId, checkId: zId, result: z.enum(CHECK_RESULTS), notes: zOptionalText(1000), checkedAt: zDay, followUp: zBool, followTitle: zOptionalText(160), followAssignee: zOptionalId, followDue: zOptionalDay }),
  async (data) => {
    const user = await worker(data.orderId);
    const result = await recordCheckResult(
      { orderId: data.orderId, checkId: data.checkId, result: data.result, notes: data.notes, checkedAt: data.checkedAt, today: today(), followUp: data.followUp ? { title: data.followTitle ?? "", assigneeId: data.followAssignee ?? null, dueDate: data.followDue } : null },
      actor(user),
    );
    return { message: result.taskCreated ? "Ergebnis festgehalten, Folgeaufgabe angelegt." : "Ergebnis festgehalten." };
  },
);

export const removeCheckAction = formAction(z.object({ orderId: zId, checkId: zId }), async (data) => {
  const user = await worker(data.orderId);
  await removeConversionCheck(data, actor(user));
  return { message: "Prüfung entfernt." };
});

// ── Budgetplan ──────────────────────────────────────────────────────────────

export const changeBudgetAction = formAction(
  z.object({ orderId: zId, orderItemId: zId, newMonthly: zMoney, effectiveFrom: zDay, reason: zText(500, "Bitte begründen Sie die Änderung."), approvedBy: zOptionalText(160), confirmed: zBool }),
  async (data) => {
    const user = await worker(data.orderId, "orders.manage");
    if (!data.confirmed) throw new ActionError("Bitte bestätigen Sie, dass Sie den Plan bewusst ändern.", { confirmed: "Bestätigung fehlt." });
    const result = await changeBudget({ orderId: data.orderId, orderItemId: data.orderItemId, newMonthlyCents: data.newMonthly, effectiveFrom: data.effectiveFrom, reason: data.reason, approvedBy: data.approvedBy, today: today() }, actor(user));
    return { message: result.created ? "Budgetplan geändert. Im Werbekonto ändert sich dadurch nichts." : "Diese Änderung war bereits eingetragen." };
  },
);

export const withdrawBudgetChangeAction = formAction(z.object({ orderId: zId, changeId: zId }), async (data) => {
  const user = await worker(data.orderId, "orders.manage");
  await withdrawBudgetChange({ orderId: data.orderId, changeId: data.changeId, today: today() }, actor(user));
  return { message: "Geplante Änderung zurückgezogen." };
});

// ── Optimierungsjournal ─────────────────────────────────────────────────────

export const saveOptimizationAction = formAction(
  z.object({ orderId: zId, orderItemId: zId, entryId: zOptionalId, date: zDay, change: zText(1000, "Bitte festhalten, was geändert wurde."), hypothesis: zOptionalText(1000), evaluateOn: zOptionalDay }),
  async (data) => {
    const user = await worker(data.orderId);
    const result = await saveOptimization({ orderId: data.orderId, orderItemId: data.orderItemId, entryId: data.entryId, date: data.date, change: data.change, hypothesis: data.hypothesis, evaluateOn: data.evaluateOn, today: today() }, actor(user));
    return { message: result.created ? "Im Journal festgehalten." : "Eintrag gespeichert." };
  },
);

export const evaluateOptimizationAction = formAction(z.object({ orderId: zId, entryId: zId, result: zText(1000, "Bitte das Ergebnis der Auswertung festhalten.") }), async (data) => {
  const user = await worker(data.orderId);
  await evaluateOptimization(data, actor(user));
  return { message: "Auswertung festgehalten." };
});

// ── Anfragequalität (intern erfasst) ────────────────────────────────────────

export const addLeadAction = formAction(z.object({ orderId: zId, orderItemId: zId, date: zDay, label: zText(160, "Bitte die Anfrage kurz bezeichnen."), channel: zText(40, "Bitte wählen."), note: zOptionalText(500) }), async (data) => {
  const user = await worker(data.orderId);
  const result = await addLead({ orderId: data.orderId, orderItemId: data.orderItemId, date: data.date, label: data.label, channel: data.channel, note: data.note, today: today() }, { userId: user.id, label: user.name });
  return { message: result.created ? "Anfrage erfasst. Der Kunde kann sie im Portal bewerten." : "Diese Anfrage ist bereits erfasst." };
});

export const rateLeadAction = formAction(z.object({ orderId: zId, leadId: zId, quality: z.enum(LEAD_QUALITIES), value: zOptionalMoney, note: zOptionalText(500) }), async (data) => {
  const user = await worker(data.orderId);
  await rateLead({ orderId: data.orderId, leadId: data.leadId, quality: data.quality, valueCents: data.value, note: data.note ?? null }, { userId: user.id, label: user.name });
  return { message: "Bewertung intern erfasst." };
});
