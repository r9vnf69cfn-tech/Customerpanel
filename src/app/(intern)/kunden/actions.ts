"use server";

import { z } from "zod";
import { formAction } from "@/lib/action";
import { actionUser, ActionError } from "@/lib/session";
import { zBool, zNullableText, zOptionalEmail, zOptionalId, zOptionalText, zText, zUrlOptional } from "@/lib/validation";
import { createCompany } from "@/server/customers";

/** Legt einen Kunden an und öffnet seine Akte. Ähnliche Kunden müssen vorher bewusst bestätigt sein. */
export const createCompanyAction = formAction(
  z.object({
    name: zText(160, "Bitte den Namen der Firma angeben."),
    website: zUrlOptional,
    industry: zNullableText(120),
    origin: zNullableText(160),
    accountManagerId: zOptionalId,
    street: zNullableText(160),
    zip: zNullableText(12),
    city: zNullableText(120),
    contactSalutation: z.enum(["", "Frau", "Herr"]).default(""),
    contactFirstName: zOptionalText(80),
    contactLastName: zOptionalText(80),
    contactPosition: zNullableText(120),
    contactEmail: zOptionalEmail,
    contactPhone: zNullableText(40),
    acceptDuplicates: zBool,
  }),
  async (data) => {
    const user = await actionUser("customers.manage");
    const hasContact = !!(data.contactFirstName || data.contactLastName);
    if (!hasContact && (data.contactEmail || data.contactPhone || data.contactPosition)) {
      throw new ActionError("Bitte den Namen des Ansprechpartners angeben – oder die Angaben zum Ansprechpartner leer lassen.", { contactLastName: "Name fehlt." });
    }
    const company = await createCompany(
      {
        name: data.name,
        website: data.website,
        industry: data.industry,
        origin: data.origin,
        accountManagerId: data.accountManagerId ?? null,
        street: data.street,
        zip: data.zip,
        city: data.city,
        contact: hasContact
          ? { salutation: data.contactSalutation, firstName: data.contactFirstName, lastName: data.contactLastName, position: data.contactPosition, email: data.contactEmail, phone: data.contactPhone }
          : null,
        acceptDuplicates: data.acceptDuplicates,
      },
      { userId: user.id, label: user.name },
    );
    return { message: `${company.number} ${company.name} angelegt.`, redirectTo: `/kunden/${company.id}` };
  },
);
