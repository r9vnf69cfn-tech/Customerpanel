"use server";

import { z } from "zod";
import { assertOrderAccess, companyScope, orderScope } from "@/lib/access";
import { ActionError, formAction } from "@/lib/action";
import { today } from "@/lib/dates";
import { db } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import { actionUser, type SessionUser } from "@/lib/session";
import { zBool, zDay, zHours, zId, zInt, zLines, zOptionalId, zOptionalText, zStringList, zText } from "@/lib/validation";
import { ABSENCE_KINDS, addAbsence, removeAbsence, removeReservation, reserveCapacity } from "@/server/capacity";
import { cancelMeeting, createMeeting, updateMeeting } from "@/server/meetings";
import { updateTask } from "@/server/tasks";

const zTime = z.string({ error: "Bitte eine Uhrzeit angeben." }).trim().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Bitte eine Uhrzeit angeben, zum Beispiel 10:00.");
const zOptionalTarget = z.preprocess((v) => (typeof v === "string" && v.trim() === "" ? undefined : v), z.string().regex(/^[oc]:[A-Za-z0-9_-]{1,64}$/, "Bitte Auftrag oder Kunde wählen.").optional());

async function resolveTarget(user: SessionUser, target: string | undefined): Promise<{ orderId: string | null; companyId: string | null }> {
  if (!target) return { orderId: null, companyId: null };
  const id = target.slice(2);
  if (target.startsWith("o:")) {
    await assertOrderAccess(user, id);
    return { orderId: id, companyId: null };
  }
  const company = await db.company.findFirst({ where: { id, ...companyScope(user) }, select: { id: true } });
  if (!company) throw new ActionError("Dieser Kunde ist nicht vorhanden oder für Sie nicht freigeschaltet.", { target: "Bitte neu wählen." });
  return { orderId: null, companyId: company.id };
}

/** Besprechung laden, wenn der Benutzer sie ändern darf: Verantwortliche Person oder Auftragsführung. */
async function editableMeeting(user: SessionUser, meetingId: string) {
  const meeting = await db.meeting.findFirst({
    where: { id: meetingId, OR: [{ order: orderScope(user) }, { orderId: null, company: companyScope(user) }, { ownerUserId: user.id }] },
    select: { id: true, ownerUserId: true, orderId: true },
  });
  if (!meeting) throw new ActionError("Die Besprechung wurde nicht gefunden.");
  if (meeting.ownerUserId !== user.id && !hasPermission(user, "orders.manage")) throw new ActionError("Diese Besprechung kann nur die verantwortliche Person oder die Projektleitung ändern.");
  return meeting;
}

const meetingFields = {
  title: zText(160, "Bitte einen Titel angeben."),
  day: zDay,
  time: zTime,
  duration: zInt(5, 720),
  location: zOptionalText(200),
  userIds: zStringList,
  agenda: zLines(30),
  customerVisible: zBool,
};

export const planMeetingAction = formAction(z.object({ ...meetingFields, target: zOptionalTarget }), async (data) => {
  const user = await actionUser();
  const ref = await resolveTarget(user, data.target);
  const meeting = await createMeeting(
    { title: data.title, ...ref, day: data.day, time: data.time, durationMinutes: data.duration, location: data.location, ownerUserId: user.id, userIds: [...new Set([user.id, ...data.userIds])], agenda: data.agenda, customerVisible: ref.orderId || ref.companyId ? data.customerVisible : false },
    { userId: user.id, label: user.name },
  );
  return { message: "Besprechung geplant.", redirectTo: `/kalender/termin/${meeting.id}` };
});

export const updateMeetingAction = formAction(z.object({ ...meetingFields, meetingId: zId, contactIds: zStringList, ownerUserId: zOptionalId }), async (data) => {
  const user = await actionUser();
  const meeting = await editableMeeting(user, data.meetingId);
  await updateMeeting(
    meeting.id,
    { title: data.title, day: data.day, time: data.time, durationMinutes: data.duration, location: data.location, ownerUserId: data.ownerUserId ?? meeting.ownerUserId, userIds: data.userIds, contactIds: data.contactIds, agenda: data.agenda, customerVisible: data.customerVisible },
    { userId: user.id, label: user.name },
  );
  return { message: "Besprechung gespeichert." };
});

export const cancelMeetingAction = formAction(z.object({ meetingId: zId, reason: zOptionalText(300) }), async (data) => {
  const user = await actionUser();
  const meeting = await editableMeeting(user, data.meetingId);
  await cancelMeeting(meeting.id, data.reason ?? "", { userId: user.id, label: user.name });
  return { message: "Besprechung abgesagt.", redirectTo: "/kalender" };
});

// ── Abwesenheiten und reservierte Zeit ─────────────────────────────────────

export const addAbsenceAction = formAction(
  z.object({ userId: zOptionalId, fromDate: zDay, toDate: zDay, kind: z.enum(ABSENCE_KINDS), note: zOptionalText(300), substituteId: zOptionalId }),
  async (data) => {
    const user = await actionUser();
    const userId = data.userId ?? user.id;
    // Eigene Abwesenheiten trägt jede Person selbst ein, fremde nur die Auftragsführung.
    if (userId !== user.id && !hasPermission(user, "orders.manage")) throw new ActionError("Abwesenheiten anderer Personen dürfen Sie nicht eintragen.", { userId: "Bitte sich selbst wählen." });
    await addAbsence({ userId, fromDate: data.fromDate, toDate: data.toDate, kind: data.kind, note: data.note, substituteId: data.substituteId }, { userId: user.id, label: user.name });
    return { message: "Abwesenheit eingetragen." };
  },
);

export const removeAbsenceAction = formAction(z.object({ absenceId: zId }), async (data) => {
  const user = await actionUser();
  const absence = await db.absence.findUnique({ where: { id: data.absenceId }, select: { userId: true } });
  if (!absence) return { message: "Die Abwesenheit war bereits entfernt." };
  if (absence.userId !== user.id && !hasPermission(user, "orders.manage")) throw new ActionError("Abwesenheiten anderer Personen dürfen Sie nicht entfernen.");
  await removeAbsence(data.absenceId, { userId: user.id, label: user.name });
  return { message: "Abwesenheit entfernt." };
});

export const reserveCapacityAction = formAction(
  z.object({ userId: zId, weekOf: zDay, weeks: zInt(1, 26), minutes: zHours, orderId: zOptionalId, note: zOptionalText(200) }),
  async (data) => {
    const user = await actionUser("orders.manage");
    if (data.orderId) await assertOrderAccess(user, data.orderId);
    await reserveCapacity({ userId: data.userId, weekOf: data.weekOf, weeks: data.weeks, minutes: data.minutes, orderId: data.orderId, note: data.note }, { userId: user.id, label: user.name });
    return { message: "Zeit reserviert." };
  },
);

export const removeReservationAction = formAction(z.object({ reservationId: zId }), async (data) => {
  const user = await actionUser("orders.manage");
  await removeReservation(data.reservationId, { userId: user.id, label: user.name });
  return { message: "Reservierung entfernt." };
});

/** Vertretung: eine offene Aufgabe der abwesenden Person übernehmen. */
export const takeOverTaskAction = formAction(z.object({ taskId: zId }), async (data) => {
  const user = await actionUser();
  const task = await db.task.findUnique({ where: { id: data.taskId }, select: { id: true, orderId: true, assigneeId: true, title: true } });
  if (!task) throw new ActionError("Die Aufgabe wurde nicht gefunden.");
  if (task.orderId) await assertOrderAccess(user, task.orderId);
  else if (!hasPermission(user, "tasks.manage")) throw new ActionError("Für diese Aktion fehlt die Berechtigung.");
  if (task.assigneeId === user.id) return { message: "Die Aufgabe liegt bereits bei Ihnen." };
  // Übernehmen darf die eingetragene Vertretung der bisher zuständigen Person oder wer Aufgaben verwaltet.
  if (!hasPermission(user, "tasks.manage")) {
    const substitute = task.assigneeId ? await db.absence.findFirst({ where: { userId: task.assigneeId, substituteId: user.id, toDate: { gte: today() } }, select: { id: true } }) : null;
    if (!substitute) throw new ActionError("Übernehmen kann die eingetragene Vertretung oder die Projektleitung.");
  }
  await updateTask({ taskId: task.id, patch: { assigneeId: user.id } }, { userId: user.id, label: user.name });
  return { message: `Übernommen: ${task.title}` };
});
