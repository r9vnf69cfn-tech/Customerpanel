import { beforeAll, describe, expect, it } from "vitest";
import { addDays, addMonths, isWeekend, isoDay, startOfMonth, startOfWeek, today } from "@/lib/dates";
import type { RoleKey } from "@/lib/permissions";
import type { SessionUser } from "@/lib/session";
import { ensurePeriod, periodUsage } from "@/server/contracts";
import { setOrderMember } from "@/server/order-admin";
import { assertBookable, deleteTime, discardTimer, logTime, runningTimer, startTimer, stopTimer, summarize, timeScope, updateTime, weekOverview } from "@/server/time";
import type { BaseData } from "../prisma/seed/base";
import { createCustomer, draftSingleQuote, SECOND_CUSTOMER, sendAndAccept } from "../prisma/seed/scenario";
import { actor, db, freshBase, mainOrder, type MainOrder } from "./helpers";

// Zeiterfassung: Zeitmessung (höchstens eine je Person), Buchungsregeln, Zuordnung zum
// Vertragsmonat, Sichtbarkeit und Buchungsrechte je Rolle, Wochenübersicht gegen die Sollzeit.

let base: BaseData;
let main: MainOrder;
let orderB: string;
let contractId: string;
let itemId: string;
let staff: { userId: string; label: string };
let lead: { userId: string; label: string };
let freelancer: { userId: string; label: string };

const now = today();
const m = (offset: number) => startOfMonth(addMonths(startOfMonth(now), offset));

function sessionUser(slot: keyof BaseData["users"], role: RoleKey): SessionUser {
  const u = base.users[slot];
  return { id: u.id, name: u.name, email: u.email, role, title: null, extraPermissions: [], deniedPermissions: [], twoFactorEnabled: false, contactId: null, companyId: null, uiPrefs: {} };
}

beforeAll(async () => {
  base = await freshBase();
  main = await mainOrder(base);
  staff = actor(base.users.staff);
  lead = actor(base.users.lead);
  freelancer = actor(base.users.freelancer);
  const second = await createCustomer({ ...SECOND_CUSTOMER, accountManagerId: base.users.lead.id });
  orderB = (await sendAndAccept(base, second, await draftSingleQuote(base, second, "google-ads-care", "Google Ads Betreuung"))).id;
  // Der freie Mitarbeiter arbeitet nur im zweiten Auftrag, die Mitarbeiterin nur im ersten.
  await setOrderMember({ orderId: orderB, userId: freelancer.userId, role: "Umsetzung" }, lead);
  await setOrderMember({ orderId: main.orderId, userId: staff.userId, role: "Design" }, lead);
  const contract = await db.contract.findFirstOrThrow({ where: { orderId: main.orderId } });
  contractId = contract.id;
  itemId = contract.orderItemId!;
  await db.contract.update({ where: { id: contractId }, data: { startDate: m(-1) } });
});

describe("Zeitmessung", () => {
  it("läuft je Person höchstens einmal – auch wenn mehrere Starts gleichzeitig eintreffen", async () => {
    await Promise.all([1, 2, 3, 4].map((i) => startTimer({ userId: staff.userId, description: `Start ${i}`, orderId: main.orderId }, staff)));
    expect(await db.timeEntry.count({ where: { userId: staff.userId, running: true } })).toBe(1);
    const replaced = await db.timeEntry.findMany({ where: { userId: staff.userId, running: false } });
    expect(replaced).toHaveLength(3);
    expect(replaced.every((e) => e.minutes >= 1 && e.endedAt !== null)).toBe(true);
    // Die Messung einer anderen Person läuft unabhängig davon.
    await startTimer({ userId: lead.userId, description: "Abstimmung", orderId: main.orderId }, lead);
    expect(await db.timeEntry.count({ where: { running: true } })).toBe(2);
    await expect(startTimer({ userId: lead.userId, description: "Für jemand anderen" }, staff)).rejects.toThrow(/für sich selbst/);
  });

  it("stoppt, bucht die gemessene Dauer und übersteht den Seitenwechsel als gespeicherter Eintrag", async () => {
    const running = await runningTimer(db, staff.userId);
    expect(running?.order?.id).toBe(main.orderId);
    await expect(updateTime({ entryId: running!.id, patch: { minutes: 30 } }, staff)).rejects.toThrow(/läuft noch/);
    await expect(stopTimer(staff.userId, freelancer)).rejects.toThrow(/nicht stoppen/);
    await db.timeEntry.update({ where: { id: running!.id }, data: { startedAt: new Date(Date.now() - 95 * 60000) } });
    const entry = await stopTimer(staff.userId, staff, "Startseite umgesetzt");
    expect(entry).toMatchObject({ id: running!.id, minutes: 95, running: false, description: "Startseite umgesetzt" });
    expect(await stopTimer(staff.userId, staff)).toBeNull();
    expect(await runningTimer(db, staff.userId)).toBeNull();
  });

  it("bucht höchstens 16 Stunden, mindestens eine Minute, und lässt sich verwerfen", async () => {
    const long = await startTimer({ userId: staff.userId, description: "Vergessen zu stoppen", orderId: main.orderId }, staff);
    await db.timeEntry.update({ where: { id: long.id }, data: { startedAt: new Date(Date.now() - 20 * 3600000) } });
    expect((await stopTimer(staff.userId, staff))?.minutes).toBe(960);
    await startTimer({ userId: staff.userId, description: "Kurz", orderId: main.orderId }, staff);
    expect((await stopTimer(staff.userId, staff))?.minutes).toBe(1);
    const count = await db.timeEntry.count({ where: { userId: staff.userId } });
    await startTimer({ userId: staff.userId, description: "Versehentlich", orderId: main.orderId }, staff);
    await expect(discardTimer(staff.userId, lead)).rejects.toThrow(/nicht verwerfen/);
    expect(await discardTimer(staff.userId, staff)).toBe(1);
    expect(await db.timeEntry.count({ where: { userId: staff.userId } })).toBe(count);
    await stopTimer(lead.userId, lead);
  });
});

describe("Manuelle Zeiteinträge", () => {
  const entry = (patch: Partial<Parameters<typeof logTime>[0]> = {}) => ({ userId: staff.userId, date: now, minutes: 60, description: "Bildauswahl", kind: "BILLABLE" as const, orderId: main.orderId, ...patch });

  it("verlangt Dauer, Beschreibung und ein Datum bis heute", async () => {
    await expect(logTime(entry({ minutes: 0 }), staff)).rejects.toThrow(/über 0/);
    await expect(logTime(entry({ minutes: 17 * 60 }), staff)).rejects.toThrow(/16 Stunden/);
    await expect(logTime(entry({ description: "  " }), staff)).rejects.toThrow(/woran gearbeitet/);
    await expect(logTime(entry({ date: addDays(now, 1) }), staff)).rejects.toThrow(/Zukunft/);
    await expect(logTime(entry(), lead)).rejects.toThrow(/anderer Personen/);
  });

  it("lässt fremde Einträge nur mit dem Recht „Alle Zeiten“ buchen, ändern und löschen", async () => {
    await db.timeEntry.deleteMany({ where: { description: "Bildauswahl" } });
    await expect(logTime(entry(), freelancer)).rejects.toThrow(/anderer Personen/);
    const own = await logTime(entry(), staff);
    await expect(updateTime({ entryId: own.id, patch: { minutes: 30 } }, freelancer)).rejects.toThrow(/nicht ändern/);
    await expect(deleteTime(own.id, freelancer)).rejects.toThrow(/nicht ändern/);
    const corrected = await updateTime({ entryId: own.id, patch: { minutes: 75, kind: "GOODWILL" } }, { ...lead, manageOthers: true });
    expect(corrected).toMatchObject({ minutes: 75, kind: "GOODWILL", userId: staff.userId });
    const changed = await updateTime({ entryId: own.id, patch: { description: "Bildauswahl und Zuschnitt", activityType: "Design" } }, staff);
    expect(changed).toMatchObject({ description: "Bildauswahl und Zuschnitt", activityType: "Design" });
    // Abgerechnete Zeit bleibt, wie sie ist.
    await db.timeEntry.update({ where: { id: own.id }, data: { billedKey: "rechnung-1" } });
    await expect(updateTime({ entryId: own.id, patch: { minutes: 10 } }, staff)).rejects.toThrow(/abgerechnet/);
    await expect(deleteTime(own.id, staff)).rejects.toThrow(/abgerechnet/);
    await db.timeEntry.update({ where: { id: own.id }, data: { billedKey: null } });
    await deleteTime(own.id, staff);
    expect(await db.timeEntry.findUnique({ where: { id: own.id } })).toBeNull();
  });

  it("ordnet Zeit auf der Betreuung dem Vertragsmonat des Buchungstags zu – nur Abrechenbares zählt", async () => {
    const lastMonth = addDays(m(0), -3);
    const booked = await logTime({ userId: lead.userId, date: lastMonth, minutes: 50, description: "Suchbegriffe geprüft", kind: "BILLABLE", orderItemId: itemId }, lead);
    const previous = await db.contractPeriod.findUniqueOrThrow({ where: { contractId_periodStart: { contractId, periodStart: m(-1) } } });
    expect(booked).toMatchObject({ contractPeriodId: previous.id, orderId: main.orderId, companyId: main.customer.company.id });
    await logTime({ userId: lead.userId, date: lastMonth, minutes: 20, description: "Kulanz", kind: "GOODWILL", orderItemId: itemId }, lead);
    expect(await periodUsage(db, previous.id, now)).toMatchObject({ usedMinutes: 50, goodwillMinutes: 20 });
    // Wird der Eintrag auf heute verschoben, zählt er im laufenden Monat.
    const moved = await updateTime({ entryId: booked.id, patch: { date: now } }, lead);
    const current = (await ensurePeriod(contractId, m(0))).period!;
    expect(moved.contractPeriodId).toBe(current.id);
    expect((await periodUsage(db, previous.id, now)).usedMinutes).toBe(0);
    expect((await periodUsage(db, current.id, now)).usedMinutes).toBe(50);
    // Aufgaben der Einrichtung zählen nicht gegen das Monatskontingent.
    const setup = await db.task.findFirstOrThrow({ where: { orderItemId: itemId, sourceType: "TEMPLATE", contractPeriodId: null } });
    const setupTime = await logTime({ userId: lead.userId, date: now, minutes: 40, description: "Konto eingerichtet", kind: "BILLABLE", taskId: setup.id }, lead);
    expect(setupTime).toMatchObject({ contractPeriodId: null, orderItemId: itemId, taskId: setup.id });
    expect(summarize([booked, setupTime].map((e) => ({ minutes: e.minutes, kind: e.kind, costRateCents: e.costRateCents })))).toMatchObject({ totalMinutes: 90, billableMinutes: 90 });
  });
});

describe("Sichtbarkeit und Buchungsrechte", () => {
  it("lässt freie Mitarbeitende nur auf den eigenen Auftrag buchen", async () => {
    const user = sessionUser("freelancer", "FREELANCER");
    await expect(assertBookable(user, { orderId: orderB })).resolves.toBeUndefined();
    await expect(assertBookable(user, { orderId: main.orderId })).rejects.toThrow(/nicht freigeschaltet/);
    await expect(assertBookable(user, {})).rejects.toThrow(/Ihren Auftrag/);
    await expect(assertBookable(user, { companyId: main.customer.company.id })).rejects.toThrow(/Ihren Auftrag/);
    const foreignTask = await db.task.findFirstOrThrow({ where: { orderId: main.orderId } });
    await expect(assertBookable(user, { taskId: foreignTask.id })).rejects.toThrow(/nicht freigeschaltet/);
    await expect(assertBookable(user, { orderItemId: itemId })).rejects.toThrow(/nicht freigeschaltet/);
    const ownTask = await db.task.findFirstOrThrow({ where: { orderId: orderB } });
    await expect(assertBookable(user, { orderId: orderB, taskId: ownTask.id })).resolves.toBeUndefined();
  });

  it("prüft Auftrag, Leistung und Aufgabe auch für das Team", async () => {
    const member = sessionUser("staff", "STAFF");
    await expect(assertBookable(member, { orderId: main.orderId, orderItemId: itemId })).resolves.toBeUndefined();
    // Das Team sieht alle Aufträge und darf deshalb auch dort buchen, wo es nicht eingetragen ist.
    await expect(assertBookable(member, { orderId: orderB })).resolves.toBeUndefined();
    await expect(assertBookable(member, {})).resolves.toBeUndefined();
    const manager = sessionUser("lead", "PROJECT_LEAD");
    await expect(assertBookable(manager, { orderId: orderB, orderItemId: itemId })).rejects.toThrow(/gehört nicht/);
    const taskB = await db.task.findFirstOrThrow({ where: { orderId: orderB } });
    await expect(assertBookable(manager, { orderId: main.orderId, taskId: taskB.id })).rejects.toThrow(/gehört nicht/);
    await expect(assertBookable(manager, { orderId: orderB, taskId: taskB.id })).resolves.toBeUndefined();
    await expect(assertBookable(manager, { taskId: "gibt-es-nicht" })).rejects.toThrow(/nicht gefunden/);
  });

  it("zeigt eigene Zeiten – fremde nur mit dem Recht „Alle Zeiten ansehen“", async () => {
    await logTime({ userId: freelancer.userId, date: now, minutes: 120, description: "Kampagnenimport", kind: "BILLABLE", orderId: orderB }, freelancer);
    const all = await db.timeEntry.count();
    const ownOnly = await db.timeEntry.findMany({ where: timeScope(sessionUser("freelancer", "FREELANCER")) });
    expect(ownOnly.length).toBeGreaterThan(0);
    expect(ownOnly.every((e) => e.userId === freelancer.userId)).toBe(true);
    expect((await db.timeEntry.findMany({ where: timeScope(sessionUser("staff", "STAFF")) })).every((e) => e.userId === staff.userId)).toBe(true);
    expect(await db.timeEntry.count({ where: timeScope(sessionUser("lead", "PROJECT_LEAD")) })).toBe(all);
    expect(await db.timeEntry.count({ where: timeScope(sessionUser("accounting", "ACCOUNTING")) })).toBe(all);
  });
});

describe("Wochenübersicht", () => {
  it("summiert Tage und Woche gegen die Sollzeit – ohne Feiertage und Abwesenheiten", async () => {
    await db.timeEntry.deleteMany({ where: { userId: freelancer.userId } });
    const monday = startOfWeek(now);
    await logTime({ userId: freelancer.userId, date: now, minutes: 150, description: "Kampagnenimport", kind: "BILLABLE", orderId: orderB }, freelancer);
    await logTime({ userId: freelancer.userId, date: now, minutes: 30, description: "Übergabe", kind: "INTERNAL", orderId: orderB }, freelancer);
    await startTimer({ userId: freelancer.userId, description: "Läuft noch", orderId: orderB }, freelancer);
    const holidays = await db.holiday.findMany({ where: { date: { gte: monday, lte: addDays(monday, 6) } } });
    const workdays = [0, 1, 2, 3, 4].map((i) => addDays(monday, i)).filter((d) => !holidays.some((h) => isoDay(h.date) === isoDay(d)));
    // 16 Wochenstunden verteilt auf Montag bis Freitag: 3:12 Std. je Arbeitstag.
    let week = await weekOverview(db, freelancer.userId, now);
    expect(isoDay(week.weekStart)).toBe(isoDay(monday));
    expect(week.days).toHaveLength(7);
    expect(week).toMatchObject({ totalMinutes: 180, billableMinutes: 150, internalMinutes: 30, goodwillMinutes: 0, targetMinutes: workdays.length * 192 });
    expect(week.days.find((d) => isoDay(d.date) === isoDay(now))).toMatchObject({ minutes: 180, billableMinutes: 150 });
    expect(week.days.filter((d) => isWeekend(d.date)).every((d) => d.targetMinutes === 0)).toBe(true);
    // Ein Urlaubstag hat keine Sollzeit.
    const off = workdays[0];
    await db.absence.create({ data: { userId: freelancer.userId, fromDate: off, toDate: off, kind: "Urlaub" } });
    week = await weekOverview(db, freelancer.userId, now);
    expect(week.targetMinutes).toBe((workdays.length - 1) * 192);
    expect(week.days.find((d) => isoDay(d.date) === isoDay(off))).toMatchObject({ targetMinutes: 0, off: "Urlaub" });
    await discardTimer(freelancer.userId, freelancer);
  });
});
