"use server";

import { z } from "zod";
import { assertCompanyAccess, assertOrderAccess } from "@/lib/access";
import { dataAction, formAction } from "@/lib/action";
import { today } from "@/lib/dates";
import { actionUser, ActionError } from "@/lib/session";
import { zId, zOptionalDay, zOptionalId, zOptionalText, zText } from "@/lib/validation";
import { adoptChangeSuggestion, adoptTaskSuggestion, suggestFromNotes, type NoteSuggestion } from "@/server/assistant/notes";
import { summarize, type Summary } from "@/server/assistant/summary";

// Aktionen des Assistenten. Vorschläge sind reiner Text; angelegt wird nur, was ein Mensch
// einzeln übernimmt – als interne Aufgabe oder als Nachtragsentwurf ohne Preis.

export const suggestFromNotesAction = dataAction<z.ZodType<{ orderId: string; notes: string }>, { suggestions: NoteSuggestion[]; ignored: number }>(
  z.object({ orderId: zId, notes: z.string().trim().min(1, "Bitte zuerst Notizen einfügen.").max(20000, "Höchstens 20.000 Zeichen.") }),
  async (data) => {
    const user = await actionUser();
    await assertOrderAccess(user, data.orderId);
    const result = suggestFromNotes(data.notes, today());
    return { data: result, message: result.suggestions.length ? undefined : "In den Notizen wurde nichts erkannt, das nach Aufgabe oder Nachtrag klingt." };
  },
);

export const adoptSuggestionAction = formAction(
  z.object({ orderId: zId, als: z.enum(["aufgabe", "nachtrag"]), title: zText(200, "Bitte einen Titel angeben."), origin: zOptionalText(1000), dueDate: zOptionalDay }),
  async (data) => {
    const origin = data.origin ?? data.title;
    if (data.als === "aufgabe") {
      const user = await actionUser("tasks.manage");
      await assertOrderAccess(user, data.orderId);
      const { task, created } = await adoptTaskSuggestion({ orderId: data.orderId, title: data.title, origin, dueDate: data.dueDate }, { userId: user.id, label: user.name });
      return { message: created ? `Aufgabe angelegt: ${task.title}` : "Diese Aufgabe wurde bereits angelegt.", data: { kind: "aufgabe", label: "Aufgabe öffnen", href: `/auftraege/${data.orderId}/aufgaben?aufgabe=${task.id}#aufgabe-${task.id}` } };
    }
    const user = await actionUser("orders.manage");
    await assertOrderAccess(user, data.orderId);
    const { change, created } = await adoptChangeSuggestion({ orderId: data.orderId, title: data.title, origin }, { userId: user.id, label: user.name });
    return {
      message: created ? `Nachtrag ${change.number} als Entwurf vorbereitet. Der Kunde sieht ihn noch nicht.` : `Nachtrag ${change.number} gibt es bereits.`,
      data: { kind: "nachtrag", label: `Entwurf ${change.number} im Umfang öffnen`, href: change.status === "DRAFT" ? `/auftraege/${data.orderId}/umfang?nachtrag=${change.id}#nachtrag-${change.id}` : `/auftraege/${data.orderId}/umfang#nachtrag-${change.id}` },
    };
  },
);

export const summarizeAction = dataAction<z.ZodType<{ topic: "versprechen" | "gespraech"; orderId?: string; companyId?: string }>, Summary>(
  z.object({ topic: z.enum(["versprechen", "gespraech"]), orderId: zOptionalId, companyId: zOptionalId }),
  async (data) => {
    const user = await actionUser();
    if (data.orderId) await assertOrderAccess(user, data.orderId);
    else if (data.companyId) await assertCompanyAccess(user, data.companyId);
    else throw new ActionError("Bitte zuerst einen Kunden oder Auftrag wählen.");
    return { data: await summarize(user, data) };
  },
);
