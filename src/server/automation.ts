import "server-only";
import { audit } from "@/lib/audit";
import { addBusinessDays, addDays, formatDay, formatMonth, isWeekend, isoDay, parseDay, startOfMonth, today } from "@/lib/dates";
import { db } from "@/lib/db";
import { ActionError } from "@/lib/errors";
import { formatMoney } from "@/lib/money";
import { loadAgency } from "@/lib/settings";
import { logActivity } from "@/server/activity";
import { createInvoiceDraft, refreshBillables } from "@/server/billing";
import { reevaluateBlockers } from "@/server/blockers";
import { applyChangeRequest } from "@/server/changes";
import { checkContingent, ensurePeriod, periodUsage } from "@/server/contracts";
import { EVENT_LABELS, type EventName, type EventPayload } from "@/server/events";
import { queueMail } from "@/server/mail";
import { notifyMany, orderTeamIds } from "@/server/notify";
import { contactsWanting } from "@/server/contact-prefs";
import { remindOpenMaterial, sendBriefing } from "@/server/onboarding";
import { ensureOrderConfirmation } from "@/server/order-docs";
import { createOrderFromQuote } from "@/server/orders";
import { completeMilestone } from "@/server/tasks";
import type { AutomationRule, AutomationRun, Prisma } from "@/generated/prisma/client";

// Regelwerk.
//
// Eine Regel verbindet einen Auslöser mit einer Bedingung und einer Folge von Schritten. Jeder
// Schritt ruft dieselbe Fachfunktion auf, die auch die Schaltfläche in der Oberfläche benutzt –
// und jede dieser Funktionen darf beliebig oft laufen, ohne einen Vorgang doppelt auszulösen.
// Deshalb gilt: Ist eine Regel pausiert, bleibt die Handlung von Hand möglich; wird ein Lauf
// wiederholt, entsteht nichts zweimal.
//
// Bewusst nicht automatisierbar sind Veröffentlichungen, Budget- und Preisänderungen sowie das
// Ausstellen von Rechnungen. Regeln bereiten vor und schlagen vor – entschieden wird von Menschen.

export type RecipientToken = "LEAD" | "TEAM" | "OWNER" | "ACCOUNTING";

export const RECIPIENT_LABELS: Record<RecipientToken, string> = {
  LEAD: "Projektverantwortliche",
  TEAM: "Auftragsteam",
  OWNER: "Inhaber",
  ACCOUNTING: "Buchhaltung",
};

export interface ConditionField {
  key: string;
  label: string;
  type: "number" | "boolean";
  unit?: string;
  min?: number;
  max?: number;
}

export interface RuleStep {
  key: string;
  label: string;
  defaultEnabled: boolean;
}

export interface RuleDefinition {
  key: string;
  name: string;
  trigger: EventName;
  description: string;
  /** Bedingung in Worten; die Zahlen darin stehen in conditionFields. */
  condition: string;
  conditionFields: ConditionField[];
  defaultConditions: Record<string, number | boolean>;
  steps: RuleStep[];
  defaultRecipients: RecipientToken[];
  /** Was von Hand zu tun ist, solange die Regel pausiert. */
  pausedHint: string;
}

export const RULE_DEFINITIONS: RuleDefinition[] = [
  {
    key: "quote_accepted",
    name: "Angebot angenommen",
    trigger: "quote.accepted",
    description: "Aus der bestätigten Angebotsversion entsteht der Auftrag mit Leistungen, Aufgaben, Briefing und Zahlungsplan. Der Kunde erhält das Briefing.",
    condition: "Die Angebotsversion ist verbindlich angenommen.",
    conditionFields: [],
    defaultConditions: {},
    steps: [
      { key: "create_order", label: "Auftrag anlegen", defaultEnabled: true },
      { key: "order_confirmation", label: "Auftragsbestätigung als PDF ablegen", defaultEnabled: true },
      { key: "send_briefing", label: "Briefing an den Kunden senden", defaultEnabled: true },
      { key: "notify", label: "Team benachrichtigen", defaultEnabled: true },
    ],
    defaultRecipients: ["LEAD", "OWNER"],
    pausedHint: "Im angenommenen Angebot steht dann „Auftrag anlegen“.",
  },
  {
    key: "material_incomplete",
    name: "Material unvollständig",
    trigger: "material.reminder_due",
    description: "Erinnert den Kunden gesammelt an alles, was noch offen ist – eine Nachricht je Kontakt, nie eine je Datei.",
    condition: "Material wird in höchstens {leadDays} Tagen gebraucht (oder ist überfällig bzw. als Ersatz angefordert), ist seit mindestens {firstAfterDays} Tagen angefragt, die letzte Erinnerung liegt {repeatEveryDays} Tage zurück und es gab weniger als {maxReminders} Erinnerungen.",
    conditionFields: [
      { key: "leadDays", label: "Erinnern, wenn Material gebraucht wird in höchstens", type: "number", unit: "Tagen", min: 0, max: 90 },
      { key: "firstAfterDays", label: "Erste Erinnerung nach", type: "number", unit: "Tagen", min: 1, max: 60 },
      { key: "repeatEveryDays", label: "Wiederholen alle", type: "number", unit: "Tage", min: 1, max: 60 },
      { key: "maxReminders", label: "Höchstens", type: "number", unit: "Erinnerungen", min: 1, max: 10 },
    ],
    defaultConditions: { leadDays: 7, firstAfterDays: 3, repeatEveryDays: 4, maxReminders: 3 },
    steps: [
      { key: "remind", label: "Offene Punkte gesammelt an den Kunden senden", defaultEnabled: true },
      { key: "escalate", label: "Nach der letzten Erinnerung intern melden", defaultEnabled: true },
    ],
    defaultRecipients: ["LEAD"],
    pausedHint: "In der Auftragsakte unter Material steht dann „Offene Punkte erinnern“.",
  },
  {
    key: "query_answered",
    name: "Rückfrage beantwortet",
    trigger: "query.answered",
    description: "Informiert, wer gefragt hat, und prüft, ob die Arbeit damit weitergehen kann.",
    condition: "Eine Rückfrage wurde beantwortet.",
    conditionFields: [],
    defaultConditions: {},
    steps: [
      { key: "notify", label: "Fragende Person und Verantwortliche informieren", defaultEnabled: true },
      { key: "reevaluate", label: "Blockierungen neu bewerten", defaultEnabled: true },
    ],
    defaultRecipients: ["LEAD"],
    pausedHint: "Die Antwort steht in der Auftragsakte; Blockierungen lösen Sie dort von Hand.",
  },
  {
    key: "result_approved",
    name: "Ergebnis freigegeben",
    trigger: "approval.decided",
    description: "Nach einer Freigabe geht die Folgearbeit los und fällige Zahlungsschritte werden zur Abrechnung vorgeschlagen. Ein Änderungswunsch wird zur Aufgabe.",
    condition: "Ein Ergebnis wurde entschieden – freigegeben oder mit Änderungswunsch zurückgegeben.",
    conditionFields: [],
    defaultConditions: {},
    steps: [
      { key: "revision_task", label: "Änderungswunsch als Aufgabe anlegen", defaultEnabled: true },
      { key: "follow_up", label: "Folgearbeit anstoßen", defaultEnabled: true },
      { key: "complete_milestone", label: "Verknüpften Meilenstein abschließen", defaultEnabled: true },
      { key: "suggest_invoice", label: "Teilrechnung vorschlagen", defaultEnabled: true },
    ],
    defaultRecipients: ["LEAD", "ACCOUNTING"],
    pausedHint: "Meilensteine schließen Sie dann in der Auftragsakte ab; abrechenbare Schritte stehen unter Finanzen.",
  },
  {
    key: "change_confirmed",
    name: "Nachtrag bestätigt",
    trigger: "change.confirmed",
    description: "Der bestätigte Nachtrag wird Teil des Auftrags: Leistungsposition, Aufgabe, Termine und abrechenbare Position.",
    condition: "Die Bestätigung des Kunden ist dokumentiert.",
    conditionFields: [],
    defaultConditions: {},
    steps: [
      { key: "apply", label: "Umfang, Aufgaben und Abrechnung aktualisieren", defaultEnabled: true },
      { key: "notify", label: "Team und Buchhaltung informieren", defaultEnabled: true },
    ],
    defaultRecipients: ["LEAD", "ACCOUNTING"],
    pausedHint: "Im bestätigten Nachtrag steht dann „In Auftrag übernehmen“.",
  },
  {
    key: "contingent_low",
    name: "Kontingent fast erschöpft",
    trigger: "contingent.threshold",
    description: "Meldet rechtzeitig, wenn das Monatskontingent zur Neige geht, damit Mehrarbeit vorher abgestimmt wird.",
    condition: "Das Kontingent eines Betreuungsmonats ist zu mindestens {thresholdPct} % verbraucht oder wird voraussichtlich überschritten.",
    conditionFields: [{ key: "thresholdPct", label: "Warnen ab", type: "number", unit: "% Verbrauch", min: 10, max: 100 }],
    defaultConditions: { thresholdPct: 80 },
    steps: [
      { key: "notify", label: "Verantwortliche informieren", defaultEnabled: true },
      { key: "inform_client", label: "Kunden um Abstimmung zu Zusatzbudget bitten", defaultEnabled: false },
    ],
    defaultRecipients: ["LEAD"],
    pausedHint: "Der Verbrauch steht weiterhin in der Betreuungsübersicht.",
  },
  {
    key: "new_care_month",
    name: "Neuer Betreuungsmonat",
    trigger: "contract.period_due",
    description: "Legt für jeden laufenden Vertrag den Monat an: wiederkehrende Aufgaben, Kontingent und Berichtszeitraum – je Monat genau einmal.",
    condition: "Ein Vertrag läuft und für den Monat gibt es noch keinen Zeitraum.",
    conditionFields: [],
    defaultConditions: {},
    steps: [
      { key: "ensure_period", label: "Aufgaben, Kontingent und Berichtszeitraum anlegen", defaultEnabled: true },
      { key: "invoice_draft", label: "Rechnungsentwurf vorbereiten (wird nicht ausgestellt)", defaultEnabled: false },
      { key: "notify", label: "Verantwortliche informieren", defaultEnabled: true },
    ],
    defaultRecipients: ["LEAD"],
    pausedHint: "Unter Aufträge → Betreuung steht dann „Monatslauf ausführen“.",
  },
  {
    key: "project_finished",
    name: "Projekt beendet",
    trigger: "order.completed",
    description: "Sorgt nach dem Abschluss für Übergabe, Rückmeldung und den Blick auf einen Folgeauftrag.",
    condition: "Ein Auftrag wurde abgeschlossen.",
    conditionFields: [{ key: "followUpAfterDays", label: "Folgeauftrag ansprechen nach", type: "number", unit: "Tagen", min: 1, max: 365 }],
    defaultConditions: { followUpAfterDays: 30 },
    steps: [
      { key: "handover_tasks", label: "Übergabeaufgaben anlegen", defaultEnabled: true },
      { key: "feedback", label: "Kunden um Rückmeldung bitten", defaultEnabled: true },
      { key: "follow_up", label: "Wiedervorlage für Folgeauftrag anlegen", defaultEnabled: true },
    ],
    defaultRecipients: ["LEAD"],
    pausedHint: "Die Abschlussprüfliste in der Auftragsakte führt durch dieselben Schritte.",
  },
];

export function ruleDefinition(key: string): RuleDefinition | undefined {
  return RULE_DEFINITIONS.find((r) => r.key === key);
}

/** Legt fehlende vorbereitete Regeln an. Bestehende Regeln (und ihre Anpassungen) bleiben unberührt. */
export async function ensureDefaultRules(client: typeof db = db): Promise<number> {
  let created = 0;
  for (const def of RULE_DEFINITIONS) {
    const existing = await client.automationRule.findUnique({ where: { key: def.key } });
    if (existing) continue;
    await client.automationRule.create({
      data: {
        key: def.key,
        name: def.name,
        description: def.description,
        trigger: def.trigger,
        conditions: def.defaultConditions,
        actions: def.steps.map((s) => ({ key: s.key, enabled: s.defaultEnabled })),
        recipients: def.defaultRecipients,
      },
    });
    created++;
  }
  return created;
}

export function ruleConditions(rule: Pick<AutomationRule, "conditions">, def: RuleDefinition): Record<string, number | boolean> {
  const stored = rule.conditions && typeof rule.conditions === "object" ? (rule.conditions as Record<string, unknown>) : {};
  const out: Record<string, number | boolean> = { ...def.defaultConditions };
  for (const field of def.conditionFields) {
    const value = stored[field.key];
    if (field.type === "number" && typeof value === "number" && Number.isFinite(value)) out[field.key] = value;
    if (field.type === "boolean" && typeof value === "boolean") out[field.key] = value;
  }
  return out;
}

export function ruleSteps(rule: Pick<AutomationRule, "actions">, def: RuleDefinition): { key: string; label: string; enabled: boolean }[] {
  const stored = Array.isArray(rule.actions) ? (rule.actions as { key?: string; enabled?: boolean }[]) : [];
  return def.steps.map((s) => ({ key: s.key, label: s.label, enabled: stored.find((a) => a?.key === s.key)?.enabled ?? s.defaultEnabled }));
}

export function ruleRecipients(rule: Pick<AutomationRule, "recipients">, def: RuleDefinition): RecipientToken[] {
  const stored = Array.isArray(rule.recipients) ? (rule.recipients as unknown[]) : null;
  if (!stored) return def.defaultRecipients;
  return stored.filter((t): t is RecipientToken => t === "LEAD" || t === "TEAM" || t === "OWNER" || t === "ACCOUNTING");
}

export function conditionText(def: RuleDefinition, conditions: Record<string, number | boolean>): string {
  return def.condition.replace(/\{(\w+)\}/g, (_, key: string) => String(conditions[key] ?? "?"));
}

export interface RunLogEntry {
  at: string;
  step: string;
  label: string;
  /** OK ausgeführt · TEST nur beschrieben · OFF Schritt ausgeschaltet · KEPT bereits erledigt · WARN nicht möglich · FAILED Fehler · INFO Hinweis */
  status: "OK" | "TEST" | "OFF" | "KEPT" | "WARN" | "FAILED" | "INFO";
  detail: string;
}

export function parseRunLog(raw: unknown): RunLogEntry[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((e): e is RunLogEntry => !!e && typeof e === "object" && typeof (e as RunLogEntry).step === "string");
}

/** Ein Schritt konnte nicht ausgeführt werden, ohne dass der Lauf als Fehler gilt (z. B. kein Empfänger). */
class StepWarning extends Error {}

/** Der Schritt war bereits auf anderem Weg erledigt (z. B. heute schon von Hand erinnert) – nichts wurde wiederholt. */
class StepKept extends Error {}

interface RunContext {
  rule: AutomationRule;
  def: RuleDefinition;
  payload: EventPayload;
  conditions: Record<string, number | boolean>;
  test: boolean;
  log: RunLogEntry[];
  /** Schritte, die in einem früheren Versuch bereits erfolgreich waren. */
  done: Set<string>;
  actor: { userId: string | null; label: string };
  recipients: (orderId?: string | null, extra?: (string | null | undefined)[]) => Promise<string[]>;
}

type Outcome = "DONE" | "NOT_APPLICABLE";

function info(ctx: RunContext, detail: string) {
  ctx.log.push({ at: new Date().toISOString(), step: "info", label: "Hinweis", status: "INFO", detail });
}

async function step(ctx: RunContext, key: string, describe: () => Promise<string> | string, run: () => Promise<string>): Promise<boolean> {
  const steps = ruleSteps(ctx.rule, ctx.def);
  const meta = steps.find((s) => s.key === key);
  const label = meta?.label ?? key;
  const at = new Date().toISOString();
  if (meta && !meta.enabled) {
    ctx.log.push({ at, step: key, label, status: "OFF", detail: "Schritt ist in dieser Regel ausgeschaltet." });
    return false;
  }
  if (ctx.done.has(key)) {
    ctx.log.push({ at, step: key, label, status: "KEPT", detail: "Bereits im vorherigen Versuch ausgeführt." });
    return true;
  }
  if (ctx.test) {
    ctx.log.push({ at, step: key, label, status: "TEST", detail: await describe() });
    return true;
  }
  try {
    const detail = await run();
    ctx.log.push({ at, step: key, label, status: "OK", detail });
    return true;
  } catch (error) {
    if (error instanceof StepKept) {
      ctx.log.push({ at, step: key, label, status: "KEPT", detail: error.message });
      return true;
    }
    if (error instanceof StepWarning || error instanceof ActionError) {
      ctx.log.push({ at, step: key, label, status: "WARN", detail: error.message });
      return false;
    }
    ctx.log.push({ at, step: key, label, status: "FAILED", detail: safeMessage(error) });
    throw error;
  }
}

function safeMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  // Technische Meldungen kürzen; Verbindungsangaben gehören nicht ins Protokoll.
  return message.replace(/postgres(ql)?:\/\/\S+/gi, "[Datenbankadresse]").replace(/\s+/g, " ").slice(0, 400);
}

async function resolveRecipients(tokens: RecipientToken[], orderId?: string | null, extra: (string | null | undefined)[] = []): Promise<string[]> {
  const ids = new Set<string>(extra.filter((id): id is string => !!id));
  if (orderId && tokens.includes("LEAD")) {
    const order = await db.order.findUnique({ where: { id: orderId }, select: { leadUserId: true } });
    if (order?.leadUserId) ids.add(order.leadUserId);
  }
  if (orderId && tokens.includes("TEAM")) for (const id of await orderTeamIds(orderId)) ids.add(id);
  const roles: ("OWNER" | "ACCOUNTING")[] = [];
  if (tokens.includes("OWNER")) roles.push("OWNER");
  if (tokens.includes("ACCOUNTING")) roles.push("ACCOUNTING");
  if (roles.length) {
    const users = await db.user.findMany({ where: { active: true, role: { in: roles } }, select: { id: true } });
    for (const u of users) ids.add(u.id);
  }
  if (ids.size === 0) {
    // Niemand zuständig hinterlegt: Die Meldung darf nicht verloren gehen.
    const owners = await db.user.findMany({ where: { active: true, role: "OWNER" }, select: { id: true } });
    for (const u of owners) ids.add(u.id);
  }
  return [...ids];
}

const APP_URL = () => (process.env.APP_URL ?? "http://localhost:3000").replace(/\/$/, "");

// ───────────────────────── Die acht Regeln ─────────────────────────

const EXECUTORS: Record<string, (ctx: RunContext) => Promise<Outcome>> = {
  async quote_accepted(ctx) {
    const versionId = ctx.payload.entityId;
    const version = await db.quoteVersion.findUnique({ where: { id: versionId }, include: { quote: { include: { company: { select: { name: true } } } } } });
    if (!version || version.status !== "ACCEPTED") {
      info(ctx, "Die Angebotsversion ist nicht (mehr) angenommen.");
      return "NOT_APPLICABLE";
    }
    let order = await db.order.findUnique({ where: { quoteVersionId: versionId } });
    const created = await step(
      ctx,
      "create_order",
      () => (order ? `Auftrag ${order.number} besteht bereits – es entstünde kein zweiter.` : `Würde aus Angebot ${version.quote.number} (Version ${version.versionNo}) den Auftrag „${version.quote.title}“ für ${version.quote.company.name} anlegen.`),
      async () => {
        const result = await createOrderFromQuote(versionId, ctx.actor);
        order = result.order;
        return result.created ? `Auftrag ${result.order.number} angelegt.` : `Auftrag ${result.order.number} war bereits vorhanden.`;
      },
    );
    if (!order && !ctx.test) {
      info(ctx, created ? "Der Auftrag wurde nicht gefunden." : "Ohne Auftrag entfallen die folgenden Schritte.");
      return "DONE";
    }
    const orderId = order?.id ?? null;
    await step(
      ctx,
      "order_confirmation",
      () => "Würde die Auftragsbestätigung als PDF erzeugen und im Kundenportal bereitstellen.",
      async () => {
        const result = await ensureOrderConfirmation(orderId!, ctx.actor);
        return result.created ? "Auftragsbestätigung erzeugt und im Kundenportal bereitgestellt." : "Auftragsbestätigung war bereits vorhanden.";
      },
    );
    await step(
      ctx,
      "send_briefing",
      async () => {
        if (!orderId) return "Würde das Briefing an die Kontakte senden, die Material liefern dürfen.";
        const open = await db.briefing.count({ where: { orderId, status: "DRAFT" } });
        return open ? "Würde das Briefing an die Kontakte senden, die Material liefern dürfen." : "Das Briefing ist bereits unterwegs – es ginge keine zweite Nachricht hinaus.";
      },
      async () => {
        const briefings = await db.briefing.findMany({ where: { orderId: orderId!, status: "DRAFT" } });
        if (briefings.length === 0) return "Kein offenes Briefing – nichts zu senden.";
        let recipients = 0;
        for (const b of briefings) recipients += (await sendBriefing(b.id, ctx.actor, { dedupe: "regel" })).recipients;
        return `Briefing an ${recipients} ${recipients === 1 ? "Kontakt" : "Kontakte"} gesendet.`;
      },
    );
    await step(
      ctx,
      "notify",
      async () => `Würde ${(await ctx.recipients(orderId, [version.quote.ownerId])).length} Person(en) benachrichtigen.`,
      async () => {
        const ids = await ctx.recipients(orderId, [version.quote.ownerId]);
        await notifyMany(ids, { type: "SYSTEM", title: `Angebot ${version.quote.number} angenommen`, body: `${version.quote.company.name}: Auftrag ${order?.number ?? ""} ist angelegt.`, link: `/auftraege/${orderId}` });
        return `${ids.length} Person(en) benachrichtigt.`;
      },
    );
    return "DONE";
  },

  async material_incomplete(ctx) {
    const orderId = ctx.payload.entityId;
    const due = await materialReminderState(orderId, ctx.conditions, ctx.rule.id);
    if (!due.open) {
      info(ctx, "Es ist kein Material mehr offen.");
      return "NOT_APPLICABLE";
    }
    if (!due.remind && !due.escalate && !ctx.test) {
      info(ctx, due.reason);
      return "NOT_APPLICABLE";
    }
    if (due.remind || ctx.test) {
      await step(
        ctx,
        "remind",
        () => `Würde ${due.open} offene ${due.open === 1 ? "Materialanfrage" : "Materialanfragen"} in einer Nachricht je Kontakt erinnern (${due.titles.slice(0, 4).join(", ")}${due.titles.length > 4 ? " …" : ""}).`,
        async () => {
          const result = await remindOpenMaterial(orderId, ctx.actor, { dedupe: isoDay(today()), respectQuietHours: ctx.rule.respectQuietHours });
          // Heute bereits erinnert (von Hand oder in einem früheren Lauf): Es ging nichts Zweites hinaus, und der Lauf zählt nicht als weitere Erinnerung.
          if (result.sent === 0 && result.already > 0) throw new StepKept(`${result.already === 1 ? "Der Kontakt wurde" : `${result.already} Kontakte wurden`} heute bereits erinnert – es ging keine zweite Nachricht hinaus.`);
          if (result.sent === 0 && result.optedOut > 0) throw new StepWarning("Alle Kontakte, die Material liefern dürfen, haben Erinnerungen in ihrem Portalkonto abbestellt – es ging keine Erinnerung hinaus. Bitte persönlich nachfassen.");
          if (result.sent === 0) throw new StepWarning("Kein Kontakt mit E-Mail-Adresse darf Material liefern – es ging keine Erinnerung hinaus.");
          return `${result.open} offene Punkte in ${result.sent} ${result.sent === 1 ? "Nachricht" : "Nachrichten"} erinnert.`;
        },
      );
    }
    if (due.escalate) {
      await step(
        ctx,
        "escalate",
        () => "Würde intern melden, dass trotz der Erinnerungen Material fehlt.",
        async () => {
          const ids = await ctx.recipients(orderId);
          await notifyMany(ids, { type: "SYSTEM", title: `Material fehlt trotz ${due.reminders} Erinnerungen`, body: `${due.titles.slice(0, 3).join(", ")} – bitte persönlich nachfassen.`, link: `/auftraege/${orderId}/material` });
          return `${ids.length} Person(en) informiert: persönlich nachfassen.`;
        },
      );
    }
    return "DONE";
  },

  async query_answered(ctx) {
    const query = await db.query.findUnique({ where: { id: ctx.payload.entityId } });
    if (!query || query.status === "OPEN") {
      info(ctx, "Die Rückfrage ist noch offen.");
      return "NOT_APPLICABLE";
    }
    await step(
      ctx,
      "notify",
      async () => `Würde ${(await ctx.recipients(query.orderId, [query.fromUserId])).length} Person(en) über die Antwort informieren.`,
      async () => {
        const ids = (await ctx.recipients(query.orderId, [query.fromUserId])).filter((id) => id !== ctx.payload.actorUserId);
        await notifyMany(ids, { type: "REPLY", title: `Antwort auf „${query.subject}“`, body: (query.answer ?? "").slice(0, 200), link: `/auftraege/${query.orderId}/material#rueckfrage-${query.id}`, groupKey: `query:${query.orderId}`, groupTitle: "{n} Rückfragen beantwortet" });
        return `${ids.length} Person(en) informiert.`;
      },
    );
    await step(
      ctx,
      "reevaluate",
      async () => {
        const open = await db.blocker.count({ where: { queryId: query.id, resolvedAt: null } });
        return open ? `Würde ${open} Blockierung(en) aufheben, die auf diese Antwort gewartet haben.` : "An dieser Rückfrage hängt keine Blockierung.";
      },
      async () => {
        const result = await reevaluateBlockers(db, query.orderId);
        return result.resolved ? `${result.resolved} Blockierung(en) aufgehoben.` : "Keine Blockierung hing an dieser Rückfrage.";
      },
    );
    return "DONE";
  },

  async result_approved(ctx) {
    const item = await db.approvalItem.findUnique({
      where: { id: ctx.payload.entityId },
      include: { approvalRequest: { include: { items: true, milestone: true } }, proofVersion: { include: { proof: { include: { orderItem: { include: { revisionRounds: true } } } } } } },
    });
    if (!item || item.decision === "PENDING") {
      info(ctx, "Zu diesem Ergebnis gibt es noch keine Entscheidung.");
      return "NOT_APPLICABLE";
    }
    const request = item.approvalRequest;
    const proof = item.proofVersion.proof;
    const orderId = request.orderId;
    const order = await db.order.findUnique({ where: { id: orderId }, select: { leadUserId: true } });
    const holidays = new Set((await db.holiday.findMany({ select: { date: true } })).map((h) => isoDay(h.date)));

    if (item.decision === "CHANGES_REQUESTED") {
      const rounds = proof.orderItem?.revisionRounds.filter((r) => r.countsAgainstIncluded).length ?? 0;
      const included = proof.orderItem?.includedRevisions ?? 0;
      const exhausted = !!proof.orderItem && rounds > included;
      await step(
        ctx,
        "revision_task",
        () => `Würde die Aufgabe „Änderungen einarbeiten: ${proof.title}“ anlegen.${exhausted ? " Die vereinbarten Korrekturschleifen sind verbraucht – der Hinweis auf einen Nachtrag ginge mit." : ""}`,
        async () => {
          const existing = await db.task.findFirst({ where: { sourceType: "APPROVAL_ITEM", sourceId: item.id } });
          if (existing) return "Die Aufgabe war bereits angelegt.";
          const task = await db.task.create({
            data: {
              orderId,
              orderItemId: proof.orderItemId,
              deliverableId: proof.deliverableId,
              title: `Änderungen einarbeiten: ${proof.title} (Version ${item.proofVersion.versionNo})`,
              description: `${item.comment ?? ""}\n\nZurückgegeben von ${item.decidedByName ?? "Kunde"} am ${formatDay(item.decidedAt)}.${exhausted ? `\n\nHinweis: ${rounds} von ${included} vereinbarten Korrekturschleifen sind verbraucht. Bitte vor der Umsetzung einen Nachtrag prüfen.` : ""}`,
              assigneeId: proof.createdById ?? order?.leadUserId ?? null,
              dueDate: addBusinessDays(today(), 2, holidays),
              sourceType: "APPROVAL_ITEM",
              sourceId: item.id,
              sortOrder: await db.task.count({ where: { orderId } }),
            },
          });
          const ids = await ctx.recipients(orderId, [task.assigneeId]);
          await notifyMany(ids, { type: "DECISION", title: `Änderungswunsch zu „${proof.title}“`, body: exhausted ? "Korrekturschleifen verbraucht – Nachtrag prüfen." : (item.comment ?? "").slice(0, 160), link: `/auftraege/${orderId}/freigaben/${request.id}`, groupKey: `approval:${request.id}` });
          return exhausted ? "Aufgabe angelegt. Korrekturschleifen sind verbraucht – Nachtrag prüfen." : "Aufgabe angelegt.";
        },
      );
      return "DONE";
    }

    const completed = request.status === "COMPLETED" || request.items.every((i) => i.decision !== "PENDING");
    const allApproved = completed && request.items.every((i) => i.decision === "APPROVED");
    await step(
      ctx,
      "follow_up",
      async () => {
        const waiting = await db.blocker.count({ where: { approvalRequestId: request.id, taskId: { not: null } } });
        return waiting ? `Würde ${waiting} wartende Aufgabe(n) freigeben und die Zuständigen informieren.` : "Würde eine Aufgabe für den nächsten Schritt anlegen, weil keine Aufgabe auf diese Freigabe wartet.";
      },
      async () => {
        await reevaluateBlockers(db, orderId);
        if (!allApproved) return "Weitere Ergebnisse dieser Freigabe sind noch offen oder zurückgegeben – die Folgearbeit startet, sobald alles freigegeben ist.";
        const freed = await db.blocker.findMany({ where: { approvalRequestId: request.id, taskId: { not: null }, resolvedAt: { not: null } }, include: { task: true } });
        const tasks = freed.map((b) => b.task).filter((t): t is NonNullable<typeof t> => !!t && t.status !== "DONE" && t.status !== "CANCELLED");
        if (tasks.length) {
          for (const t of tasks) {
            if (t.assigneeId) await notifyMany([t.assigneeId], { type: "SYSTEM", title: `Sie können starten: ${t.title}`, body: `„${request.title}“ ist freigegeben.`, link: `/auftraege/${orderId}/aufgaben?aufgabe=${t.id}#aufgabe-${t.id}`, groupKey: `freed:${orderId}`, groupTitle: "{n} Aufgaben können starten" });
          }
          return `${tasks.length} wartende Aufgabe(n) sind frei: ${tasks.map((t) => t.title).slice(0, 3).join(", ")}.`;
        }
        const existing = await db.task.findFirst({ where: { sourceType: "APPROVAL_REQUEST", sourceId: request.id } });
        if (existing) return "Die Folgeaufgabe war bereits angelegt.";
        await db.task.create({
          data: {
            orderId,
            orderItemId: proof.orderItemId,
            title: `Nächsten Schritt nach Freigabe festlegen: ${request.title}`,
            assigneeId: order?.leadUserId ?? null,
            dueDate: addBusinessDays(today(), 1, holidays),
            sourceType: "APPROVAL_REQUEST",
            sourceId: request.id,
            sortOrder: await db.task.count({ where: { orderId } }),
          },
        });
        return "Keine Aufgabe wartete auf diese Freigabe – Folgeaufgabe für die Projektleitung angelegt.";
      },
    );
    if (!allApproved && !ctx.test) return "DONE";
    await step(
      ctx,
      "complete_milestone",
      () => (request.milestone ? `Würde den Meilenstein „${request.milestone.title}“ abschließen, wenn daran nichts mehr offen ist.` : "Mit dieser Freigabe ist kein Meilenstein verknüpft."),
      async () => {
        if (!request.milestoneId) return "Mit dieser Freigabe ist kein Meilenstein verknüpft.";
        const result = await completeMilestone({ milestoneId: request.milestoneId }, ctx.actor);
        return result.changed ? `Meilenstein „${result.milestone.title}“ abgeschlossen.` : `Meilenstein „${result.milestone.title}“ war bereits abgeschlossen.`;
      },
    );
    await step(
      ctx,
      "suggest_invoice",
      async () => {
        const planned = request.milestoneId ? await db.billableItem.findMany({ where: { milestoneId: request.milestoneId, status: { in: ["PLANNED", "READY"] } } }) : [];
        return planned.length ? `Würde der Buchhaltung vorschlagen, „${planned[0].title}“ über ${formatMoney(planned[0].netCents)} netto zu berechnen. Ausgestellt wird nichts.` : "An diese Freigabe ist kein Zahlungsschritt geknüpft.";
      },
      async () => {
        await refreshBillables(db, orderId, today());
        const ready = await db.billableItem.findMany({ where: { orderId, status: "READY", invoiceLines: { none: {} }, ...(request.milestoneId ? { milestoneId: request.milestoneId } : { id: "-" }) } });
        if (ready.length === 0) return "An diese Freigabe ist kein Zahlungsschritt geknüpft.";
        const ids = await resolveRecipients(ruleRecipients(ctx.rule, ctx.def).includes("ACCOUNTING") ? ["ACCOUNTING"] : ruleRecipients(ctx.rule, ctx.def), orderId);
        const sum = ready.reduce((acc, b) => acc + b.netCents, 0);
        await notifyMany(ids, { type: "SYSTEM", title: `Teilrechnung vorbereiten: ${ready[0].title}`, body: `${formatMoney(sum)} netto sind nach „${request.title}“ abrechenbar.`, link: `/auftraege/${orderId}/finanzen`, groupKey: `billable:${orderId}` });
        return `${ready.length} Zahlungsschritt(e) über ${formatMoney(sum)} netto zur Abrechnung vorgeschlagen. Ausgestellt wurde nichts.`;
      },
    );
    return "DONE";
  },

  async change_confirmed(ctx) {
    const change = await db.changeRequest.findUnique({ where: { id: ctx.payload.entityId } });
    if (!change || change.status !== "CONFIRMED") {
      info(ctx, "Der Nachtrag ist nicht bestätigt.");
      return "NOT_APPLICABLE";
    }
    let summary = "";
    const applied = await step(
      ctx,
      "apply",
      async () => {
        const existing = await db.orderItem.findUnique({ where: { sourceChangeRequestId: change.id } });
        return existing ? "Der Nachtrag ist bereits im Auftrag – es entstünde keine zweite Position." : `Würde Nachtrag ${change.number} als Leistungsposition übernehmen, eine Aufgabe anlegen${change.scheduleImpactDays ? `, die Termine um ${change.scheduleImpactDays} Werktage verschieben` : ""} und die Position abrechenbar stellen.`;
      },
      async () => {
        const result = await applyChangeRequest(change.id, ctx.actor);
        summary = result.applied ? `Nachtrag ${change.number} übernommen: Position „${result.orderItem.title}“, Aufgabe angelegt, ${formatMoney(result.orderItem.netCents)} netto abrechenbar.` : `Nachtrag ${change.number} war bereits übernommen.`;
        return summary;
      },
    );
    await step(
      ctx,
      "notify",
      async () => `Würde ${(await ctx.recipients(change.orderId)).length} Person(en) informieren.`,
      async () => {
        const ids = await ctx.recipients(change.orderId);
        await notifyMany(ids, { type: "SYSTEM", title: `Nachtrag ${change.number} bestätigt`, body: applied ? summary : "Bitte von Hand in den Auftrag übernehmen.", link: `/auftraege/${change.orderId}/umfang#nachtrag-${change.id}` });
        return `${ids.length} Person(en) informiert.`;
      },
    );
    return "DONE";
  },

  async contingent_low(ctx) {
    const period = await db.contractPeriod.findUnique({ where: { id: ctx.payload.entityId }, include: { contract: { include: { company: { select: { name: true } } } } } });
    if (!period) {
      info(ctx, "Der Zeitraum wurde nicht gefunden.");
      return "NOT_APPLICABLE";
    }
    const usage = await periodUsage(db, period.id, new Date());
    const threshold = Number(ctx.conditions.thresholdPct ?? 80);
    if (usage.usedPct === null || (usage.usedPct < threshold && !usage.overrunExpected)) {
      info(ctx, usage.usedPct === null ? "Für diesen Vertrag ist kein Kontingent vereinbart." : `Verbrauch ${usage.usedPct} % – unter der Schwelle von ${threshold} %.`);
      return "NOT_APPLICABLE";
    }
    const contract = period.contract;
    const text = `${contract.company.name}, ${formatMonth(period.periodStart)}: ${usage.usedPct} % des Kontingents verbraucht${usage.overrunExpected ? " – Überschreitung absehbar" : ""}.`;
    await step(
      ctx,
      "notify",
      async () => `Würde ${(await ctx.recipients(contract.orderId, [contract.responsibleUserId])).length} Person(en) informieren: ${text}`,
      async () => {
        const ids = await ctx.recipients(contract.orderId, [contract.responsibleUserId]);
        await notifyMany(ids, { type: "SYSTEM", title: `Kontingent fast erschöpft: ${contract.title}`, body: text, link: `/auftraege/${contract.orderId}/betreuung` });
        return `${ids.length} Person(en) informiert.`;
      },
    );
    await step(
      ctx,
      "inform_client",
      () => "Würde die Kontakte mit Budgetfreigabe bitten, sich zu zusätzlichem Budget zu äußern.",
      async () => {
        const contacts = await db.orderContact.findMany({ where: { orderId: contract.orderId, portalAccess: true, canApproveBudget: true, contact: { archivedAt: null, email: { not: null } } }, include: { contact: true } });
        if (contacts.length === 0) throw new StepWarning("Kein Kontakt darf Zusatzbudget freigeben – es ging keine Nachricht hinaus.");
        for (const { contact } of contacts) {
          await queueMail({
            to: contact.email!,
            toName: `${contact.firstName} ${contact.lastName}`,
            templateKey: "contingent.low",
            subject: "Ihr Kontingent für {monat} ist fast aufgebraucht",
            body: "Guten Tag,\n\ndas vereinbarte Kontingent für „{vertrag}“ ist im {monat} zu {prozent} % verbraucht. Damit nichts liegen bleibt, können Sie im Kundenportal zusätzliches Budget freigeben oder Aufgaben in den nächsten Monat legen:\n{link}",
            vars: { vertrag: contract.title, monat: formatMonth(period.periodStart), prozent: usage.usedPct, link: `${APP_URL()}/portal/auftraege/${contract.orderId}/betreuung` },
            dedupeKey: `contingent.low:${period.id}:${contact.id}`,
            relatedType: "ContractPeriod",
            relatedId: period.id,
            companyId: contract.companyId,
            orderId: contract.orderId,
            respectQuietHours: ctx.rule.respectQuietHours,
          });
        }
        return `${contacts.length} Kontakt(e) um Abstimmung gebeten.`;
      },
    );
    return "DONE";
  },

  async new_care_month(ctx) {
    const contract = await db.contract.findUnique({ where: { id: ctx.payload.entityId }, include: { company: { select: { name: true } } } });
    if (!contract) {
      info(ctx, "Der Vertrag wurde nicht gefunden.");
      return "NOT_APPLICABLE";
    }
    const periodStart = startOfMonth(parseDay(String(ctx.payload.data?.periodStart ?? "")) ?? today());
    let periodId: string | null = null;
    let skipped: string | null = null;
    await step(
      ctx,
      "ensure_period",
      async () => {
        const existing = await db.contractPeriod.findUnique({ where: { contractId_periodStart: { contractId: contract.id, periodStart } } });
        return existing ? `${formatMonth(periodStart)} ist bereits angelegt – es entstünde nichts doppelt.` : `Würde für ${contract.company.name} den Monat ${formatMonth(periodStart)} anlegen: wiederkehrende Aufgaben, Kontingent, Berichtszeitraum.`;
      },
      async () => {
        const result = await ensurePeriod(contract.id, periodStart);
        if (result.skipped || !result.period) {
          skipped = result.skipped ?? "Kein Zeitraum angelegt.";
          return skipped;
        }
        periodId = result.period.id;
        const tasks = await db.task.count({ where: { contractPeriodId: result.period.id } });
        return result.created ? `${formatMonth(periodStart)} angelegt: ${tasks} Aufgabe(n), Kontingent und Berichtszeitraum.` : `${formatMonth(periodStart)} war bereits angelegt (${tasks} Aufgaben).`;
      },
    );
    if (skipped) return "NOT_APPLICABLE";
    await step(
      ctx,
      "invoice_draft",
      () => "Würde für den Monat einen Rechnungsentwurf vorbereiten. Ausgestellt wird er erst durch eine Person.",
      async () => {
        if (!periodId) return "Ohne Zeitraum kein Entwurf.";
        const period = await db.contractPeriod.findUnique({ where: { id: periodId }, include: { billableItem: { include: { invoiceLines: { include: { invoice: { select: { status: true } } } } } } } });
        const billable = period?.billableItem;
        if (!billable) return "Für diesen Monat gibt es keine abrechenbare Position.";
        if (billable.invoiceLines.some((l) => l.invoice.status !== "CANCELLED")) return "Für diesen Monat gibt es bereits einen Entwurf oder eine Rechnung.";
        if (billable.status !== "READY") return "Der Monat wird nachträglich berechnet – der Entwurf entsteht nach Monatsende.";
        const draft = await createInvoiceDraft({ billableIds: [billable.id] }, ctx.actor);
        return `Rechnungsentwurf über ${formatMoney(draft.netCents)} netto vorbereitet. Nicht ausgestellt.`;
      },
    );
    await step(
      ctx,
      "notify",
      async () => `Würde ${(await ctx.recipients(contract.orderId, [contract.responsibleUserId])).length} Person(en) informieren.`,
      async () => {
        const ids = await ctx.recipients(contract.orderId, [contract.responsibleUserId]);
        await notifyMany(ids, { type: "SYSTEM", title: `Neuer Betreuungsmonat: ${contract.title}`, body: `${contract.company.name}, ${formatMonth(periodStart)}`, link: `/auftraege/${contract.orderId}/betreuung`, groupKey: `period:${isoDay(periodStart)}`, groupTitle: `{n} Betreuungsmonate für ${formatMonth(periodStart)} angelegt` });
        return `${ids.length} Person(en) informiert.`;
      },
    );
    return "DONE";
  },

  async project_finished(ctx) {
    const orderId = ctx.payload.entityId;
    const order = await db.order.findUnique({ where: { id: orderId }, include: { company: { select: { name: true } }, items: { select: { domain: true, billing: true, costKind: true, status: true } }, accessGrants: { where: { status: "ACTIVE" }, select: { id: true } } } });
    // Bei Aufträgen mit laufender Betreuung endet nur der Projektteil; der Auftrag bleibt offen.
    const projectItems = order?.items.filter((i) => i.billing === "ONE_TIME" && i.costKind === "FEE") ?? [];
    const projectPartDone = ctx.payload.data?.scope === "PROJECT_PART" && projectItems.length > 0 && projectItems.every((i) => i.status === "ACCEPTED" || i.status === "CANCELLED");
    if (!order || (order.status !== "COMPLETED" && !projectPartDone)) {
      info(ctx, "Der Auftrag ist nicht abgeschlossen.");
      return "NOT_APPLICABLE";
    }
    const holidays = new Set((await db.holiday.findMany({ select: { date: true } })).map((h) => isoDay(h.date)));
    const wanted: { key: string; title: string; days: number }[] = [{ key: "uebergabe", title: "Übergabe an den Kunden dokumentieren", days: 3 }];
    if (order.accessGrants.length) wanted.push({ key: "zugaenge", title: "Zugänge prüfen und nicht mehr benötigte entziehen", days: 5 });
    if (order.items.some((i) => i.domain === "WEBSITE")) wanted.push({ key: "wartung", title: "Wartung und Betreuung nach dem Launch klären", days: 5 });
    await step(
      ctx,
      "handover_tasks",
      () => `Würde ${wanted.length} Übergabeaufgabe(n) anlegen: ${wanted.map((w) => w.title).join("; ")}.`,
      async () => {
        let created = 0;
        for (const w of wanted) {
          const existing = await db.task.findFirst({ where: { orderId, sourceType: "RULE_PROJECT_FINISHED", templateKey: w.key } });
          if (existing) continue;
          await db.task.create({ data: { orderId, title: w.title, assigneeId: order.leadUserId, dueDate: addBusinessDays(today(), w.days, holidays), templateKey: w.key, sourceType: "RULE_PROJECT_FINISHED", sourceId: orderId, sortOrder: 900 + created } });
          created++;
        }
        return created ? `${created} Übergabeaufgabe(n) angelegt.` : "Die Übergabeaufgaben waren bereits angelegt.";
      },
    );
    await step(
      ctx,
      "feedback",
      () => "Würde die Ansprechpartner des Auftrags um eine kurze Rückmeldung bitten.",
      async () => {
        const contacts = await db.orderContact.findMany({ where: { orderId, portalAccess: true, contact: { archivedAt: null, email: { not: null } } }, include: { contact: true }, orderBy: { canApprove: "desc" }, take: 2 });
        if (contacts.length === 0) throw new StepWarning("Kein Kontakt mit E-Mail-Adresse – es ging keine Bitte um Rückmeldung hinaus.");
        // Wer die Bitte um Rückmeldung im Portalkonto abbestellt hat, erhält sie nicht.
        const wanted = await contactsWanting(contacts.map((c) => c.contactId), "feedback");
        for (const { contact } of contacts) {
          if (!wanted.has(contact.id)) continue;
          await queueMail({
            to: contact.email!,
            toName: `${contact.firstName} ${contact.lastName}`,
            templateKey: "order.feedback",
            subject: "„{auftrag}“ ist abgeschlossen – wie war die Zusammenarbeit?",
            body: "Guten Tag,\n\n„{auftrag}“ ist abgeschlossen. Alle Dateien und Zugangshinweise finden Sie weiterhin im Kundenportal:\n{link}\n\nWas lief gut, was sollten wir beim nächsten Mal anders machen? Eine kurze Antwort auf diese Nachricht genügt.",
            vars: { auftrag: order.title, link: `${APP_URL()}/portal/auftraege/${orderId}` },
            dedupeKey: `order.feedback:${orderId}:${contact.id}`,
            relatedType: "Order",
            relatedId: orderId,
            companyId: order.companyId,
            orderId,
            respectQuietHours: ctx.rule.respectQuietHours,
          });
        }
        return `${wanted.size} Kontakt(e) um Rückmeldung gebeten.`;
      },
    );
    await step(
      ctx,
      "follow_up",
      () => `Würde eine Wiedervorlage in ${ctx.conditions.followUpAfterDays} Tagen anlegen: Folgeauftrag ansprechen.`,
      async () => {
        const existing = await db.activity.findFirst({ where: { orderId, type: "COMMITMENT", title: { startsWith: "Folgeauftrag ansprechen" } } });
        if (existing) return "Die Wiedervorlage war bereits angelegt.";
        const dueDate = addDays(today(), Number(ctx.conditions.followUpAfterDays ?? 30));
        await logActivity({ type: "COMMITMENT", title: `Folgeauftrag ansprechen: ${order.company.name}`, body: `„${order.title}“ wurde am ${formatDay(order.completedAt ?? today())} abgeschlossen.`, orderId, companyId: order.companyId, authorLabel: ctx.actor.label, dueDate, ownerUserId: order.leadUserId, linkUrl: `/kunden/${order.companyId}`, linkLabel: "Kundenakte öffnen" });
        return `Wiedervorlage für den ${formatDay(dueDate)} angelegt.`;
      },
    );
    return "DONE";
  },
};

// ───────────────────────── Ausführung ─────────────────────────

function dedupeKeyFor(trigger: string, payload: EventPayload): string {
  const extra = payload.data?.dedupe;
  return `${trigger}:${payload.entityId}${typeof extra === "string" && extra ? `:${extra}` : ""}`;
}

function contextFor(rule: AutomationRule, def: RuleDefinition, payload: EventPayload, test: boolean, done: Set<string>, log: RunLogEntry[]): RunContext {
  const tokens = ruleRecipients(rule, def);
  return {
    rule,
    def,
    payload,
    conditions: ruleConditions(rule, def),
    test,
    log,
    done,
    actor: { userId: payload.actorUserId ?? null, label: `Regel „${rule.name}“` },
    recipients: (orderId, extra) => resolveRecipients(tokens, orderId, extra),
  };
}

async function execute(run: AutomationRun, rule: AutomationRule, def: RuleDefinition, payload: EventPayload, opts: { test: boolean; previousLog?: RunLogEntry[] }) {
  const previous = opts.previousLog ?? [];
  const done = new Set(previous.filter((e) => e.status === "OK").map((e) => e.step));
  const log: RunLogEntry[] = [...previous];
  if (previous.length) log.push({ at: new Date().toISOString(), step: "retry", label: "Wiederholung", status: "INFO", detail: `Versuch ${run.attempts}. Bereits erledigte Schritte werden nicht noch einmal ausgeführt.` });
  const ctx = contextFor(rule, def, payload, opts.test, done, log);
  try {
    const outcome = await EXECUTORS[def.key](ctx);
    const status = opts.test ? "TEST" : outcome === "NOT_APPLICABLE" ? "NOT_APPLICABLE" : "SUCCESS";
    const updated = await db.automationRun.update({ where: { id: run.id }, data: { status, log: log as unknown as Prisma.InputJsonValue, error: null, finishedAt: new Date() } });
    if (!opts.test) await db.automationRule.update({ where: { id: rule.id }, data: { lastRunAt: new Date() } });
    return updated;
  } catch (error) {
    const message = safeMessage(error);
    const updated = await db.automationRun.update({ where: { id: run.id }, data: { status: "FAILED", log: log as unknown as Prisma.InputJsonValue, error: message, finishedAt: new Date() } });
    if (!opts.test && run.attempts === 1) {
      const owners = await db.user.findMany({ where: { active: true, role: "OWNER" }, select: { id: true } });
      await notifyMany(owners.map((o) => o.id), { type: "SYSTEM", title: `Regel „${rule.name}“ ist fehlgeschlagen`, body: message.slice(0, 160), link: `/einstellungen/automationen/${rule.key}`, groupKey: `rule-failed:${rule.key}`, groupTitle: `Regel „${rule.name}“: {n} fehlgeschlagene Läufe` });
    }
    return updated;
  }
}

/**
 * Verarbeitet ein Ereignis mit allen Regeln dieses Auslösers. Je Regel und Vorgang entsteht
 * genau ein Lauf – ein zweites, gleiches Ereignis ändert nichts.
 */
export async function handleEvent(name: EventName, payload: EventPayload): Promise<AutomationRun[]> {
  const rules = await db.automationRule.findMany({ where: { trigger: name } });
  const runs: AutomationRun[] = [];
  for (const rule of rules) {
    const def = ruleDefinition(rule.key);
    if (!def) continue;
    const dedupeKey = dedupeKeyFor(name, payload);
    let run: AutomationRun;
    try {
      run = await db.automationRun.create({
        data: {
          ruleId: rule.id,
          dedupeKey,
          trigger: name,
          status: rule.enabled ? "RUNNING" : "SKIPPED",
          payload: payload as unknown as Prisma.InputJsonValue,
          orderId: payload.orderId ?? null,
          log: rule.enabled ? [] : [{ at: new Date().toISOString(), step: "info", label: "Hinweis", status: "INFO", detail: `Die Regel ist pausiert. ${def.pausedHint}` }],
          finishedAt: rule.enabled ? null : new Date(),
        },
      });
    } catch (error) {
      if ((error as { code?: string }).code === "P2002") continue; // dieser Vorgang wurde bereits verarbeitet
      throw error;
    }
    if (!rule.enabled) {
      runs.push(run);
      continue;
    }
    runs.push(await execute(run, rule, def, payload, { test: false }));
  }
  return runs;
}

/** Wiederholt einen fehlgeschlagenen oder während einer Pause übersprungenen Lauf. */
export async function retryRun(runId: string): Promise<AutomationRun> {
  const claimed = await db.automationRun.updateMany({ where: { id: runId, status: { in: ["FAILED", "SKIPPED"] }, isTest: false }, data: { status: "RUNNING", attempts: { increment: 1 }, finishedAt: null } });
  if (claimed.count === 0) throw new ActionError("Dieser Lauf kann nicht wiederholt werden – er läuft gerade oder ist bereits abgeschlossen.");
  const run = await db.automationRun.findUnique({ where: { id: runId }, include: { rule: true } });
  if (!run) throw new ActionError("Der Lauf wurde nicht gefunden.");
  const def = ruleDefinition(run.rule.key);
  if (!def) throw new ActionError("Zu diesem Lauf gibt es keine Regel mehr.");
  return execute(run, run.rule, def, run.payload as unknown as EventPayload, { test: false, previousLog: parseRunLog(run.log) });
}

/** Wiederholt fehlgeschlagene Läufe mit wachsendem Abstand, höchstens drei Versuche. */
export async function retryFailedRuns(now: Date): Promise<number> {
  const failed = await db.automationRun.findMany({ where: { status: "FAILED", isTest: false, attempts: { lt: 3 } }, orderBy: { startedAt: "asc" }, take: 20 });
  let count = 0;
  for (const run of failed) {
    const waitMinutes = run.attempts * 10;
    if (run.finishedAt && now.getTime() - run.finishedAt.getTime() < waitMinutes * 60_000) continue;
    try {
      await retryRun(run.id);
      count++;
    } catch {
      // parallel bereits übernommen
    }
  }
  return count;
}

/** Sucht einen passenden echten Vorgang für den Probelauf. */
async function samplePayload(def: RuleDefinition, orderId?: string | null): Promise<EventPayload | null> {
  if (orderId) return samplePayloadForOrder(def, orderId);
  switch (def.key) {
    case "quote_accepted": {
      const v = await db.quoteVersion.findFirst({ where: { status: "ACCEPTED" }, orderBy: { acceptedAt: "desc" } });
      return v ? { entityType: "QuoteVersion", entityId: v.id } : null;
    }
    case "material_incomplete": {
      const m = await db.materialRequest.findFirst({ where: { status: { in: ["REQUESTED", "REPLACEMENT_REQUESTED", "UNSUITABLE"] }, order: { status: { in: ["PREPARING", "ACTIVE"] } } }, orderBy: { requestedAt: "asc" } });
      return m ? { entityType: "Order", entityId: m.orderId, orderId: m.orderId } : null;
    }
    case "query_answered": {
      const q = await db.query.findFirst({ where: { status: { in: ["ANSWERED", "CLOSED"] } }, orderBy: { answeredAt: "desc" } });
      return q ? { entityType: "Query", entityId: q.id, orderId: q.orderId } : null;
    }
    case "result_approved": {
      const i = await db.approvalItem.findFirst({ where: { decision: { not: "PENDING" } }, orderBy: { decidedAt: "desc" }, include: { approvalRequest: true } });
      return i ? { entityType: "ApprovalItem", entityId: i.id, orderId: i.approvalRequest.orderId } : null;
    }
    case "change_confirmed": {
      const c = await db.changeRequest.findFirst({ where: { status: "CONFIRMED" }, orderBy: { confirmedAt: "desc" } });
      return c ? { entityType: "ChangeRequest", entityId: c.id, orderId: c.orderId } : null;
    }
    case "contingent_low": {
      const p = await db.contractPeriod.findFirst({ where: { includedMinutes: { not: null } }, orderBy: { periodStart: "desc" }, include: { contract: true } });
      return p ? { entityType: "ContractPeriod", entityId: p.id, orderId: p.contract.orderId } : null;
    }
    case "new_care_month": {
      const c = await db.contract.findFirst({ where: { status: "ACTIVE" }, orderBy: { startDate: "asc" } });
      return c ? { entityType: "Contract", entityId: c.id, orderId: c.orderId, data: { periodStart: isoDay(startOfMonth(today())) } } : null;
    }
    case "project_finished": {
      const o = await db.order.findFirst({ where: { status: "COMPLETED" }, orderBy: { completedAt: "desc" } });
      return o ? { entityType: "Order", entityId: o.id, orderId: o.id } : null;
    }
  }
  return null;
}

/** Wie samplePayload, aber am gewählten Auftrag: der jüngste passende Vorgang dieses Auftrags. */
async function samplePayloadForOrder(def: RuleDefinition, orderId: string): Promise<EventPayload | null> {
  const order = await db.order.findUnique({ where: { id: orderId }, select: { id: true, companyId: true, quoteVersionId: true } });
  if (!order) return null;
  const base = { orderId: order.id, companyId: order.companyId };
  switch (def.key) {
    case "quote_accepted":
      return order.quoteVersionId ? { entityType: "QuoteVersion", entityId: order.quoteVersionId, ...base } : null;
    case "material_incomplete":
    case "project_finished":
      return { entityType: "Order", entityId: order.id, ...base };
    case "query_answered": {
      const q = await db.query.findFirst({ where: { orderId, status: { in: ["ANSWERED", "CLOSED"] } }, orderBy: { answeredAt: "desc" } });
      return q ? { entityType: "Query", entityId: q.id, ...base } : null;
    }
    case "result_approved": {
      const i = await db.approvalItem.findFirst({ where: { decision: { not: "PENDING" }, approvalRequest: { orderId } }, orderBy: { decidedAt: "desc" } });
      return i ? { entityType: "ApprovalItem", entityId: i.id, ...base } : null;
    }
    case "change_confirmed": {
      const c = await db.changeRequest.findFirst({ where: { orderId, status: "CONFIRMED" }, orderBy: { confirmedAt: "desc" } });
      return c ? { entityType: "ChangeRequest", entityId: c.id, ...base } : null;
    }
    case "contingent_low": {
      const p = await db.contractPeriod.findFirst({ where: { includedMinutes: { not: null }, contract: { orderId } }, orderBy: { periodStart: "desc" } });
      return p ? { entityType: "ContractPeriod", entityId: p.id, ...base } : null;
    }
    case "new_care_month": {
      const c = await db.contract.findFirst({ where: { orderId, status: "ACTIVE" }, orderBy: { startDate: "asc" } });
      return c ? { entityType: "Contract", entityId: c.id, ...base, data: { periodStart: isoDay(startOfMonth(today())) } } : null;
    }
  }
  return null;
}

/**
 * Probelauf: beschreibt an einem echten Vorgang, was die Regel tun würde – ohne etwas zu
 * ändern, zu versenden oder anzulegen.
 */
export async function testRule(ruleKey: string, orderId?: string | null): Promise<AutomationRun> {
  const rule = await db.automationRule.findUnique({ where: { key: ruleKey } });
  const def = ruleDefinition(ruleKey);
  if (!rule || !def) throw new ActionError("Die Regel wurde nicht gefunden.");
  const payload = await samplePayload(def, orderId);
  const run = await db.automationRun.create({
    data: { ruleId: rule.id, dedupeKey: `test:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`, trigger: rule.trigger, status: "RUNNING", isTest: true, payload: (payload ?? {}) as unknown as Prisma.InputJsonValue, orderId: payload?.orderId ?? orderId ?? null },
  });
  if (!payload) {
    return db.automationRun.update({
      where: { id: run.id },
      data: { status: "TEST", finishedAt: new Date(), log: [{ at: new Date().toISOString(), step: "info", label: "Hinweis", status: "INFO", detail: orderId ? `In diesem Auftrag gibt es keinen Vorgang zum Auslöser „${EVENT_LABELS[def.trigger]}“. Wählen Sie einen anderen Auftrag oder „passenden Vorgang suchen“.` : `In den Daten gibt es noch keinen Vorgang zum Auslöser „${EVENT_LABELS[def.trigger]}“. Der Probelauf braucht einen echten Vorgang als Beispiel.` }] },
    });
  }
  return execute(run, rule, def, payload, { test: true });
}

export interface RulePatch {
  name?: string;
  enabled?: boolean;
  respectQuietHours?: boolean;
  conditions?: Record<string, number | boolean>;
  steps?: Record<string, boolean>;
  recipients?: RecipientToken[];
}

export async function updateRule(ruleKey: string, patch: RulePatch, userId: string) {
  const rule = await db.automationRule.findUnique({ where: { key: ruleKey } });
  const def = ruleDefinition(ruleKey);
  if (!rule || !def) throw new ActionError("Die Regel wurde nicht gefunden.");
  const conditions = ruleConditions(rule, def);
  if (patch.conditions) {
    for (const field of def.conditionFields) {
      const value = patch.conditions[field.key];
      if (value === undefined) continue;
      if (field.type === "number") {
        const n = Number(value);
        if (!Number.isFinite(n) || (field.min !== undefined && n < field.min) || (field.max !== undefined && n > field.max)) {
          throw new ActionError(`„${field.label}“ muss zwischen ${field.min ?? 0} und ${field.max ?? "∞"} liegen.`, { [`condition-${field.key}`]: `Zwischen ${field.min ?? 0} und ${field.max ?? "∞"}.` });
        }
        conditions[field.key] = Math.round(n);
      } else conditions[field.key] = value === true;
    }
  }
  const steps = ruleSteps(rule, def).map((s) => ({ key: s.key, enabled: patch.steps && patch.steps[s.key] !== undefined ? patch.steps[s.key] : s.enabled }));
  const updated = await db.automationRule.update({
    where: { id: rule.id },
    data: {
      ...(patch.name !== undefined && patch.name.trim() ? { name: patch.name.trim() } : {}),
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      ...(patch.respectQuietHours !== undefined ? { respectQuietHours: patch.respectQuietHours } : {}),
      conditions,
      actions: steps,
      ...(patch.recipients ? { recipients: patch.recipients } : {}),
      updatedById: userId,
    },
  });
  const view = (r: AutomationRule) => ({ aktiv: r.enabled, ruhezeiten: r.respectQuietHours, bedingungen: ruleConditions(r, def), schritte: ruleSteps(r, def).filter((s) => s.enabled).map((s) => s.label), empfaenger: ruleRecipients(r, def).map((t) => RECIPIENT_LABELS[t]) });
  const before = view(rule);
  const after = view(updated);
  if (JSON.stringify(before) !== JSON.stringify(after)) {
    const what = before.aktiv !== after.aktiv && JSON.stringify({ ...before, aktiv: 0 }) === JSON.stringify({ ...after, aktiv: 0 }) ? (after.aktiv ? "fortgesetzt" : "pausiert") : "geändert";
    const actor = await db.user.findUnique({ where: { id: userId }, select: { name: true } });
    await audit({ actorUserId: actor ? userId : null, actorLabel: actor?.name ?? null, action: `automation.rule_${what === "geändert" ? "changed" : what === "pausiert" ? "paused" : "resumed"}`, entityType: "AutomationRule", entityId: rule.id, summary: `Regel „${updated.name}“ ${what}`, before, after });
  }
  return updated;
}

// ───────────────────────── Zeitgesteuerte Auslöser ─────────────────────────

interface MaterialReminderState {
  open: number;
  titles: string[];
  remind: boolean;
  escalate: boolean;
  reminders: number;
  reason: string;
}

async function materialReminderState(orderId: string, conditions: Record<string, number | boolean>, ruleId: string): Promise<MaterialReminderState> {
  const open = await db.materialRequest.findMany({ where: { orderId, required: true, status: { in: ["REQUESTED", "REPLACEMENT_REQUESTED", "UNSUITABLE"] } }, orderBy: { requestedAt: "asc" } });
  const titles = open.map((m) => m.title);
  if (open.length === 0) return { open: 0, titles, remind: false, escalate: false, reminders: 0, reason: "Kein Material offen." };
  const now = new Date();
  const dayMs = 86_400_000;
  const first = Number(conditions.firstAfterDays ?? 3);
  const repeat = Number(conditions.repeatEveryDays ?? 4);
  const max = Number(conditions.maxReminders ?? 3);
  const lead = Number(conditions.leadDays ?? 7);
  // Erinnert wird erst, wenn etwas davon bald gebraucht wird – nicht Wochen im Voraus.
  const due = open.filter((m) => m.status !== "REQUESTED" || !m.neededBy || m.neededBy.getTime() - now.getTime() <= lead * dayMs);
  if (due.length === 0) return { open: open.length, titles, remind: false, escalate: false, reminders: 0, reason: `Nichts davon wird in den nächsten ${lead} Tagen gebraucht.` };
  const previous = await db.automationRun.findMany({ where: { ruleId, orderId, isTest: false, status: "SUCCESS" }, select: { log: true } });
  const reminders = previous.filter((r) => parseRunLog(r.log).some((e) => e.step === "remind" && e.status === "OK")).length;
  const escalated = previous.some((r) => parseRunLog(r.log).some((e) => e.step === "escalate" && e.status === "OK"));
  const oldestDays = Math.floor((now.getTime() - due[0].requestedAt.getTime()) / dayMs);
  const lastReminded = open.reduce<Date | null>((max2, m) => (m.lastRemindedAt && (!max2 || m.lastRemindedAt > max2) ? m.lastRemindedAt : max2), null);
  const sinceLast = lastReminded ? Math.floor((now.getTime() - lastReminded.getTime()) / dayMs) : null;
  if (reminders >= max) {
    const waited = sinceLast === null || sinceLast >= repeat;
    return { open: open.length, titles, remind: false, escalate: !escalated && waited, reminders, reason: `Es wurde bereits ${reminders}-mal erinnert.` };
  }
  if (oldestDays < first) return { open: open.length, titles, remind: false, escalate: false, reminders, reason: `Die Anfrage ist erst ${oldestDays} Tage alt (Erinnerung ab ${first} Tagen).` };
  if (sinceLast !== null && sinceLast < repeat) return { open: open.length, titles, remind: false, escalate: false, reminders, reason: `Die letzte Erinnerung liegt erst ${sinceLast} Tage zurück.` };
  return { open: open.length, titles, remind: true, escalate: false, reminders, reason: "" };
}

/**
 * Löst die zeitabhängigen Ereignisse aus: fällige Materialerinnerungen, Kontingentprüfung und
 * neue Betreuungsmonate. Mehrfaches und paralleles Ausführen erzeugt nichts doppelt.
 */
export async function runScheduledTriggers(now: Date): Promise<{ materialReminders: number; periods: number; contingents: number; retried: number }> {
  const agency = await loadAgency();
  const day = today(agency.timezone, now);
  let materialReminders = 0;
  const materialRule = await db.automationRule.findUnique({ where: { key: "material_incomplete" } });
  const materialDef = ruleDefinition("material_incomplete")!;
  // An Wochenenden und Feiertagen erinnert die Regel nicht – sie holt es am nächsten Werktag nach.
  const restDay = (agency.quietHours.weekends && isWeekend(day)) || (agency.quietHours.holidays && (await db.holiday.count({ where: { date: day } })) > 0);
  if (materialRule && !(materialRule.respectQuietHours && restDay)) {
    const orders = await db.order.findMany({ where: { status: { in: ["PREPARING", "ACTIVE"] }, materialRequests: { some: { required: true, status: { in: ["REQUESTED", "REPLACEMENT_REQUESTED", "UNSUITABLE"] } } } }, select: { id: true, companyId: true } });
    for (const order of orders) {
      const state = await materialReminderState(order.id, ruleConditions(materialRule, materialDef), materialRule.id);
      if (!state.remind && !state.escalate) continue;
      const { emitEvent } = await import("@/server/events");
      await emitEvent("material.reminder_due", { entityType: "Order", entityId: order.id, orderId: order.id, companyId: order.companyId, data: { dedupe: isoDay(day) } });
      materialReminders++;
    }
  }

  let periods = 0;
  const periodStart = startOfMonth(day);
  const contracts = await db.contract.findMany({ where: { status: "ACTIVE", startDate: { lte: day } }, select: { id: true, orderId: true, companyId: true, periods: { where: { periodStart }, select: { id: true } } } });
  for (const contract of contracts) {
    if (contract.periods.length) continue;
    const { emitEvent } = await import("@/server/events");
    await emitEvent("contract.period_due", { entityType: "Contract", entityId: contract.id, orderId: contract.orderId, companyId: contract.companyId, data: { periodStart: isoDay(periodStart), dedupe: isoDay(periodStart) } });
    periods++;
  }

  let contingents = 0;
  const openPeriods = await db.contractPeriod.findMany({ where: { status: "OPEN", includedMinutes: { not: null }, periodStart: { lte: day }, periodEnd: { gte: day } }, select: { id: true } });
  for (const period of openPeriods) {
    await checkContingent(period.id, now);
    contingents++;
  }
  const retried = await retryFailedRuns(now);
  return { materialReminders, periods, contingents, retried };
}
