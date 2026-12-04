"use server";

import { z } from "zod";
import { companyScope } from "@/lib/access";
import { formAction } from "@/lib/action";
import { db } from "@/lib/db";
import { actionUser, ActionError } from "@/lib/session";
import { zId, zOptionalDay, zOptionalId, zText } from "@/lib/validation";
import { createQuote } from "@/server/quotes";

export const createQuoteAction = formAction(
  z.object({
    companyId: zId,
    contactId: zOptionalId,
    brandId: zOptionalId,
    leadId: zOptionalId,
    title: zText(160, "Bitte einen Titel angeben."),
    desiredStart: zOptionalDay,
  }),
  async (data) => {
    const user = await actionUser("sales.manage");
    const company = await db.company.findFirst({ where: { id: data.companyId, archivedAt: null, ...companyScope(user) }, select: { id: true } });
    if (!company) throw new ActionError("Der Kunde ist nicht vorhanden, archiviert oder für Sie nicht freigeschaltet.");
    const quote = await createQuote(
      { companyId: company.id, contactId: data.contactId ?? null, brandId: data.brandId ?? null, leadId: data.leadId ?? null, title: data.title, desiredStart: data.desiredStart },
      { userId: user.id, label: user.name },
    );
    return { redirectTo: `/vertrieb/angebote/${quote.id}` };
  },
);
