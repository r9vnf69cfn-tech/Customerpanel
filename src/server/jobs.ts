import "server-only";
import { randomUUID } from "node:crypto";
import { daysBetween, isWeekend, toDay, today } from "@/lib/dates";
import { db } from "@/lib/db";
import { loadAgency } from "@/lib/settings";
import { ruleDefinition, ruleSteps, runScheduledTriggers } from "@/server/automation";
import { dueReminders, refreshDueBillables } from "@/server/billing";
import { remindApproval } from "@/server/approvals";
import { closeEndedPeriods, runMonthly } from "@/server/contracts";
import { creativeSupplyAlerts } from "@/server/creatives";
import { INTEGRATION_KEYS, redact, syncDueAdsAccounts, type AdsClient, type AdsKey, type SchedulerStep } from "@/server/integrations";
import { deliverPending } from "@/server/mail";
import { notifyMany } from "@/server/notify";
import { parseTemplate } from "@/server/template-types";
import { ActionError } from "@/lib/action";
import type { Prisma } from "@/generated/prisma/client";

// Zeitgeber.
//
// Ein Aufruf (`runTick`) erledigt alles, was von der Uhr abhängt: zeitgesteuerte Regeln und
// Wiederholungen fehlgeschlagener Läufe, den Monatslauf der Betreuung, fällige abrechenbare
// Positionen, den Hinweis auf fällige Zahlungserinnerungen, den E-Mail-Versand und den Abruf
// verbundener Werbekonten. Jeder dieser Aufträge darf beliebig oft laufen. Eine Sperre in der
// Datenbank sorgt dafür, dass zwei gleichzeitige Aufrufe nicht dieselbe Arbeit beginnen.
//
// Der Zeitgeber stellt keine Rechnung aus, versendet keine Mahnung von sich aus und ändert weder
// Preise noch Budgets – er bereitet vor und weist hin.

const LOCK_TTL_MS = 10 * 60 * 1000;

/** Nimmt die Sperre, wenn sie frei oder abgelaufen ist. */
export async function acquireJobLock(key: string, owner: string, ttlMs: number = LOCK_TTL_MS): Promise<boolean> {
  const now = new Date();
  const data = { lockedAt: now, lockedBy: owner, expiresAt: new Date(now.getTime() + ttlMs) };
  try {
    await db.jobLock.create({ data: { key, ...data } });
    return true;
  } catch (error) {
    if ((error as { code?: string }).code !== "P2002") throw error;
  }
  // Belegt: nur übernehmen, wenn der vorige Lauf seine Frist überschritten hat (abgestürzt).
  const taken = await db.jobLock.updateMany({ where: { key, expiresAt: { lt: now } }, data });
  return taken.count === 1;
}

export async function releaseJobLock(key: string, owner: string): Promise<void> {
  await db.jobLock.deleteMany({ where: { key, lockedBy: owner } });
}

export interface TickResult {
  /** false: Ein anderer Lauf war aktiv; dieser Aufruf hat nichts getan. */
  ran: boolean;
  ok: boolean;
  startedAt: string;
  finishedAt: string;
  steps: SchedulerStep[];
}

export interface TickOptions {
  /** Nur für Tests: Ersatz für den Abruf beim Werbeanbieter. */
  adsClients?: Partial<Record<AdsKey, AdsClient>>;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Führt alle zeitabhängigen Aufträge einmal aus. Parallele Aufrufe: genau einer arbeitet. */
export async function runTick(now: Date = new Date(), opts: TickOptions = {}): Promise<TickResult> {
  const owner = randomUUID();
  const startedAt = new Date();
  if (!(await acquireJobLock("tick", owner))) {
    return { ran: false, ok: true, startedAt: startedAt.toISOString(), finishedAt: new Date().toISOString(), steps: [] };
  }
  const steps: SchedulerStep[] = [];
  const run = async (key: string, label: string, job: () => Promise<string>) => {
    try {
      steps.push({ key, label, ok: true, detail: await job() });
    } catch (error) {
      console.error(`[Zeitgeber] ${label} fehlgeschlagen:`, redact(error instanceof Error ? error.message : String(error)));
      steps.push({ key, label, ok: false, detail: redact(error instanceof Error ? error.message : String(error)) });
    }
  };
  try {
    const agency = await loadAgency();
    const day = today(agency.timezone, now);
    const previous = await db.integration.findUnique({ where: { key: INTEGRATION_KEYS.scheduler } });
    const state = (previous?.config ?? {}) as { reminderNoticeDay?: string };
    let reminderNoticeDay = state.reminderNoticeDay ?? "";

    await run("rules", "Zeitgesteuerte Regeln", async () => {
      const r = await runScheduledTriggers(now);
      return `${plural(r.materialReminders, "Materialerinnerung", "Materialerinnerungen")} geprüft und ausgelöst, ${plural(r.periods, "Betreuungsmonat", "Betreuungsmonate")} gemeldet, ${plural(r.contingents, "Kontingent", "Kontingente")} geprüft, ${plural(r.retried, "fehlgeschlagener Lauf", "fehlgeschlagene Läufe")} wiederholt.`;
    });

    await run("monthly", "Monatslauf der Betreuung", async () => {
      // Ist die Regel „Neuer Betreuungsmonat“ pausiert, legt auch der Zeitgeber keine Monate an.
      const rule = await db.automationRule.findUnique({ where: { key: "new_care_month" } });
      const def = ruleDefinition("new_care_month");
      const active = !!rule && !!def && rule.enabled && ruleSteps(rule, def).some((s) => s.key === "ensure_period" && s.enabled);
      if (!active) {
        const closed = await closeEndedPeriods(day);
        return `Regel „Neuer Betreuungsmonat“ ist pausiert: keine neuen Monate angelegt. ${plural(closed, "abgelaufener Zeitraum", "abgelaufene Zeiträume")} abgeschlossen.`;
      }
      const r = await runMonthly(day);
      return `${plural(r.created, "Monat", "Monate")} neu angelegt, ${r.existing} bereits vorhanden, ${r.skipped} übersprungen (Pause oder Vertragsende), ${plural(r.closed, "abgelaufener Zeitraum", "abgelaufene Zeiträume")} abgeschlossen.`;
    });

    await run("billables", "Abrechenbare Positionen", async () => {
      const count = await refreshDueBillables(db, day);
      return count ? `${plural(count, "Position", "Positionen")} ist jetzt abrechenbar – es wurde keine Rechnung erstellt.` : "Keine Position ist neu fällig geworden.";
    });

    await run("reminders", "Fällige Zahlungserinnerungen", async () => {
      const due = await dueReminders(db, day);
      if (due.length === 0) return "Keine Zahlungserinnerung ist fällig. Pausierte Rechnungen und Zahlungszusagen sind berücksichtigt.";
      const key = day.toISOString().slice(0, 10);
      if (reminderNoticeDay === key) return `${plural(due.length, "Zahlungserinnerung", "Zahlungserinnerungen")} fällig – die Buchhaltung wurde heute bereits informiert.`;
      const users = await db.user.findMany({ where: { active: true, role: { in: ["OWNER", "ACCOUNTING"] } }, select: { id: true } });
      await notifyMany(users.map((u) => u.id), { type: "SYSTEM", title: `${plural(due.length, "Zahlungserinnerung", "Zahlungserinnerungen")} fällig`, body: due.slice(0, 3).map((d) => `${d.number} (${d.company})`).join(", "), link: "/finanzen/mahnungen", groupKey: `reminders-due:${key}` });
      reminderNoticeDay = key;
      return `${plural(due.length, "Zahlungserinnerung", "Zahlungserinnerungen")} fällig – Buchhaltung informiert. Versendet wird von Hand unter Finanzen → Mahnungen.`;
    });

    await run("approvals", "Erinnerung an offene Freigaben", async () => {
      // Die Frist steht in der Vorlage der Leistung („Erinnerung an offene Freigaben nach … Tagen“).
      if ((agency.quietHours.weekends && isWeekend(day)) || (agency.quietHours.holidays && (await db.holiday.count({ where: { date: day } })) > 0)) return "Wochenende oder Feiertag: Es wird nicht erinnert.";
      const open = await db.approvalRequest.findMany({
        where: { status: "OPEN", requestedAt: { not: null }, order: { status: { in: ["PREPARING", "ACTIVE"] } } },
        select: { id: true, requestedAt: true, lastRemindedAt: true, items: { select: { proofVersion: { select: { proof: { select: { orderItem: { select: { templateVersion: { select: { definition: true } } } } } } } } } } },
      });
      let sent = 0;
      for (const request of open) {
        const limits = request.items.flatMap((i) => { const v = i.proofVersion.proof.orderItem?.templateVersion; return v ? [parseTemplate(v.definition).approval.reminderDays] : []; }).filter((n) => Number.isInteger(n) && n > 0);
        if (limits.length === 0) continue;
        const since = toDay(request.lastRemindedAt ?? request.requestedAt!);
        if (daysBetween(since, day) < Math.min(...limits)) continue;
        try {
          await remindApproval(request.id, { userId: null, label: "Zeitgeber" });
          sent += 1;
        } catch (error) {
          if (!(error instanceof ActionError)) throw error;
        }
      }
      return sent ? `An ${plural(sent, "offene Freigabe", "offene Freigaben")} erinnert.` : "Keine Freigabe ist zur Erinnerung fällig.";
    });

    await run("creatives", "Motivbestand und Nutzungsrechte", async () => {
      const orders = await creativeSupplyAlerts(day);
      if (orders.length === 0) return "Kein Auftrag mit zu wenigen Motiven oder auslaufenden Nutzungsrechten.";
      const key = day.toISOString().slice(0, 10);
      let told = 0;
      for (const o of orders) {
        if (!o.leadUserId) continue;
        // Einmal je Auftrag und Tag – auch wenn der Hinweis schon gelesen wurde.
        const groupKey = `creative-supply:${o.orderId}:${key}`;
        const seen = await db.notification.findFirst({ where: { userId: o.leadUserId, groupKey }, select: { id: true } });
        if (seen) continue;
        await notifyMany([o.leadUserId], { type: "SYSTEM", title: `${o.number}: ${o.alerts[0].title}`, body: o.alerts.length > 1 ? `und ${plural(o.alerts.length - 1, "weiterer Hinweis", "weitere Hinweise")} · ${o.company}` : o.company, link: `/auftraege/${o.orderId}/meta-ads`, groupKey });
        told += 1;
      }
      return `${plural(orders.length, "Auftrag", "Aufträge")} mit Hinweisen, ${told ? `${told} heute neu gemeldet` : "heute bereits gemeldet"}.`;
    });

    await run("mail", "E-Mail-Versand", async () => {
      if (agency.testMode) return "Testbetrieb: Es wird nichts versendet. Nachrichten liegen im Testpostfach.";
      const r = await deliverPending(50);
      return `${r.sent} versendet, ${r.failed} fehlgeschlagen (werden mit wachsendem Abstand erneut versucht).`;
    });

    await run("ads", "Werbekonten abrufen", async () => {
      const r = await syncDueAdsAccounts(now, opts.adsClients);
      if (r.configured.length === 0) return "Keine Kontoverbindung eingerichtet – es wurde nichts abgerufen.";
      return `${plural(r.synced, "Konto", "Konten")} abgerufen, ${r.failed} fehlgeschlagen, ${r.waiting} warten auf den nächsten Versuch.`;
    });

    const failed = steps.filter((s) => !s.ok);
    const finishedAt = new Date();
    const config = { steps, reminderNoticeDay, durationMs: finishedAt.getTime() - startedAt.getTime() } as unknown as Prisma.InputJsonValue;
    const outcome = failed.length
      ? { status: "ERROR", lastErrorAt: finishedAt, lastError: `${failed.map((s) => s.label).join(", ")}: fehlgeschlagen.` }
      : { status: "CONNECTED", lastSuccessAt: finishedAt, lastError: null };
    await db.integration.upsert({ where: { key: INTEGRATION_KEYS.scheduler }, create: { key: INTEGRATION_KEYS.scheduler, label: "Zeitgeber", config, lastRunAt: finishedAt, ...outcome }, update: { config, lastRunAt: finishedAt, ...outcome } });
    return { ran: true, ok: failed.length === 0, startedAt: startedAt.toISOString(), finishedAt: finishedAt.toISOString(), steps };
  } finally {
    await releaseJobLock("tick", owner);
  }
}

const globalForScheduler = globalThis as unknown as { __shieldScheduler?: ReturnType<typeof setInterval> };

/**
 * Interner Zeitgeber für Installationen ohne äußeren Aufruf (INTERNAL_SCHEDULER=1): alle fünf
 * Minuten ein Lauf im Serverprozess. Laufen mehrere Prozesse, arbeitet dank der Sperre nur einer.
 */
export function startInternalScheduler(intervalMs: number = 5 * 60 * 1000): boolean {
  if (process.env.INTERNAL_SCHEDULER !== "1" || globalForScheduler.__shieldScheduler) return false;
  const tick = () => {
    runTick().catch((error) => console.error("[Zeitgeber] Lauf fehlgeschlagen:", redact(error instanceof Error ? error.message : String(error))));
  };
  globalForScheduler.__shieldScheduler = setInterval(tick, intervalMs);
  globalForScheduler.__shieldScheduler.unref?.();
  setTimeout(tick, 20_000).unref?.();
  return true;
}
