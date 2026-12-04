"use server";

import { z } from "zod";
import { formAction } from "@/lib/action";
import { db } from "@/lib/db";
import { ActionError } from "@/lib/errors";
import { actionUser } from "@/lib/session";
import { zBool, zInt } from "@/lib/validation";
import { checkSequence, SEQUENCE_ORDER, sequenceYear, updateSequence, type SequenceCheck } from "@/server/settings";

// Nummernkreise ändern – nur mit dem Recht „Agentureinstellungen ändern“. Vor dem Speichern
// prüft der Server, dass keine Nummer doppelt vergeben werden könnte.

const zKey = z.enum(SEQUENCE_ORDER as [string, ...string[]]);
const shape = { key: zKey, pattern: z.string().trim().min(1, "Bitte ein Muster angeben.").max(40, "Höchstens 40 Zeichen."), nextValue: zInt(1, 9999999), yearlyReset: zBool };

/** Prüft eine geplante Änderung, ohne zu speichern (Vorschau im Dialog). */
export async function previewSequenceAction(input: { key: string; pattern: string; nextValue: number; yearlyReset: boolean }): Promise<{ ok: true; check: SequenceCheck } | { ok: false; error: string }> {
  try {
    await actionUser("settings.agency");
    const data = z.object({ key: zKey, pattern: z.string().trim().max(60), nextValue: z.number(), yearlyReset: z.boolean() }).parse(input);
    const year = await sequenceYear();
    const check = await checkSequence(db, { key: data.key as (typeof SEQUENCE_ORDER)[number], pattern: data.pattern, nextValue: data.nextValue, yearlyReset: data.yearlyReset }, year);
    return { ok: true, check };
  } catch (error) {
    return { ok: false, error: error instanceof ActionError ? error.message : "Die Vorschau konnte nicht berechnet werden." };
  }
}

export const updateSequenceAction = formAction(z.object({ ...shape, expectedPattern: z.string().max(60), expectedNext: zInt(1, 99999999) }), async (data) => {
  const user = await actionUser("settings.agency");
  const result = await updateSequence(
    { key: data.key as (typeof SEQUENCE_ORDER)[number], pattern: data.pattern, nextValue: data.nextValue, yearlyReset: data.yearlyReset, expected: { pattern: data.expectedPattern, nextValue: data.expectedNext } },
    { userId: user.id, label: user.name },
  );
  return { message: result.changed ? `Gespeichert. Die nächste Nummer ist ${result.next}.` : "Keine Änderung – der Nummernkreis bleibt, wie er ist." };
});
