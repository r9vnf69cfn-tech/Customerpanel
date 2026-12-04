import "server-only";
import { createHash } from "node:crypto";
import { audit } from "@/lib/audit";
import { addBusinessDays, addDays, addMonths, clock, formatDay, isoDay, isoWeek, isWeekend, startOfWeek, toDay, today } from "@/lib/dates";
import { loadAgency } from "@/lib/settings";
import { isWorkingDay, workWeek } from "@/lib/work-week";
import { db, type Db, type Tx } from "@/lib/db";
import { ActionError, ConflictError } from "@/lib/errors";
import { hasPermission, type RoleKey } from "@/lib/permissions";
import { logActivity } from "@/server/activity";
import { refreshBillables } from "@/server/billing";
import { openBlockers } from "@/server/blockers";
import { notify, notifyMany } from "@/server/notify";
import type { Prisma, TaskStatus } from "@/generated/prisma/client";

// Aufgaben, Abhängigkeiten, Wiederholungen, Meilensteine und Terminverschiebungen.

export interface TaskActor {
  userId: string | null;
  label: string;
}

export interface ChecklistEntry {
  id: string;
  text: string;
  done: boolean;
}

export function parseChecklist(raw: unknown): ChecklistEntry[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((e): e is Record<string, unknown> => !!e && typeof e === "object")
    .map((e, i) => ({ id: typeof e.id === "string" ? e.id : `c${i + 1}`, text: String(e.text ?? ""), done: e.done === true }))
    .filter((e) => e.text.trim().length > 0);
}

export interface Recurrence {
  every: "DAY" | "WEEK" | "MONTH";
  interval: number;
  /** Letzter Tag, an dem noch eine Wiederholung entsteht (JJJJ-MM-TT). */
  until?: string | null;
}

export function parseRecurrence(raw: unknown): Recurrence | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (r.every !== "DAY" && r.every !== "WEEK" && r.every !== "MONTH") return null;
  const interval = typeof r.interval === "number" && r.interval >= 1 && r.interval <= 52 ? Math.floor(r.interval) : 1;
  return { every: r.every, interval, until: typeof r.until === "string" ? r.until : null };
}

export function recurrenceLabel(r: Recurrence | null): string {
  if (!r) return "Einmalig";
  const unit = r.every === "DAY" ? ["täglich", "Tage"] : r.every === "WEEK" ? ["wöchentlich", "Wochen"] : ["monatlich", "Monate"];
  return r.interval === 1 ? unit[0] : `alle ${r.interval} ${unit[1]}`;
}

export function nextOccurrence(from: Date, r: Recurrence, holidays: Set<string> = new Set()): Date {
  let next = r.every === "DAY" ? addDays(from, r.interval) : r.every === "WEEK" ? addDays(from, 7 * r.interval) : addMonths(from, r.interval);
  let guard = 0;
  while ((isWeekend(next) || holidays.has(isoDay(next))) && guard++ < 10) next = addDays(next, 1);
  return next;
}

export interface TaskInput {
  orderId?: string | null;
  orderItemId?: string | null;
  milestoneId?: string | null;
  deliverableId?: string | null;
  title: string;
  description?: string;
  assigneeId?: string | null;
  startDate?: Date | null;
  dueDate?: Date | null;
  estimateMinutes?: number | null;
  checklist?: string[];
  recurrence?: Recurrence | null;
  dependsOnIds?: string[];
  customerVisible?: boolean;
  sourceType?: string;
  sourceId?: string | null;
}

export async function createTask(input: TaskInput, actor: TaskActor, client: Db = db) {
  const sortOrder = input.orderId ? await client.task.count({ where: { orderId: input.orderId } }) : 0;
  const task = await client.task.create({
    data: {
      orderId: input.orderId ?? null,
      orderItemId: input.orderItemId ?? null,
      milestoneId: input.milestoneId ?? null,
      deliverableId: input.deliverableId ?? null,
      title: input.title,
      description: input.description ?? "",
      assigneeId: input.assigneeId ?? null,
      startDate: input.startDate ?? null,
      dueDate: input.dueDate ?? null,
      estimateMinutes: input.estimateMinutes ?? null,
      checklist: (input.checklist ?? []).filter((t) => t.trim()).map((text, i) => ({ id: `c${i + 1}`, text: text.trim(), done: false })),
      recurrence: input.recurrence ? (input.recurrence as unknown as Prisma.InputJsonValue) : undefined,
      customerVisible: input.customerVisible ?? false,
      sourceType: input.sourceType ?? "MANUAL",
      sourceId: input.sourceId ?? null,
      sortOrder,
      createdById: actor.userId,
    },
  });
  for (const dependsOnId of new Set(input.dependsOnIds ?? [])) {
    if (dependsOnId !== task.id) await client.taskDependency.create({ data: { taskId: task.id, dependsOnId } });
  }
  if (task.assigneeId && task.assigneeId !== actor.userId) {
    await notify({ userId: task.assigneeId, type: "ASSIGNMENT", title: `Neue Aufgabe: ${task.title}`, body: task.dueDate ? `Fällig am ${formatDay(task.dueDate)}` : "", link: taskLink(task) }, client);
  }
  return task;
}

/** Wer kann eine Aufgabe dieses Auftrags übernehmen? Nur aktive interne Personen, die den Auftrag auch sehen. */
async function assertAssignable(client: Db, orderId: string | null, userId: string) {
  const person = await client.user.findFirst({ where: { id: userId, active: true, role: { not: "CLIENT" } }, select: { id: true, name: true, role: true, extraPermissions: true, deniedPermissions: true } });
  if (!person) throw new ActionError("Diese Person wurde nicht gefunden.", { assigneeId: "Bitte neu wählen." });
  if (!orderId || hasPermission({ role: person.role as RoleKey, extraPermissions: person.extraPermissions, deniedPermissions: person.deniedPermissions }, "orders.view_all")) return;
  const inTeam = await client.order.findFirst({ where: { id: orderId, OR: [{ leadUserId: userId }, { members: { some: { userId } } }] }, select: { id: true } });
  if (!inTeam) throw new ActionError(`${person.name} gehört nicht zum Team dieses Auftrags und könnte die Aufgabe nicht öffnen.`, { assigneeId: "Bitte eine Person aus dem Team wählen." });
}

/**
 * Legt eine Aufgabe in einem Auftrag an – mit allen Prüfungen, die die Oberfläche braucht:
 * Meilenstein, Leistung und Vorgänger gehören zum Auftrag, die Person sieht den Auftrag,
 * der Beginn liegt nicht nach der Frist, eine Wiederholung hat eine Frist.
 */
export async function createOrderTask(input: TaskInput & { orderId: string }, actor: TaskActor) {
  const title = input.title.trim();
  if (!title) throw new ActionError("Bitte die Aufgabe benennen.", { title: "Titel fehlt." });
  if (input.startDate && input.dueDate && input.startDate > input.dueDate) throw new ActionError("Der Beginn liegt nach der Frist.", { startDate: "Bitte prüfen." });
  if (input.estimateMinutes != null && (input.estimateMinutes < 0 || input.estimateMinutes > 100000)) throw new ActionError("Bitte einen plausiblen Aufwand angeben.", { estimate: "Bitte prüfen." });
  if (input.recurrence && !input.dueDate) throw new ActionError("Eine wiederkehrende Aufgabe braucht eine Frist – von ihr aus wird die nächste berechnet.", { dueDate: "Frist fehlt." });
  return db.$transaction(async (tx) => {
    const order = await tx.order.findUnique({ where: { id: input.orderId }, select: { id: true, status: true } });
    if (!order) throw new ActionError("Der Auftrag wurde nicht gefunden.");
    if (order.status === "COMPLETED" || order.status === "CANCELLED") throw new ActionError("Der Auftrag ist abgeschlossen. Neue Aufgaben lassen sich hier nicht mehr anlegen.");
    if (input.milestoneId) {
      const milestone = await tx.milestone.findUnique({ where: { id: input.milestoneId }, select: { orderId: true } });
      if (!milestone || milestone.orderId !== order.id) throw new ActionError("Der Meilenstein gehört nicht zu diesem Auftrag.", { milestoneId: "Bitte neu wählen." });
    }
    if (input.orderItemId) {
      const item = await tx.orderItem.findUnique({ where: { id: input.orderItemId }, select: { orderId: true } });
      if (!item || item.orderId !== order.id) throw new ActionError("Die Leistung gehört nicht zu diesem Auftrag.", { orderItemId: "Bitte neu wählen." });
    }
    if (input.assigneeId) await assertAssignable(tx, order.id, input.assigneeId);
    const dependsOnIds = [...new Set(input.dependsOnIds ?? [])];
    if (dependsOnIds.length) {
      const found = await tx.task.count({ where: { id: { in: dependsOnIds }, orderId: order.id } });
      if (found !== dependsOnIds.length) throw new ActionError("Abhängigkeiten sind nur innerhalb eines Auftrags möglich.", { dependsOnId: "Bitte neu wählen." });
    }
    const task = await createTask({ ...input, title, dependsOnIds }, actor, tx);
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "task.created", entityType: "Task", entityId: task.id, summary: `Aufgabe „${task.title}“ angelegt`, after: { dueDate: task.dueDate, assigneeId: task.assigneeId, customerVisible: task.customerVisible }, orderId: order.id }, tx);
    return task;
  });
}

export function taskLink(task: { id: string; orderId: string | null }): string {
  return task.orderId ? `/auftraege/${task.orderId}/aufgaben?aufgabe=${task.id}#aufgabe-${task.id}` : `/heute?aufgabe=${task.id}#aufgabe-${task.id}`;
}

export interface TaskPatch {
  title?: string;
  description?: string;
  assigneeId?: string | null;
  startDate?: Date | null;
  dueDate?: Date | null;
  estimateMinutes?: number | null;
  milestoneId?: string | null;
  orderItemId?: string | null;
  customerVisible?: boolean;
  recurrence?: Recurrence | null;
  checklist?: ChecklistEntry[];
}

/**
 * Fassung der Stammdaten einer Aufgabe. Checkliste, Abhängigkeiten und der Zustand ändern sie nicht –
 * wer nur abhakt, löst bei einer Kollegin, die gerade Titel oder Frist bearbeitet, keinen Konflikt aus.
 * Einzige Ausnahme: „Beginnen“ trägt bei leerem Beginn das heutige Datum ein; ein Formular, das
 * den Beginn noch leer zeigt, würde ihn sonst wieder löschen.
 */
export function taskFingerprint(task: {
  title: string;
  description: string;
  assigneeId: string | null;
  startDate: Date | null;
  dueDate: Date | null;
  estimateMinutes: number | null;
  milestoneId: string | null;
  orderItemId: string | null;
  customerVisible: boolean;
  recurrence: unknown;
}): string {
  const r = parseRecurrence(task.recurrence);
  const parts = [task.title, task.description, task.assigneeId ?? "", isoDay(task.startDate), isoDay(task.dueDate), task.estimateMinutes ?? "", task.milestoneId ?? "", task.orderItemId ?? "", task.customerVisible ? 1 : 0, r ? `${r.every}/${r.interval}/${r.until ?? ""}` : ""];
  return createHash("sha1").update(JSON.stringify(parts)).digest("hex").slice(0, 16);
}

export async function updateTask(input: { taskId: string; patch: TaskPatch; /** Fassung, die der Bearbeiter gesehen hat (`taskFingerprint`). */ expectedFingerprint?: string | null }, actor: TaskActor) {
  const p = input.patch;
  const { task, updated } = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Task" WHERE id = ${input.taskId} FOR UPDATE`;
    const task = await tx.task.findUnique({ where: { id: input.taskId } });
    if (!task) throw new ActionError("Die Aufgabe wurde nicht gefunden.");
    if (input.expectedFingerprint && input.expectedFingerprint !== taskFingerprint(task)) {
      throw new ConflictError("Diese Aufgabe wurde inzwischen von jemand anderem geändert. Bitte laden Sie den aktuellen Stand und prüfen Sie ihn, bevor Sie erneut speichern.");
    }
    if (p.title !== undefined && !p.title.trim()) throw new ActionError("Bitte die Aufgabe benennen.", { title: "Titel fehlt." });
    const start = p.startDate !== undefined ? p.startDate : task.startDate;
    const due = p.dueDate !== undefined ? p.dueDate : task.dueDate;
    if (start && due && start > due) throw new ActionError("Der Beginn liegt nach der Frist.", { startDate: "Bitte prüfen." });
    if (p.estimateMinutes != null && (p.estimateMinutes < 0 || p.estimateMinutes > 100000)) throw new ActionError("Bitte einen plausiblen Aufwand angeben.", { estimate: "Bitte prüfen." });
    if (p.milestoneId) {
      const milestone = await tx.milestone.findUnique({ where: { id: p.milestoneId }, select: { orderId: true } });
      if (!milestone || milestone.orderId !== task.orderId) throw new ActionError("Der Meilenstein gehört nicht zu diesem Auftrag.", { milestoneId: "Bitte neu wählen." });
    }
    if (p.orderItemId) {
      const item = await tx.orderItem.findUnique({ where: { id: p.orderItemId }, select: { orderId: true } });
      if (!item || item.orderId !== task.orderId) throw new ActionError("Die Leistung gehört nicht zu diesem Auftrag.", { orderItemId: "Bitte neu wählen." });
    }
    if (p.assigneeId && p.assigneeId !== task.assigneeId) await assertAssignable(tx, task.orderId, p.assigneeId);
    if (p.recurrence && !due) throw new ActionError("Eine wiederkehrende Aufgabe braucht eine Frist – von ihr aus wird die nächste berechnet.", { dueDate: "Frist fehlt." });
    const updated = await tx.task.update({
      where: { id: task.id },
      data: {
        ...(p.title !== undefined ? { title: p.title.trim() } : {}),
        ...(p.description !== undefined ? { description: p.description } : {}),
        ...(p.assigneeId !== undefined ? { assigneeId: p.assigneeId } : {}),
        ...(p.startDate !== undefined ? { startDate: p.startDate } : {}),
        ...(p.dueDate !== undefined ? { dueDate: p.dueDate } : {}),
        ...(p.estimateMinutes !== undefined ? { estimateMinutes: p.estimateMinutes } : {}),
        ...(p.milestoneId !== undefined ? { milestoneId: p.milestoneId } : {}),
        ...(p.orderItemId !== undefined ? { orderItemId: p.orderItemId } : {}),
        ...(p.customerVisible !== undefined ? { customerVisible: p.customerVisible } : {}),
        ...(p.recurrence !== undefined ? { recurrence: p.recurrence === null ? (null as unknown as Prisma.InputJsonValue) : (p.recurrence as unknown as Prisma.InputJsonValue) } : {}),
        ...(p.checklist !== undefined ? { checklist: p.checklist as unknown as Prisma.InputJsonValue } : {}),
      },
    });
    if (p.customerVisible !== undefined && p.customerVisible !== task.customerVisible && task.orderId) {
      await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: p.customerVisible ? "task.published" : "task.unpublished", entityType: "Task", entityId: task.id, summary: `„${updated.title}“ ist für den Kunden ${p.customerVisible ? "sichtbar" : "nicht mehr sichtbar"}`, orderId: task.orderId }, tx);
    }
    return { task, updated };
  });
  if (p.assigneeId && p.assigneeId !== task.assigneeId && p.assigneeId !== actor.userId) {
    await notify({ userId: p.assigneeId, type: "ASSIGNMENT", title: `Aufgabe übernommen: ${updated.title}`, body: updated.dueDate ? `Fällig am ${formatDay(updated.dueDate)}` : "", link: taskLink(updated) });
  }
  if (p.dueDate !== undefined && !sameDay(p.dueDate, task.dueDate) && task.orderId) {
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "task.rescheduled", entityType: "Task", entityId: task.id, summary: `„${task.title}“: Fälligkeit ${formatDay(task.dueDate)} → ${formatDay(p.dueDate)}`, before: { dueDate: task.dueDate }, after: { dueDate: p.dueDate }, orderId: task.orderId });
  }
  return updated;
}

function sameDay(a: Date | null | undefined, b: Date | null | undefined) {
  return (a ? isoDay(a) : "") === (b ? isoDay(b) : "");
}

/** Ändert die Checkliste unter Zeilensperre – zwei Personen, die gleichzeitig abhaken, überschreiben sich nicht. */
async function mutateChecklist(taskId: string, change: (list: ChecklistEntry[]) => ChecklistEntry[]) {
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Task" WHERE id = ${taskId} FOR UPDATE`;
    const task = await tx.task.findUnique({ where: { id: taskId } });
    if (!task) throw new ActionError("Die Aufgabe wurde nicht gefunden.");
    const next = change(parseChecklist(task.checklist));
    return tx.task.update({ where: { id: task.id }, data: { checklist: next as unknown as Prisma.InputJsonValue } });
  });
}

export async function toggleChecklist(input: { taskId: string; entryId: string; done: boolean }) {
  return mutateChecklist(input.taskId, (list) => list.map((e) => (e.id === input.entryId ? { ...e, done: input.done } : e)));
}

export async function addChecklistEntry(input: { taskId: string; text: string }) {
  const text = input.text.trim();
  if (!text) throw new ActionError("Bitte den Punkt benennen.", { text: "Text fehlt." });
  return mutateChecklist(input.taskId, (list) => {
    if (list.length >= 60) throw new ActionError("Eine Checkliste fasst höchstens 60 Punkte. Teilen Sie die Aufgabe.");
    let n = list.length + 1;
    while (list.some((e) => e.id === `c${n}`)) n++;
    return [...list, { id: `c${n}`, text: text.slice(0, 240), done: false }];
  });
}

export async function removeChecklistEntry(input: { taskId: string; entryId: string }) {
  return mutateChecklist(input.taskId, (list) => list.filter((e) => e.id !== input.entryId));
}

/**
 * Löscht eine von Hand angelegte Aufgabe, auf die noch keine Zeit gebucht ist. Aufgaben aus
 * Vorlagen, Regeln oder Betreuungsmonaten bleiben als „Entfallen“ erhalten – sonst legte der
 * nächste Lauf sie erneut an und ihre Herkunft ginge verloren.
 */
export async function deleteTask(taskId: string, actor: TaskActor): Promise<{ deleted: boolean }> {
  const task = await db.task.findUnique({ where: { id: taskId }, include: { _count: { select: { timeEntries: true } } } });
  if (!task) return { deleted: false };
  if (task.sourceType !== "MANUAL") throw new ActionError("Diese Aufgabe stammt aus einer Vorlage oder Regel. Setzen Sie sie auf „Entfallen“, statt sie zu löschen.");
  if (task._count.timeEntries > 0) throw new ActionError("Auf diese Aufgabe ist bereits Zeit gebucht. Setzen Sie sie auf „Entfallen“, statt sie zu löschen.");
  await db.$transaction(async (tx) => {
    await tx.task.delete({ where: { id: task.id } });
    if (task.orderId) await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "task.deleted", entityType: "Task", entityId: task.id, summary: `Aufgabe „${task.title}“ gelöscht`, before: { title: task.title, dueDate: task.dueDate, assigneeId: task.assigneeId }, orderId: task.orderId }, tx);
  });
  return { deleted: true };
}

export interface TaskHold {
  kind: "DEPENDENCY" | "MATERIAL" | "ACCESS" | "QUERY" | "APPROVAL" | "BRIEFING";
  text: string;
  /** Wohin führt die direkte Aktion? */
  href: string;
  waitingOn: "CLIENT" | "AGENCY";
}

/** Was jede offene Aufgabe eines Auftrags aufhält – in einem Zug für Liste, Board und Kalender. */
export async function orderTaskHolds(client: Db, orderId: string): Promise<Map<string, TaskHold[]>> {
  const [blockers, deps] = await Promise.all([
    openBlockers(client, { orderId }),
    client.taskDependency.findMany({
      where: { task: { orderId, status: { in: ["TODO", "DOING", "REVIEW"] } }, dependsOn: { status: { notIn: ["DONE", "CANCELLED"] } } },
      select: { taskId: true, dependsOn: { select: { id: true, title: true, orderId: true } } },
    }),
  ]);
  const holds = new Map<string, TaskHold[]>();
  const add = (taskId: string, hold: TaskHold) => holds.set(taskId, [...(holds.get(taskId) ?? []), hold]);
  for (const d of deps) add(d.taskId, { kind: "DEPENDENCY", text: `Vorgänger offen: ${d.dependsOn.title}`, href: taskLink(d.dependsOn), waitingOn: "AGENCY" });
  for (const b of blockers) if (b.taskId) add(b.taskId, { kind: b.kind, text: b.reason, href: b.href, waitingOn: b.waitingOn });
  return holds;
}

/** Was hält die Aufgabe noch auf? Offene Blockierungen und nicht erledigte Vorgänger. */
export async function taskHolds(client: Db, taskId: string): Promise<string[]> {
  const task = await client.task.findUnique({
    where: { id: taskId },
    include: {
      dependsOn: { include: { dependsOn: { select: { title: true, status: true } } } },
      blockers: { where: { resolvedAt: null }, include: { materialRequest: { select: { title: true } }, accessGrant: { select: { label: true } }, query: { select: { subject: true } }, approvalRequest: { select: { title: true } }, briefing: { select: { id: true } } } },
    },
  });
  if (!task) return [];
  const holds: string[] = [];
  for (const d of task.dependsOn) if (d.dependsOn.status !== "DONE" && d.dependsOn.status !== "CANCELLED") holds.push(`Vorgänger offen: ${d.dependsOn.title}`);
  for (const b of task.blockers) {
    if (b.materialRequest) holds.push(`Material fehlt: ${b.materialRequest.title}`);
    else if (b.accessGrant) holds.push(`Zugang fehlt: ${b.accessGrant.label}`);
    else if (b.query) holds.push(`Rückfrage offen: ${b.query.subject}`);
    else if (b.approvalRequest) holds.push(`Freigabe offen: ${b.approvalRequest.title}`);
    else if (b.briefing) holds.push("Briefing noch nicht eingereicht");
    else if (b.note) holds.push(b.note);
  }
  return holds;
}

/**
 * Setzt den Status. Eine Aufgabe, die noch auf etwas wartet, lässt sich nur bewusst
 * („trotzdem beginnen“, „trotzdem erledigen“) starten oder abschließen. Wiederkehrende
 * Aufgaben erzeugen beim Abschluss genau eine Folgeaufgabe.
 */
export async function setTaskStatus(input: { taskId: string; status: TaskStatus; force?: boolean }, actor: TaskActor) {
  const result = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Task" WHERE id = ${input.taskId} FOR UPDATE`;
    const task = await tx.task.findUnique({ where: { id: input.taskId } });
    if (!task) throw new ActionError("Die Aufgabe wurde nicht gefunden.");
    if (task.status === input.status) return { task, next: null as null | { id: string; dueDate: Date | null } };
    const starting = (input.status === "DOING" || input.status === "REVIEW") && (task.status === "TODO" || task.status === "CANCELLED");
    let overridden: string[] = [];
    if (input.status === "DONE" || starting) {
      const holds = await taskHolds(tx, task.id);
      if (holds.length && !input.force) throw new ActionError(`Die Aufgabe wartet noch: ${holds.join("; ")}.`, { holds: holds.join("\n") });
      overridden = holds;
    }
    const done = input.status === "DONE";
    const updated = await tx.task.update({
      where: { id: task.id },
      data: { status: input.status, completedAt: done ? new Date() : null, completedById: done ? actor.userId : null, ...(input.status === "DOING" && !task.startDate ? { startDate: today() } : {}) },
    });
    let next: { id: string; dueDate: Date | null } | null = null;
    const recurrence = parseRecurrence(task.recurrence);
    if (done && recurrence && task.dueDate) {
      const already = await tx.task.findFirst({ where: { sourceType: "RECURRENCE", sourceId: task.id } });
      if (!already) {
        const holidays = new Set((await tx.holiday.findMany({ select: { date: true } })).map((h) => isoDay(h.date)));
        const dueDate = nextOccurrence(task.dueDate, recurrence, holidays);
        if (!recurrence.until || isoDay(dueDate) <= recurrence.until) {
          const created = await tx.task.create({
            data: {
              orderId: task.orderId,
              orderItemId: task.orderItemId,
              milestoneId: null,
              title: task.title,
              description: task.description,
              assigneeId: task.assigneeId,
              dueDate,
              estimateMinutes: task.estimateMinutes,
              checklist: parseChecklist(task.checklist).map((e) => ({ ...e, done: false })) as unknown as Prisma.InputJsonValue,
              recurrence: task.recurrence as Prisma.InputJsonValue,
              sourceType: "RECURRENCE",
              sourceId: task.id,
              customerVisible: task.customerVisible,
              sortOrder: task.sortOrder,
              createdById: actor.userId,
            },
          });
          next = { id: created.id, dueDate };
        }
      }
    }
    if (input.force && overridden.length && task.orderId) {
      await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: done ? "task.completed_despite_hold" : "task.started_despite_hold", entityType: "Task", entityId: task.id, summary: `„${task.title}“ trotz offener Voraussetzung ${done ? "erledigt" : "begonnen"}`, after: { holds: overridden }, orderId: task.orderId }, tx);
    }
    return { task: updated, next };
  });
  return result;
}

async function wouldCycle(client: Db, taskId: string, dependsOnId: string): Promise<boolean> {
  // Zyklus, wenn die Voraussetzung ihrerseits (mittelbar) von der Aufgabe abhängt.
  const seen = new Set<string>();
  const stack = [dependsOnId];
  while (stack.length) {
    const current = stack.pop()!;
    if (current === taskId) return true;
    if (seen.has(current)) continue;
    seen.add(current);
    const deps = await client.taskDependency.findMany({ where: { taskId: current }, select: { dependsOnId: true } });
    stack.push(...deps.map((d) => d.dependsOnId));
  }
  return false;
}

export async function addDependency(input: { taskId: string; dependsOnId: string }) {
  if (input.taskId === input.dependsOnId) throw new ActionError("Eine Aufgabe kann nicht von sich selbst abhängen.");
  const [a, b] = await Promise.all([db.task.findUnique({ where: { id: input.taskId } }), db.task.findUnique({ where: { id: input.dependsOnId } })]);
  if (!a || !b) throw new ActionError("Die Aufgabe wurde nicht gefunden.");
  if (a.orderId !== b.orderId) throw new ActionError("Abhängigkeiten sind nur innerhalb eines Auftrags möglich.");
  if (await wouldCycle(db, input.taskId, input.dependsOnId)) throw new ActionError(`„${b.title}“ hängt bereits von „${a.title}“ ab – so entstünde ein Kreis.`);
  await db.taskDependency.upsert({ where: { taskId_dependsOnId: input }, create: input, update: {} });
}

export async function removeDependency(input: { taskId: string; dependsOnId: string }) {
  await db.taskDependency.deleteMany({ where: input });
}

/** Schließt einen Meilenstein ab. Daran geknüpfte Zahlungsschritte werden abrechenbar. */
export async function completeMilestone(input: { milestoneId: string; force?: boolean }, actor: TaskActor) {
  const result = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Milestone" WHERE id = ${input.milestoneId} FOR UPDATE`;
    const milestone = await tx.milestone.findUnique({
      where: { id: input.milestoneId },
      include: { tasks: { where: { status: { in: ["TODO", "DOING", "REVIEW"] } }, select: { title: true } }, blockers: { where: { resolvedAt: null }, select: { id: true } } },
    });
    if (!milestone) throw new ActionError("Der Meilenstein wurde nicht gefunden.");
    if (milestone.status === "DONE") return { milestone, readyCount: 0, changed: false };
    if (!input.force) {
      if (milestone.tasks.length) throw new ActionError(`Noch offen: ${milestone.tasks.map((t) => t.title).slice(0, 4).join(", ")}${milestone.tasks.length > 4 ? ` und ${milestone.tasks.length - 4} weitere` : ""}.`, { open: String(milestone.tasks.length) });
      if (milestone.blockers.length) throw new ActionError("Der Meilenstein wartet noch auf Material, Zugänge oder Freigaben.", { open: String(milestone.blockers.length) });
    }
    const updated = await tx.milestone.update({ where: { id: milestone.id }, data: { status: "DONE", doneAt: new Date() } });
    const readyCount = await refreshBillables(tx, milestone.orderId, today());
    await logActivity({ type: "STATUS", title: `Meilenstein erreicht: ${milestone.title}`, orderId: milestone.orderId, authorUserId: actor.userId, authorLabel: actor.label, clientVisible: milestone.customerVisible }, tx);
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "milestone.completed", entityType: "Milestone", entityId: milestone.id, summary: `Meilenstein „${milestone.title}“ erreicht${input.force && (milestone.tasks.length || milestone.blockers.length) ? " (trotz offener Punkte)" : ""}`, orderId: milestone.orderId }, tx);
    return { milestone: updated, readyCount, changed: true };
  });
  if (result.changed && result.milestone.orderItemId) {
    // Ist damit die Einrichtung einer laufend betreuten Leistung abgeschlossen, entstehen jetzt
    // die wiederkehrenden Aufgaben des laufenden Monats.
    const contract = await db.contract.findFirst({ where: { orderItemId: result.milestone.orderItemId, status: "ACTIVE", startDate: { lte: today() } }, select: { id: true } });
    if (contract) {
      const { ensurePeriod } = await import("@/server/contracts");
      await ensurePeriod(contract.id, today());
    }
  }
  if (result.changed && result.readyCount > 0) {
    const accounting = await db.user.findMany({ where: { active: true, role: { in: ["ACCOUNTING", "OWNER"] } }, select: { id: true } });
    await notifyMany(accounting.map((u) => u.id), { type: "SYSTEM", title: `Abrechenbar nach „${result.milestone.title}“`, body: result.readyCount === 1 ? "Ein Zahlungsschritt kann jetzt berechnet werden." : `${result.readyCount} Zahlungsschritte können jetzt berechnet werden.`, link: `/auftraege/${result.milestone.orderId}/finanzen`, groupKey: `billable:${result.milestone.orderId}` });
  }
  return result;
}

export async function reopenMilestone(milestoneId: string, actor: TaskActor) {
  const milestone = await db.milestone.findUnique({ where: { id: milestoneId }, include: { billables: { where: { status: "INVOICED" } } } });
  if (!milestone) throw new ActionError("Der Meilenstein wurde nicht gefunden.");
  if (milestone.billables.length) throw new ActionError("Zu diesem Meilenstein wurde bereits eine Rechnung gestellt. Er bleibt abgeschlossen.");
  await db.$transaction(async (tx) => {
    await tx.milestone.update({ where: { id: milestoneId }, data: { status: "PLANNED", doneAt: null } });
    await tx.billableItem.updateMany({ where: { milestoneId, trigger: "MILESTONE", status: "READY", invoiceLines: { none: {} } }, data: { status: "PLANNED", readyAt: null } });
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "milestone.reopened", entityType: "Milestone", entityId: milestoneId, summary: `Meilenstein „${milestone.title}“ wieder geöffnet`, orderId: milestone.orderId }, tx);
  });
}

// ───────────────────────── Terminverschiebung ─────────────────────────

export interface ShiftInput {
  orderId: string;
  taskId?: string | null;
  milestoneId?: string | null;
  /** Werktage; negativ zieht vor. */
  days: number;
}

export interface ShiftPersonWeek {
  weekStart: Date;
  week: number;
  /** Verfügbare Minuten: Wochenstunden abzüglich Feiertagen und Abwesenheiten. */
  availableMinutes: number;
  /** Geplant über alle Aufträge (Aufwand fälliger Aufgaben plus Reservierungen) – vor und nach der Verschiebung. */
  beforeMinutes: number;
  afterMinutes: number;
  /** Abwesenheit in dieser Woche, z. B. „Urlaub 14.12.–18.12.“. */
  absence: string | null;
}

export interface ShiftPreview {
  days: number;
  origin: string;
  tasks: { id: string; title: string; assigneeId: string | null; assignee: string | null; from: Date | null; to: Date | null; startFrom: Date | null; startTo: Date | null; estimateMinutes: number | null }[];
  milestones: { id: string; title: string; from: Date | null; to: Date | null; customerVisible: boolean }[];
  targetDate: { from: Date | null; to: Date | null } | null;
  /** Betroffene Personen mit ihrer Auslastung in den berührten Wochen. */
  people: { userId: string; name: string; weeks: ShiftPersonWeek[] }[];
  /** Kundentermine: Besprechungen und offene Zusagen dieses Auftrags, die im verschobenen Zeitraum liegen. */
  appointments: { kind: "MEETING" | "COMMITMENT"; id: string; title: string; date: Date; time: string | null; note: string }[];
  /** Geplante Abrechnungsschritte, die sich mitverschieben. */
  billables: { id: string; title: string; netCents: number; from: Date | null; to: Date | null; reason: string }[];
  notes: string[];
}

/** Werktage zwischen zwei Kalendertagen (mit Vorzeichen). Ein Ziel am Wochenende oder Feiertag zählt als nächster Werktag. */
export function businessDaysBetween(from: Date, to: Date, holidays: Set<string> = new Set()): number {
  const free = (d: Date) => isWeekend(d) || holidays.has(isoDay(d));
  let target = to;
  while (free(target)) target = addDays(target, 1);
  let current = from;
  let count = 0;
  const step = target >= from ? 1 : -1;
  let guard = 0;
  while (isoDay(current) !== isoDay(target) && guard++ < 4000) {
    current = addDays(current, step);
    if (!free(current)) count += step;
  }
  return count;
}

/**
 * Berechnet die Folgen einer Verschiebung, ohne etwas zu ändern: abhängige Aufgaben,
 * nachfolgende Meilensteine derselben Leistung, Zieltermin, Auslastung der betroffenen Personen,
 * Kundentermine und geplante Abrechnungsschritte.
 */
export async function simulateShift(client: Db, input: ShiftInput): Promise<ShiftPreview> {
  if (!input.taskId && !input.milestoneId) throw new ActionError("Bitte wählen Sie eine Aufgabe oder einen Meilenstein.");
  if (!Number.isInteger(input.days) || input.days === 0 || Math.abs(input.days) > 250) throw new ActionError("Bitte geben Sie die Verschiebung in ganzen Werktagen an.");
  const order = await client.order.findUnique({ where: { id: input.orderId }, select: { id: true, targetDate: true } });
  if (!order) throw new ActionError("Der Auftrag wurde nicht gefunden.");
  const holidays = new Set((await client.holiday.findMany({ select: { date: true } })).map((h) => isoDay(h.date)));
  const shift = (d: Date | null) => (d ? addBusinessDays(d, input.days, holidays) : null);
  const [tasks, milestones, deps] = await Promise.all([
    client.task.findMany({ where: { orderId: input.orderId, status: { in: ["TODO", "DOING", "REVIEW"] } }, include: { assignee: { select: { id: true, name: true } } } }),
    client.milestone.findMany({ where: { orderId: input.orderId, status: "PLANNED" }, orderBy: { plannedDate: "asc" } }),
    client.taskDependency.findMany({ where: { task: { orderId: input.orderId } } }),
  ]);
  const taskById = new Map(tasks.map((t) => [t.id, t]));
  const movedTasks = new Set<string>();
  const movedMilestones = new Set<string>();
  let origin = "";

  if (input.milestoneId) {
    const start = milestones.find((m) => m.id === input.milestoneId);
    if (!start) throw new ActionError("Der Meilenstein ist bereits abgeschlossen oder gehört nicht zu diesem Auftrag.");
    origin = start.title;
    movedMilestones.add(start.id);
    // Nachfolgende Meilensteine derselben Leistung rücken mit.
    for (const m of milestones) {
      if (m.id !== start.id && m.orderItemId === start.orderItemId && start.plannedDate && m.plannedDate && m.plannedDate >= start.plannedDate) movedMilestones.add(m.id);
    }
    for (const t of tasks) if (t.milestoneId && movedMilestones.has(t.milestoneId)) movedTasks.add(t.id);
  } else {
    const start = taskById.get(input.taskId!);
    if (!start) throw new ActionError("Die Aufgabe ist bereits erledigt oder gehört nicht zu diesem Auftrag.");
    if (!start.dueDate) throw new ActionError("Die Aufgabe hat noch keine Frist. Tragen Sie zuerst eine Frist ein.");
    origin = start.title;
    movedTasks.add(start.id);
  }
  // Alles, was (mittelbar) von einer verschobenen Aufgabe abhängt, verschiebt sich mit.
  let grew = true;
  while (grew) {
    grew = false;
    for (const d of deps) {
      if (movedTasks.has(d.dependsOnId) && !movedTasks.has(d.taskId) && taskById.has(d.taskId)) {
        movedTasks.add(d.taskId);
        grew = true;
      }
    }
  }
  const taskRows = [...movedTasks]
    .map((id) => taskById.get(id)!)
    .filter((t) => t.dueDate)
    .map((t) => ({ id: t.id, title: t.title, assigneeId: t.assigneeId, assignee: t.assignee?.name ?? null, from: t.dueDate, to: shift(t.dueDate), startFrom: t.startDate, startTo: shift(t.startDate), estimateMinutes: t.estimateMinutes, milestoneId: t.milestoneId }))
    .sort((a, b) => (a.from?.getTime() ?? 0) - (b.from?.getTime() ?? 0));

  // Meilensteine, deren Aufgaben hinter den Meilensteintermin rutschen, rücken nach.
  if (input.days > 0) {
    for (const m of milestones) {
      if (movedMilestones.has(m.id) || !m.plannedDate) continue;
      const latest = taskRows.filter((t) => t.milestoneId === m.id && t.to).reduce<Date | null>((max, t) => (!max || t.to! > max ? t.to! : max), null);
      if (latest && latest > m.plannedDate) movedMilestones.add(m.id);
    }
  }
  const milestoneRows = milestones
    .filter((m) => movedMilestones.has(m.id))
    .map((m) => {
      if (input.milestoneId || !m.plannedDate) return { id: m.id, title: m.title, from: m.plannedDate, to: shift(m.plannedDate), customerVisible: m.customerVisible };
      const latest = taskRows.filter((t) => t.milestoneId === m.id && t.to).reduce<Date | null>((max, t) => (!max || t.to! > max ? t.to! : max), null);
      return { id: m.id, title: m.title, from: m.plannedDate, to: latest ?? m.plannedDate, customerVisible: m.customerVisible };
    });

  const latestMilestone = milestoneRows.reduce<Date | null>((max, m) => (m.to && (!max || m.to > max) ? m.to : max), null);
  const lastPlanned = milestones.reduce<Date | null>((max, m) => (m.plannedDate && (!max || m.plannedDate > max) ? m.plannedDate : max), null);
  let targetDate: ShiftPreview["targetDate"] = null;
  if (latestMilestone && order.targetDate) {
    if (latestMilestone > order.targetDate) targetDate = { from: order.targetDate, to: latestMilestone };
    else if (input.days < 0 && lastPlanned && isoDay(lastPlanned) === isoDay(order.targetDate) && milestoneRows.some((m) => m.from && isoDay(m.from) === isoDay(lastPlanned))) targetDate = { from: order.targetDate, to: latestMilestone };
  }

  const notes: string[] = [];
  const todayDate = today();

  // ── Personen: Auslastung der berührten Wochen über alle Aufträge ──────────
  const assigneeIds = [...new Set(taskRows.map((t) => t.assigneeId).filter((id): id is string => !!id))];
  const people: ShiftPreview["people"] = [];
  if (assigneeIds.length) {
    // Gerechnet wird wie in der Kapazitätsplanung: Eine Aufgabe zählt in der Woche ihrer Frist,
    // Überfälliges steht in der laufenden Woche an.
    const currentWeek = startOfWeek(todayDate);
    const countsIn = (d: Date) => isoDay(d < currentWeek ? currentWeek : startOfWeek(d));
    const weekKeys = new Set<string>();
    for (const t of taskRows) {
      if (!t.assigneeId) continue;
      if (t.from) weekKeys.add(`${t.assigneeId}|${countsIn(t.from)}`);
      if (t.to) weekKeys.add(`${t.assigneeId}|${countsIn(t.to)}`);
    }
    const weekStarts = [...new Set([...weekKeys].map((k) => k.split("|")[1]))].sort();
    const firstWeek = new Date(`${weekStarts[0]}T00:00:00.000Z`);
    const lastWeekEnd = addDays(new Date(`${weekStarts[weekStarts.length - 1]}T00:00:00.000Z`), 6);
    const withOverdue = isoDay(firstWeek) === isoDay(currentWeek);
    const [users, absences, load, reservations] = await Promise.all([
      client.user.findMany({ where: { id: { in: assigneeIds } }, select: { id: true, name: true, weeklyMinutes: true } }),
      client.absence.findMany({ where: { userId: { in: assigneeIds }, toDate: { gte: firstWeek }, fromDate: { lte: lastWeekEnd } }, include: { user: { select: { name: true } } } }),
      client.task.findMany({ where: { assigneeId: { in: assigneeIds }, status: { in: ["TODO", "DOING", "REVIEW"] }, dueDate: withOverdue ? { lte: lastWeekEnd } : { gte: firstWeek, lte: lastWeekEnd } }, select: { id: true, assigneeId: true, dueDate: true, estimateMinutes: true } }),
      client.capacityReservation.findMany({ where: { userId: { in: assigneeIds }, weekStart: { gte: firstWeek, lte: lastWeekEnd } }, select: { userId: true, weekStart: true, minutes: true } }),
    ]);
    const movedById = new Map(taskRows.map((t) => [t.id, t]));
    const week = workWeek((await loadAgency(client)).workingHours.days);
    for (const user of users.sort((a, b) => a.name.localeCompare(b.name, "de"))) {
      const weeks: ShiftPersonWeek[] = [];
      for (const iso of weekStarts) {
        if (!weekKeys.has(`${user.id}|${iso}`)) continue;
        const weekStart = new Date(`${iso}T00:00:00.000Z`);
        const weekEnd = addDays(weekStart, 6);
        let workDays = 0;
        for (let d = 0; d < 7; d++) {
          const date = addDays(weekStart, d);
          if (!isWorkingDay(week, date) || holidays.has(isoDay(date))) continue;
          if (absences.some((a) => a.userId === user.id && a.fromDate <= date && a.toDate >= date)) continue;
          workDays++;
        }
        const inWeek = (d: Date | null) => !!d && countsIn(d) === iso;
        const reserved = reservations.filter((r) => r.userId === user.id && isoDay(r.weekStart) === iso).reduce((sum, r) => sum + r.minutes, 0);
        const before = reserved + load.filter((t) => t.assigneeId === user.id && inWeek(t.dueDate)).reduce((sum, t) => sum + (t.estimateMinutes ?? 0), 0);
        // Verschobene Aufgaben verlassen ihre alte Woche und zählen in der neuen.
        const leaving = load.filter((t) => t.assigneeId === user.id && inWeek(t.dueDate) && movedById.has(t.id)).reduce((sum, t) => sum + (t.estimateMinutes ?? 0), 0);
        const arriving = taskRows.filter((t) => t.assigneeId === user.id && inWeek(t.to)).reduce((sum, t) => sum + (t.estimateMinutes ?? 0), 0);
        const absence = absences.find((a) => a.userId === user.id && a.fromDate <= weekEnd && a.toDate >= weekStart);
        weeks.push({
          weekStart,
          week: isoWeek(weekStart),
          availableMinutes: Math.round((user.weeklyMinutes * workDays) / week.days),
          beforeMinutes: before,
          afterMinutes: before - leaving + arriving,
          absence: absence ? `${absence.kind} ${isoDay(absence.fromDate) === isoDay(absence.toDate) ? formatDay(absence.fromDate) : `${formatDay(absence.fromDate)}–${formatDay(absence.toDate)}`}` : null,
        });
      }
      if (weeks.length) people.push({ userId: user.id, name: user.name, weeks });
    }
    for (const t of taskRows) {
      if (!t.to || !t.assigneeId) continue;
      const hit = absences.find((a) => a.userId === t.assigneeId && a.fromDate <= t.to! && a.toDate >= t.to!);
      if (hit) notes.push(`„${t.title}“ fiele auf ${formatDay(t.to)} – ${hit.user.name} ist dann abwesend (${hit.kind}).`);
    }
  }

  // ── Kundentermine im verschobenen Zeitraum ────────────────────────────────
  const moved = [...taskRows.map((t) => ({ from: t.from, to: t.to })), ...milestoneRows.map((m) => ({ from: m.from, to: m.to }))];
  const spanDates = moved.flatMap((m) => [m.from, m.to]).filter((d): d is Date => !!d);
  const appointments: ShiftPreview["appointments"] = [];
  if (spanDates.length) {
    const spanStart = spanDates.reduce((min, d) => (d < min ? d : min));
    const spanEnd = spanDates.reduce((max, d) => (d > max ? d : max));
    const from = spanStart < todayDate ? spanStart : todayDate;
    const [meetings, commitments] = await Promise.all([
      client.meeting.findMany({ where: { orderId: input.orderId, status: "PLANNED", scheduledAt: { gte: from, lt: addDays(spanEnd, 1) } }, orderBy: { scheduledAt: "asc" }, select: { id: true, title: true, scheduledAt: true, customerVisible: true } }),
      client.activity.findMany({ where: { orderId: input.orderId, type: "COMMITMENT", doneAt: null, dueDate: { gte: from, lte: spanEnd } }, orderBy: { dueDate: "asc" }, select: { id: true, title: true, dueDate: true } }),
    ]);
    const crossed = (day: Date) => milestoneRows.filter((m) => m.from && m.to && ((m.from <= day && m.to > day) || (m.from > day && m.to <= day)));
    for (const meeting of meetings) {
      const day = toDay(meeting.scheduledAt);
      const flipped = crossed(day);
      appointments.push({
        kind: "MEETING",
        id: meeting.id,
        title: meeting.title,
        date: day,
        time: clock(meeting.scheduledAt),
        note: flipped.length ? `liegt künftig ${flipped[0].to! > day ? "vor" : "nach"} „${flipped[0].title}“ statt ${flipped[0].to! > day ? "danach" : "davor"}` : "Termin bleibt bestehen – die neuen Daten dort ansprechen",
      });
    }
    for (const c of commitments) {
      appointments.push({ kind: "COMMITMENT", id: c.id, title: c.title, date: c.dueDate!, time: null, note: "zugesagt – prüfen, ob die Zusage noch zu halten ist" });
    }
  }

  // ── Geplante Abrechnung, die an verschobenen Terminen hängt ───────────────
  const billables: ShiftPreview["billables"] = [];
  const planned = await client.billableItem.findMany({ where: { orderId: input.orderId, status: "PLANNED", trigger: { in: ["MILESTONE", "COMPLETION"] } }, orderBy: { sortOrder: "asc" }, select: { id: true, title: true, netCents: true, trigger: true, milestoneId: true, orderItemId: true, plannedDate: true } });
  for (const b of planned) {
    if (b.trigger === "MILESTONE") {
      const m = milestoneRows.find((row) => row.id === b.milestoneId);
      const from = b.plannedDate ?? m?.from ?? null;
      if (m?.to && isoDay(from) !== isoDay(m.to)) billables.push({ id: b.id, title: b.title, netCents: b.netCents, from, to: m.to, reason: `abrechenbar nach „${m.title}“` });
    } else if (b.orderItemId) {
      // Schlussbetrag einer Leistung: folgt ihrem letzten geplanten Meilenstein.
      const itemMilestones = milestones.filter((m) => m.orderItemId === b.orderItemId && m.plannedDate);
      const last = itemMilestones[itemMilestones.length - 1];
      const row = last ? milestoneRows.find((r) => r.id === last.id) : null;
      if (row?.to && isoDay(row.to) !== isoDay(b.plannedDate)) billables.push({ id: b.id, title: b.title, netCents: b.netCents, from: b.plannedDate, to: row.to, reason: `abrechenbar nach Abschluss der Leistung („${row.title}“)` });
    }
  }

  for (const t of taskRows) if (t.to && t.to < todayDate) notes.push(`„${t.title}“ läge mit ${formatDay(t.to)} in der Vergangenheit.`);
  if (milestoneRows.some((m) => m.customerVisible)) notes.push("Mindestens ein Termin ist für den Kunden sichtbar. Bitte informieren Sie den Kunden über die Änderung.");

  return {
    days: input.days,
    origin,
    tasks: taskRows.map(({ milestoneId: _m, ...rest }) => rest),
    milestones: milestoneRows,
    targetDate,
    people,
    appointments,
    billables,
    notes,
  };
}

/**
 * Fassung einer Vorschau: welche Termine sich wohin bewegen. Stimmt sie beim Übernehmen nicht
 * mehr, hat sich die Planung seit der Vorschau geändert.
 */
export function shiftFingerprint(preview: Pick<ShiftPreview, "days" | "tasks" | "milestones" | "targetDate" | "billables">): string {
  const parts = [
    preview.days,
    ...preview.tasks.map((t) => `t:${t.id}:${isoDay(t.from)}>${isoDay(t.to)}`).sort(),
    ...preview.milestones.map((m) => `m:${m.id}:${isoDay(m.from)}>${isoDay(m.to)}`).sort(),
    ...preview.billables.map((b) => `b:${b.id}:${isoDay(b.from)}>${isoDay(b.to)}`).sort(),
    preview.targetDate ? `z:${isoDay(preview.targetDate.from)}>${isoDay(preview.targetDate.to)}` : "",
  ];
  return createHash("sha1").update(JSON.stringify(parts)).digest("hex").slice(0, 16);
}

export interface ShiftApplyOptions {
  reason: string;
  /** Fassung der Vorschau, die die Person gesehen hat (`shiftFingerprint`). */
  expectedFingerprint?: string | null;
  /** Wird in der Transaktion mit der frisch berechneten Vorschau aufgerufen, bevor etwas geändert wird – für die Rechteprüfung. */
  guard?: (preview: ShiftPreview) => void;
  /** Betroffene Personen über ihre neuen Fristen benachrichtigen. */
  notifyAssignees?: boolean;
}

/** Wendet die Verschiebung an – berechnet sie dazu in der Transaktion noch einmal frisch. */
export async function applyShift(input: ShiftInput & ShiftApplyOptions, actor: TaskActor): Promise<ShiftPreview> {
  if (!input.reason.trim()) throw new ActionError("Bitte nennen Sie den Grund der Verschiebung.", { reason: "Grund fehlt." });
  const preview = await applyShiftInTransaction(input, actor);
  if (input.notifyAssignees) {
    const byPerson = new Map<string, ShiftPreview["tasks"]>();
    for (const t of preview.tasks) if (t.assigneeId && t.assigneeId !== actor.userId) byPerson.set(t.assigneeId, [...(byPerson.get(t.assigneeId) ?? []), t]);
    for (const [userId, tasks] of byPerson) {
      await notify({
        userId,
        type: "SYSTEM",
        title: tasks.length === 1 ? `Neue Frist: ${tasks[0].title}` : `${tasks.length} Ihrer Aufgaben haben neue Fristen`,
        body: `${tasks.slice(0, 3).map((t) => `${t.title}: ${formatDay(t.to)}`).join(" · ")}${tasks.length > 3 ? " …" : ""} – Grund: ${input.reason.trim()}`.slice(0, 300),
        link: tasks.length === 1 ? taskLink({ id: tasks[0].id, orderId: input.orderId }) : `/auftraege/${input.orderId}/aufgaben`,
      });
    }
  }
  return preview;
}

async function applyShiftInTransaction(input: ShiftInput & ShiftApplyOptions, actor: TaskActor): Promise<ShiftPreview> {
  return db.$transaction(async (tx: Tx) => {
    await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${input.orderId} FOR UPDATE`;
    const preview = await simulateShift(tx, input);
    if (input.expectedFingerprint && input.expectedFingerprint !== shiftFingerprint(preview)) {
      throw new ConflictError("Die Planung hat sich seit der Vorschau geändert. Bitte prüfen Sie die aktuelle Vorschau, bevor Sie die Verschiebung übernehmen.");
    }
    input.guard?.(preview);
    for (const t of preview.tasks) if (t.to) await tx.task.update({ where: { id: t.id }, data: { dueDate: t.to, ...(t.startTo ? { startDate: t.startTo } : {}) } });
    for (const m of preview.milestones) if (m.to) await tx.milestone.update({ where: { id: m.id }, data: { plannedDate: m.to } });
    for (const b of preview.billables) if (b.to) await tx.billableItem.update({ where: { id: b.id }, data: { plannedDate: b.to } });
    if (preview.targetDate?.to) await tx.order.update({ where: { id: input.orderId }, data: { targetDate: preview.targetDate.to } });
    const lines = [
      ...preview.milestones.map((m) => `${m.title}: ${formatDay(m.from)} → ${formatDay(m.to)}`),
      ...(preview.milestones.length === 0 ? preview.tasks.slice(0, 6).map((t) => `${t.title}: ${formatDay(t.from)} → ${formatDay(t.to)}`) : []),
      ...(preview.targetDate ? [`Zieltermin: ${formatDay(preview.targetDate.from)} → ${formatDay(preview.targetDate.to)}`] : []),
      ...preview.billables.map((b) => `Geplante Abrechnung „${b.title}“: ${formatDay(b.from)} → ${formatDay(b.to)}`),
    ];
    await logActivity({ type: "STATUS", title: `Termine verschoben: ${preview.origin} (${input.days > 0 ? "+" : "−"}${Math.abs(input.days)} ${Math.abs(input.days) === 1 ? "Werktag" : "Werktage"})`, body: [`Grund: ${input.reason.trim()}`, ...lines].join("\n"), orderId: input.orderId, authorUserId: actor.userId, authorLabel: actor.label }, tx);
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "schedule.shifted", entityType: "Order", entityId: input.orderId, summary: `Termine um ${input.days > 0 ? "+" : "−"}${Math.abs(input.days)} ${Math.abs(input.days) === 1 ? "Werktag" : "Werktage"} verschoben (${preview.origin})`, after: { reason: input.reason.trim(), tasks: preview.tasks.length, milestones: preview.milestones.length, billables: preview.billables.length }, orderId: input.orderId }, tx);
    return preview;
  });
}
