import "server-only";
import { createHash } from "node:crypto";
import { audit } from "@/lib/audit";
import { isoDay, today } from "@/lib/dates";
import { db, type Db } from "@/lib/db";
import { ActionError } from "@/lib/errors";
import { formatMoney } from "@/lib/money";
import { recordPayment, suggestAllocations, type AllocationInput, type AllocationSuggestion, type FinanceActor } from "@/server/billing";
import type { Prisma } from "@/generated/prisma/client";

// Prüfbarer Import von Zahlungseingängen aus einer CSV-Datei der Bank.
//
// Ablauf: Datei einlesen → Spalten zuordnen → Vorschau mit Ergebnis je Zeile → bewusst buchen.
// Bis zur Bestätigung entsteht keine Zahlung. Jede Zeile erhält einen Schlüssel aus Datum, Betrag,
// Zahler und Verwendungszweck (`Payment.importKey`, eindeutig in der Datenbank): Dieselbe Datei
// oder ein überlappender Kontoauszug lässt sich beliebig oft einlesen, ohne etwas zu verdoppeln.
// Der Dateiinhalt liegt nur bis zum Buchen oder Verwerfen im Stapel; danach bleiben Zeilennummer,
// Ergebnis und – bei gebuchten Zeilen – der Verweis auf die Zahlung.

export const IMPORT_KIND = "PAYMENTS";
/** Größte Datei (Zeichen) und meiste Zeilen je Import. */
export const IMPORT_MAX_CHARS = 700_000;
export const IMPORT_MAX_ROWS = 500;

export type Delimiter = ";" | "," | "\t";

export interface ImportMapping {
  delimiter: Delimiter;
  /** Zeile mit den Spaltennamen (1 = erste Zeile, 0 = keine Kopfzeile). */
  headerLine: number;
  /** Spalten ab 0; `null` = noch nicht zugeordnet. */
  date: number | null;
  amount: number | null;
  payer: number | null;
  reference: number | null;
  /** Dezimaltrennzeichen der Betragsspalte. */
  decimal: "," | ".";
}

export type ImportRowStatus = "READY" | "POSSIBLE_DUPLICATE" | "DUPLICATE" | "OUTGOING" | "ERROR";

export interface ImportRow {
  line: number;
  status: ImportRowStatus;
  message: string;
  date: Date | null;
  amountCents: number | null;
  payer: string;
  reference: string;
  importKey: string | null;
  companyId: string | null;
  companyName: string | null;
  suggestion: AllocationSuggestion[];
  /** Vorschlag beruht auf Rechnungsnummer oder dem genauen Betrag des Zahlers – wird vorausgewählt. */
  confident: boolean;
  /** Bereits vorhandene Zahlung, auf die sich „Doppel“ bezieht. */
  existing: { id: string; receivedOn: Date; amountCents: number; payerName: string } | null;
}

export type ImportResultStatus = "IMPORTED" | "SKIPPED" | "FAILED";

export interface ImportResultRow {
  line: number;
  status: ImportResultStatus;
  message: string;
  date?: string;
  amountCents?: number;
  payer?: string;
  paymentId?: string;
  allocatedCents?: number;
}

interface StoredImport {
  v: 1;
  /** Dateiinhalt – nur bis zum Buchen oder Verwerfen. */
  text: string | null;
  mapping: ImportMapping;
  startedAt?: string | null;
  result?: ImportResultRow[];
}

// ── Datei lesen ────────────────────────────────────────────────────────────

/** Zerlegt CSV-Text in Zeilen und Zellen (Anführungszeichen, doppelte Anführungszeichen, Zeilenumbruch im Feld). */
export function parseCsv(text: string, delimiter: string): string[][] {
  const src = text.replace(/^﻿/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else cell += ch;
    } else if (ch === '"' && cell === "") quoted = true;
    else if (ch === delimiter) {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  if (cell !== "" || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows.map((r) => r.map((c) => c.trim()));
}

const isEmpty = (row: string[]) => row.every((c) => c === "");
const simplify = (text: string) =>
  text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/ß/g, "ss")
    .replace(/[^a-z0-9]/g, "");

const HEADER = {
  date: ["buchungstag", "buchungsdatum", "datum", "buchung", "valutadatum", "valuta", "wertstellung", "wertstellungstag"],
  amount: /^(betrag|umsatz)/,
  payer: /(auftraggeber|zahlungspflichtig|begunstigter|beguenstigter|zahlungsbeteiligter|zahler|absender|kontoinhaber|empfanger|^name$)/,
  reference: /(verwendungszweck|zweck|buchungstext|referenz|beschreibung)/,
};

function matchHeader(cells: string[]): Pick<ImportMapping, "date" | "amount" | "payer" | "reference"> {
  const names = cells.map(simplify);
  const firstOf = (wanted: string[]) => {
    for (const name of wanted) {
      const index = names.indexOf(name);
      if (index >= 0) return index;
    }
    return null;
  };
  const find = (pattern: RegExp, prefer?: string) => {
    const preferred = prefer ? names.findIndex((n) => n.includes(prefer)) : -1;
    if (preferred >= 0) return preferred;
    const index = names.findIndex((n) => pattern.test(n));
    return index >= 0 ? index : null;
  };
  return { date: firstOf(HEADER.date), amount: find(HEADER.amount), payer: find(HEADER.payer), reference: find(HEADER.reference, "verwendungszweck") };
}

/** Erkennt Trennzeichen, Kopfzeile, Spalten und Dezimalzeichen – als Vorschlag, den die Person prüft. */
export function detectMapping(text: string): ImportMapping {
  const head = text.replace(/^﻿/, "").split(/\r\n|\r|\n/).filter((l) => l.trim()).slice(0, 15).join("\n");
  let delimiter: Delimiter = ";";
  let best = 0;
  for (const candidate of [";", ",", "\t"] as const) {
    const widths = parseCsv(head, candidate).map((r) => r.length).sort((a, b) => a - b);
    const median = widths[Math.floor(widths.length / 2)] ?? 0;
    if (median > best) {
      best = median;
      delimiter = candidate;
    }
  }
  const rows = parseCsv(text, delimiter);
  let headerLine = 0;
  let columns: ReturnType<typeof matchHeader> = { date: null, amount: null, payer: null, reference: null };
  for (let i = 0; i < Math.min(rows.length, 30); i++) {
    const match = matchHeader(rows[i]);
    if (match.date !== null && match.amount !== null) {
      headerLine = i + 1;
      columns = match;
      break;
    }
  }
  let decimal: "," | "." = ",";
  if (columns.amount !== null) {
    const values = rows.slice(headerLine, headerLine + 40).map((r) => r[columns.amount!] ?? "");
    const comma = values.filter((v) => /,\d{1,2}\D*$/.test(v)).length;
    const point = values.filter((v) => /\.\d{1,2}\D*$/.test(v)).length;
    if (point > comma) decimal = ".";
  }
  return { delimiter, headerLine, ...columns, decimal };
}

/** Betrag in Cent. Erkennt Vorzeichen (auch nachgestellt), Währung und Tausendertrennung; alles andere ist ein Fehler. */
export function parseAmount(raw: string, decimal: "," | "."): number | null {
  let text = raw.replace(/[\s  ]/g, "").replace(/EUR|€/gi, "");
  if (!text) return null;
  let negative = false;
  if (/^\(.+\)$/.test(text)) {
    negative = true;
    text = text.slice(1, -1);
  }
  if (text.endsWith("-")) {
    negative = !negative;
    text = text.slice(0, -1);
  }
  if (text.startsWith("-")) {
    negative = !negative;
    text = text.slice(1);
  } else if (text.startsWith("+")) text = text.slice(1);
  const d = decimal === "," ? "," : "\\.";
  const t = decimal === "," ? "\\." : ",";
  const match = new RegExp(`^(\\d+|\\d{1,3}(?:${t}\\d{3})+)(?:${d}(\\d{1,2}))?$`).exec(text);
  if (!match) return null;
  const cents = Number(match[1].replace(/[.,]/g, "")) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  if (!Number.isSafeInteger(cents)) return null;
  return negative ? -cents : cents;
}

/** Datum aus TT.MM.JJJJ, TT.MM.JJ, TT/MM/JJJJ oder JJJJ-MM-TT. */
export function parseBankDate(raw: string): Date | null {
  const text = raw.trim();
  let parts: [number, number, number] | null = null;
  let match = /^(\d{1,2})[./-](\d{1,2})[./-](\d{4}|\d{2})$/.exec(text);
  if (match) parts = [Number(match[3].length === 2 ? `20${match[3]}` : match[3]), Number(match[2]), Number(match[1])];
  else if ((match = /^(\d{4})-(\d{2})-(\d{2})(?:[T ].*)?$/.exec(text))) parts = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (!parts) return null;
  const date = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
  return date.getUTCFullYear() === parts[0] && date.getUTCMonth() === parts[1] - 1 && date.getUTCDate() === parts[2] && parts[0] >= 2000 ? date : null;
}

const keyText = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim();

/** Schlüssel einer Zeile: gleiche Buchung → gleicher Schlüssel, auch aus einer anderen Datei. */
export function importKeyOf(row: { date: Date; amountCents: number; payer: string; reference: string }, occurrence: number): string {
  return `csv:${createHash("sha256").update(["payment", isoDay(row.date), row.amountCents, keyText(row.payer), keyText(row.reference), occurrence].join("|")).digest("hex").slice(0, 40)}`;
}

interface BaseRow {
  line: number;
  date: Date | null;
  amountCents: number | null;
  payer: string;
  reference: string;
  error: string | null;
  outgoing: boolean;
  importKey: string | null;
}

/** Liest die Datenzeilen mit der gewählten Zuordnung. Reine Funktion – ohne Datenbank. */
export function readImportRows(text: string, mapping: ImportMapping, now: Date = today()): { columns: string[]; sample: string[][]; rows: BaseRow[] } {
  const all = parseCsv(text, mapping.delimiter);
  const width = all.slice(0, 60).reduce((max, r) => Math.max(max, r.length), 0);
  const header = mapping.headerLine > 0 ? (all[mapping.headerLine - 1] ?? []) : [];
  const columns = Array.from({ length: width }, (_, i) => header[i] || `Spalte ${i + 1}`);
  const rows: BaseRow[] = [];
  const seen = new Map<string, number>();
  const sample: string[][] = [];
  for (let index = mapping.headerLine; index < all.length; index++) {
    const cells = all[index];
    if (isEmpty(cells)) continue;
    if (sample.length < 4) sample.push(cells);
    const line = index + 1;
    const payer = (mapping.payer !== null ? (cells[mapping.payer] ?? "") : "").replace(/\s+/g, " ").slice(0, 200);
    const reference = (mapping.reference !== null ? (cells[mapping.reference] ?? "") : "").replace(/\s+/g, " ").slice(0, 500);
    const row: BaseRow = { line, date: null, amountCents: null, payer, reference, error: null, outgoing: false, importKey: null };
    if (mapping.date === null || mapping.amount === null) row.error = "Datum und Betrag sind noch keiner Spalte zugeordnet.";
    else {
      const rawDate = cells[mapping.date] ?? "";
      const rawAmount = cells[mapping.amount] ?? "";
      row.date = parseBankDate(rawDate);
      row.amountCents = parseAmount(rawAmount, mapping.decimal);
      if (!row.date) row.error = rawDate ? `Datum „${rawDate.slice(0, 30)}“ ist nicht lesbar (erwartet z. B. 04.12.2026).` : "Das Datum fehlt.";
      else if (row.amountCents === null) row.error = rawAmount ? `Betrag „${rawAmount.slice(0, 30)}“ ist nicht lesbar – bitte das Dezimalzeichen prüfen.` : "Der Betrag fehlt.";
      else if (isoDay(row.date) > isoDay(now)) row.error = "Das Datum liegt in der Zukunft.";
      else if (row.amountCents <= 0) row.outgoing = true;
      else {
        const base = importKeyOf({ date: row.date, amountCents: row.amountCents, payer, reference }, 0);
        const occurrence = seen.get(base) ?? 0;
        seen.set(base, occurrence + 1);
        row.importKey = occurrence === 0 ? base : importKeyOf({ date: row.date, amountCents: row.amountCents, payer, reference }, occurrence);
      }
    }
    rows.push(row);
  }
  return { columns, sample, rows };
}

// ── Stapel ─────────────────────────────────────────────────────────────────

function stored(batch: { mapping: unknown }): StoredImport {
  const value = batch.mapping as Partial<StoredImport> | null;
  if (!value || value.v !== 1 || !value.mapping) throw new ActionError("Dieser Import lässt sich nicht mehr lesen. Bitte laden Sie die Datei erneut hoch.");
  return value as StoredImport;
}

const asJson = (value: StoredImport) => value as unknown as Prisma.InputJsonValue;

/** Legt aus dem Dateiinhalt einen Importstapel zur Prüfung an. Bucht nichts. */
export async function startPaymentImport(input: { fileName: string; text: string }, actor: FinanceActor) {
  const text = input.text.replace(/\u0000/g, "");
  if (!text.trim()) throw new ActionError("Die Datei ist leer.");
  if (text.length > IMPORT_MAX_CHARS) throw new ActionError("Die Datei ist zu groß. Bitte exportieren Sie einen kürzeren Zeitraum aus dem Online-Banking.");
  const mapping = detectMapping(text);
  const { rows, columns } = readImportRows(text, mapping);
  if (columns.length < 2) throw new ActionError("In der Datei wurden keine Spalten erkannt. Erwartet wird eine CSV-Datei mit Semikolon, Komma oder Tabulator als Trennzeichen.");
  if (rows.length === 0) throw new ActionError("Die Datei enthält keine Datenzeilen.");
  if (rows.length > IMPORT_MAX_ROWS) throw new ActionError(`Die Datei enthält ${rows.length} Zeilen. Je Import sind höchstens ${IMPORT_MAX_ROWS} möglich – bitte exportieren Sie einen kürzeren Zeitraum.`);
  const fileHash = createHash("sha256").update(text).digest("hex");
  const batch = await db.importBatch.create({
    data: { kind: IMPORT_KIND, fileName: input.fileName.replace(/[\u0000-\u001f]/g, "").trim().slice(0, 120) || "Kontoumsätze.csv", fileHash, scopeKey: "", mapping: asJson({ v: 1, text, mapping }), status: "PREVIEW", rowsTotal: rows.length, createdById: actor.userId },
  });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "payment.import_started", entityType: "ImportBatch", entityId: batch.id, summary: `Zahlungsimport vorbereitet: „${batch.fileName}“, ${rows.length} Zeilen`, after: { fileName: batch.fileName, fileHash, rows: rows.length } });
  return batch;
}

/** Speichert die Spaltenzuordnung eines Stapels in der Vorschau. */
export async function updateImportMapping(batchId: string, mapping: ImportMapping, actor: FinanceActor) {
  const batch = await db.importBatch.findFirst({ where: { id: batchId, kind: IMPORT_KIND } });
  if (!batch) throw new ActionError("Dieser Import wurde nicht gefunden.");
  if (batch.status !== "PREVIEW") throw new ActionError("Dieser Import ist bereits gebucht. Die Zuordnung lässt sich nicht mehr ändern.");
  const current = stored(batch);
  if (current.text === null) throw new ActionError("Der Dateiinhalt liegt nicht mehr vor. Bitte laden Sie die Datei erneut hoch.");
  const { columns, rows } = readImportRows(current.text, mapping);
  const fields: [keyof ImportMapping, string][] = [["date", "Datum"], ["amount", "Betrag"], ["payer", "Zahler"], ["reference", "Verwendungszweck"]];
  for (const [field, label] of fields) {
    const value = mapping[field] as number | null;
    if (value !== null && (value < 0 || value >= columns.length)) throw new ActionError(`Die Spalte für „${label}“ gibt es in dieser Datei nicht.`, { [field]: "Bitte neu wählen." });
  }
  const used = fields.map(([field]) => mapping[field]).filter((v) => v !== null);
  if (new Set(used).size !== used.length) throw new ActionError("Eine Spalte ist mehrfach zugeordnet. Jede Angabe braucht ihre eigene Spalte.");
  if (rows.length === 0) throw new ActionError("Mit dieser Kopfzeile bleiben keine Datenzeilen übrig.", { headerLine: "Bitte prüfen." });
  await db.importBatch.update({ where: { id: batch.id }, data: { mapping: asJson({ ...current, mapping }), rowsTotal: rows.length } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "payment.import_mapping", entityType: "ImportBatch", entityId: batch.id, summary: `Spaltenzuordnung des Zahlungsimports „${batch.fileName}“ geändert`, before: current.mapping, after: mapping });
}

export interface ImportPreview {
  batch: { id: string; fileName: string; status: string; createdAt: Date; committedAt: Date | null; createdById: string | null; rowsTotal: number; rowsImported: number; rowsSkipped: number; rowsFailed: number };
  mapping: ImportMapping;
  columns: string[];
  sample: string[][];
  rows: ImportRow[];
  counts: { ready: number; possible: number; duplicate: number; outgoing: number; error: number };
  readyCents: number;
  mappingComplete: boolean;
  /** Dieselbe Datei wurde schon einmal gebucht. */
  sameFile: { id: string; committedAt: Date | null } | null;
  /** Ergebnis je Zeile nach dem Buchen. */
  result: ImportResultRow[] | null;
  /** Die Buchung läuft gerade oder wurde unterbrochen. */
  running: boolean;
}

const similar = (a: string, b: string) => {
  const x = simplify(a);
  const y = simplify(b);
  if (x.length < 4 || y.length < 4) return false;
  return x === y || x.includes(y) || y.includes(x);
};

/** Vorschau eines Stapels: Ergebnis je Zeile, Doppelprüfung und Zuordnungsvorschläge. Liest nur. */
export async function previewPaymentImport(client: Db, batchId: string): Promise<ImportPreview | null> {
  const batch = await client.importBatch.findFirst({ where: { id: batchId, kind: IMPORT_KIND } });
  if (!batch) return null;
  const data = stored(batch);
  const head = { id: batch.id, fileName: batch.fileName, status: batch.status, createdAt: batch.createdAt, committedAt: batch.committedAt, createdById: batch.createdById, rowsTotal: batch.rowsTotal, rowsImported: batch.rowsImported, rowsSkipped: batch.rowsSkipped, rowsFailed: batch.rowsFailed };
  const empty = { ready: 0, possible: 0, duplicate: 0, outgoing: 0, error: 0 };
  if (data.text === null || batch.status !== "PREVIEW") {
    return { batch: head, mapping: data.mapping, columns: [], sample: [], rows: [], counts: empty, readyCents: 0, mappingComplete: true, sameFile: null, result: data.result ?? null, running: batch.status === "RUNNING" };
  }
  const { columns, sample, rows: base } = readImportRows(data.text, data.mapping);
  const incoming = base.filter((r) => r.importKey && r.date && r.amountCents);
  const keys = incoming.map((r) => r.importKey!);
  const [imported, sameDay, companies, sameFile] = await Promise.all([
    keys.length ? client.payment.findMany({ where: { importKey: { in: keys } }, select: { id: true, importKey: true, receivedOn: true, amountCents: true, payerName: true } }) : [],
    incoming.length
      ? client.payment.findMany({
          where: { receivedOn: { in: [...new Set(incoming.map((r) => r.date!.getTime()))].map((t) => new Date(t)) }, amountCents: { in: [...new Set(incoming.map((r) => r.amountCents!))] } },
          select: { id: true, importKey: true, receivedOn: true, amountCents: true, payerName: true, reference: true, company: { select: { name: true } } },
        })
      : [],
    client.company.findMany({ where: { status: { not: "ARCHIVED" } }, select: { id: true, name: true, legalName: true } }),
    client.importBatch.findFirst({ where: { kind: IMPORT_KIND, fileHash: batch.fileHash, status: "COMMITTED", id: { not: batch.id } }, orderBy: { committedAt: "desc" }, select: { id: true, committedAt: true } }),
  ]);
  const byKey = new Map(imported.map((p) => [p.importKey, p]));
  const companyByName = new Map<string, { id: string; name: string }>();
  for (const company of companies) {
    for (const name of [company.name, company.legalName]) {
      const key = name ? simplify(name) : "";
      if (key.length >= 4 && !companyByName.has(key)) companyByName.set(key, { id: company.id, name: company.name });
    }
  }

  const reserved = new Map<string, number>();
  const rows: ImportRow[] = [];
  for (const row of base) {
    const out: ImportRow = { line: row.line, status: "READY", message: "", date: row.date, amountCents: row.amountCents, payer: row.payer, reference: row.reference, importKey: row.importKey, companyId: null, companyName: null, suggestion: [], confident: false, existing: null };
    if (row.error) {
      rows.push({ ...out, status: "ERROR", message: row.error });
      continue;
    }
    if (row.outgoing || !row.importKey || !row.date || !row.amountCents) {
      rows.push({ ...out, status: "OUTGOING", message: row.amountCents === 0 ? "Betrag 0 – kein Zahlungseingang." : "Ausgang oder Belastung – kein Zahlungseingang." });
      continue;
    }
    const known = byKey.get(row.importKey);
    if (known) {
      rows.push({ ...out, status: "DUPLICATE", message: "Diese Zeile wurde bereits importiert.", existing: { id: known.id, receivedOn: known.receivedOn, amountCents: known.amountCents, payerName: known.payerName } });
      continue;
    }
    const twin = sameDay.find(
      (p) => !byKey.has(p.importKey) && isoDay(p.receivedOn) === isoDay(row.date) && p.amountCents === row.amountCents && ((!p.payerName && !p.reference) || similar(p.payerName, row.payer) || similar(p.company?.name ?? "", row.payer) || similar(p.reference, row.reference)),
    );
    if (twin) {
      out.status = "POSSIBLE_DUPLICATE";
      out.message = "Am selben Tag ist schon ein Eingang über denselben Betrag erfasst.";
      out.existing = { id: twin.id, receivedOn: twin.receivedOn, amountCents: twin.amountCents, payerName: twin.payerName || twin.company?.name || "" };
    }
    const company = companyByName.get(simplify(row.payer)) ?? null;
    const suggestion = await suggestAllocations(client, { amountCents: row.amountCents, reference: row.reference, payerName: row.payer, companyId: company?.id ?? null, reserved });
    const byNumber = suggestion.length > 0 && suggestion[0].reason.startsWith("Rechnungsnummer");
    out.suggestion = suggestion;
    out.confident = byNumber || (suggestion.length > 0 && !!company && suggestion[0].reason.startsWith("Betrag entspricht"));
    out.companyId = company?.id ?? null;
    out.companyName = company?.name ?? (suggestion.length > 0 && new Set(suggestion.map((s) => s.company)).size === 1 ? suggestion[0].company : null);
    // Nur was voraussichtlich gebucht wird, belegt offene Beträge für die folgenden Zeilen.
    if (out.status === "READY" && out.confident) for (const s of suggestion) reserved.set(s.invoiceId, (reserved.get(s.invoiceId) ?? 0) + s.amountCents);
    rows.push(out);
  }
  const count = (status: ImportRowStatus) => rows.filter((r) => r.status === status).length;
  return {
    batch: head,
    mapping: data.mapping,
    columns,
    sample,
    rows,
    counts: { ready: count("READY"), possible: count("POSSIBLE_DUPLICATE"), duplicate: count("DUPLICATE"), outgoing: count("OUTGOING"), error: count("ERROR") },
    readyCents: rows.filter((r) => r.status === "READY").reduce((sum, r) => sum + (r.amountCents ?? 0), 0),
    mappingComplete: data.mapping.date !== null && data.mapping.amount !== null,
    sameFile,
    result: null,
    running: false,
  };
}

export interface ImportOutcome {
  imported: number;
  importedCents: number;
  skipped: number;
  failed: number;
  unallocated: number;
  result: ImportResultRow[];
}

/**
 * Bucht die ausgewählten Zeilen. Jede Zeile läuft über `recordPayment` mit ihrem Schlüssel; eine
 * Wiederholung – auch gleichzeitig – legt nichts doppelt an. Zuordnungen stammen aus der geprüften
 * Vorschau und werden beim Buchen erneut gegen den offenen Betrag geprüft; passt eine nicht mehr,
 * bleibt die Zahlung als „nicht zugeordnet“ stehen.
 */
export async function commitPaymentImport(input: { batchId: string; lines: number[]; allocations: (AllocationInput & { line: number })[] }, actor: FinanceActor): Promise<ImportOutcome> {
  const batch = await db.importBatch.findFirst({ where: { id: input.batchId, kind: IMPORT_KIND } });
  if (!batch) throw new ActionError("Dieser Import wurde nicht gefunden.");
  if (batch.status === "COMMITTED") throw new ActionError("Dieser Import ist bereits gebucht.");
  const data = stored(batch);
  if (data.text === null) throw new ActionError("Der Dateiinhalt liegt nicht mehr vor. Bitte laden Sie die Datei erneut hoch.");
  if (data.mapping.date === null || data.mapping.amount === null) throw new ActionError("Bitte ordnen Sie zuerst Datum und Betrag einer Spalte zu.");
  if (input.lines.length === 0) throw new ActionError("Es ist keine Zeile zum Buchen ausgewählt.");
  // Genau ein Lauf bucht; ein zweiter Klick oder Tab läuft hier auf.
  const claimed = await db.importBatch.updateMany({ where: { id: batch.id, status: "PREVIEW" }, data: { status: "RUNNING", mapping: asJson({ ...data, startedAt: new Date().toISOString() }) } });
  if (claimed.count === 0) throw new ActionError("Dieser Import wird gerade gebucht. Bitte laden Sie die Seite in einem Moment neu.");

  const result: ImportResultRow[] = [];
  const outcome: ImportOutcome = { imported: 0, importedCents: 0, skipped: 0, failed: 0, unallocated: 0, result };
  try {
    const { rows } = readImportRows(data.text, data.mapping);
    const selected = new Set(input.lines);
    const companies = await db.company.findMany({ where: { status: { not: "ARCHIVED" } }, select: { id: true, name: true, legalName: true } });
    const keys = rows.map((r) => r.importKey).filter((k): k is string => !!k);
    const known = new Set(keys.length ? (await db.payment.findMany({ where: { importKey: { in: keys } }, select: { importKey: true } })).map((p) => p.importKey) : []);
    const companyOf = (payer: string) => companies.find((c) => simplify(payer).length >= 4 && [c.name, c.legalName].some((n) => n && simplify(n) === simplify(payer)))?.id ?? null;
    for (const row of rows) {
      if (row.error) {
        outcome.failed += 1;
        result.push({ line: row.line, status: "FAILED", message: row.error });
        continue;
      }
      if (row.outgoing || !row.importKey || !row.date || !row.amountCents) {
        outcome.skipped += 1;
        result.push({ line: row.line, status: "SKIPPED", message: "Kein Zahlungseingang." });
        continue;
      }
      if (!selected.has(row.line)) {
        outcome.skipped += 1;
        result.push({ line: row.line, status: "SKIPPED", message: known.has(row.importKey) ? "Bereits importiert." : "Nicht ausgewählt." });
        continue;
      }
      const wanted = input.allocations.filter((a) => a.line === row.line && a.amountCents > 0).map(({ invoiceId, amountCents }) => ({ invoiceId, amountCents }));
      const invoiceCompanies = wanted.length ? [...new Set((await db.invoice.findMany({ where: { id: { in: wanted.map((a) => a.invoiceId) } }, select: { companyId: true } })).map((i) => i.companyId))] : [];
      const companyId = invoiceCompanies.length === 1 ? invoiceCompanies[0] : companyOf(row.payer);
      const payment = { receivedOn: row.date, amountCents: row.amountCents, method: "Überweisung", reference: row.reference, payerName: row.payer, companyId, note: `Import „${batch.fileName}“, Zeile ${row.line}`, importKey: row.importKey, importBatchId: batch.id };
      const base = { line: row.line, date: isoDay(row.date), amountCents: row.amountCents, payer: row.payer };
      try {
        let booked: Awaited<ReturnType<typeof recordPayment>>;
        let note = "";
        try {
          booked = await recordPayment({ ...payment, allocations: wanted }, actor);
        } catch (error) {
          if (!(error instanceof ActionError) || wanted.length === 0) throw error;
          // Die Zuordnung passt nicht mehr (z. B. inzwischen bezahlt): Eingang buchen, Zuordnung offen lassen.
          booked = await recordPayment({ ...payment, allocations: [] }, actor);
          note = ` Zuordnung nicht möglich: ${error.message}`;
        }
        if (booked.duplicate) {
          outcome.skipped += 1;
          result.push({ line: row.line, status: "SKIPPED", message: "Bereits importiert.", paymentId: booked.payment.id });
          continue;
        }
        const allocated = row.amountCents - booked.unallocatedCents;
        outcome.imported += 1;
        outcome.importedCents += row.amountCents;
        if (booked.unallocatedCents > 0) outcome.unallocated += 1;
        result.push({ ...base, status: "IMPORTED", message: (allocated > 0 ? (booked.unallocatedCents > 0 ? `Gebucht, ${formatMoney(allocated)} zugeordnet.` : "Gebucht und zugeordnet.") : "Gebucht, noch keiner Rechnung zugeordnet.") + note, paymentId: booked.payment.id, allocatedCents: allocated });
      } catch (error) {
        // Zwei gleichzeitige Läufe: Der eindeutige Schlüssel lässt nur eine Zahlung zu.
        if ((error as { code?: string }).code === "P2002") {
          outcome.skipped += 1;
          result.push({ line: row.line, status: "SKIPPED", message: "Bereits importiert." });
        } else {
          outcome.failed += 1;
          result.push({ line: row.line, status: "FAILED", message: error instanceof ActionError ? error.message : "Die Zeile konnte nicht gebucht werden." });
          if (!(error instanceof ActionError)) console.error("Zahlungsimport: Zeile", row.line, error);
        }
      }
    }
  } catch (error) {
    // Unerwarteter Abbruch: zurück in die Vorschau. Bereits gebuchte Zeilen erkennt der nächste Lauf am Schlüssel.
    await db.importBatch.updateMany({ where: { id: batch.id, status: "RUNNING" }, data: { status: "PREVIEW", mapping: asJson({ ...data, startedAt: null }) } });
    throw error;
  }
  const problems = result.filter((r) => r.status !== "IMPORTED").slice(0, IMPORT_MAX_ROWS);
  await db.importBatch.update({
    where: { id: batch.id },
    data: {
      status: "COMMITTED",
      committedAt: new Date(),
      rowsTotal: result.length,
      rowsImported: outcome.imported,
      rowsSkipped: outcome.skipped,
      rowsFailed: outcome.failed,
      errors: problems.map((r) => ({ line: r.line, status: r.status, message: r.message })) as unknown as Prisma.InputJsonValue,
      // Der Dateiinhalt wird nicht aufbewahrt.
      mapping: asJson({ v: 1, text: null, mapping: data.mapping, startedAt: null, result }),
    },
  });
  await audit({
    actorUserId: actor.userId,
    actorLabel: actor.label,
    action: "payment.import_committed",
    entityType: "ImportBatch",
    entityId: batch.id,
    summary: `Zahlungsimport „${batch.fileName}“ gebucht: ${outcome.imported} Eingänge über ${formatMoney(outcome.importedCents)}, ${outcome.skipped} übersprungen, ${outcome.failed} fehlerhaft`,
    after: { imported: outcome.imported, importedCents: outcome.importedCents, skipped: outcome.skipped, failed: outcome.failed, unallocated: outcome.unallocated },
  });
  return outcome;
}

/** Verwirft einen Stapel, der noch nicht gebucht ist, samt Dateiinhalt. */
export async function discardPaymentImport(batchId: string, actor: FinanceActor) {
  const batch = await db.importBatch.findFirst({ where: { id: batchId, kind: IMPORT_KIND } });
  if (!batch) return;
  if (batch.status === "COMMITTED") throw new ActionError("Ein gebuchter Import lässt sich nicht verwerfen. Einzelne Zahlungen entfernen Sie unter „Zahlungen“.");
  const data = stored(batch);
  if (batch.status === "RUNNING" && data.startedAt && Date.now() - new Date(data.startedAt).getTime() < 2 * 60 * 1000) throw new ActionError("Dieser Import wird gerade gebucht.");
  await db.importBatch.delete({ where: { id: batch.id } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "payment.import_discarded", entityType: "ImportBatch", entityId: batch.id, summary: `Zahlungsimport „${batch.fileName}“ verworfen (nichts gebucht)` });
}

/** Setzt einen unterbrochenen Lauf zurück in die Vorschau – frühestens zwei Minuten nach seinem Start. */
export async function resumePaymentImport(batchId: string, actor: FinanceActor) {
  const batch = await db.importBatch.findFirst({ where: { id: batchId, kind: IMPORT_KIND, status: "RUNNING" } });
  if (!batch) return;
  const data = stored(batch);
  if (data.startedAt && Date.now() - new Date(data.startedAt).getTime() < 2 * 60 * 1000) throw new ActionError("Dieser Import wird gerade gebucht. Bitte versuchen Sie es in zwei Minuten erneut.");
  await db.importBatch.updateMany({ where: { id: batch.id, status: "RUNNING" }, data: { status: "PREVIEW", mapping: asJson({ ...data, startedAt: null }) } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "payment.import_resumed", entityType: "ImportBatch", entityId: batch.id, summary: `Unterbrochener Zahlungsimport „${batch.fileName}“ zurück in die Vorschau gesetzt` });
}

export interface ImportLogRow {
  id: string;
  fileName: string;
  status: string;
  createdAt: Date;
  committedAt: Date | null;
  createdBy: string | null;
  rowsTotal: number;
  rowsImported: number;
  rowsSkipped: number;
  rowsFailed: number;
}

/** Protokoll der Zahlungsimporte, jüngste zuerst. */
export async function paymentImportLog(client: Db, opts: { skip?: number; take?: number } = {}): Promise<{ total: number; rows: ImportLogRow[] }> {
  const where = { kind: IMPORT_KIND };
  const [total, batches] = await Promise.all([
    client.importBatch.count({ where }),
    client.importBatch.findMany({ where, orderBy: { createdAt: "desc" }, skip: opts.skip ?? 0, take: opts.take ?? 20, select: { id: true, fileName: true, status: true, createdAt: true, committedAt: true, createdById: true, rowsTotal: true, rowsImported: true, rowsSkipped: true, rowsFailed: true } }),
  ]);
  const userIds = [...new Set(batches.map((b) => b.createdById).filter((id): id is string => !!id))];
  const names = new Map(userIds.length ? (await client.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } })).map((u) => [u.id, u.name]) : []);
  return { total, rows: batches.map(({ createdById, ...b }) => ({ ...b, createdBy: createdById ? (names.get(createdById) ?? null) : null })) };
}
