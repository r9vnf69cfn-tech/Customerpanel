import "server-only";
import { audit } from "@/lib/audit";
import { addBusinessDays, addDays, addMonths, formatDay, isoDay, isWeekend, today } from "@/lib/dates";
import { db, type Db, type Tx } from "@/lib/db";
import { ActionError } from "@/lib/errors";
import { logActivity } from "@/server/activity";
import { refreshBillables } from "@/server/billing";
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
  customerVisible?: boolean;
  recurrence?: Recurrence | null;
  checklist?: ChecklistEntry[];
}

export async function updateTask(input: { taskId: string; patch: TaskPatch }, actor: TaskActor) {
  const task = await db.task.findUnique({ where: { id: input.taskId } });
  if (!task) throw new ActionError("Die Aufgabe wurde nicht gefunden.");
  const p = input.patch;
  const updated = await db.task.update({
    where: { id: task.id },
    data: {
      ...(p.title !== undefined ? { title: p.title } : {}),
      ...(p.description !== undefined ? { description: p.description } : {}),
      ...(p.assigneeId !== undefined ? { assigneeId: p.assigneeId } : {}),
      ...(p.startDate !== undefined ? { startDate: p.startDate } : {}),
      ...(p.dueDate !== undefined ? { dueDate: p.dueDate } : {}),
      ...(p.estimateMinutes !== undefined ? { estimateMinutes: p.estimateMinutes } : {}),
      ...(p.milestoneId !== undefined ? { milestoneId: p.milestoneId } : {}),
      ...(p.customerVisible !== undefined ? { customerVisible: p.customerVisible } : {}),
      ...(p.recurrence !== undefined ? { recurrence: p.recurrence === null ? (null as unknown as Prisma.InputJsonValue) : (p.recurrence as unknown as Prisma.InputJsonValue) } : {}),
      ...(p.checklist !== undefined ? { checklist: p.checklist as unknown as Prisma.InputJsonValue } : {}),
    },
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

export async function toggleChecklist(input: { taskId: string; entryId: string; done: boolean }) {
  const task = await db.task.findUnique({ where: { id: input.taskId } });
  if (!task) throw new ActionError("Die Aufgabe wurde nicht gefunden.");
  const checklist = parseChecklist(task.checklist).map((e) => (e.id === input.entryId ? { ...e, done: input.done } : e));
  return db.task.update({ where: { id: task.id }, data: { checklist: checklist as unknown as Prisma.InputJsonValue } });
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
 * („trotzdem erledigen“) abschließen. Wiederkehrende Aufgaben erzeugen beim Abschluss
 * genau eine Folgeaufgabe.
 */
export async function setTaskStatus(input: { taskId: string; status: TaskStatus; force?: boolean }, actor: TaskActor) {
  const result = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Task" WHERE id = ${input.taskId} FOR UPDATE`;
    const task = await tx.task.findUnique({ where: { id: input.taskId } });
    if (!task) throw new ActionError("Die Aufgabe wurde nicht gefunden.");
    if (task.status === input.status) return { task, next: null as null | { id: string; dueDate: Date | null } };
    if (input.status === "DONE" && !input.force) {
      const holds = await taskHolds(tx, task.id);
      if (holds.length) throw new ActionError(`Die Aufgabe wartet noch: ${holds.join("; ")}.`, { holds: holds.join("\n") });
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
    if (done && input.force && task.orderId) {
      await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "task.completed_despite_hold", entityType: "Task", entityId: task.id, summary: `„${task.title}“ trotz offener Voraussetzung erledigt`, orderId: task.orderId }, tx);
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

export interface ShiftPreview {
  days: number;
  origin: string;
  tasks: { id: string; title: string; assigneeId: string | null; assignee: string | null; from: Date | null; to: Date | null }[];
  milestones: { id: string; title: string; from: Date | null; to: Date | null; customerVisible: boolean }[];
  targetDate: { from: Date | null; to: Date | null } | null;
  notes: string[];
}

/**
 * Berechnet die Folgen einer Verschiebung, ohne etwas zu ändern: abhängige Aufgaben,
 * nachfolgende Meilensteine derselben Leistung, Zieltermin, Abwesenheiten und Zahlungsschritte.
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
    .map((t) => ({ id: t.id, title: t.title, assigneeId: t.assigneeId, assignee: t.assignee?.name ?? null, from: t.dueDate, to: shift(t.dueDate), milestoneId: t.milestoneId }))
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
  const assigneeIds = [...new Set(taskRows.map((t) => t.assigneeId).filter((id): id is string => !!id))];
  if (assigneeIds.length) {
    const absences = await client.absence.findMany({ where: { userId: { in: assigneeIds } }, include: { user: { select: { name: true } } } });
    for (const t of taskRows) {
      if (!t.to || !t.assigneeId) continue;
      const hit = absences.find((a) => a.userId === t.assigneeId && a.fromDate <= t.to! && a.toDate >= t.to!);
      if (hit) notes.push(`„${t.title}“ fiele auf ${formatDay(t.to)} – ${hit.user.name} ist dann abwesend (${hit.kind}).`);
    }
  }
  const billables = await client.billableItem.findMany({ where: { orderId: input.orderId, status: "PLANNED", trigger: "MILESTONE", milestoneId: { in: milestoneRows.map((m) => m.id) } }, select: { title: true, milestoneId: true } });
  for (const b of billables) {
    const m = milestoneRows.find((row) => row.id === b.milestoneId);
    if (m?.to) notes.push(`„${b.title}“ wird erst nach „${m.title}“ am ${formatDay(m.to)} abrechenbar.`);
  }
  const todayDate = today();
  for (const t of taskRows) if (t.to && t.to < todayDate) notes.push(`„${t.title}“ läge mit ${formatDay(t.to)} in der Vergangenheit.`);
  if (milestoneRows.some((m) => m.customerVisible)) notes.push("Mindestens ein Termin ist für den Kunden sichtbar. Bitte informieren Sie den Kunden über die Änderung.");

  return {
    days: input.days,
    origin,
    tasks: taskRows.map(({ milestoneId: _m, ...rest }) => rest),
    milestones: milestoneRows,
    targetDate,
    notes,
  };
}

/** Wendet die Verschiebung an – berechnet sie dazu in der Transaktion noch einmal frisch. */
export async function applyShift(input: ShiftInput & { reason: string }, actor: TaskActor): Promise<ShiftPreview> {
  if (!input.reason.trim()) throw new ActionError("Bitte nennen Sie den Grund der Verschiebung.");
  return db.$transaction(async (tx: Tx) => {
    await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${input.orderId} FOR UPDATE`;
    const preview = await simulateShift(tx, input);
    for (const t of preview.tasks) if (t.to) await tx.task.update({ where: { id: t.id }, data: { dueDate: t.to } });
    for (const m of preview.milestones) if (m.to) await tx.milestone.update({ where: { id: m.id }, data: { plannedDate: m.to } });
    if (preview.targetDate?.to) await tx.order.update({ where: { id: input.orderId }, data: { targetDate: preview.targetDate.to } });
    const lines = [...preview.milestones.map((m) => `${m.title}: ${formatDay(m.from)} → ${formatDay(m.to)}`), ...(preview.targetDate ? [`Zieltermin: ${formatDay(preview.targetDate.from)} → ${formatDay(preview.targetDate.to)}`] : [])];
    await logActivity({ type: "STATUS", title: `Termine verschoben: ${preview.origin} (${input.days > 0 ? "+" : ""}${input.days} Werktage)`, body: [`Grund: ${input.reason.trim()}`, ...lines].join("\n"), orderId: input.orderId, authorUserId: actor.userId, authorLabel: actor.label }, tx);
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "schedule.shifted", entityType: "Order", entityId: input.orderId, summary: `Termine um ${input.days} Werktage verschoben (${preview.origin})`, after: { reason: input.reason.trim(), tasks: preview.tasks.length, milestones: preview.milestones.length }, orderId: input.orderId }, tx);
    return preview;
  });
}
