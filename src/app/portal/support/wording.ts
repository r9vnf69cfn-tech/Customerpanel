import type { Tone } from "@/lib/labels";

/** Zustände eines Anliegens in den Worten des Kunden. */
export const PORTAL_TICKET_STATE: Record<string, { label: string; tone: Tone }> = {
  NEW: { label: "Eingegangen", tone: "info" },
  IN_PROGRESS: { label: "In Arbeit", tone: "info" },
  WAITING_CUSTOMER: { label: "Wir warten auf Ihre Antwort", tone: "warn" },
  RESOLVED: { label: "Gelöst", tone: "ok" },
  CLOSED: { label: "Abgeschlossen", tone: "neutral" },
};
