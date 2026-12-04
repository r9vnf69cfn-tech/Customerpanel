"use server";

import { z } from "zod";
import { ActionError, formAction } from "@/lib/action";
import { db } from "@/lib/db";
import { formatDuration } from "@/lib/money";
import { actionUser, can, type SessionUser } from "@/lib/session";
import { zDay, zHours, zId, zOptionalId, zOptionalText, zText } from "@/lib/validation";
import { assertBookable, deleteTime, discardTimer, logTime, startTimer, stopTimer, timeScope, updateTime, type TimeActor } from "@/server/time";

// Zeiterfassung: Jede Aktion verlangt „Zeiten erfassen“ und prüft das Ziel der Buchung
// (Auftrag, Leistung, Aufgabe, Kunde) gegen den Zugriff der Person. Fremde Einträge ändert nur,
// wer „Alle Zeiten ansehen“ hat.

const zKind = z.enum(["BILLABLE", "INTERNAL", "GOODWILL"], { error: "Bitte die Art wählen." });
const target = { orderId: zOptionalId, orderItemId: zOptionalId, taskId: zOptionalId, companyId: zOptionalId, activityType: zOptionalText(60), kind: zKind };
const zDescription = zText(300, "Bitte kurz beschreiben, woran gearbeitet wurde.");

const timeActor = (user: SessionUser): TimeActor => ({ userId: user.id, label: user.name, manageOthers: can(user, "time.view_all") });

export const startTimerAction = formAction(z.object({ description: zDescription, ...target }), async (data) => {
  const user = await actionUser("time.track");
  await assertBookable(user, data);
  await startTimer(
    { userId: user.id, description: data.description, kind: data.kind, activityType: data.activityType ?? null, orderId: data.orderId ?? null, orderItemId: data.orderItemId ?? null, taskId: data.taskId ?? null, companyId: data.orderId ? null : (data.companyId ?? null) },
    timeActor(user),
  );
  return { message: "Die Zeitmessung läuft." };
});

export const stopTimerAction = formAction(z.object({ description: zOptionalText(300) }), async (data) => {
  const user = await actionUser("time.track");
  const entry = await stopTimer(user.id, { userId: user.id, label: user.name }, data.description ?? undefined);
  if (!entry) throw new ActionError("Es läuft keine Zeitmessung.");
  return { message: `${formatDuration(entry.minutes)} gebucht.` };
});

export const discardTimerAction = formAction(z.object({}), async () => {
  const user = await actionUser("time.track");
  const removed = await discardTimer(user.id, { userId: user.id, label: user.name });
  if (!removed) throw new ActionError("Es läuft keine Zeitmessung.");
  return { message: "Zeitmessung verworfen – nichts gebucht." };
});

export const logTimeAction = formAction(z.object({ userId: zOptionalId, date: zDay, hours: zHours, description: zDescription, ...target }), async (data) => {
  const user = await actionUser("time.track");
  const userId = data.userId ?? user.id;
  if (userId !== user.id && !can(user, "time.view_all")) throw new ActionError("Zeiten anderer Personen dürfen Sie nicht buchen.");
  await assertBookable(user, data);
  const entry = await logTime(
    { userId, date: data.date, minutes: data.hours, description: data.description, kind: data.kind, activityType: data.activityType ?? null, orderId: data.orderId ?? null, orderItemId: data.orderItemId ?? null, taskId: data.taskId ?? null, companyId: data.orderId ? null : (data.companyId ?? null) },
    timeActor(user),
  );
  return { message: `${formatDuration(entry.minutes)} gebucht.` };
});

/** Der Eintrag muss für die Person sichtbar sein, bevor sie ihn ändert oder löscht. */
async function assertEntry(user: SessionUser, entryId: string) {
  const entry = await db.timeEntry.findFirst({ where: { AND: [{ id: entryId }, timeScope(user)] }, select: { id: true } });
  if (!entry) throw new ActionError("Der Zeiteintrag ist nicht vorhanden oder für Sie nicht freigeschaltet.");
}

export const updateTimeAction = formAction(z.object({ entryId: zId, date: zDay, hours: zHours, description: zDescription, ...target }), async (data) => {
  const user = await actionUser("time.track");
  await assertEntry(user, data.entryId);
  await assertBookable(user, data);
  await updateTime(
    {
      entryId: data.entryId,
      patch: { date: data.date, minutes: data.hours, description: data.description, kind: data.kind, activityType: data.activityType ?? "Allgemein", orderId: data.orderId ?? null, orderItemId: data.orderItemId ?? null, taskId: data.taskId ?? null, companyId: data.orderId ? null : (data.companyId ?? null) },
    },
    timeActor(user),
  );
  return { message: "Zeiteintrag gespeichert." };
});

export const deleteTimeAction = formAction(z.object({ entryId: zId }), async (data) => {
  const user = await actionUser("time.track");
  await assertEntry(user, data.entryId);
  await deleteTime(data.entryId, timeActor(user));
  return { message: "Zeiteintrag gelöscht." };
});
