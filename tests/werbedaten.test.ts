import { beforeAll, describe, expect, it } from "vitest";
import { addDays, day, isoDay } from "@/lib/dates";
import {
  accountDays,
  accountStatus,
  addAdsAccount,
  adsAlerts,
  adsContext,
  commitImport,
  dailyTotals,
  deleteMetric,
  entityKeyOf,
  guessMapping,
  parseCsv,
  parseImportDate,
  parseLocaleNumber,
  previewImport,
  saveManualMetric,
  sumPeriod,
  unlinkAdsAccount,
  type ImportMapping,
} from "@/server/ads-data";
import type { BaseData } from "../prisma/seed/base";
import { createCustomer, SECOND_CUSTOMER, type Customer } from "../prisma/seed/scenario";
import { actor, db, freshBase, mainOrder, type MainOrder } from "./helpers";

// Abnahme 12: Ein CSV-Import lässt sich prüfen und ohne Verdopplung wiederholen. Fehlende
// Messwerte werden nicht als null ausgegeben. Ein fehlender Kontozugang wird sichtbar gemeldet.
// Die Tests bauen aufeinander auf (ein Auftrag, ein Konto).

const TODAY = day(2026, 12, 4);
const MAPPING: ImportMapping = { date: "Tag", entity: "Kampagne", impressions: "Impressionen", clicks: "Klicks", cost: "Kosten", conversions: "Conversions" };

// Bericht mit Vorspann, deutschen Zahlen, leeren Zellen, drei fehlerhaften Zeilen und Summenzeile.
const REPORT = [
  "Kampagnenbericht",
  "1. November 2026 - 3. November 2026",
  "Tag;Kampagne;Impressionen;Klicks;Kosten;Conversions",
  "01.11.2026;Gartenbau Bonn – Suche;1.204;61;48,90;3",
  "01.11.2026;Gartenpflege – Suche;640;22;19,40;",
  "02.11.2026;Gartenbau Bonn – Suche;1.118;55;44,10;--",
  "02.11.2026;Gartenpflege – Suche;590;25;21,75;1",
  "03.11.2026;Gartenbau Bonn – Suche;abc;50;40,00;2",
  "32.11.2026;Gartenbau Bonn – Suche;900;40;30,00;1",
  "02.11.2026;Gartenpflege – Suche;590;25;21,75;1",
  "Gesamt;;4.142;188;164,15;7",
].join("\n");

let base: BaseData;
let main: MainOrder;
let other: Customer;
let itemId: string;
let accountId: string;

const jonas = () => actor(base.users.lead);
const importInput = (text: string, fileName = "bericht-november.csv", mapping: ImportMapping = MAPPING) => ({ orderId: main.orderId, orderItemId: itemId, accountId, fileName, text, mapping, today: TODAY });
const metric = (date: Date, entityKey: string) => db.metricDaily.findUnique({ where: { platform_scopeKey_date_entityKey: { platform: "GOOGLE_ADS", scopeKey: accountId, date, entityKey } } });

beforeAll(async () => {
  base = await freshBase();
  main = await mainOrder(base);
  other = await createCustomer({ ...SECOND_CUSTOMER, accountManagerId: base.users.lead.id });
  const item = await db.orderItem.findFirstOrThrow({ where: { orderId: main.orderId, domain: "GOOGLE_ADS", costKind: "FEE" } });
  itemId = item.id;
});

describe("Zahlen, Daten und Dateien lesen", () => {
  it("liest deutsche und englische Zahlen; leere Zellen bleiben unbekannt", () => {
    expect(parseLocaleNumber("1.234,56")).toBe(1234.56);
    expect(parseLocaleNumber("1,234.56")).toBe(1234.56);
    expect(parseLocaleNumber("1.234")).toBe(1234);
    expect(parseLocaleNumber("1.234.567")).toBe(1234567);
    expect(parseLocaleNumber("0,125")).toBe(0.125);
    expect(parseLocaleNumber("12,5")).toBe(12.5);
    expect(parseLocaleNumber("48,90 €")).toBe(48.9);
    expect(parseLocaleNumber("0")).toBe(0);
    for (const empty of ["", "  ", "-", "--", "–", "n/a"]) expect(parseLocaleNumber(empty)).toBeNull();
    expect(parseLocaleNumber("abc")).toBeUndefined();
    expect(parseLocaleNumber("12a")).toBeUndefined();
  });

  it("liest die üblichen Datumsformen und lehnt unmögliche Tage ab", () => {
    for (const value of ["03.11.2026", "3.11.2026", "2026-11-03", "3.11.26", "2026/11/03"]) expect(isoDay(parseImportDate(value)!)).toBe("2026-11-03");
    expect(parseImportDate("32.11.2026")).toBeNull();
    expect(parseImportDate("31.02.26")).toBeNull();
    expect(parseImportDate("Gesamt")).toBeNull();
  });

  it("bildet aus dem Kampagnennamen einen stabilen Schlüssel", () => {
    expect(entityKeyOf("Gartenbau Bonn – Suche")).toBe("gartenbau-bonn-suche");
    expect(entityKeyOf("  Gartenpflege – Suche ")).toBe("gartenpflege-suche");
    expect(entityKeyOf("Käufe & Größen")).toBe("kaeufe-groessen");
    expect(entityKeyOf(null)).toBe("");
  });

  it("erkennt Trennzeichen, Vorspann und Kopfzeile und schlägt die Zuordnung vor", () => {
    const table = parseCsv(`﻿${REPORT}`);
    expect(table.delimiter).toBe(";");
    expect(table.headerLine).toBe(3);
    expect(table.headers).toEqual(["Tag", "Kampagne", "Impressionen", "Klicks", "Kosten", "Conversions"]);
    expect(table.rows).toHaveLength(8);
    expect(table.rows[0].line).toBe(4);
    expect(guessMapping(table.headers)).toEqual(MAPPING);

    const english = parseCsv('Day,Campaign,Impr.,Clicks,Cost,Conversions\n2026-11-01,"Brand, exact",1204,61,48.90,3\n');
    expect(english.delimiter).toBe(",");
    expect(english.rows[0].cells[1]).toBe("Brand, exact");
    expect(guessMapping(english.headers)).toEqual({ date: "Day", entity: "Campaign", impressions: "Impr.", clicks: "Clicks", cost: "Cost", conversions: "Conversions" });
  });

  it("rechnet Tagessummen ohne Doppelzählung und ohne unbekannte Werte als 0", () => {
    const row = (entityKey: string, values: Partial<{ impressions: number | null; clicks: number | null; costCents: number | null; conversions: number | null }>) => ({ date: day(2026, 11, 1), entityKey, source: "CSV", impressions: null, clicks: null, costCents: null, conversions: null, conversionValueCents: null, reach: null, ...values });
    // Kampagnenzeilen und eine Kontozeile am selben Tag: gezählt werden die Kampagnen.
    const [mixed] = dailyTotals([row("", { clicks: 100, costCents: 9000 }), row("a", { clicks: 40, costCents: 3000, conversions: 2 }), row("b", { clicks: 20, costCents: 1500, conversions: 1 })]);
    expect(mixed.clicks).toBe(60);
    expect(mixed.costCents).toBe(4500);
    expect(mixed.conversions).toBe(3);
    // Fehlt der Wert bei einer Kampagne, ist die Tagessumme nicht bekannt – nicht „1“ und nicht „0“.
    const [partial] = dailyTotals([row("a", { clicks: 40, costCents: 3000, conversions: null }), row("b", { clicks: 20, costCents: 1500, conversions: 1 })]);
    expect(partial.conversions).toBeNull();
    expect(partial.clicks).toBe(60);
  });
});

describe("Kontozuordnung und fehlender Zugang", () => {
  it("meldet sichtbar, dass Konto und Zugang fehlen", async () => {
    const context = await adsContext(main.orderId, "GOOGLE_ADS");
    expect(context.workItem?.id).toBe(itemId);
    expect(context.accounts).toHaveLength(0);
    const alerts = await adsAlerts(context, TODAY);
    expect(alerts.map((a) => a.key)).toContain("no-account");
    // Der Zugang zum Werbekonto ist noch nicht eingerichtet (oder gar nicht hinterlegt).
    const access = alerts.find((a) => a.key === "no-access" || a.key === "no-grant");
    expect(access).toBeTruthy();
    expect(access!.source).toBe("Zugangsübersicht des Auftrags");
  });

  it("ordnet ein Konto zu – als nicht verbunden, ohne Doppel", async () => {
    await expect(addAdsAccount({ orderId: main.orderId, orderItemId: itemId, platform: "GOOGLE_ADS", name: "Lindgrün", externalId: "12345" }, jonas())).rejects.toThrow(/zehn Ziffern/);
    const first = await addAdsAccount({ orderId: main.orderId, orderItemId: itemId, platform: "GOOGLE_ADS", name: "Lindgrün Gartenbau", externalId: "732 118 4409" }, jonas());
    expect(first.created).toBe(true);
    expect(first.account.externalId).toBe("732-118-4409");
    expect(first.account.connection).toBe("NOT_CONNECTED");
    expect(first.account.lastSyncAt).toBeNull();
    accountId = first.account.id;
    const again = await addAdsAccount({ orderId: main.orderId, orderItemId: itemId, platform: "GOOGLE_ADS", name: "Lindgrün Gartenbau", externalId: "732-118-4409" }, jonas());
    expect(again.created).toBe(false);
    expect(again.linked).toBe(false);
    expect(await db.adsAccount.count()).toBe(1);
    expect(await db.adsAccountLink.count()).toBe(1);
  });

  it("gibt eine Kontonummer nicht an einen zweiten Kunden und nicht an fremde Aufträge", async () => {
    await db.adsAccount.create({ data: { companyId: other.company.id, platform: "GOOGLE_ADS", name: "Morgenrot", externalId: "555-000-1111" } });
    await expect(addAdsAccount({ orderId: main.orderId, orderItemId: itemId, platform: "GOOGLE_ADS", name: "Fremd", externalId: "5550001111" }, jonas())).rejects.toThrow(/anderen Kunden/);
    const website = await db.orderItem.findFirstOrThrow({ where: { orderId: main.orderId, domain: { not: "GOOGLE_ADS" } } });
    await expect(addAdsAccount({ orderId: main.orderId, orderItemId: website.id, platform: "GOOGLE_ADS", name: "Falsch" }, jonas())).rejects.toThrow(/gehört nicht zu diesem Auftrag/);
    await expect(previewImport({ ...importInput(REPORT), orderId: "fremder-auftrag" })).rejects.toThrow(/nicht zugeordnet/);
  });

  it("zeigt den Stand ehrlich: nicht verbunden, noch keine Daten", async () => {
    const [status] = await accountStatus([accountId], TODAY);
    expect(status.connection).toBe("NOT_CONNECTED");
    expect(status.rows).toBe(0);
    expect(status.lastDate).toBeNull();
    expect(status.behindDays).toBeNull();
    const alerts = await adsAlerts(await adsContext(main.orderId, "GOOGLE_ADS"), TODAY);
    expect(alerts.map((a) => a.key)).toContain("no-data");
    expect(alerts.map((a) => a.key)).not.toContain("no-account");
  });
});

describe("CSV-Import prüfen, übernehmen und wiederholen", () => {
  it("prüft die Datei, ohne etwas zu speichern", async () => {
    const preview = await previewImport(importInput(REPORT));
    expect(preview.rowsTotal).toBe(8);
    expect(preview.counts).toMatchObject({ fresh: 4, changed: 0, same: 0, failed: 3, skipped: 1, emptyValues: 2 });
    expect(preview.period).toEqual({ from: "2026-11-01", to: "2026-11-02" });
    expect(preview.repeated).toBeNull();
    // Fehlerbericht je Zeile der Datei
    expect(preview.errors.map((e) => e.line)).toEqual([8, 9, 10]);
    expect(preview.errors[0].message).toMatch(/Impressionen „abc“ ist keine Zahl/);
    expect(preview.errors[1].message).toMatch(/Datum „32\.11\.2026“ ist nicht lesbar/);
    expect(preview.errors[2].message).toMatch(/steht schon in Zeile 7/);
    expect(preview.skipped).toEqual([{ line: 11, message: "Summenzeile übersprungen." }]);
    // Leere Zellen sind unbekannt, nicht 0
    expect(preview.rows.find((r) => r.line === 5)!.conversions).toBeNull();
    expect(preview.rows.find((r) => r.line === 6)!.conversions).toBeNull();
    expect(preview.rows.find((r) => r.line === 4)).toMatchObject({ date: "2026-11-01", entityKey: "gartenbau-bonn-suche", impressions: 1204, clicks: 61, costCents: 4890, conversions: 3, state: "NEW" });
    expect(await db.metricDaily.count()).toBe(0);
    expect(await db.importBatch.count()).toBe(0);
  });

  it("verlangt eine vollständige Zuordnung", async () => {
    await expect(previewImport(importInput(REPORT, "x.csv", { entity: "Kampagne", clicks: "Klicks" }))).rejects.toThrow(/Spalte mit dem Tag/);
    await expect(previewImport(importInput(REPORT, "x.csv", { date: "Tag", entity: "Kampagne" }))).rejects.toThrow(/mindestens eine Spalte mit Messwerten/);
    await expect(previewImport(importInput(REPORT, "x.csv", { date: "Tag", clicks: "Gibt es nicht" }))).rejects.toThrow(/gibt es in der Datei nicht/);
    await expect(previewImport(importInput(REPORT, "x.csv", { date: "Tag", clicks: "Klicks", impressions: "Klicks" }))).rejects.toThrow(/zweimal zugeordnet/);
    await expect(previewImport(importInput("", "leer.csv"))).rejects.toThrow(/leer/);
  });

  it("übernimmt fehlerhafte Dateien nur auf ausdrücklichen Wunsch – und dann nur die fehlerfreien Zeilen", async () => {
    await expect(commitImport(importInput(REPORT), jonas())).rejects.toThrow(/3 Zeilen sind fehlerhaft/);
    expect(await db.metricDaily.count()).toBe(0);
    const result = await commitImport({ ...importInput(REPORT), skipFailed: true }, jonas());
    expect(result).toMatchObject({ repeated: false, imported: 4, updated: 0, unchanged: 0, failed: 3 });
    expect(await db.metricDaily.count()).toBe(4);
    const batch = await db.importBatch.findUniqueOrThrow({ where: { id: result.batchId } });
    expect(batch).toMatchObject({ kind: "GOOGLE_ADS_CSV", status: "COMMITTED", scopeKey: accountId, rowsTotal: 8, rowsImported: 4, rowsFailed: 3, createdById: base.users.lead.id });
    expect((batch.errors as { line: number }[]).map((e) => e.line)).toEqual([8, 9, 10]);
    expect(batch.committedAt).not.toBeNull();
  });

  it("gibt fehlende Messwerte nicht als 0 aus", async () => {
    const empty = await metric(day(2026, 11, 1), "gartenpflege-suche");
    expect(empty).toMatchObject({ impressions: 640, clicks: 22, costCents: 1940, source: "CSV", entityLabel: "Gartenpflege – Suche" });
    expect(empty!.conversions).toBeNull();
    expect((await metric(day(2026, 11, 2), "gartenbau-bonn-suche"))!.conversions).toBeNull();
    // Nicht zugeordnete Spalten bleiben ebenfalls leer
    expect(empty!.conversionValueCents).toBeNull();
    expect(empty!.reach).toBeNull();

    const days = await accountDays([accountId], day(2026, 11, 1), day(2026, 11, 3));
    const period = sumPeriod(days, day(2026, 11, 1), day(2026, 11, 3));
    expect(period.costCents).toBe(4890 + 1940 + 4410 + 2175);
    expect(period.clicks).toBe(61 + 22 + 55 + 25);
    // Der 3. November fehlt ganz; an beiden anderen Tagen ist je ein Conversion-Wert unbekannt.
    expect(period.missingDays).toEqual(["2026-11-03"]);
    expect(period.daysWithData).toBe(2);
    expect(period.conversionMissingDays).toBe(2);
    expect(period.conversions).toBeNull();
    expect(period.reach).toBeNull();
  });

  it("wiederholt denselben Import ohne Verdopplung", async () => {
    const before = await db.metricDaily.findMany({ orderBy: { id: "asc" } });
    const preview = await previewImport(importInput(REPORT));
    expect(preview.repeated).not.toBeNull();
    expect(preview.counts).toMatchObject({ fresh: 0, changed: 0, same: 4 });
    const again = await commitImport({ ...importInput(REPORT), skipFailed: true }, jonas());
    expect(again).toMatchObject({ repeated: true, imported: 0, updated: 0, unchanged: 4 });
    expect(await db.metricDaily.findMany({ orderBy: { id: "asc" } })).toEqual(before);
    expect(await db.importBatch.count()).toBe(1);
  });

  it("legt dieselben Tage auch aus einer anderen Datei nicht doppelt an", async () => {
    // Andere Datei (andere Spaltenfolge, englische Zahlen), dieselben Tage und Kampagnen.
    const other = ["Kampagne,Tag,Klicks,Impressionen,Kosten,Conversions", '"Gartenbau Bonn – Suche",2026-11-01,61,1204,48.90,3', '"Gartenpflege – Suche",2026-11-01,22,640,19.40,', '"Gartenbau Bonn – Suche",2026-11-02,55,1118,44.10,', '"Gartenpflege – Suche",2026-11-02,25,590,21.75,1'].join("\n");
    const preview = await previewImport(importInput(other, "export-en.csv"));
    expect(preview.repeated).toBeNull();
    expect(preview.counts).toMatchObject({ fresh: 0, changed: 0, same: 4, failed: 0 });
    const result = await commitImport(importInput(other, "export-en.csv"), jonas());
    expect(result).toMatchObject({ repeated: false, imported: 0, updated: 0, unchanged: 4 });
    expect(await db.metricDaily.count()).toBe(4);
  });

  it("berichtigt Werte aus einer korrigierten Datei; leere Zellen überschreiben nichts", async () => {
    const corrected = ["Tag;Kampagne;Impressionen;Klicks;Kosten;Conversions", "01.11.2026;Gartenbau Bonn – Suche;;63;48,90;3", "01.11.2026;Gartenpflege – Suche;640;22;19,40;2", "03.11.2026;Gartenbau Bonn – Suche;1.050;50;40,00;2"].join("\n");
    const preview = await previewImport(importInput(corrected, "korrektur.csv"));
    expect(preview.counts).toMatchObject({ fresh: 1, changed: 2, same: 0, failed: 0 });
    // Zweimal gleichzeitig abgeschickt (Doppelklick): Nur ein Lauf schreibt, der andere erkennt die Wiederholung.
    const results = await Promise.all([commitImport(importInput(corrected, "korrektur.csv"), jonas()), commitImport(importInput(corrected, "korrektur.csv"), jonas())]);
    expect(results.filter((r) => r.repeated)).toHaveLength(1);
    expect(results.find((r) => !r.repeated)).toMatchObject({ imported: 1, updated: 2, unchanged: 0 });
    expect(await db.importBatch.count({ where: { fileName: "korrektur.csv" } })).toBe(1);
    expect(await db.metricDaily.count()).toBe(5);
    const bonn = await metric(day(2026, 11, 1), "gartenbau-bonn-suche");
    expect(bonn).toMatchObject({ clicks: 63, impressions: 1204, costCents: 4890, conversions: 3 });
    expect((await metric(day(2026, 11, 1), "gartenpflege-suche"))!.conversions).toBe(2);
    // Jetzt ist der 1. November vollständig, der 2. weiterhin nicht.
    const period = sumPeriod(await accountDays([accountId], day(2026, 11, 1), day(2026, 11, 3)), day(2026, 11, 1), day(2026, 11, 3));
    expect(period.missingDays).toEqual([]);
    expect(period.conversionMissingDays).toBe(1);
  });

  it("stellt einen entfernten Tageswert wieder her, wenn dieselbe Datei erneut importiert wird", async () => {
    const corrected = ["Tag;Kampagne;Impressionen;Klicks;Kosten;Conversions", "01.11.2026;Gartenbau Bonn – Suche;;63;48,90;3", "01.11.2026;Gartenpflege – Suche;640;22;19,40;2", "03.11.2026;Gartenbau Bonn – Suche;1.050;50;40,00;2"].join("\n");
    const removed = await metric(day(2026, 11, 3), "gartenbau-bonn-suche");
    await db.metricDaily.delete({ where: { id: removed!.id } });
    const preview = await previewImport(importInput(corrected, "korrektur.csv"));
    expect(preview.repeated).not.toBeNull();
    expect(preview.counts).toMatchObject({ fresh: 1, changed: 0 });
    const result = await commitImport(importInput(corrected, "korrektur.csv"), jonas());
    expect(result).toMatchObject({ repeated: false, imported: 1, updated: 0 });
    expect(await db.metricDaily.count()).toBe(5);
    expect((await metric(day(2026, 11, 3), "gartenbau-bonn-suche"))!.costCents).toBe(4000);
    // Danach ist die Datei wieder eine reine Wiederholung.
    expect(await commitImport(importInput(corrected, "korrektur.csv"), jonas())).toMatchObject({ repeated: true, imported: 0, updated: 0 });
    expect(await db.metricDaily.count()).toBe(5);
  });
});

describe("Pflege von Hand", () => {
  it("hält einen Tageswert fest – ohne Angabe bleibt ein Feld leer", async () => {
    const values = { impressions: null, clicks: 48, costCents: 3980, conversions: null, conversionValueCents: null, reach: null };
    const saved = await saveManualMetric({ orderId: main.orderId, orderItemId: itemId, accountId, date: day(2026, 11, 4), entityLabel: "Gartenbau Bonn – Suche", values, today: TODAY }, jonas());
    expect(saved.created).toBe(true);
    expect(saved.row).toMatchObject({ source: "MANUAL", clicks: 48, costCents: 3980, entityKey: "gartenbau-bonn-suche" });
    expect(saved.row.impressions).toBeNull();
    expect(saved.row.conversions).toBeNull();
    // Derselbe Tag noch einmal: berichtigt, nicht doppelt
    const again = await saveManualMetric({ orderId: main.orderId, orderItemId: itemId, accountId, date: day(2026, 11, 4), entityLabel: "Gartenbau Bonn – Suche", values: { ...values, conversions: 0 }, today: TODAY }, jonas());
    expect(again.created).toBe(false);
    expect(again.row.id).toBe(saved.row.id);
    // Eine ausdrücklich eingetragene 0 ist ein Messwert und bleibt 0.
    expect(again.row.conversions).toBe(0);
    expect(await db.metricDaily.count()).toBe(6);
  });

  it("lehnt leere, künftige und unmögliche Einträge ab", async () => {
    const none = { impressions: null, clicks: null, costCents: null, conversions: null, conversionValueCents: null, reach: null };
    const input = { orderId: main.orderId, orderItemId: itemId, accountId, date: day(2026, 11, 5), entityLabel: null, today: TODAY };
    await expect(saveManualMetric({ ...input, values: none }, jonas())).rejects.toThrow(/mindestens einen Wert/);
    await expect(saveManualMetric({ ...input, date: addDays(TODAY, 1), values: { ...none, clicks: 3 } }, jonas())).rejects.toThrow(/Zukunft/);
    await expect(saveManualMetric({ ...input, values: { ...none, clicks: 30, impressions: 10 } }, jonas())).rejects.toThrow(/mehr Klicks als Impressionen/);
    await expect(saveManualMetric({ ...input, values: { ...none, clicks: -1 } }, jonas())).rejects.toThrow(/nicht negative/);
    await expect(saveManualMetric({ ...input, orderId: "fremd", values: { ...none, clicks: 3 } }, jonas())).rejects.toThrow(/nicht zugeordnet/);
    expect(await db.metricDaily.count()).toBe(6);
  });

  it("entfernt einen Eintrag wieder", async () => {
    const row = await metric(day(2026, 11, 4), "gartenbau-bonn-suche");
    expect((await deleteMetric({ orderId: "fremd", orderItemId: itemId, accountId, metricId: row!.id }, jonas()).catch((e: Error) => e.message)) as string).toMatch(/nicht zugeordnet/);
    expect(await deleteMetric({ orderId: main.orderId, orderItemId: itemId, accountId, metricId: row!.id }, jonas())).toEqual({ removed: true });
    expect(await deleteMetric({ orderId: main.orderId, orderItemId: itemId, accountId, metricId: row!.id }, jonas())).toEqual({ removed: false });
    expect(await db.metricDaily.count()).toBe(5);
  });
});

describe("Datenstand und Hinweise", () => {
  it("nennt Quelle, letzten Stand und fehlenden Zugang", async () => {
    const [status] = await accountStatus([accountId], TODAY);
    expect(status).toMatchObject({ rows: 5, connection: "NOT_CONNECTED", sources: ["CSV"] });
    expect(isoDay(status.firstDate!)).toBe("2026-11-01");
    expect(isoDay(status.lastDate!)).toBe("2026-11-03");
    expect(status.behindDays).toBe(31);
    expect(status.lastImport?.fileName).toBe("korrektur.csv");

    const context = await adsContext(main.orderId, "GOOGLE_ADS");
    const alerts = await adsAlerts(context, TODAY);
    const stale = alerts.find((a) => a.key === "stale")!;
    expect(stale.title).toBe("Seit 31 Tagen keine neuen Daten");
    expect(stale.dataAsOf).toBe("Datenstand 03.11.2026 (CSV-Import)");
    expect(alerts.some((a) => a.key === "no-access" || a.key === "no-grant")).toBe(true);

    // Sobald der Zugang eingerichtet ist, verschwindet der Hinweis.
    await db.accessGrant.deleteMany({ where: { orderId: main.orderId, kind: "GOOGLE_ADS" } });
    await db.accessGrant.create({ data: { companyId: main.customer.company.id, orderId: main.orderId, orderItemId: itemId, kind: "GOOGLE_ADS", label: "Google Ads", status: "ACTIVE", required: true } });
    const after = await adsAlerts(await adsContext(main.orderId, "GOOGLE_ADS"), TODAY);
    expect(after.some((a) => a.key === "no-access" || a.key === "no-grant")).toBe(false);
  });

  it("meldet Ausgabensprung und ausbleibende Conversions mit Vergleichszeitraum", async () => {
    const lines = ["Tag;Impressionen;Klicks;Kosten;Conversions"];
    for (let i = 0; i < 7; i++) lines.push(`${isoDay(day(2026, 11, 10 + i))};400;10;20,00;1`);
    for (let i = 0; i < 7; i++) lines.push(`${isoDay(day(2026, 11, 17 + i))};800;12;40,00;0`);
    const mapping: ImportMapping = { date: "Tag", impressions: "Impressionen", clicks: "Klicks", cost: "Kosten", conversions: "Conversions" };
    await commitImport(importInput(lines.join("\n"), "konto-gesamt.csv", mapping), jonas());
    const today = day(2026, 11, 24);
    const alerts = await adsAlerts(await adsContext(main.orderId, "GOOGLE_ADS"), today);
    const jump = alerts.find((a) => a.key === "spend-jump")!;
    expect(jump.title).toBe("Ausgaben deutlich gestiegen: +100 %");
    expect(jump.period).toBe("17.11.2026 bis 23.11.2026");
    expect(jump.compare).toBe("10.11.2026 bis 16.11.2026");
    expect(jump.dataAsOf).toBe("Datenstand 23.11.2026 (CSV-Import)");
    const none = alerts.find((a) => a.key === "no-conversions")!;
    expect(none.detail).toMatch(/84 Klicks ohne Conversion/);
    expect(none.compare).toBe("10.11.2026 bis 16.11.2026");
    // Die Tage zwischen dem 3. und dem 10. November fehlen – sie werden als Lücke genannt, nicht als 0 gerechnet.
    const gaps = alerts.find((a) => a.key === "gaps")!;
    expect(gaps.title).toBe("Für 6 Tage fehlen die Daten");
    expect(alerts.map((a) => a.key)).not.toContain("stale");
  });

  it("wertet unbekannte Conversions nicht als ausbleibende", async () => {
    // Für die letzten beiden Tage wird der Conversion-Wert wieder unbekannt (z. B. Messung ausgefallen).
    await db.metricDaily.updateMany({ where: { adsAccountId: accountId, date: { gte: day(2026, 11, 22) } }, data: { conversions: null } });
    const alerts = await adsAlerts(await adsContext(main.orderId, "GOOGLE_ADS"), day(2026, 11, 24));
    expect(alerts.map((a) => a.key)).not.toContain("no-conversions");
    const unknown = alerts.find((a) => a.key === "conversions-unknown")!;
    expect(unknown.title).toBe("Für 2 Tage liegen keine Conversion-Werte vor");
    expect(unknown.detail).toMatch(/nicht als 0 gewertet/);
  });

  it("löst die Zuordnung, ohne Daten zu verlieren", async () => {
    const rows = await db.metricDaily.count();
    expect(await unlinkAdsAccount({ orderId: main.orderId, orderItemId: itemId, accountId }, jonas())).toEqual({ removed: true });
    expect(await unlinkAdsAccount({ orderId: main.orderId, orderItemId: itemId, accountId }, jonas())).toEqual({ removed: false });
    expect(await db.metricDaily.count()).toBe(rows);
    const context = await adsContext(main.orderId, "GOOGLE_ADS");
    expect(context.accounts).toHaveLength(0);
    expect((await adsAlerts(context, TODAY)).map((a) => a.key)).toContain("no-account");
    await expect(previewImport(importInput(REPORT))).rejects.toThrow(/nicht zugeordnet/);
  });
});
