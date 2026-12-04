"use server";

import { z } from "zod";
import { assertOrderAccess, companyScope } from "@/lib/access";
import { ActionError, formAction } from "@/lib/action";
import { isoDay, today } from "@/lib/dates";
import { db } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import { actionUser } from "@/lib/session";
import { zId } from "@/lib/validation";
import { completeCommitment } from "@/server/activity";
import { remindOpenMaterial } from "@/server/onboarding";
import { setTaskStatus } from "@/server/tasks";

/** Aufgabe aus dem Tagesplan abhaken. */
export const completeTaskAction = formAction(z.object({ taskId: zId }), async (data) => {
  const user = await actionUser();
  const task = await db.task.findUnique({ where: { id: data.taskId }, select: { id: true, title: true, orderId: true, assigneeId: true, createdById: true } });
  if (!task) throw new ActionError("Die Aufgabe wurde nicht gefunden.");
  if (task.orderId) await assertOrderAccess(user, task.orderId);
  const own = task.assigneeId === user.id || (!task.orderId && task.createdById === user.id);
  if (!own && !hasPermission(user, "tasks.manage")) throw new ActionError("Diese Aufgabe ist einer anderen Person zugewiesen.");
  await setTaskStatus({ taskId: task.id, status: "DONE" }, { userId: user.id, label: user.name });
  return { message: `Erledigt: ${task.title}` };
});

/** Zusage aus dem Tagesplan abhaken. */
export const completeCommitmentAction = formAction(z.object({ activityId: zId }), async (data) => {
  const user = await actionUser();
  const activity = await db.activity.findUnique({ where: { id: data.activityId }, select: { id: true, title: true, orderId: true, companyId: true, ownerUserId: true, authorUserId: true } });
  if (!activity) throw new ActionError("Die Zusage wurde nicht gefunden.");
  if (activity.orderId) await assertOrderAccess(user, activity.orderId);
  else if (activity.companyId) {
    const company = await db.company.findFirst({ where: { id: activity.companyId, ...companyScope(user) }, select: { id: true } });
    if (!company) throw new ActionError("Diese Zusage ist für Sie nicht freigeschaltet.");
  } else if (activity.ownerUserId !== user.id && activity.authorUserId !== user.id) throw new ActionError("Diese Zusage gehört einer anderen Person.");
  await completeCommitment(activity.id, { userId: user.id, label: user.name });
  return { message: `Zusage eingelöst: ${activity.title}` };
});

/**
 * Erinnert die zuständigen Kontakte gesammelt an alle offenen Materialpunkte eines Auftrags.
 * Höchstens eine Erinnerung je Auftrag, Kontakt und Tag.
 */
export const remindMaterialAction = formAction(z.object({ orderId: zId }), async (data) => {
  const user = await actionUser("orders.manage", "tasks.manage");
  await assertOrderAccess(user, data.orderId);
  const result = await remindOpenMaterial(data.orderId, { userId: user.id, label: user.name }, { dedupe: `hand:${isoDay(today())}` });
  if (result.open === 0) return { message: "Es ist kein Material mehr offen." };
  if (result.sent === 0) return { message: "Heute wurde bereits erinnert – eine zweite Nachricht geht nicht hinaus." };
  return { message: `Erinnerung an ${result.open === 1 ? "einen offenen Punkt" : `${result.open} offene Punkte`} gesendet.` };
});
