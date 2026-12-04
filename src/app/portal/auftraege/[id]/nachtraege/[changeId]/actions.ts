"use server";

import { z } from "zod";
import { portalActor } from "@/lib/access";
import { formAction } from "@/lib/action";
import { ActionError } from "@/lib/session";
import { zBool, zId, zInt, zText, zVersion } from "@/lib/validation";
import { portalConfirmChange, portalDeclineChange } from "@/server/changes";

// Entscheidung des Kunden über einen Nachtrag. Der Kontakt kommt aus der Sitzung
// (`portalActor`, in der Vorschau gesperrt); ob er in diesem Auftrag über das Budget
// entscheidet, prüft die Fachfunktion. IDs aus dem Formular sind kein Zugriffsnachweis.

export const confirmChangeAction = formAction(
  z.object({ orderId: zId, changeId: zId, shownNetCents: zInt(0, 1_000_000_000_00), version: zVersion, agree: zBool }),
  async (data) => {
    const viewer = await portalActor();
    if (!data.agree) throw new ActionError("Bitte bestätigen Sie den Betrag mit dem Häkchen.", { agree: "Bestätigung fehlt." });
    await portalConfirmChange(viewer, { orderId: data.orderId, changeId: data.changeId, shownNetCents: data.shownNetCents, expectedVersion: data.version });
    return { message: "Nachtrag bestätigt. Vielen Dank." };
  },
);

export const declineChangeAction = formAction(z.object({ orderId: zId, changeId: zId, reason: zText(1000, "Bitte nennen Sie kurz den Grund.") }), async (data) => {
  const viewer = await portalActor();
  await portalDeclineChange(viewer, data);
  return { message: "Nachtrag abgelehnt. Der vereinbarte Umfang bleibt unverändert." };
});
