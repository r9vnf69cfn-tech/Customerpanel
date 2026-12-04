import "server-only";
import type { Prisma } from "@/generated/prisma/client";
import { companyScope, orderScope } from "@/lib/access";
import { audit } from "@/lib/audit";
import { addDays, daysBetween, formatDay, isoDay, today } from "@/lib/dates";
import { db, type Db, type Tx } from "@/lib/db";
import { ActionError, ConflictError, assertVersion } from "@/lib/errors";
import { formatMoney, formatPercent, formatQuantity, parsePercent, totals } from "@/lib/money";
import { renderNumber, SEQUENCE_DEFAULTS, validatePattern, type SequenceKey } from "@/lib/numbering";
import { hasPermission } from "@/lib/permissions";
import type { SessionUser } from "@/lib/session";
import { loadAgency, type Agency, type QuietHours, type WorkingHours } from "@/lib/settings";
import { storeFile } from "@/lib/storage";
import { normalizeTime, WEEKDAY_KEYS, WEEKDAY_LABELS, type WeekdayKey } from "@/lib/work-week";
import { agencySnapshot } from "@/server/documents/build";
import type { DocumentData } from "@/server/documents/types";
import { renderPlaceholders } from "@/server/mail";

// Agentureinstellungen: Stammdaten und Dokumente (Entwurf → Vorschau → Veröffentlichung),
// Nummernkreise, Arbeitszeiten, Ruhezeiten, Feiertage und das Testpostfach.
// Jede Änderung wird mit Person, Zeitpunkt und vorherigem Wert protokolliert.

export interface SettingsActor {
  userId: string;
  label: string;
}

// ───────────────────────── Stammdaten und Dokumente ─────────────────────────

export type FlatValue = string | number | boolean | null;
export type AgencyValues = Record<string, FlatValue>;

export type AgencyGroupKey = "identity" | "address" | "contact" | "bank" | "company" | "formats" | "terms" | "mail" | "texts" | "portal" | "design";

export interface AgencyField {
  /** Schlüssel der Angabe; Angaben in Dokumenttexten und Gestaltung tragen einen Punkt ("pdfDesign.accentColor"). */
  key: string;
  label: string;
  group: AgencyGroupKey;
  kind: "text" | "multiline" | "email" | "int" | "percent" | "bool" | "choice" | "color";
  max?: number;
  min?: number;
  required?: boolean;
  hint?: string;
  unit?: string;
  rows?: number;
  options?: { value: string; label: string }[];
  /** Erlaubte Platzhalter eines Textes. */
  placeholders?: string[];
}

export const AGENCY_GROUPS: { key: AgencyGroupKey; title: string; description: string }[] = [
  { key: "identity", title: "Agentur", description: "Name, wie er in der Oberfläche, im Kundenportal und auf Belegen erscheint." },
  { key: "address", title: "Geschäftsanschrift", description: "Steht im Briefkopf und in der Absenderzeile jedes Belegs." },
  { key: "contact", title: "Kontakt", description: "Erreichbarkeit für Kunden – auf Belegen und im Kundenportal." },
  { key: "bank", title: "Bankverbindung", description: "Erscheint im Zahlungsblock der Rechnungen und im Überweisungscode." },
  { key: "company", title: "Unternehmens- und Steuerangaben", description: "Pflichtangaben in der Fußzeile der Belege und Grundlage der Umsatzsteuer." },
  { key: "formats", title: "Währung, Zeitzone und Datumsformat", description: "Wie Beträge, Fristen und Tage gerechnet und geschrieben werden." },
  { key: "terms", title: "Zahlungsziele und Fristen", description: "Vorgaben für neue Rechnungen und Angebote. Bestehende Belege behalten ihre Werte." },
  { key: "mail", title: "E-Mail-Absender und Signatur", description: "Absender aller E-Mails der Agentur und die Signatur unter jeder Nachricht." },
  { key: "texts", title: "Dokumenttexte", description: "Einleitungen, Schlusssätze und Hinweise auf Angeboten, Rechnungen und Zahlungserinnerungen." },
  { key: "portal", title: "Texte im Kundenportal", description: "Hinweise, die Kunden im Portal lesen. Fragen und Hilfetexte des Briefings stehen in den Vorlagen der Leistungen." },
  { key: "design", title: "Gestaltung der Belege", description: "Akzentfarbe, Papierton und Fußzeile von PDF und Belegvorschau." },
];

export const TIMEZONES = [
  { value: "Europe/Berlin", label: "Deutschland (Berlin)" },
  { value: "Europe/Vienna", label: "Österreich (Wien)" },
  { value: "Europe/Zurich", label: "Schweiz (Zürich)" },
  { value: "Europe/London", label: "Vereinigtes Königreich (London)" },
  { value: "UTC", label: "Koordinierte Weltzeit (UTC)" },
];

const INVOICE_VARS = ["nummer", "faellig", "betrag"];
const REMINDER_VARS = ["nummer", "betrag", "faellig", "offen", "frist"];

export const AGENCY_FIELDS: AgencyField[] = [
  { key: "name", label: "Agenturname", group: "identity", kind: "text", max: 80, required: true },
  { key: "legalName", label: "Firmierung", group: "identity", kind: "text", max: 120, hint: "Vollständiger Name mit Rechtsform, z. B. für Briefkopf und Grußformel." },
  { key: "street", label: "Straße und Hausnummer", group: "address", kind: "text", max: 120, required: true },
  { key: "zip", label: "Postleitzahl", group: "address", kind: "text", max: 12, required: true },
  { key: "city", label: "Ort", group: "address", kind: "text", max: 80, required: true },
  { key: "country", label: "Land", group: "address", kind: "text", max: 60, required: true },
  { key: "email", label: "E-Mail-Adresse", group: "contact", kind: "email", max: 120, required: true },
  { key: "phone", label: "Telefon", group: "contact", kind: "text", max: 40 },
  { key: "website", label: "Website", group: "contact", kind: "text", max: 120 },
  { key: "accountHolder", label: "Kontoinhaber", group: "bank", kind: "text", max: 70, hint: "Leer: Es gilt die Firmierung." },
  { key: "iban", label: "IBAN", group: "bank", kind: "text", max: 42 },
  { key: "bic", label: "BIC", group: "bank", kind: "text", max: 11 },
  { key: "bankName", label: "Bank", group: "bank", kind: "text", max: 80 },
  { key: "vatId", label: "Umsatzsteuer-Identifikationsnummer", group: "company", kind: "text", max: 16 },
  { key: "taxNumber", label: "Steuernummer", group: "company", kind: "text", max: 30 },
  { key: "registerCourt", label: "Registergericht", group: "company", kind: "text", max: 80 },
  { key: "registerNumber", label: "Registernummer", group: "company", kind: "text", max: 40 },
  { key: "managingDirectors", label: "Geschäftsführung", group: "company", kind: "text", max: 160 },
  { key: "defaultTaxRateBp", label: "Üblicher Umsatzsteuersatz", group: "company", kind: "percent", min: 0, max: 3000, required: true, hint: "Vorbelegung für neue Leistungen und freie Positionen." },
  { key: "smallBusiness", label: "Kleinunternehmer nach § 19 UStG", group: "company", kind: "bool", hint: "Neue Rechnungen weisen dann keine Umsatzsteuer aus und tragen den Hinweis aus den Dokumenttexten." },
  { key: "timezone", label: "Zeitzone", group: "formats", kind: "choice", options: TIMEZONES, required: true, hint: "Bestimmt Belegdatum, Fälligkeiten, Monatsläufe und die Ruhezeiten für Erinnerungen." },
  { key: "paymentTermDays", label: "Zahlungsziel neuer Rechnungen", group: "terms", kind: "int", min: 0, max: 120, unit: "Tage", required: true, hint: "Tage ab Rechnungsdatum. Abweichende Zahlungsziele einzelner Kunden bleiben bestehen." },
  { key: "quoteValidDays", label: "Gültigkeit neuer Angebote", group: "terms", kind: "int", min: 1, max: 365, unit: "Tage", required: true },
  { key: "emailFromName", label: "Absendername", group: "mail", kind: "text", max: 80 },
  { key: "emailFromAddress", label: "Absenderadresse", group: "mail", kind: "email", max: 120, required: true },
  { key: "emailReplyTo", label: "Antworten an", group: "mail", kind: "email", max: 120, hint: "Leer: Antworten gehen an die Absenderadresse." },
  { key: "emailSignature", label: "Signatur", group: "mail", kind: "multiline", max: 1000, rows: 5, hint: "Steht unter jeder E-Mail, getrennt durch eine Linie." },
  { key: "documentTexts.quoteIntro", label: "Angebot: Einleitung", group: "texts", kind: "multiline", max: 1200, rows: 3 },
  { key: "documentTexts.quoteOutro", label: "Angebot: Schlusssatz", group: "texts", kind: "multiline", max: 1200, rows: 3 },
  { key: "documentTexts.orderConfirmationIntro", label: "Auftragsbestätigung: Einleitung", group: "texts", kind: "multiline", max: 1200, rows: 3 },
  { key: "documentTexts.invoiceIntro", label: "Rechnung: Einleitung", group: "texts", kind: "multiline", max: 1200, rows: 2, placeholders: INVOICE_VARS },
  { key: "documentTexts.invoiceOutro", label: "Rechnung: Zahlungshinweis", group: "texts", kind: "multiline", max: 1200, rows: 3, placeholders: INVOICE_VARS },
  { key: "documentTexts.partialInvoiceNote", label: "Hinweis auf Teilrechnungen", group: "texts", kind: "multiline", max: 600, rows: 2 },
  { key: "documentTexts.finalInvoiceNote", label: "Hinweis auf Schlussrechnungen", group: "texts", kind: "multiline", max: 600, rows: 2 },
  { key: "documentTexts.cancellationNote", label: "Hinweis auf Stornorechnungen", group: "texts", kind: "multiline", max: 600, rows: 2 },
  { key: "documentTexts.smallBusinessNote", label: "Hinweis für Kleinunternehmer", group: "texts", kind: "multiline", max: 600, rows: 2 },
  { key: "documentTexts.reminder1", label: "Zahlungserinnerung, Stufe 1", group: "texts", kind: "multiline", max: 1200, rows: 3, placeholders: REMINDER_VARS },
  { key: "documentTexts.reminder2", label: "Zahlungserinnerung, Stufe 2", group: "texts", kind: "multiline", max: 1200, rows: 3, placeholders: REMINDER_VARS },
  { key: "documentTexts.reminder3", label: "Zahlungserinnerung, Stufe 3", group: "texts", kind: "multiline", max: 1200, rows: 3, placeholders: REMINDER_VARS },
  { key: "portalTexts.briefingIntro", label: "Briefing: Einleitung", group: "portal", kind: "multiline", max: 600, rows: 3, hint: "Steht im Kundenportal über jedem Briefing." },
  { key: "pdfDesign.accentColor", label: "Akzentfarbe", group: "design", kind: "color", required: true, hint: "Für Linien und Hervorhebungen, als #RRGGBB." },
  {
    key: "pdfDesign.paperTone",
    label: "Papierton",
    group: "design",
    kind: "choice",
    required: true,
    options: [
      { value: "white", label: "Weiß" },
      { value: "warm", label: "Warmes Weiß" },
    ],
  },
  { key: "pdfDesign.showSignet", label: "Signet neben dem Namen zeigen", group: "design", kind: "bool", hint: "Gilt, solange kein Logo hinterlegt ist." },
  { key: "pdfDesign.footerNote", label: "Zusatzzeile in der Fußzeile", group: "design", kind: "text", max: 200 },
];

const FIELD_BY_KEY = new Map(AGENCY_FIELDS.map((f) => [f.key, f]));
const LOGO_KEY = "logoFileId";
export const LOGO_CATEGORY = "AGENCY_LOGO";
export const LOGO_TYPES = ["image/png", "image/jpeg"];
export const LOGO_MAX_BYTES = 2 * 1024 * 1024;
const NO_LOGO = "kein Logo (Wortmarke)";

/** Bezeichnung einer Angabe für Protokoll und Änderungsübersicht. */
export function agencyFieldLabel(key: string): string | null {
  if (key === LOGO_KEY || key === "logo") return "Logo";
  return FIELD_BY_KEY.get(key)?.label ?? null;
}

function readValue(agency: Agency, key: string): FlatValue {
  const [head, sub] = key.split(".");
  const source = agency as unknown as Record<string, unknown>;
  const value = sub ? (source[head] as Record<string, unknown> | undefined)?.[sub] : source[head];
  return value === undefined || value === null ? null : (value as FlatValue);
}

/** Alle pflegbaren Angaben als flache Liste von Werten. */
export function agencyValues(agency: Agency): AgencyValues {
  const values: AgencyValues = { [LOGO_KEY]: agency.logoFileId ?? null };
  for (const field of AGENCY_FIELDS) values[field.key] = readValue(agency, field.key);
  return values;
}

/** Setzt Werte in eine Kopie der Agentureinstellungen ein (für Vorschau und Beispielbelege). */
export function applyAgencyValues(agency: Agency, values: AgencyValues): Agency {
  const next = { ...agency, documentTexts: { ...agency.documentTexts }, pdfDesign: { ...agency.pdfDesign }, portalTexts: { ...agency.portalTexts } };
  const target = next as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(values)) {
    const [head, sub] = key.split(".");
    if (sub) (target[head] as Record<string, unknown>)[sub] = value;
    else target[head] = value;
  }
  return next;
}

function validIban(compact: string): boolean {
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(compact)) return false;
  const rearranged = compact.slice(4) + compact.slice(0, 4);
  let remainder = 0;
  for (const ch of rearranged) {
    const digits = ch >= "A" ? String(ch.charCodeAt(0) - 55) : ch;
    for (const d of digits) remainder = (remainder * 10 + Number(d)) % 97;
  }
  return remainder === 1;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function parseField(field: AgencyField, raw: unknown): { value: FlatValue } | { error: string } {
  if (field.kind === "bool") {
    return { value: raw === true || raw === "on" || raw === "true" || raw === "1" };
  }
  if (field.kind === "int" || field.kind === "percent") {
    let number: number | null;
    if (typeof raw === "number") number = raw;
    else {
      const text = String(raw ?? "").trim();
      if (!text) return { error: "Bitte einen Wert angeben." };
      number = field.kind === "percent" ? parsePercent(text) : /^\d{1,6}$/.test(text) ? Number(text) : null;
    }
    if (number === null || !Number.isInteger(number)) return { error: field.kind === "percent" ? "Bitte einen Prozentsatz angeben, zum Beispiel 19." : "Bitte eine ganze Zahl angeben." };
    const min = field.min ?? 0;
    const max = field.max ?? 999999;
    if (number < min || number > max) {
      return { error: field.kind === "percent" ? `Möglich sind ${formatPercent(min)} bis ${formatPercent(max)}.` : `Möglich sind ${min} bis ${max}${field.unit ? ` ${field.unit}` : ""}.` };
    }
    return { value: number };
  }
  let text = typeof raw === "string" ? raw.replace(/\r\n?/g, "\n") : raw === null || raw === undefined ? "" : String(raw);
  text = field.kind === "multiline" ? text.trim() : text.replace(/\s+/g, " ").trim();
  if (field.required && !text) return { error: "Diese Angabe wird gebraucht." };
  if (field.max && text.length > field.max) return { error: `Höchstens ${field.max} Zeichen (derzeit ${text.length}).` };
  if (field.kind === "email" && text && !EMAIL.test(text)) return { error: "Bitte eine gültige E-Mail-Adresse angeben." };
  if (field.kind === "email") text = text.toLowerCase();
  if (field.kind === "choice" && !field.options?.some((o) => o.value === text)) return { error: "Bitte eine der angebotenen Möglichkeiten wählen." };
  if (field.kind === "color") {
    if (!/^#[0-9a-fA-F]{6}$/.test(text)) return { error: "Bitte eine Farbe als #RRGGBB angeben, zum Beispiel #1F45C9." };
    text = text.toUpperCase();
  }
  if (field.key === "iban" && text) {
    const compact = text.replace(/\s+/g, "").toUpperCase();
    if (!validIban(compact)) return { error: "Die IBAN ist nicht gültig. Bitte prüfen Sie Länge und Prüfziffer." };
    text = compact.replace(/(.{4})/g, "$1 ").trim();
  }
  if (field.key === "bic" && text) {
    text = text.replace(/\s+/g, "").toUpperCase();
    if (!/^[A-Z]{6}[A-Z0-9]{2}([A-Z0-9]{3})?$/.test(text)) return { error: "Eine BIC hat 8 oder 11 Zeichen, zum Beispiel BYLADEM1001." };
  }
  if (field.key === "vatId" && text) {
    text = text.replace(/\s+/g, "").toUpperCase();
    if (!/^[A-Z]{2}[A-Z0-9]{2,12}$/.test(text)) return { error: "Bitte die USt-IdNr. mit Länderkürzel angeben, zum Beispiel DE123456789." };
  }
  if (field.key === "website" && /\s/.test(text)) return { error: "Eine Internetadresse enthält keine Leerzeichen." };
  if (field.placeholders) {
    const unknown = [...text.matchAll(/\{([^{}]*)\}/g)].map((m) => m[1]).filter((name) => !field.placeholders!.includes(name));
    if (unknown.length) return { error: `Unbekannter Platzhalter {${unknown[0]}}. Möglich sind: ${field.placeholders.map((p) => `{${p}}`).join(", ")}.` };
  }
  return { value: text };
}

/** Prüft alle Angaben und bringt sie in die gespeicherte Form. Fehler stehen am jeweiligen Feld. */
export function parseAgencyValues(input: Record<string, unknown>): AgencyValues {
  const values: AgencyValues = {};
  const errors: Record<string, string> = {};
  for (const field of AGENCY_FIELDS) {
    const result = parseField(field, input[field.key]);
    if ("error" in result) errors[field.key] = result.error;
    else values[field.key] = result.value;
  }
  if (Object.keys(errors).length) {
    const first = AGENCY_FIELDS.find((f) => errors[f.key]);
    throw new ActionError(`Bitte prüfen Sie die markierten Angaben${first ? ` (zuerst: ${first.label})` : ""}.`, errors);
  }
  return values;
}

function readDraft(raw: unknown): AgencyValues {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const draft: AgencyValues = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (key !== LOGO_KEY && !FIELD_BY_KEY.has(key)) continue;
    if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") draft[key] = value;
  }
  return draft;
}

function displayValue(field: AgencyField, value: FlatValue): string {
  if (field.kind === "bool") return value ? "ja" : "nein";
  if (value === null || value === "") return "–";
  if (field.kind === "percent") return formatPercent(Number(value));
  if (field.kind === "int") return `${value}${field.unit ? ` ${field.unit}` : ""}`;
  if (field.kind === "choice") return field.options?.find((o) => o.value === value)?.label ?? String(value);
  return String(value);
}

/** Gespeicherter Wert einer Angabe in lesbarer Form – für die Änderungsübersicht und das Protokoll. */
export function agencyDisplayValue(key: string, value: unknown): string | null {
  const field = FIELD_BY_KEY.get(key);
  if (!field) return null;
  return displayValue(field, value === undefined ? null : (value as FlatValue));
}

export interface AgencyChange {
  key: string;
  label: string;
  group: string;
  before: string;
  after: string;
}

export interface LogoInfo {
  id: string;
  name: string;
  sizeBytes: number;
}

export interface AgencyState {
  /** Veröffentlichter Stand. */
  agency: Agency;
  /** Veröffentlichter Stand mit eingesetztem Entwurf – Grundlage der Vorschau. */
  preview: Agency;
  /** Werte, wie sie im Formular stehen (Entwurf, sonst veröffentlicht). */
  values: AgencyValues;
  changes: AgencyChange[];
  draft: { at: Date; by: string | null } | null;
  version: number;
  /** Kennung des Entwurfsstands; leer ohne Entwurf. */
  draftStamp: string;
  logo: { published: LogoInfo | null; current: LogoInfo | null; changed: boolean };
}

const draftStampOf = (agency: Agency) => (agency.draftUpdatedAt ? agency.draftUpdatedAt.toISOString() : "");

async function logoInfo(client: Db, id: string | null): Promise<LogoInfo | null> {
  if (!id) return null;
  const file = await client.fileAsset.findUnique({ where: { id }, select: { id: true, originalName: true, sizeBytes: true, deletedAt: true } });
  return file && !file.deletedAt ? { id: file.id, name: file.originalName, sizeBytes: file.sizeBytes } : null;
}

/** Veröffentlichter Stand, Entwurf und die Unterschiede zwischen beiden. */
export async function loadAgencyState(client: Db = db): Promise<AgencyState> {
  const agency = await loadAgency(client);
  const published = agencyValues(agency);
  const draft = readDraft(agency.draft);
  const values = { ...published, ...draft };
  const groupTitle = new Map(AGENCY_GROUPS.map((g) => [g.key, g.title]));
  const changes: AgencyChange[] = [];
  const logoChanged = LOGO_KEY in draft && draft[LOGO_KEY] !== published[LOGO_KEY];
  const [publishedLogo, draftLogo, author] = await Promise.all([
    logoInfo(client, agency.logoFileId),
    logoChanged ? logoInfo(client, draft[LOGO_KEY] as string | null) : null,
    agency.draftUpdatedById ? client.user.findUnique({ where: { id: agency.draftUpdatedById }, select: { name: true } }) : null,
  ]);
  if (logoChanged) changes.push({ key: LOGO_KEY, label: "Logo", group: "Agentur", before: publishedLogo?.name ?? NO_LOGO, after: draftLogo?.name ?? NO_LOGO });
  for (const field of AGENCY_FIELDS) {
    if (!(field.key in draft) || draft[field.key] === published[field.key]) continue;
    changes.push({ key: field.key, label: field.label, group: groupTitle.get(field.group) ?? "", before: displayValue(field, published[field.key]), after: displayValue(field, draft[field.key]) });
  }
  const hasDraft = changes.length > 0;
  return {
    agency,
    preview: applyAgencyValues(agency, values),
    values,
    changes,
    draft: hasDraft && agency.draftUpdatedAt ? { at: agency.draftUpdatedAt, by: author?.name ?? null } : null,
    version: agency.lockVersion,
    draftStamp: draftStampOf(agency),
    logo: { published: publishedLogo, current: logoChanged ? draftLogo : publishedLogo, changed: logoChanged },
  };
}

async function lockAgency(tx: Tx): Promise<Agency> {
  await tx.$queryRaw`SELECT "id" FROM "AgencySettings" WHERE "id" = 'agency' FOR UPDATE`;
  return loadAgency(tx);
}

function assertDraftStamp(agency: Agency, expected: string | null | undefined): void {
  if (expected === undefined || expected === null) return;
  if (draftStampOf(agency) !== expected) {
    throw new ConflictError("Der Entwurf wurde inzwischen von jemand anderem geändert. Bitte laden Sie die Seite neu und prüfen Sie den aktuellen Entwurf, bevor Sie fortfahren.");
  }
}

async function writeDraft(tx: Tx, draft: AgencyValues, actor: SettingsActor): Promise<void> {
  if (Object.keys(draft).length === 0) {
    await tx.$executeRaw`UPDATE "AgencySettings" SET "draft" = NULL, "draftUpdatedAt" = NULL, "draftUpdatedById" = NULL WHERE "id" = 'agency'`;
    return;
  }
  await tx.agencySettings.update({ where: { id: "agency" }, data: { draft: draft as object, draftUpdatedAt: new Date(), draftUpdatedById: actor.userId } });
}

export interface DraftInput {
  values: Record<string, unknown>;
  expectedVersion?: number | null;
  expectedDraftStamp?: string | null;
}

/**
 * Speichert die Angaben als Entwurf. Veröffentlicht wird nichts: Belege, E-Mails und das Portal
 * verwenden weiter den bisherigen Stand, bis der Entwurf bewusst veröffentlicht wird.
 */
export async function saveAgencyDraft(input: DraftInput, actor: SettingsActor): Promise<{ changes: number }> {
  const parsed = parseAgencyValues(input.values);
  return db.$transaction(async (tx) => {
    const agency = await lockAgency(tx);
    assertVersion(agency.lockVersion, input.expectedVersion);
    assertDraftStamp(agency, input.expectedDraftStamp);
    const published = agencyValues(agency);
    const existing = readDraft(agency.draft);
    const draft: AgencyValues = {};
    for (const field of AGENCY_FIELDS) if (parsed[field.key] !== published[field.key]) draft[field.key] = parsed[field.key];
    if (LOGO_KEY in existing && existing[LOGO_KEY] !== published[LOGO_KEY]) draft[LOGO_KEY] = existing[LOGO_KEY];
    await writeDraft(tx, draft, actor);
    return { changes: Object.keys(draft).length };
  });
}

/** Legt ein hochgeladenes Logo in den Entwurf. Das bisherige Logo bleibt für ausgestellte Belege erhalten. */
export async function uploadDraftLogo(input: { name: string; type: string; buffer: Buffer }, actor: SettingsActor): Promise<{ fileId: string }> {
  const file = await storeFile({
    name: input.name,
    type: input.type,
    buffer: input.buffer,
    category: LOGO_CATEGORY,
    visibility: "INTERNAL",
    uploadedByUserId: actor.userId,
    uploaderLabel: actor.label,
    only: LOGO_TYPES,
    maxBytes: LOGO_MAX_BYTES,
  });
  await db.$transaction(async (tx) => {
    const agency = await lockAgency(tx);
    const draft = readDraft(agency.draft);
    const replaced = draft[LOGO_KEY];
    draft[LOGO_KEY] = file.id;
    await writeDraft(tx, draft, actor);
    // Ein zuvor nur im Entwurf verwendetes Logo wird nicht mehr gebraucht.
    if (typeof replaced === "string" && replaced !== agency.logoFileId) await tx.fileAsset.updateMany({ where: { id: replaced, category: LOGO_CATEGORY }, data: { deletedAt: new Date() } });
  });
  return { fileId: file.id };
}

/** Entfernt das Logo im Entwurf: Belege zeigen danach wieder Signet und Wortmarke. */
export async function removeDraftLogo(actor: SettingsActor): Promise<void> {
  await db.$transaction(async (tx) => {
    const agency = await lockAgency(tx);
    const draft = readDraft(agency.draft);
    const replaced = draft[LOGO_KEY];
    if (agency.logoFileId) draft[LOGO_KEY] = null;
    else delete draft[LOGO_KEY];
    await writeDraft(tx, draft, actor);
    if (typeof replaced === "string" && replaced !== agency.logoFileId) await tx.fileAsset.updateMany({ where: { id: replaced, category: LOGO_CATEGORY }, data: { deletedAt: new Date() } });
  });
}

/** Verwirft den Entwurf. Der veröffentlichte Stand bleibt unverändert. */
export async function discardAgencyDraft(actor: SettingsActor): Promise<void> {
  await db.$transaction(async (tx) => {
    const agency = await lockAgency(tx);
    const draft = readDraft(agency.draft);
    const logo = draft[LOGO_KEY];
    await writeDraft(tx, {}, actor);
    if (typeof logo === "string" && logo !== agency.logoFileId) await tx.fileAsset.updateMany({ where: { id: logo, category: LOGO_CATEGORY }, data: { deletedAt: new Date() } });
  });
}

/**
 * Veröffentlicht den Entwurf: Ab jetzt verwenden neue Belege, E-Mails und das Portal die neuen
 * Angaben. Ausgestellte Belege tragen ihren eigenen Stand und ändern sich nicht.
 */
export async function publishAgencyDraft(input: { expectedVersion?: number | null; expectedDraftStamp?: string | null }, actor: SettingsActor): Promise<{ published: number; labels: string[] }> {
  return db.$transaction(async (tx) => {
    const agency = await lockAgency(tx);
    assertVersion(agency.lockVersion, input.expectedVersion);
    const draft = readDraft(agency.draft);
    if (Object.keys(draft).length === 0) throw new ActionError("Es gibt keinen Entwurf, der veröffentlicht werden könnte.");
    assertDraftStamp(agency, input.expectedDraftStamp);
    const published = agencyValues(agency);
    const checked = parseAgencyValues({ ...published, ...draft });
    const keys = AGENCY_FIELDS.map((f) => f.key).filter((key) => key in draft && checked[key] !== published[key]);
    const logoChanged = LOGO_KEY in draft && draft[LOGO_KEY] !== published[LOGO_KEY];
    if (keys.length === 0 && !logoChanged) {
      await writeDraft(tx, {}, actor);
      return { published: 0, labels: [] };
    }
    const before: Record<string, FlatValue> = {};
    const after: Record<string, FlatValue> = {};
    const data: Record<string, unknown> = {};
    const documentTexts: Record<string, unknown> = { ...agency.documentTexts };
    const pdfDesign: Record<string, unknown> = { ...agency.pdfDesign };
    const portalTexts: Record<string, unknown> = { ...agency.portalTexts };
    for (const key of keys) {
      before[key] = published[key];
      after[key] = checked[key];
      const [head, sub] = key.split(".");
      if (head === "documentTexts" && sub) {
        documentTexts[sub] = checked[key];
        data.documentTexts = documentTexts;
      } else if (head === "pdfDesign" && sub) {
        pdfDesign[sub] = checked[key];
        data.pdfDesign = pdfDesign;
      } else if (head === "portalTexts" && sub) {
        portalTexts[sub] = checked[key];
        data.portalTexts = portalTexts;
      } else data[key] = checked[key];
    }
    if (logoChanged) {
      const nextId = draft[LOGO_KEY] as string | null;
      const [oldLogo, newLogo] = await Promise.all([logoInfo(tx, agency.logoFileId), logoInfo(tx, nextId)]);
      if (nextId && !newLogo) throw new ActionError("Die Logo-Datei des Entwurfs ist nicht mehr vorhanden. Bitte laden Sie das Logo erneut hoch.");
      data.logoFileId = nextId;
      before.logo = oldLogo?.name ?? NO_LOGO;
      after.logo = newLogo?.name ?? NO_LOGO;
      before[LOGO_KEY] = agency.logoFileId ?? null;
      after[LOGO_KEY] = nextId;
    }
    await tx.agencySettings.update({
      where: { id: "agency" },
      data: { ...(data as Prisma.AgencySettingsUpdateInput), lockVersion: { increment: 1 } },
    });
    await tx.$executeRaw`UPDATE "AgencySettings" SET "draft" = NULL, "draftUpdatedAt" = NULL, "draftUpdatedById" = NULL WHERE "id" = 'agency'`;
    const labels = [...(logoChanged ? ["Logo"] : []), ...keys.map((key) => FIELD_BY_KEY.get(key)!.label)];
    const listed = labels.slice(0, 4).join(", ") + (labels.length > 4 ? ` und ${labels.length - 4} weitere` : "");
    await audit(
      { actorUserId: actor.userId, actorLabel: actor.label, action: "agency.published", entityType: "AgencySettings", entityId: "agency", summary: `Agenturdaten veröffentlicht: ${listed}`, before, after },
      tx,
    );
    return { published: labels.length, labels };
  });
}

// ───────────────────────── Vorschau mit Beispieldaten ─────────────────────────

export type SampleKind = "INVOICE" | "QUOTE";

async function sampleNumber(client: Db, key: SequenceKey, year: number): Promise<string> {
  const row = await client.numberSequence.findUnique({ where: { key } });
  const defaults = SEQUENCE_DEFAULTS[key];
  const value = row ? (row.yearlyReset && row.currentYear !== year ? 1 : row.nextValue) : 1;
  return renderNumber(row?.pattern ?? defaults.pattern, value, year);
}

/**
 * Beispielbeleg mit erfundenem Empfänger und erfundenen Positionen. Aufbau und Texte entsprechen
 * den echten Belegen; die Agenturangaben stammen aus dem übergebenen Stand (z. B. dem Entwurf).
 */
export async function sampleDocument(agency: Agency, kind: SampleKind, client: Db = db, now: Date = new Date()): Promise<DocumentData> {
  const issueDate = today(agency.timezone, now);
  const year = issueDate.getUTCFullYear();
  const taxRateBp = agency.smallBusiness ? 0 : agency.defaultTaxRateBp;
  const items = [
    { title: "Website-Relaunch", description: "Konzept, Gestaltung und Umsetzung von bis zu zwölf Seiten, einschließlich zweier Korrekturrunden.", quantityMilli: 1000, unit: "pauschal", unitPriceCents: 480000 },
    { title: "Redaktionsschulung", description: "Einweisung in die Pflege der Inhalte vor Ort.", quantityMilli: 3000, unit: "Std.", unitPriceCents: 12000 },
  ];
  const lines = items.map((item, i) => {
    const netCents = Math.round((item.quantityMilli * item.unitPriceCents) / 1000);
    return {
      netCents,
      line: { kind: "ITEM" as const, pos: String(i + 1), title: item.title, description: item.description, quantity: formatQuantity(item.quantityMilli), unit: item.unit, unitPrice: formatMoney(item.unitPriceCents), discount: "", taxRate: "", net: formatMoney(netCents) },
    };
  });
  const sum = totals(lines.map((l) => ({ netCents: l.netCents, taxRateBp })));
  const totalRows: { label: string; value: string; strong?: boolean }[] = [{ label: "Summe netto", value: formatMoney(sum.netCents) }];
  if (!agency.smallBusiness) for (const group of sum.taxGroups) totalRows.push({ label: `Umsatzsteuer ${formatPercent(group.taxRateBp)}`, value: formatMoney(group.taxCents) });
  const agencyDoc = agencySnapshot(agency);
  const recipient = ["Tischlerei Beispiel GmbH", "Frau Clara Muster", "Werkstattweg 7", "20095 Hamburg"];
  const closing = `Mit freundlichen Grüßen\n\n${agency.legalName || agency.name}`;
  const notes = agency.smallBusiness ? [agency.documentTexts.smallBusinessNote] : [];

  if (kind === "QUOTE") {
    const number = await sampleNumber(client, "QUOTE", year);
    return {
      kind: "QUOTE",
      title: "Angebot",
      number,
      watermark: "Beispiel",
      agency: agencyDoc,
      recipientLines: recipient,
      meta: [
        { label: "Angebotsnummer", value: number },
        { label: "Datum", value: formatDay(issueDate) },
        { label: "Gültig bis", value: formatDay(addDays(issueDate, agency.quoteValidDays)) },
        { label: "Kundennummer", value: "K-00000" },
      ],
      subject: "Neue Website für die Tischlerei",
      salutation: "Guten Tag Frau Muster,",
      intro: agency.documentTexts.quoteIntro,
      sections: [{ heading: "Leistungen", lines: lines.map((l) => l.line) }],
      totals: [{ rows: [...totalRows, { label: "Angebotssumme", value: formatMoney(sum.grossCents), strong: true }] }],
      tables: [],
      notes,
      outro: agency.documentTexts.quoteOutro,
      closing,
    };
  }

  const number = await sampleNumber(client, "INVOICE", year);
  const dueDate = addDays(issueDate, agency.paymentTermDays);
  const vars = { nummer: number, faellig: formatDay(dueDate), betrag: formatMoney(sum.grossCents) };
  return {
    kind: "INVOICE",
    title: "Rechnung",
    number,
    watermark: "Beispiel",
    agency: agencyDoc,
    recipientLines: recipient,
    meta: [
      { label: "Rechnungsnummer", value: number },
      { label: "Datum", value: formatDay(issueDate) },
      { label: "Leistungszeitraum", value: "entspricht dem Rechnungsdatum" },
      { label: "Kundennummer", value: "K-00000" },
    ],
    subject: "Neue Website für die Tischlerei",
    salutation: "Guten Tag,",
    intro: renderPlaceholders(agency.documentTexts.invoiceIntro, vars),
    sections: [{ heading: "Leistungen", lines: lines.map((l) => l.line) }],
    totals: [{ rows: [...totalRows, { label: "Rechnungsbetrag", value: formatMoney(sum.grossCents), strong: true }] }],
    tables: [],
    notes,
    outro: renderPlaceholders(agency.documentTexts.invoiceOutro, vars),
    closing,
    payment: {
      headline: `Zahlbar bis ${formatDay(dueDate)} ohne Abzug`,
      rows: [
        { label: "Empfänger", value: agencyDoc.accountHolder || agencyDoc.legalName || agencyDoc.name },
        { label: "IBAN", value: agencyDoc.iban || "–" },
        { label: "BIC", value: agencyDoc.bic || "–" },
        { label: "Bank", value: agencyDoc.bankName || "–" },
        { label: "Verwendungszweck", value: number },
        { label: "Betrag", value: formatMoney(sum.grossCents) },
      ],
      epc: null,
    },
  };
}

export interface SampleMail {
  from: string;
  replyTo: string | null;
  subject: string;
  body: string;
}

/** Beispiel einer Zahlungserinnerung, wie sie mit Absender und Signatur verschickt würde. */
export function sampleMail(agency: Agency, level: 1 | 2 | 3 = 1, now: Date = new Date()): SampleMail {
  const issueDate = addDays(today(agency.timezone, now), -agency.paymentTermDays - 7);
  const number = renderNumber(SEQUENCE_DEFAULTS.INVOICE.pattern, 17, issueDate.getUTCFullYear());
  const vars = {
    nummer: number,
    betrag: formatMoney(614040),
    offen: formatMoney(614040),
    faellig: formatDay(addDays(issueDate, agency.paymentTermDays)),
    frist: formatDay(addDays(today(agency.timezone, now), 7)),
  };
  const text = renderPlaceholders(agency.documentTexts[`reminder${level}`], vars);
  const body = `Guten Tag Frau Muster,\n\n${text}`;
  return {
    from: agency.emailFromName ? `${agency.emailFromName} <${agency.emailFromAddress}>` : agency.emailFromAddress,
    replyTo: agency.emailReplyTo || null,
    subject: `Zahlungserinnerung zur Rechnung ${number}`,
    body: agency.emailSignature ? `${body.trimEnd()}\n\n--\n${agency.emailSignature}` : body,
  };
}

// ───────────────────────── Nummernkreise ─────────────────────────

export const SEQUENCE_ORDER: SequenceKey[] = ["QUOTE", "ORDER", "INVOICE", "CREDIT", "CHANGE", "CONTRACT", "CUSTOMER", "TICKET"];

export const SEQUENCE_USE: Record<SequenceKey, string> = {
  QUOTE: "Angebote – vergeben beim Anlegen eines Angebots.",
  ORDER: "Aufträge – vergeben, sobald ein Angebot angenommen wird.",
  INVOICE: "Rechnungen, Teil- und Schlussrechnungen – vergeben beim Ausstellen.",
  CREDIT: "Stornorechnungen und Rechnungskorrekturen – vergeben beim Ausstellen.",
  CHANGE: "Nachträge – vergeben beim Anlegen eines Nachtrags.",
  CONTRACT: "Betreuungsverträge – vergeben beim Anlegen eines Vertrags.",
  CUSTOMER: "Kundennummern – vergeben beim Anlegen eines Kunden.",
  TICKET: "Support-Tickets – vergeben beim Anlegen eines Tickets.",
};

/** Nummernkreise, die ihre Nummern in derselben Tabelle ablegen, dürfen sich nicht überschneiden. */
const NUMBER_SPACE: Record<SequenceKey, string> = { QUOTE: "quote", ORDER: "order", INVOICE: "invoice", CREDIT: "invoice", CHANGE: "change", CONTRACT: "contract", CUSTOMER: "customer", TICKET: "ticket" };

async function issuedNumbers(client: Db, key: SequenceKey): Promise<string[]> {
  const pick = (rows: { number: string | null }[]) => rows.map((r) => r.number).filter((n): n is string => !!n);
  switch (NUMBER_SPACE[key]) {
    case "quote":
      return pick(await client.quote.findMany({ select: { number: true } }));
    case "order":
      return pick(await client.order.findMany({ select: { number: true } }));
    case "invoice":
      return pick(await client.invoice.findMany({ where: { number: { not: null } }, select: { number: true } }));
    case "change":
      return pick(await client.changeRequest.findMany({ select: { number: true } }));
    case "contract":
      return pick(await client.contract.findMany({ select: { number: true } }));
    case "customer":
      return pick(await client.company.findMany({ select: { number: true } }));
    default:
      return pick(await client.ticket.findMany({ select: { number: true } }));
  }
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Erkennt Nummern, die ein Muster in einem Jahr erzeugt, und liefert deren Zählerstand. */
function patternMatcher(pattern: string, year: number): (number: string) => number | null {
  let source = "";
  let last = 0;
  for (const match of pattern.matchAll(/\{JJJJ\}|\{JJ\}|\{0+\}/g)) {
    source += escapeRegExp(pattern.slice(last, match.index));
    if (match[0] === "{JJJJ}") source += String(year);
    else if (match[0] === "{JJ}") source += String(year).slice(2);
    else source += `(\\d{${match[0].length - 2},})`;
    last = match.index + match[0].length;
  }
  source += escapeRegExp(pattern.slice(last));
  const regex = new RegExp(`^${source}$`);
  return (number) => {
    const found = regex.exec(number);
    return found ? Number(found[1]) : null;
  };
}

function highestIssued(numbers: string[], pattern: string, year: number): { value: number; number: string } | null {
  const match = patternMatcher(pattern, year);
  let best: { value: number; number: string } | null = null;
  for (const number of numbers) {
    const value = match(number);
    if (value !== null && (!best || value > best.value)) best = { value, number };
  }
  return best;
}

interface SequenceRow {
  key: SequenceKey;
  label: string;
  pattern: string;
  nextValue: number;
  yearlyReset: boolean;
  currentYear: number | null;
}

function sequenceRow(key: SequenceKey, row: { label: string; pattern: string; nextValue: number; yearlyReset: boolean; currentYear: number | null } | undefined): SequenceRow {
  const defaults = SEQUENCE_DEFAULTS[key];
  return row ? { key, ...row } : { key, label: defaults.label, pattern: defaults.pattern, nextValue: 1, yearlyReset: defaults.yearlyReset, currentYear: null };
}

/** Zählerstand, mit dem die nächste Nummer im angegebenen Jahr vergeben würde. */
const effectiveNext = (row: SequenceRow, year: number) => (row.yearlyReset && row.currentYear !== year ? 1 : row.nextValue);

export interface SequenceView {
  key: SequenceKey;
  label: string;
  use: string;
  pattern: string;
  nextValue: number;
  yearlyReset: boolean;
  nextNumber: string;
  /** Höchste bereits vergebene Nummer dieses Musters im laufenden Jahr. */
  lastIssued: string | null;
  issuedCount: number;
}

export async function sequenceYear(client: Db = db, now: Date = new Date()): Promise<number> {
  const agency = await loadAgency(client);
  return today(agency.timezone, now).getUTCFullYear();
}

export async function listSequences(client: Db = db, now: Date = new Date()): Promise<SequenceView[]> {
  const year = await sequenceYear(client, now);
  const rows = new Map((await client.numberSequence.findMany()).map((r) => [r.key, r]));
  const views: SequenceView[] = [];
  for (const key of SEQUENCE_ORDER) {
    const row = sequenceRow(key, rows.get(key));
    const numbers = await issuedNumbers(client, key);
    const next = effectiveNext(row, year);
    const matcher = patternMatcher(row.pattern, year);
    views.push({
      key,
      label: row.label,
      use: SEQUENCE_USE[key],
      pattern: row.pattern,
      nextValue: next,
      yearlyReset: row.yearlyReset,
      nextNumber: renderNumber(row.pattern, next, year),
      lastIssued: highestIssued(numbers, row.pattern, year)?.number ?? null,
      issuedCount: NUMBER_SPACE[key] === "invoice" ? numbers.filter((n) => matcher(n) !== null).length : numbers.length,
    });
  }
  return views;
}

export interface SequenceInput {
  key: SequenceKey;
  pattern: string;
  nextValue: number;
  yearlyReset: boolean;
}

export interface SequenceCheck {
  next: string;
  following: string;
  /** Erste Nummer nach dem Jahreswechsel; null ohne jährlichen Neubeginn. */
  nextYear: string | null;
  problems: { field: "pattern" | "nextValue" | "yearlyReset"; message: string }[];
}

/**
 * Prüft eine geplante Änderung, ohne etwas zu speichern: Die Vorschau zeigt die nächsten Nummern,
 * `problems` nennt alles, was zu einer doppelten Nummer führen könnte.
 */
export async function checkSequence(client: Db, input: SequenceInput, year: number): Promise<SequenceCheck> {
  const problems: SequenceCheck["problems"] = [];
  const pattern = input.pattern.trim();
  const patternError = validatePattern(pattern);
  if (patternError) {
    return { next: "–", following: "–", nextYear: null, problems: [{ field: "pattern", message: patternError }] };
  }
  if (/[^\x20-\x7EäöüÄÖÜ]/.test(pattern.replace(/\{JJJJ\}|\{JJ\}|\{0+\}/g, ""))) problems.push({ field: "pattern", message: "Bitte nur Buchstaben, Ziffern und gängige Trennzeichen verwenden." });
  const hasYear = /\{JJJJ\}|\{JJ\}/.test(pattern);
  if (input.yearlyReset && !hasYear) {
    problems.push({ field: "yearlyReset", message: "Mit jährlichem Neubeginn muss das Muster das Jahr enthalten ({JJJJ} oder {JJ}). Sonst würde sich im neuen Jahr eine Nummer wiederholen." });
  }
  if (!Number.isInteger(input.nextValue) || input.nextValue < 1 || input.nextValue > 9999999) {
    problems.push({ field: "nextValue", message: "Die nächste Nummer ist eine ganze Zahl zwischen 1 und 9.999.999." });
    return { next: "–", following: "–", nextYear: null, problems };
  }
  const next = renderNumber(pattern, input.nextValue, year);
  const numbers = await issuedNumbers(client, input.key);
  const highest = highestIssued(numbers, pattern, year);
  if (highest && input.nextValue <= highest.value) {
    problems.push({
      field: "nextValue",
      message: `${next} ${numbers.includes(next) ? "ist bereits vergeben" : "läge hinter bereits vergebenen Nummern"}. Mit diesem Muster ist ${highest.number} die höchste vergebene Nummer – die nächste Nummer muss mindestens ${highest.value + 1} sein.`,
    });
  }
  // Nummernkreise mit gemeinsamem Nummernraum (Rechnungen und Korrekturen) dürfen nicht dieselben Nummern erzeugen.
  const others = (await client.numberSequence.findMany()).filter((r) => r.key !== input.key && NUMBER_SPACE[r.key as SequenceKey] === NUMBER_SPACE[input.key]);
  for (const key of SEQUENCE_ORDER) {
    if (key === input.key || NUMBER_SPACE[key] !== NUMBER_SPACE[input.key]) continue;
    const other = sequenceRow(key, others.find((r) => r.key === key));
    const sameShape = other.pattern.replace(/\{0+\}/g, "{#}") === pattern.replace(/\{0+\}/g, "{#}");
    if (sameShape || patternMatcher(other.pattern, year)(next) !== null) {
      problems.push({ field: "pattern", message: `Dieses Muster würde dieselben Nummern erzeugen wie der Nummernkreis „${other.label}“ (${other.pattern}). Beide stehen auf Belegen derselben Art und müssen sich unterscheiden.` });
    }
  }
  return {
    next,
    following: renderNumber(pattern, input.nextValue + 1, year),
    nextYear: input.yearlyReset ? renderNumber(pattern, 1, year + 1) : null,
    problems,
  };
}

/**
 * Ändert Muster, nächste Nummer oder jährlichen Neubeginn eines Nummernkreises. Die Zeile wird
 * gesperrt – eine gleichzeitige Nummernvergabe wartet und erhält danach eine Nummer nach neuem Stand.
 */
export async function updateSequence(input: SequenceInput & { expected?: { pattern: string; nextValue: number } | null }, actor: SettingsActor, now: Date = new Date()) {
  const defaults = SEQUENCE_DEFAULTS[input.key];
  if (!defaults) throw new ActionError("Dieser Nummernkreis ist nicht bekannt.");
  const pattern = input.pattern.trim();
  return db.$transaction(async (tx) => {
    const year = await sequenceYear(tx, now);
    await tx.$executeRaw`
      INSERT INTO "NumberSequence" ("key", "label", "pattern", "nextValue", "yearlyReset", "currentYear")
      VALUES (${input.key}, ${defaults.label}, ${defaults.pattern}, 1, ${defaults.yearlyReset}, ${year})
      ON CONFLICT ("key") DO NOTHING`;
    await tx.$queryRaw`SELECT "key" FROM "NumberSequence" WHERE "key" = ${input.key} FOR UPDATE`;
    const stored = await tx.numberSequence.findUniqueOrThrow({ where: { key: input.key } });
    const current = sequenceRow(input.key, stored);
    const currentNext = effectiveNext(current, year);
    if (input.expected && (input.expected.pattern !== current.pattern || input.expected.nextValue !== currentNext)) {
      throw new ConflictError(`Inzwischen wurde in diesem Nummernkreis eine Nummer vergeben oder das Muster geändert. Die nächste Nummer ist jetzt ${renderNumber(current.pattern, currentNext, year)}. Bitte laden Sie die Seite neu.`);
    }
    const check = await checkSequence(tx, { ...input, pattern }, year);
    if (check.problems.length) {
      const fields: Record<string, string> = {};
      for (const problem of check.problems) fields[problem.field] ??= problem.message;
      throw new ActionError(check.problems[0].message, fields);
    }
    const before: Record<string, unknown> = {};
    const after: Record<string, unknown> = {};
    if (pattern !== current.pattern) {
      before.pattern = current.pattern;
      after.pattern = pattern;
    }
    if (input.nextValue !== currentNext) {
      before.nextValue = currentNext;
      after.nextValue = input.nextValue;
    }
    if (input.yearlyReset !== current.yearlyReset) {
      before.yearlyReset = current.yearlyReset;
      after.yearlyReset = input.yearlyReset;
    }
    if (Object.keys(after).length === 0) return { changed: false as const, next: check.next };
    before.nextNumber = renderNumber(current.pattern, currentNext, year);
    after.nextNumber = check.next;
    await tx.numberSequence.update({ where: { key: input.key }, data: { pattern, nextValue: input.nextValue, yearlyReset: input.yearlyReset, currentYear: year } });
    await audit(
      { actorUserId: actor.userId, actorLabel: actor.label, action: "sequence.updated", entityType: "NumberSequence", entityId: input.key, summary: `Nummernkreis „${current.label}“ geändert: nächste Nummer ${check.next}`, before, after },
      tx,
    );
    return { changed: true as const, next: check.next };
  });
}

// ───────────────────────── Arbeitszeiten, Ruhezeiten, Feiertage ─────────────────────────

const describeDay = (day: { from: string; to: string } | null) => (day ? `${day.from}–${day.to} Uhr` : "arbeitsfrei");

/** Arbeitstage und -zeiten der Agentur. Wirken auf die Auslastung und – je nach Ruhezeit – auf Versandzeiten. */
export async function saveWorkingHours(input: { days: Record<string, { from: string; to: string } | null>; expected?: string | null }, actor: SettingsActor): Promise<{ changed: boolean }> {
  const days = {} as WorkingHours["days"];
  const errors: Record<string, string> = {};
  for (const key of WEEKDAY_KEYS) {
    const raw = input.days[key] ?? null;
    if (!raw) {
      days[key] = null;
      continue;
    }
    const from = normalizeTime(raw.from);
    const to = normalizeTime(raw.to);
    if (!from) errors[`${key}From`] = "Bitte eine Uhrzeit wie 09:00 angeben.";
    if (!to) errors[`${key}To`] = "Bitte eine Uhrzeit wie 17:30 angeben.";
    if (from && to && from >= to) errors[`${key}To`] = `${WEEKDAY_LABELS[key]}: Das Ende muss nach dem Beginn liegen.`;
    if (from && to) days[key] = { from, to };
  }
  if (Object.keys(errors).length) throw new ActionError("Bitte prüfen Sie die markierten Uhrzeiten.", errors);
  if (WEEKDAY_KEYS.every((key) => !days[key])) throw new ActionError("Mindestens ein Wochentag muss ein Arbeitstag sein.");
  return db.$transaction(async (tx) => {
    const agency = await lockAgency(tx);
    if (input.expected !== undefined && input.expected !== null && input.expected !== JSON.stringify(agency.workingHours.days)) throw new ConflictError();
    const before: Record<string, string> = {};
    const after: Record<string, string> = {};
    for (const key of WEEKDAY_KEYS) {
      const old = describeDay(agency.workingHours.days[key] ?? null);
      const next = describeDay(days[key]);
      if (old !== next) {
        before[key] = old;
        after[key] = next;
      }
    }
    if (Object.keys(after).length === 0) return { changed: false };
    await tx.agencySettings.update({ where: { id: "agency" }, data: { workingHours: { days } } });
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "agency.working_hours", entityType: "AgencySettings", entityId: "agency", summary: "Arbeitszeiten geändert", before, after }, tx);
    return { changed: true };
  });
}

export type QuietMode = "CUSTOM" | "WORKING_HOURS";

/** Ruhezeiten für automatische Erinnerungen an Kunden. */
export async function saveQuietHours(input: { mode: QuietMode; from: string; to: string; weekends: boolean; holidays: boolean; expected?: string | null }, actor: SettingsActor): Promise<{ changed: boolean }> {
  return db.$transaction(async (tx) => {
    const agency = await lockAgency(tx);
    if (input.expected !== undefined && input.expected !== null && input.expected !== JSON.stringify(agency.quietHours)) throw new ConflictError();
    const current = agency.quietHours;
    // Bei „nur während der Arbeitszeit“ bleiben die bisherigen Uhrzeiten für einen späteren Wechsel erhalten.
    const from = input.mode === "CUSTOM" ? normalizeTime(input.from) : current.from;
    const to = input.mode === "CUSTOM" ? normalizeTime(input.to) : current.to;
    const errors: Record<string, string> = {};
    if (!from) errors.from = "Bitte eine Uhrzeit wie 18:00 angeben.";
    if (!to) errors.to = "Bitte eine Uhrzeit wie 08:00 angeben.";
    if (from && to && from === to) errors.to = "Beginn und Ende der Ruhezeit dürfen nicht gleich sein.";
    if (Object.keys(errors).length || !from || !to) throw new ActionError("Bitte prüfen Sie die markierten Uhrzeiten.", errors);
    const next: QuietHours = { ...current, mode: input.mode, from, to, weekends: input.mode === "WORKING_HOURS" ? true : input.weekends, holidays: input.holidays };
    const describe = (q: QuietHours) => ({
      mode: q.mode === "WORKING_HOURS" ? "nur während der Arbeitszeit" : `Ruhezeit ${q.from}–${q.to} Uhr`,
      weekends: q.weekends || q.mode === "WORKING_HOURS" ? "kein Versand an arbeitsfreien Tagen" : "Versand auch an arbeitsfreien Tagen",
      holidays: q.holidays ? "kein Versand an Feiertagen" : "Versand auch an Feiertagen",
    });
    const old = describe(current);
    const neu = describe(next);
    const before: Record<string, string> = {};
    const after: Record<string, string> = {};
    for (const key of ["mode", "weekends", "holidays"] as const) {
      if (old[key] !== neu[key]) {
        before[`quiet.${key}`] = old[key];
        after[`quiet.${key}`] = neu[key];
      }
    }
    if (Object.keys(after).length === 0) return { changed: false };
    await tx.agencySettings.update({ where: { id: "agency" }, data: { quietHours: next as unknown as Prisma.InputJsonValue } });
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "agency.quiet_hours", entityType: "AgencySettings", entityId: "agency", summary: "Ruhezeiten für Erinnerungen geändert", before, after }, tx);
    return { changed: true };
  });
}

/** Wie viele Tage der Link einer neuen Einladung gilt (1 bis 90). Offene Einladungen behalten ihr Ablaufdatum. */
export async function saveInvitationDays(input: { days: number }, actor: SettingsActor): Promise<{ changed: boolean }> {
  if (!Number.isInteger(input.days) || input.days < 1 || input.days > 90) throw new ActionError("Möglich sind 1 bis 90 Tage.", { days: "Bitte 1 bis 90 Tage angeben." });
  return db.$transaction(async (tx) => {
    const agency = await lockAgency(tx);
    if (agency.security.invitationDays === input.days) return { changed: false };
    const row = await tx.agencySettings.findUniqueOrThrow({ where: { id: "agency" }, select: { retention: true } });
    const retention = row.retention && typeof row.retention === "object" && !Array.isArray(row.retention) ? (row.retention as Record<string, unknown>) : {};
    const security = retention.security && typeof retention.security === "object" && !Array.isArray(retention.security) ? (retention.security as Record<string, unknown>) : {};
    await tx.agencySettings.update({ where: { id: "agency" }, data: { retention: { ...retention, security: { ...security, invitationDays: input.days } } as Prisma.InputJsonValue } });
    await audit(
      { actorUserId: actor.userId, actorLabel: actor.label, action: "agency.invitation_days", entityType: "AgencySettings", entityId: "agency", summary: `Gültigkeit neuer Einladungen geändert: ${input.days} ${input.days === 1 ? "Tag" : "Tage"}`, before: { invitationDays: agency.security.invitationDays }, after: { invitationDays: input.days } },
      tx,
    );
    return { changed: true };
  });
}

/** Ostersonntag eines Jahres (gregorianischer Kalender). */
export function easterSunday(year: number): Date {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const dayOfMonth = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(Date.UTC(year, month - 1, dayOfMonth));
}

const MOVABLE_OFFSETS = new Set([-48, -47, -46, -3, -2, 0, 1, 39, 49, 50, 60]);
const MOVABLE_NAMES = /oster|karfreitag|himmelfahrt|pfingst|fronleichnam|rosenmontag|fastnacht|fasching|aschermittwoch|gründonnerstag/i;

/** Überträgt einen Feiertag in ein anderes Jahr; bewegliche Feiertage werden neu berechnet. */
export function holidayInYear(date: Date, name: string, toYear: number): { date: Date; movable: boolean } | null {
  if (/bu(ß|ss)[- ]?und[- ]?bettag|bußtag/i.test(name)) {
    let wednesday = new Date(Date.UTC(toYear, 10, 22));
    while (wednesday.getUTCDay() !== 3) wednesday = addDays(wednesday, -1);
    return { date: wednesday, movable: true };
  }
  const offset = daysBetween(easterSunday(date.getUTCFullYear()), date);
  if (MOVABLE_OFFSETS.has(offset) && MOVABLE_NAMES.test(name)) return { date: addDays(easterSunday(toYear), offset), movable: true };
  const target = new Date(Date.UTC(toYear, date.getUTCMonth(), date.getUTCDate()));
  // 29. Februar gibt es im Zieljahr nicht.
  if (target.getUTCMonth() !== date.getUTCMonth()) return null;
  return { date: target, movable: false };
}

export interface HolidayCopyRow {
  name: string;
  date: Date;
  movable: boolean;
  /** Im Zieljahr ist an diesem Tag bereits ein Feiertag eingetragen. */
  existing: string | null;
}

const yearRange = (year: number) => ({ gte: new Date(Date.UTC(year, 0, 1)), lte: new Date(Date.UTC(year, 11, 31)) });

function assertYear(year: number): void {
  if (!Number.isInteger(year) || year < 2000 || year > 2100) throw new ActionError("Bitte ein Jahr zwischen 2000 und 2100 angeben.");
}

export async function listHolidays(year: number, client: Db = db) {
  return client.holiday.findMany({ where: { date: yearRange(year) }, orderBy: { date: "asc" } });
}

/** Zeigt, welche Feiertage beim Kopieren eines Jahres entstehen würden – ohne etwas anzulegen. */
export async function previewHolidayCopy(input: { fromYear: number; toYear: number }, client: Db = db): Promise<HolidayCopyRow[]> {
  assertYear(input.fromYear);
  assertYear(input.toYear);
  if (input.fromYear === input.toYear) throw new ActionError("Quelle und Ziel müssen verschiedene Jahre sein.");
  const [source, target] = await Promise.all([listHolidays(input.fromYear, client), listHolidays(input.toYear, client)]);
  const existing = new Map(target.map((h) => [isoDay(h.date), h.name]));
  const rows: HolidayCopyRow[] = [];
  for (const holiday of source) {
    const moved = holidayInYear(holiday.date, holiday.name, input.toYear);
    if (!moved) continue;
    rows.push({ name: holiday.name, date: moved.date, movable: moved.movable, existing: existing.get(isoDay(moved.date)) ?? null });
  }
  return rows.sort((a, b) => a.date.getTime() - b.date.getTime());
}

/** Kopiert die Feiertage eines Jahres. Bereits eingetragene Tage bleiben, wie sie sind. */
export async function copyHolidays(input: { fromYear: number; toYear: number }, actor: SettingsActor): Promise<{ created: number; skipped: number }> {
  return db.$transaction(async (tx) => {
    const rows = await previewHolidayCopy(input, tx);
    if (rows.length === 0) throw new ActionError(`Für ${input.fromYear} sind keine Feiertage eingetragen.`);
    const fresh = rows.filter((r) => !r.existing);
    if (fresh.length) await tx.holiday.createMany({ data: fresh.map((r) => ({ date: r.date, name: r.name })), skipDuplicates: true });
    if (fresh.length) {
      await audit(
        {
          actorUserId: actor.userId,
          actorLabel: actor.label,
          action: "holiday.copied",
          entityType: "Holiday",
          entityId: String(input.toYear),
          summary: `${fresh.length} ${fresh.length === 1 ? "Feiertag" : "Feiertage"} von ${input.fromYear} nach ${input.toYear} übernommen`,
          after: { holidays: fresh.map((r) => `${formatDay(r.date)} ${r.name}`) },
        },
        tx,
      );
    }
    return { created: fresh.length, skipped: rows.length - fresh.length };
  });
}

export async function addHoliday(input: { date: Date; name: string }, actor: SettingsActor) {
  const name = input.name.trim();
  if (!name) throw new ActionError("Bitte eine Bezeichnung angeben.", { name: "Bitte eine Bezeichnung angeben." });
  if (name.length > 80) throw new ActionError("Die Bezeichnung ist zu lang.", { name: "Höchstens 80 Zeichen." });
  assertYear(input.date.getUTCFullYear());
  return db.$transaction(async (tx) => {
    const existing = await tx.holiday.findUnique({ where: { date: input.date } });
    if (existing) throw new ActionError(`Für den ${formatDay(input.date)} ist bereits „${existing.name}“ eingetragen.`, { date: "An diesem Tag ist bereits ein Feiertag eingetragen." });
    const holiday = await tx.holiday.create({ data: { date: input.date, name } });
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "holiday.added", entityType: "Holiday", entityId: holiday.id, summary: `Feiertag eingetragen: ${name} am ${formatDay(input.date)}`, after: { date: isoDay(input.date), name } }, tx);
    return holiday;
  });
}

export async function removeHoliday(input: { id: string }, actor: SettingsActor): Promise<void> {
  await db.$transaction(async (tx) => {
    const holiday = await tx.holiday.findUnique({ where: { id: input.id } });
    if (!holiday) return; // bereits entfernt
    await tx.holiday.delete({ where: { id: holiday.id } });
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "holiday.removed", entityType: "Holiday", entityId: holiday.id, summary: `Feiertag entfernt: ${holiday.name} am ${formatDay(holiday.date)}`, before: { date: isoDay(holiday.date), name: holiday.name } }, tx);
  });
}

// ───────────────────────── Testpostfach und Postausgang ─────────────────────────

export interface MailReadiness {
  /** true: Es wird nichts versendet; Nachrichten landen im Testpostfach. */
  testMode: boolean;
  /** Betriebsart der Installation (Umgebung): live oder Test. */
  appLive: boolean;
  /** In den Einstellungen ist echter Versand eingeschaltet. */
  mailLive: boolean;
  smtp: { serverSet: boolean; userSet: boolean; passwordSet: boolean; status: string; lastSuccessAt: Date | null; lastErrorAt: Date | null };
  senderSet: boolean;
  /** Was für echten Versand noch fehlt – in der Reihenfolge, in der es zu erledigen ist. */
  missing: string[];
}

/** Stand des E-Mail-Versands – ohne Werte von Zugangsdaten. */
export async function mailReadiness(client: Db = db): Promise<MailReadiness> {
  const [agency, integration] = await Promise.all([loadAgency(client), client.integration.findUnique({ where: { key: "SMTP" } })]);
  const config = (integration?.config ?? {}) as { host?: string; user?: string };
  const appLive = (process.env.APP_MODE ?? "test") === "live";
  const mailLive = agency.mailMode === "LIVE";
  const smtp = {
    serverSet: !!config.host,
    userSet: !!config.user,
    passwordSet: !!integration?.secretsEnc,
    status: integration?.status ?? "NOT_CONFIGURED",
    lastSuccessAt: integration?.lastSuccessAt ?? null,
    lastErrorAt: integration?.lastErrorAt ?? null,
  };
  const senderSet = !!agency.emailFromAddress && !agency.emailFromAddress.endsWith(".example");
  const missing: string[] = [];
  if (!smtp.serverSet) missing.push("Ein SMTP-Server ist nicht hinterlegt (Einstellungen → Integrationen → E-Mail-Versand).");
  else if (!smtp.passwordSet) missing.push("Für den SMTP-Server ist kein Passwort hinterlegt.");
  else if (smtp.status === "ERROR") missing.push("Die letzte Verbindung zum SMTP-Server ist fehlgeschlagen. Bitte prüfen Sie die Zugangsdaten unter Integrationen.");
  if (!senderSet) missing.push("Die Absenderadresse ist noch eine Beispieladresse (Stammdaten und Dokumente → E-Mail-Absender).");
  if (!mailLive) missing.push("Der echte Versand ist in den Einstellungen nicht eingeschaltet (Integrationen → E-Mail-Versand).");
  if (!appLive) missing.push("Die Installation läuft im Testbetrieb. Für den Produktivbetrieb setzt der Betreiber APP_MODE=live.");
  return { testMode: agency.testMode, appLive, mailLive, smtp, senderSet, missing };
}

const unrestricted = (where: object) => Object.keys(where).length === 0;

/** Vorlagen, deren Nachrichten zur laufenden Auftragsarbeit gehören und keine Beträge nennen. */
const WORK_MAIL_PREFIXES = ["material.", "briefing.", "approval.", "query.", "order.", "contingent."];

/**
 * Welche Nachrichten des Postausgangs jemand lesen darf. Wer Agentur oder Integrationen verwaltet,
 * sieht alles. Alle anderen sehen nur Nachrichten zu Aufträgen und Kunden, auf die sie zugreifen
 * dürfen – Angebote nur mit Vertriebsrecht, Rechnungen und Nachträge nur mit Finanzrecht,
 * Einladungen (sie enthalten den Zugangslink) nur mit dem Recht, selbst einzuladen.
 */
export async function outboxScope(user: SessionUser): Promise<Prisma.OutboxMessageWhereInput> {
  if (hasPermission(user, "settings.agency") || hasPermission(user, "settings.integrations")) return {};
  const orderWhere = orderScope(user);
  const companyWhere = companyScope(user);
  const seesCompanies = hasPermission(user, "customers.view");
  const [orders, companies] = await Promise.all([
    unrestricted(orderWhere) ? null : db.order.findMany({ where: orderWhere, select: { id: true } }),
    !seesCompanies || unrestricted(companyWhere) ? null : db.company.findMany({ where: companyWhere, select: { id: true } }),
  ]);
  const relation: Prisma.OutboxMessageWhereInput[] = [orders ? { orderId: { in: orders.map((o) => o.id) } } : { orderId: { not: null } }];
  if (seesCompanies) relation.push(companies ? { orderId: null, companyId: { in: companies.map((c) => c.id) } } : { orderId: null, companyId: { not: null } });
  const prefixes = [...WORK_MAIL_PREFIXES];
  if (hasPermission(user, "sales.view")) prefixes.push("quote.");
  if (hasPermission(user, "finance.view")) prefixes.push("invoice.", "payment.", "reminder.", "change.");
  const kinds: Prisma.OutboxMessageWhereInput[] = prefixes.map((prefix) => ({ templateKey: { startsWith: prefix } }));
  if (hasPermission(user, "customers.manage")) kinds.push({ templateKey: "invitation.portal" });
  const allowed: Prisma.OutboxMessageWhereInput[] = [{ AND: [{ OR: relation }, { OR: kinds }] }];
  if (hasPermission(user, "settings.users")) allowed.push({ templateKey: "invitation.staff" });
  return { OR: allowed };
}

/**
 * Stellt eine Nachricht erneut zu. Es wird ausschließlich die E-Mail wiederholt – der Vorgang,
 * aus dem sie stammt (Rechnung, Freigabe, Einladung …), wird nicht noch einmal ausgelöst.
 */
export async function redeliverMessage(input: { id: string }, user: SessionUser): Promise<{ status: "requeued" | "copied"; id: string }> {
  const scope = await outboxScope(user);
  return db.$transaction(async (tx) => {
    const message = await tx.outboxMessage.findFirst({ where: { AND: [scope, { id: input.id }] } });
    if (!message) throw new ActionError("Die Nachricht wurde nicht gefunden.");
    const agency = await loadAgency(tx);
    if (agency.testMode) throw new ActionError("Im Testbetrieb wird nichts zugestellt. Die Nachricht bleibt im Testpostfach.");
    if (message.status === "QUEUED" || message.status === "SENDING") throw new ActionError("Diese Nachricht wartet bereits auf den Versand.");
    let target = message.id;
    let status: "requeued" | "copied" = "requeued";
    if (message.status === "FAILED") {
      // Der fehlgeschlagene Versuch wird wiederholt; die Zeile bleibt dieselbe.
      const claimed = await tx.outboxMessage.updateMany({ where: { id: message.id, status: "FAILED" }, data: { status: "QUEUED", mode: "LIVE", attempts: 0, scheduledFor: null, lastError: null } });
      if (claimed.count === 0) throw new ActionError("Diese Nachricht wartet bereits auf den Versand.");
    } else {
      // Zurückgehaltene oder bereits versendete Nachricht: Eine Kopie geht in den Versand, das Original bleibt als Beleg stehen.
      const copy = await tx.outboxMessage.create({
        data: {
          toEmail: message.toEmail,
          toName: message.toName,
          subject: message.subject,
          bodyText: message.bodyText,
          templateKey: message.templateKey,
          relatedType: message.relatedType,
          relatedId: message.relatedId,
          companyId: message.companyId,
          orderId: message.orderId,
          createdById: user.id,
          mode: "LIVE",
          status: "QUEUED",
        },
      });
      target = copy.id;
      status = "copied";
    }
    await audit(
      {
        actorUserId: user.id,
        actorLabel: user.name,
        action: "mail.redelivered",
        entityType: "OutboxMessage",
        entityId: target,
        summary: `E-Mail „${message.subject}“ an ${message.toEmail} erneut in den Versand gegeben`,
        companyId: message.companyId,
        orderId: message.orderId,
        after: { original: message.id, to: message.toEmail },
      },
      tx,
    );
    return { status, id: target };
  });
}

export const WEEKDAYS: { key: WeekdayKey; label: string }[] = WEEKDAY_KEYS.map((key) => ({ key, label: WEEKDAY_LABELS[key] }));
