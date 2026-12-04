import "server-only";
import { revalidatePath } from "next/cache";
import { redirect, unstable_rethrow } from "next/navigation";
import { z } from "zod";
import type { ActionResult } from "@/lib/action-types";
import { ActionError } from "@/lib/session";
import { UploadError } from "@/lib/storage";

export { ActionError };

/** Der Datensatz wurde zwischenzeitlich von jemand anderem geändert. */
export class ConflictError extends Error {
  constructor(message = "Dieser Stand wurde inzwischen von jemand anderem geändert. Bitte laden Sie die Seite neu und prüfen Sie die aktuelle Fassung, bevor Sie erneut speichern.") {
    super(message);
    this.name = "ConflictError";
  }
}

export interface HandlerOutcome<T = unknown> {
  message?: string;
  redirectTo?: string;
  data?: T;
}

/** Wandelt FormData in ein Objekt. Schlüssel mit "[]" werden zu Listen. */
export function formToObject(formData: FormData): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const key of new Set(formData.keys())) {
    if (key.startsWith("$ACTION")) continue;
    if (key.endsWith("[]")) {
      result[key.slice(0, -2)] = formData.getAll(key);
    } else {
      result[key] = formData.get(key);
    }
  }
  return result;
}

function toResult(error: unknown): ActionResult {
  if (error instanceof ConflictError) return { ok: false, error: error.message, conflict: true };
  if (error instanceof ActionError) return { ok: false, error: error.message, fieldErrors: error.fieldErrors };
  if (error instanceof UploadError) return { ok: false, error: error.message };
  if (error instanceof z.ZodError) {
    const fieldErrors: Record<string, string> = {};
    for (const issue of error.issues) {
      const key = issue.path.join(".");
      if (key && !fieldErrors[key]) fieldErrors[key] = issue.message;
    }
    const first = error.issues[0];
    return {
      ok: false,
      error: Object.keys(fieldErrors).length ? "Bitte prüfen Sie die markierten Felder." : (first?.message ?? "Die Eingabe ist ungültig."),
      fieldErrors,
    };
  }
  const code = (error as { code?: string } | null)?.code;
  if (code === "P2002") return { ok: false, error: "Ein Eintrag mit diesen Angaben existiert bereits." };
  if (code === "P2025") return { ok: false, error: "Der Datensatz wurde nicht gefunden. Möglicherweise wurde er inzwischen gelöscht." };
  if (code === "P2003") return { ok: false, error: "Der Eintrag wird noch an anderer Stelle verwendet und kann nicht entfernt werden." };
  console.error("[Aktion fehlgeschlagen]", error instanceof Error ? error.stack ?? error.message : error);
  return { ok: false, error: "Die Aktion konnte nicht ausgeführt werden. Bitte versuchen Sie es erneut." };
}

/**
 * Baut eine Serveraktion für Formulare: validiert die Eingabe, führt den Handler aus,
 * übersetzt Fehler in verständliche Meldungen und aktualisiert danach die Ansichten.
 * Die Berechtigungsprüfung gehört in den Handler (actionUser / portalActor).
 */
export function formAction<S extends z.ZodType>(
  schema: S,
  handler: (data: z.output<S>, formData: FormData) => Promise<HandlerOutcome | void>,
) {
  return async (_prev: ActionResult | null, formData: FormData): Promise<ActionResult> => {
    let outcome: HandlerOutcome | void;
    try {
      const data = schema.parse(formToObject(formData));
      outcome = await handler(data, formData);
    } catch (error) {
      unstable_rethrow(error);
      return toResult(error);
    }
    revalidatePath("/", "layout");
    if (outcome?.redirectTo) redirect(outcome.redirectTo);
    return { ok: true, message: outcome?.message, data: outcome?.data };
  };
}

/** Wie formAction, aber für Aktionen mit typisiertem Argument statt Formular. */
export function dataAction<S extends z.ZodType, R = unknown>(
  schema: S,
  handler: (data: z.output<S>) => Promise<HandlerOutcome<R> | void>,
) {
  return async (input: z.input<S>): Promise<ActionResult<R>> => {
    let outcome: HandlerOutcome<R> | void;
    try {
      const data = schema.parse(input);
      outcome = await handler(data);
    } catch (error) {
      unstable_rethrow(error);
      return toResult(error) as ActionResult<R>;
    }
    revalidatePath("/", "layout");
    if (outcome?.redirectTo) redirect(outcome.redirectTo);
    return { ok: true, message: outcome?.message, data: outcome?.data };
  };
}

/** Optimistische Sperre: schlägt fehl, wenn die Fassung nicht mehr aktuell ist. */
export function assertVersion(current: number, submitted: number | undefined | null): void {
  if (submitted !== undefined && submitted !== null && current !== submitted) throw new ConflictError();
}
