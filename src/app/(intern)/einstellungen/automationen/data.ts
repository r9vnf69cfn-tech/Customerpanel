import { cache } from "react";
import { addDays, formatDay, isoDay, today } from "@/lib/dates";
import { db } from "@/lib/db";
import { getAgency, getHolidaySet } from "@/lib/settings";
import type { Tone } from "@/components/ui/page";
import { conditionText, RECIPIENT_LABELS, ruleConditions, ruleDefinition, ruleRecipients, ruleSteps, type RuleDefinition } from "@/server/automation";
import { EVENT_LABELS } from "@/server/events";
import { nextAllowedSendTime } from "@/server/mail";
import { parseContactPrefs } from "@/server/contact-prefs";
import type { AutomationRule } from "@/generated/prisma/client";

export const RUN_STATUS: Record<string, { label: string; tone: Tone }> = {
  SUCCESS: { label: "ausgeführt", tone: "ok" },
  FAILED: { label: "fehlgeschlagen", tone: "bad" },
  RUNNING: { label: "läuft", tone: "info" },
  SKIPPED: { label: "übersprungen (Regel pausiert)", tone: "open" },
  NOT_APPLICABLE: { label: "nichts zu tun", tone: "neutral" },
  TEST: { label: "Probelauf", tone: "info" },
};

export const STEP_STATUS: Record<string, { label: string; tone: Tone }> = {
  OK: { label: "ausgeführt", tone: "ok" },
  TEST: { label: "würde ausgeführt", tone: "info" },
  OFF: { label: "ausgeschaltet", tone: "open" },
  KEPT: { label: "war bereits erledigt", tone: "neutral" },
  WARN: { label: "nicht möglich", tone: "warn" },
  FAILED: { label: "Fehler", tone: "bad" },
  INFO: { label: "Hinweis", tone: "neutral" },
};

export interface RuleSentence {
  trigger: string;
  condition: string;
  steps: { key: string; label: string; enabled: boolean }[];
  recipients: string[];
}

/** Die Regel als Satz: Auslöser → Bedingung → Aktion → Empfänger. */
export function ruleSentence(rule: AutomationRule, def: RuleDefinition): RuleSentence {
  return {
    trigger: EVENT_LABELS[def.trigger],
    condition: conditionText(def, ruleConditions(rule, def)),
    steps: ruleSteps(rule, def),
    recipients: ruleRecipients(rule, def).map((t) => RECIPIENT_LABELS[t]),
  };
}

/** Alle vorbereiteten Regeln mit Zählern für das Protokoll. */
export const loadRules = cache(async () => {
  const [rules, counts] = await Promise.all([
    db.automationRule.findMany(),
    db.automationRun.groupBy({ by: ["ruleId", "status"], where: { isTest: false }, _count: { _all: true } }),
  ]);
  return rules
    .map((rule) => {
      const def = ruleDefinition(rule.key);
      if (!def) return null;
      const count = (status: string) => counts.find((c) => c.ruleId === rule.id && c.status === status)?._count._all ?? 0;
      return { rule, def, sentence: ruleSentence(rule, def), failed: count("FAILED"), skipped: count("SKIPPED"), done: count("SUCCESS") };
    })
    .filter((r): r is NonNullable<typeof r> => r !== null)
    .sort((a, b) => a.def.name.localeCompare(b.def.name, "de"));
});

/**
 * Was jede Regel beachtet, bevor sie etwas an Kunden sendet oder anlegt: Zeitzone, Ruhezeit,
 * freie Tage – und Absprachen mit einzelnen Kunden.
 */
export const loadConsiderations = cache(async () => {
  const [agency, holidaySet] = await Promise.all([getAgency(), getHolidaySet()]);
  const day = today(agency.timezone);
  const [nextHoliday, contacts, promises, pausedInvoices, pausedContracts] = await Promise.all([
    db.holiday.findFirst({ where: { date: { gte: day } }, orderBy: { date: "asc" } }),
    db.user.findMany({ where: { contactId: { not: null } }, select: { notificationPrefs: true } }),
    db.paymentPromise.count({ where: { status: "OPEN", promisedDate: { gte: day } } }),
    db.invoice.count({ where: { status: { in: ["ISSUED", "PARTIALLY_PAID"] }, OR: [{ remindersPaused: true }, { remindersPausedUntil: { gte: day } }] } }),
    db.contractPause.count({ where: { fromDate: { lte: day }, toDate: { gte: day } } }),
  ]);
  const optedOut = contacts.filter((c) => !parseContactPrefs(c.notificationPrefs).reminders).length;
  const quiet = agency.quietHours;
  return {
    timezone: agency.timezone,
    quietText: quiet.mode === "WORKING_HOURS" ? "nur während der Arbeitszeit" : `kein Versand von ${quiet.from} bis ${quiet.to} Uhr`,
    freeDays: [quiet.weekends ? "arbeitsfreie Tage" : null, quiet.holidays ? "Feiertage" : null].filter(Boolean).join(" und "),
    nextSend: nextAllowedSendTime(new Date(), agency, holidaySet),
    nextHoliday: nextHoliday ? `${nextHoliday.name} am ${formatDay(nextHoliday.date)}` : null,
    holidaysAhead: [...holidaySet].filter((d) => d >= isoDay(day) && d <= isoDay(addDays(day, 90))).length,
    optedOut,
    promises,
    pausedInvoices,
    pausedContracts,
  };
});
