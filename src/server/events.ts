import "server-only";

// Fachliche Ereignisse. Ein Vorgang meldet, was geschehen ist; das Regelwerk entscheidet,
// was daraus folgt. Der auslösende Vorgang ist zu diesem Zeitpunkt bereits gespeichert –
// schlägt eine Folgeaktion fehl, bleibt er gültig und die Regel wird später wiederholt.

export type EventName =
  | "quote.accepted"
  | "material.reminder_due"
  | "query.answered"
  | "approval.decided"
  | "change.confirmed"
  | "contingent.threshold"
  | "contract.period_due"
  | "order.completed";

export interface EventPayload {
  entityType: string;
  entityId: string;
  orderId?: string | null;
  companyId?: string | null;
  actorUserId?: string | null;
  actorLabel?: string | null;
  data?: Record<string, unknown>;
}

export const EVENT_LABELS: Record<EventName, string> = {
  "quote.accepted": "Angebot angenommen",
  "material.reminder_due": "Material unvollständig",
  "query.answered": "Rückfrage beantwortet",
  "approval.decided": "Ergebnis freigegeben",
  "change.confirmed": "Nachtrag bestätigt",
  "contingent.threshold": "Kontingent fast erschöpft",
  "contract.period_due": "Neuer Betreuungsmonat",
  "order.completed": "Projekt beendet",
};

/**
 * Meldet ein Ereignis an das Regelwerk. Fehler in Regeln werden protokolliert und nie an den
 * auslösenden Vorgang weitergereicht.
 */
export async function emitEvent(name: EventName, payload: EventPayload): Promise<void> {
  try {
    const { handleEvent } = await import("@/server/automation");
    await handleEvent(name, payload);
  } catch (error) {
    console.error(`[Regelwerk] Ereignis ${name} für ${payload.entityType} ${payload.entityId} nicht verarbeitet:`, error instanceof Error ? error.message : error);
  }
}
