import "server-only";
import { cache } from "react";
import { loadAgencyState } from "@/server/settings";

/** Veröffentlichter Stand und Entwurf der Agenturdaten, je Anfrage einmal geladen. */
export const getAgencyState = cache(async () => loadAgencyState());
