import { cache } from "react";
import { orderScope } from "@/lib/access";
import { requirePermission } from "@/lib/session";
import { loadTemplateState, templateSuggestions, transferCandidates } from "@/server/templates";

// Abfragen der Vorlagenakte – je Anfrage einmal. Auftragsbezogene Angaben tragen den
// Zugriffsfilter des angemeldeten Benutzers.

export const getTemplateState = cache(async (id: string) => loadTemplateState(id));

export const getCandidates = cache(async (id: string) => {
  const user = await requirePermission("templates.manage");
  return transferCandidates(id, orderScope(user));
});

export const getSuggestions = cache(async (id: string) => {
  const user = await requirePermission("templates.manage");
  return templateSuggestions(id, orderScope(user));
});
