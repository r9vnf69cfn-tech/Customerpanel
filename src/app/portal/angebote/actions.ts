"use server";

import { z } from "zod";
import { portalActor } from "@/lib/access";
import { formAction } from "@/lib/action";
import { ActionError } from "@/lib/errors";
import { zBool, zId, zOptionalId, zOptionalInt, zOptionalText, zStringList, zText } from "@/lib/validation";
import { portalAcceptQuote, portalAskQuoteQuestion, portalDeclineQuote } from "@/server/portal-quotes";

// Aktionen des Kunden an einem Angebot. `portalActor` verlangt eine echte Kundensitzung (keine
// Vorschau); den Zugriff auf das konkrete Angebot und das Recht zur Annahme prüft die Fachfunktion.

const CENTS_MAX = 2_000_000_000;

export const acceptQuoteAction = formAction(
  z.object({
    versionId: zId,
    selected: zStringList,
    name: zText(120, "Bitte geben Sie Ihren Namen an."),
    confirm: zBool,
    shownOneTimeGrossCents: zOptionalInt(0, CENTS_MAX),
    shownMonthlyNetCents: zOptionalInt(0, CENTS_MAX),
  }),
  async (data) => {
    const viewer = await portalActor();
    if (!data.confirm) throw new ActionError("Bitte bestätigen Sie, dass Sie das Angebot verbindlich annehmen.", { confirm: "Ohne diese Bestätigung kommt kein Auftrag zustande." });
    const result = await portalAcceptQuote(viewer, { versionId: data.versionId, selectedIds: data.selected, name: data.name, shownOneTimeGrossCents: data.shownOneTimeGrossCents, shownMonthlyNetCents: data.shownMonthlyNetCents });
    return { message: result.already ? "Dieses Angebot ist bereits angenommen." : "Angebot angenommen. Vielen Dank.", redirectTo: `/portal/angebote/${result.quoteId}?version=${result.versionNo}` };
  },
);

export const declineQuoteAction = formAction(z.object({ versionId: zId, reason: zOptionalText(1000) }), async (data) => {
  const viewer = await portalActor();
  await portalDeclineQuote(viewer, { versionId: data.versionId, reason: data.reason ?? null });
  return { message: "Wir haben Ihre Absage erhalten." };
});

export const askQuoteQuestionAction = formAction(z.object({ versionId: zId, itemId: zOptionalId, body: zText(2000, "Bitte schreiben Sie Ihre Frage.") }), async (data) => {
  const viewer = await portalActor();
  await portalAskQuoteQuestion(viewer, { versionId: data.versionId, itemId: data.itemId ?? null, body: data.body });
  return { message: "Frage gesendet. Wir antworten hier im Angebot." };
});
