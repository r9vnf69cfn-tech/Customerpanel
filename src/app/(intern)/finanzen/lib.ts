import { daysBetween } from "@/lib/dates";
import { INVOICE_STATUS } from "@/lib/labels";
import type { Tone } from "@/components/ui/page";

// Gemeinsame Bezeichnungen der Finanzansichten. Keine Datenbankzugriffe.

export interface InvoiceStateInput {
  status: string;
  type: string;
  dueDate: Date | null;
  grossCents: number;
  paidCents: number;
  creditedCents: number;
}

/** Offener Betrag – gleiche Regel wie in der Fachfunktion (`openCents`), hier ohne Serverabhängigkeit. */
export function openOf(invoice: InvoiceStateInput): number {
  if (invoice.status === "DRAFT" || invoice.status === "CANCELLED" || invoice.type === "CANCELLATION") return 0;
  return Math.max(0, invoice.grossCents - invoice.creditedCents - invoice.paidCents);
}

/** Zustand einer Rechnung für die Anzeige; „überfällig“ ergibt sich aus Fälligkeit und offenem Betrag. */
export function invoiceState(invoice: InvoiceStateInput, today: Date): { label: string; tone: Tone; overdueDays: number } {
  if (invoice.status === "DRAFT") return { label: "Entwurf", tone: "open", overdueDays: 0 };
  if (invoice.type === "CANCELLATION") return { label: "Stornobeleg", tone: "neutral", overdueDays: 0 };
  if (invoice.type === "CORRECTION" && invoice.grossCents < 0) return { label: "Gutschrift", tone: "neutral", overdueDays: 0 };
  // Der gespeicherte Zustand „teilweise bezahlt“ gilt auch nach einer Gutschrift ohne Zahlung –
  // angezeigt wird dann, was tatsächlich geschehen ist.
  const creditedOnly = invoice.status === "PARTIALLY_PAID" && invoice.paidCents === 0 && invoice.creditedCents > 0;
  if ((invoice.status === "ISSUED" || invoice.status === "PARTIALLY_PAID") && invoice.dueDate && invoice.dueDate < today && openOf(invoice) > 0) {
    const days = daysBetween(invoice.dueDate, today);
    return { label: creditedOnly ? "Teilweise gutgeschrieben, überfällig" : invoice.status === "PARTIALLY_PAID" ? "Teilweise bezahlt, überfällig" : "Überfällig", tone: "bad", overdueDays: days };
  }
  if (creditedOnly) return { label: "Teilweise gutgeschrieben", tone: "warn", overdueDays: 0 };
  const state = INVOICE_STATUS[invoice.status] ?? { label: invoice.status, tone: "neutral" as Tone };
  return { label: state.label, tone: state.tone, overdueDays: 0 };
}

/** Bezeichnung einer Erinnerungsstufe, wie sie auch in der E-Mail steht. */
export function reminderLabel(level: number): string {
  return level === 1 ? "Zahlungserinnerung" : `${level}. Mahnung`;
}

const ORIGIN: Record<string, string> = {
  PAYMENT_PLAN: "Zahlungsplan",
  CONTRACT_PERIOD: "Betreuungsmonat",
  CHANGE_REQUEST: "Nachtrag",
  EXTRA_BUDGET: "Zusatzbudget",
};

/** Woher eine abrechenbare Position stammt (kurz, für Spalten). */
export function originLabel(sourceType: string | null | undefined): string {
  return (sourceType && ORIGIN[sourceType]) || "Vereinbarte Leistung";
}

const TRIGGER: Record<string, string> = {
  ORDER_START: "bei Auftragsstart",
  MILESTONE: "bei erreichtem Meilenstein",
  DATE: "zum vereinbarten Termin",
  COMPLETION: "nach Abschluss der Leistung",
  PERIOD_END: "nach Ende des Monats",
  MANUAL: "nach Bestätigung",
};

/** Wann eine geplante Position abrechenbar wird. */
export function triggerLabel(trigger: string): string {
  return TRIGGER[trigger] ?? "nach Vereinbarung";
}

/** Welche Rechnung aus einer abrechenbaren Position entsteht – für die Beschriftung der Schaltfläche. */
export function prepareLabel(kinds: string[]): string {
  if (kinds.includes("FINAL")) return "Schlussrechnung vorbereiten";
  if (kinds.length > 0 && kinds.every((k) => k === "DEPOSIT" || k === "PARTIAL")) return "Teilrechnung vorbereiten";
  return "Rechnung vorbereiten";
}
