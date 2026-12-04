import "server-only";
import { createHash } from "node:crypto";
import { audit } from "@/lib/audit";
import { addDays, day, daysBetween, formatDay, isoDay, parseDay } from "@/lib/dates";
import { db, type Db } from "@/lib/db";
import { ActionError } from "@/lib/errors";
import { formatMoney } from "@/lib/money";

// Werbedaten beider Plattformen: Kontozuordnung, manuelle Pflege, CSV-Import und der ehrliche
// Datenstand. Die Anwendung liest und schreibt hier ausschließlich in der eigenen Datenbank –
// es gibt keinen Zugriff auf Werbekonten. Fehlende Messwerte bleiben leer (null), nie 0.

export type AdsPlatform = "GOOGLE_ADS" | "META_ADS";

export const PLATFORM_LABEL: Record<AdsPlatform, string> = { GOOGLE_ADS: "Google Ads", META_ADS: "Meta Ads" };
export const PLATFORM_SLUG: Record<AdsPlatform, "google" | "meta"> = { GOOGLE_ADS: "google", META_ADS: "meta" };
export const PLATFORM_ACCESS_KIND = { GOOGLE_ADS: "GOOGLE_ADS", META_ADS: "META_BUSINESS" } as const;
const IMPORT_KIND: Record<AdsPlatform, string> = { GOOGLE_ADS: "GOOGLE_ADS_CSV", META_ADS: "META_ADS_CSV" };

export function platformFromParam(value: string | undefined | null): AdsPlatform | null {
  return value === "google" ? "GOOGLE_ADS" : value === "meta" ? "META_ADS" : null;
}

export interface AdsActor {
  userId: string;
  label: string;
}

/** Woher ein Messwert stammt. Eine Kontoverbindung gibt es erst, wenn sie eingerichtet ist. */
export const SOURCE_LABEL: Record<string, string> = { MANUAL: "von Hand gepflegt", CSV: "CSV-Import", API: "Kontoverbindung" };

// ── Auftrag, Leistungen, Konten, Zugänge ────────────────────────────────────

export async function adsContext(orderId: string, platform: AdsPlatform, client: Db = db) {
  const [items, grants] = await Promise.all([
    client.orderItem.findMany({
      where: { orderId, domain: platform, status: { not: "CANCELLED" } },
      orderBy: { sortOrder: "asc" },
      include: {
        adsAccountLinks: { include: { adsAccount: true } },
        budgetChanges: { orderBy: [{ effectiveFrom: "asc" }, { createdAt: "asc" }] },
        contract: { select: { id: true, number: true, status: true } },
      },
    }),
    client.accessGrant.findMany({
      where: { orderId, kind: PLATFORM_ACCESS_KIND[platform] },
      include: { responsibleContact: { select: { id: true, firstName: true, lastName: true } } },
      orderBy: { createdAt: "asc" },
    }),
  ]);
  const feeItems = items.filter((i) => i.costKind === "FEE");
  const mediaItems = items.filter((i) => i.costKind === "MEDIA_BUDGET");
  // Arbeitsleistung: die betreuende Leistung, an der Budgetplan, Kampagnen und Messwerte hängen.
  const workItem = feeItems.find((i) => i.budgetChanges.length > 0) ?? feeItems.find((i) => i.billing === "MONTHLY") ?? feeItems[0] ?? null;
  const accounts = [...new Map(items.flatMap((i) => i.adsAccountLinks.map((l) => [l.adsAccount.id, l.adsAccount] as const))).values()].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  return { platform, items, feeItems, mediaItems, workItem, accounts, grants };
}

export type AdsContext = Awaited<ReturnType<typeof adsContext>>;

/** Kontonummer in die Schreibweise der Plattform bringen. Leer bleibt leer. */
export function normalizeExternalId(platform: AdsPlatform, raw: string | null | undefined): string | null {
  const value = (raw ?? "").trim();
  if (!value) return null;
  if (platform === "GOOGLE_ADS") {
    const digits = value.replace(/[\s-]/g, "");
    if (!/^\d{10}$/.test(digits)) throw new ActionError("Die Kundennummer bei Google Ads hat zehn Ziffern, zum Beispiel 123-456-7890.", { externalId: "Bitte zehn Ziffern angeben." });
    return `${digits.slice(0, 3)}-${digits.slice(3, 6)}-${digits.slice(6)}`;
  }
  const digits = value.replace(/^act_/i, "");
  if (!/^\d{5,20}$/.test(digits)) throw new ActionError("Die Kontonummer bei Meta besteht nur aus Ziffern, zum Beispiel act_1234567890.", { externalId: "Bitte die Kontonummer prüfen." });
  return `act_${digits}`;
}

async function itemOfOrder(client: Db, orderId: string, orderItemId: string, platform: AdsPlatform) {
  const item = await client.orderItem.findFirst({ where: { id: orderItemId, orderId, domain: platform }, include: { order: { select: { id: true, companyId: true, number: true } } } });
  if (!item) throw new ActionError("Die Leistung gehört nicht zu diesem Auftrag.");
  return item;
}

/** Ordnet der Leistung ein Werbekonto zu. Das Konto gilt als nicht verbunden, bis eine Verbindung eingerichtet ist. */
export async function addAdsAccount(input: { orderId: string; orderItemId: string; platform: AdsPlatform; name: string; externalId?: string | null }, actor: AdsActor) {
  const name = input.name.trim();
  if (!name) throw new ActionError("Bitte dem Konto einen Namen geben.", { name: "Name fehlt." });
  const externalId = normalizeExternalId(input.platform, input.externalId);
  return db.$transaction(async (tx) => {
    const item = await itemOfOrder(tx, input.orderId, input.orderItemId, input.platform);
    let account = externalId ? await tx.adsAccount.findUnique({ where: { platform_externalId: { platform: input.platform, externalId } } }) : null;
    if (account && account.companyId !== item.order.companyId) throw new ActionError("Diese Kontonummer ist bereits einem anderen Kunden zugeordnet.", { externalId: "Bereits bei einem anderen Kunden hinterlegt." });
    let created = false;
    if (!account) {
      account = await tx.adsAccount.create({ data: { companyId: item.order.companyId, platform: input.platform, name, externalId, connection: "NOT_CONNECTED" } });
      created = true;
    }
    const link = await tx.adsAccountLink.findUnique({ where: { adsAccountId_orderItemId: { adsAccountId: account.id, orderItemId: item.id } } });
    if (!link) {
      await tx.adsAccountLink.create({ data: { adsAccountId: account.id, orderItemId: item.id } });
      await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "ads.account_linked", entityType: "AdsAccount", entityId: account.id, summary: `Werbekonto „${account.name}“${account.externalId ? ` (${account.externalId})` : ""} der Leistung „${item.title}“ zugeordnet`, companyId: item.order.companyId, orderId: item.order.id }, tx);
    }
    return { account, created, linked: !link };
  });
}

/** Löst die Zuordnung. Das Konto und seine Messwerte bleiben beim Kunden erhalten. */
export async function unlinkAdsAccount(input: { orderId: string; orderItemId: string; accountId: string }, actor: AdsActor) {
  const link = await db.adsAccountLink.findFirst({ where: { adsAccountId: input.accountId, orderItemId: input.orderItemId, orderItem: { orderId: input.orderId } }, include: { adsAccount: true, orderItem: { select: { title: true, order: { select: { companyId: true } } } } } });
  if (!link) return { removed: false };
  await db.adsAccountLink.delete({ where: { id: link.id } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "ads.account_unlinked", entityType: "AdsAccount", entityId: link.adsAccountId, summary: `Zuordnung des Werbekontos „${link.adsAccount.name}“ zur Leistung „${link.orderItem.title}“ gelöst`, companyId: link.orderItem.order.companyId, orderId: input.orderId });
  return { removed: true };
}

async function linkedAccount(client: Db, input: { orderId: string; orderItemId: string; accountId: string }) {
  const link = await client.adsAccountLink.findFirst({
    where: { adsAccountId: input.accountId, orderItemId: input.orderItemId, orderItem: { orderId: input.orderId } },
    include: { adsAccount: true, orderItem: { select: { id: true, title: true, domain: true, order: { select: { id: true, companyId: true } } } } },
  });
  if (!link) throw new ActionError("Dieses Werbekonto ist der Leistung nicht zugeordnet.");
  return link;
}

// ── Messwerte ───────────────────────────────────────────────────────────────

export interface MetricValues {
  impressions: number | null;
  clicks: number | null;
  costCents: number | null;
  conversions: number | null;
  conversionValueCents: number | null;
  reach: number | null;
}

export const METRIC_FIELDS = ["impressions", "clicks", "costCents", "conversions", "conversionValueCents", "reach"] as const;
export type MetricField = (typeof METRIC_FIELDS)[number];

/** Stabiler Schlüssel einer Kampagne aus ihrem Namen – so trifft ein erneuter Import dieselbe Zeile. */
export function entityKeyOf(label: string | null | undefined): string {
  return (label ?? "")
    .trim()
    .toLowerCase()
    .replace(/ä/g, "ae")
    .replace(/ö/g, "oe")
    .replace(/ü/g, "ue")
    .replace(/ß/g, "ss")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 120);
}

/** Einen Tageswert von Hand festhalten oder berichtigen. Leere Felder bleiben unbekannt. */
export async function saveManualMetric(
  input: { orderId: string; orderItemId: string; accountId: string; date: Date; entityLabel?: string | null; values: MetricValues; today: Date },
  actor: AdsActor,
) {
  if (input.date.getTime() > input.today.getTime()) throw new ActionError("Für einen Tag in der Zukunft gibt es noch keine Werte.", { date: "Liegt in der Zukunft." });
  for (const field of METRIC_FIELDS) {
    const value = input.values[field];
    if (value !== null && (!Number.isInteger(value) || value < 0)) throw new ActionError("Messwerte sind ganze, nicht negative Zahlen.", { [field]: "Bitte prüfen." });
  }
  if (METRIC_FIELDS.every((f) => input.values[f] === null)) throw new ActionError("Bitte mindestens einen Wert angeben. Ein Tag ohne bekannte Werte braucht keinen Eintrag.");
  const { clicks, impressions } = input.values;
  if (clicks !== null && impressions !== null && clicks > impressions) throw new ActionError("Es kann nicht mehr Klicks als Impressionen geben.", { clicks: "Mehr als Impressionen." });
  const label = input.entityLabel?.trim() || null;
  const entityKey = entityKeyOf(label);
  return db.$transaction(async (tx) => {
    const link = await linkedAccount(tx, input);
    const key = { platform: link.adsAccount.platform, scopeKey: link.adsAccountId, date: input.date, entityKey };
    const before = await tx.metricDaily.findUnique({ where: { platform_scopeKey_date_entityKey: key } });
    const row = await tx.metricDaily.upsert({
      where: { platform_scopeKey_date_entityKey: key },
      create: { ...key, adsAccountId: link.adsAccountId, orderItemId: link.orderItemId, entityLabel: label, ...input.values, source: "MANUAL" },
      update: { ...input.values, entityLabel: label ?? before?.entityLabel ?? null, orderItemId: link.orderItemId, source: "MANUAL", importBatchId: null },
    });
    await audit(
      {
        actorUserId: actor.userId,
        actorLabel: actor.label,
        action: before ? "ads.metric_corrected" : "ads.metric_added",
        entityType: "MetricDaily",
        entityId: row.id,
        summary: `Werbedaten vom ${formatDay(input.date)}${label ? ` für „${label}“` : ""} von Hand ${before ? "berichtigt" : "eingetragen"}`,
        before: before ? pickValues(before) : undefined,
        after: input.values,
        companyId: link.orderItem.order.companyId,
        orderId: input.orderId,
      },
      tx,
    );
    return { row, created: !before };
  });
}

export async function deleteMetric(input: { orderId: string; orderItemId: string; accountId: string; metricId: string }, actor: AdsActor) {
  const link = await linkedAccount(db, input);
  const row = await db.metricDaily.findFirst({ where: { id: input.metricId, adsAccountId: link.adsAccountId } });
  if (!row) return { removed: false };
  await db.metricDaily.delete({ where: { id: row.id } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "ads.metric_removed", entityType: "MetricDaily", entityId: row.id, summary: `Werbedaten vom ${formatDay(row.date)}${row.entityLabel ? ` für „${row.entityLabel}“` : ""} entfernt`, before: pickValues(row), companyId: link.orderItem.order.companyId, orderId: input.orderId });
  return { removed: true };
}

function pickValues(row: MetricValues): MetricValues {
  return { impressions: row.impressions, clicks: row.clicks, costCents: row.costCents, conversions: row.conversions, conversionValueCents: row.conversionValueCents, reach: row.reach };
}

// ── CSV lesen ───────────────────────────────────────────────────────────────

export const MAX_IMPORT_BYTES = 3 * 1024 * 1024;
export const MAX_IMPORT_ROWS = 20000;

export interface CsvTable {
  delimiter: string;
  headers: string[];
  /** Zeilennummer der Kopfzeile in der Datei (ab 1). */
  headerLine: number;
  rows: { line: number; cells: string[] }[];
}

function splitCsv(text: string, delimiter: string): { line: number; cells: string[] }[] {
  const out: { line: number; cells: string[] }[] = [];
  let cells: string[] = [];
  let cell = "";
  let quoted = false;
  let line = 1;
  let startLine = 1;
  const push = () => {
    cells.push(cell);
    cell = "";
  };
  const end = () => {
    push();
    if (cells.some((c) => c.trim() !== "")) out.push({ line: startLine, cells: cells.map((c) => c.trim()) });
    cells = [];
    startLine = line + 1;
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else {
        if (ch === "\n") line++;
        cell += ch;
      }
    } else if (ch === '"' && cell.trim() === "") {
      quoted = true;
      cell = "";
    } else if (ch === delimiter) push();
    else if (ch === "\n") {
      end();
      line++;
    } else if (ch !== "\r") cell += ch;
  }
  if (cell !== "" || cells.length) end();
  return out;
}

/** Liest eine CSV-Datei. Trennzeichen und Kopfzeile werden erkannt; Vorspannzeilen eines Berichts werden übersprungen. */
export function parseCsv(input: string): CsvTable {
  const text = input.replace(/^﻿/, "");
  const sample = text.split(/\r?\n/).filter((l) => l.trim()).slice(0, 15);
  if (!sample.length) throw new ActionError("Die Datei ist leer.");
  const candidates = [";", "\t", ","];
  const score = (d: string) => Math.max(...sample.map((l) => l.split(d).length));
  const delimiter = candidates.reduce((best, d) => (score(d) > score(best) ? d : best), candidates[0]);
  const lines = splitCsv(text, delimiter);
  const width = Math.max(...lines.slice(0, 15).map((l) => l.cells.length));
  if (width < 2) throw new ActionError("In der Datei wurden keine Spalten erkannt. Erwartet wird eine CSV-Datei mit Kopfzeile.");
  const headerIndex = lines.findIndex((l) => l.cells.length === width && l.cells.filter(Boolean).length >= Math.min(2, width));
  const header = lines[headerIndex];
  const headers = header.cells.map((h, i) => h || `Spalte ${i + 1}`);
  const rows = lines.slice(headerIndex + 1);
  if (rows.length > MAX_IMPORT_ROWS) throw new ActionError(`Die Datei hat mehr als ${MAX_IMPORT_ROWS.toLocaleString("de-DE")} Zeilen. Bitte in kleineren Zeiträumen exportieren.`);
  return { delimiter, headers, headerLine: header.line, rows };
}

export type ImportField = "date" | "entity" | "impressions" | "clicks" | "cost" | "conversions" | "conversionValue" | "reach";
export type ImportMapping = Partial<Record<ImportField, string>>;

export const IMPORT_FIELDS: { key: ImportField; label: string; required: boolean; hint: string; names: string[] }[] = [
  { key: "date", label: "Tag", required: true, hint: "Datum je Zeile, zum Beispiel 03.11.2026 oder 2026-11-03.", names: ["tag", "datum", "day", "date", "berichtsstart", "reporting starts", "berichtsbeginn"] },
  { key: "entity", label: "Kampagne", required: false, hint: "Ohne Zuordnung gelten die Werte je Tag für das ganze Konto.", names: ["kampagne", "campaign", "kampagnenname", "name der kampagne", "campaign name"] },
  { key: "impressions", label: "Impressionen", required: false, hint: "", names: ["impressionen", "impressions", "impr.", "impr"] },
  { key: "clicks", label: "Klicks", required: false, hint: "", names: ["klicks", "clicks", "link-klicks", "link clicks", "klicks (alle)"] },
  { key: "cost", label: "Kosten", required: false, hint: "Betrag in Euro.", names: ["kosten", "cost", "ausgegebener betrag (eur)", "ausgegebener betrag", "amount spent (eur)", "amount spent", "ausgaben"] },
  { key: "conversions", label: "Conversions", required: false, hint: "Leere Zellen bleiben unbekannt.", names: ["conversions", "conv.", "ergebnisse", "results", "leads", "käufe"] },
  { key: "conversionValue", label: "Conversion-Wert", required: false, hint: "Betrag in Euro.", names: ["conv.-wert", "conversion-wert", "conversion value", "conv. value", "conversionwert", "kaufwert"] },
  { key: "reach", label: "Reichweite", required: false, hint: "", names: ["reichweite", "reach"] },
];

/** Vorschlag für die Spaltenzuordnung anhand der Spaltennamen. */
export function guessMapping(headers: string[]): ImportMapping {
  const mapping: ImportMapping = {};
  const lower = headers.map((h) => h.trim().toLowerCase());
  for (const field of IMPORT_FIELDS) {
    const index = field.names.map((n) => lower.indexOf(n)).find((i) => i >= 0);
    if (index !== undefined) mapping[field.key] = headers[index];
  }
  return mapping;
}

const EMPTY_CELLS = new Set(["", "-", "--", "–", "—", "n/a", "k.a.", "k. a.", "null", "nicht verfügbar"]);

/** Zahl in deutscher oder englischer Schreibweise. null = leer/unbekannt, undefined = nicht lesbar. */
export function parseLocaleNumber(raw: string): number | null | undefined {
  let s = raw.trim().toLowerCase().replace(/[\s  ']/g, "").replace(/€|eur|\$|%/g, "");
  if (EMPTY_CELLS.has(s)) return null;
  const negative = s.startsWith("-") || s.startsWith("−");
  if (negative) s = s.slice(1);
  if (!/^\d[\d.,]*$/.test(s)) return undefined;
  const lastComma = s.lastIndexOf(",");
  const lastDot = s.lastIndexOf(".");
  let whole = s;
  let fraction = "";
  const split = (index: number) => {
    whole = s.slice(0, index).replace(/[.,]/g, "");
    fraction = s.slice(index + 1);
  };
  if (lastComma >= 0 && lastDot >= 0) split(Math.max(lastComma, lastDot));
  else if (lastComma >= 0 || lastDot >= 0) {
    const index = Math.max(lastComma, lastDot);
    const separators = s.length - s.replace(/[.,]/g, "").length;
    const tail = s.slice(index + 1);
    const head = s.slice(0, index);
    // Ein einzelnes Trennzeichen vor genau drei Ziffern ist ein Tausenderpunkt („1.234“), außer bei „0,125“.
    if (separators > 1 || (tail.length === 3 && head !== "0")) whole = s.replace(/[.,]/g, "");
    else split(index);
  }
  if (!/^\d+$/.test(whole) || (fraction && !/^\d+$/.test(fraction))) return undefined;
  const value = Number(fraction ? `${whole}.${fraction}` : whole);
  if (!Number.isFinite(value)) return undefined;
  return negative ? -value : value;
}

/** Datum einer Importzeile: 2026-11-03, 03.11.2026, 3.11.26, 2026/11/03. */
export function parseImportDate(raw: string): Date | null {
  const value = raw.trim();
  const direct = parseDay(value);
  if (direct) return direct;
  const short = /^(\d{1,2})\.(\d{1,2})\.(\d{2})$/.exec(value);
  const slashIso = /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/.exec(value);
  let y: number, m: number, d: number;
  if (short) [y, m, d] = [2000 + Number(short[3]), Number(short[2]), Number(short[1])];
  else if (slashIso) [y, m, d] = [Number(slashIso[1]), Number(slashIso[2]), Number(slashIso[3])];
  else return null;
  const date = day(y, m, d);
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d ? date : null;
}

export interface ImportRow extends MetricValues {
  line: number;
  date: string;
  entityKey: string;
  entityLabel: string | null;
  /** NEW = neu, CHANGED = berichtigt vorhandene Werte, SAME = bereits genau so vorhanden. */
  state: "NEW" | "CHANGED" | "SAME";
}

export interface ImportIssue {
  line: number;
  message: string;
}

export interface ImportPreview {
  fileHash: string;
  fileName: string;
  delimiter: string;
  headers: string[];
  mapping: ImportMapping;
  rowsTotal: number;
  rows: ImportRow[];
  errors: ImportIssue[];
  skipped: ImportIssue[];
  counts: { fresh: number; changed: number; same: number; failed: number; skipped: number; rounded: number; emptyValues: number };
  period: { from: string; to: string } | null;
  /** Dieselbe Datei wurde für dieses Konto bereits übernommen. */
  repeated: { batchId: string; committedAt: string | null; fileName: string } | null;
}

export interface ImportInput {
  orderId: string;
  orderItemId: string;
  accountId: string;
  fileName: string;
  text: string;
  mapping: ImportMapping;
  today: Date;
}

function readImport(table: CsvTable, mapping: ImportMapping, today: Date) {
  const column = (field: ImportField) => {
    const name = mapping[field];
    if (!name) return -1;
    const index = table.headers.indexOf(name);
    if (index < 0) throw new ActionError(`Die Spalte „${name}“ gibt es in der Datei nicht.`, { [`map_${field}`]: "Spalte nicht gefunden." });
    return index;
  };
  const cols = Object.fromEntries(IMPORT_FIELDS.map((f) => [f.key, column(f.key)])) as Record<ImportField, number>;
  if (cols.date < 0) throw new ActionError("Bitte die Spalte mit dem Tag zuordnen.", { map_date: "Diese Zuordnung fehlt." });
  const valueFields: ImportField[] = ["impressions", "clicks", "cost", "conversions", "conversionValue", "reach"];
  if (valueFields.every((f) => cols[f] < 0)) throw new ActionError("Bitte mindestens eine Spalte mit Messwerten zuordnen.", { map_impressions: "Mindestens ein Messwert ist nötig." });
  const used = Object.entries(cols).filter(([, index]) => index >= 0);
  const doubled = used.find(([, index], i) => used.findIndex(([, other]) => other === index) !== i);
  if (doubled) throw new ActionError(`Die Spalte „${table.headers[doubled[1]]}“ ist zweimal zugeordnet.`, { [`map_${doubled[0]}`]: "Bereits zugeordnet." });

  const rows: Omit<ImportRow, "state">[] = [];
  const errors: ImportIssue[] = [];
  const skipped: ImportIssue[] = [];
  const seen = new Map<string, number>();
  let rounded = 0;
  let emptyValues = 0;
  for (const source of table.rows) {
    const cell = (field: ImportField) => (cols[field] >= 0 ? (source.cells[cols[field]] ?? "") : "");
    const rawDate = cell("date");
    const date = parseImportDate(rawDate);
    if (!date) {
      // Summenzeilen am Ende eines Berichts gehören nicht zu den Tageswerten.
      if (source.cells.some((c) => /^(gesamt|summe|total|insgesamt)\b/i.test(c))) skipped.push({ line: source.line, message: "Summenzeile übersprungen." });
      else errors.push({ line: source.line, message: rawDate ? `Das Datum „${rawDate}“ ist nicht lesbar.` : "Das Datum fehlt." });
      continue;
    }
    if (date.getTime() > today.getTime()) {
      errors.push({ line: source.line, message: `Der ${formatDay(date)} liegt in der Zukunft.` });
      continue;
    }
    const problems: string[] = [];
    const count = (field: ImportField, label: string): number | null => {
      if (cols[field] < 0) return null;
      const parsed = parseLocaleNumber(cell(field));
      if (parsed === undefined) {
        problems.push(`${label} „${cell(field)}“ ist keine Zahl`);
        return null;
      }
      if (parsed === null) {
        emptyValues++;
        return null;
      }
      if (parsed < 0) {
        problems.push(`${label} ist negativ`);
        return null;
      }
      if (!Number.isInteger(parsed)) rounded++;
      return Math.round(parsed);
    };
    const money = (field: ImportField, label: string): number | null => {
      if (cols[field] < 0) return null;
      const parsed = parseLocaleNumber(cell(field));
      if (parsed === undefined) {
        problems.push(`${label} „${cell(field)}“ ist kein Betrag`);
        return null;
      }
      if (parsed === null) {
        emptyValues++;
        return null;
      }
      if (parsed < 0) {
        problems.push(`${label} ist negativ`);
        return null;
      }
      return Math.round(parsed * 100);
    };
    const values: MetricValues = {
      impressions: count("impressions", "Impressionen"),
      clicks: count("clicks", "Klicks"),
      costCents: money("cost", "Kosten"),
      conversions: count("conversions", "Conversions"),
      conversionValueCents: money("conversionValue", "Conversion-Wert"),
      reach: count("reach", "Reichweite"),
    };
    if (values.clicks !== null && values.impressions !== null && values.clicks > values.impressions) problems.push("mehr Klicks als Impressionen");
    const label = cols.entity >= 0 ? cell("entity") || null : null;
    if (cols.entity >= 0 && !label) problems.push("die Kampagne fehlt");
    if (problems.length) {
      errors.push({ line: source.line, message: `${problems.join("; ")}.`.replace(/^./, (c) => c.toUpperCase()) });
      continue;
    }
    const entityKey = entityKeyOf(label);
    const key = `${isoDay(date)}|${entityKey}`;
    const first = seen.get(key);
    if (first !== undefined) {
      errors.push({ line: source.line, message: `Der ${formatDay(date)}${label ? ` für „${label}“` : ""} steht schon in Zeile ${first}.` });
      continue;
    }
    seen.set(key, source.line);
    rows.push({ line: source.line, date: isoDay(date), entityKey, entityLabel: label, ...values });
  }
  return { rows, errors, skipped, rounded, emptyValues };
}

function sameValues(existing: MetricValues, incoming: MetricValues): boolean {
  // Leere Zellen überschreiben nichts: Verglichen werden nur Werte, die die Datei tatsächlich nennt.
  return METRIC_FIELDS.every((f) => incoming[f] === null || existing[f] === incoming[f]);
}

async function buildPreview(client: Db, input: ImportInput): Promise<{ preview: ImportPreview; platform: AdsPlatform; companyId: string; itemTitle: string; accountName: string }> {
  if (Buffer.byteLength(input.text, "utf8") > MAX_IMPORT_BYTES) throw new ActionError("Die Datei ist größer als 3 MB. Bitte in kleineren Zeiträumen exportieren.");
  const link = await linkedAccount(client, input);
  const platform = link.adsAccount.platform as AdsPlatform;
  const table = parseCsv(input.text);
  const parsed = readImport(table, input.mapping, input.today);
  const fileHash = createHash("sha256").update(input.text).digest("hex");
  const dates = parsed.rows.map((r) => r.date).sort();
  const period = dates.length ? { from: dates[0], to: dates[dates.length - 1] } : null;
  const existing = period
    ? await client.metricDaily.findMany({ where: { platform, scopeKey: link.adsAccountId, date: { gte: parseDay(period.from)!, lte: parseDay(period.to)! } } })
    : [];
  const byKey = new Map(existing.map((e) => [`${isoDay(e.date)}|${e.entityKey}`, e]));
  const rows: ImportRow[] = parsed.rows.map((row) => {
    const before = byKey.get(`${row.date}|${row.entityKey}`);
    return { ...row, state: !before ? "NEW" : sameValues(before, row) ? "SAME" : "CHANGED" };
  });
  const earlier = await client.importBatch.findFirst({ where: { kind: IMPORT_KIND[platform], fileHash, scopeKey: link.adsAccountId, status: "COMMITTED" }, orderBy: { committedAt: "desc" } });
  // Schlüsselreihenfolge ist in gespeichertem JSON nicht verlässlich – deshalb Feld für Feld vergleichen.
  const stored = (earlier?.mapping ?? {}) as Record<string, unknown>;
  const wanted = cleanMapping(input.mapping);
  const sameMapping = earlier ? IMPORT_FIELDS.every((f) => (stored[f.key] ?? null) === (wanted[f.key] ?? null)) : false;
  const preview: ImportPreview = {
    fileHash,
    fileName: input.fileName,
    delimiter: table.delimiter,
    headers: table.headers,
    mapping: cleanMapping(input.mapping),
    rowsTotal: table.rows.length,
    rows,
    errors: parsed.errors,
    skipped: parsed.skipped,
    counts: {
      fresh: rows.filter((r) => r.state === "NEW").length,
      changed: rows.filter((r) => r.state === "CHANGED").length,
      same: rows.filter((r) => r.state === "SAME").length,
      failed: parsed.errors.length,
      skipped: parsed.skipped.length,
      rounded: parsed.rounded,
      emptyValues: parsed.emptyValues,
    },
    period,
    repeated: earlier && sameMapping ? { batchId: earlier.id, committedAt: earlier.committedAt?.toISOString() ?? null, fileName: earlier.fileName } : null,
  };
  return { preview, platform, companyId: link.orderItem.order.companyId, itemTitle: link.orderItem.title, accountName: link.adsAccount.name };
}

function cleanMapping(mapping: ImportMapping): ImportMapping {
  const out: ImportMapping = {};
  for (const field of IMPORT_FIELDS) if (mapping[field.key]) out[field.key] = mapping[field.key];
  return out;
}

/** Prüft eine Datei, ohne etwas zu speichern: was käme neu, was würde berichtigt, was passt nicht? */
export async function previewImport(input: ImportInput): Promise<ImportPreview> {
  return (await buildPreview(db, input)).preview;
}

export interface ImportResult {
  batchId: string;
  /** true: Die Datei war schon übernommen – es wurde nichts geändert. */
  repeated: boolean;
  imported: number;
  updated: number;
  unchanged: number;
  failed: number;
}

/**
 * Übernimmt die fehlerfreien Zeilen. Jede Zeile hat je Konto, Tag und Kampagne genau einen Platz;
 * ein wiederholter Import legt deshalb nichts doppelt an. Fehlerhafte Zeilen werden nur
 * übergangen, wenn das ausdrücklich gewünscht ist.
 */
export async function commitImport(input: ImportInput & { skipFailed?: boolean }, actor: AdsActor): Promise<ImportResult> {
  return db.$transaction(
    async (tx) => {
      // Gleichzeitige Importe für dasselbe Konto laufen nacheinander.
      await tx.$queryRaw`SELECT id FROM "AdsAccount" WHERE id = ${input.accountId} FOR UPDATE`;
      const { preview, platform, companyId, accountName } = await buildPreview(tx, input);
      // Dieselbe Datei noch einmal: nichts zu tun – außer es wurden seither Tageswerte entfernt oder
      // von Hand geändert. Dann stellt der Import sie wieder her, statt „unverändert“ zu melden.
      if (preview.repeated && preview.counts.fresh + preview.counts.changed === 0) return { batchId: preview.repeated.batchId, repeated: true, imported: 0, updated: 0, unchanged: preview.rows.length, failed: preview.errors.length };
      if (preview.rows.length === 0) throw new ActionError("Die Datei enthält keine Zeile, die sich übernehmen lässt. Bitte die Zuordnung und den Fehlerbericht prüfen.");
      if (preview.errors.length && !input.skipFailed) throw new ActionError(`${preview.errors.length} ${preview.errors.length === 1 ? "Zeile ist" : "Zeilen sind"} fehlerhaft. Berichtigen Sie die Datei oder übernehmen Sie ausdrücklich nur die fehlerfreien Zeilen.`);
      const batch = await tx.importBatch.create({
        data: {
          kind: IMPORT_KIND[platform],
          fileName: input.fileName.slice(0, 200),
          fileHash: preview.fileHash,
          scopeKey: input.accountId,
          mapping: preview.mapping,
          status: "COMMITTED",
          rowsTotal: preview.rowsTotal,
          rowsImported: preview.counts.fresh + preview.counts.changed,
          rowsSkipped: preview.counts.same + preview.counts.skipped,
          rowsFailed: preview.counts.failed,
          errors: preview.errors.slice(0, 200) as unknown as object,
          createdById: actor.userId,
          committedAt: new Date(),
        },
      });
      const fresh = preview.rows.filter((r) => r.state === "NEW");
      if (fresh.length) {
        await tx.metricDaily.createMany({
          data: fresh.map((r) => ({ platform, adsAccountId: input.accountId, orderItemId: input.orderItemId, scopeKey: input.accountId, date: parseDay(r.date)!, entityKey: r.entityKey, entityLabel: r.entityLabel, ...pickValues(r), source: "CSV", importBatchId: batch.id })),
          skipDuplicates: true,
        });
      }
      for (const row of preview.rows.filter((r) => r.state === "CHANGED")) {
        const known = Object.fromEntries(METRIC_FIELDS.filter((f) => row[f] !== null).map((f) => [f, row[f]]));
        await tx.metricDaily.update({
          where: { platform_scopeKey_date_entityKey: { platform, scopeKey: input.accountId, date: parseDay(row.date)!, entityKey: row.entityKey } },
          data: { ...known, entityLabel: row.entityLabel ?? undefined, source: "CSV", importBatchId: batch.id },
        });
      }
      await audit(
        {
          actorUserId: actor.userId,
          actorLabel: actor.label,
          action: "ads.import",
          entityType: "ImportBatch",
          entityId: batch.id,
          summary: `Werbedaten für „${accountName}“ aus „${input.fileName}“ übernommen: ${preview.counts.fresh} neu, ${preview.counts.changed} berichtigt, ${preview.counts.same} unverändert, ${preview.counts.failed} fehlerhaft`,
          after: { period: preview.period, counts: preview.counts },
          companyId,
          orderId: input.orderId,
        },
        tx,
      );
      return { batchId: batch.id, repeated: false, imported: preview.counts.fresh, updated: preview.counts.changed, unchanged: preview.counts.same, failed: preview.counts.failed };
    },
    { timeout: 60000, maxWait: 15000 },
  );
}

// ── Auswertung: Tageswerte, Summen, Datenstand ──────────────────────────────

export interface DayTotal extends MetricValues {
  date: string;
  /** Herkunft der Werte dieses Tages. */
  sources: string[];
}

interface MetricRowLike extends MetricValues {
  date: Date;
  entityKey: string;
  source: string;
}

function addKnown(a: number | null, b: number | null): number | null {
  return a === null ? b : b === null ? a : a + b;
}

/**
 * Tagessummen eines Kontos. Liegen für einen Tag Kampagnenzeilen und eine Kontozeile vor, zählen
 * die Kampagnenzeilen – sonst würde doppelt gerechnet. Unbekannte Werte bleiben unbekannt.
 */
export function dailyTotals(rows: MetricRowLike[]): DayTotal[] {
  const byDate = new Map<string, MetricRowLike[]>();
  for (const row of rows) {
    const key = isoDay(row.date);
    byDate.set(key, [...(byDate.get(key) ?? []), row]);
  }
  return [...byDate.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([date, list]) => {
      const detailed = list.filter((r) => r.entityKey !== "");
      const used = detailed.length ? detailed : list;
      const total: DayTotal = { date, impressions: null, clicks: null, costCents: null, conversions: null, conversionValueCents: null, reach: null, sources: [...new Set(used.map((r) => r.source))] };
      for (const row of used) for (const field of METRIC_FIELDS) total[field] = addKnown(total[field], row[field]);
      // Für einen Messwert, der an diesem Tag bei einer Kampagne fehlt, ist die Tagessumme nicht vollständig bekannt.
      for (const field of ["conversions", "costCents"] as const) if (used.some((r) => r[field] === null)) total[field] = null;
      return total;
    });
}

export interface PeriodTotals extends MetricValues {
  from: string;
  to: string;
  /** Tage im Zeitraum, Tage mit Daten und Tage, an denen einzelne Werte fehlen. */
  days: number;
  daysWithData: number;
  missingDays: string[];
  costMissingDays: number;
  conversionMissingDays: number;
}

export function sumPeriod(days: DayTotal[], from: Date, to: Date): PeriodTotals {
  const inRange = days.filter((d) => d.date >= isoDay(from) && d.date <= isoDay(to));
  const total: PeriodTotals = { from: isoDay(from), to: isoDay(to), days: daysBetween(from, to) + 1, daysWithData: inRange.length, missingDays: [], costMissingDays: 0, conversionMissingDays: 0, impressions: null, clicks: null, costCents: null, conversions: null, conversionValueCents: null, reach: null };
  const have = new Set(inRange.map((d) => d.date));
  for (let d = from; d.getTime() <= to.getTime(); d = addDays(d, 1)) if (!have.has(isoDay(d))) total.missingDays.push(isoDay(d));
  for (const dayTotal of inRange) {
    for (const field of METRIC_FIELDS) total[field] = addKnown(total[field], dayTotal[field]);
    if (dayTotal.costCents === null) total.costMissingDays++;
    if (dayTotal.conversions === null) total.conversionMissingDays++;
  }
  return total;
}

export async function accountDays(accountIds: string[], from: Date, to: Date, client: Db = db): Promise<DayTotal[]> {
  if (!accountIds.length) return [];
  const rows = await client.metricDaily.findMany({ where: { adsAccountId: { in: accountIds }, date: { gte: from, lte: to } }, orderBy: { date: "asc" } });
  // Je Konto getrennt verdichten, dann je Tag addieren.
  const perAccount = accountIds.map((id) => dailyTotals(rows.filter((r) => r.adsAccountId === id)));
  const merged = new Map<string, DayTotal>();
  for (const list of perAccount) {
    for (const d of list) {
      const have = merged.get(d.date);
      if (!have) merged.set(d.date, { ...d });
      else {
        for (const field of METRIC_FIELDS) have[field] = field === "conversions" || field === "costCents" ? (have[field] === null || d[field] === null ? null : have[field]! + d[field]!) : addKnown(have[field], d[field]);
        have.sources = [...new Set([...have.sources, ...d.sources])];
      }
    }
  }
  return [...merged.values()].sort((a, b) => (a.date < b.date ? -1 : 1));
}

export interface CampaignTotals extends MetricValues {
  entityKey: string;
  label: string;
  days: number;
  conversionMissingDays: number;
}

export async function campaignTotals(accountIds: string[], from: Date, to: Date, client: Db = db): Promise<CampaignTotals[]> {
  if (!accountIds.length) return [];
  const rows = await client.metricDaily.findMany({ where: { adsAccountId: { in: accountIds }, date: { gte: from, lte: to } }, orderBy: { date: "asc" } });
  const map = new Map<string, CampaignTotals>();
  for (const row of rows) {
    const entry = map.get(row.entityKey) ?? { entityKey: row.entityKey, label: row.entityLabel ?? (row.entityKey ? row.entityKey : "Konto gesamt"), days: 0, conversionMissingDays: 0, impressions: null, clicks: null, costCents: null, conversions: null, conversionValueCents: null, reach: null };
    entry.days++;
    if (row.entityLabel) entry.label = row.entityLabel;
    if (row.conversions === null) entry.conversionMissingDays++;
    for (const field of METRIC_FIELDS) entry[field] = addKnown(entry[field], row[field]);
    map.set(row.entityKey, entry);
  }
  return [...map.values()].sort((a, b) => (b.costCents ?? -1) - (a.costCents ?? -1));
}

export interface AccountStatus {
  id: string;
  name: string;
  externalId: string | null;
  connection: string;
  lastSyncAt: Date | null;
  lastSyncError: string | null;
  rows: number;
  firstDate: Date | null;
  lastDate: Date | null;
  /** Tage seit dem letzten Tag mit Daten (gestern = 1). */
  behindDays: number | null;
  lastImport: { fileName: string; at: Date | null; rowsImported: number; rowsFailed: number } | null;
  sources: string[];
}

/** Datenstand je Konto: von wann bis wann gibt es Werte, woher stammen sie, ist das Konto verbunden? */
export async function accountStatus(accountIds: string[], today: Date, client: Db = db): Promise<AccountStatus[]> {
  if (!accountIds.length) return [];
  const [accounts, ranges, sources, batches] = await Promise.all([
    client.adsAccount.findMany({ where: { id: { in: accountIds } }, orderBy: { createdAt: "asc" } }),
    client.metricDaily.groupBy({ by: ["adsAccountId"], where: { adsAccountId: { in: accountIds } }, _min: { date: true }, _max: { date: true }, _count: { _all: true } }),
    client.metricDaily.groupBy({ by: ["adsAccountId", "source"], where: { adsAccountId: { in: accountIds } }, _count: { _all: true } }),
    client.importBatch.findMany({ where: { scopeKey: { in: accountIds }, status: "COMMITTED" }, orderBy: { committedAt: "desc" } }),
  ]);
  return accounts.map((a) => {
    const range = ranges.find((r) => r.adsAccountId === a.id);
    const last = batches.find((b) => b.scopeKey === a.id);
    const lastDate = range?._max.date ?? null;
    return {
      id: a.id,
      name: a.name,
      externalId: a.externalId,
      connection: a.connection,
      lastSyncAt: a.lastSyncAt,
      lastSyncError: a.lastSyncError,
      rows: range?._count._all ?? 0,
      firstDate: range?._min.date ?? null,
      lastDate,
      behindDays: lastDate ? daysBetween(lastDate, today) : null,
      lastImport: last ? { fileName: last.fileName, at: last.committedAt, rowsImported: last.rowsImported, rowsFailed: last.rowsFailed } : null,
      sources: sources.filter((s) => s.adsAccountId === a.id).map((s) => s.source),
    };
  });
}

// ── Hinweise ────────────────────────────────────────────────────────────────

export interface AdsAlert {
  key: string;
  tone: "warn" | "bad" | "info";
  title: string;
  detail: string;
  /** Woher die Aussage stammt und wie aktuell sie ist. */
  source: string;
  period: string | null;
  compare: string | null;
  dataAsOf: string | null;
}

const periodText = (from: Date, to: Date) => `${formatDay(from)} bis ${formatDay(to)}`;

/**
 * Hinweise aus den vorhandenen Daten: fehlender Zugang, veralteter Stand, Lücken, Ausgabensprünge,
 * ausbleibende oder nicht gemessene Conversions. Jeder Hinweis nennt Quelle, Zeitraum,
 * Vergleichszeitraum und den letzten Datenstand. Für Google und Meta gleich.
 */
export async function adsAlerts(context: Pick<AdsContext, "platform" | "accounts" | "grants">, today: Date, client: Db = db): Promise<AdsAlert[]> {
  const platform = PLATFORM_LABEL[context.platform];
  const alerts: AdsAlert[] = [];
  const grant = context.grants.find((g) => g.required) ?? context.grants[0] ?? null;
  if (!grant) alerts.push({ key: "no-grant", tone: "warn", title: `Für ${platform} ist kein Kontozugang hinterlegt`, detail: "In der Zugangsübersicht des Auftrags fehlt der Zugang zum Werbekonto. Ohne ihn lässt sich nicht sagen, ob die Agentur im Konto arbeiten kann.", source: "Zugangsübersicht des Auftrags", period: null, compare: null, dataAsOf: null });
  else if (grant.status !== "ACTIVE")
    alerts.push({
      key: "no-access",
      tone: grant.status === "PROBLEM" || grant.status === "REVOKED" ? "bad" : "warn",
      title: `Der Zugang zum ${platform}-Konto besteht nicht`,
      detail: grant.status === "NOT_REQUESTED" ? "Der Zugang wurde noch nicht angefragt." : grant.status === "REQUESTED" ? "Der Zugang ist angefragt, aber noch nicht eingerichtet." : grant.status === "INVITED" ? "Die Einladung liegt vor, wurde aber noch nicht bestätigt." : grant.status === "PROBLEM" ? "Der Zugriff ist gestört." : "Der Zugriff wurde entzogen.",
      source: "Zugangsübersicht des Auftrags",
      period: null,
      compare: null,
      dataAsOf: grant.lastCheckedAt ? `zuletzt geprüft am ${formatDay(grant.lastCheckedAt)}` : "noch nie geprüft",
    });
  if (!context.accounts.length) {
    alerts.push({ key: "no-account", tone: "warn", title: "Kein Werbekonto zugeordnet", detail: "Ohne zugeordnetes Konto gibt es keine Werbedaten. Ordnen Sie das Konto unter „Werbedaten“ zu.", source: "Kontozuordnung", period: null, compare: null, dataAsOf: null });
    return alerts;
  }
  const ids = context.accounts.map((a) => a.id);
  const status = await accountStatus(ids, today, client);
  const lastDate = status.map((s) => s.lastDate).filter((d): d is Date => !!d).sort((a, b) => b.getTime() - a.getTime())[0] ?? null;
  const origin = [...new Set(status.flatMap((s) => s.sources))].map((s) => SOURCE_LABEL[s] ?? s).join(", ") || "keine Daten";
  if (!lastDate) {
    alerts.push({ key: "no-data", tone: "warn", title: "Es liegen noch keine Werbedaten vor", detail: "Das Konto ist nicht verbunden. Daten entstehen durch den CSV-Import oder die Pflege von Hand.", source: "Werbedaten des Kontos", period: null, compare: null, dataAsOf: null });
    return alerts;
  }
  const asOf = `Datenstand ${formatDay(lastDate)} (${origin})`;
  const behind = daysBetween(lastDate, today);
  if (behind > 3) alerts.push({ key: "stale", tone: behind > 10 ? "bad" : "warn", title: `Seit ${behind} Tagen keine neuen Daten`, detail: `Der letzte Tag mit Werten ist der ${formatDay(lastDate)}. Aussagen über die Zeit danach sind nicht möglich.`, source: origin, period: null, compare: null, dataAsOf: asOf });

  const from = addDays(lastDate, -27);
  const days = await accountDays(ids, from, lastDate, client);
  const recentFrom = addDays(lastDate, -6);
  const priorFrom = addDays(lastDate, -13);
  const priorTo = addDays(lastDate, -7);
  const recent = sumPeriod(days, recentFrom, lastDate);
  const prior = sumPeriod(days, priorFrom, priorTo);
  const window = sumPeriod(days, from, lastDate);
  const firstInWindow = days[0] ? parseDay(days[0].date)! : lastDate;
  const gaps = window.missingDays.filter((d) => d > isoDay(firstInWindow));
  if (gaps.length) alerts.push({ key: "gaps", tone: "warn", title: `Für ${gaps.length} ${gaps.length === 1 ? "Tag fehlen" : "Tage fehlen"} die Daten`, detail: `Ohne Werte: ${gaps.slice(0, 6).map((d) => formatDay(parseDay(d))).join(", ")}${gaps.length > 6 ? " und weitere" : ""}. Diese Tage zählen in Summen nicht als 0, sondern fehlen.`, source: origin, period: periodText(firstInWindow, lastDate), compare: null, dataAsOf: asOf });

  if (recent.costCents !== null && prior.costCents !== null && recent.daysWithData >= 5 && prior.daysWithData >= 5 && prior.costCents > 0) {
    const diff = recent.costCents - prior.costCents;
    const ratio = diff / prior.costCents;
    if (Math.abs(ratio) >= 0.4 && Math.abs(diff) >= 2000)
      alerts.push({ key: "spend-jump", tone: "warn", title: `Ausgaben ${diff > 0 ? "deutlich gestiegen" : "deutlich gesunken"}: ${diff > 0 ? "+" : "−"}${Math.round(Math.abs(ratio) * 100)} %`, detail: `${formatMoney(recent.costCents)} in den letzten sieben Tagen mit Daten gegenüber ${formatMoney(prior.costCents)} in den sieben Tagen davor.`, source: origin, period: periodText(recentFrom, lastDate), compare: periodText(priorFrom, priorTo), dataAsOf: asOf });
  }
  if (recent.conversionMissingDays > 0) alerts.push({ key: "conversions-unknown", tone: "warn", title: `Für ${recent.conversionMissingDays} ${recent.conversionMissingDays === 1 ? "Tag" : "Tage"} liegen keine Conversion-Werte vor`, detail: "Für diese Tage ist nicht bekannt, ob es Conversions gab. Sie werden nicht als 0 gewertet; Kosten je Conversion sind für den Zeitraum deshalb nicht belastbar.", source: origin, period: periodText(recentFrom, lastDate), compare: null, dataAsOf: asOf });
  else if (recent.conversions === 0 && (recent.clicks ?? 0) >= 30 && (prior.conversions ?? 0) > 0)
    alerts.push({ key: "no-conversions", tone: "bad", title: "Keine Conversions trotz Klicks", detail: `${recent.clicks} Klicks ohne Conversion in den letzten sieben Tagen; im Vergleichszeitraum waren es ${prior.conversions}. Bitte die Conversion-Messung prüfen.`, source: origin, period: periodText(recentFrom, lastDate), compare: periodText(priorFrom, priorTo), dataAsOf: asOf });
  return alerts;
}
