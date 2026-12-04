// Bezeichnungen des Kundenportals. Dieselben Zustände wie in der Agenturoberfläche, aber aus
// Sicht des Kunden formuliert – „Beim Kunden“ heißt hier „Bei Ihnen“.

import type { Tone } from "@/lib/labels";

type Wording = Record<string, { label: string; tone: Tone }>;

export const PORTAL_ORDER_STATE: Wording = {
  PREPARING: { label: "In Vorbereitung", tone: "open" },
  ACTIVE: { label: "In Arbeit", tone: "info" },
  PAUSED: { label: "Pausiert", tone: "warn" },
  COMPLETED: { label: "Abgeschlossen", tone: "ok" },
};

export const PORTAL_MATERIAL_STATE: Wording = {
  REQUESTED: { label: "Angefragt", tone: "warn" },
  RECEIVED: { label: "Eingegangen – wir prüfen", tone: "info" },
  CHECKED: { label: "Geprüft", tone: "ok" },
  UNSUITABLE: { label: "Ungeeignet", tone: "bad" },
  REPLACEMENT_REQUESTED: { label: "Ersatz angefordert", tone: "warn" },
  NOT_AVAILABLE: { label: "Liegt nicht vor", tone: "neutral" },
};

export const PORTAL_ACCESS_STATE: Wording = {
  NOT_REQUESTED: { label: "Noch nicht nötig", tone: "open" },
  REQUESTED: { label: "Angefragt", tone: "warn" },
  INVITED: { label: "Einladung verschickt – wir prüfen", tone: "info" },
  ACTIVE: { label: "Zugriff besteht", tone: "ok" },
  PROBLEM: { label: "Zugriff gestört", tone: "bad" },
  REVOKED: { label: "Beendet", tone: "neutral" },
};

export const PORTAL_DELIVERABLE_STATE: Wording = {
  PLANNED: { label: "Geplant", tone: "open" },
  IN_PROGRESS: { label: "In Arbeit", tone: "info" },
  INTERNAL_REVIEW: { label: "In Arbeit", tone: "info" },
  AWAITING_APPROVAL: { label: "Wartet auf Ihre Freigabe", tone: "warn" },
  CHANGES_REQUESTED: { label: "Wird überarbeitet", tone: "info" },
  APPROVED: { label: "Freigegeben", tone: "ok" },
  DELIVERED: { label: "Geliefert", tone: "ok" },
};

export const PORTAL_BRIEFING_STATE: Wording = {
  SENT: { label: "Wartet auf Ihre Angaben", tone: "warn" },
  IN_PROGRESS: { label: "Begonnen", tone: "warn" },
  SUBMITTED: { label: "Abgesendet – wir prüfen", tone: "info" },
  REVIEWED: { label: "Geprüft", tone: "ok" },
};

export function wordingOf(map: Wording, key: string | null | undefined): { label: string; tone: Tone } {
  return (key && map[key]) || { label: "–", tone: "neutral" };
}

/**
 * So richtet der Kunde einen Zugang ein: immer als Einladung an die Agentur, nie als Passwort.
 * `email` ist die Adresse der Agentur, an die die Einladung geht.
 */
export function accessSteps(kind: string, email: string | null): string[] {
  const to = email ? `„${email}“` : "unsere E-Mail-Adresse";
  switch (kind) {
    case "GOOGLE_ADS":
      return ["Melden Sie sich bei Google Ads an.", "Öffnen Sie „Verwaltung“ → „Zugriff und Sicherheit“.", `Nehmen Sie unter „Verwaltungskonten“ unsere Anfrage an – oder laden Sie ${to} als Administrator ein.`];
    case "META_BUSINESS":
      return ["Öffnen Sie die Einstellungen Ihres Meta Business-Kontos.", "Wählen Sie „Partner“.", "Bestätigen Sie dort unsere Partneranfrage für Werbekonto, Seite und Pixel."];
    case "GA4":
      return ["Öffnen Sie Google Analytics und dort „Verwaltung“.", "Wählen Sie „Zugriffsverwaltung für die Property“.", `Fügen Sie ${to} mit der Rolle „Bearbeiter“ hinzu.`];
    case "TAG_MANAGER":
      return ["Öffnen Sie den Google Tag Manager und dort „Verwaltung“.", "Wählen Sie „Nutzerverwaltung“ des Containers.", `Fügen Sie ${to} mit dem Recht „Veröffentlichen“ hinzu.`];
    case "SEARCH_CONSOLE":
      return ["Öffnen Sie die Google Search Console.", "Wählen Sie „Einstellungen“ → „Nutzer und Berechtigungen“.", `Fügen Sie ${to} mit der Berechtigung „Uneingeschränkt“ hinzu.`];
    case "DOMAIN":
      return ["Melden Sie sich beim Anbieter Ihrer Domain an.", `Legen Sie dort einen eigenen Benutzer für ${to} an oder geben Sie die DNS-Verwaltung für uns frei.`, "Liegt die Domain bei einer früheren Agentur, fordern Sie dort den Umzugscode (Auth-Code) an und nennen Sie uns nur, dass er vorliegt."];
    case "HOSTING":
      return ["Melden Sie sich bei Ihrem Hosting-Anbieter an.", `Legen Sie einen zusätzlichen Benutzer für ${to} an.`, "Die Einladung erhalten wir direkt vom Anbieter."];
    case "CMS":
      return ["Melden Sie sich im Redaktionssystem Ihrer Website an.", `Legen Sie einen eigenen Benutzer mit Administratorrechten für ${to} an.`, "Das Passwort setzen wir selbst über den Einladungslink."];
    default:
      return [`Laden Sie ${to} mit den nötigen Rechten ein.`, "Die Einladung erhalten wir direkt vom Anbieter."];
  }
}

/** Kennung, die wir zusätzlich brauchen, um das Konto zu finden – nie ein Passwort. */
export function accessIdLabel(kind: string): { label: string; example: string } | null {
  switch (kind) {
    case "GOOGLE_ADS":
      return { label: "Kundennummer des Google-Ads-Kontos", example: "123-456-7890" };
    case "META_BUSINESS":
      return { label: "Kennung des Werbekontos", example: "act_1234567" };
    case "GA4":
      return { label: "Mess-ID der Property", example: "G-ABC1234" };
    case "TAG_MANAGER":
      return { label: "Container-ID", example: "GTM-ABC123" };
    default:
      return null;
  }
}
