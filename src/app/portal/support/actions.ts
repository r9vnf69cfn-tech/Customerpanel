"use server";

import { z } from "zod";
import { portalActor } from "@/lib/access";
import { formAction } from "@/lib/action";
import { zBool, zId, zOptionalId, zOptionalText, zText } from "@/lib/validation";
import { portalCreateTicket, portalReply } from "@/server/support";

// Support im Kundenportal. `portalActor` lehnt die Vorschau ab; die Portalfunktionen prüfen,
// dass Auftrag, Website und Ticket für genau diesen Kontakt sichtbar sind.

export const reportTicketAction = formAction(
  z.object({ title: zText(160, "Bitte beschreiben Sie das Anliegen in einer Zeile."), description: zText(5000, "Bitte beschreiben Sie kurz, was nicht stimmt oder was Sie brauchen."), url: zOptionalText(500), managedSiteId: zOptionalId, orderId: zOptionalId, screenshotFileId: zOptionalId, urgent: zBool }),
  async (data) => {
    const viewer = await portalActor();
    const ticket = await portalCreateTicket(viewer, data);
    return { message: `Danke – Ihr Anliegen ${ticket.number} ist bei uns eingegangen.`, redirectTo: `/portal/support/${ticket.id}` };
  },
);

export const replyTicketAction = formAction(z.object({ ticketId: zId, body: zText(5000, "Bitte eine Nachricht eingeben.") }), async (data) => {
  const viewer = await portalActor();
  await portalReply(viewer, data);
  return { message: "Nachricht gesendet." };
});
