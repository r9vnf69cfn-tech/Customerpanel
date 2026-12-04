// Deutsche Bezeichnungen und Zustandsfarben für fachliche Status.
// Zentral gepflegt, damit dieselbe Sache überall gleich heißt.

export type Tone = "neutral" | "info" | "ok" | "warn" | "bad" | "open";
type LabelMap = Record<string, { label: string; tone: Tone }>;

export const ORDER_STATUS: LabelMap = {
  PREPARING: { label: "In Vorbereitung", tone: "open" },
  ACTIVE: { label: "Läuft", tone: "info" },
  PAUSED: { label: "Pausiert", tone: "warn" },
  COMPLETED: { label: "Abgeschlossen", tone: "ok" },
  CANCELLED: { label: "Storniert", tone: "neutral" },
};

export const ORDER_KIND: Record<string, string> = {
  PROJECT: "Projekt",
  RETAINER: "Laufende Betreuung",
  COMBINED: "Projekt und Betreuung",
};

export const ORDER_ITEM_STATUS: LabelMap = {
  AGREED: { label: "Vereinbart", tone: "open" },
  IN_PROGRESS: { label: "In Arbeit", tone: "info" },
  DELIVERED: { label: "Geliefert", tone: "info" },
  ACCEPTED: { label: "Abgenommen", tone: "ok" },
  CANCELLED: { label: "Entfallen", tone: "neutral" },
};

export const DOMAIN: Record<string, string> = {
  WEBSITE: "Website",
  GOOGLE_ADS: "Google Ads",
  META_ADS: "Meta Ads",
  CARE: "Wartung und Support",
  CONSULTING: "Beratung",
  OTHER: "Sonstiges",
};

export const COST_KIND: Record<string, string> = {
  FEE: "Agenturhonorar",
  THIRD_PARTY: "Fremdkosten",
  MEDIA_BUDGET: "Werbebudget",
};

export const BILLING_MODE: Record<string, string> = {
  ONE_TIME: "einmalig",
  MONTHLY: "monatlich",
};

export const PRICING_MODEL: Record<string, string> = {
  FIXED: "Festpreis",
  HOURLY: "Stundensatz",
  DAILY: "Tagessatz",
  MONTHLY: "Monatspauschale",
  TIERED: "Staffelpreis",
};

export const DELIVERABLE_STATUS: LabelMap = {
  PLANNED: { label: "Geplant", tone: "open" },
  IN_PROGRESS: { label: "In Arbeit", tone: "info" },
  INTERNAL_REVIEW: { label: "Interne Prüfung", tone: "info" },
  AWAITING_APPROVAL: { label: "Wartet auf Freigabe", tone: "warn" },
  CHANGES_REQUESTED: { label: "Änderung verlangt", tone: "bad" },
  APPROVED: { label: "Freigegeben", tone: "ok" },
  DELIVERED: { label: "Geliefert", tone: "ok" },
};

export const TASK_STATUS: LabelMap = {
  TODO: { label: "Offen", tone: "open" },
  DOING: { label: "In Arbeit", tone: "info" },
  REVIEW: { label: "In Prüfung", tone: "warn" },
  DONE: { label: "Erledigt", tone: "ok" },
  CANCELLED: { label: "Entfallen", tone: "neutral" },
};

export const MATERIAL_STATUS: LabelMap = {
  REQUESTED: { label: "Angefragt", tone: "warn" },
  RECEIVED: { label: "Eingegangen", tone: "info" },
  CHECKED: { label: "Geprüft", tone: "ok" },
  UNSUITABLE: { label: "Ungeeignet", tone: "bad" },
  REPLACEMENT_REQUESTED: { label: "Ersatz angefordert", tone: "warn" },
  NOT_AVAILABLE: { label: "Liegt nicht vor", tone: "neutral" },
};

export const ACCESS_KIND: Record<string, string> = {
  GOOGLE_ADS: "Google Ads",
  META_BUSINESS: "Meta Business",
  GA4: "Google Analytics",
  TAG_MANAGER: "Tag Manager",
  SEARCH_CONSOLE: "Search Console",
  DOMAIN: "Domain",
  HOSTING: "Hosting",
  CMS: "Redaktionssystem",
  OTHER: "Sonstiger Zugang",
};

export const ACCESS_STATUS: LabelMap = {
  NOT_REQUESTED: { label: "Noch nicht angefragt", tone: "open" },
  REQUESTED: { label: "Angefragt", tone: "warn" },
  INVITED: { label: "Einladung erhalten", tone: "warn" },
  ACTIVE: { label: "Zugriff besteht", tone: "ok" },
  PROBLEM: { label: "Zugriff gestört", tone: "bad" },
  REVOKED: { label: "Entzogen", tone: "neutral" },
};

export const BRAND_ASSET_KIND: Record<string, string> = {
  LOGO: "Logo",
  COLOR: "Farbe",
  FONT: "Schrift",
  TONALITY: "Tonalität",
  CLAIM: "Werbeaussage",
  PHOTO: "Foto",
  VIDEO: "Video",
  REFERENCE: "Referenz",
};

export const BRIEFING_STATUS: LabelMap = {
  DRAFT: { label: "Noch nicht gesendet", tone: "open" },
  SENT: { label: "Beim Kunden", tone: "warn" },
  IN_PROGRESS: { label: "Kunde füllt aus", tone: "warn" },
  SUBMITTED: { label: "Abgesendet, zu prüfen", tone: "info" },
  REVIEWED: { label: "Geprüft", tone: "ok" },
};

export const QUOTE_STATUS: LabelMap = {
  DRAFT: { label: "Entwurf", tone: "open" },
  SENT: { label: "Beim Kunden", tone: "warn" },
  ACCEPTED: { label: "Angenommen", tone: "ok" },
  DECLINED: { label: "Abgelehnt", tone: "bad" },
  EXPIRED: { label: "Abgelaufen", tone: "neutral" },
  WITHDRAWN: { label: "Zurückgezogen", tone: "neutral" },
  SUPERSEDED: { label: "Ersetzt", tone: "neutral" },
};

export const INVOICE_TYPE: Record<string, string> = {
  INVOICE: "Rechnung",
  PARTIAL: "Teilrechnung",
  FINAL: "Schlussrechnung",
  CANCELLATION: "Stornorechnung",
  CORRECTION: "Rechnungskorrektur",
};

export const INVOICE_STATUS: LabelMap = {
  DRAFT: { label: "Entwurf", tone: "open" },
  ISSUED: { label: "Offen", tone: "warn" },
  PARTIALLY_PAID: { label: "Teilweise bezahlt", tone: "warn" },
  PAID: { label: "Bezahlt", tone: "ok" },
  CANCELLED: { label: "Storniert", tone: "neutral" },
};

export const BILLABLE_STATUS: LabelMap = {
  PLANNED: { label: "Geplant", tone: "open" },
  READY: { label: "Bereit zur Abrechnung", tone: "info" },
  INVOICED: { label: "Berechnet", tone: "ok" },
  CANCELLED: { label: "Entfallen", tone: "neutral" },
};

export const CHANGE_STATUS: LabelMap = {
  DRAFT: { label: "Entwurf", tone: "open" },
  OFFERED: { label: "Beim Kunden", tone: "warn" },
  CONFIRMED: { label: "Bestätigt", tone: "ok" },
  DECLINED: { label: "Abgelehnt", tone: "bad" },
  WITHDRAWN: { label: "Zurückgezogen", tone: "neutral" },
};

export const DECISION: LabelMap = {
  PENDING: { label: "Entscheidung offen", tone: "warn" },
  APPROVED: { label: "Freigegeben", tone: "ok" },
  CHANGES_REQUESTED: { label: "Änderung verlangt", tone: "bad" },
};

/** Stationen eines Anzeigenmotivs – von der Idee bis ins Archiv (Reihenfolge: `@/lib/creative-pipeline`). */
export const CREATIVE_STAGE: LabelMap = {
  IDEA: { label: "Idee", tone: "open" },
  SCRIPT: { label: "Skript", tone: "open" },
  BRIEFING: { label: "Skript", tone: "open" },
  RAW: { label: "Rohmaterial", tone: "open" },
  PRODUCTION: { label: "Schnitt", tone: "info" },
  EDIT: { label: "Überarbeitung", tone: "bad" },
  INTERNAL_REVIEW: { label: "Interne Prüfung", tone: "info" },
  CLIENT_APPROVAL: { label: "Kundenfreigabe", tone: "warn" },
  APPROVED: { label: "Einsatzbereit", tone: "ok" },
  LIVE: { label: "Im Einsatz", tone: "ok" },
  EVALUATION: { label: "Auswertung", tone: "neutral" },
  ARCHIVED: { label: "Archiviert", tone: "neutral" },
};
export const CREATIVE_STAGES = Object.keys(CREATIVE_STAGE);

export const PROOF_STATUS: LabelMap = {
  DRAFT: { label: "Intern", tone: "open" },
  IN_REVIEW: { label: "Beim Kunden", tone: "warn" },
  CHANGES_REQUESTED: { label: "Änderung verlangt", tone: "bad" },
  APPROVED: { label: "Freigegeben", tone: "ok" },
};

export const CONTRACT_STATUS: LabelMap = {
  DRAFT: { label: "Entwurf", tone: "open" },
  ACTIVE: { label: "Aktiv", tone: "ok" },
  PAUSED: { label: "Pausiert", tone: "warn" },
  TERMINATED: { label: "Gekündigt", tone: "bad" },
  ENDED: { label: "Beendet", tone: "neutral" },
};

export const COMPANY_STATUS: LabelMap = {
  PROSPECT: { label: "Interessent", tone: "open" },
  ACTIVE: { label: "Kunde", tone: "ok" },
  FORMER: { label: "Ehemaliger Kunde", tone: "neutral" },
  ARCHIVED: { label: "Archiviert", tone: "neutral" },
};

export const LEAD_STATUS: LabelMap = {
  OPEN: { label: "Offen", tone: "info" },
  WON: { label: "Gewonnen", tone: "ok" },
  LOST: { label: "Verloren", tone: "bad" },
  MERGED: { label: "Zusammengeführt", tone: "neutral" },
  SPAM: { label: "Unseriös", tone: "neutral" },
};

export const ACTIVITY_TYPE: Record<string, string> = {
  NOTE: "Notiz",
  CALL: "Telefonat",
  EMAIL_IN: "E-Mail erhalten",
  EMAIL_OUT: "E-Mail gesendet",
  MEETING: "Besprechung",
  DECISION: "Entscheidung",
  COMMITMENT: "Zusage",
  CUSTOMER_REQUEST: "Kundenwunsch",
  FILE: "Datei",
  STATUS: "Statuswechsel",
  SYSTEM: "System",
};

export const TIME_KIND: Record<string, string> = {
  BILLABLE: "Abrechenbar",
  INTERNAL: "Intern",
  GOODWILL: "Kulanz",
};

export const TICKET_STATUS: LabelMap = {
  NEW: { label: "Neu", tone: "warn" },
  IN_PROGRESS: { label: "In Arbeit", tone: "info" },
  WAITING_CUSTOMER: { label: "Wartet auf Kunde", tone: "warn" },
  RESOLVED: { label: "Gelöst", tone: "ok" },
  CLOSED: { label: "Geschlossen", tone: "neutral" },
};

export const TICKET_PRIORITY: LabelMap = {
  LOW: { label: "Niedrig", tone: "neutral" },
  NORMAL: { label: "Normal", tone: "open" },
  HIGH: { label: "Hoch", tone: "warn" },
  URGENT: { label: "Dringend", tone: "bad" },
};

export const TICKET_CLASS: Record<string, string> = {
  UNCLASSIFIED: "Noch nicht eingeordnet",
  BUG_FIX: "Fehlerbehebung",
  INCLUDED_MAINTENANCE: "Enthaltene Wartung",
  PAID_EXTRA: "Kostenpflichtige Zusatzleistung",
};

export const QUERY_STATUS: LabelMap = {
  OPEN: { label: "Offen", tone: "warn" },
  ANSWERED: { label: "Beantwortet", tone: "info" },
  CLOSED: { label: "Geschlossen", tone: "neutral" },
};

/** Ablage im Reiter „Dateien“ eines Auftrags. Belege (Rechnung, Angebot, Export) gehören nicht dazu. */
export const FILE_CATEGORY: Record<string, string> = {
  MATERIAL: "Material vom Kunden",
  BRIEFING: "Briefing",
  DESIGN: "Entwürfe",
  PROOF: "Zur Freigabe vorgelegt",
  CONTENT: "Inhalte",
  DOCUMENT: "Dokumente",
  BRAND: "Marke",
  REPORT: "Berichte",
  HANDOVER: "Übergabe",
  SCREENSHOT: "Screenshots",
  ATTACHMENT: "Sonstiges",
  ORDER_CONFIRMATION: "Auftragsbestätigung",
};

export function labelOf(map: LabelMap, key: string | null | undefined): string {
  return (key && map[key]?.label) || key || "–";
}

export function toneOf(map: LabelMap, key: string | null | undefined): Tone {
  return (key && map[key]?.tone) || "neutral";
}
