"use server";

import { z } from "zod";
import { assertOrderAccess } from "@/lib/access";
import { formAction } from "@/lib/action";
import { CREATOR_STATUSES, FORMAT_KEYS, formatOf, PIPELINE } from "@/lib/creative-pipeline";
import { today } from "@/lib/dates";
import { plural } from "@/lib/format";
import { CREATIVE_STAGE } from "@/lib/labels";
import { hasPermission } from "@/lib/permissions";
import { actionUser, type SessionUser } from "@/lib/session";
import { zBool, zDay, zId, zInt, zOptionalDay, zOptionalId, zOptionalInt, zOptionalMoney, zOptionalText, zStringList, zText } from "@/lib/validation";
import {
  attachProof,
  cancelAdTest,
  createCreative,
  creativeLink,
  decideAdTest,
  deleteCreativeResult,
  ensureTaskPackage,
  markRawMaterial,
  moveCreative,
  removeCreatorContract,
  requestCreativeApproval,
  restoreCreative,
  saveAdTest,
  saveCreativeResult,
  saveCreatorContract,
  saveEvaluation,
  setCreativePlan,
  setCreatorStatus,
  startAdTest,
  updateCreative,
  uploadCreativeVersion,
} from "@/server/creatives";

// Arbeitsbereich Meta Ads. Alle Aktionen ändern Planung und Dokumentation im Panel – es gibt
// keinen Weg, von hier aus eine Anzeige zu veröffentlichen oder Werbebudget auszugeben.
// Arbeit an Motiven, Verträgen und Tests verlangt `tasks.manage`; Einsatz, Auswertung, Archiv und
// die Nachschubplanung `orders.manage`; die Vorlage beim Kunden `approvals.manage`; Honorare
// `finance.view`. Dazu jeweils der Zugriff auf genau diesen Auftrag.

const actor = (user: SessionUser) => ({ userId: user.id, label: user.name });
const zStage = z.enum(PIPELINE);
const zFormat = z.enum(FORMAT_KEYS as [string, ...string[]]).transform((v) => v as (typeof FORMAT_KEYS)[number]);

async function worker(orderId: string, ...permissions: Parameters<typeof actionUser>) {
  const user = await actionUser(...(permissions.length ? permissions : (["tasks.manage"] as Parameters<typeof actionUser>)));
  await assertOrderAccess(user, orderId);
  return user;
}

// ── Motive ──────────────────────────────────────────────────────────────────

const creativeFields = {
  title: zText(120, "Bitte dem Motiv einen Namen geben."),
  hook: zOptionalText(300),
  message: zOptionalText(500),
  offer: zOptionalText(300),
  cta: zOptionalText(120),
  audience: zOptionalText(300),
  formats: zStringList,
  script: zOptionalText(8000),
  notes: zOptionalText(4000),
  assigneeId: zOptionalId,
  dueDate: zOptionalDay,
  creatorContractId: zOptionalId,
  usageRightsUntil: zOptionalDay,
};

export const createCreativeAction = formAction(z.object({ orderId: zId, ...creativeFields }), async (data) => {
  const user = await worker(data.orderId);
  const creative = await createCreative(data, actor(user));
  return { message: `Motiv ${creative.code} als Idee angelegt.`, redirectTo: creativeLink(data.orderId, creative.id) };
});

export const updateCreativeAction = formAction(z.object({ orderId: zId, creativeId: zId, ...creativeFields }), async (data) => {
  const user = await worker(data.orderId);
  await updateCreative(data, actor(user));
  return { message: "Motiv gespeichert." };
});

export const moveCreativeAction = formAction(z.object({ orderId: zId, creativeId: zId, to: zStage }), async (data) => {
  const user = await worker(data.orderId);
  const result = await moveCreative({ ...data, today: today() }, actor(user), { mayRelease: hasPermission(user, "orders.manage") });
  if (!result.changed) return;
  const label = CREATIVE_STAGE[result.to]?.label ?? result.to;
  return { message: result.to === "LIVE" ? `Motiv ${result.code}: Einsatz vermerkt. Im Werbekonto ändert sich dadurch nichts.` : `Motiv ${result.code}: ${label}.` };
});

export const restoreCreativeAction = formAction(z.object({ orderId: zId, creativeId: zId }), async (data) => {
  const user = await worker(data.orderId, "orders.manage");
  await restoreCreative(data, actor(user));
  return { message: "Motiv aus dem Archiv zurückgeholt." };
});

export const saveEvaluationAction = formAction(z.object({ orderId: zId, creativeId: zId, evaluation: zText(4000, "Bitte halten Sie fest, was das Motiv gezeigt hat.") }), async (data) => {
  const user = await worker(data.orderId);
  await saveEvaluation(data, actor(user));
  return { message: "Auswertung festgehalten." };
});

// ── Fassungen und Freigabe ──────────────────────────────────────────────────

export const uploadVersionAction = formAction(z.object({ orderId: zId, creativeId: zId, format: zFormat, fileId: z.string({ error: "Bitte eine Datei hochladen." }).min(1, "Bitte eine Datei hochladen.").max(64), note: zOptionalText(500) }), async (data) => {
  const user = await worker(data.orderId);
  const result = await uploadCreativeVersion(data, actor(user));
  return { message: `${formatOf(data.format).label}: Fassung ${result.versionNo} liegt intern vor. Sie braucht eine eigene Freigabe.` };
});

export const attachProofAction = formAction(z.object({ orderId: zId, creativeId: zId, proofId: zId, format: zFormat }), async (data) => {
  const user = await worker(data.orderId);
  const result = await attachProof(data, actor(user));
  return { message: `Entwurf dem Motiv ${result.code} als ${result.format} zugeordnet.` };
});

export const requestApprovalAction = formAction(z.object({ orderId: zId, creativeIds: zStringList, title: zOptionalText(160), message: zOptionalText(2000), dueDate: zOptionalDay }), async (data) => {
  const user = await worker(data.orderId, "approvals.manage");
  const result = await requestCreativeApproval({ ...data, today: today() }, actor(user));
  const missing = result.missing.length ? ` Noch ohne Fassung: ${result.missing.map((m) => `${m.code} ${formatOf(m.format).label}`).join(", ")}.` : "";
  return { message: `${plural(result.versions, "Fassung", "Fassungen")} aus ${plural(result.motifs, "Motiv", "Motiven")} liegen dem Kunden vor.${missing}`, redirectTo: `/auftraege/${data.orderId}/freigaben/${result.requestId}` };
});

// ── Nachschub und Aufgabenpaket ─────────────────────────────────────────────

export const setPlanAction = formAction(z.object({ orderId: zId, minReady: zInt(0, 50), rightsWarnDays: zInt(1, 365) }), async (data) => {
  const user = await worker(data.orderId, "orders.manage");
  await setCreativePlan(data, actor(user));
  return { message: "Nachschubplanung gespeichert." };
});

export const ensurePackageAction = formAction(z.object({ orderId: zId, assigneeId: zOptionalId, dueDate: zOptionalDay }), async (data) => {
  const user = await worker(data.orderId);
  const result = await ensureTaskPackage(data, actor(user));
  return { message: result.created.length ? `Aufgaben ergänzt: ${result.created.join(", ")}.` : "Das Aufgabenpaket ist bereits vollständig." };
});

// ── Creator und externe Produktion ──────────────────────────────────────────

export const saveContractAction = formAction(
  z.object({ orderId: zId, contractId: zOptionalId, name: zText(160, "Bitte den Namen angeben."), kind: zOptionalText(80), contactInfo: zOptionalText(500), agreedWork: zOptionalText(4000), fee: zOptionalMoney, feeShown: zBool, deliveryDate: zOptionalDay, usageScope: zOptionalText(2000), usageStart: zOptionalDay, usageEnd: zOptionalDay, notes: zOptionalText(4000), creativeIds: zStringList }),
  async (data) => {
    const user = await worker(data.orderId);
    // Das Honorar wird nur übernommen, wenn das Formular es gezeigt hat und der Benutzer Finanzen sehen darf.
    const mayEditFee = hasPermission(user, "finance.view") && data.feeShown;
    await saveCreatorContract({ orderId: data.orderId, contractId: data.contractId, name: data.name, kind: data.kind ?? "", contactInfo: data.contactInfo, agreedWork: data.agreedWork, feeCents: mayEditFee ? data.fee : undefined, deliveryDate: data.deliveryDate, usageScope: data.usageScope, usageStart: data.usageStart, usageEnd: data.usageEnd, notes: data.notes, creativeIds: data.creativeIds }, actor(user), { mayEditFee });
    return { message: data.contractId ? "Vertrag gespeichert." : "Vertrag angelegt." };
  },
);

export const creatorStatusAction = formAction(z.object({ orderId: zId, contractId: zId, status: z.enum(CREATOR_STATUSES) }), async (data) => {
  const user = await worker(data.orderId);
  const result = await setCreatorStatus(data, actor(user));
  if (!result.changed) return;
  return { message: data.status === "BEAUFTRAGT" ? `${result.name}: Beauftragung vermerkt.` : data.status === "GELIEFERT" ? `${result.name}: Lieferung vermerkt.` : data.status === "ABGESCHLOSSEN" ? `${result.name}: abgeschlossen.` : `${result.name}: Stand geändert.` };
});

export const rawMaterialAction = formAction(z.object({ orderId: zId, contractId: zId, received: zBool }), async (data) => {
  const user = await worker(data.orderId);
  await markRawMaterial(data, actor(user));
  return { message: data.received ? "Eingang des Rohmaterials vermerkt." : "Vermerk zurückgenommen." };
});

export const removeContractAction = formAction(z.object({ orderId: zId, contractId: zId }), async (data) => {
  const user = await worker(data.orderId);
  await removeCreatorContract(data, actor(user));
  return { message: "Vertrag entfernt." };
});

// ── Testkalender ────────────────────────────────────────────────────────────

export const saveTestAction = formAction(
  z.object({ orderId: zId, testId: zOptionalId, name: zText(160, "Bitte dem Test einen Namen geben."), hypothesis: zOptionalText(2000), creativeIds: zStringList, startDate: zOptionalDay, endDate: zOptionalDay, budget: zOptionalMoney, criterion: zOptionalText(1000) }),
  async (data) => {
    const user = await worker(data.orderId);
    const result = await saveAdTest({ ...data, budgetCents: data.budget }, actor(user));
    return { message: `${result.created ? "Test geplant." : "Test gespeichert."}${result.warnings.length ? ` Achtung: ${result.warnings.join(" ")}` : ""}` };
  },
);

export const startTestAction = formAction(z.object({ orderId: zId, testId: zId }), async (data) => {
  const user = await worker(data.orderId, "orders.manage");
  const result = await startAdTest({ ...data, today: today() }, actor(user));
  if (!result.changed) return;
  return { message: `Start von „${result.name}“ vermerkt. Im Werbekonto ändert sich dadurch nichts.${result.nowLive.length ? ` Jetzt im Einsatz: ${result.nowLive.join(", ")}.` : ""}` };
});

export const decideTestAction = formAction(z.object({ orderId: zId, testId: zId, decision: zText(2000, "Bitte halten Sie fest, was entschieden wurde und warum.") }), async (data) => {
  const user = await worker(data.orderId, "orders.manage");
  await decideAdTest(data, actor(user));
  return { message: "Entscheidung festgehalten. Sie steht im Verlauf des Auftrags." };
});

export const cancelTestAction = formAction(z.object({ orderId: zId, testId: zId }), async (data) => {
  const user = await worker(data.orderId);
  await cancelAdTest(data, actor(user));
  return { message: "Test abgesagt." };
});

// ── Ergebnisse je Motiv ─────────────────────────────────────────────────────

export const saveResultAction = formAction(
  z.object({ orderId: zId, creativeId: zId, metricId: zOptionalId, from: zDay, to: zDay, impressions: zOptionalInt(0, 2_000_000_000), reach: zOptionalInt(0, 2_000_000_000), clicks: zOptionalInt(0, 2_000_000_000), cost: zOptionalMoney, conversions: zOptionalInt(0, 100_000_000), conversionValue: zOptionalMoney }),
  async (data) => {
    const user = await worker(data.orderId);
    const result = await saveCreativeResult(
      { orderId: data.orderId, creativeId: data.creativeId, metricId: data.metricId, from: data.from, to: data.to, values: { impressions: data.impressions, reach: data.reach, clicks: data.clicks, costCents: data.cost, conversions: data.conversions, conversionValueCents: data.conversionValue }, today: today() },
      actor(user),
    );
    return { message: result.created ? "Ergebnis eingetragen." : "Ergebnis berichtigt." };
  },
);

export const deleteResultAction = formAction(z.object({ orderId: zId, creativeId: zId, metricId: zId }), async (data) => {
  const user = await worker(data.orderId);
  await deleteCreativeResult(data, actor(user));
  return { message: "Ergebnis entfernt." };
});
