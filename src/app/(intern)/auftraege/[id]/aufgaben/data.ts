import "server-only";
import { cache } from "react";
import { addDays, addMonths, clock, endOfMonth, isoDay, parseDay, startOfMonth, startOfWeek, toDay } from "@/lib/dates";
import { db } from "@/lib/db";
import { ActionError } from "@/lib/errors";
import { pageParam, param, paramOf, queryString, type RawParams } from "@/lib/params";
import { businessDaysBetween, orderTaskHolds, parseChecklist, parseRecurrence, recurrenceLabel, shiftFingerprint, simulateShift, taskFingerprint, type ShiftPreview, type TaskHold } from "@/server/tasks";
import type { Prisma, TaskStatus } from "@/generated/prisma/client";

// Abfragen des Aufgabenreiters. Die Seite hat den Zugriff auf den Auftrag bereits geprüft
// (`loadOrderFile`); jede Abfrage hier ist zusätzlich fest an diesen Auftrag gebunden.

export const VIEWS = ["liste", "board", "kalender"] as const;
export type TaskView = (typeof VIEWS)[number];

export const OPEN_STATUS: TaskStatus[] = ["TODO", "DOING", "REVIEW"];
const STATUS_FILTER = ["alle", "TODO", "DOING", "REVIEW", "DONE", "CANCELLED"] as const;

export const PAGE_SIZE = 40;
/** So viele Karten zeigt eine Spalte des Boards; der Rest steht in der Liste. */
export const COLUMN_LIMIT = 30;

/** Parameter, die keine Filterung sind und deshalb nicht zu einer gespeicherten Ansicht gehören. */
export const TRANSIENT_PARAMS = ["seite", "aufgabe", "verschieben", "tage", "auf", "monat"];

export interface TaskFilters {
  view: TaskView;
  q: string;
  /** "", "ich", "niemand" oder die ID einer Person. */
  assignee: string;
  /** "" = alle offenen. */
  status: "" | (typeof STATUS_FILTER)[number];
  /** "", "ohne" oder die ID eines Meilensteins. */
  milestone: string;
  overdue: boolean;
  waiting: boolean;
  page: number;
  /** Anzahl gesetzter Filter (ohne Darstellung). */
  active: number;
}

export function readFilters(raw: RawParams): TaskFilters {
  const q = (param(raw, "q") ?? "").slice(0, 80);
  const assignee = (param(raw, "zustaendig") ?? "").slice(0, 64);
  const statusRaw = param(raw, "zustand") ?? "";
  const status = ((STATUS_FILTER as readonly string[]).includes(statusRaw) ? statusRaw : "") as TaskFilters["status"];
  const milestone = (param(raw, "meilenstein") ?? "").slice(0, 64);
  const overdue = param(raw, "ueberfaellig") === "1";
  const waiting = param(raw, "wartet") === "1";
  return {
    view: paramOf(raw, "ansicht", VIEWS, "liste"),
    q,
    assignee,
    status,
    milestone,
    overdue,
    waiting,
    page: pageParam(raw),
    active: [q, assignee, status, milestone, overdue, waiting].filter(Boolean).length,
  };
}

/** Die Filterung als stabile Zeichenkette – Grundlage für feste und gespeicherte Ansichten. */
export function filterQuery(raw: RawParams): string {
  return queryString(raw, TRANSIENT_PARAMS);
}

export interface Viewer {
  userId: string;
  today: Date;
  /** Darf jede Aufgabe ändern (`tasks.manage`), sonst nur die eigenen. */
  manage: boolean;
}

export interface TaskRow {
  id: string;
  title: string;
  status: TaskStatus;
  assignee: { id: string; name: string } | null;
  startDate: Date | null;
  dueDate: Date | null;
  completedAt: Date | null;
  estimateMinutes: number | null;
  /** Gebuchte Minuten aller Personen; null, wenn nichts gebucht ist. */
  bookedMinutes: number | null;
  milestoneId: string | null;
  milestoneTitle: string | null;
  checklist: { done: number; total: number };
  recurrence: string | null;
  customerVisible: boolean;
  holds: TaskHold[];
  late: boolean;
  /** Die angemeldete Person darf Zustand und Checkliste ändern. */
  canChange: boolean;
}

const rowSelect = {
  id: true,
  title: true,
  status: true,
  startDate: true,
  dueDate: true,
  completedAt: true,
  estimateMinutes: true,
  milestoneId: true,
  checklist: true,
  recurrence: true,
  customerVisible: true,
  assigneeId: true,
  assignee: { select: { id: true, name: true } },
  milestone: { select: { title: true } },
} satisfies Prisma.TaskSelect;

type RawRow = Prisma.TaskGetPayload<{ select: typeof rowSelect }>;

/** Was im ganzen Auftrag wartet und was gebucht ist – je Anfrage einmal ermittelt. */
export const loadTaskContext = cache(async (orderId: string) => {
  const [holds, booked] = await Promise.all([
    orderTaskHolds(db, orderId),
    db.timeEntry.groupBy({ by: ["taskId"], where: { task: { orderId }, running: false }, _sum: { minutes: true } }),
  ]);
  const bookedByTask = new Map<string, number>();
  for (const b of booked) if (b.taskId) bookedByTask.set(b.taskId, b._sum.minutes ?? 0);
  return { holds, bookedByTask };
});

type TaskContext = Awaited<ReturnType<typeof loadTaskContext>>;

function toRow(task: RawRow, ctx: TaskContext, viewer: Viewer): TaskRow {
  const checklist = parseChecklist(task.checklist);
  const open = OPEN_STATUS.includes(task.status);
  const recurrence = parseRecurrence(task.recurrence);
  return {
    id: task.id,
    title: task.title,
    status: task.status,
    assignee: task.assignee,
    startDate: task.startDate,
    dueDate: task.dueDate,
    completedAt: task.completedAt,
    estimateMinutes: task.estimateMinutes,
    bookedMinutes: ctx.bookedByTask.get(task.id) ?? null,
    milestoneId: task.milestoneId,
    milestoneTitle: task.milestone?.title ?? null,
    checklist: { done: checklist.filter((c) => c.done).length, total: checklist.length },
    recurrence: recurrence ? recurrenceLabel(recurrence) : null,
    customerVisible: task.customerVisible,
    holds: open ? (ctx.holds.get(task.id) ?? []) : [],
    late: open && !!task.dueDate && task.dueDate < viewer.today,
    canChange: viewer.manage || task.assigneeId === viewer.userId,
  };
}

function taskWhere(orderId: string, f: TaskFilters, ctx: TaskContext, viewer: Viewer, opts: { anyStatus?: boolean } = {}): Prisma.TaskWhereInput {
  const and: Prisma.TaskWhereInput[] = [{ orderId }];
  if (f.q) and.push({ OR: [{ title: { contains: f.q, mode: "insensitive" } }, { description: { contains: f.q, mode: "insensitive" } }] });
  if (f.assignee === "ich") and.push({ assigneeId: viewer.userId });
  else if (f.assignee === "niemand") and.push({ assigneeId: null });
  else if (f.assignee) and.push({ assigneeId: f.assignee });
  if (f.milestone === "ohne") and.push({ milestoneId: null });
  else if (f.milestone) and.push({ milestoneId: f.milestone });
  if (!opts.anyStatus) {
    if (f.status === "") and.push({ status: { in: OPEN_STATUS } });
    else if (f.status !== "alle") and.push({ status: f.status });
  }
  if (f.overdue) and.push({ status: { in: OPEN_STATUS }, dueDate: { lt: viewer.today } });
  if (f.waiting) and.push({ status: { in: OPEN_STATUS }, id: { in: [...ctx.holds.keys()] } });
  return { AND: and };
}

/** Liste: nach Meilenstein geordnet, seitenweise. */
export async function loadTaskList(orderId: string, f: TaskFilters, viewer: Viewer) {
  const ctx = await loadTaskContext(orderId);
  const where = taskWhere(orderId, f, ctx, viewer);
  const [total, rows] = await Promise.all([
    db.task.count({ where }),
    db.task.findMany({
      where,
      // Aufgaben ohne Meilenstein stehen am Ende (PostgreSQL ordnet fehlende Werte aufsteigend zuletzt ein).
      orderBy: [{ milestone: { plannedDate: "asc" } }, { milestone: { sortOrder: "asc" } }, { milestoneId: "asc" }, { dueDate: "asc" }, { sortOrder: "asc" }, { id: "asc" }],
      skip: (f.page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      select: rowSelect,
    }),
  ]);
  return { total, rows: rows.map((r) => toRow(r, ctx, viewer)) };
}

export interface BoardColumn {
  status: "TODO" | "DOING" | "REVIEW" | "DONE";
  total: number;
  cards: TaskRow[];
}

/** Board: je Zustand eine Spalte; „Erledigt“ zeigt die zuletzt abgeschlossenen. */
export async function loadBoard(orderId: string, f: TaskFilters, viewer: Viewer): Promise<BoardColumn[]> {
  const ctx = await loadTaskContext(orderId);
  const where = taskWhere(orderId, f, ctx, viewer, { anyStatus: true });
  const statuses = ["TODO", "DOING", "REVIEW", "DONE"] as const;
  return Promise.all(
    statuses.map(async (status) => {
      const columnWhere: Prisma.TaskWhereInput = { AND: [where, { status }] };
      const [total, cards] = await Promise.all([
        db.task.count({ where: columnWhere }),
        db.task.findMany({
          where: columnWhere,
          orderBy: status === "DONE" ? [{ completedAt: "desc" }, { id: "asc" }] : [{ dueDate: "asc" }, { sortOrder: "asc" }, { id: "asc" }],
          take: status === "DONE" ? 8 : COLUMN_LIMIT,
          select: rowSelect,
        }),
      ]);
      return { status, total, cards: cards.map((r) => toRow(r, ctx, viewer)) };
    }),
  );
}

export interface CalendarEntry {
  kind: "TASK" | "MILESTONE" | "MEETING";
  id: string;
  title: string;
  /** Uhrzeit einer Besprechung. */
  time: string | null;
  done: boolean;
  late: boolean;
  waiting: boolean;
  assignee: string | null;
}

export interface CalendarDay {
  date: Date;
  inMonth: boolean;
  weekend: boolean;
  today: boolean;
  holiday: string | null;
  entries: CalendarEntry[];
}

export function readMonth(raw: RawParams, today: Date): Date {
  const value = param(raw, "monat");
  const parsed = value && /^\d{4}-\d{2}$/.test(value) ? parseDay(`${value}-01`) : null;
  return parsed ?? startOfMonth(today);
}

/** Kalender: Fälligkeiten, Meilensteine und Besprechungen des Auftrags im Monatsraster (Montag bis Sonntag). */
export async function loadCalendar(orderId: string, f: TaskFilters, viewer: Viewer, month: Date) {
  const ctx = await loadTaskContext(orderId);
  const gridStart = startOfWeek(startOfMonth(month));
  const gridEnd = addDays(startOfWeek(endOfMonth(month)), 6);
  const where = taskWhere(orderId, f, ctx, viewer);
  const personal = !!f.assignee || f.overdue || f.waiting || !!f.q;
  const [tasks, undated, milestones, meetings, holidays] = await Promise.all([
    db.task.findMany({ where: { AND: [where, { dueDate: { gte: gridStart, lte: gridEnd } }] }, orderBy: [{ dueDate: "asc" }, { sortOrder: "asc" }, { id: "asc" }], take: 400, select: rowSelect }),
    db.task.count({ where: { AND: [where, { dueDate: null }] } }),
    // Meilensteine und Besprechungen gehören zum Auftrag, nicht zu einer Person: Sie bleiben stehen,
    // solange nicht ausdrücklich nach einem anderen Meilenstein gefiltert wird.
    db.milestone.findMany({
      where: { orderId, status: { not: "CANCELLED" }, plannedDate: { gte: gridStart, lte: gridEnd }, ...(f.milestone && f.milestone !== "ohne" ? { id: f.milestone } : {}) },
      orderBy: [{ plannedDate: "asc" }, { sortOrder: "asc" }],
      select: { id: true, title: true, plannedDate: true, status: true },
    }),
    f.milestone || personal
      ? Promise.resolve([])
      : db.meeting.findMany({ where: { orderId, status: { in: ["PLANNED", "HELD"] }, scheduledAt: { gte: gridStart, lt: addDays(gridEnd, 1) } }, orderBy: { scheduledAt: "asc" }, select: { id: true, title: true, scheduledAt: true, status: true } }),
    db.holiday.findMany({ where: { date: { gte: gridStart, lte: gridEnd } }, select: { date: true, name: true } }),
  ]);
  const holidayOf = new Map(holidays.map((h) => [isoDay(h.date), h.name]));
  const byDay = new Map<string, CalendarEntry[]>();
  const add = (date: Date, entry: CalendarEntry) => byDay.set(isoDay(date), [...(byDay.get(isoDay(date)) ?? []), entry]);
  for (const m of milestones) {
    add(m.plannedDate!, { kind: "MILESTONE", id: m.id, title: m.title, time: null, done: m.status === "DONE", late: m.status === "PLANNED" && m.plannedDate! < viewer.today, waiting: false, assignee: null });
  }
  for (const meeting of meetings) {
    add(toDay(meeting.scheduledAt), { kind: "MEETING", id: meeting.id, title: meeting.title, time: clock(meeting.scheduledAt), done: meeting.status === "HELD", late: false, waiting: false, assignee: null });
  }
  for (const task of tasks) {
    const row = toRow(task, ctx, viewer);
    add(task.dueDate!, { kind: "TASK", id: row.id, title: row.title, time: null, done: row.status === "DONE" || row.status === "CANCELLED", late: row.late, waiting: row.holds.length > 0, assignee: row.assignee?.name ?? null });
  }
  const days: CalendarDay[] = [];
  for (let date = gridStart; date <= gridEnd; date = addDays(date, 1)) {
    const weekday = date.getUTCDay();
    days.push({
      date,
      inMonth: date.getUTCMonth() === month.getUTCMonth(),
      weekend: weekday === 0 || weekday === 6,
      today: isoDay(date) === isoDay(viewer.today),
      holiday: holidayOf.get(isoDay(date)) ?? null,
      entries: byDay.get(isoDay(date)) ?? [],
    });
  }
  return { days, undated, previous: addMonths(month, -1), next: addMonths(month, 1), truncated: tasks.length >= 400 };
}

const SOURCE_LABEL: Record<string, string> = {
  MANUAL: "Von Hand angelegt",
  TEMPLATE: "Aus der Vorlage des Arbeitsablaufs",
  CONTRACT_PERIOD: "Laufende Betreuung",
  APPROVAL_ITEM: "Regel: Änderungswunsch des Kunden",
  APPROVAL_REQUEST: "Regel: Freigabe erteilt",
  COMMENT: "Aus einem Kommentar am Entwurf",
  CHANGE_REQUEST: "Aus einem bestätigten Nachtrag",
  MEETING: "Aus einer Besprechung",
  RULE_PROJECT_FINISHED: "Regel: Projekt abgeschlossen",
  RECURRENCE: "Wiederholung",
};

/** Eine Aufgabe mit allem, was ihre Akte zeigt. Liefert null, wenn sie nicht zu diesem Auftrag gehört. */
export async function loadTaskDetail(orderId: string, taskId: string, viewer: Viewer, opts: { seeAllTime: boolean }) {
  const task = await db.task.findFirst({
    where: { id: taskId, orderId },
    include: {
      assignee: { select: { id: true, name: true } },
      milestone: { select: { id: true, title: true, plannedDate: true, status: true } },
      orderItem: { select: { id: true, title: true } },
      dependsOn: { include: { dependsOn: { select: { id: true, title: true, status: true, dueDate: true } } } },
      requiredBy: { include: { task: { select: { id: true, title: true, status: true, dueDate: true } } } },
      timeEntries: { where: { running: false }, orderBy: [{ date: "desc" }, { createdAt: "desc" }], select: { id: true, userId: true, date: true, minutes: true, description: true, kind: true, user: { select: { name: true } } } },
      contractPeriod: { select: { periodStart: true } },
    },
  });
  if (!task) return null;
  const ctx = await loadTaskContext(orderId);
  const [people, previous, successor] = await Promise.all([
    db.user.findMany({ where: { id: { in: [task.createdById, task.completedById].filter((id): id is string => !!id) } }, select: { id: true, name: true } }),
    task.sourceType === "RECURRENCE" && task.sourceId ? db.task.findFirst({ where: { id: task.sourceId, orderId }, select: { id: true, title: true } }) : null,
    db.task.findFirst({ where: { orderId, sourceType: "RECURRENCE", sourceId: task.id }, select: { id: true, dueDate: true } }),
  ]);
  const nameOf = new Map(people.map((p) => [p.id, p.name]));
  const open = OPEN_STATUS.includes(task.status);
  const ownEntries = task.timeEntries.filter((e) => e.userId === viewer.userId);
  const visibleEntries = opts.seeAllTime ? task.timeEntries : ownEntries;
  const bookedMinutes = task.timeEntries.reduce((sum, e) => sum + e.minutes, 0);
  const recurrence = parseRecurrence(task.recurrence);
  return {
    id: task.id,
    title: task.title,
    description: task.description,
    status: task.status,
    assignee: task.assignee,
    startDate: task.startDate,
    dueDate: task.dueDate,
    completedAt: task.completedAt,
    completedBy: task.completedById ? (nameOf.get(task.completedById) ?? null) : null,
    estimateMinutes: task.estimateMinutes,
    bookedMinutes,
    milestone: task.milestone,
    orderItem: task.orderItem,
    customerVisible: task.customerVisible,
    checklist: parseChecklist(task.checklist),
    recurrence,
    recurrenceLabel: recurrence ? recurrenceLabel(recurrence) : null,
    successor,
    version: taskFingerprint(task),
    holds: open ? (ctx.holds.get(task.id) ?? []) : [],
    late: open && !!task.dueDate && task.dueDate < viewer.today,
    dependsOn: task.dependsOn.map((d) => d.dependsOn).sort((a, b) => a.title.localeCompare(b.title, "de")),
    requiredBy: task.requiredBy.map((d) => d.task).sort((a, b) => a.title.localeCompare(b.title, "de")),
    time: {
      entries: visibleEntries.slice(0, 12),
      hiddenCount: visibleEntries.length > 12 ? visibleEntries.length - 12 : 0,
      /** Minuten anderer Personen, deren Einträge hier nicht einzeln erscheinen. */
      othersMinutes: opts.seeAllTime ? 0 : bookedMinutes - ownEntries.reduce((sum, e) => sum + e.minutes, 0),
      count: task.timeEntries.length,
    },
    origin: {
      type: task.sourceType,
      label: SOURCE_LABEL[task.sourceType] ?? "Automatisch angelegt",
      sourceId: task.sourceId,
      previous,
      period: task.contractPeriod?.periodStart ?? null,
      createdBy: task.createdById ? (nameOf.get(task.createdById) ?? null) : null,
      createdAt: task.createdAt,
    },
    isOwn: task.assigneeId === viewer.userId,
    /** Löschen ist nur für von Hand angelegte Aufgaben ohne gebuchte Zeit möglich. */
    deletable: task.sourceType === "MANUAL" && task.timeEntries.length === 0,
  };
}

export type TaskDetail = NonNullable<Awaited<ReturnType<typeof loadTaskDetail>>>;

/** Aufgaben des Auftrags, die als Vorgänger in Frage kommen (für Auswahlfelder). */
export const loadTaskOptions = cache(async (orderId: string) =>
  db.task.findMany({ where: { orderId, status: { not: "CANCELLED" } }, orderBy: [{ dueDate: "asc" }, { sortOrder: "asc" }, { id: "asc" }], take: 300, select: { id: true, title: true, status: true } }),
);

/** Meilensteine mit dem Stand ihrer Aufgaben. */
export async function loadMilestoneProgress(orderId: string) {
  const counts = await db.task.groupBy({ by: ["milestoneId", "status"], where: { orderId, milestoneId: { not: null }, status: { not: "CANCELLED" } }, _count: { _all: true } });
  const progress = new Map<string, { open: number; done: number }>();
  for (const c of counts) {
    if (!c.milestoneId) continue;
    const entry = progress.get(c.milestoneId) ?? { open: 0, done: 0 };
    if (c.status === "DONE") entry.done += c._count._all;
    else entry.open += c._count._all;
    progress.set(c.milestoneId, entry);
  }
  return progress;
}

/** Die nächsten Besprechungen des Auftrags – feste Termine neben den Meilensteinen. */
export async function loadUpcomingMeetings(orderId: string, today: Date) {
  return db.meeting.findMany({ where: { orderId, status: "PLANNED", scheduledAt: { gte: today } }, orderBy: { scheduledAt: "asc" }, take: 4, select: { id: true, title: true, scheduledAt: true, customerVisible: true } });
}

export interface ShiftSubject {
  kind: "MILESTONE" | "TASK";
  id: string;
  title: string;
  date: Date;
}

export type ShiftState =
  | { state: "gone"; message: string }
  | { state: "input"; subject: ShiftSubject; key: string; message: string | null }
  | { state: "preview"; subject: ShiftSubject; key: string; days: number; newDate: Date; preview: ShiftPreview; stand: string };

/**
 * Liest die gewünschte Verschiebung aus der Adresse (`verschieben=m-<Meilenstein>|a-<Aufgabe>`,
 * dazu `tage=<Werktage>` oder `auf=<Datum>`) und berechnet die Vorschau. Geändert wird nichts.
 */
export async function loadShift(orderId: string, raw: RawParams): Promise<ShiftState | null> {
  const key = param(raw, "verschieben");
  if (!key) return null;
  const match = /^([ma])-([A-Za-z0-9_-]{1,40})$/.exec(key);
  if (!match) return { state: "gone", message: "Diese Verschiebung lässt sich nicht zuordnen." };
  let subject: ShiftSubject | null = null;
  if (match[1] === "m") {
    const milestone = await db.milestone.findFirst({ where: { id: match[2], orderId }, select: { id: true, title: true, plannedDate: true, status: true } });
    if (!milestone) return { state: "gone", message: "Dieser Meilenstein gehört nicht zu diesem Auftrag." };
    if (milestone.status !== "PLANNED") return { state: "gone", message: `„${milestone.title}“ ist bereits erreicht. Verschieben lassen sich nur geplante Meilensteine.` };
    if (!milestone.plannedDate) return { state: "gone", message: `„${milestone.title}“ hat noch keinen Termin.` };
    subject = { kind: "MILESTONE", id: milestone.id, title: milestone.title, date: milestone.plannedDate };
  } else {
    const task = await db.task.findFirst({ where: { id: match[2], orderId }, select: { id: true, title: true, dueDate: true, status: true } });
    if (!task) return { state: "gone", message: "Diese Aufgabe gehört nicht zu diesem Auftrag." };
    if (!OPEN_STATUS.includes(task.status)) return { state: "gone", message: `„${task.title}“ ist bereits erledigt. Verschieben lassen sich nur offene Aufgaben.` };
    if (!task.dueDate) return { state: "gone", message: `„${task.title}“ hat noch keine Frist. Tragen Sie zuerst eine Frist ein.` };
    subject = { kind: "TASK", id: task.id, title: task.title, date: task.dueDate };
  }
  const holidays = new Set((await db.holiday.findMany({ select: { date: true } })).map((h) => isoDay(h.date)));
  const rawDays = param(raw, "tage");
  const rawDate = param(raw, "auf");
  let days: number | null = null;
  if (rawDays !== undefined) {
    const n = Number(rawDays.replace("−", "-"));
    if (!Number.isInteger(n) || Math.abs(n) > 250) return { state: "input", subject, key, message: "Bitte die Verschiebung in ganzen Werktagen angeben (höchstens 250)." };
    days = n;
  } else if (rawDate !== undefined) {
    const target = parseDay(rawDate);
    if (!target) return { state: "input", subject, key, message: "Bitte ein gültiges Datum angeben." };
    days = businessDaysBetween(subject.date, target, holidays);
    if (Math.abs(days) > 250) return { state: "input", subject, key, message: "So weit lässt sich ein Termin nicht in einem Schritt verschieben (höchstens 250 Werktage)." };
  }
  if (days === null) return { state: "input", subject, key, message: null };
  if (days === 0) return { state: "input", subject, key, message: "Der neue Termin entspricht dem bisherigen. Wählen Sie einen anderen Tag." };
  try {
    const preview = await simulateShift(db, { orderId, days, ...(subject.kind === "MILESTONE" ? { milestoneId: subject.id } : { taskId: subject.id }) });
    const moved = subject.kind === "MILESTONE" ? preview.milestones.find((m) => m.id === subject!.id)?.to : preview.tasks.find((t) => t.id === subject!.id)?.to;
    return { state: "preview", subject, key, days, newDate: moved ?? subject.date, preview, stand: shiftFingerprint(preview) };
  } catch (error) {
    if (error instanceof ActionError) return { state: "input", subject, key, message: error.message };
    throw error;
  }
}
