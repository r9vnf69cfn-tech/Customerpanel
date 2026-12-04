"use server";

import { z } from "zod";
import { anchorFields, anchorFromForm } from "@/components/proof/anchor-input";
import { portalActor } from "@/lib/access";
import { ActionError, dataAction, formAction } from "@/lib/action";
import { zId, zText } from "@/lib/validation";
import { portalComment, portalDecide } from "@/server/approvals";

// Aktionen der Freigabe im Kundenportal. Jede Aktion ermittelt den Kontakt aus der Sitzung
// (`portalActor`, in der Vorschau gesperrt). Ob die Freigabe zu einem seiner Aufträge gehört und
// ob er dort freigeben darf, prüfen die Fachfunktionen – IDs aus dem Browser sind kein Nachweis.

const zDecision = z.object({
  itemId: zId,
  decision: z.enum(["APPROVED", "CHANGES_REQUESTED"]),
  comment: z.string().max(4000, "Bitte kürzen Sie den Text auf 4000 Zeichen.").optional(),
  /** Fassung der Position, die der Kontakt gesehen hat. */
  expectedVersion: z.number().int().min(0),
});

/**
 * Entscheidet die gewählten Ergebnisse einer Freigabe – jedes einzeln, alle gemeinsam oder gar
 * nicht. Ein zweites Absenden derselben Entscheidung legt nichts doppelt an; ein veralteter Stand
 * (anderes Gerät, andere Person) wird als Konflikt gemeldet und überschreibt nichts.
 */
export const decideApprovalAction = dataAction(z.object({ requestId: zId, decisions: z.array(zDecision).min(1, "Bitte treffen Sie mindestens eine Entscheidung.").max(60) }), async (data) => {
  const viewer = await portalActor();
  const outcome = await portalDecide(viewer, { requestId: data.requestId, decisions: data.decisions });
  if (outcome.decided.length === 0) return { message: "Ihre Entscheidung war bereits festgehalten.", data: { completed: outcome.completed } };
  const parts = [outcome.approvedCount ? `${outcome.approvedCount} freigegeben` : null, outcome.changeCount ? `${outcome.changeCount} mit Änderungswunsch` : null].filter(Boolean).join(", ");
  return { message: outcome.decided.length === 1 ? (outcome.approvedCount ? "Freigabe festgehalten. Vielen Dank." : "Änderungswunsch festgehalten. Wir melden uns mit einer neuen Version.") : `Ihre Entscheidung ist festgehalten: ${parts}.`, data: { completed: outcome.completed } };
});

/** Anmerkung an der vorgelegten Version – mit Stelle, Seite oder Zeitpunkt, wenn der Kontakt eine gewählt hat. */
export const addPortalCommentAction = formAction(z.object({ requestId: zId, versionId: zId, body: zText(4000, "Bitte schreiben Sie eine Anmerkung."), ...anchorFields }), async (data, formData) => {
  const viewer = await portalActor();
  if (formData.get("__uploading")) throw new ActionError("Der Screenshot wird noch übertragen. Bitte warten Sie einen Moment und senden Sie dann erneut.");
  const anchor = anchorFromForm(data);
  await portalComment(viewer, { requestId: data.requestId, proofVersionId: data.versionId, body: data.body, anchor: anchor ?? undefined });
  return { message: "Anmerkung gesendet." };
});
