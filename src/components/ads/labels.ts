import type { Tone } from "@/components/ui/page";

// Bezeichnungen und Zustandsfarben des Werbebereichs – für Server- und Browserkomponenten.

type Labels = Record<string, { label: string; tone: Tone }>;

/** Stand einer Kampagne im Plan. „Läuft im Konto“ ist ein Vermerk von Hand, keine Rückmeldung der Plattform. */
export const CAMPAIGN_STATUS: Labels = {
  PLANNED: { label: "geplant", tone: "open" },
  LIVE: { label: "läuft im Konto (vermerkt)", tone: "ok" },
  PAUSED: { label: "pausiert (vermerkt)", tone: "warn" },
  ENDED: { label: "beendet", tone: "neutral" },
  ARCHIVED: { label: "archiviert", tone: "neutral" },
};

export const COPY_STATE: Labels = {
  DRAFT: { label: "Entwurf", tone: "open" },
  IN_REVIEW: { label: "liegt beim Kunden", tone: "warn" },
  APPROVED: { label: "vom Kunden freigegeben", tone: "ok" },
  CHANGES_REQUESTED: { label: "Änderung gewünscht", tone: "bad" },
};

export const CHECK_RESULT: Labels = {
  OPEN: { label: "noch nicht geprüft", tone: "open" },
  OK: { label: "funktioniert", tone: "ok" },
  FAILED: { label: "fehlgeschlagen", tone: "bad" },
};

export const LEAD_QUALITY: Labels = {
  OPEN: { label: "noch nicht bewertet", tone: "open" },
  BAD: { label: "unpassend", tone: "neutral" },
  GOOD: { label: "qualifiziert", tone: "info" },
  QUOTED: { label: "Angebot erstellt", tone: "info" },
  WON: { label: "gewonnen", tone: "ok" },
};

/** Die vier Rückmeldungen, die der Kunde geben kann – in dieser Reihenfolge. */
export const LEAD_CHOICES = ["BAD", "GOOD", "QUOTED", "WON"] as const;

/** Verbindung zum Werbekonto. Solange keine Verbindung eingerichtet ist, steht hier „nicht verbunden“. */
export const CONNECTION: Labels = {
  NOT_CONNECTED: { label: "nicht verbunden", tone: "open" },
  CONNECTED: { label: "verbunden", tone: "ok" },
  ERROR: { label: "Verbindung gestört", tone: "bad" },
};

export const lookup = (map: Labels, key: string) => map[key] ?? { label: key, tone: "neutral" as Tone };

/** Zahl mit Tausenderpunkten; fehlende Werte bleiben „–“. */
export function formatCount(value: number | null | undefined): string {
  return value === null || value === undefined ? "–" : value.toLocaleString("de-DE");
}
