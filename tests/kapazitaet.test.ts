import { beforeAll, describe, expect, it } from "vitest";
import { addDays, startOfWeek, today as todayFn } from "@/lib/dates";
import { ActionError } from "@/lib/errors";
import type { RoleKey } from "@/lib/permissions";
import type { SessionUser } from "@/lib/session";
import { calendarKindsFor, loadCalendar } from "@/server/calendar";
import { addAbsence, loadCapacity, removeAbsence, removeReservation, reserveCapacity, totalsByWeek } from "@/server/capacity";
import { cancelMeeting, createMeeting, parseParticipants, updateMeeting } from "@/server/meetings";
import { createTask } from "@/server/tasks";
import type { BaseData } from "../prisma/seed/base";
import { actor, db, freshBase, mainOrder, type MainOrder } from "./helpers";

// Auslastung, Abwesenheiten, reservierte Zeit und Besprechungen im Kalender.

let base: BaseData;
let main: MainOrder;
const today = todayFn();
const thisWeek = startOfWeek(today);
const nextWeek = addDays(thisWeek, 7);

function sessionUser(slot: keyof BaseData["users"], role: RoleKey): SessionUser {
  const u = base.users[slot];
  return { id: u.id, name: u.name, email: u.email, role, title: null, extraPermissions: [], deniedPermissions: [], twoFactorEnabled: false, contactId: null, companyId: null, uiPrefs: {} };
}

/** Auslastung einer Person in der laufenden und der nächsten Woche. */
async function weeksOf(viewer: SessionUser, slot: keyof BaseData["users"]) {
  const [person] = await loadCapacity(viewer, { from: today, weeks: 2, userIds: [base.users[slot].id] });
  return person.weeks;
}

beforeAll(async () => {
  base = await freshBase();
  main = await mainOrder(base);
  // Feiertage der Stammdaten würden die Rechnung vom Testtag abhängig machen.
  await db.holiday.deleteMany();
});

describe("Auslastung", () => {
  it("rechnet die verfügbare Zeit ohne Feiertage und Abwesenheiten", async () => {
    const owner = sessionUser("owner", "OWNER");
    expect((await weeksOf(owner, "staff"))[1]).toMatchObject({ workDays: 5, availableMinutes: 1920, off: [] });

    await db.holiday.create({ data: { date: addDays(nextWeek, 2), name: "Betriebsfeiertag" } });
    const absence = await addAbsence({ userId: base.users.staff.id, fromDate: nextWeek, toDate: addDays(nextWeek, 1), kind: "Urlaub", substituteId: base.users.lead.id }, actor(base.users.owner));
    const week = (await weeksOf(owner, "staff"))[1];
    // 32 Stunden an fünf Tagen, davon bleiben zwei Arbeitstage.
    expect(week.workDays).toBe(2);
    expect(week.availableMinutes).toBe(768);
    expect(week.off[0]).toBe("Urlaub: 2 Tage");
    expect(week.off[1]).toContain("Betriebsfeiertag");
    // Andere Personen betrifft nur der Feiertag.
    expect((await weeksOf(owner, "lead"))[1]).toMatchObject({ workDays: 4, availableMinutes: 1920 });

    // Die Vertretung erfährt davon und landet in der Vertretungsansicht.
    const note = await db.notification.findFirst({ where: { userId: base.users.lead.id, title: { contains: "Vertretung für Lea Sommer" } } });
    expect(note?.link).toBe(`/kalender/vertretung?person=${base.users.staff.id}`);

    await removeAbsence(absence.id, actor(base.users.owner));
    await db.holiday.deleteMany();
    expect((await weeksOf(owner, "staff"))[1].availableMinutes).toBe(1920);
  });

  it("lehnt überschneidende und verdrehte Abwesenheiten ab", async () => {
    const who = actor(base.users.owner);
    const first = await addAbsence({ userId: base.users.freelancer.id, fromDate: addDays(nextWeek, 14), toDate: addDays(nextWeek, 16), kind: "Urlaub" }, who);
    await expect(addAbsence({ userId: base.users.freelancer.id, fromDate: addDays(nextWeek, 16), toDate: addDays(nextWeek, 18), kind: "Krankheit" }, who)).rejects.toBeInstanceOf(ActionError);
    await expect(addAbsence({ userId: base.users.freelancer.id, fromDate: addDays(nextWeek, 30), toDate: addDays(nextWeek, 29), kind: "Urlaub" }, who)).rejects.toThrow(/Ende liegt vor dem Beginn/);
    await expect(addAbsence({ userId: base.users.freelancer.id, fromDate: addDays(nextWeek, 40), toDate: addDays(nextWeek, 40), kind: "Urlaub", substituteId: base.users.freelancer.id }, who)).rejects.toThrow(/andere Person/);
    // Eine andere Person darf im selben Zeitraum fehlen.
    const second = await addAbsence({ userId: base.users.accounting.id, fromDate: addDays(nextWeek, 14), toDate: addDays(nextWeek, 16), kind: "Fortbildung" }, who);
    expect(await db.absence.count()).toBe(2);
    await removeAbsence(first.id, who);
    await removeAbsence(second.id, who);
    expect(await removeAbsence(first.id, who)).toBeNull();
  });

  it("zählt Schätzungen fälliger Aufgaben, überfällige in die laufende Woche und nennt fehlende Schätzungen", async () => {
    const owner = sessionUser("owner", "OWNER");
    const who = actor(base.users.owner);
    const before = await weeksOf(owner, "freelancer");
    await createTask({ orderId: main.orderId, title: "Formular einbauen", assigneeId: base.users.freelancer.id, dueDate: addDays(nextWeek, 2), estimateMinutes: 120 }, who);
    await createTask({ orderId: main.orderId, title: "Kartenausschnitt einbinden", assigneeId: base.users.freelancer.id, dueDate: addDays(nextWeek, 3) }, who);
    await createTask({ orderId: main.orderId, title: "Weiterleitungen prüfen", assigneeId: base.users.freelancer.id, dueDate: addDays(thisWeek, -10), estimateMinutes: 60 }, who);
    const after = await weeksOf(owner, "freelancer");

    expect(after[1].taskMinutes - before[1].taskMinutes).toBe(120);
    expect(after[1].unestimated - before[1].unestimated).toBe(1);
    // Überfällig und offen: die Arbeit steht jetzt an, nicht in der vergangenen Woche.
    expect(after[0].taskMinutes - before[0].taskMinutes).toBe(60);
    expect(after[0].tasks.find((t) => t.title === "Weiterleitungen prüfen")).toMatchObject({ overdue: true, href: expect.stringContaining(`/auftraege/${main.orderId}/aufgaben`) });
    expect(after[1].plannedMinutes).toBe(after[1].taskMinutes + after[1].reservedMinutes);
  });

  it("hält je Person, Woche und Auftrag genau eine Reservierung", async () => {
    const owner = sessionUser("owner", "OWNER");
    const who = actor(base.users.owner);
    const person = base.users.freelancer.id;
    await reserveCapacity({ userId: person, weekOf: addDays(nextWeek, 3), minutes: 240, note: "Akquise" }, who);
    await reserveCapacity({ userId: person, weekOf: nextWeek, minutes: 300, note: "Akquise und Angebote" }, who);
    await reserveCapacity({ userId: person, weekOf: nextWeek, minutes: 120, orderId: main.orderId }, who);
    const rows = await db.capacityReservation.findMany({ where: { userId: person, weekStart: nextWeek }, orderBy: { minutes: "asc" } });
    expect(rows.map((r) => [r.minutes, r.orderId, r.note])).toEqual([
      [120, main.orderId, null],
      [300, null, "Akquise und Angebote"],
    ]);
    const week = (await weeksOf(owner, "freelancer"))[1];
    expect(week.reservedMinutes).toBe(420);
    expect(week.plannedMinutes).toBe(week.taskMinutes + 420);

    await reserveCapacity({ userId: person, weekOf: addDays(nextWeek, 7), weeks: 3, minutes: 60 }, who);
    expect(await db.capacityReservation.count({ where: { userId: person, orderId: null } })).toBe(4);
    await expect(reserveCapacity({ userId: person, weekOf: nextWeek, minutes: 0 }, who)).rejects.toBeInstanceOf(ActionError);
    await expect(reserveCapacity({ userId: person, weekOf: nextWeek, minutes: 81 * 60 }, who)).rejects.toBeInstanceOf(ActionError);

    await removeReservation(rows[1].id, who);
    expect((await weeksOf(owner, "freelancer"))[1].reservedMinutes).toBe(120);
    expect(await removeReservation(rows[1].id, who)).toBeNull();
  });

  it("zeigt Titel nur aus Aufträgen, die der Betrachter sehen darf – die Summe bleibt vollständig", async () => {
    const owner = sessionUser("owner", "OWNER");
    // Eine zweite freie Kraft: nicht im Auftrag und ohne das Recht, alle Aufträge zu sehen.
    const outsider = sessionUser("accounting", "FREELANCER");
    const full = (await weeksOf(owner, "freelancer"))[1];
    const limited = (await weeksOf(outsider, "freelancer"))[1];
    expect(full.tasks.length).toBeGreaterThanOrEqual(2);
    expect(full.reservations.find((r) => r.order)?.order?.id).toBe(main.orderId);

    expect(limited.tasks).toEqual([]);
    expect(limited.hiddenTasks).toBe(full.tasks.length);
    expect(limited.taskMinutes).toBe(full.taskMinutes);
    expect(limited.plannedMinutes).toBe(full.plannedMinutes);
    expect(limited.reservations.every((r) => r.order === null)).toBe(true);
    expect(limited.reservations.length).toBe(full.reservations.length);
  });

  it("summiert je Woche und nennt überbuchte Personen", async () => {
    const owner = sessionUser("owner", "OWNER");
    await reserveCapacity({ userId: base.users.freelancer.id, weekOf: nextWeek, minutes: 20 * 60, note: "Zusatzauftrag" }, actor(base.users.owner));
    const people = await loadCapacity(owner, { from: today, weeks: 2 });
    // Die Buchhaltung plant keine Projektzeit und fehlt in der Teamübersicht.
    expect(people.map((p) => p.user.name)).toEqual(["Jonas Meier", "Katharina Brandt", "Lea Sommer", "Timo Aksoy"]);
    const totals = totalsByWeek(people);
    expect(totals).toHaveLength(2);
    expect(totals[1].availableMinutes).toBe(2400 + 2400 + 1920 + 960);
    expect(totals[1].plannedMinutes).toBe(people.reduce((sum, p) => sum + p.weeks[1].plannedMinutes, 0));
    expect(totals[1].overbooked).toEqual(["Timo Aksoy"]);
    expect(totals[1].unestimated).toBeGreaterThanOrEqual(1);
  });
});

describe("Besprechungen im Kalender", () => {
  const range = { from: thisWeek, to: addDays(thisWeek, 27), mine: false, today };

  it("plant, verschiebt und sagt ab – mit Verlauf und Hinweis an die Teilnehmenden", async () => {
    const owner = sessionUser("owner", "OWNER");
    const who = actor(base.users.owner);
    const meeting = await createMeeting(
      { title: "Abstimmung Startseite", orderId: main.orderId, day: addDays(nextWeek, 1), time: "10:00", durationMinutes: 45, location: "Videotermin", userIds: [base.users.owner.id, base.users.lead.id], contactIds: [main.customer.contacts.owner.id], agenda: ["Bildauswahl", " ", "Texte"], customerVisible: true },
      who,
    );
    expect(meeting.companyId).toBe(main.customer.company.id);
    expect(parseParticipants(meeting.participants).map((p) => p.kind).sort()).toEqual(["Agentur", "Agentur", "Kunde"]);
    expect(meeting.agenda).toEqual([
      { title: "Bildauswahl", done: false },
      { title: "Texte", done: false },
    ]);
    // Für Kunden sichtbare Einträge tragen keinen Verweis in den internen Kalender.
    const planned = await db.activity.findFirst({ where: { orderId: main.orderId, type: "MEETING", title: { contains: "Besprechung geplant" } } });
    expect(planned).toMatchObject({ visibility: "CLIENT", linkUrl: null });
    expect(await db.notification.count({ where: { userId: base.users.lead.id, link: `/kalender/termin/${meeting.id}` } })).toBe(1);
    expect(await db.notification.count({ where: { userId: base.users.owner.id, link: `/kalender/termin/${meeting.id}` } })).toBe(0);

    const entries = await loadCalendar(owner, { ...range, kinds: calendarKindsFor(owner) });
    expect(entries.find((e) => e.meetingId === meeting.id)).toMatchObject({ kind: "MEETING", time: "10:00", href: `/kalender/termin/${meeting.id}`, done: false });

    const moved = await updateMeeting(meeting.id, { title: "Abstimmung Startseite", day: addDays(nextWeek, 2), time: "14:30", durationMinutes: 60, userIds: [base.users.owner.id, base.users.lead.id], contactIds: [main.customer.contacts.owner.id], agenda: ["Bildauswahl", "Texte", "Termin für den Launch"] }, who);
    expect(moved.durationMinutes).toBe(60);
    expect(await db.activity.count({ where: { orderId: main.orderId, type: "MEETING", title: { contains: "Besprechung verschoben" } } })).toBe(1);
    expect(await db.notification.count({ where: { userId: base.users.lead.id, title: { contains: "Besprechung verschoben" } } })).toBe(1);
    // Ohne neuen Termin entsteht kein weiterer Verlaufseintrag.
    await updateMeeting(meeting.id, { title: "Abstimmung Startseite und Texte", day: addDays(nextWeek, 2), time: "14:30", durationMinutes: 60, userIds: [base.users.owner.id], agenda: ["Bildauswahl"] }, who);
    expect(await db.activity.count({ where: { orderId: main.orderId, type: "MEETING", title: { contains: "Besprechung verschoben" } } })).toBe(1);

    const cancelled = await cancelMeeting(meeting.id, "Kunde ist verhindert", who);
    expect(cancelled.status).toBe("CANCELLED");
    await cancelMeeting(meeting.id, "noch einmal", who);
    expect(await db.activity.count({ where: { orderId: main.orderId, type: "MEETING", title: { contains: "Besprechung abgesagt" } } })).toBe(1);
    await expect(updateMeeting(meeting.id, { title: "x", day: nextWeek, time: "09:00", durationMinutes: 30 }, who)).rejects.toBeInstanceOf(ActionError);
    const after = await loadCalendar(owner, { ...range, kinds: calendarKindsFor(owner) });
    expect(after.some((e) => e.meetingId === meeting.id)).toBe(false);
  });

  it("zeigt Termine nur im eigenen Zugriffsbereich und Arten nur mit dem passenden Recht", async () => {
    const owner = sessionUser("owner", "OWNER");
    const outsider = sessionUser("accounting", "FREELANCER");
    const freelancer = sessionUser("freelancer", "FREELANCER");
    expect(calendarKindsFor(owner)).toEqual(expect.arrayContaining(["FOLLOW_UP", "INVOICING", "CONTRACT"]));
    expect(calendarKindsFor(freelancer)).toEqual(["MEETING", "MILESTONE", "TASK", "COMMITMENT", "START", "ABSENCE"]);

    const who = actor(base.users.owner);
    const meeting = await createMeeting({ title: "Technik klären", orderId: main.orderId, day: addDays(nextWeek, 3), time: "09:00", durationMinutes: 30, userIds: [base.users.owner.id], customerVisible: false }, who);
    // Interner Termin: der Verlaufseintrag bleibt intern und führt in den Kalender.
    const entry = await db.activity.findFirst({ where: { orderId: main.orderId, type: "MEETING", title: "Besprechung geplant: Technik klären" } });
    expect(entry).toMatchObject({ visibility: "INTERNAL", linkUrl: `/kalender/termin/${meeting.id}` });

    const all = (kinds: ReturnType<typeof calendarKindsFor>) => ({ ...range, kinds });
    expect((await loadCalendar(owner, all(calendarKindsFor(owner)))).some((e) => e.meetingId === meeting.id)).toBe(true);
    // Voller Zugriff ohne eigene Beteiligung: Die Projektleitung sieht den Termin der Inhaberin im Team,
    // samt Aufgaben und Zusagen des Auftrags – aber nicht unter „Meine Termine“.
    const lead = sessionUser("lead", "PROJECT_LEAD");
    await db.order.update({ where: { id: main.orderId }, data: { leadUserId: base.users.owner.id } });
    await db.orderMember.deleteMany({ where: { orderId: main.orderId, userId: lead.id } });
    const team = await loadCalendar(lead, all(calendarKindsFor(lead)));
    expect(team.some((e) => e.meetingId === meeting.id)).toBe(true);
    expect(team.some((e) => e.kind === "TASK" && e.title === "Formular einbauen")).toBe(true);
    const mine = await loadCalendar(lead, { ...all(calendarKindsFor(lead)), mine: true });
    expect(mine.some((e) => e.meetingId === meeting.id)).toBe(false);
    // Wer nicht zum Auftrag gehört, sieht weder die Besprechung noch Meilensteine oder Aufgaben daraus.
    const foreign = await loadCalendar(outsider, all(calendarKindsFor(outsider)));
    expect(foreign.some((e) => e.meetingId === meeting.id)).toBe(false);
    expect(foreign.filter((e) => ["MILESTONE", "TASK", "START", "COMMITMENT"].includes(e.kind))).toEqual([]);
    // Angefragte Arten ohne Recht werden nicht geliefert.
    const smuggled = await loadCalendar(freelancer, all(["FOLLOW_UP", "INVOICING", "CONTRACT"]));
    expect(smuggled.filter((e) => e.kind !== "HOLIDAY")).toEqual([]);
  });
});
