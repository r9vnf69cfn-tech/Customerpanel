import "server-only";
import { orderScope } from "@/lib/access";
import { audit } from "@/lib/audit";
import { addDays, daysBetween, formatDayShort, formatPeriod, isoDay, isoWeek, startOfWeek, today as todayFn } from "@/lib/dates";
import { loadAgency } from "@/lib/settings";
import { isWorkingDay, workWeek } from "@/lib/work-week";
import { db } from "@/lib/db";
import { ActionError } from "@/lib/errors";
import { formatDuration } from "@/lib/money";
import { hasPermission, type RoleKey } from "@/lib/permissions";
import type { SessionUser } from "@/lib/session";
import { notify } from "@/server/notify";

// Kapazitätsplanung.
//
// Verfügbar ist die vereinbarte Wochenarbeitszeit, anteilig für die Arbeitstage der Woche, die
// weder Feiertag noch Abwesenheit sind. Verplant sind die Aufwandsschätzungen der offenen Aufgaben,
// die in der Woche fällig werden, plus reservierte Zeit. Überfällige offene Aufgaben zählen in die
// laufende Woche. Aufgaben ohne Schätzung fehlen in der Rechnung und werden deshalb genannt.

export const ABSENCE_KINDS = ["Urlaub", "Krankheit", "Fortbildung", "Sonstiges"] as const;

/** Rollen, die Projektarbeit übernehmen und deshalb in der Auslastung erscheinen. */
export const PLANNING_ROLES: RoleKey[] = ["OWNER", "PROJECT_LEAD", "STAFF", "FREELANCER"];

const OPEN_TASK = ["TODO", "DOING", "REVIEW"] as const;

export interface CapacityActor {
  userId: string;
  label: string;
}

export interface CapacityTask {
  id: string;
  title: string;
  dueDate: Date;
  estimateMinutes: number | null;
  overdue: boolean;
  /** Auftrag, soweit der Betrachter ihn sehen darf. */
  order: { id: string; number: string; company: string } | null;
  href: string | null;
}

export interface CapacityReservationRow {
  id: string;
  minutes: number;
  note: string | null;
  order: { id: string; number: string; title: string } | null;
}

export interface PersonWeek {
  weekStart: Date;
  week: number;
  workDays: number;
  availableMinutes: number;
  taskMinutes: number;
  reservedMinutes: number;
  plannedMinutes: number;
  /** Fällige Aufgaben ohne Aufwandsschätzung. */
  unestimated: number;
  /** Abwesenheiten und Feiertage dieser Woche in Worten. */
  off: string[];
  tasks: CapacityTask[];
  /** Aufgaben in Aufträgen, die der Betrachter nicht sehen darf – gezählt, aber nicht gezeigt. */
  hiddenTasks: number;
  reservations: CapacityReservationRow[];
}

export interface PersonCapacity {
  user: { id: string; name: string; role: RoleKey; title: string | null; weeklyMinutes: number };
  weeks: PersonWeek[];
}

export interface AbsenceRow {
  id: string;
  userId: string;
  userName: string;
  fromDate: Date;
  toDate: Date;
  kind: string;
  note: string | null;
  substitute: { id: string; name: string } | null;
}

export interface CapacityWeekTotal {
  weekStart: Date;
  week: number;
  availableMinutes: number;
  plannedMinutes: number;
  unestimated: number;
  overbooked: string[];
}

/**
 * Auslastung je Person und Woche.
 * `userIds` begrenzt auf bestimmte Personen (z. B. nur den Betrachter); ohne Angabe das Projektteam.
 */
export async function loadCapacity(viewer: SessionUser, opts: { from: Date; weeks: number; userIds?: string[] }): Promise<PersonCapacity[]> {
  const today = todayFn();
  const firstWeek = startOfWeek(opts.from);
  const weeks = Math.max(1, Math.min(opts.weeks, 26));
  const lastDay = addDays(firstWeek, weeks * 7 - 1);
  const includesToday = firstWeek <= today && today <= lastDay;

  const people = await db.user.findMany({
    where: opts.userIds ? { id: { in: opts.userIds }, active: true, role: { not: "CLIENT" } } : { active: true, role: { in: PLANNING_ROLES } },
    orderBy: { name: "asc" },
    select: { id: true, name: true, role: true, title: true, weeklyMinutes: true },
  });
  if (people.length === 0) return [];
  const ids = people.map((p) => p.id);

  const [absences, holidays, tasks, reservations] = await Promise.all([
    db.absence.findMany({ where: { userId: { in: ids }, toDate: { gte: firstWeek }, fromDate: { lte: lastDay } }, select: { userId: true, fromDate: true, toDate: true, kind: true } }),
    db.holiday.findMany({ where: { date: { gte: firstWeek, lte: lastDay } }, select: { date: true, name: true } }),
    db.task.findMany({
      where: { assigneeId: { in: ids }, status: { in: [...OPEN_TASK] }, dueDate: includesToday ? { lte: lastDay } : { gte: firstWeek, lte: lastDay } },
      orderBy: [{ dueDate: "asc" }, { title: "asc" }],
      select: { id: true, title: true, dueDate: true, estimateMinutes: true, assigneeId: true, orderId: true, order: { select: { id: true, number: true, company: { select: { name: true } } } } },
    }),
    db.capacityReservation.findMany({
      where: { userId: { in: ids }, weekStart: { gte: firstWeek, lte: lastDay } },
      orderBy: { weekStart: "asc" },
      select: { id: true, userId: true, weekStart: true, minutes: true, note: true, order: { select: { id: true, number: true, title: true } } },
    }),
  ]);
  // Aufträge, die der Betrachter sehen darf: nur für sie erscheinen Titel und Verweise.
  const orderIds = [...new Set([...tasks.map((t) => t.orderId), ...reservations.map((r) => r.order?.id)].filter((id): id is string => !!id))];
  const visibleOrders = orderIds.length ? await db.order.findMany({ where: { AND: [orderScope(viewer), { id: { in: orderIds } }] }, select: { id: true } }) : [];
  const holidayByDay = new Map(holidays.map((h) => [isoDay(h.date), h.name]));
  // Arbeitstage laut Einstellungen (Arbeitszeiten und Feiertage); die Wochenstunden verteilen sich gleichmäßig darauf.
  const week = workWeek((await loadAgency()).workingHours.days);
  const visible = new Set(visibleOrders.map((o) => o.id));
  // Interne Aufgaben ohne Auftrag sieht, wer plant – und jede Person ihre eigenen.
  const seesInternal = hasPermission(viewer, "capacity.view") || hasPermission(viewer, "tasks.manage");

  return people.map((person) => {
    const mineAbsences = absences.filter((a) => a.userId === person.id);
    const personWeeks: PersonWeek[] = [];
    for (let w = 0; w < weeks; w++) {
      const weekStart = addDays(firstWeek, w * 7);
      const weekEnd = addDays(weekStart, 6);
      const isCurrent = weekStart <= today && today <= weekEnd;
      let workDays = 0;
      const off: string[] = [];
      const absentDays = new Map<string, number>();
      for (let d = 0; d < 7; d++) {
        const date = addDays(weekStart, d);
        if (!isWorkingDay(week, date)) continue;
        const holiday = holidayByDay.get(isoDay(date));
        if (holiday) {
          off.push(`${holiday} (${formatDayShort(date)})`);
          continue;
        }
        const absence = mineAbsences.find((a) => a.fromDate <= date && a.toDate >= date);
        if (absence) {
          absentDays.set(absence.kind, (absentDays.get(absence.kind) ?? 0) + 1);
          continue;
        }
        workDays++;
      }
      for (const [kind, days] of absentDays) off.unshift(`${kind}: ${days} ${days === 1 ? "Tag" : "Tage"}`);
      const availableMinutes = Math.round((person.weeklyMinutes * workDays) / week.days);

      const weekTasks = tasks.filter((t) => t.assigneeId === person.id && t.dueDate && ((t.dueDate >= weekStart && t.dueDate <= weekEnd) || (isCurrent && t.dueDate < weekStart)));
      const shown: CapacityTask[] = [];
      let hiddenTasks = 0;
      for (const t of weekTasks) {
        const canSee = t.orderId ? visible.has(t.orderId) : seesInternal || person.id === viewer.id;
        if (!canSee) {
          hiddenTasks++;
          continue;
        }
        shown.push({
          id: t.id,
          title: t.title,
          dueDate: t.dueDate!,
          estimateMinutes: t.estimateMinutes,
          overdue: t.dueDate! < today,
          order: t.order ? { id: t.order.id, number: t.order.number, company: t.order.company.name } : null,
          href: t.orderId ? `/auftraege/${t.orderId}/aufgaben?aufgabe=${t.id}#aufgabe-${t.id}` : person.id === viewer.id ? `/heute?aufgabe=${t.id}#aufgabe-${t.id}` : null,
        });
      }
      const taskMinutes = weekTasks.reduce((sum, t) => sum + (t.estimateMinutes ?? 0), 0);
      const weekReservations = reservations.filter((r) => r.userId === person.id && isoDay(r.weekStart) === isoDay(weekStart));
      const reservedMinutes = weekReservations.reduce((sum, r) => sum + r.minutes, 0);
      personWeeks.push({
        weekStart,
        week: isoWeek(weekStart),
        workDays,
        availableMinutes,
        taskMinutes,
        reservedMinutes,
        plannedMinutes: taskMinutes + reservedMinutes,
        unestimated: weekTasks.filter((t) => t.estimateMinutes == null).length,
        off,
        tasks: shown,
        hiddenTasks,
        reservations: weekReservations.map((r) => ({ id: r.id, minutes: r.minutes, note: r.order && !visible.has(r.order.id) ? null : r.note, order: r.order && visible.has(r.order.id) ? r.order : null })),
      });
    }
    return { user: { id: person.id, name: person.name, role: person.role as RoleKey, title: person.title, weeklyMinutes: person.weeklyMinutes }, weeks: personWeeks };
  });
}

/** Summe über mehrere Personen je Woche – für die Tagesansicht. */
export function totalsByWeek(people: PersonCapacity[]): CapacityWeekTotal[] {
  const first = people[0];
  if (!first) return [];
  return first.weeks.map((week, index) => {
    const overbooked: string[] = [];
    let availableMinutes = 0;
    let plannedMinutes = 0;
    let unestimated = 0;
    for (const person of people) {
      const w = person.weeks[index];
      availableMinutes += w.availableMinutes;
      plannedMinutes += w.plannedMinutes;
      unestimated += w.unestimated;
      if (w.plannedMinutes > w.availableMinutes && w.plannedMinutes > 0) overbooked.push(person.user.name);
    }
    return { weekStart: week.weekStart, week: week.week, availableMinutes, plannedMinutes, unestimated, overbooked };
  });
}

// ── Abwesenheiten ──────────────────────────────────────────────────────────

export async function listAbsences(opts: { from: Date; to: Date; userIds?: string[] }): Promise<AbsenceRow[]> {
  const rows = await db.absence.findMany({
    where: { toDate: { gte: opts.from }, fromDate: { lte: opts.to }, ...(opts.userIds ? { userId: { in: opts.userIds } } : {}) },
    orderBy: [{ fromDate: "asc" }, { toDate: "asc" }],
    select: { id: true, userId: true, fromDate: true, toDate: true, kind: true, note: true, substituteId: true, user: { select: { name: true } } },
  });
  const substituteIds = [...new Set(rows.map((r) => r.substituteId).filter((id): id is string => !!id))];
  const substitutes = substituteIds.length ? await db.user.findMany({ where: { id: { in: substituteIds } }, select: { id: true, name: true } }) : [];
  const byId = new Map(substitutes.map((s) => [s.id, s]));
  return rows.map((r) => ({ id: r.id, userId: r.userId, userName: r.user.name, fromDate: r.fromDate, toDate: r.toDate, kind: r.kind, note: r.note, substitute: r.substituteId ? (byId.get(r.substituteId) ?? null) : null }));
}

export interface AbsenceInput {
  userId: string;
  fromDate: Date;
  toDate: Date;
  kind: string;
  note?: string | null;
  substituteId?: string | null;
}

/** Trägt eine Abwesenheit ein. Überschneidungen derselben Person werden abgelehnt, die Vertretung erfährt davon. */
export async function addAbsence(input: AbsenceInput, actor: CapacityActor) {
  if (input.toDate < input.fromDate) throw new ActionError("Das Ende liegt vor dem Beginn.", { toDate: "Bitte prüfen." });
  if (daysBetween(input.fromDate, input.toDate) > 366) throw new ActionError("Eine Abwesenheit kann höchstens ein Jahr dauern.", { toDate: "Bitte prüfen." });
  if (!(ABSENCE_KINDS as readonly string[]).includes(input.kind)) throw new ActionError("Diese Art der Abwesenheit gibt es nicht.", { kind: "Bitte wählen." });
  if (input.substituteId && input.substituteId === input.userId) throw new ActionError("Die Vertretung muss eine andere Person sein.", { substituteId: "Bitte neu wählen." });
  const [person, substitute] = await Promise.all([
    db.user.findFirst({ where: { id: input.userId, active: true, role: { not: "CLIENT" } }, select: { id: true, name: true } }),
    input.substituteId ? db.user.findFirst({ where: { id: input.substituteId, active: true, role: { not: "CLIENT" } }, select: { id: true, name: true } }) : Promise.resolve(null),
  ]);
  if (!person) throw new ActionError("Die Person wurde nicht gefunden.", { userId: "Bitte neu wählen." });
  if (input.substituteId && !substitute) throw new ActionError("Die Vertretung wurde nicht gefunden.", { substituteId: "Bitte neu wählen." });

  const absence = await db.$transaction(async (tx) => {
    const overlap = await tx.absence.findFirst({ where: { userId: person.id, fromDate: { lte: input.toDate }, toDate: { gte: input.fromDate } }, select: { fromDate: true, toDate: true, kind: true } });
    if (overlap) throw new ActionError(`Für ${formatPeriod(overlap.fromDate, overlap.toDate)} ist bereits „${overlap.kind}“ eingetragen.`, { fromDate: "Überschneidet sich." });
    const created = await tx.absence.create({ data: { userId: person.id, fromDate: input.fromDate, toDate: input.toDate, kind: input.kind, note: input.note?.trim() || null, substituteId: substitute?.id ?? null } });
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "absence.created", entityType: "Absence", entityId: created.id, summary: `Abwesenheit eingetragen: ${person.name}, ${input.kind} ${formatPeriod(input.fromDate, input.toDate)}`, after: { userId: person.id, kind: input.kind, from: isoDay(input.fromDate), to: isoDay(input.toDate), substituteId: substitute?.id ?? null } }, tx);
    return created;
  });
  if (substitute && substitute.id !== actor.userId) {
    await notify({ userId: substitute.id, type: "ASSIGNMENT", title: `Vertretung für ${person.name}`, body: `${input.kind} ${formatPeriod(input.fromDate, input.toDate)}. Der Stand der Aufträge steht in der Vertretungsansicht.`, link: `/kalender/vertretung?person=${person.id}` });
  }
  return absence;
}

export async function removeAbsence(absenceId: string, actor: CapacityActor) {
  const absence = await db.absence.findUnique({ where: { id: absenceId }, include: { user: { select: { name: true } } } });
  if (!absence) return null;
  await db.absence.delete({ where: { id: absence.id } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "absence.removed", entityType: "Absence", entityId: absence.id, summary: `Abwesenheit entfernt: ${absence.user.name}, ${absence.kind} ${formatPeriod(absence.fromDate, absence.toDate)}`, before: { userId: absence.userId, kind: absence.kind, from: isoDay(absence.fromDate), to: isoDay(absence.toDate) } });
  return absence;
}

// ── Reservierte Zeit ───────────────────────────────────────────────────────

export interface ReservationInput {
  userId: string;
  /** Beliebiger Tag der ersten Woche. */
  weekOf: Date;
  /** Anzahl aufeinanderfolgender Wochen (1–26). */
  weeks?: number;
  minutes: number;
  orderId?: string | null;
  note?: string | null;
}

/**
 * Reserviert Zeit einer Person je Woche – für einen Auftrag oder allgemein (z. B. Akquise).
 * Je Person, Woche und Auftrag gibt es genau eine Reservierung; erneutes Speichern ersetzt den Wert.
 */
export async function reserveCapacity(input: ReservationInput, actor: CapacityActor) {
  const weeks = Math.max(1, Math.min(input.weeks ?? 1, 26));
  if (!Number.isInteger(input.minutes) || input.minutes <= 0) throw new ActionError("Bitte eine Dauer über 0 angeben.", { minutes: "Dauer fehlt." });
  if (input.minutes > 80 * 60) throw new ActionError("Mehr als 80 Stunden je Woche lassen sich nicht reservieren.", { minutes: "Bitte prüfen." });
  const person = await db.user.findFirst({ where: { id: input.userId, active: true, role: { not: "CLIENT" } }, select: { id: true, name: true } });
  if (!person) throw new ActionError("Die Person wurde nicht gefunden.", { userId: "Bitte neu wählen." });
  const order = input.orderId ? await db.order.findUnique({ where: { id: input.orderId }, select: { id: true, number: true } }) : null;
  if (input.orderId && !order) throw new ActionError("Der Auftrag wurde nicht gefunden.", { orderId: "Bitte neu wählen." });
  const first = startOfWeek(input.weekOf);
  await db.$transaction(async (tx) => {
    for (let w = 0; w < weeks; w++) {
      const weekStart = addDays(first, w * 7);
      const existing = await tx.capacityReservation.findFirst({ where: { userId: person.id, weekStart, orderId: order?.id ?? null }, select: { id: true } });
      if (existing) await tx.capacityReservation.update({ where: { id: existing.id }, data: { minutes: input.minutes, note: input.note?.trim() || null } });
      else await tx.capacityReservation.create({ data: { userId: person.id, weekStart, orderId: order?.id ?? null, minutes: input.minutes, note: input.note?.trim() || null } });
    }
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "capacity.reserved", entityType: "User", entityId: person.id, orderId: order?.id ?? null, summary: `Zeit reserviert: ${person.name}, ${formatDuration(input.minutes)} je Woche ab KW ${isoWeek(first)}${weeks > 1 ? ` für ${weeks} Wochen` : ""}${order ? ` (${order.number})` : ""}`, after: { weekStart: isoDay(first), weeks, minutes: input.minutes, orderId: order?.id ?? null } }, tx);
  });
}

export async function removeReservation(reservationId: string, actor: CapacityActor) {
  const reservation = await db.capacityReservation.findUnique({ where: { id: reservationId }, include: { user: { select: { name: true } } } });
  if (!reservation) return null;
  await db.capacityReservation.delete({ where: { id: reservation.id } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "capacity.released", entityType: "User", entityId: reservation.userId, orderId: reservation.orderId, summary: `Reservierung entfernt: ${reservation.user.name}, ${formatDuration(reservation.minutes)} in KW ${isoWeek(reservation.weekStart)}`, before: { weekStart: isoDay(reservation.weekStart), minutes: reservation.minutes, orderId: reservation.orderId } });
  return reservation;
}
