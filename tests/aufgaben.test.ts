import { beforeAll, describe, expect, it } from "vitest";
import { addBusinessDays, addDays, formatDay, isoDay, isWeekend, startOfWeek, today } from "@/lib/dates";
import { ActionError, ConflictError } from "@/lib/errors";
import {
  addChecklistEntry,
  addDependency,
  applyShift,
  businessDaysBetween,
  completeMilestone,
  createOrderTask,
  createTask,
  deleteTask,
  nextOccurrence,
  orderTaskHolds,
  parseChecklist,
  removeChecklistEntry,
  removeDependency,
  reopenMilestone,
  setTaskStatus,
  shiftFingerprint,
  simulateShift,
  taskFingerprint,
  taskHolds,
  toggleChecklist,
  updateTask,
} from "@/server/tasks";
import { logTime } from "@/server/time";
import type { BaseData } from "../prisma/seed/base";
import { actor, db, freshBase, mainOrder, type MainOrder } from "./helpers";

// Aufgaben eines Auftrags: Abhängigkeiten, Wiederholungen, Bearbeiten mit Fassung und die
// Terminverschiebung als Vorschau. Geprüft werden die Fachfunktionen, die auch die Oberfläche ruft.

let base: BaseData;
let main: MainOrder;
let lead: { userId: string; label: string };
let owner: { userId: string; label: string };
let holidays: Set<string>;

beforeAll(async () => {
  base = await freshBase();
  main = await mainOrder(base);
  lead = actor(base.users.lead);
  owner = actor(base.users.owner);
  holidays = new Set((await db.holiday.findMany({ select: { date: true } })).map((h) => isoDay(h.date)));
});

/** Werktag in n Werktagen ab heute. */
const inDays = (n: number) => addBusinessDays(today(), n, holidays);
const newTask = (title: string, extra: Partial<Parameters<typeof createOrderTask>[0]> = {}) => createOrderTask({ orderId: main.orderId, title, dueDate: inDays(5), ...extra }, lead);
const load = (id: string) => db.task.findUniqueOrThrow({ where: { id } });
const statusOf = async (id: string) => (await load(id)).status;
const milestone = (key: string) => db.milestone.findFirstOrThrow({ where: { orderId: main.orderId, key } });

/** Alles, was eine Verschiebung ändern könnte – zum Vergleich vorher/nachher. */
async function planning() {
  const [order, tasks, milestones, billables, activities, audits, notifications] = await Promise.all([
    db.order.findUniqueOrThrow({ where: { id: main.orderId }, select: { targetDate: true } }),
    db.task.findMany({ where: { orderId: main.orderId }, orderBy: { id: "asc" }, select: { id: true, dueDate: true, startDate: true, status: true } }),
    db.milestone.findMany({ where: { orderId: main.orderId }, orderBy: { id: "asc" }, select: { id: true, plannedDate: true, baselineDate: true, status: true } }),
    db.billableItem.findMany({ where: { orderId: main.orderId }, orderBy: { id: "asc" }, select: { id: true, plannedDate: true, status: true } }),
    db.activity.count({ where: { orderId: main.orderId } }),
    db.auditLog.count({ where: { orderId: main.orderId } }),
    db.notification.count(),
  ]);
  return JSON.stringify({ order, tasks, milestones, billables, activities, audits, notifications });
}

describe("Aufgaben anlegen und bearbeiten", () => {
  it("legt nur mit stimmigen Angaben an – und standardmäßig intern", async () => {
    await expect(createOrderTask({ orderId: main.orderId, title: "  " }, lead)).rejects.toThrow(/benennen/);
    await expect(createOrderTask({ orderId: main.orderId, title: "Verdreht", startDate: inDays(5), dueDate: inDays(2) }, lead)).rejects.toThrow(/Beginn liegt nach der Frist/);
    await expect(createOrderTask({ orderId: main.orderId, title: "Zu groß", estimateMinutes: -30 }, lead)).rejects.toThrow(/plausiblen Aufwand/);
    await expect(createOrderTask({ orderId: main.orderId, title: "Fremder Meilenstein", milestoneId: "unbekannt" }, lead)).rejects.toThrow(/Meilenstein gehört nicht/);
    await expect(createOrderTask({ orderId: main.orderId, title: "Fremde Leistung", orderItemId: "unbekannt" }, lead)).rejects.toThrow(/Leistung gehört nicht/);
    await expect(createOrderTask({ orderId: "unbekannt", title: "Ohne Auftrag" }, lead)).rejects.toThrow(/Auftrag wurde nicht gefunden/);
    await expect(createOrderTask({ orderId: main.orderId, title: "Ohne Frist", recurrence: { every: "MONTH", interval: 1 } }, lead)).rejects.toThrow(/braucht eine Frist/);

    const count = await db.task.count({ where: { orderId: main.orderId } });
    const task = await createOrderTask({ orderId: main.orderId, title: "  Favicon einbauen ", checklist: ["Datei anfordern", " ", "Einbauen"] }, lead);
    expect(task).toMatchObject({ title: "Favicon einbauen", customerVisible: false, sourceType: "MANUAL", status: "TODO", createdById: lead.userId });
    expect(parseChecklist(task.checklist).map((e) => e.text)).toEqual(["Datei anfordern", "Einbauen"]);
    expect(await db.task.count({ where: { orderId: main.orderId } })).toBe(count + 1);
    expect(await db.auditLog.count({ where: { entityId: task.id, action: "task.created" } })).toBe(1);

    // In einem abgeschlossenen Auftrag entsteht nichts mehr.
    const { status } = await db.order.findUniqueOrThrow({ where: { id: main.orderId }, select: { status: true } });
    await db.order.update({ where: { id: main.orderId }, data: { status: "COMPLETED" } });
    await expect(createOrderTask({ orderId: main.orderId, title: "Zu spät" }, lead)).rejects.toThrow(/abgeschlossen/);
    await db.order.update({ where: { id: main.orderId }, data: { status } });
    expect(await db.task.count({ where: { orderId: main.orderId } })).toBe(count + 1);
  });

  it("überschreibt beim Speichern keinen neueren Stand", async () => {
    const task = await newTask("Kontaktformular prüfen", { startDate: inDays(1), checklist: ["Pflichtfelder"] });
    const seen = taskFingerprint(task);
    // Abhaken, Zustand und Abhängigkeiten ändern die Fassung der Stammdaten nicht.
    await toggleChecklist({ taskId: task.id, entryId: "c1", done: true });
    await setTaskStatus({ taskId: task.id, status: "DOING" }, lead);
    expect(taskFingerprint(await load(task.id))).toBe(seen);

    await updateTask({ taskId: task.id, patch: { estimateMinutes: 90 }, expectedFingerprint: seen }, lead);
    await expect(updateTask({ taskId: task.id, patch: { title: "Überschrieben" }, expectedFingerprint: seen }, lead)).rejects.toBeInstanceOf(ConflictError);
    const current = await load(task.id);
    expect(current).toMatchObject({ title: "Kontaktformular prüfen", estimateMinutes: 90 });
    await updateTask({ taskId: task.id, patch: { title: "Kontaktformular abnehmen" }, expectedFingerprint: taskFingerprint(current) }, lead);
    expect((await load(task.id)).title).toBe("Kontaktformular abnehmen");

    // „Beginnen“ trägt bei leerem Beginn das Datum ein – ein Formular mit leerem Beginn ist dann veraltet.
    const open = await newTask("Bildunterschriften ergänzen");
    const stale = taskFingerprint(open);
    await setTaskStatus({ taskId: open.id, status: "DOING" }, lead);
    expect(isoDay((await load(open.id)).startDate)).toBe(isoDay(today()));
    await expect(updateTask({ taskId: open.id, patch: { startDate: null }, expectedFingerprint: stale }, lead)).rejects.toBeInstanceOf(ConflictError);
  });

  it("prüft Beginn, Aufwand, Meilenstein und wer die Aufgabe übernehmen kann", async () => {
    const task = await newTask("Bilder zuschneiden", { dueDate: inDays(4) });
    await expect(updateTask({ taskId: task.id, patch: { startDate: inDays(6) } }, lead)).rejects.toThrow(/Beginn liegt nach der Frist/);
    await expect(updateTask({ taskId: task.id, patch: { estimateMinutes: -5 } }, lead)).rejects.toThrow(/plausiblen Aufwand/);
    await expect(updateTask({ taskId: task.id, patch: { title: "  " } }, lead)).rejects.toThrow(/benennen/);
    await expect(updateTask({ taskId: task.id, patch: { milestoneId: "unbekannt" } }, lead)).rejects.toThrow(/Meilenstein gehört nicht/);
    await expect(updateTask({ taskId: task.id, patch: { dueDate: null, recurrence: { every: "DAY", interval: 1 } } }, lead)).rejects.toThrow(/braucht eine Frist/);

    // Der Freelancer gehört nicht zum Team und könnte die Aufgabe nicht öffnen.
    await db.orderMember.deleteMany({ where: { orderId: main.orderId, userId: base.users.freelancer.id } });
    const refused = await updateTask({ taskId: task.id, patch: { assigneeId: base.users.freelancer.id } }, lead).catch((e) => e);
    expect(refused).toBeInstanceOf(ActionError);
    expect((refused as ActionError).message).toMatch(/gehört nicht zum Team/);
    expect((refused as ActionError).fieldErrors).toHaveProperty("assigneeId");
    await db.orderMember.create({ data: { orderId: main.orderId, userId: base.users.freelancer.id } });
    const before = await db.notification.count({ where: { userId: base.users.freelancer.id } });
    await updateTask({ taskId: task.id, patch: { assigneeId: base.users.freelancer.id } }, lead);
    expect((await load(task.id)).assigneeId).toBe(base.users.freelancer.id);
    expect(await db.notification.count({ where: { userId: base.users.freelancer.id } })).toBe(before + 1);
    // Wer alle Aufträge sieht, braucht keine Mitgliedschaft.
    await updateTask({ taskId: task.id, patch: { assigneeId: base.users.accounting.id } }, lead);

    // Sichtbarkeit für den Kunden ist eine bewusste Entscheidung und steht im Protokoll.
    await updateTask({ taskId: task.id, patch: { customerVisible: true } }, lead);
    await updateTask({ taskId: task.id, patch: { customerVisible: false } }, lead);
    const log = await db.auditLog.findMany({ where: { entityId: task.id, action: { in: ["task.published", "task.unpublished"] } }, orderBy: { at: "asc" } });
    expect(log.map((entry) => entry.action)).toEqual(["task.published", "task.unpublished"]);
  });

  it("führt die Checkliste Punkt für Punkt", async () => {
    const task = await newTask("Launch vorbereiten", { checklist: ["Weiterleitungen"] });
    await addChecklistEntry({ taskId: task.id, text: " Formulare testen " });
    await expect(addChecklistEntry({ taskId: task.id, text: "  " })).rejects.toThrow(/benennen/);
    await toggleChecklist({ taskId: task.id, entryId: "c2", done: true });
    expect(parseChecklist((await load(task.id)).checklist)).toEqual([
      { id: "c1", text: "Weiterleitungen", done: false },
      { id: "c2", text: "Formulare testen", done: true },
    ]);
    await removeChecklistEntry({ taskId: task.id, entryId: "c1" });
    await addChecklistEntry({ taskId: task.id, text: "Analyse einbinden" });
    // Kennungen bleiben eindeutig, auch nachdem ein Punkt entfernt wurde.
    expect(parseChecklist((await load(task.id)).checklist).map((e) => [e.id, e.done])).toEqual([
      ["c2", true],
      ["c3", false],
    ]);
  });

  it("löscht nur von Hand angelegte Aufgaben ohne gebuchte Zeit", async () => {
    const manual = await newTask("Versehentlich angelegt");
    const dependent = await newTask("Hängt daran", { dependsOnIds: [manual.id] });
    expect(await deleteTask(manual.id, lead)).toEqual({ deleted: true });
    expect(await db.task.findUnique({ where: { id: manual.id } })).toBeNull();
    expect(await taskHolds(db, dependent.id)).toEqual([]);
    expect(await deleteTask(manual.id, lead)).toEqual({ deleted: false });
    expect(await db.auditLog.count({ where: { entityId: manual.id, action: "task.deleted" } })).toBe(1);

    const booked = await newTask("Mit gebuchter Zeit");
    await logTime({ userId: base.users.lead.id, date: today(), minutes: 30, description: "Vorbereitung", kind: "INTERNAL", taskId: booked.id }, { userId: base.users.lead.id, label: lead.label });
    await expect(deleteTask(booked.id, lead)).rejects.toThrow(/bereits Zeit gebucht/);
    const fromTemplate = await db.task.findFirstOrThrow({ where: { orderId: main.orderId, sourceType: "TEMPLATE" } });
    await expect(deleteTask(fromTemplate.id, lead)).rejects.toThrow(/Vorlage oder Regel/);
    expect(await db.task.count({ where: { id: { in: [booked.id, fromTemplate.id] } } })).toBe(2);
  });
});

describe("Abhängigkeiten", () => {
  it("eine offene Voraussetzung hält Beginn und Abschluss auf – bis sie erledigt ist oder jemand bewusst bestätigt", async () => {
    const first = await newTask("Texte liefern");
    const second = await newTask("Texte einpflegen", { dependsOnIds: [first.id] });
    expect(await taskHolds(db, second.id)).toEqual(["Vorgänger offen: Texte liefern"]);
    const holds = (await orderTaskHolds(db, main.orderId)).get(second.id) ?? [];
    expect(holds).toHaveLength(1);
    expect(holds[0]).toMatchObject({ kind: "DEPENDENCY", waitingOn: "AGENCY" });
    expect(holds[0].href).toContain(`aufgabe=${first.id}`);

    for (const status of ["DOING", "REVIEW", "DONE"] as const) {
      const refused = await setTaskStatus({ taskId: second.id, status }, lead).catch((e) => e);
      expect(refused).toBeInstanceOf(ActionError);
      expect((refused as ActionError).fieldErrors?.holds).toBe("Vorgänger offen: Texte liefern");
    }
    expect(await statusOf(second.id)).toBe("TODO");

    // Bewusst bestätigt: Die Aufgabe beginnt, und das Protokoll hält fest, worüber hinweggegangen wurde.
    await setTaskStatus({ taskId: second.id, status: "DOING", force: true }, lead);
    expect(await statusOf(second.id)).toBe("DOING");
    const started = await db.auditLog.findMany({ where: { entityId: second.id, action: "task.started_despite_hold" } });
    expect(started).toHaveLength(1);
    expect(started[0].after).toEqual({ holds: ["Vorgänger offen: Texte liefern"] });
    // Von „In Arbeit“ nach „In Prüfung“ ist kein Beginn mehr; der Abschluss bleibt gesperrt.
    await setTaskStatus({ taskId: second.id, status: "REVIEW" }, lead);
    await expect(setTaskStatus({ taskId: second.id, status: "DONE" }, lead)).rejects.toThrow(/wartet noch/);

    await setTaskStatus({ taskId: first.id, status: "DONE" }, lead);
    expect(await taskHolds(db, second.id)).toEqual([]);
    expect((await orderTaskHolds(db, main.orderId)).has(second.id)).toBe(false);
    await setTaskStatus({ taskId: second.id, status: "DONE" }, lead);
    expect(await statusOf(second.id)).toBe("DONE");
    expect(await db.auditLog.count({ where: { entityId: second.id, action: "task.completed_despite_hold" } })).toBe(0);
  });

  it("fehlendes Material hält eine Aufgabe genauso auf", async () => {
    const waiting = await db.task.findFirstOrThrow({ where: { orderId: main.orderId, status: "TODO", blockers: { some: { resolvedAt: null } }, dependsOn: { none: {} } }, orderBy: { dueDate: "asc" } });
    const holds = (await orderTaskHolds(db, main.orderId)).get(waiting.id) ?? [];
    expect(holds.length).toBeGreaterThan(0);
    expect(holds.every((hold) => hold.kind !== "DEPENDENCY" && hold.href.startsWith("/") && hold.text.length > 0)).toBe(true);
    await expect(setTaskStatus({ taskId: waiting.id, status: "DOING" }, lead)).rejects.toThrow(/wartet noch/);
    expect(await statusOf(waiting.id)).toBe("TODO");
  });

  it("eine entfallene oder entfernte Voraussetzung hält nichts mehr auf", async () => {
    const first = await newTask("Fotos auswählen");
    const other = await newTask("Bildrechte klären");
    const second = await newTask("Galerie bauen", { dependsOnIds: [first.id, other.id] });
    expect(await taskHolds(db, second.id)).toHaveLength(2);
    await setTaskStatus({ taskId: first.id, status: "CANCELLED" }, lead);
    expect(await taskHolds(db, second.id)).toEqual(["Vorgänger offen: Bildrechte klären"]);
    await removeDependency({ taskId: second.id, dependsOnId: other.id });
    expect(await taskHolds(db, second.id)).toEqual([]);
    await setTaskStatus({ taskId: second.id, status: "DOING" }, lead);
    expect(await statusOf(second.id)).toBe("DOING");
  });

  it("weist Kreise, Selbstbezug und Abhängigkeiten über Aufträge hinweg ab", async () => {
    const a = await newTask("Entwurf");
    const b = await newTask("Abstimmung", { dependsOnIds: [a.id] });
    const c = await newTask("Reinzeichnung", { dependsOnIds: [b.id] });
    // Unmittelbar und über eine Zwischenstation.
    await expect(addDependency({ taskId: a.id, dependsOnId: b.id })).rejects.toThrow(/Kreis/);
    await expect(addDependency({ taskId: a.id, dependsOnId: c.id })).rejects.toThrow(/Kreis/);
    await expect(addDependency({ taskId: a.id, dependsOnId: a.id })).rejects.toThrow(/sich selbst/);
    const loose = await createTask({ title: "Allgemeine Aufgabe ohne Auftrag" }, lead);
    await expect(addDependency({ taskId: c.id, dependsOnId: loose.id })).rejects.toThrow(/innerhalb eines Auftrags/);
    await expect(createOrderTask({ orderId: main.orderId, title: "Fremder Vorgänger", dependsOnIds: [loose.id] }, lead)).rejects.toThrow(/innerhalb eines Auftrags/);
    expect(await db.taskDependency.count({ where: { taskId: a.id } })).toBe(0);
    expect(await db.task.count({ where: { title: "Fremder Vorgänger" } })).toBe(0);
    // Dieselbe Abhängigkeit zweimal gesetzt bleibt eine.
    await addDependency({ taskId: c.id, dependsOnId: a.id });
    await addDependency({ taskId: c.id, dependsOnId: a.id });
    expect(await db.taskDependency.count({ where: { taskId: c.id } })).toBe(2);
  });
});

describe("Wiederkehrende Aufgaben", () => {
  it("erzeugen beim Abschluss genau eine Folgeaufgabe – auch nach Wiederöffnen und erneutem Abschluss", async () => {
    const due = inDays(3);
    const task = await newTask("Suchbegriffe prüfen", { dueDate: due, estimateMinutes: 45, assigneeId: base.users.lead.id, checklist: ["Bericht ziehen", "Ausschlüsse ergänzen"], recurrence: { every: "WEEK", interval: 1 } });
    await toggleChecklist({ taskId: task.id, entryId: "c1", done: true });
    const first = await setTaskStatus({ taskId: task.id, status: "DONE" }, lead);
    expect(first.next).not.toBeNull();
    await setTaskStatus({ taskId: task.id, status: "TODO" }, lead);
    const again = await setTaskStatus({ taskId: task.id, status: "DONE" }, lead);
    expect(again.next).toBeNull();

    const followers = await db.task.findMany({ where: { sourceType: "RECURRENCE", sourceId: task.id } });
    expect(followers).toHaveLength(1);
    const follower = followers[0];
    expect(follower.id).toBe(first.next!.id);
    expect(isoDay(follower.dueDate)).toBe(isoDay(nextOccurrence(due, { every: "WEEK", interval: 1 }, holidays)));
    expect(follower).toMatchObject({ title: "Suchbegriffe prüfen", status: "TODO", estimateMinutes: 45, assigneeId: base.users.lead.id, orderId: main.orderId });
    expect(parseChecklist(follower.checklist).map((e) => e.done)).toEqual([false, false]);

    // Die Folgeaufgabe wiederholt sich ihrerseits – wieder genau einmal.
    const second = await setTaskStatus({ taskId: follower.id, status: "DONE" }, lead);
    expect(second.next).not.toBeNull();
    expect(await db.task.count({ where: { orderId: main.orderId, title: "Suchbegriffe prüfen" } })).toBe(3);
  });

  it("enden am letzten Tag der Wiederholung", async () => {
    const due = inDays(2);
    const task = await newTask("Zwischenstand melden", { dueDate: due, recurrence: { every: "WEEK", interval: 1, until: isoDay(addDays(due, 3)) } });
    const result = await setTaskStatus({ taskId: task.id, status: "DONE" }, lead);
    expect(result.next).toBeNull();
    expect(await db.task.count({ where: { sourceType: "RECURRENCE", sourceId: task.id } })).toBe(0);
  });
});

describe("Meilensteine", () => {
  it("gelten erst als erreicht, wenn nichts mehr offen ist – oder bewusst trotzdem", async () => {
    const kickoff = await milestone("kickoff");
    const refused = await completeMilestone({ milestoneId: kickoff.id }, lead).catch((e) => e);
    expect(refused).toBeInstanceOf(ActionError);
    expect((refused as ActionError).message).toMatch(/Noch offen/);
    expect((await milestone("kickoff")).status).toBe("PLANNED");

    const done = await completeMilestone({ milestoneId: kickoff.id, force: true }, lead);
    expect(done.changed).toBe(true);
    expect((await milestone("kickoff")).status).toBe("DONE");
    // Ein zweiter Klick ändert nichts mehr.
    expect((await completeMilestone({ milestoneId: kickoff.id, force: true }, lead)).changed).toBe(false);
    expect(await db.auditLog.count({ where: { entityId: kickoff.id, action: "milestone.completed" } })).toBe(1);

    await reopenMilestone(kickoff.id, lead);
    const reopened = await milestone("kickoff");
    expect(reopened).toMatchObject({ status: "PLANNED", doneAt: null });
    expect(isoDay(reopened.plannedDate)).toBe(isoDay(kickoff.plannedDate));
  });
});

describe("Terminverschiebung", () => {
  const DAYS = 4;
  const plus = (date: Date | null, days = DAYS) => isoDay(addBusinessDays(date!, days, holidays));

  it("zählt Werktage zwischen zwei Tagen", () => {
    const monday = startOfWeek(inDays(10));
    expect(businessDaysBetween(monday, addDays(monday, 4))).toBe(4);
    expect(businessDaysBetween(addDays(monday, 4), addDays(monday, 7))).toBe(1);
    expect(businessDaysBetween(addDays(monday, 7), addDays(monday, 4))).toBe(-1);
    expect(businessDaysBetween(monday, monday)).toBe(0);
    // Ein Ziel am Wochenende meint den nächsten Werktag, Feiertage zählen nicht.
    expect(businessDaysBetween(monday, addDays(monday, 5))).toBe(5);
    expect(businessDaysBetween(monday, addDays(monday, 2), new Set([isoDay(addDays(monday, 1))]))).toBe(1);
    // Umkehrung von addBusinessDays.
    for (const n of [1, 3, 7, -2, -6]) expect(businessDaysBetween(monday, addBusinessDays(monday, n, holidays), holidays)).toBe(n);
  });

  it("zeigt als Vorschau alle Folgen – und ändert dabei nichts", async () => {
    const content = await milestone("content");
    const before = await planning();
    const preview = await simulateShift(db, { orderId: main.orderId, milestoneId: content.id, days: DAYS });
    expect(await planning()).toBe(before);

    // Meilensteine derselben Leistung ab dem verschobenen rücken mit; frühere und die der anderen Leistung bleiben.
    expect(preview.milestones.map((m) => m.title)).toEqual(["Inhalte vollständig", "Umsetzung abgeschlossen", "Abnahme", "Launch", "Übergabe"]);
    for (const m of preview.milestones) expect(isoDay(m.to)).toBe(plus(m.from));
    // Offene Aufgaben dieser Meilensteine und alles, was – auch mittelbar – davon abhängt.
    expect(preview.tasks.map((t) => t.title)).toEqual([
      "Inhalte der Unterseiten zusammenstellen",
      "Unterseiten umsetzen",
      "Seitentitel und Beschreibungen setzen",
      "Launch-Prüfliste abarbeiten",
      "Website live schalten",
      "Übergabe und Einweisung",
    ]);
    for (const t of preview.tasks) expect(isoDay(t.to)).toBe(plus(t.from));
    // Zieltermin und geplante Schlussrechnung folgen dem letzten Meilenstein der Leistung.
    const last = preview.milestones[preview.milestones.length - 1];
    expect(isoDay(preview.targetDate?.from ?? null)).toBe(isoDay(last.from));
    expect(isoDay(preview.targetDate?.to ?? null)).toBe(isoDay(last.to));
    expect(preview.billables).toHaveLength(1);
    expect(preview.billables[0]).toMatchObject({ title: "Schlussrechnung – Website mit sechs Unterseiten", netCents: 336000 });
    expect(isoDay(preview.billables[0].from)).toBe(isoDay(last.from));
    expect(isoDay(preview.billables[0].to)).toBe(isoDay(last.to));
    // Der Kunde sieht vier der fünf Termine – darauf weist die Vorschau hin.
    expect(preview.notes.some((note) => note.includes("für den Kunden sichtbar"))).toBe(true);
    // Auslastung: nur zugewiesene Aufgaben, je Person die Wochen der alten und der neuen Fristen.
    expect(preview.people.map((p) => p.userId)).toEqual([base.users.lead.id]);
    const mine = preview.tasks.filter((t) => t.assigneeId === base.users.lead.id);
    const weeks = [...new Set(mine.flatMap((t) => [t.from!, t.to!]).map((d) => isoDay(startOfWeek(d))))].sort();
    expect(preview.people[0].weeks.map((w) => isoDay(w.weekStart))).toEqual(weeks);
    const total = (key: "beforeMinutes" | "afterMinutes") => preview.people[0].weeks.reduce((sum, w) => sum + w[key], 0);
    expect(total("afterMinutes")).toBe(total("beforeMinutes"));
  });

  it("übernimmt die Verschiebung genau wie gezeigt und schreibt sie in den Verlauf", async () => {
    const content = await milestone("content");
    const kickoff = await milestone("kickoff");
    const input = { orderId: main.orderId, milestoneId: content.id, days: DAYS };
    const preview = await simulateShift(db, input);
    const untouched = await db.task.findMany({ where: { orderId: main.orderId, id: { notIn: preview.tasks.map((t) => t.id) } }, orderBy: { id: "asc" }, select: { id: true, dueDate: true } });
    const invoices = await db.invoice.count();

    await expect(applyShift({ ...input, reason: "  " }, owner)).rejects.toThrow(/Grund der Verschiebung/);
    const applied = await applyShift({ ...input, reason: "Texte des Kunden kommen später", expectedFingerprint: shiftFingerprint(preview), notifyAssignees: true }, owner);
    expect(shiftFingerprint(applied)).toBe(shiftFingerprint(preview));

    for (const t of preview.tasks) expect(isoDay((await load(t.id)).dueDate)).toBe(isoDay(t.to));
    for (const m of preview.milestones) {
      const row = await db.milestone.findUniqueOrThrow({ where: { id: m.id } });
      expect(isoDay(row.plannedDate)).toBe(isoDay(m.to));
      // Der ursprüngliche Termin bleibt stehen – an ihm wird die Verschiebung gemessen.
      expect(isoDay(row.baselineDate)).toBe(isoDay(m.from));
    }
    expect(isoDay((await db.order.findUniqueOrThrow({ where: { id: main.orderId } })).targetDate)).toBe(isoDay(preview.targetDate!.to));
    const billable = await db.billableItem.findUniqueOrThrow({ where: { id: preview.billables[0].id } });
    expect(isoDay(billable.plannedDate)).toBe(isoDay(preview.billables[0].to));
    // Verschoben wird nur der geplante Zeitpunkt: nichts wird abrechenbar, keine Rechnung entsteht.
    expect(billable.status).toBe("PLANNED");
    expect(await db.invoice.count()).toBe(invoices);
    // Alles andere bleibt, wo es war.
    expect(await db.task.findMany({ where: { id: { in: untouched.map((t) => t.id) } }, orderBy: { id: "asc" }, select: { id: true, dueDate: true } })).toEqual(untouched);
    expect(isoDay((await milestone("kickoff")).plannedDate)).toBe(isoDay(kickoff.plannedDate));

    const entry = await db.activity.findFirstOrThrow({ where: { orderId: main.orderId, type: "STATUS", title: { startsWith: "Termine verschoben" } } });
    expect(entry.title).toBe("Termine verschoben: Inhalte vollständig (+4 Werktage)");
    expect(entry.body).toContain("Grund: Texte des Kunden kommen später");
    expect(entry.body).toContain(`Launch: ${formatDay(preview.milestones[3].from)} → ${formatDay(preview.milestones[3].to)}`);
    expect(entry.body).toContain("Zieltermin:");
    expect(entry.visibility).toBe("INTERNAL");
    expect(await db.auditLog.count({ where: { orderId: main.orderId, action: "schedule.shifted" } })).toBe(1);
    // Die zuständige Person erfährt ihre neuen Fristen samt Grund.
    const note = await db.notification.findFirstOrThrow({ where: { userId: base.users.lead.id, title: { contains: "neue Fristen" } } });
    expect(note.body).toContain("Grund: Texte des Kunden kommen später");

    // Dieselbe Vorschau ein zweites Mal übernehmen: Die Planung ist inzwischen eine andere.
    const state = await planning();
    await expect(applyShift({ ...input, reason: "Doppelt gesendet", expectedFingerprint: shiftFingerprint(preview) }, owner)).rejects.toBeInstanceOf(ConflictError);
    expect(await planning()).toBe(state);
  });

  it("zieht Termine auch vor – Zieltermin und Schlussrechnung kommen mit", async () => {
    const launch = await milestone("launch");
    const preview = await simulateShift(db, { orderId: main.orderId, milestoneId: launch.id, days: -2 });
    expect(preview.milestones.map((m) => m.title)).toEqual(["Launch", "Übergabe"]);
    expect(isoDay(preview.milestones[0].to)).toBe(plus(launch.plannedDate, -2));
    expect(preview.tasks.map((t) => t.title)).toEqual(["Launch-Prüfliste abarbeiten", "Website live schalten", "Übergabe und Einweisung"]);
    for (const t of preview.tasks) expect(isoDay(t.to)).toBe(plus(t.from, -2));
    expect(isoDay(preview.targetDate?.to ?? null)).toBe(isoDay(preview.milestones[1].to));
    expect(isoDay(preview.billables[0]?.to ?? null)).toBe(isoDay(preview.milestones[1].to));
  });

  it("verschiebt mit einer Aufgabe alles, was von ihr abhängt – Erledigtes und Unabhängiges bleibt", async () => {
    const a = await newTask("Farbwelt abstimmen", { startDate: inDays(2), dueDate: inDays(5) });
    const b = await newTask("Bildsprache festlegen", { dueDate: inDays(7), dependsOnIds: [a.id] });
    const c = await newTask("Musterseite bauen", { dueDate: inDays(9), dependsOnIds: [b.id] });
    const finished = await newTask("Moodboard sammeln", { dueDate: inDays(6), dependsOnIds: [a.id] });
    await setTaskStatus({ taskId: finished.id, status: "DONE", force: true }, lead);
    const independent = await newTask("Impressum prüfen", { dueDate: inDays(6) });
    const undated = await createOrderTask({ orderId: main.orderId, title: "Irgendwann aufräumen" }, lead);

    const input = { orderId: main.orderId, taskId: a.id, days: 3 };
    const before = await planning();
    const preview = await simulateShift(db, input);
    expect(await planning()).toBe(before);
    expect(preview.tasks.map((t) => t.id)).toEqual([a.id, b.id, c.id]);
    expect(preview.milestones).toEqual([]);
    expect(preview.targetDate).toBeNull();
    expect(preview.billables).toEqual([]);

    // Die Rechteprüfung läuft in der Transaktion: Lehnt sie ab, ändert sich nichts.
    await expect(
      applyShift({ ...input, reason: "Abstimmung verzögert sich", guard: () => { throw new ActionError("Das übernimmt die Auftragsführung."); } }, lead),
    ).rejects.toThrow(/Auftragsführung/);
    expect(await planning()).toBe(before);

    // Hat sich die Planung seit der Vorschau geändert, wird nicht blind übernommen.
    await updateTask({ taskId: b.id, patch: { dueDate: inDays(8) } }, lead);
    await expect(applyShift({ ...input, reason: "Abstimmung verzögert sich", expectedFingerprint: shiftFingerprint(preview) }, lead)).rejects.toBeInstanceOf(ConflictError);
    expect(isoDay((await load(a.id)).dueDate)).toBe(isoDay(inDays(5)));

    const fresh = await simulateShift(db, input);
    await applyShift({ ...input, reason: "Abstimmung verzögert sich", expectedFingerprint: shiftFingerprint(fresh) }, lead);
    expect(isoDay((await load(a.id)).dueDate)).toBe(plus(inDays(5), 3));
    expect(isoDay((await load(a.id)).startDate)).toBe(plus(inDays(2), 3));
    expect(isoDay((await load(b.id)).dueDate)).toBe(plus(inDays(8), 3));
    expect(isoDay((await load(c.id)).dueDate)).toBe(plus(inDays(9), 3));
    expect(isoDay((await load(finished.id)).dueDate)).toBe(isoDay(inDays(6)));
    expect(isoDay((await load(independent.id)).dueDate)).toBe(isoDay(inDays(6)));
    const entry = await db.activity.findFirstOrThrow({ where: { orderId: main.orderId, type: "STATUS", title: { startsWith: "Termine verschoben: Farbwelt abstimmen" } } });
    expect(entry.body).toContain(`Farbwelt abstimmen: ${formatDay(inDays(5))} → ${formatDay(addBusinessDays(inDays(5), 3, holidays))}`);

    // Was sich nicht verschieben lässt, sagt es deutlich.
    await expect(simulateShift(db, { orderId: main.orderId, taskId: undated.id, days: 2 })).rejects.toThrow(/noch keine Frist/);
    await expect(simulateShift(db, { orderId: main.orderId, taskId: finished.id, days: 2 })).rejects.toThrow(/bereits erledigt/);
    await expect(simulateShift(db, { orderId: main.orderId, taskId: a.id, days: 0 })).rejects.toThrow(/ganzen Werktagen/);
    await expect(simulateShift(db, { orderId: main.orderId, taskId: a.id, days: 1.5 })).rejects.toThrow(/ganzen Werktagen/);
    await expect(simulateShift(db, { orderId: main.orderId, days: 2 })).rejects.toThrow(/Aufgabe oder einen Meilenstein/);
  });

  it("eine Aufgabe, die hinter ihren Meilenstein rutscht, nimmt ihn mit", async () => {
    const design = await milestone("design");
    const task = await newTask("Bildauswahl abstimmen", { dueDate: design.plannedDate, milestoneId: design.id });
    const stays = await simulateShift(db, { orderId: main.orderId, taskId: task.id, days: -1 });
    expect(stays.milestones).toEqual([]);
    const preview = await simulateShift(db, { orderId: main.orderId, taskId: task.id, days: 2 });
    expect(preview.milestones).toHaveLength(1);
    expect(preview.milestones[0]).toMatchObject({ id: design.id, customerVisible: true });
    expect(isoDay(preview.milestones[0].to)).toBe(plus(design.plannedDate, 2));
    // Der Zieltermin liegt später und bleibt.
    expect(preview.targetDate).toBeNull();
    expect(preview.notes.some((note) => note.includes("für den Kunden sichtbar"))).toBe(true);
  });

  it("rechnet die Wochenlast der betroffenen Person mit Abwesenheit und Reservierung", async () => {
    // Ein Freitag ohne Feiertag, dem ein Montag ohne Feiertag folgt.
    let friday = addDays(startOfWeek(today()), 7 + 4);
    while (holidays.has(isoDay(friday)) || holidays.has(isoDay(addDays(friday, 3)))) friday = addDays(friday, 7);
    const monday = addDays(friday, 3);
    const person = base.users.accounting;
    const task = await newTask("Rechnungsanschrift klären", { dueDate: friday, estimateMinutes: 120, assigneeId: person.id });
    await newTask("Ohne Schätzung", { dueDate: friday, assigneeId: person.id });
    await db.absence.create({ data: { userId: person.id, fromDate: monday, toDate: monday, kind: "Urlaub" } });
    await db.capacityReservation.create({ data: { userId: person.id, weekStart: monday, minutes: 60 } });

    const preview = await simulateShift(db, { orderId: main.orderId, taskId: task.id, days: 1 });
    expect(isoDay(preview.tasks[0].to)).toBe(isoDay(monday));
    const workDays = (weekStart: Date, absent: string[] = []) => [0, 1, 2, 3, 4].map((d) => addDays(weekStart, d)).filter((d) => !isWeekend(d) && !holidays.has(isoDay(d)) && !absent.includes(isoDay(d))).length;
    const { weeklyMinutes } = await db.user.findUniqueOrThrow({ where: { id: person.id }, select: { weeklyMinutes: true } });
    expect(preview.people).toHaveLength(1);
    expect(preview.people[0]).toMatchObject({ userId: person.id, name: person.name });
    expect(preview.people[0].weeks).toEqual([
      { weekStart: startOfWeek(friday), week: expect.any(Number), availableMinutes: Math.round((weeklyMinutes * workDays(startOfWeek(friday))) / 5), beforeMinutes: 120, afterMinutes: 0, absence: null },
      { weekStart: monday, week: expect.any(Number), availableMinutes: Math.round((weeklyMinutes * workDays(monday, [isoDay(monday)])) / 5), beforeMinutes: 60, afterMinutes: 180, absence: `Urlaub ${formatDay(monday)}` },
    ]);
    expect(preview.notes).toContain(`„Rechnungsanschrift klären“ fiele auf ${formatDay(monday)} – ${person.name} ist dann abwesend (Urlaub).`);
  });
});
