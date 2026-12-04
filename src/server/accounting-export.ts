import "server-only";
import { strToU8, zipSync, type Zippable } from "fflate";
import { audit } from "@/lib/audit";
import { daysBetween, formatDay, formatInstant, isoDay } from "@/lib/dates";
import { db, type Db } from "@/lib/db";
import { ActionError } from "@/lib/errors";
import { INVOICE_STATUS, INVOICE_TYPE } from "@/lib/labels";
import { readStoredFile, storeFile, storedFileExists } from "@/lib/storage";
import { openCents } from "@/server/billing";
import type { InvoiceSnapshot } from "@/server/documents/types";
import { isWellFormed, validateEInvoice, XRECHNUNG_CUSTOMIZATION } from "@/server/documents/xrechnung";
import type { Prisma } from "@/generated/prisma/client";

// Buchhaltungsexport.
//
// Ein Export fasst einen Zeitraum zusammen: ausgestellte Belege (nach Belegdatum) mit Positionen
// und Steueraufschlüsselung, Zahlungseingänge (nach Eingangsdatum) mit ihren Zuordnungen und
// Ausgaben (nach Belegdatum) – als CSV-Dateien, dazu die ausgestellten PDFs, die XRechnungen und
// die Eingangsbelege. Alles liegt in einer ZIP-Datei im privaten Dateispeicher, abrufbar nur für
// die Person, die exportiert hat; jeder Export steht im Protokoll.
//
// Die Zahlen stammen unverändert aus den eingefrorenen Belegen. Vor dem Export prüft
// `checkDocuments` jeden Beleg: PDF vorhanden, Summen stimmig, E-Rechnung wohlgeformt und mit
// denselben Beträgen. Format und geprüfte Fälle: docs/buchhaltung.md.

export interface ExportActor {
  userId: string | null;
  label: string;
}

/** Zugriffsfilter der exportierenden Person. */
export interface ExportFilters {
  invoices?: Prisma.InvoiceWhereInput;
  payments?: Prisma.PaymentWhereInput;
  expenses?: Prisma.ExpenseWhereInput;
}

export interface ExportPeriod {
  from: Date;
  to: Date;
}

/** Längster Zeitraum eines einzelnen Exports in Tagen. */
export const EXPORT_MAX_DAYS = 366;
const MAX_DOCUMENTS = 1500;

export interface ExportSummary {
  from: string;
  to: string;
  invoices: { count: number; netCents: number; taxCents: number; grossCents: number };
  payments: { count: number; amountCents: number; allocatedCents: number; unallocatedCents: number };
  allocations: { count: number; amountCents: number };
  expenses: { count: number; netCents: number; taxCents: number; grossCents: number };
  /** Beigelegte Dateien; `missing` nennt Belege, deren Datei im Speicher fehlt. */
  documents: { pdf: number; xml: number; receipts: number; missing: string[] };
  checks: { ok: number; notes: number; failed: number };
}

export interface ExportCheck {
  invoiceId: string;
  number: string;
  type: string;
  issueDate: Date | null;
  grossCents: number;
  pdf: "OK" | "MISSING";
  /** NONE: Für diesen Beleg wurde keine E-Rechnung erzeugt. */
  xml: "OK" | "NONE" | "MISSING" | "INVALID";
  /** Fehler: Der Beleg sollte so nicht an die Buchhaltung gehen. */
  issues: string[];
  /** Hinweise, z. B. warum es keine E-Rechnung gibt. */
  notes: string[];
}

// ── CSV ────────────────────────────────────────────────────────────────────

type Cell = string | number | null | undefined | { raw: string };

/** Betrag in Euro mit Dezimalkomma und ohne Tausenderpunkt (z. B. -1234,50). */
export function csvMoney(cents: number): { raw: string } {
  const abs = Math.abs(cents);
  return { raw: `${cents < 0 ? "-" : ""}${Math.floor(abs / 100)},${String(abs % 100).padStart(2, "0")}` };
}

const csvDay = (date: Date | null | undefined): string => (date ? formatDay(date) : "");
const csvPercent = (bp: number): { raw: string } => ({ raw: (bp / 100).toFixed(2).replace(".", ",").replace(/,00$/, "") });

function csvCell(cell: Cell): string {
  if (cell === null || cell === undefined) return "";
  if (typeof cell === "number") return String(cell);
  if (typeof cell === "object") return cell.raw;
  // Schutz vor Formeln: Tabellenprogramme führen Zellen aus, die mit =, +, -, @ beginnen.
  let text = cell.replace(/\r\n?/g, "\n");
  if (/^[=+\-@\t]/.test(text)) text = `'${text}`;
  return /[";\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** CSV mit Semikolon, Zeilenende CRLF und UTF-8-Kennung – öffnet sich in Excel und LibreOffice korrekt. */
export function toCsv(header: string[], rows: Cell[][]): string {
  return "﻿" + [header, ...rows].map((row) => row.map(csvCell).join(";")).join("\r\n") + "\r\n";
}

const safeName = (text: string, max = 60) =>
  text
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/ß/g, "ss")
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, max) || "Beleg";

// ── Daten ──────────────────────────────────────────────────────────────────

async function collect(client: Db, period: ExportPeriod, filters: ExportFilters) {
  const range = { gte: period.from, lte: period.to };
  const [invoices, payments, expenses] = await Promise.all([
    client.invoice.findMany({
      where: { AND: [filters.invoices ?? {}, { status: { not: "DRAFT" }, issueDate: range }] },
      orderBy: [{ issueDate: "asc" }, { number: "asc" }],
      include: { company: { select: { number: true, name: true, vatId: true } }, order: { select: { number: true } }, lines: { orderBy: { sortOrder: "asc" } } },
    }),
    client.payment.findMany({
      where: { AND: [filters.payments ?? {}, { receivedOn: range }] },
      orderBy: [{ receivedOn: "asc" }, { createdAt: "asc" }],
      include: { company: { select: { number: true, name: true } }, allocations: { orderBy: { createdAt: "asc" } } },
    }),
    client.expense.findMany({
      where: { AND: [filters.expenses ?? {}, { date: range }] },
      orderBy: [{ date: "asc" }, { createdAt: "asc" }],
      include: { order: { select: { number: true } }, company: { select: { number: true, name: true } } },
    }),
  ]);
  const referenced = [...new Set([...invoices.map((i) => i.relatedInvoiceId), ...payments.flatMap((p) => p.allocations.map((a) => a.invoiceId))].filter((id): id is string => !!id))];
  const fileIds = [...new Set([...invoices.flatMap((i) => [i.pdfFileId, i.xmlFileId]), ...expenses.map((e) => e.receiptFileId)].filter((id): id is string => !!id))];
  const [numbers, files] = await Promise.all([
    // Nummern fremder Belege erscheinen nur, wenn die exportierende Person sie sehen darf.
    referenced.length ? client.invoice.findMany({ where: { AND: [filters.invoices ?? {}, { id: { in: referenced } }] }, select: { id: true, number: true } }) : [],
    fileIds.length ? client.fileAsset.findMany({ where: { id: { in: fileIds }, deletedAt: null }, select: { id: true, storageKey: true, originalName: true, mimeType: true } }) : [],
  ]);
  return { invoices, payments, expenses, numberOf: new Map(numbers.map((n) => [n.id, n.number])), fileOf: new Map(files.map((f) => [f.id, f])) };
}

type Collected = Awaited<ReturnType<typeof collect>>;
type ExportInvoice = Collected["invoices"][number];

const figuresOf = (invoice: { snapshot: unknown }) => (invoice.snapshot as InvoiceSnapshot | null)?.figures ?? null;

function summarize(data: Collected, period: ExportPeriod): ExportSummary {
  const allocations = data.payments.flatMap((p) => p.allocations);
  const amount = data.payments.reduce((sum, p) => sum + p.amountCents, 0);
  const allocated = allocations.reduce((sum, a) => sum + a.amountCents, 0);
  const net = data.expenses.reduce((sum, e) => sum + e.netCents, 0);
  const tax = data.expenses.reduce((sum, e) => sum + e.taxCents, 0);
  return {
    from: isoDay(period.from),
    to: isoDay(period.to),
    invoices: { count: data.invoices.length, netCents: data.invoices.reduce((sum, i) => sum + i.netCents, 0), taxCents: data.invoices.reduce((sum, i) => sum + i.taxCents, 0), grossCents: data.invoices.reduce((sum, i) => sum + i.grossCents, 0) },
    payments: { count: data.payments.length, amountCents: amount, allocatedCents: allocated, unallocatedCents: amount - allocated },
    allocations: { count: allocations.length, amountCents: allocated },
    expenses: { count: data.expenses.length, netCents: net, taxCents: tax, grossCents: net + tax },
    documents: { pdf: 0, xml: 0, receipts: 0, missing: [] },
    checks: { ok: 0, notes: 0, failed: 0 },
  };
}

// ── Prüfung der Belege ─────────────────────────────────────────────────────

const xmlValue = (xml: string, tag: string): string | null => new RegExp(`<${tag}(?:\\s[^>]*)?>([^<]*)</${tag}>`).exec(xml)?.[1]?.trim() ?? null;
const decimal = (cents: number) => (cents / 100).toFixed(2);

/** Prüft die E-Rechnung gegen den eingefrorenen Stand des Belegs. Leere Liste = in Ordnung. */
export function checkXRechnung(xml: string, figures: NonNullable<ReturnType<typeof figuresOf>>): string[] {
  const issues: string[] = [];
  if (!isWellFormed(xml)) return ["Die XML-Datei ist nicht wohlgeformt."];
  if (xmlValue(xml, "cbc:CustomizationID") !== XRECHNUNG_CUSTOMIZATION) issues.push("Die Kennung des Formats XRechnung 3.0 fehlt.");
  if (xmlValue(xml, "cbc:ID") !== figures.number) issues.push("Die Belegnummer in der E-Rechnung weicht ab.");
  if (xmlValue(xml, "cbc:IssueDate") !== figures.issueDate) issues.push("Das Belegdatum in der E-Rechnung weicht ab.");
  if (xmlValue(xml, "cbc:TaxExclusiveAmount") !== decimal(figures.netCents)) issues.push("Der Nettobetrag in der E-Rechnung weicht ab.");
  if (xmlValue(xml, "cbc:TaxInclusiveAmount") !== decimal(figures.grossCents)) issues.push("Der Bruttobetrag in der E-Rechnung weicht ab.");
  if (xmlValue(xml, "cbc:PayableAmount") !== decimal(figures.grossCents)) issues.push("Der Zahlbetrag in der E-Rechnung weicht ab.");
  return issues;
}

async function checkInvoice(invoice: ExportInvoice, fileOf: Collected["fileOf"]): Promise<ExportCheck> {
  const issues: string[] = [];
  const notes: string[] = [];
  const figures = figuresOf(invoice);
  const pdfFile = invoice.pdfFileId ? fileOf.get(invoice.pdfFileId) : undefined;
  const pdf = pdfFile && (await storedFileExists(pdfFile.storageKey)) ? "OK" : "MISSING";
  if (pdf === "MISSING") issues.push("Das ausgestellte PDF fehlt im Dateispeicher.");

  const lineNet = invoice.lines.reduce((sum, l) => sum + l.netCents, 0);
  if (lineNet !== invoice.netCents) issues.push("Die Positionen ergeben nicht den Nettobetrag des Belegs.");
  if (invoice.netCents + invoice.taxCents !== invoice.grossCents) issues.push("Netto und Steuer ergeben nicht den Bruttobetrag.");
  if (!figures) issues.push("Der eingefrorene Stand des Belegs fehlt.");
  else {
    if (figures.netCents !== invoice.netCents || figures.taxCents !== invoice.taxCents || figures.grossCents !== invoice.grossCents) issues.push("Die Summen weichen vom eingefrorenen Stand des Belegs ab.");
    if (figures.taxGroups.reduce((sum, g) => sum + g.taxCents, 0) !== figures.taxCents) issues.push("Die Steueraufschlüsselung ergibt nicht den Steuerbetrag.");
  }

  let xml: ExportCheck["xml"] = "NONE";
  if (invoice.xmlFileId) {
    const xmlFile = fileOf.get(invoice.xmlFileId);
    if (!xmlFile || !(await storedFileExists(xmlFile.storageKey))) {
      xml = "MISSING";
      issues.push("Die E-Rechnung fehlt im Dateispeicher.");
    } else if (figures) {
      const found = checkXRechnung((await readStoredFile(xmlFile.storageKey)).toString("utf8"), figures);
      const rules = validateEInvoice(figures).map((i) => `${i.rule}: ${i.message}`);
      xml = found.length || rules.length ? "INVALID" : "OK";
      issues.push(...found, ...rules);
    }
  } else if (figures) {
    const rules = validateEInvoice(figures);
    if (rules.length) notes.push(`Keine E-Rechnung, weil Angaben fehlen: ${rules.map((i) => i.message).join(" ")}`);
    else notes.push("Keine E-Rechnung – beim Ausstellen war das Format nicht eingeschaltet.");
  }
  return { invoiceId: invoice.id, number: invoice.number ?? "", type: invoice.type, issueDate: invoice.issueDate, grossCents: invoice.grossCents, pdf, xml, issues, notes };
}

/** Summen und Belegprüfung eines Zeitraums – für die Vorschau vor dem Export. */
export async function accountingPreview(client: Db, period: ExportPeriod, filters: ExportFilters = {}): Promise<{ summary: ExportSummary; checks: ExportCheck[] }> {
  const data = await collect(client, period, filters);
  const checks = await Promise.all(data.invoices.map((invoice) => checkInvoice(invoice, data.fileOf)));
  const summary = summarize(data, period);
  summary.checks = { ok: checks.filter((c) => !c.issues.length && !c.notes.length).length, notes: checks.filter((c) => !c.issues.length && c.notes.length).length, failed: checks.filter((c) => c.issues.length).length };
  return { summary, checks };
}

// ── ZIP ────────────────────────────────────────────────────────────────────

export interface BuiltExport {
  zip: Uint8Array;
  /** Namen der Dateien im Archiv. */
  entries: string[];
  summary: ExportSummary;
  checks: ExportCheck[];
}

/** Stellt die Dateien des Exports zusammen. Schreibt nichts. */
export async function buildAccountingExport(client: Db, period: ExportPeriod, filters: ExportFilters = {}, opts: { documents?: boolean; createdBy?: string; now?: Date } = {}): Promise<BuiltExport> {
  const data = await collect(client, period, filters);
  if (data.invoices.length + data.expenses.length > MAX_DOCUMENTS) throw new ActionError("Der Zeitraum enthält zu viele Belege für einen Export. Bitte teilen Sie ihn, zum Beispiel nach Quartalen.", { from: "Zeitraum zu groß." });
  const summary = summarize(data, period);
  const checks = await Promise.all(data.invoices.map((invoice) => checkInvoice(invoice, data.fileOf)));
  summary.checks = { ok: checks.filter((c) => !c.issues.length && !c.notes.length).length, notes: checks.filter((c) => !c.issues.length && c.notes.length).length, failed: checks.filter((c) => c.issues.length).length };
  const withDocuments = opts.documents !== false;
  const archive: Zippable = {};
  const pdfName = new Map<string, string>();
  const xmlName = new Map<string, string>();
  const receiptName = new Map<string, string>();

  if (withDocuments) {
    for (const invoice of data.invoices) {
      const base = safeName(invoice.number ?? invoice.id);
      for (const [fileId, ext, names] of [[invoice.pdfFileId, "pdf", pdfName], [invoice.xmlFileId, "xml", xmlName]] as const) {
        if (!fileId) continue;
        const file = data.fileOf.get(fileId);
        if (!file || !(await storedFileExists(file.storageKey))) {
          summary.documents.missing.push(`${invoice.number ?? "Beleg"} (${ext.toUpperCase()})`);
          continue;
        }
        const name = `belege/${base}.${ext}`;
        archive[name] = [new Uint8Array(await readStoredFile(file.storageKey)), { level: ext === "pdf" ? 0 : 6 }];
        names.set(invoice.id, name);
        if (ext === "pdf") summary.documents.pdf += 1;
        else summary.documents.xml += 1;
      }
    }
    for (const expense of data.expenses) {
      if (!expense.receiptFileId) continue;
      const file = data.fileOf.get(expense.receiptFileId);
      if (!file || !(await storedFileExists(file.storageKey))) {
        summary.documents.missing.push(`Eingangsbeleg ${expense.vendor} vom ${formatDay(expense.date)}`);
        continue;
      }
      const ext = (/\.([A-Za-z0-9]{1,5})$/.exec(file.originalName)?.[1] ?? "bin").toLowerCase();
      const name = `eingangsbelege/${isoDay(expense.date)}_${safeName(expense.vendor, 40)}_${expense.id.slice(-6)}.${ext}`;
      archive[name] = [new Uint8Array(await readStoredFile(file.storageKey)), { level: 0 }];
      receiptName.set(expense.id, name);
      summary.documents.receipts += 1;
    }
  }

  archive["rechnungen.csv"] = strToU8(
    toCsv(
      ["Belegnummer", "Belegart", "Belegdatum", "Fällig am", "Leistung von", "Leistung bis", "Kundennummer", "Kunde", "Rechnungsempfänger", "USt-IdNr.", "Auftrag", "Netto", "Steuer", "Brutto", "Bezahlt", "Gutgeschrieben", "Offen", "Zustand", "Bezug auf Beleg", "PDF", "E-Rechnung"],
      data.invoices.map((i) => {
        const figures = figuresOf(i);
        const address = i.billingAddress as { recipient?: string; vatId?: string | null } | null;
        return [
          i.number,
          INVOICE_TYPE[i.type] ?? i.type,
          csvDay(i.issueDate),
          csvDay(i.dueDate),
          figures?.servicePeriodStart ? csvDay(new Date(`${figures.servicePeriodStart}T00:00:00Z`)) : "",
          figures?.servicePeriodEnd ? csvDay(new Date(`${figures.servicePeriodEnd}T00:00:00Z`)) : "",
          i.company.number,
          i.company.name,
          address?.recipient ?? "",
          address?.vatId ?? i.company.vatId ?? "",
          i.order?.number ?? "",
          csvMoney(i.netCents),
          csvMoney(i.taxCents),
          csvMoney(i.grossCents),
          csvMoney(i.paidCents),
          csvMoney(i.creditedCents),
          csvMoney(openCents(i)),
          INVOICE_STATUS[i.status]?.label ?? i.status,
          i.relatedInvoiceId ? (data.numberOf.get(i.relatedInvoiceId) ?? "") : "",
          pdfName.get(i.id) ?? "",
          xmlName.get(i.id) ?? "",
        ];
      }),
    ),
  );
  archive["rechnungspositionen.csv"] = strToU8(
    toCsv(
      ["Belegnummer", "Position", "Bezeichnung", "Menge", "Einheit", "Einzelpreis", "Rabatt %", "Steuersatz %", "Netto", "Kostenart", "Leistung von", "Leistung bis"],
      data.invoices.flatMap((i) =>
        i.lines.map((l, index) => [
          i.number,
          index + 1,
          l.title,
          { raw: (l.quantityMilli / 1000).toFixed(3).replace(".", ",").replace(/,?0+$/, "") || "0" },
          l.unit,
          csvMoney(l.unitPriceCents),
          csvPercent(l.discountBp),
          csvPercent(l.taxRateBp),
          csvMoney(l.netCents),
          l.costKind === "MEDIA_BUDGET" ? "Werbebudget (durchlaufend)" : l.costKind === "THIRD_PARTY" ? "Fremdleistung" : "Honorar",
          csvDay(l.servicePeriodStart),
          csvDay(l.servicePeriodEnd),
        ]),
      ),
    ),
  );
  archive["steuer.csv"] = strToU8(
    toCsv(
      ["Belegnummer", "Belegdatum", "Steuersatz %", "Netto", "Steuer"],
      data.invoices.flatMap((i) => ((i.taxBreakdown as { taxRateBp: number; netCents: number; taxCents: number }[] | null) ?? []).map((g) => [i.number, csvDay(i.issueDate), csvPercent(g.taxRateBp), csvMoney(g.netCents), csvMoney(g.taxCents)])),
    ),
  );
  archive["zahlungen.csv"] = strToU8(
    toCsv(
      ["Zahlung", "Eingang am", "Betrag", "Zahlungsart", "Zahler", "Verwendungszweck", "Kundennummer", "Kunde", "Zugeordnet", "Nicht zugeordnet", "Herkunft"],
      data.payments.map((p) => {
        const allocated = p.allocations.reduce((sum, a) => sum + a.amountCents, 0);
        return [p.id, csvDay(p.receivedOn), csvMoney(p.amountCents), p.method, p.payerName, p.reference, p.company?.number ?? "", p.company?.name ?? "", csvMoney(allocated), csvMoney(p.amountCents - allocated), p.importBatchId ? "Import" : "Manuell erfasst"];
      }),
    ),
  );
  archive["zuordnungen.csv"] = strToU8(
    toCsv(
      ["Zahlung", "Eingang am", "Belegnummer", "Betrag"],
      data.payments.flatMap((p) => p.allocations.map((a) => [p.id, csvDay(p.receivedOn), data.numberOf.get(a.invoiceId) ?? "nicht einsehbar", csvMoney(a.amountCents)])),
    ),
  );
  archive["ausgaben.csv"] = strToU8(
    toCsv(
      ["Belegdatum", "Lieferant", "Belegnummer des Lieferanten", "Kategorie", "Beschreibung", "Auftrag", "Kundennummer", "Kunde", "Netto", "Steuer", "Brutto", "Bezahlt am", "Weiterberechenbar", "Beleg"],
      data.expenses.map((e) => [csvDay(e.date), e.vendor, e.vendorInvoiceNo ?? "", e.category, e.description, e.order?.number ?? "", e.company?.number ?? "", e.company?.name ?? "", csvMoney(e.netCents), csvMoney(e.taxCents), csvMoney(e.netCents + e.taxCents), csvDay(e.paidOn), e.rebillable ? "ja" : "nein", receiptName.get(e.id) ?? ""]),
    ),
  );
  archive["pruefung.csv"] = strToU8(
    toCsv(
      ["Belegnummer", "Belegart", "PDF", "E-Rechnung", "Ergebnis", "Einzelheiten"],
      checks.map((c) => [
        c.number,
        INVOICE_TYPE[c.type] ?? c.type,
        c.pdf === "OK" ? "vorhanden" : "fehlt",
        c.xml === "OK" ? "gültig" : c.xml === "NONE" ? "nicht erzeugt" : c.xml === "MISSING" ? "fehlt" : "fehlerhaft",
        c.issues.length ? "Fehler" : c.notes.length ? "Hinweis" : "in Ordnung",
        [...c.issues, ...c.notes].join(" | "),
      ]),
    ),
  );

  const euro = (cents: number) => `${csvMoney(cents).raw} EUR`;
  const lines = [
    "Buchhaltungsexport",
    `Zeitraum: ${formatDay(period.from)} bis ${formatDay(period.to)}`,
    `Erstellt: ${formatInstant(opts.now ?? new Date())}${opts.createdBy ? ` von ${opts.createdBy}` : ""}`,
    "",
    `Belege (nach Belegdatum): ${summary.invoices.count} · netto ${euro(summary.invoices.netCents)} · Steuer ${euro(summary.invoices.taxCents)} · brutto ${euro(summary.invoices.grossCents)}`,
    `Zahlungseingänge (nach Eingangsdatum): ${summary.payments.count} · ${euro(summary.payments.amountCents)} · davon zugeordnet ${euro(summary.payments.allocatedCents)}, nicht zugeordnet ${euro(summary.payments.unallocatedCents)}`,
    `Ausgaben (nach Belegdatum): ${summary.expenses.count} · netto ${euro(summary.expenses.netCents)} · Steuer ${euro(summary.expenses.taxCents)} · brutto ${euro(summary.expenses.grossCents)}`,
    `Belegprüfung: ${summary.checks.ok} in Ordnung, ${summary.checks.notes} mit Hinweis, ${summary.checks.failed} mit Fehler (siehe pruefung.csv)`,
    withDocuments ? `Beigelegt: ${summary.documents.pdf} PDF, ${summary.documents.xml} E-Rechnungen (XRechnung 3.0, UBL), ${summary.documents.receipts} Eingangsbelege` : "Ohne Belegdateien exportiert.",
    ...(summary.documents.missing.length ? [`Fehlende Dateien: ${summary.documents.missing.join(", ")}`] : []),
    "",
    "Dateien",
    "rechnungen.csv           je Beleg eine Zeile; stornierte Rechnungen und ihre Stornobelege sind beide enthalten",
    "rechnungspositionen.csv  Positionen der Belege",
    "steuer.csv               Netto und Steuer je Beleg und Steuersatz",
    "zahlungen.csv            Zahlungseingänge",
    "zuordnungen.csv          welcher Zahlungseingang welchen Beleg begleicht (eine Zahlung kann mehrere Belege begleichen)",
    "ausgaben.csv             Eingangsrechnungen und Fremdkosten",
    "pruefung.csv             Ergebnis der Belegprüfung",
    "belege/                  ausgestellte PDF und E-Rechnungen, benannt nach der Belegnummer",
    "eingangsbelege/          Belege der Ausgaben",
    "",
    "Format: Trennzeichen Semikolon, Zeichensatz UTF-8, Beträge in Euro mit Dezimalkomma, Datum TT.MM.JJJJ.",
    "Werbebudget, das Kunden direkt an eine Plattform zahlen, ist kein Agenturumsatz und kommt in diesem Export nicht vor.",
    "",
  ];
  archive["uebersicht.txt"] = strToU8(lines.join("\r\n"));
  return { zip: zipSync(archive, { level: 6 }), entries: Object.keys(archive).sort(), summary, checks };
}

/** Prüft den Zeitraum eines Exports. */
export function assertExportPeriod(period: ExportPeriod) {
  if (period.from > period.to) throw new ActionError("Das Ende des Zeitraums liegt vor dem Anfang.", { to: "Bitte prüfen." });
  if (daysBetween(period.from, period.to) > EXPORT_MAX_DAYS) throw new ActionError("Ein Export umfasst höchstens ein Jahr. Bitte teilen Sie den Zeitraum.", { to: "Höchstens ein Jahr." });
}

/**
 * Erstellt den Export, legt die ZIP-Datei im privaten Speicher ab (nur für die exportierende
 * Person abrufbar) und schreibt den Vorgang ins Protokoll.
 */
export async function createAccountingExport(input: ExportPeriod & { documents?: boolean }, actor: ExportActor, filters: ExportFilters = {}) {
  assertExportPeriod(input);
  const built = await buildAccountingExport(db, input, filters, { documents: input.documents, createdBy: actor.label });
  const { summary } = built;
  if (summary.invoices.count + summary.payments.count + summary.expenses.count === 0) throw new ActionError("Im gewählten Zeitraum gibt es keine Belege, Zahlungen oder Ausgaben.", { from: "Nichts zu exportieren." });
  const file = await storeFile({
    name: `Buchhaltung_${summary.from}_bis_${summary.to}.zip`,
    type: "application/zip",
    buffer: Buffer.from(built.zip),
    category: "EXPORT",
    visibility: "INTERNAL",
    uploadedByUserId: actor.userId,
    uploaderLabel: actor.label,
    note: `Buchhaltungsexport ${formatDay(input.from)} bis ${formatDay(input.to)}`,
    trusted: true,
  });
  await audit({
    actorUserId: actor.userId,
    actorLabel: actor.label,
    action: "export.accounting",
    entityType: "FileAsset",
    entityId: file.id,
    summary: `Buchhaltungsexport ${formatDay(input.from)} bis ${formatDay(input.to)}: ${summary.invoices.count} Belege, ${summary.payments.count} Zahlungen, ${summary.expenses.count} Ausgaben`,
    after: { ...summary, fileId: file.id, sha256: file.sha256, sizeBytes: file.sizeBytes, withDocuments: input.documents !== false, restricted: Object.values(filters).some((f) => f && Object.keys(f).length > 0) },
  });
  return { file, summary, checks: built.checks, entries: built.entries };
}

export interface ExportLogRow {
  id: string;
  createdAt: Date;
  actorUserId: string | null;
  actorLabel: string | null;
  summary: ExportSummary | null;
  fileId: string | null;
  sizeBytes: number | null;
  /** Die Datei liegt noch im Speicher. Abrufen kann sie nur, wer sie erstellt hat. */
  fileAvailable: boolean;
}

/** Protokoll der Buchhaltungsexporte, jüngste zuerst. */
export async function exportLog(client: Db, opts: { skip?: number; take?: number } = {}): Promise<{ total: number; rows: ExportLogRow[] }> {
  const where = { action: "export.accounting" };
  const [total, entries] = await Promise.all([client.auditLog.count({ where }), client.auditLog.findMany({ where, orderBy: { at: "desc" }, skip: opts.skip ?? 0, take: opts.take ?? 20 })]);
  const fileIds = entries.map((e) => e.entityId);
  const files = new Set(fileIds.length ? (await client.fileAsset.findMany({ where: { id: { in: fileIds }, deletedAt: null, category: "EXPORT" }, select: { id: true } })).map((f) => f.id) : []);
  return {
    total,
    rows: entries.map((entry) => {
      const after = entry.after as (ExportSummary & { sizeBytes?: number }) | null;
      return { id: entry.id, createdAt: entry.at, actorUserId: entry.actorUserId, actorLabel: entry.actorLabel, summary: after && after.invoices ? after : null, fileId: entry.entityId, sizeBytes: after?.sizeBytes ?? null, fileAvailable: files.has(entry.entityId) };
    }),
  };
}
