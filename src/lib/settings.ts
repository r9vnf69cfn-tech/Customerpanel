import "server-only";
import { cache } from "react";
import { db, type Db } from "@/lib/db";

// Typisierte Sicht auf die Agentureinstellungen. JSON-Felder erhalten hier ihre Standardwerte,
// damit neue Schlüssel ohne Migration ergänzt werden können.

export interface DocumentTexts {
  quoteIntro: string;
  quoteOutro: string;
  orderConfirmationIntro: string;
  invoiceIntro: string;
  invoiceOutro: string;
  partialInvoiceNote: string;
  finalInvoiceNote: string;
  cancellationNote: string;
  smallBusinessNote: string;
  reminder1: string;
  reminder2: string;
  reminder3: string;
}

export interface PdfDesign {
  accentColor: string;
  showSignet: boolean;
  footerNote: string;
  paperTone: "white" | "warm";
}

export interface WorkingHours {
  days: Record<"mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun", { from: string; to: string } | null>;
}

export interface QuietHours {
  from: string;
  to: string;
  weekends: boolean;
  holidays: boolean;
  /** WORKING_HOURS: Versand nur während der Arbeitszeit; sonst gilt die Ruhezeit von–bis. */
  mode?: "CUSTOM" | "WORKING_HOURS";
}

export interface ReminderRules {
  materialAfterDays: number;
  materialRepeatDays: number;
  approvalAfterDays: number;
  invoiceLevels: number[];
  quoteFollowUpDays: number;
  contingentWarnPct: number;
  minReadyCreatives: number;
  usageRightsWarnDays: number;
}

export interface PlatformLimits {
  googleHeadline: number;
  googleDescription: number;
  googlePath: number;
  googleMinHeadlines: number;
  googleMaxHeadlines: number;
  googleMinDescriptions: number;
  googleMaxDescriptions: number;
  metaPrimaryText: number;
  metaHeadline: number;
  metaDescription: number;
}

export interface PortalTexts {
  welcome: string;
  nextStepsHint: string;
  briefingIntro: string;
  approvalIntro: string;
  supportIntro: string;
}

export interface Retention {
  documentYears: number;
  projectFileYears: number;
  leadMonths: number;
  outboxDays: number;
}

export interface EInvoiceSettings {
  enabled: boolean;
  format: "XRECHNUNG_UBL";
  attachToPortal: boolean;
  paymentMeansCode: string;
}

export interface SecuritySettings {
  requireTwoFactor: boolean;
  invitationDays: number;
}

export const DEFAULT_DOCUMENT_TEXTS: DocumentTexts = {
  quoteIntro: "vielen Dank für das Gespräch. Auf dieser Grundlage bieten wir Ihnen die folgenden Leistungen an.",
  quoteOutro: "Das Angebot können Sie im Kundenportal prüfen, Optionen wählen und verbindlich annehmen. Rückfragen zu einzelnen Positionen beantworten wir dort direkt.",
  orderConfirmationIntro: "vielen Dank für Ihren Auftrag. Wir bestätigen die folgenden Leistungen wie vereinbart.",
  invoiceIntro: "für die folgenden Leistungen erlauben wir uns zu berechnen:",
  invoiceOutro: "Bitte überweisen Sie den Rechnungsbetrag bis zum {faellig} unter Angabe der Rechnungsnummer {nummer}.",
  partialInvoiceNote: "Diese Teilrechnung wird in der Schlussrechnung berücksichtigt.",
  finalInvoiceNote: "Bereits gestellte Teilrechnungen sind unten aufgeführt und vom Gesamtbetrag abgezogen.",
  cancellationNote: "Mit diesem Beleg stornieren wir die genannte Rechnung vollständig.",
  smallBusinessNote: "Gemäß § 19 UStG wird keine Umsatzsteuer berechnet.",
  reminder1: "sicher ist es Ihnen entgangen: Die Rechnung {nummer} über {betrag} war am {faellig} fällig. Wir bitten um Ausgleich in den nächsten Tagen.",
  reminder2: "leider konnten wir zur Rechnung {nummer} über {betrag} noch keinen Zahlungseingang feststellen. Bitte überweisen Sie den offenen Betrag von {offen} bis zum {frist}.",
  reminder3: "trotz unserer Erinnerungen ist die Rechnung {nummer} weiterhin offen. Bitte gleichen Sie den Betrag von {offen} bis zum {frist} aus oder melden Sie sich bei uns.",
};

export const DEFAULT_PDF_DESIGN: PdfDesign = { accentColor: "#1F45C9", showSignet: true, footerNote: "", paperTone: "white" };

export const DEFAULT_WORKING_HOURS: WorkingHours = {
  days: {
    mon: { from: "09:00", to: "17:30" },
    tue: { from: "09:00", to: "17:30" },
    wed: { from: "09:00", to: "17:30" },
    thu: { from: "09:00", to: "17:30" },
    fri: { from: "09:00", to: "15:00" },
    sat: null,
    sun: null,
  },
};

export const DEFAULT_QUIET_HOURS: QuietHours = { from: "18:00", to: "08:00", weekends: true, holidays: true };

export const DEFAULT_REMINDER_RULES: ReminderRules = {
  materialAfterDays: 3,
  materialRepeatDays: 4,
  approvalAfterDays: 2,
  invoiceLevels: [7, 21, 35],
  quoteFollowUpDays: 5,
  contingentWarnPct: 80,
  minReadyCreatives: 3,
  usageRightsWarnDays: 30,
};

export const DEFAULT_PLATFORM_LIMITS: PlatformLimits = {
  googleHeadline: 30,
  googleDescription: 90,
  googlePath: 15,
  googleMinHeadlines: 3,
  googleMaxHeadlines: 15,
  googleMinDescriptions: 2,
  googleMaxDescriptions: 4,
  metaPrimaryText: 125,
  metaHeadline: 40,
  metaDescription: 30,
};

export const DEFAULT_PORTAL_TEXTS: PortalTexts = {
  welcome: "Hier sehen Sie, was als Nächstes ansteht und wie es mit Ihrem Auftrag weitergeht.",
  nextStepsHint: "Sobald Ihre Angaben vorliegen, arbeiten wir am nächsten Schritt weiter.",
  briefingIntro: "Ihre Angaben werden automatisch gespeichert. Sie können jederzeit unterbrechen und später fortsetzen.",
  approvalIntro: "Bitte prüfen Sie jedes Ergebnis einzeln. Wenn etwas geändert werden soll, beschreiben Sie kurz, was.",
  supportIntro: "Beschreiben Sie, was nicht funktioniert oder geändert werden soll. Ein Screenshot und die Adresse der Seite helfen uns.",
};

export const DEFAULT_RETENTION: Retention = { documentYears: 10, projectFileYears: 3, leadMonths: 24, outboxDays: 180 };

export const DEFAULT_EINVOICE: EInvoiceSettings = { enabled: true, format: "XRECHNUNG_UBL", attachToPortal: true, paymentMeansCode: "58" };

export const DEFAULT_SECURITY: SecuritySettings = { requireTwoFactor: false, invitationDays: 7 };

function merged<T extends object>(defaults: T, stored: unknown): T {
  if (!stored || typeof stored !== "object") return defaults;
  return { ...defaults, ...(stored as Partial<T>) };
}

export async function loadAgency(client: Db = db) {
  const row = await client.agencySettings.findUnique({ where: { id: "agency" } });
  if (!row) {
    throw new Error("Agentureinstellungen fehlen. Bitte zuerst die Demodaten einspielen: npm run db:seed");
  }
  const security = merged(DEFAULT_SECURITY, (row.retention as Record<string, unknown> | null)?.security);
  return {
    ...row,
    documentTexts: merged(DEFAULT_DOCUMENT_TEXTS, row.documentTexts),
    pdfDesign: merged(DEFAULT_PDF_DESIGN, row.pdfDesign),
    workingHours: merged(DEFAULT_WORKING_HOURS, row.workingHours),
    quietHours: merged(DEFAULT_QUIET_HOURS, row.quietHours),
    reminderRules: merged(DEFAULT_REMINDER_RULES, row.reminderRules),
    platformLimits: merged(DEFAULT_PLATFORM_LIMITS, row.platformLimits),
    portalTexts: merged(DEFAULT_PORTAL_TEXTS, row.portalTexts),
    retention: merged(DEFAULT_RETENTION, row.retention),
    einvoice: merged(DEFAULT_EINVOICE, row.einvoice),
    security,
    /** true, solange keine echten E-Mails versendet werden. */
    testMode: row.mailMode !== "LIVE" || (process.env.APP_MODE ?? "test") !== "live",
  };
}

export type Agency = Awaited<ReturnType<typeof loadAgency>>;

/** Agentureinstellungen, je Anfrage einmal geladen. */
export const getAgency = cache(async () => loadAgency());

/** Feiertage als Menge von ISO-Tagen ("2026-12-25"). */
export const getHolidaySet = cache(async (): Promise<Set<string>> => {
  const rows = await db.holiday.findMany({ select: { date: true } });
  return new Set(rows.map((r) => r.date.toISOString().slice(0, 10)));
});
