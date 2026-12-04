// Inhalt eines Belegs (Angebot, Auftragsbestätigung, Rechnung, Storno, Korrektur).
//
// Ein Beleg wird einmal aus den Geschäftsdaten zusammengestellt und als Ganzes gespeichert
// (Snapshot). PDF und Portalansicht entstehen ausschließlich aus diesem Stand – spätere
// Änderungen an Adresse, Preisen, Texten oder Logo verändern ausgestellte Belege nicht.

export type DocumentKind = "QUOTE" | "ORDER_CONFIRMATION" | "INVOICE" | "PARTIAL" | "FINAL" | "CANCELLATION" | "CORRECTION";

export const DOCUMENT_TITLES: Record<DocumentKind, string> = {
  QUOTE: "Angebot",
  ORDER_CONFIRMATION: "Auftragsbestätigung",
  INVOICE: "Rechnung",
  PARTIAL: "Teilrechnung",
  FINAL: "Schlussrechnung",
  CANCELLATION: "Stornorechnung",
  CORRECTION: "Rechnungskorrektur",
};

export interface DocAgency {
  name: string;
  legalName: string;
  street: string;
  zip: string;
  city: string;
  country: string;
  email: string;
  phone: string;
  website: string;
  bankName: string;
  iban: string;
  bic: string;
  accountHolder: string;
  vatId: string;
  taxNumber: string;
  registerCourt: string;
  registerNumber: string;
  managingDirectors: string;
  /** Datei des Logos zum Zeitpunkt der Ausstellung; null = Wortmarke mit Signet. */
  logoFileId: string | null;
  accentColor: string;
  showSignet: boolean;
  footerNote: string;
  paperTone: "white" | "warm";
}

export interface DocLine {
  kind: "ITEM" | "DEDUCTION" | "INFO";
  pos: string;
  title: string;
  description: string;
  /** Kleine Zusatzzeile, z. B. Leistungszeitraum oder Ursprung. */
  note?: string;
  quantity: string;
  unit: string;
  unitPrice: string;
  discount: string;
  taxRate: string;
  net: string;
  /** Kennzeichnung am Rand, z. B. „Optional“, „Variante“. */
  tag?: string;
  /** Nicht gewählte Position: wird ausgegraut dargestellt und zählt nicht in die Summe. */
  muted?: boolean;
}

export interface DocSection {
  heading: string | null;
  hint?: string;
  lines: DocLine[];
}

export interface DocTotals {
  heading?: string;
  rows: { label: string; value: string; strong?: boolean; muted?: boolean }[];
}

export interface DocTable {
  heading: string;
  hint?: string;
  rows: { label: string; detail?: string; value: string }[];
}

export interface DocumentData {
  kind: DocumentKind;
  title: string;
  number: string | null;
  /** Diagonaler Hinweis, z. B. „Entwurf“ oder „Vorschau“. */
  watermark: string | null;
  agency: DocAgency;
  recipientLines: string[];
  meta: { label: string; value: string }[];
  subject: string;
  salutation: string;
  intro: string;
  sections: DocSection[];
  totals: DocTotals[];
  tables: DocTable[];
  notes: string[];
  outro: string;
  closing: string;
  /** Zahlungsangaben einer Rechnung. */
  payment?: {
    headline: string;
    rows: { label: string; value: string }[];
    /** Inhalt des Überweisungscodes (EPC-QR); nur bei offenem Betrag. */
    epc?: string | null;
  };
}

/** Maschinenlesbare Werte eines ausgestellten Belegs (für E-Rechnung, Export und Prüfungen). */
export interface InvoiceSnapshot {
  document: DocumentData;
  figures: {
    number: string;
    type: string;
    issueDate: string;
    dueDate: string | null;
    servicePeriodStart: string | null;
    servicePeriodEnd: string | null;
    currency: string;
    netCents: number;
    taxCents: number;
    grossCents: number;
    taxGroups: { taxRateBp: number; netCents: number; taxCents: number }[];
    lines: {
      kind: string;
      title: string;
      description: string;
      quantityMilli: number;
      unit: string;
      unitPriceCents: number;
      discountBp: number;
      taxRateBp: number;
      netCents: number;
      costKind: string;
      servicePeriodStart: string | null;
      servicePeriodEnd: string | null;
    }[];
    seller: DocAgency;
    buyer: {
      name: string;
      addressLine: string | null;
      street: string;
      zip: string;
      city: string;
      countryCode: string;
      vatId: string | null;
      email: string | null;
      leitwegId: string | null;
      customerNumber: string;
    };
    buyerReference: string | null;
    relatedNumber: string | null;
    paymentTermDays: number;
    smallBusiness: boolean;
  };
}
