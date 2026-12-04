"use server";

import { z } from "zod";
import { assertOrderAccess } from "@/lib/access";
import { ActionError, formAction } from "@/lib/action";
import { formatDay } from "@/lib/dates";
import { db } from "@/lib/db";
import { plural } from "@/lib/format";
import { formatDuration } from "@/lib/money";
import { hasPermission } from "@/lib/permissions";
import { actionUser, type SessionUser } from "@/lib/session";
import { zBool, zDay, zHours, zId, zInt, zLines, zOptionalDay, zOptionalHours, zOptionalId, zOptionalText, zText } from "@/lib/validation";
import {
  addChecklistEntry,
  addDependency,
  applyShift,
  completeMilestone,
  createOrderTask,
  deleteTask,
  removeChecklistEntry,
  removeDependency,
  reopenMilestone,
  setTaskStatus,
  toggleChecklist,
  updateTask,
  type Recurrence,
  type TaskPatch,
} from "@/server/tasks";
import { ACTIVITY_TYPES, logTime } from "@/server/time";

// Aktionen des Aufgabenreiters. Jede Aktion prüft die Anmeldung, den Zugriff auf genau diesen
// Auftrag und – je nach Vorgang – ob die Aufgabe der Person gehört oder sie Aufgaben verwalten darf.
// Die IDs aus dem Formular sind dabei nie selbst der Nachweis.

const actor = (user: SessionUser) => ({ userId: user.id, label: user.name });

/**
 * - `see`: Zugriff auf den Auftrag genügt (z. B. Zeit buchen).
 * - `work`: Zustand und Checkliste – eigene Aufgaben oder `tasks.manage`.
 * - `plan`: Frist, Zuständigkeit, Abhängigkeiten, Entfallen, Löschen – nur `tasks.manage`.
 */
type Need = "see" | "work" | "plan";

const PLAN_MESSAGE = "Fristen, Zuständigkeit und Abhängigkeiten ändert, wer Aufgaben verwalten darf.";

async function taskFor(user: SessionUser, taskId: string, need: Need | ((status: string) => Need)) {
  const task = await db.task.findUnique({ where: { id: taskId }, select: { id: true, orderId: true, title: true, status: true, assigneeId: true } });
  if (!task?.orderId) throw new ActionError("Die Aufgabe wurde nicht gefunden.");
  await assertOrderAccess(user, task.orderId);
  const manage = hasPermission(user, "tasks.manage");
  const needed = typeof need === "function" ? need(task.status) : need;
  if (needed === "plan" && !manage) throw new ActionError(PLAN_MESSAGE);
  if (needed === "work" && !manage && task.assigneeId !== user.id) throw new ActionError("Diese Aufgabe ist einer anderen Person zugewiesen.");
  return { ...task, orderId: task.orderId, manage };
}

const zRecurrence = z.preprocess((v) => (typeof v === "string" && v.trim() ? v.trim() : undefined), z.string().regex(/^(DAY|WEEK|MONTH):([1-9]|[1-4]\d|5[0-2])$/, "Bitte eine Wiederholung wählen.").optional());

function toRecurrence(value: string | undefined, until: Date | null): Recurrence | null {
  if (!value) return null;
  const [every, interval] = value.split(":");
  return { every: every as Recurrence["every"], interval: Number(interval), until: until ? until.toISOString().slice(0, 10) : null };
}

const PUBLISH_MESSAGE = "Für den Kunden sichtbar schalten darf nur, wer im Kundenportal veröffentlichen darf.";

export const createTaskAction = formAction(
  z.object({
    orderId: zId,
    title: zText(200, "Bitte die Aufgabe benennen."),
    description: zOptionalText(5000),
    assigneeId: zOptionalId,
    startDate: zOptionalDay,
    dueDate: zOptionalDay,
    estimate: zOptionalHours,
    milestoneId: zOptionalId,
    orderItemId: zOptionalId,
    checklist: zLines(60),
    recurrence: zRecurrence,
    recurrenceUntil: zOptionalDay,
    dependsOnId: zOptionalId,
    customerVisible: zBool,
    /** „Anlegen und weitere erfassen“: Der Dialog bleibt offen. */
    weiter: zBool,
  }),
  async (data) => {
    const user = await actionUser("tasks.manage");
    await assertOrderAccess(user, data.orderId);
    if (data.customerVisible && !hasPermission(user, "portal.publish")) throw new ActionError(PUBLISH_MESSAGE, { customerVisible: "Recht fehlt." });
    const task = await createOrderTask(
      {
        orderId: data.orderId,
        title: data.title,
        description: data.description,
        assigneeId: data.assigneeId ?? null,
        startDate: data.startDate,
        dueDate: data.dueDate,
        estimateMinutes: data.estimate || null,
        milestoneId: data.milestoneId ?? null,
        orderItemId: data.orderItemId ?? null,
        checklist: data.checklist.map((line) => line.slice(0, 240)),
        recurrence: toRecurrence(data.recurrence, data.recurrenceUntil),
        dependsOnIds: data.dependsOnId ? [data.dependsOnId] : [],
        customerVisible: data.customerVisible,
      },
      actor(user),
    );
    return { message: `Angelegt: ${task.title}`, data: { id: task.id, again: data.weiter } };
  },
);

export const updateTaskAction = formAction(
  z.object({
    taskId: zId,
    /** Fassung, die das Formular zeigte (`taskFingerprint`). */
    version: z.string().max(40).optional(),
    title: zText(200, "Bitte die Aufgabe benennen."),
    description: zOptionalText(5000),
    estimate: zOptionalHours,
    startDate: zOptionalDay,
    /** Das Formular enthielt die Planungsfelder. */
    plan: zBool,
    assigneeId: zOptionalId,
    dueDate: zOptionalDay,
    milestoneId: zOptionalId,
    orderItemId: zOptionalId,
    recurrence: zRecurrence,
    recurrenceUntil: zOptionalDay,
    /** Das Formular enthielt die Sichtbarkeit. */
    visibility: zBool,
    customerVisible: zBool,
  }),
  async (data) => {
    const user = await actionUser();
    const task = await taskFor(user, data.taskId, "work");
    const patch: TaskPatch = { title: data.title, description: data.description, estimateMinutes: data.estimate || null, startDate: data.startDate };
    if (data.plan) {
      if (!task.manage) throw new ActionError(PLAN_MESSAGE);
      patch.assigneeId = data.assigneeId ?? null;
      patch.dueDate = data.dueDate;
      patch.milestoneId = data.milestoneId ?? null;
      patch.orderItemId = data.orderItemId ?? null;
      patch.recurrence = toRecurrence(data.recurrence, data.recurrenceUntil);
    }
    if (data.visibility) {
      if (!hasPermission(user, "portal.publish")) throw new ActionError(PUBLISH_MESSAGE, { customerVisible: "Recht fehlt." });
      patch.customerVisible = data.customerVisible;
    }
    await updateTask({ taskId: task.id, patch, expectedFingerprint: data.version || null }, actor(user));
    return { message: "Aufgabe gespeichert." };
  },
);

export const setTaskStatusAction = formAction(z.object({ taskId: zId, status: z.enum(["TODO", "DOING", "REVIEW", "DONE", "CANCELLED"]), force: zBool }), async (data) => {
  const user = await actionUser();
  // Entfallen lassen und wieder aufnehmen sind Planungsentscheidungen.
  const task = await taskFor(user, data.taskId, (current) => (data.status === "CANCELLED" || current === "CANCELLED" ? "plan" : "work"));
  const result = await setTaskStatus({ taskId: task.id, status: data.status, force: data.force }, actor(user));
  const title = result.task.title;
  if (data.status === "DONE") return { message: result.next ? `Erledigt: ${title}. Die nächste Wiederholung ist am ${formatDay(result.next.dueDate)} fällig.` : `Erledigt: ${title}` };
  if (data.status === "DOING") return { message: `In Arbeit: ${title}` };
  if (data.status === "REVIEW") return { message: `Zur Prüfung: ${title}` };
  if (data.status === "CANCELLED") return { message: `Entfällt: ${title}` };
  return { message: `Wieder offen: ${title}` };
});

/** Löscht eine von Hand angelegte Aufgabe und führt zurück zur Liste – mit den bisherigen Filtern. */
export const deleteTaskAction = formAction(z.object({ taskId: zId, zurueck: z.string().max(600).optional() }), async (data) => {
  const user = await actionUser("tasks.manage");
  const task = await taskFor(user, data.taskId, "plan");
  const result = await deleteTask(task.id, actor(user));
  if (!result.deleted) throw new ActionError("Die Aufgabe wurde bereits gelöscht.");
  // Der Pfad steht fest; aus dem Browser kommen nur Filterparameter.
  const query = data.zurueck && /^[A-Za-z0-9=&%._~+-]*$/.test(data.zurueck) ? data.zurueck : "";
  return { redirectTo: `/auftraege/${task.orderId}/aufgaben${query ? `?${query}` : ""}` };
});

export const toggleChecklistAction = formAction(z.object({ taskId: zId, entryId: zText(40), done: zBool }), async (data) => {
  const user = await actionUser();
  const task = await taskFor(user, data.taskId, "work");
  await toggleChecklist({ taskId: task.id, entryId: data.entryId, done: data.done });
});

export const addChecklistAction = formAction(z.object({ taskId: zId, text: zText(240, "Bitte den Punkt benennen.") }), async (data) => {
  const user = await actionUser();
  const task = await taskFor(user, data.taskId, "work");
  await addChecklistEntry({ taskId: task.id, text: data.text });
});

export const removeChecklistAction = formAction(z.object({ taskId: zId, entryId: zText(40) }), async (data) => {
  const user = await actionUser();
  const task = await taskFor(user, data.taskId, "work");
  await removeChecklistEntry({ taskId: task.id, entryId: data.entryId });
});

export const addDependencyAction = formAction(z.object({ taskId: zId, dependsOnId: zId }), async (data) => {
  const user = await actionUser("tasks.manage");
  const task = await taskFor(user, data.taskId, "plan");
  // Die Fachfunktion lässt Abhängigkeiten nur innerhalb desselben Auftrags zu und weist Kreise zurück.
  await addDependency({ taskId: task.id, dependsOnId: data.dependsOnId });
  return { message: "Abhängigkeit eingetragen." };
});

export const removeDependencyAction = formAction(z.object({ taskId: zId, dependsOnId: zId }), async (data) => {
  const user = await actionUser("tasks.manage");
  const task = await taskFor(user, data.taskId, "plan");
  await removeDependency({ taskId: task.id, dependsOnId: data.dependsOnId });
  return { message: "Abhängigkeit entfernt." };
});

/** Zeit direkt auf die Aufgabe buchen – immer für die angemeldete Person. */
export const logTaskTimeAction = formAction(
  z.object({
    taskId: zId,
    date: zDay,
    minutes: zHours,
    description: zText(500, "Bitte beschreiben Sie kurz, woran gearbeitet wurde."),
    kind: z.enum(["BILLABLE", "INTERNAL", "GOODWILL"]),
    activityType: z.enum(ACTIVITY_TYPES),
  }),
  async (data) => {
    const user = await actionUser("time.track");
    const task = await taskFor(user, data.taskId, "see");
    await logTime({ userId: user.id, date: data.date, minutes: data.minutes, description: data.description, kind: data.kind, activityType: data.activityType, orderId: task.orderId, taskId: task.id }, actor(user));
    return { message: `${formatDuration(data.minutes)} auf „${task.title}“ gebucht.` };
  },
);

async function milestoneFor(user: SessionUser, milestoneId: string) {
  const milestone = await db.milestone.findUnique({ where: { id: milestoneId }, select: { id: true, orderId: true, title: true } });
  if (!milestone) throw new ActionError("Der Meilenstein wurde nicht gefunden.");
  await assertOrderAccess(user, milestone.orderId);
  return milestone;
}

export const completeMilestoneAction = formAction(z.object({ milestoneId: zId, force: zBool }), async (data) => {
  const user = await actionUser("orders.manage");
  const milestone = await milestoneFor(user, data.milestoneId);
  const result = await completeMilestone({ milestoneId: milestone.id, force: data.force }, actor(user));
  if (!result.changed) return { message: `„${milestone.title}“ war bereits erreicht.` };
  return { message: result.readyCount > 0 ? `Meilenstein erreicht: ${milestone.title}. ${result.readyCount === 1 ? "Ein Zahlungsschritt ist" : `${result.readyCount} Zahlungsschritte sind`} jetzt abrechenbar.` : `Meilenstein erreicht: ${milestone.title}` };
});

export const reopenMilestoneAction = formAction(z.object({ milestoneId: zId }), async (data) => {
  const user = await actionUser("orders.manage");
  const milestone = await milestoneFor(user, data.milestoneId);
  await reopenMilestone(milestone.id, actor(user));
  return { message: `Wieder geöffnet: ${milestone.title}` };
});

/**
 * Übernimmt eine Verschiebung, deren Vorschau die Person gesehen hat. Die Fachfunktion berechnet
 * sie in der Transaktion neu; weicht sie von der gezeigten Vorschau ab, wird nichts geändert.
 */
export const applyShiftAction = formAction(
  z.object({
    orderId: zId,
    subject: z.string().regex(/^[ma]-[A-Za-z0-9_-]{1,40}$/, "Diese Verschiebung lässt sich nicht zuordnen."),
    days: zInt(-250, 250),
    reason: zText(500, "Bitte nennen Sie den Grund der Verschiebung."),
    stand: z.string().min(1).max(40),
  }),
  async (data) => {
    const user = await actionUser("tasks.manage", "orders.manage");
    await assertOrderAccess(user, data.orderId);
    const leadsOrders = hasPermission(user, "orders.manage");
    const id = data.subject.slice(2);
    if (data.subject.startsWith("m-") && !leadsOrders) throw new ActionError("Meilensteine verschiebt, wer den Auftrag führt.");
    const preview = await applyShift(
      {
        orderId: data.orderId,
        ...(data.subject.startsWith("m-") ? { milestoneId: id } : { taskId: id }),
        days: data.days,
        reason: data.reason,
        expectedFingerprint: data.stand,
        notifyAssignees: true,
        // Rutscht durch die Aufgabe ein Meilenstein, der Zieltermin oder ein Abrechnungsschritt mit,
        // ist das eine Entscheidung der Auftragsführung.
        guard: (p) => {
          if (!leadsOrders && (p.milestones.length > 0 || p.targetDate || p.billables.length > 0)) {
            throw new ActionError("Diese Verschiebung bewegt auch Meilensteine, den Zieltermin oder die geplante Abrechnung. Das übernimmt, wer den Auftrag führt.");
          }
        },
      },
      actor(user),
    );
    const parts = [preview.tasks.length ? plural(preview.tasks.length, "Aufgabe", "Aufgaben") : null, preview.milestones.length ? plural(preview.milestones.length, "Meilenstein", "Meilensteine") : null].filter(Boolean);
    return { message: `Verschiebung übernommen${parts.length ? `: ${parts.join(", ")}` : ""}. Im Verlauf festgehalten.` };
  },
);
