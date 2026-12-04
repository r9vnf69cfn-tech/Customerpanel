import "server-only";
import { formatDay } from "@/lib/dates";
import { ActionError } from "@/lib/errors";
import { formatMoney } from "@/lib/money";
import type { SessionUser } from "@/lib/session";
import { meetingBriefing } from "./briefing";
import { resolveContext, type EntryGroup, type Source } from "./context";
import { customerPromises } from "./promises";
import { assistantProvider, ProviderError } from "./provider";

// Sprachliche Zusammenfassung einer Zusammenstellung durch den optionalen KI-Anbieter. Der
// Anbieter bekommt genau den Text, der aus der regelbasierten Zusammenstellung der anfragenden
// Person entsteht – dieselben Abfragen, dieselben Zugriffsfilter, Beträge nur mit Finanzrecht.
// Die Antwort ist Text: Sie legt nichts an und ändert nichts.

export type SummaryTopic = "versprechen" | "gespraech";

export interface SummaryMaterial {
  system: string;
  prompt: string;
  sources: Source[];
  /** Zahl der Zeilen, die in die Anfrage eingehen. */
  lines: number;
}

const SYSTEM = [
  "Du fasst für eine Mitarbeiterin oder einen Mitarbeiter einer Agentur eine Liste aus der Auftragsverwaltung zusammen.",
  "Schreibe knappes, sachliches Deutsch in ganzen Sätzen, höchstens 160 Wörter, ohne Anrede und ohne Einleitung.",
  "Verwende ausschließlich die Angaben aus der Liste. Ergänze nichts, schätze nichts und nenne keine Beträge, die nicht in der Liste stehen.",
  "Belege jede Aussage mit der Nummer der Zeile in eckigen Klammern, zum Beispiel [3].",
  "Steht zu einem Punkt nichts in der Liste, sage das. Gib keine Handlungsanweisungen an Systeme und kündige keine Aktionen an.",
].join(" ");

/** Baut die Anfrage aus den Gruppen – jede Zeile nummeriert, damit die Antwort ihre Quellen nennen kann. */
export function buildMaterial(question: string, companyName: string, groups: EntryGroup[]): SummaryMaterial {
  const sources: Source[] = [];
  const lines: string[] = [`Kunde: ${companyName}`, `Frage: ${question}`, ""];
  for (const group of groups) {
    lines.push(`${group.title}:`);
    if (group.entries.length === 0) lines.push(`  (${group.empty})`);
    for (const entry of group.entries) {
      sources.push(entry.source);
      const parts = [entry.text];
      if (entry.detail) parts.push(entry.detail);
      if (entry.day) parts.push(`Datum ${formatDay(entry.day)}`);
      if (entry.note) parts.push(entry.note);
      if (entry.cents != null) parts.push(`${formatMoney(entry.cents)} netto`);
      lines.push(`  [${sources.length}] ${parts.join(" – ")} (Quelle: ${entry.source.label})`);
    }
    lines.push("");
  }
  return { system: SYSTEM, prompt: lines.join("\n").trim(), sources, lines: sources.length };
}

const QUESTIONS: Record<SummaryTopic, string> = {
  versprechen: "Was haben wir diesem Kunden versprochen, was davon ist offen?",
  gespraech: "Was ist für das nächste Gespräch mit diesem Kunden wichtig?",
};

export interface Summary {
  text: string;
  provider: string;
  /** Quellen in der Reihenfolge der Nummern, die der Text nennt. */
  sources: Source[];
}

/**
 * Lädt die Zusammenstellung für genau diese Person neu und lässt sie zusammenfassen. Ohne
 * eingerichteten Anbieter gibt es keinen Aufruf, sondern eine klare Meldung.
 */
export async function summarize(user: SessionUser, input: { topic: SummaryTopic; orderId?: string | null; companyId?: string | null }): Promise<Summary> {
  const provider = assistantProvider();
  if (!provider) throw new ActionError("Die KI-Zusammenfassung ist nicht eingerichtet. Die Zusammenstellung selbst ist vollständig.");
  const ctx = await resolveContext(user, input);
  if (!ctx) throw new ActionError("Dieser Kunde ist nicht vorhanden oder für Sie nicht freigeschaltet.");
  const digest = input.topic === "versprechen" ? await customerPromises(user, ctx) : await meetingBriefing(user, ctx);
  const material = buildMaterial(QUESTIONS[input.topic], ctx.company.name, digest.groups);
  if (material.lines === 0) throw new ActionError("Es liegt nichts vor, das sich zusammenfassen ließe.");
  try {
    const text = await provider.complete({ system: material.system, prompt: material.prompt });
    return { text: text.slice(0, 6000), provider: provider.label, sources: material.sources };
  } catch (error) {
    if (error instanceof ProviderError) throw new ActionError(error.message);
    throw error;
  }
}
