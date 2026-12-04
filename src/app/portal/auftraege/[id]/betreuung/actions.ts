"use server";

import { z } from "zod";
import { portalActor } from "@/lib/access";
import { formAction } from "@/lib/action";
import { ActionError } from "@/lib/session";
import { zBool, zId, zInt, zOptionalText } from "@/lib/validation";
import { portalDecideExtraBudget, portalDecidePriceChange } from "@/server/contracts";

// Entscheidungen des Kunden in der Betreuung. Der Kontakt kommt aus der Sitzung (`portalActor`,
// in der Vorschau gesperrt); ob er in diesem Auftrag über das Budget entscheidet, prüfen die
// Fachfunktionen. IDs aus dem Formular sind kein Zugriffsnachweis.

export const decideExtraAction = formAction(z.object({ orderId: zId, requestId: zId, decision: z.enum(["approve", "decline"]), note: zOptionalText(500) }), async (data) => {
  const viewer = await portalActor();
  const result = await portalDecideExtraBudget(viewer, { orderId: data.orderId, requestId: data.requestId, approve: data.decision === "approve", note: data.note ?? null });
  if (!result.changed) return { message: "Diese Anfrage war bereits entschieden." };
  return { message: data.decision === "approve" ? "Zusatzbudget freigegeben. Vielen Dank." : "Zusatzbudget abgelehnt. Das vereinbarte Kontingent bleibt unverändert." };
});

export const confirmPriceAction = formAction(z.object({ orderId: zId, changeId: zId, shownPriceCents: zInt(0, 1_000_000_000_00), agree: zBool }), async (data) => {
  const viewer = await portalActor();
  if (!data.agree) throw new ActionError("Bitte bestätigen Sie den neuen Preis mit dem Häkchen.", { agree: "Bestätigung fehlt." });
  await portalDecidePriceChange(viewer, { orderId: data.orderId, changeId: data.changeId, confirm: true, shownPriceCents: data.shownPriceCents });
  return { message: "Preisänderung bestätigt. Vielen Dank." };
});

export const declinePriceAction = formAction(z.object({ orderId: zId, changeId: zId, note: zOptionalText(500) }), async (data) => {
  const viewer = await portalActor();
  await portalDecidePriceChange(viewer, { orderId: data.orderId, changeId: data.changeId, confirm: false, note: data.note ?? null });
  return { message: "Preisänderung abgelehnt. Es gilt weiter der bisherige Preis." };
});
