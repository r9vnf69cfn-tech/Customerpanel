import type { IconName } from "@/components/ui/icons";

// Arten der Schnellerfassung – gemeinsam für Kopfleiste, Befehlssuche und den Rahmen,
// der je Benutzer festlegt, was angeboten wird.

export type CaptureKind = "call" | "task" | "time" | "request" | "expense" | "payment";

export const CAPTURE_KINDS: Record<CaptureKind, { label: string; title: string; description: string; icon: IconName; keywords: string }> = {
  call: { label: "Telefonnotiz", title: "Telefonnotiz festhalten", description: "Landet im Verlauf von Auftrag und Kunde – intern.", icon: "phone", keywords: "anruf telefonat gespräch notiz" },
  task: { label: "Aufgabe", title: "Aufgabe anlegen", description: "Mit Auftrag erscheint sie in der Akte, ohne Auftrag als interne Aufgabe.", icon: "check", keywords: "todo erledigen" },
  time: { label: "Zeit", title: "Zeit buchen", description: "Abrechenbare Zeit zählt gegen ein vereinbartes Kontingent.", icon: "timer", keywords: "stunden zeiterfassung buchen" },
  request: { label: "Kundenwunsch", title: "Kundenwunsch festhalten", description: "Ein Wunsch ist noch kein Auftrag: Er steht im Verlauf, bis er eingeplant oder als Nachtrag angeboten wird.", icon: "message", keywords: "wunsch änderung anfrage nachtrag" },
  expense: { label: "Ausgabe", title: "Ausgabe erfassen", description: "Mit Auftrag zählt die Ausgabe in dessen Kosten.", icon: "receipt", keywords: "beleg eingangsrechnung kosten fremdleistung" },
  payment: { label: "Zahlungseingang", title: "Zahlungseingang buchen", description: "Ohne Rechnung bleibt der Betrag als nicht zugeordnete Zahlung stehen.", icon: "euro", keywords: "zahlung überweisung geldeingang bezahlt" },
};

/** Fensterereignis, mit dem die Befehlssuche einen Erfassungsdialog öffnet. */
export const CAPTURE_EVENT = "shield:erfassen";
