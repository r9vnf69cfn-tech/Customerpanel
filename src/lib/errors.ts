// Fachliche Fehler, die dem Benutzer als verständliche Meldung angezeigt werden.

/** Eine Aktion ist fachlich nicht möglich (fehlende Angabe, falscher Zustand, fehlendes Recht). */
export class ActionError extends Error {
  constructor(message: string, public readonly fieldErrors?: Record<string, string>) {
    super(message);
    this.name = "ActionError";
  }
}

/** Der Datensatz wurde zwischenzeitlich von jemand anderem geändert. */
export class ConflictError extends Error {
  constructor(message = "Dieser Stand wurde inzwischen von jemand anderem geändert. Bitte laden Sie die Seite neu und prüfen Sie die aktuelle Fassung, bevor Sie erneut speichern.") {
    super(message);
    this.name = "ConflictError";
  }
}

/** Optimistische Sperre: schlägt fehl, wenn die Fassung nicht mehr aktuell ist. */
export function assertVersion(current: number, submitted: number | undefined | null): void {
  if (submitted !== undefined && submitted !== null && current !== submitted) throw new ConflictError();
}
