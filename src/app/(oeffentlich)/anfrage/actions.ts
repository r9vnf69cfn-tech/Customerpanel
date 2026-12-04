"use server";

import { headers } from "next/headers";
import { z } from "zod";
import { formAction } from "@/lib/action";
import { ActionError } from "@/lib/errors";
import { zBool, zEmail, zOptionalText, zStringList, zText } from "@/lib/validation";
import { inquiryFormAge, submitInquiry } from "@/server/leads";

const MIN_FILL_MS = 2500;

/**
 * Öffentliches Anfrageformular. Ohne Anmeldung, deshalb mit Schutz vor Missbrauch: ein für
 * Menschen unsichtbares Feld, eine Mindestzeit zum Ausfüllen und eine Mengenbegrenzung je
 * Absender. Automatische Einsendungen erhalten dieselbe Bestätigung, es entsteht aber nichts.
 */
export const submitInquiryAction = formAction(
  z.object({
    companyName: zText(160, "Bitte nennen Sie Ihre Firma oder Ihren Namen."),
    contactName: zText(120, "Bitte nennen Sie Ihren Namen."),
    email: zEmail,
    phone: zOptionalText(60),
    website: zOptionalText(200),
    services: zStringList,
    budgetRange: zOptionalText(80),
    desiredStart: zOptionalText(120),
    origin: zOptionalText(80),
    message: zOptionalText(4000),
    consent: zBool,
    homepage: zOptionalText(200),
    t: zOptionalText(120),
  }),
  async (data, formData) => {
    const age = inquiryFormAge(data.t);
    if (data.homepage || age === null || age < MIN_FILL_MS) return { redirectTo: "/anfrage/danke" };
    if (!data.consent) throw new ActionError("Bitte bestätigen Sie, dass wir Ihre Angaben zur Bearbeitung der Anfrage speichern dürfen.", { consent: "Ohne Ihr Einverständnis können wir die Anfrage nicht bearbeiten." });
    const answers: Record<string, string> = {};
    for (const [key, value] of formData.entries()) if (key.startsWith("q:") && typeof value === "string") answers[key.slice(2)] = value;
    const head = await headers();
    const sender = head.get("x-forwarded-for")?.split(",")[0]?.trim() || head.get("x-real-ip") || null;
    await submitInquiry({ ...data, answers }, { sender });
    return { redirectTo: "/anfrage/danke" };
  },
);
