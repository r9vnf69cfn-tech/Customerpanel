"use server";

import { z } from "zod";
import { assertOrderAccess, companyScope, orderScope } from "@/lib/access";
import { ActionError, formAction } from "@/lib/action";
import { today } from "@/lib/dates";
import { db } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import { actionUser, type SessionUser } from "@/lib/session";
import { zBool, zDay, zHours, zId, zInt, zLines, zOptionalDay, zOptionalId, zOptionalText, zStringList, zText } from "@/lib/validation";
import { ABSENCE_KINDS, addAbsence, removeAbsence, removeReservation, reserveCapacity } from "@/server/capacity";
import { discardClientUpdate, publishClientUpdate, saveClientUpdate } from "@/server/client-updates";
import { addAgendaPoint, addOutcome, cancelMeeting, concludeMeeting, createMeeting, parseParticipants, prepareMeetingUpdate, removeOutcome, setAgendaPointDone, updateMeeting, updateProtocol } from "@/server/meetings";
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
    where: { id: meetingId, OR: [{ order: { is: orderScope(user) } }, { orderId: null, company: { is: companyScope(user) } }, { ownerUserId: user.id }] },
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

// ── Besprechungsmodus ──────────────────────────────────────────────────────

/** Führen darf, wer die Besprechung sehen kann und verantwortlich ist, teilnimmt oder Aufträge führt. */
async function runnableMeeting(user: SessionUser, meetingId: string) {
  const meeting = await db.meeting.findFirst({
    where: { id: meetingId, OR: [{ order: { is: orderScope(user) } }, { orderId: null, company: { is: companyScope(user) } }, { ownerUserId: user.id }] },
    select: { id: true, ownerUserId: true, orderId: true, participants: true },
  });
  if (!meeting) throw new ActionError("Die Besprechung wurde nicht gefunden.");
  const takesPart = parseParticipants(meeting.participants).some((p) => p.userId === user.id);
  if (meeting.ownerUserId !== user.id && !takesPart && !hasPermission(user, "orders.manage")) throw new ActionError("Diese Besprechung führen die Teilnehmenden oder die Projektleitung.");
  return meeting;
}

export const toggleAgendaPointAction = formAction(z.object({ meetingId: zId, index: zInt(0, 100), done: zBool }), async (data) => {
  const user = await actionUser();
  const meeting = await runnableMeeting(user, data.meetingId);
  await setAgendaPointDone(meeting.id, data.index, data.done);
  return {};
});

export const addAgendaPointAction = formAction(z.object({ meetingId: zId, title: zText(160, "Bitte den Gesprächspunkt benennen.") }), async (data) => {
  const user = await actionUser();
  const meeting = await runnableMeeting(user, data.meetingId);
  await addAgendaPoint(meeting.id, data.title);
  return {};
});

export const addOutcomeAction = formAction(
  z.object({ meetingId: zId, kind: z.enum(["DECISION", "TASK", "COMMITMENT", "NOTE"]), text: zText(500, "Bitte das Ergebnis in einem Satz festhalten."), topic: zOptionalText(160), assigneeId: zOptionalId, dueDate: zOptionalDay }),
  async (data) => {
    const user = await actionUser();
    const meeting = await runnableMeeting(user, data.meetingId);
    await addOutcome(meeting.id, { kind: data.kind, text: data.text, topic: data.topic || null, assigneeId: data.assigneeId, dueDate: data.dueDate });
    return {};
  },
);

export const removeOutcomeAction = formAction(z.object({ meetingId: zId, outcomeId: zText(64) }), async (data) => {
  const user = await actionUser();
  const meeting = await runnableMeeting(user, data.meetingId);
  await removeOutcome(meeting.id, data.outcomeId);
  return {};
});

export const concludeMeetingAction = formAction(z.object({ meetingId: zId, clientUpdate: zBool }), async (data) => {
  const user = await actionUser();
  const meeting = await runnableMeeting(user, data.meetingId);
  const result = await concludeMeeting(meeting.id, { clientUpdate: data.clientUpdate }, { userId: user.id, label: user.name });
  return { message: result.fresh ? "Besprechung abgeschlossen. Das Protokoll können Sie jetzt bearbeiten." : "Die Besprechung war bereits abgeschlossen.", redirectTo: `/kalender/termin/${meeting.id}` };
});

export const updateProtocolAction = formAction(z.object({ meetingId: zId, protocol: zText(20000, "Das Protokoll darf nicht leer sein.") }), async (data) => {
  const user = await actionUser();
  const meeting = await runnableMeeting(user, data.meetingId);
  await updateProtocol(meeting.id, data.protocol, { userId: user.id, label: user.name });
  return { message: "Protokoll gespeichert." };
});

export const prepareMeetingUpdateAction = formAction(z.object({ meetingId: zId }), async (data) => {
  const user = await actionUser();
  const meeting = await runnableMeeting(user, data.meetingId);
  await prepareMeetingUpdate(meeting.id, { userId: user.id, label: user.name });
  return { message: "Entwurf des Kundenupdates angelegt." };
});

/** Kundenupdate laden, wenn der Benutzer den Auftrag sieht und Entwürfe bearbeiten darf. */
async function editableUpdate(user: SessionUser, updateId: string) {
  const update = await db.clientUpdate.findUnique({ where: { id: updateId }, select: { id: true, orderId: true } });
  if (!update) throw new ActionError("Das Update wurde nicht gefunden.");
  await assertOrderAccess(user, update.orderId);
  if (!hasPermission(user, "orders.manage") && !hasPermission(user, "portal.publish")) throw new ActionError("Kundenupdates bearbeitet die Projektleitung.");
  return update;
}

export const saveClientUpdateAction = formAction(z.object({ updateId: zId, title: zText(200, "Bitte einen Titel angeben."), body: zText(10000, "Bitte einen Text angeben.") }), async (data) => {
  const user = await actionUser();
  const update = await editableUpdate(user, data.updateId);
  await saveClientUpdate(update.id, { title: data.title, body: data.body }, { userId: user.id, label: user.name });
  return { message: "Entwurf gespeichert." };
});

/** Veröffentlichen ist eine bewusste Handlung mit eigenem Recht. */
export const publishClientUpdateAction = formAction(z.object({ updateId: zId }), async (data) => {
  const user = await actionUser("portal.publish");
  const update = await editableUpdate(user, data.updateId);
  await publishClientUpdate(update.id, { userId: user.id, label: user.name });
  return { message: "Kundenupdate veröffentlicht. Der Kunde sieht es im Portal und erhält einen Hinweis per E-Mail." };
});

export const discardClientUpdateAction = formAction(z.object({ updateId: zId }), async (data) => {
  const user = await actionUser();
  const update = await editableUpdate(user, data.updateId);
  await discardClientUpdate(update.id, { userId: user.id, label: user.name });
  return { message: "Entwurf verworfen." };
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
