"use server";

import { z } from "zod";
import { ActionError, formAction } from "@/lib/action";
import { actionUser } from "@/lib/session";
import { zId } from "@/lib/validation";
import { markRead, markUnread, openNotification } from "@/server/inbox";

export const openNotificationAction = formAction(z.object({ id: zId }), async (data) => {
  const user = await actionUser();
  const target = await openNotification(user.id, data.id);
  if (!target) throw new ActionError("Dieser Eintrag ist nicht mehr vorhanden.");
  return { redirectTo: target };
});

export const markReadAction = formAction(z.object({ id: zId }), async (data) => {
  const user = await actionUser();
  await markRead(user.id, [data.id]);
});

export const markUnreadAction = formAction(z.object({ id: zId }), async (data) => {
  const user = await actionUser();
  await markUnread(user.id, data.id);
});

export const markAllReadAction = formAction(z.object({}), async () => {
  const user = await actionUser();
  const count = await markRead(user.id);
  return { message: count === 0 ? "Es war nichts mehr ungelesen." : count === 1 ? "Ein Eintrag als gelesen markiert." : `${count} Einträge als gelesen markiert.` };
});
