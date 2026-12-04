"use server";

import { z } from "zod";
import { assertCompanyAccess } from "@/lib/access";
import { dataAction, formAction } from "@/lib/action";
import { db } from "@/lib/db";
import { actionUser, ActionError, can } from "@/lib/session";
import { zBool, zId, zOptionalDay, zOptionalId, zOptionalInt, zOptionalMoney, zOptionalText, zStringList, zText } from "@/lib/validation";
import {
  addLeadEntry,
  applyCallSession,
  assignLeadCompany,
  createCompanyForLead,
  createLead,
  deleteStage,
  markLeadSpam,
  mergeLeads,
  moveLead,
  moveStage,
  reopenLead,
  saveCallGuide,
  saveCallSession,
  saveLostReason,
  saveStage,
  setCallGuideActive,
  startCallSession,
  updateLead,
  type GuideQuestionInput,
} from "@/server/leads";

// Aktionen des Vertriebs. Lesen verlangt `sales.view`, jede Änderung `sales.manage`. Anfragen
// gehören der Agentur als Ganzes; sobald ein Kunde zugeordnet wird, prüft die Aktion zusätzlich
// den Zugriff auf genau diesen Kunden.

const who = (user: { id: string; name: string }) => ({ userId: user.id, label: user.name });

async function leadOrThrow(leadId: string) {
  const lead = await db.lead.findUnique({ where: { id: leadId }, select: { id: true, companyId: true } });
  if (!lead) throw new ActionError("Die Anfrage wurde nicht gefunden.");
  return lead;
}

// ── Anfrage ────────────────────────────────────────────────────────────────

export const createLeadAction = formAction(
  z.object({
    companyName: zText(160, "Bitte die Firma oder den Namen angeben."),
    contactName: zOptionalText(120),
    email: zOptionalText(200),
    phone: zOptionalText(60),
    website: zOptionalText(200),
    services: zStringList,
    source: zText(80, "Bitte die Herkunft angeben."),
    message: zOptionalText(4000),
    ownerId: zOptionalId,
    nextStep: zOptionalText(200),
    followUpAt: zOptionalDay,
    valueCents: zOptionalMoney,
  }),
  async (data) => {
    const user = await actionUser("sales.manage");
    const lead = await createLead({ ...data, services: data.services }, who(user));
    return { redirectTo: `/vertrieb/anfragen/${lead.id}` };
  },
);

export const updateLeadStepAction = formAction(z.object({ leadId: zId, ownerId: zOptionalId, nextStep: zOptionalText(200), followUpAt: zOptionalDay, valueCents: zOptionalMoney }), async (data) => {
  const user = await actionUser("sales.manage");
  await leadOrThrow(data.leadId);
  await updateLead({ leadId: data.leadId, patch: { ownerId: data.ownerId ?? null, nextStep: data.nextStep ?? null, followUpAt: data.followUpAt, valueCents: data.valueCents } }, who(user));
  return { message: "Gespeichert." };
});

export const updateLeadDetailsAction = formAction(
  z.object({
    leadId: zId,
    companyName: zText(160, "Bitte die Firma oder den Namen angeben."),
    contactName: zOptionalText(120),
    email: zOptionalText(200),
    phone: zOptionalText(60),
    website: zOptionalText(200),
    services: zStringList,
    source: zText(80, "Bitte die Herkunft angeben."),
    budgetRange: zOptionalText(80),
    desiredStart: zOptionalText(120),
    message: zOptionalText(4000),
  }),
  async ({ leadId, ...patch }) => {
    const user = await actionUser("sales.manage");
    await leadOrThrow(leadId);
    await updateLead({ leadId, patch: { ...patch, contactName: patch.contactName ?? null, email: patch.email ?? null, phone: patch.phone ?? null, website: patch.website ?? null, budgetRange: patch.budgetRange ?? null, desiredStart: patch.desiredStart ?? null, message: patch.message ?? null } }, who(user));
    return { message: "Angaben gespeichert." };
  },
);

const zMove = z.object({ leadId: zId, stageId: zId, lostReasonId: zOptionalId, lostNote: zOptionalText(500) });

async function move(data: z.output<typeof zMove>) {
  const user = await actionUser("sales.manage");
  const result = await moveLead(data, who(user));
  const stage = await db.pipelineStage.findUnique({ where: { id: data.stageId }, select: { name: true } });
  return { message: result.changed ? `In „${stage?.name}“ verschoben.` : undefined };
}

/** Verschieben aus dem Board (Ziehen oder Menü). */
export const moveLeadAction = dataAction(zMove, move);
/** Verschieben aus einem Formular, z. B. „Als verloren markieren“ mit Verlustgrund. */
export const moveLeadFormAction = formAction(zMove, move);

export const reopenLeadAction = formAction(z.object({ leadId: zId }), async (data) => {
  const user = await actionUser("sales.manage");
  await reopenLead(data.leadId, who(user));
  return { message: "Anfrage wieder geöffnet." };
});

export const markSpamAction = formAction(z.object({ leadId: zId }), async (data) => {
  const user = await actionUser("sales.manage");
  await markLeadSpam(data.leadId, who(user));
  return { message: "Als unerwünscht markiert.", redirectTo: "/vertrieb" };
});

export const addLeadEntryAction = formAction(z.object({ leadId: zId, type: z.enum(["NOTE", "CALL", "EMAIL_IN", "EMAIL_OUT"]), title: zOptionalText(160), body: zText(5000, "Bitte den Inhalt festhalten.") }), async (data) => {
  const user = await actionUser("sales.manage");
  await addLeadEntry(data, who(user));
  return { message: "Im Verlauf festgehalten." };
});

export const mergeLeadsAction = formAction(z.object({ sourceId: zId, targetId: zId }), async (data) => {
  const user = await actionUser("sales.manage");
  const result = await mergeLeads(data, who(user));
  return { message: result.merged ? "Anfragen zusammengeführt." : "Die Anfragen waren bereits zusammengeführt.", redirectTo: `/vertrieb/anfragen/${result.targetId}` };
});

// ── Kunde ──────────────────────────────────────────────────────────────────

export const assignCompanyAction = formAction(z.object({ leadId: zId, companyId: zOptionalId, contactId: zOptionalId }), async (data) => {
  const user = await actionUser("sales.manage");
  const lead = await leadOrThrow(data.leadId);
  if (data.companyId) await assertCompanyAccess(user, data.companyId);
  else if (lead.companyId) await assertCompanyAccess(user, lead.companyId);
  await assignLeadCompany({ leadId: data.leadId, companyId: data.companyId ?? null, contactId: data.contactId ?? null }, who(user));
  return { message: data.companyId ? "Kunde zugeordnet." : "Zuordnung gelöst." };
});

export const createCompanyAction = formAction(
  z.object({ leadId: zId, name: zText(160, "Bitte den Namen der Firma angeben."), industry: zOptionalText(120), street: zOptionalText(120), zip: zOptionalText(12), city: zOptionalText(80), acceptDuplicates: zBool }),
  async (data) => {
    // Beide Rechte sind nötig: die Anfrage bearbeiten und einen Kunden anlegen.
    const user = await actionUser("sales.manage");
    if (!can(user, "customers.manage")) throw new ActionError("Zum Anlegen eines Kunden fehlt Ihnen das Recht „Kunden bearbeiten“.");
    await leadOrThrow(data.leadId);
    const company = await createCompanyForLead(data, who(user));
    return { message: `Kunde ${company.number} angelegt und zugeordnet.` };
  },
);

// ── Phasen und Verlustgründe ───────────────────────────────────────────────

export const saveStageAction = formAction(z.object({ stageId: zOptionalId, name: zText(60, "Bitte einen Namen angeben."), kind: z.enum(["OPEN", "WON", "LOST"]).optional(), probabilityPct: zOptionalInt(0, 100) }), async (data) => {
  const user = await actionUser("sales.manage");
  await saveStage({ stageId: data.stageId ?? null, name: data.name, kind: data.kind, probabilityPct: data.probabilityPct }, who(user));
  return { message: data.stageId ? "Phase gespeichert." : "Phase angelegt." };
});

export const moveStageAction = formAction(z.object({ stageId: zId, direction: z.enum(["up", "down"]) }), async (data) => {
  const user = await actionUser("sales.manage");
  await moveStage(data.stageId, data.direction, who(user));
});

export const deleteStageAction = formAction(z.object({ stageId: zId }), async (data) => {
  const user = await actionUser("sales.manage");
  await deleteStage(data.stageId, who(user));
  return { message: "Phase gelöscht." };
});

export const saveLostReasonAction = formAction(z.object({ reasonId: zOptionalId, label: zText(80, "Bitte den Verlustgrund benennen."), active: z.enum(["true", "false"]).optional() }), async (data) => {
  const user = await actionUser("sales.manage");
  await saveLostReason({ reasonId: data.reasonId ?? null, label: data.label, active: data.active === undefined ? undefined : data.active === "true" }, who(user));
  return { message: "Verlustgrund gespeichert." };
});

// ── Gespräche nach Leitfaden ───────────────────────────────────────────────

export const startCallAction = formAction(z.object({ leadId: zId, guideId: zId }), async (data) => {
  const user = await actionUser("sales.manage");
  const { session } = await startCallSession(data, who(user));
  return { redirectTo: `/vertrieb/anfragen/${data.leadId}/gespraech/${session.id}` };
});

/** Antworten stehen in Feldern „a:<Kennung der Frage>“. */
export const saveCallAction = formAction(z.object({ sessionId: zId, notes: zOptionalText(5000) }), async (data, formData) => {
  await actionUser("sales.manage");
  const answers: Record<string, string> = {};
  for (const [key, value] of formData.entries()) if (key.startsWith("a:") && typeof value === "string") answers[key.slice(2)] = value;
  await saveCallSession({ sessionId: data.sessionId, answers, notes: data.notes ?? null });
  return { message: "Antworten gespeichert." };
});

export const applyCallAction = formAction(z.object({ sessionId: zId }), async (data) => {
  const user = await actionUser("sales.manage");
  const session = await db.callSession.findUnique({ where: { id: data.sessionId }, select: { companyId: true, lead: { select: { companyId: true } } } });
  const companyId = session?.lead?.companyId ?? session?.companyId;
  if (companyId) await assertCompanyAccess(user, companyId);
  const result = await applyCallSession(data.sessionId, who(user));
  if (result.already) return { message: "Die Antworten waren bereits übernommen." };
  return { message: result.applied === 0 ? "Übernommen – keine Antwort betraf eine gemeinsame Angabe." : `${result.applied} ${result.applied === 1 ? "Angabe" : "Angaben"} in die Kundenakte übernommen.` };
});

const zQuestion = z.object({
  key: z.string().max(80).nullish(),
  label: z.string().max(200),
  type: z.enum(["text", "textarea", "select"]),
  options: z.array(z.string().max(120)).max(20).optional(),
  factKey: z.string().max(120).nullish(),
});

export const saveGuideAction = formAction(z.object({ guideId: zOptionalId, name: zText(100, "Bitte einen Namen angeben."), description: zOptionalText(500), questions: z.string().max(40000) }), async (data) => {
  const user = await actionUser("sales.manage");
  let questions: GuideQuestionInput[];
  try {
    questions = z.array(zQuestion).max(40).parse(JSON.parse(data.questions));
  } catch {
    throw new ActionError("Die Fragen konnten nicht gelesen werden. Bitte laden Sie die Seite neu.");
  }
  const guide = await saveCallGuide({ guideId: data.guideId ?? null, name: data.name, description: data.description ?? null, questions }, who(user));
  return { message: "Leitfaden gespeichert.", redirectTo: data.guideId ? undefined : `/vertrieb/leitfaeden/${guide.id}` };
});

export const setGuideActiveAction = formAction(z.object({ guideId: zId, active: z.enum(["true", "false"]) }), async (data) => {
  const user = await actionUser("sales.manage");
  await setCallGuideActive(data.guideId, data.active === "true", who(user));
  return { message: data.active === "true" ? "Leitfaden wieder aktiv." : "Leitfaden archiviert." };
});
