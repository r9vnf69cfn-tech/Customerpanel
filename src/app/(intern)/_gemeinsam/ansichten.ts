"use server";

import { z } from "zod";
import { formAction } from "@/lib/action";
import { db } from "@/lib/db";
import { actionUser, ActionError } from "@/lib/session";
import { zId, zText } from "@/lib/validation";

// Gespeicherte Ansichten sind persönlich: Jede Person sieht und ändert nur ihre eigenen.

export const saveViewAction = formAction(z.object({ scope: zText(60), name: zText(60, "Bitte einen Namen angeben."), query: z.string().max(1000).default("") }), async (data) => {
  const user = await actionUser();
  const count = await db.savedView.count({ where: { userId: user.id, scope: data.scope } });
  if (count >= 20) throw new ActionError("Mehr als 20 Ansichten je Bereich lassen sich nicht speichern. Bitte entfernen Sie zuerst eine nicht mehr benötigte.");
  const existing = await db.savedView.findFirst({ where: { userId: user.id, scope: data.scope, name: data.name } });
  if (existing) await db.savedView.update({ where: { id: existing.id }, data: { query: data.query } });
  else await db.savedView.create({ data: { userId: user.id, scope: data.scope, name: data.name, query: data.query, sortOrder: count } });
  return { message: existing ? `Ansicht „${data.name}“ aktualisiert.` : `Ansicht „${data.name}“ gespeichert.` };
});

export const deleteViewAction = formAction(z.object({ id: zId }), async (data) => {
  const user = await actionUser();
  await db.savedView.deleteMany({ where: { id: data.id, userId: user.id } });
  return { message: "Ansicht entfernt." };
});
