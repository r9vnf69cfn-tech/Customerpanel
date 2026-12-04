// Bezeichnungen und Zustandsfarben für Website-Inventar, Seiteninhalte, Launch-Prüfliste,
// betreute Websites und Verlängerungen. Ohne Serverbezug, damit Seiten und Browserkomponenten
// dieselben Wörter verwenden.

import type { Tone } from "@/lib/labels";

type LabelMap = Record<string, { label: string; tone: Tone }>;

/** Stand der Inhalte einer Unterseite (`SitePage.contentStatus`). */
export const PAGE_CONTENT_STATUS: LabelMap = {
  REQUESTED: { label: "Inhalt fehlt", tone: "warn" },
  PARTIAL: { label: "Teilweise geliefert", tone: "warn" },
  DELIVERED: { label: "Geliefert, zu prüfen", tone: "info" },
  REVISION: { label: "Überarbeitung erbeten", tone: "warn" },
  COMPLETE: { label: "Inhalt vollständig", tone: "ok" },
};

/** Stand eines einzelnen Inhaltsfeldes (`PageContent.status`). */
export const FIELD_STATUS: LabelMap = {
  EMPTY: { label: "Offen", tone: "open" },
  DRAFT: { label: "Zwischenstand", tone: "open" },
  SUBMITTED: { label: "Gesendet", tone: "info" },
  ACCEPTED: { label: "Angenommen", tone: "ok" },
  REVISE: { label: "Bitte überarbeiten", tone: "warn" },
};

/** Stand des Designs einer Unterseite (`SitePage.designStatus`, gepflegt vom Freigabecenter). */
export const PAGE_DESIGN_STATUS: LabelMap = {
  OPEN: { label: "Design offen", tone: "open" },
  IN_REVIEW: { label: "Design beim Kunden", tone: "warn" },
  CHANGES_REQUESTED: { label: "Änderung verlangt", tone: "bad" },
  APPROVED: { label: "Design freigegeben", tone: "ok" },
};

/** Abnahme einer Unterseite (`SitePage.acceptanceStatus`). „Archiviert“ nimmt die Seite aus dem Inventar. */
export const PAGE_ACCEPTANCE: LabelMap = {
  OPEN: { label: "Nicht abgenommen", tone: "open" },
  ACCEPTED: { label: "Abgenommen", tone: "ok" },
  DROPPED: { label: "Archiviert", tone: "neutral" },
};

export const CHECK_RESULT: LabelMap = {
  OPEN: { label: "Offen", tone: "open" },
  PASSED: { label: "Bestanden", tone: "ok" },
  FAILED: { label: "Nicht bestanden", tone: "bad" },
  NOT_APPLICABLE: { label: "Entfällt", tone: "neutral" },
};

export const FIELD_TYPE: Record<string, string> = {
  text: "Kurzer Text",
  longtext: "Längerer Text",
  image: "Bild",
};

export const RENEWAL_KINDS = ["Domain", "Hosting", "Lizenz", "Zertifikat", "Sonstiges"] as const;

export const RENEWAL_STATE: LabelMap = {
  OVERDUE: { label: "Überfällig", tone: "bad" },
  DUE: { label: "Fällig", tone: "warn" },
  UPCOMING: { label: "Geplant", tone: "open" },
  DONE: { label: "Erledigt", tone: "ok" },
};

export const MAINTENANCE_STATE: LabelMap = {
  OVERDUE: { label: "Wartung überfällig", tone: "bad" },
  DUE: { label: "Wartung fällig", tone: "warn" },
  PLANNED: { label: "Wartung geplant", tone: "open" },
  NONE: { label: "Kein Termin", tone: "neutral" },
};

/** Ältere Einträge tragen „INCLUDED“ – gemeint ist die enthaltene Wartung. */
export function ticketClass(value: string | null | undefined): "UNCLASSIFIED" | "BUG_FIX" | "INCLUDED_MAINTENANCE" | "PAID_EXTRA" {
  if (value === "BUG_FIX" || value === "PAID_EXTRA" || value === "INCLUDED_MAINTENANCE") return value;
  if (value === "INCLUDED") return "INCLUDED_MAINTENANCE";
  return "UNCLASSIFIED";
}

export const TICKET_CLASS_HINT: Record<string, string> = {
  UNCLASSIFIED: "Vor der ersten Zeitbuchung einordnen.",
  BUG_FIX: "Fehler an unserer Arbeit: Die Zeit wird als Kulanz gebucht und belastet kein Kontingent.",
  INCLUDED_MAINTENANCE: "Gehört zur vereinbarten Betreuung: Die Zeit läuft gegen das Kontingent des Vertragsmonats.",
  PAID_EXTRA: "Geht über das Vereinbarte hinaus: Es entsteht ein Nachtrag. Abrechenbar wird er erst nach Bestätigung des Kunden.",
};

export const TICKET_OPEN_STATUSES = ["NEW", "IN_PROGRESS", "WAITING_CUSTOMER"] as const;
