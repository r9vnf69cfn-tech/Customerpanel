import { beforeAll, describe, expect, it } from "vitest";
import { addDays, isWeekend, today, zonedInstant } from "@/lib/dates";
import { ActionError } from "@/lib/errors";
import { loadAgency } from "@/lib/settings";
import { parseRunLog, retryRun, runScheduledTriggers, testRule, updateRule } from "@/server/automation";
import { adsIntegrationView, checkSmtp, removeAdsCredentials, retryDelayMs, saveAdsCredentials, saveSmtp, schedulerView, setMailMode, smtpView, syncAdsAccount, syncDueAdsAccounts, type AdsClient } from "@/server/integrations";
import { acquireJobLock, releaseJobLock, runTick } from "@/server/jobs";
import { nextAllowedSendTime } from "@/server/mail";
import { remindOpenMaterial } from "@/server/onboarding";
import type { BaseData } from "../prisma/seed/base";
import { actor, db, freshBase, mainOrder, type MainOrder } from "./helpers";

let base: BaseData;
let main: MainOrder;
const owner = () => actor(base.users.owner);

/** Zählt alles, was ein Lauf anlegen oder versenden könnte. */
async function footprint() {
  const [orders, tasks, outbox, notifications, activities, periods, billables, invoices, files, runs] = await Promise.all([
    db.order.count(),
    db.task.count(),
    db.outboxMessage.count(),
    db.notification.count(),
    db.activity.count(),
    db.contractPeriod.count(),
    db.billableItem.count(),
    db.invoice.count(),
    db.fileAsset.count(),
    db.automationRun.count({ where: { isTest: false } }),
  ]);
  return { orders, tasks, outbox, notifications, activities, periods, billables, invoices, files, runs };
}

/** Der nächste Werktag (ohne Wochenende), 10 Uhr Ortszeit – unabhängig vom Tag, an dem der Test läuft. */
function nextWeekdayAt(time: string): Date {
  let day = addDays(today(), 1);
  while (isWeekend(day)) day = addDays(day, 1);
  return zonedInstant(day, time);
}

beforeAll(async () => {
  base = await freshBase();
  main = await mainOrder(base);
});

describe("Regeln: Probelauf, Wiederholung, Ruhezeiten", () => {
  it("ein Probelauf beschreibt die Schritte am gewählten Auftrag und verändert nichts", async () => {
    const before = await footprint();
    for (const key of ["quote_accepted", "material_incomplete", "new_care_month", "project_finished"]) {
      const run = await testRule(key, main.orderId);
      expect(run.isTest).toBe(true);
      expect(run.status).toBe("TEST");
      expect(run.orderId).toBe(main.orderId);
      const log = parseRunLog(run.log);
      expect(log.length).toBeGreaterThan(0);
      // Kein Schritt wurde ausgeführt – nur beschrieben, als ausgeschaltet vermerkt oder als Hinweis notiert.
      for (const entry of log) expect(["TEST", "OFF", "INFO"]).toContain(entry.status);
    }
    const described = parseRunLog((await testRule("quote_accepted", main.orderId)).log);
    expect(described.find((e) => e.step === "create_order")?.detail).toMatch(/besteht bereits/);
    expect(await footprint()).toEqual(before);
    // Probeläufe verändern auch den Stand der Regel nicht.
    const rule = await db.automationRule.findUniqueOrThrow({ where: { key: "material_incomplete" } });
    expect(rule.lastRunAt).toBeNull();
  });

  it("ein Auftrag ohne passenden Vorgang ergibt einen Hinweis statt eines erfundenen Beispiels", async () => {
    const run = await testRule("change_confirmed", main.orderId);
    expect(run.status).toBe("TEST");
    expect(parseRunLog(run.log)[0].detail).toMatch(/In diesem Auftrag gibt es keinen Vorgang/);
  });

  it("ein fehlgeschlagener Lauf lässt sich wiederholen, ohne den Vorgang doppelt auszulösen", async () => {
    const run = await db.automationRun.findFirstOrThrow({ where: { rule: { key: "quote_accepted" }, isTest: false } });
    expect(run.status).toBe("SUCCESS");
    const before = await footprint();
    const briefingMails = await db.outboxMessage.count({ where: { orderId: main.orderId } });
    // Der Lauf sei nach dem ersten Schritt abgebrochen (z. B. Versand gestört).
    const partial = parseRunLog(run.log).filter((e) => e.step === "create_order");
    await db.automationRun.update({ where: { id: run.id }, data: { status: "FAILED", error: "Versand gestört", log: partial as unknown as object[] } });

    const retried = await retryRun(run.id);
    expect(retried.status).toBe("SUCCESS");
    expect(retried.attempts).toBe(2);
    const log = parseRunLog(retried.log);
    expect(log.find((e) => e.step === "create_order" && e.status === "KEPT")).toBeTruthy();
    expect(log.some((e) => e.step === "retry")).toBe(true);
    // Kein zweiter Auftrag, keine zweite Auftragsbestätigung, kein zweites Briefing an den Kunden.
    const after = await footprint();
    expect(after.orders).toBe(before.orders);
    expect(after.tasks).toBe(before.tasks);
    expect(after.files).toBe(before.files);
    expect(after.billables).toBe(before.billables);
    expect(after.runs).toBe(before.runs);
    expect(await db.outboxMessage.count({ where: { orderId: main.orderId } })).toBe(briefingMails);

    // Ein abgeschlossener Lauf lässt sich nicht noch einmal anstoßen.
    await expect(retryRun(run.id)).rejects.toBeInstanceOf(ActionError);
    // Zwei gleichzeitige Wiederholungen: Nur eine übernimmt.
    await db.automationRun.update({ where: { id: run.id }, data: { status: "FAILED" } });
    const both = await Promise.allSettled([retryRun(run.id), retryRun(run.id)]);
    expect(both.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((await footprint()).orders).toBe(before.orders);
  });

  it("eine pausierte Regel führt nichts aus; der übersprungene Lauf lässt sich später nachholen", async () => {
    await updateRule("material_incomplete", { enabled: false }, base.users.owner.id);
    const { handleEvent } = await import("@/server/automation");
    const before = await db.outboxMessage.count();
    const [run] = await handleEvent("material.reminder_due", { entityType: "Order", entityId: main.orderId, orderId: main.orderId, data: { dedupe: "pause-test" } });
    expect(run.status).toBe("SKIPPED");
    expect(parseRunLog(run.log)[0].detail).toMatch(/pausiert/);
    expect(await db.outboxMessage.count()).toBe(before);
    await updateRule("material_incomplete", { enabled: true }, base.users.owner.id);
    await db.automationRun.delete({ where: { id: run.id } });
  });

  it("Ruhezeiten, Wochenenden und Feiertage verschieben automatische Nachrichten", async () => {
    const agency = await loadAgency();
    const custom = { ...agency, quietHours: { from: "18:00", to: "08:00", weekends: true, holidays: true, mode: "CUSTOM" as const } };
    // Donnerstag, 24.12.2026, 19:30 Uhr: Ruhezeit; der 25. ist Feiertag, danach Wochenende → Montag 08:00.
    const evening = zonedInstant(new Date("2026-12-24T00:00:00.000Z"), "19:30");
    const next = nextAllowedSendTime(evening, custom, new Set(["2026-12-25"]));
    expect(next?.toISOString()).toBe(zonedInstant(new Date("2026-12-28T00:00:00.000Z"), "08:00").toISOString());
    // Mitten am Werktag geht es sofort.
    expect(nextAllowedSendTime(zonedInstant(new Date("2026-12-09T00:00:00.000Z"), "10:00"), custom, new Set())).toBeNull();
  });

  it("an einem Feiertag erinnert die Regel nicht; am Werktag genau einmal, auch bei wiederholtem Lauf", async () => {
    // Material ist seit zehn Tagen angefragt und wird morgen gebraucht.
    await db.materialRequest.updateMany({ where: { orderId: main.orderId, status: "REQUESTED" }, data: { requestedAt: new Date(Date.now() - 10 * 86_400_000), neededBy: addDays(today(), 1), lastRemindedAt: null } });
    const now = nextWeekdayAt("10:00");
    const day = today(undefined, now);
    const reminders = () => db.outboxMessage.count({ where: { templateKey: "material.reminder", orderId: main.orderId } });
    const before = await reminders();

    const holiday = await db.holiday.create({ data: { date: day, name: "Betriebsruhe (Test)" } });
    expect((await runScheduledTriggers(now)).materialReminders).toBe(0);
    expect(await reminders()).toBe(before);
    await db.holiday.delete({ where: { id: holiday.id } });

    const first = await runScheduledTriggers(now);
    expect(first.materialReminders).toBe(1);
    const sent = await reminders();
    expect(sent).toBeGreaterThan(before);
    // Derselbe Tag noch einmal: kein zweiter Lauf, keine zweite Nachricht.
    await runScheduledTriggers(now);
    expect(await reminders()).toBe(sent);
    expect(await db.automationRun.count({ where: { rule: { key: "material_incomplete" }, orderId: main.orderId, isTest: false } })).toBe(1);
  });

  it("wurde heute schon von Hand erinnert, sendet die Regel nichts und zählt keine weitere Erinnerung", async () => {
    const { handleEvent } = await import("@/server/automation");
    await db.materialRequest.updateMany({ where: { orderId: main.orderId, status: "REQUESTED" }, data: { lastRemindedAt: null } });
    const manual = await remindOpenMaterial(main.orderId, owner(), { dedupe: "hand:regeltest", respectQuietHours: false });
    expect(manual.already).toBeGreaterThan(0);
    await db.materialRequest.updateMany({ where: { orderId: main.orderId, status: "REQUESTED" }, data: { lastRemindedAt: null } });
    const before = await db.outboxMessage.count();
    const [run] = await handleEvent("material.reminder_due", { entityType: "Order", entityId: main.orderId, orderId: main.orderId, data: { dedupe: "zweiter-anlauf" } });
    const entry = parseRunLog(run.log).find((e) => e.step === "remind");
    expect(entry?.status).toBe("KEPT");
    expect(entry?.detail).toMatch(/heute bereits erinnert/);
    expect(await db.outboxMessage.count()).toBe(before);
  });
});

describe("Zeitgeber", () => {
  it("zwei gleichzeitige Aufrufe: genau einer arbeitet, und nichts entsteht doppelt", async () => {
    const now = new Date();
    const [a, b] = await Promise.all([runTick(now), runTick(now)]);
    expect([a.ran, b.ran].filter(Boolean)).toHaveLength(1);
    const ran = a.ran ? a : b;
    expect(ran.steps.map((s) => s.key)).toEqual(["rules", "monthly", "billables", "reminders", "approvals", "creatives", "mail", "ads"]);
    expect(ran.steps.every((s) => s.ok)).toBe(true);
    expect(ran.steps.find((s) => s.key === "mail")?.detail).toMatch(/Testbetrieb/);
    expect(ran.steps.find((s) => s.key === "ads")?.detail).toMatch(/Keine Kontoverbindung eingerichtet/);
    expect(await db.jobLock.count()).toBe(0);

    // Ein weiterer Lauf legt keine Aufgaben, Monate, Positionen, Entwürfe oder Nachrichten ein zweites Mal an.
    const before = await footprint();
    const again = await runTick(now);
    expect(again.ran).toBe(true);
    const after = await footprint();
    expect({ ...after, notifications: 0 }).toEqual({ ...before, notifications: 0 });

    const view = await schedulerView();
    expect(view.lastSuccessAt).not.toBeNull();
    expect(view.steps).toHaveLength(6);
  });

  it("eine belegte Sperre hält einen zweiten Lauf auf; eine abgelaufene wird übernommen", async () => {
    expect(await acquireJobLock("tick", "fremd")).toBe(true);
    expect((await runTick()).ran).toBe(false);
    await db.jobLock.update({ where: { key: "tick" }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await runTick()).ran).toBe(true);
    await releaseJobLock("tick", "fremd");
    expect(await db.jobLock.count()).toBe(0);
  });

  it("ist die Regel „Neuer Betreuungsmonat“ pausiert, legt auch der Zeitgeber keinen Monat an", async () => {
    await updateRule("new_care_month", { enabled: false }, base.users.owner.id);
    const result = await runTick();
    expect(result.steps.find((s) => s.key === "monthly")?.detail).toMatch(/pausiert/);
    await updateRule("new_care_month", { enabled: true }, base.users.owner.id);
  });
});

describe("Integrationen: ehrlicher Stand, Geheimnisse bleiben geheim", () => {
  const PASSWORD = "Sup3r-Geheim!-Kennwort";
  const TOKEN = "EAAB-geheimes-token-1234567890";

  it("SMTP: Das Passwort wird verschlüsselt gespeichert und erscheint in keiner Antwort und keinem Protokoll", async () => {
    expect((await smtpView()).status).toBe("NOT_CONFIGURED");
    await expect(checkSmtp(owner())).rejects.toBeInstanceOf(ActionError);
    await saveSmtp({ host: "127.0.0.1", port: 1, secure: false, user: "versand@shield-digital.example", password: PASSWORD }, owner());
    const view = await smtpView();
    expect(view.passwordSet).toBe(true);
    // Hinterlegt, aber nicht geprüft – also nicht „verbunden“.
    expect(view.status).toBe("CONFIGURED");
    expect(JSON.stringify(view)).not.toContain(PASSWORD);
    const row = await db.integration.findUniqueOrThrow({ where: { key: "SMTP" } });
    expect(row.secretsEnc).toBeTruthy();
    expect(JSON.stringify(row)).not.toContain(PASSWORD);

    // Prüfung gegen einen Port, an dem nichts lauscht: verständlicher Fehler, Stand „gestört“.
    const check = await checkSmtp(owner());
    expect(check.ok).toBe(false);
    expect(check.message).toMatch(/Port|Server/);
    expect(check.message).not.toContain(PASSWORD);
    expect((await smtpView()).status).toBe("ERROR");
    // Ohne gelungene Prüfung lässt sich echter Versand nicht einschalten.
    await expect(setMailMode({ live: true }, owner())).rejects.toThrow(/Verbindung prüfen/);
    expect((await loadAgency()).mailMode).toBe("TEST");

    // Leeres Passwortfeld lässt das Passwort stehen.
    await saveSmtp({ host: "127.0.0.1", port: 2, secure: false, user: "versand@shield-digital.example", password: "" }, owner());
    expect((await smtpView()).passwordSet).toBe(true);
    await saveSmtp({ host: "127.0.0.1", port: 2, secure: false, user: "versand@shield-digital.example", removePassword: true }, owner());
    expect((await smtpView()).passwordSet).toBe(false);

    const audits = await db.auditLog.findMany({ where: { entityType: "Integration" } });
    expect(audits.length).toBeGreaterThan(2);
    expect(JSON.stringify(audits)).not.toContain(PASSWORD);
  });

  it("Werbekonten: ohne Zugangsdaten wird nichts abgerufen und nichts als verbunden gezeigt", async () => {
    const account = await db.adsAccount.create({ data: { companyId: main.customer.company.id, platform: "META_ADS", name: "Testkonto", externalId: "act_1234567890" } });
    expect((await adsIntegrationView("meta_ads")).status).toBe("NOT_CONFIGURED");
    const untouched = await syncDueAdsAccounts(new Date(), { meta_ads: { check: async () => undefined, fetch: async () => [{ date: "2026-12-01", campaign: "X", impressions: 1, clicks: 1, costCents: 1, conversions: null, conversionValueCents: null, reach: null }] } });
    expect(untouched).toEqual({ configured: [], synced: 0, failed: 0, waiting: 0 });
    expect((await syncAdsAccount(account.id)).status).toBe("NOT_CONFIGURED");
    const row = await db.adsAccount.findUniqueOrThrow({ where: { id: account.id } });
    expect(row.connection).toBe("NOT_CONNECTED");
    expect(row.lastSyncAt).toBeNull();
    expect(await db.metricDaily.count({ where: { adsAccountId: account.id } })).toBe(0);
  });

  it("Werbekonten: Fehlversuche werden mit wachsendem Abstand wiederholt; Token stehen nie im Fehlertext", async () => {
    const account = await db.adsAccount.findFirstOrThrow({ where: { name: "Testkonto" } });
    await saveAdsCredentials({ key: "meta_ads", values: { accessToken: TOKEN } }, owner());
    const view = await adsIntegrationView("meta_ads");
    // Hinterlegt, aber noch nicht gegen den Anbieter geprüft.
    expect(view.status).toBe("CONFIGURED");
    expect(JSON.stringify(view)).not.toContain(TOKEN);
    expect(JSON.stringify(await db.integration.findUniqueOrThrow({ where: { key: "meta_ads" } }))).not.toContain(TOKEN);

    const failing: AdsClient = {
      check: async () => undefined,
      fetch: async (creds) => {
        throw new Error(`Meta Ads: HTTP 400 – Invalid OAuth access token ${creds.secrets.accessToken}`);
      },
    };
    const t0 = new Date();
    const first = await syncDueAdsAccounts(t0, { meta_ads: failing });
    expect(first).toMatchObject({ configured: ["meta_ads"], synced: 0, failed: 1 });
    let row = await db.adsAccount.findUniqueOrThrow({ where: { id: account.id } });
    expect(row.connection).toBe("ERROR");
    expect(row.syncAttempts).toBe(1);
    expect(row.lastSyncError).toContain("HTTP 400");
    expect(row.lastSyncError).not.toContain(TOKEN);
    expect(row.nextRetryAt?.getTime()).toBe(t0.getTime() + retryDelayMs(1));
    expect(retryDelayMs(2)).toBe(2 * retryDelayMs(1));
    // Vor dem vorgemerkten Zeitpunkt wird nicht erneut versucht.
    expect(await syncDueAdsAccounts(new Date(t0.getTime() + 60_000), { meta_ads: failing })).toMatchObject({ failed: 0, waiting: 1 });

    // Ein von Hand berichtigter Tag bleibt, was er ist.
    const manualDay = new Date("2026-12-02T00:00:00.000Z");
    await db.metricDaily.create({ data: { platform: "META_ADS", scopeKey: account.id, adsAccountId: account.id, date: manualDay, entityKey: "", clicks: 7, source: "MANUAL" } });
    const working: AdsClient = {
      check: async () => undefined,
      fetch: async () => [
        { date: "2026-12-01", campaign: "Herbstaktion", impressions: 1000, clicks: 40, costCents: 1234, conversions: null, conversionValueCents: null, reach: 800 },
        { date: "2026-12-02", campaign: null, impressions: 5, clicks: 1, costCents: 10, conversions: null, conversionValueCents: null, reach: null },
      ],
    };
    const later = new Date(t0.getTime() + retryDelayMs(1) + 1000);
    expect(await syncDueAdsAccounts(later, { meta_ads: working })).toMatchObject({ synced: 1, failed: 0 });
    row = await db.adsAccount.findUniqueOrThrow({ where: { id: account.id } });
    expect(row).toMatchObject({ connection: "CONNECTED", lastSyncStatus: "OK", lastSyncError: null, syncAttempts: 0, nextRetryAt: null });
    const metrics = await db.metricDaily.findMany({ where: { adsAccountId: account.id }, orderBy: { date: "asc" } });
    expect(metrics).toHaveLength(2);
    expect(metrics[0]).toMatchObject({ source: "API", entityLabel: "Herbstaktion", costCents: 1234, conversions: null });
    expect(metrics[1]).toMatchObject({ source: "MANUAL", clicks: 7 });
    // Erst in sechs Stunden wieder fällig.
    expect(await syncDueAdsAccounts(new Date(later.getTime() + 3_600_000), { meta_ads: failing })).toMatchObject({ synced: 0, failed: 0 });

    await removeAdsCredentials({ key: "meta_ads" }, owner());
    expect((await adsIntegrationView("meta_ads")).status).toBe("NOT_CONFIGURED");
    expect((await db.adsAccount.findUniqueOrThrow({ where: { id: account.id } })).connection).toBe("NOT_CONNECTED");
    expect(JSON.stringify(await db.auditLog.findMany({ where: { entityType: "Integration" } }))).not.toContain(TOKEN);
  });
});
