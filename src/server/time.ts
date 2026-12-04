import "server-only";
import { companyScope, orderScope } from "@/lib/access";
import { addDays, isoDay, isWeekend, startOfMonth, startOfWeek, today } from "@/lib/dates";
import { db, type Db, type Tx } from "@/lib/db";
import { ActionError } from "@/lib/errors";
import { hasPermission } from "@/lib/permissions";
import type { SessionUser } from "@/lib/session";
import { checkContingent, ensurePeriod } from "@/server/contracts";
import type { Prisma, TimeEntry, TimeKind } from "@/generated/prisma/client";

// Zeiterfassung. Zeit auf einer laufenden Betreuung wird dem Vertragsmonat des Buchungstags
// zugeordnet; nur abrechenbare Zeit zählt gegen das Kontingent, Kulanz und Internes nicht.

export interface TimeActor {
  userId: string;
  label: string;
  /** Darf Zeiten anderer Personen bearbeiten (Projektleitung, Inhaber). */
  manageOthers?: boolean;
}

export const ACTIVITY_TYPES = ["Allgemein", "Konzeption", "Design", "Umsetzung", "Text", "Kampagnenpflege", "Auswertung", "Abstimmung", "Support", "Verwaltung"] as const;

export const TIME_KIND_LABELS: Record<TimeKind, string> = {
  BILLABLE: "Abrechenbar",
  INTERNAL: "Intern",
  GOODWILL: "Kulanz",
};

export interface TimeInput {
  userId: string;
  date: Date;
  minutes: number;
  description: string;
  kind: TimeKind;
  activityType?: string | null;
  orderId?: string | null;
  orderItemId?: string | null;
  taskId?: string | null;
  ticketId?: string | null;
  companyId?: string | null;
}

interface Target {
  orderId: string | null;
  orderItemId: string | null;
  taskId: string | null;
  ticketId: string | null;
  companyId: string | null;
  contractPeriodId: string | null;
}

/** Ordnet eine Buchung Auftrag, Leistung, Kunde und – bei laufender Betreuung – dem Vertragsmonat zu. */
async function resolveTarget(input: Pick<TimeInput, "orderId" | "orderItemId" | "taskId" | "ticketId" | "companyId" | "date">): Promise<Target> {
  let orderId = input.orderId ?? null;
  let orderItemId = input.orderItemId ?? null;
  let companyId = input.companyId ?? null;
  let contractPeriodId: string | null = null;
  // Aufgaben der Einrichtung (aus der Vorlage, ohne Monatsbezug) gehören zum Projektstart und
  // zählen nicht gegen das Monatskontingent der späteren Betreuung.
  let setupWork = false;
  if (input.taskId) {
    const task = await db.task.findUnique({ where: { id: input.taskId }, select: { orderId: true, orderItemId: true, contractPeriodId: true, sourceType: true } });
    if (!task) throw new ActionError("Die Aufgabe wurde nicht gefunden.");
    orderId = orderId ?? task.orderId;
    orderItemId = orderItemId ?? task.orderItemId;
    setupWork = task.sourceType === "TEMPLATE" && !task.contractPeriodId;
  }
  if (input.ticketId) {
    const ticket = await db.ticket.findUnique({ where: { id: input.ticketId }, select: { orderId: true, companyId: true, managedSite: { select: { contract: { select: { orderId: true, orderItemId: true } } } } } });
    if (!ticket) throw new ActionError("Das Ticket wurde nicht gefunden.");
    companyId = companyId ?? ticket.companyId;
    orderId = orderId ?? ticket.orderId ?? ticket.managedSite?.contract?.orderId ?? null;
    orderItemId = orderItemId ?? ticket.managedSite?.contract?.orderItemId ?? null;
  }
  if (orderItemId) {
    const item = await db.orderItem.findUnique({ where: { id: orderItemId }, select: { orderId: true, contract: { select: { id: true, status: true, startDate: true } } } });
    if (!item) throw new ActionError("Die Leistung wurde nicht gefunden.");
    if (orderId && item.orderId !== orderId) throw new ActionError("Die Leistung gehört nicht zu diesem Auftrag.");
    orderId = item.orderId;
    if (item.contract && item.contract.startDate <= input.date && !setupWork) {
      const existing = await db.contractPeriod.findUnique({ where: { contractId_periodStart: { contractId: item.contract.id, periodStart: startOfMonth(input.date) } }, select: { id: true } });
      contractPeriodId = existing?.id ?? (await ensurePeriod(item.contract.id, input.date)).period?.id ?? null;
    }
  }
  if (orderId) {
    const order = await db.order.findUnique({ where: { id: orderId }, select: { companyId: true } });
    if (!order) throw new ActionError("Der Auftrag wurde nicht gefunden.");
    companyId = order.companyId;
  }
  return { orderId, orderItemId, taskId: input.taskId ?? null, ticketId: input.ticketId ?? null, companyId, contractPeriodId };
}

function validate(minutes: number, description: string, date: Date) {
  if (!Number.isInteger(minutes) || minutes <= 0) throw new ActionError("Bitte eine Dauer über 0 angeben.", { minutes: "Dauer fehlt." });
  if (minutes > 16 * 60) throw new ActionError("Mehr als 16 Stunden an einem Tag lassen sich nicht in einem Eintrag buchen.", { minutes: "Höchstens 16 Stunden." });
  if (!description.trim()) throw new ActionError("Bitte beschreiben Sie kurz, woran gearbeitet wurde.", { description: "Beschreibung fehlt." });
  if (isoDay(date) > isoDay(today())) throw new ActionError("Zeiten lassen sich nicht für die Zukunft buchen.", { date: "Datum liegt in der Zukunft." });
}

/** Bucht Zeit. Die Zuordnung zum Vertragsmonat und die Prüfung des Kontingents geschehen automatisch. */
export async function logTime(input: TimeInput, actor: TimeActor) {
  if (input.userId !== actor.userId && !actor.manageOthers) throw new ActionError("Zeiten anderer Personen dürfen Sie nicht buchen.");
  validate(input.minutes, input.description, input.date);
  const user = await db.user.findUnique({ where: { id: input.userId }, select: { costRateCents: true, active: true } });
  if (!user?.active) throw new ActionError("Die Person wurde nicht gefunden.");
  const target = await resolveTarget(input);
  const entry = await db.timeEntry.create({
    data: {
      userId: input.userId,
      date: input.date,
      minutes: input.minutes,
      description: input.description.trim(),
      kind: input.kind,
      activityType: input.activityType || "Allgemein",
      costRateCents: user.costRateCents,
      ...target,
    },
  });
  if (entry.contractPeriodId && entry.kind === "BILLABLE") await checkContingent(entry.contractPeriodId, new Date());
  return entry;
}

export interface TimePatch {
  date?: Date;
  minutes?: number;
  description?: string;
  kind?: TimeKind;
  activityType?: string;
  orderId?: string | null;
  orderItemId?: string | null;
  taskId?: string | null;
  /** Kunde eines Eintrags ohne Auftrag. */
  companyId?: string | null;
}

async function loadEditable(entryId: string, actor: TimeActor) {
  const entry = await db.timeEntry.findUnique({ where: { id: entryId } });
  if (!entry) throw new ActionError("Der Zeiteintrag wurde nicht gefunden.");
  if (entry.userId !== actor.userId && !actor.manageOthers) throw new ActionError("Diesen Zeiteintrag dürfen Sie nicht ändern.");
  if (entry.billedKey) throw new ActionError("Dieser Zeiteintrag ist bereits abgerechnet und kann nicht mehr geändert werden.");
  return entry;
}

export async function updateTime(input: { entryId: string; patch: TimePatch }, actor: TimeActor) {
  const entry = await loadEditable(input.entryId, actor);
  if (entry.running) throw new ActionError("Die Zeitmessung läuft noch. Bitte zuerst stoppen.");
  const next = {
    date: input.patch.date ?? entry.date,
    minutes: input.patch.minutes ?? entry.minutes,
    description: input.patch.description ?? entry.description,
    kind: input.patch.kind ?? entry.kind,
    activityType: input.patch.activityType ?? entry.activityType,
    orderId: input.patch.orderId !== undefined ? input.patch.orderId : entry.orderId,
    orderItemId: input.patch.orderItemId !== undefined ? input.patch.orderItemId : entry.orderItemId,
    taskId: input.patch.taskId !== undefined ? input.patch.taskId : entry.taskId,
    companyId: input.patch.companyId !== undefined ? input.patch.companyId : entry.companyId,
  };
  validate(next.minutes, next.description, next.date);
  // Wechselt der Auftrag, gilt die bisherige Leistung nicht weiter.
  if (input.patch.orderId !== undefined && input.patch.orderId !== entry.orderId && input.patch.orderItemId === undefined) next.orderItemId = null;
  const target = await resolveTarget({ ...next, ticketId: entry.ticketId });
  const updated = await db.timeEntry.update({ where: { id: entry.id }, data: { date: next.date, minutes: next.minutes, description: next.description.trim(), kind: next.kind, activityType: next.activityType, ...target } });
  for (const periodId of new Set([entry.contractPeriodId, updated.contractPeriodId])) if (periodId) await checkContingent(periodId, new Date());
  return updated;
}

export async function deleteTime(entryId: string, actor: TimeActor) {
  const entry = await loadEditable(entryId, actor);
  await db.timeEntry.delete({ where: { id: entry.id } });
}

/** Die laufende Zeitmessung einer Person, falls vorhanden. */
export async function runningTimer(client: Db, userId: string) {
  return client.timeEntry.findFirst({
    where: { userId, running: true },
    orderBy: { startedAt: "desc" },
    include: { order: { select: { id: true, number: true, title: true } }, task: { select: { id: true, title: true } } },
  });
}

/** Gemessene Dauer in vollen Minuten – vom Start bis jetzt (oder bis zum angegebenen Ende). */
export function timerMinutes(startedAt: Date | null, end: Date = new Date()): number {
  return startedAt ? Math.max(0, Math.floor((end.getTime() - startedAt.getTime()) / 60000)) : 0;
}

/** Je Person läuft höchstens eine Messung: Start und Stopp derselben Person laufen nacheinander. */
async function lockTimers(tx: Tx, userId: string) {
  await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR NO KEY UPDATE`;
}

async function stopRunning(tx: Tx, userId: string, description?: string): Promise<TimeEntry[]> {
  const running = await tx.timeEntry.findMany({ where: { userId, running: true }, orderBy: { startedAt: "asc" } });
  const end = new Date();
  const stopped: TimeEntry[] = [];
  for (const entry of running) {
    const minutes = Math.max(1, Math.round((end.getTime() - (entry.startedAt ?? end).getTime()) / 60000));
    stopped.push(await tx.timeEntry.update({ where: { id: entry.id }, data: { running: false, endedAt: end, minutes: Math.min(minutes, 16 * 60), description: description?.trim() || entry.description } }));
  }
  return stopped;
}

/**
 * Startet die Zeitmessung. Eine bereits laufende Messung wird vorher gestoppt und gebucht –
 * auch wenn zwei Starts gleichzeitig eintreffen, läuft danach genau eine.
 */
export async function startTimer(input: Omit<TimeInput, "minutes" | "date" | "kind"> & { kind?: TimeKind }, actor: TimeActor) {
  if (input.userId !== actor.userId) throw new ActionError("Die Zeitmessung startet jede Person für sich selbst.");
  const user = await db.user.findUnique({ where: { id: input.userId }, select: { costRateCents: true, active: true } });
  if (!user?.active) throw new ActionError("Die Person wurde nicht gefunden.");
  const date = today();
  const target = await resolveTarget({ ...input, date });
  const { entry, stopped } = await db.$transaction(async (tx) => {
    await lockTimers(tx, input.userId);
    const stopped = await stopRunning(tx, input.userId);
    const entry = await tx.timeEntry.create({
      data: { userId: input.userId, date, minutes: 0, startedAt: new Date(), running: true, description: input.description?.trim() ?? "", kind: input.kind ?? "BILLABLE", activityType: input.activityType || "Allgemein", costRateCents: user.costRateCents, ...target },
    });
    return { entry, stopped };
  });
  for (const previous of stopped) if (previous.contractPeriodId && previous.kind === "BILLABLE") await checkContingent(previous.contractPeriodId, new Date());
  return entry;
}

/** Stoppt die laufende Zeitmessung und bucht die Dauer (mindestens eine Minute, höchstens 16 Stunden). */
export async function stopTimer(userId: string, actor: TimeActor, description?: string) {
  if (userId !== actor.userId && !actor.manageOthers) throw new ActionError("Diese Zeitmessung dürfen Sie nicht stoppen.");
  const stopped = await db.$transaction(async (tx) => {
    await lockTimers(tx, userId);
    return stopRunning(tx, userId, description);
  });
  for (const entry of stopped) if (entry.contractPeriodId && entry.kind === "BILLABLE") await checkContingent(entry.contractPeriodId, new Date());
  return stopped[stopped.length - 1] ?? null;
}

/** Verwirft die laufende Zeitmessung, ohne etwas zu buchen (versehentlich gestartet). */
export async function discardTimer(userId: string, actor: TimeActor): Promise<number> {
  if (userId !== actor.userId) throw new ActionError("Diese Zeitmessung dürfen Sie nicht verwerfen.");
  const removed = await db.timeEntry.deleteMany({ where: { userId, running: true } });
  return removed.count;
}

export interface TimeSummary {
  totalMinutes: number;
  billableMinutes: number;
  internalMinutes: number;
  goodwillMinutes: number;
  costCents: number;
}

export function summarize(entries: { minutes: number; kind: TimeKind; costRateCents: number | null }[]): TimeSummary {
  const out: TimeSummary = { totalMinutes: 0, billableMinutes: 0, internalMinutes: 0, goodwillMinutes: 0, costCents: 0 };
  for (const e of entries) {
    out.totalMinutes += e.minutes;
    if (e.kind === "BILLABLE") out.billableMinutes += e.minutes;
    else if (e.kind === "INTERNAL") out.internalMinutes += e.minutes;
    else out.goodwillMinutes += e.minutes;
    out.costCents += Math.round((e.minutes * (e.costRateCents ?? 0)) / 60);
  }
  return out;
}

// ── Zugriff ─────────────────────────────────────────────────────────────────

/** Filter für Zeiteinträge, die eine Person sehen darf: die eigenen – mit „Alle Zeiten ansehen“ auch die der anderen, soweit der Auftrag für sie sichtbar ist. */
export function timeScope(user: SessionUser): Prisma.TimeEntryWhereInput {
  if (!hasPermission(user, "time.view_all")) return { userId: user.id };
  if (hasPermission(user, "orders.view_all")) return {};
  return { OR: [{ userId: user.id }, { orderId: null }, { order: { is: orderScope(user) } }] };
}

/**
 * Prüft, ob die Person auf dieses Ziel buchen darf: Auftrag, Leistung, Aufgabe und Kunde müssen
 * für sie freigeschaltet sein. Freie Mitarbeitende buchen ausschließlich auf ihren Auftrag.
 */
export async function assertBookable(user: SessionUser, target: { orderId?: string | null; orderItemId?: string | null; taskId?: string | null; companyId?: string | null }): Promise<void> {
  let orderId = target.orderId ?? null;
  if (target.taskId) {
    const task = await db.task.findUnique({ where: { id: target.taskId }, select: { orderId: true } });
    if (!task) throw new ActionError("Die Aufgabe wurde nicht gefunden.", { taskId: "Nicht gefunden." });
    if (orderId && task.orderId !== orderId) throw new ActionError("Die Aufgabe gehört nicht zu diesem Auftrag.", { taskId: "Gehört zu einem anderen Auftrag." });
    orderId = task.orderId ?? orderId;
  }
  if (target.orderItemId) {
    const item = await db.orderItem.findUnique({ where: { id: target.orderItemId }, select: { orderId: true } });
    if (!item) throw new ActionError("Die Leistung wurde nicht gefunden.", { orderItemId: "Nicht gefunden." });
    if (orderId && item.orderId !== orderId) throw new ActionError("Die Leistung gehört nicht zu diesem Auftrag.", { orderItemId: "Gehört zu einem anderen Auftrag." });
    orderId = item.orderId;
  }
  if (orderId) {
    const order = await db.order.findFirst({ where: { AND: [{ id: orderId }, orderScope(user)] }, select: { id: true } });
    if (!order) throw new ActionError("Dieser Auftrag ist nicht vorhanden oder für Sie nicht freigeschaltet.", { orderId: "Nicht freigeschaltet." });
    return;
  }
  if (user.role === "FREELANCER") throw new ActionError("Bitte wählen Sie Ihren Auftrag. Freie Mitarbeitende buchen ausschließlich auf den zugewiesenen Auftrag.", { orderId: "Auftrag fehlt." });
  if (target.companyId) {
    const company = await db.company.findFirst({ where: { AND: [{ id: target.companyId }, companyScope(user)] }, select: { id: true } });
    if (!company) throw new ActionError("Dieser Kunde ist nicht vorhanden oder für Sie nicht freigeschaltet.", { companyId: "Nicht freigeschaltet." });
  }
}

// ── Wochenansicht ───────────────────────────────────────────────────────────

export interface WeekDay {
  date: Date;
  minutes: number;
  billableMinutes: number;
  /** Sollzeit des Tages: Wochenstunden verteilt auf Montag bis Freitag. */
  targetMinutes: number;
  /** Feiertag oder Abwesenheit – der Tag hat keine Sollzeit. */
  off: string | null;
}

export interface WeekOverview {
  weekStart: Date;
  weekEnd: Date;
  days: WeekDay[];
  totalMinutes: number;
  billableMinutes: number;
  internalMinutes: number;
  goodwillMinutes: number;
  targetMinutes: number;
}

/** Woche einer Person: Tages- und Wochensummen gegen die Sollzeit (ohne Feiertage und Abwesenheiten). */
export async function weekOverview(client: Db, userId: string, day: Date): Promise<WeekOverview> {
  const weekStart = startOfWeek(day);
  const weekEnd = addDays(weekStart, 6);
  const [user, entries, holidays, absences] = await Promise.all([
    client.user.findUnique({ where: { id: userId }, select: { weeklyMinutes: true } }),
    client.timeEntry.findMany({ where: { userId, running: false, date: { gte: weekStart, lte: weekEnd } }, select: { date: true, minutes: true, kind: true } }),
    client.holiday.findMany({ where: { date: { gte: weekStart, lte: weekEnd } }, select: { date: true, name: true } }),
    client.absence.findMany({ where: { userId, fromDate: { lte: weekEnd }, toDate: { gte: weekStart } }, select: { fromDate: true, toDate: true, kind: true } }),
  ]);
  const perDay = Math.round((user?.weeklyMinutes ?? 0) / 5);
  const holidayName = new Map(holidays.map((h) => [isoDay(h.date), h.name]));
  const days: WeekDay[] = [];
  for (let i = 0; i < 7; i++) {
    const date = addDays(weekStart, i);
    const key = isoDay(date);
    const own = entries.filter((e) => isoDay(e.date) === key);
    const off = holidayName.get(key) ?? absences.find((a) => a.fromDate <= date && a.toDate >= date)?.kind ?? null;
    days.push({
      date,
      minutes: own.reduce((acc, e) => acc + e.minutes, 0),
      billableMinutes: own.filter((e) => e.kind === "BILLABLE").reduce((acc, e) => acc + e.minutes, 0),
      targetMinutes: isWeekend(date) || off ? 0 : perDay,
      off: isWeekend(date) ? null : off,
    });
  }
  const sum = (kind: TimeKind) => entries.filter((e) => e.kind === kind).reduce((acc, e) => acc + e.minutes, 0);
  return {
    weekStart,
    weekEnd,
    days,
    totalMinutes: days.reduce((acc, d) => acc + d.minutes, 0),
    billableMinutes: sum("BILLABLE"),
    internalMinutes: sum("INTERNAL"),
    goodwillMinutes: sum("GOODWILL"),
    targetMinutes: days.reduce((acc, d) => acc + d.targetMinutes, 0),
  };
}
