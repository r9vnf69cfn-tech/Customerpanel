"use server";

import { z } from "zod";
import { portalActor } from "@/lib/access";
import { formAction } from "@/lib/action";
import { today } from "@/lib/dates";
import { zDay, zId, zOptionalMoney, zOptionalText, zText } from "@/lib/validation";
import { portalAddLead, portalRateLead } from "@/server/ads";

// Rückmeldung des Kunden zur Qualität seiner Anfragen. Der Zugriff auf den Auftrag wird in den
// Fachfunktionen über `portalOrderScope` geprüft – die IDs aus dem Browser beweisen nichts.

const zChoice = z.enum(["BAD", "GOOD", "QUOTED", "WON"], { error: "Bitte wählen Sie eine Einschätzung." });

export const rateLeadAction = formAction(z.object({ orderId: zId, leadId: zId, quality: zChoice, value: zOptionalMoney, note: zOptionalText(500) }), async (data) => {
  const viewer = await portalActor();
  await portalRateLead(viewer, { orderId: data.orderId, leadId: data.leadId, quality: data.quality, valueCents: data.quality === "WON" ? data.value : null, note: data.note ?? null });
  return { message: "Danke, Ihre Einschätzung ist gespeichert." };
});

export const addLeadAction = formAction(
  z.object({ orderId: zId, orderItemId: zId, date: zDay, label: zText(160, "Bitte beschreiben Sie die Anfrage kurz."), channel: zText(40, "Bitte wählen."), quality: zChoice, value: zOptionalMoney, note: zOptionalText(500) }),
  async (data) => {
    const viewer = await portalActor();
    const result = await portalAddLead(viewer, { orderId: data.orderId, orderItemId: data.orderItemId, date: data.date, label: data.label, channel: data.channel, quality: data.quality, valueCents: data.quality === "WON" ? data.value : null, note: data.note ?? null, today: today() });
    return { message: result.created ? "Danke, die Anfrage ist gemeldet." : "Diese Anfrage war bereits gemeldet." };
  },
);
