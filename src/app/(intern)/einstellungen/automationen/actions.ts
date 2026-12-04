"use server";

import { z } from "zod";
import { assertOrderAccess } from "@/lib/access";
import { ActionError, formAction } from "@/lib/action";
import { actionUser } from "@/lib/session";
import { zBool, zId, zOptionalId } from "@/lib/validation";
import { retryRun, ruleDefinition, testRule, updateRule, type RecipientToken } from "@/server/automation";
import { db } from "@/lib/db";

// Regeln ändern, testen, pausieren und Läufe wiederholen – nur mit dem Recht „Regeln bearbeiten“.

const zKey = z.string().trim().min(1).max(60);
const RECIPIENTS: RecipientToken[] = ["LEAD", "TEAM", "OWNER", "ACCOUNTING"];

export const saveRuleAction = formAction(z.looseObject({ key: zKey, respectQuietHours: zBool }), async (data) => {
  const user = await actionUser("automation.manage");
  const def = ruleDefinition(data.key);
  if (!def) throw new ActionError("Die Regel wurde nicht gefunden.");
  const values = data as Record<string, unknown>;
  const conditions: Record<string, number | boolean> = {};
  for (const field of def.conditionFields) {
    const raw = values[`condition-${field.key}`];
    if (field.type === "boolean") conditions[field.key] = zBool.parse(raw);
    else {
      const text = String(raw ?? "").trim();
      if (!/^\d{1,4}$/.test(text)) throw new ActionError(`„${field.label}“ braucht eine ganze Zahl.`, { [`condition-${field.key}`]: "Bitte eine ganze Zahl angeben." });
      conditions[field.key] = Number(text);
    }
  }
  const steps: Record<string, boolean> = {};
  for (const step of def.steps) steps[step.key] = zBool.parse(values[`step-${step.key}`]);
  if (!Object.values(steps).some(Boolean)) throw new ActionError("Mindestens ein Schritt muss eingeschaltet bleiben. Soll die Regel gar nichts tun, pausieren Sie sie.");
  const recipients = RECIPIENTS.filter((token) => zBool.parse(values[`recipient-${token}`]));
  if (recipients.length === 0) throw new ActionError("Bitte mindestens einen Empfänger wählen – sonst erfährt niemand, was die Regel getan hat.");
  await updateRule(data.key, { conditions, steps, recipients, respectQuietHours: data.respectQuietHours }, user.id);
  return { message: `Regel „${def.name}“ gespeichert. Sie gilt für alle künftigen Vorgänge.` };
});

export const toggleRuleAction = formAction(z.object({ key: zKey, enabled: zBool }), async (data) => {
  const user = await actionUser("automation.manage");
  const def = ruleDefinition(data.key);
  if (!def) throw new ActionError("Die Regel wurde nicht gefunden.");
  await updateRule(data.key, { enabled: data.enabled }, user.id);
  return { message: data.enabled ? `„${def.name}“ läuft wieder.` : `„${def.name}“ ist pausiert. ${def.pausedHint}` };
});

/** Probelauf an einem gewählten Auftrag (oder am jüngsten passenden Vorgang) – ohne Nebenwirkung. */
export const testRuleAction = formAction(z.object({ key: zKey, orderId: zOptionalId }), async (data) => {
  const user = await actionUser("automation.manage");
  if (data.orderId) await assertOrderAccess(user, data.orderId);
  const run = await testRule(data.key, data.orderId ?? null);
  return { redirectTo: `/einstellungen/automationen/${data.key}?lauf=${run.id}#probelauf` };
});

/** Wiederholt einen fehlgeschlagenen oder übersprungenen Lauf. Bereits erledigte Schritte bleiben, wie sie sind. */
export const retryRunAction = formAction(z.object({ runId: zId }), async (data) => {
  await actionUser("automation.manage");
  const existing = await db.automationRun.findUnique({ where: { id: data.runId }, select: { id: true } });
  if (!existing) throw new ActionError("Der Lauf wurde nicht gefunden.");
  const run = await retryRun(data.runId);
  if (run.status === "FAILED") throw new ActionError(`Der Lauf ist erneut fehlgeschlagen: ${run.error ?? "unbekannter Fehler"}`);
  return { message: run.status === "NOT_APPLICABLE" ? "Wiederholt – der Vorgang erfüllt die Bedingung nicht mehr, es war nichts zu tun." : "Der Lauf wurde wiederholt. Bereits erledigte Schritte wurden nicht noch einmal ausgeführt." };
});
