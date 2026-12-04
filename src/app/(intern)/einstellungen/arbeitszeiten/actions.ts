"use server";

import { z } from "zod";
import { formAction } from "@/lib/action";
import { actionUser, type SessionUser } from "@/lib/session";
import { zBool, zDay, zId, zInt, zText } from "@/lib/validation";
import { WEEKDAY_KEYS } from "@/lib/work-week";
import { addHoliday, copyHolidays, removeHoliday, saveQuietHours, saveWorkingHours } from "@/server/settings";

// Arbeitszeiten, Versandzeiten und Feiertage – nur mit dem Recht „Agentureinstellungen ändern“.

const actor = (user: SessionUser) => ({ userId: user.id, label: user.name });
const zStand = z.preprocess((v) => (typeof v === "string" && v !== "" ? v : null), z.string().max(2000).nullable());

export const saveWorkingHoursAction = formAction(z.looseObject({ stand: zStand }), async (data) => {
  const user = await actionUser("settings.agency");
  const values = data as Record<string, unknown>;
  const days: Record<string, { from: string; to: string } | null> = {};
  for (const key of WEEKDAY_KEYS) {
    days[key] = zBool.parse(values[`${key}On`]) ? { from: String(values[`${key}From`] ?? ""), to: String(values[`${key}To`] ?? "") } : null;
  }
  const result = await saveWorkingHours({ days, expected: data.stand }, actor(user));
  return { message: result.changed ? "Arbeitszeiten gespeichert. Die Auslastung rechnet ab sofort damit." : "Keine Änderung – die Arbeitszeiten bleiben, wie sie sind." };
});

export const saveQuietHoursAction = formAction(
  z.object({ mode: z.enum(["CUSTOM", "WORKING_HOURS"], { error: "Bitte eine der beiden Möglichkeiten wählen." }), from: z.string().max(8).default(""), to: z.string().max(8).default(""), weekends: zBool, holidays: zBool, stand: zStand }),
  async (data) => {
    const user = await actionUser("settings.agency");
    const result = await saveQuietHours({ mode: data.mode, from: data.from, to: data.to, weekends: data.weekends, holidays: data.holidays, expected: data.stand }, actor(user));
    return { message: result.changed ? "Versandzeiten gespeichert. Neue Erinnerungen richten sich danach." : "Keine Änderung – die Versandzeiten bleiben, wie sie sind." };
  },
);

export const addHolidayAction = formAction(z.object({ date: zDay, name: zText(80, "Bitte eine Bezeichnung angeben.") }), async (data) => {
  const user = await actionUser("settings.agency");
  await addHoliday({ date: data.date, name: data.name }, actor(user));
  return { message: `„${data.name}“ eingetragen.` };
});

export const removeHolidayAction = formAction(z.object({ id: zId }), async (data) => {
  const user = await actionUser("settings.agency");
  await removeHoliday({ id: data.id }, actor(user));
  return { message: "Feiertag entfernt." };
});

export const copyHolidaysAction = formAction(z.object({ fromYear: zInt(2000, 2100), toYear: zInt(2000, 2100) }), async (data) => {
  const user = await actionUser("settings.agency");
  const result = await copyHolidays({ fromYear: data.fromYear, toYear: data.toYear }, actor(user));
  if (result.created === 0) return { message: `Für ${data.toYear} waren bereits alle Feiertage eingetragen.` };
  return { message: `${result.created} ${result.created === 1 ? "Feiertag" : "Feiertage"} nach ${data.toYear} übernommen${result.skipped ? `, ${result.skipped} waren bereits eingetragen` : ""}.` };
});
