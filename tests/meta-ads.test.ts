import { beforeAll, describe, expect, it } from "vitest";
import { addDays, day } from "@/lib/dates";
import { storeFile } from "@/lib/storage";
import { decideItems } from "@/server/approvals";
import {
  approvalCandidates,
  createCreative,
  creativeHome,
  creativeResults,
  creativeSupply,
  creativeSupplyAlerts,
  decideAdTest,
  ensureTaskPackage,
  loadAdTests,
  loadCreatives,
  loadCreatorContracts,
  moveCreative,
  requestCreativeApproval,
  restoreCreative,
  saveAdTest,
  saveCreativeResult,
  saveCreatorContract,
  saveEvaluation,
  setCreativePlan,
  setCreatorStatus,
  startAdTest,
  taskPackage,
  updateCreative,
  uploadCreativeVersion,
} from "@/server/creatives";
import type { BaseData } from "../prisma/seed/base";
import { createCustomer, draftMetaQuote, MAIN_CUSTOMER, SECOND_CUSTOMER, sendAndAccept, type Customer } from "../prisma/seed/scenario";
import { actor, db, freshBase } from "./helpers";

// Paket Meta Ads (Vorgabe 09, Abnahme 5): Ein Motiv durchläuft die Pipeline nur über erlaubte
// Schritte. Fehlende Formate sind sichtbar. Von vier vorgelegten Anzeigen gibt der Kunde drei
// frei und eine zurück. Der Bestand einsatzbereiter Motive und auslaufende Nutzungsrechte
// erzeugen Hinweise. Ergebnisse hängen am Motiv; fehlende Werte bleiben unbekannt.
// Die Tests bauen aufeinander auf (ein Auftrag, vier verkaufte Motive M1–M4).

const TODAY = day(2026, 12, 4);
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

let base: BaseData;
let customer: Customer;
let orderId: string;
let otherOrderId: string;
const ids: Record<string, string> = {};

const jonas = () => actor(base.users.lead);
const lea = () => actor(base.users.staff);
const lead = { mayRelease: true };
const views = () => loadCreatives(orderId, TODAY);
const view = async (code: string) => (await views()).find((c) => c.code === code)!;
const slot = async (code: string, key: "FEED" | "STORY" | "REEL") => (await view(code)).slots.find((s) => s.key === key)!;
const image = async (name: string) => (await storeFile({ name, type: "image/png", buffer: PNG, category: "DESIGN", orderId, companyId: customer.company.id, uploadedByUserId: base.users.staff.id, uploaderLabel: "Lea Sommer" })).id;
const video = async (name: string) => (await storeFile({ name, type: "video/mp4", buffer: Buffer.from("0000001866747970697366d0", "hex"), category: "DESIGN", orderId, companyId: customer.company.id, trusted: true })).id;
const move = (code: string, to: Parameters<typeof moveCreative>[0]["to"], who = jonas(), opts = lead) => moveCreative({ orderId, creativeId: ids[code], to, today: TODAY }, who, opts);

beforeAll(async () => {
  base = await freshBase();
  customer = await createCustomer({ ...MAIN_CUSTOMER, accountManagerId: base.users.lead.id });
  orderId = (await sendAndAccept(base, customer, await draftMetaQuote(base, customer))).id;
  const other = await createCustomer({ ...SECOND_CUSTOMER, accountManagerId: base.users.lead.id });
  otherOrderId = (await sendAndAccept(base, other, await draftMetaQuote(base, other))).id;
  for (const c of await views()) {
    ids[c.code] = c.id;
    await updateCreative({ orderId, creativeId: c.id, title: `Motiv ${c.code}`, hook: `Hook ${c.code}`, audience: c.code === "M1" ? "Münster" : "bundesweit", formats: ["Feed 1:1", "Story 9:16"] }, jonas());
  }
});

describe("Creative-Pipeline", () => {
  it("führt die vier verkauften Motive als vereinbarten Umfang an der Motiv-Leistung", async () => {
    const all = await views();
    expect(all.map((c) => c.code)).toEqual(["M1", "M2", "M3", "M4"]);
    expect(all.every((c) => c.agreed)).toBe(true);
    const home = await creativeHome(orderId);
    expect(home.creativeItem?.title).toBe("Anzeigenmotive");
    expect(home.plan).toEqual({ minReady: 3, rightsWarnDays: 30 });
  });

  it("legt ein zusätzliches Motiv als Idee an und verlangt ein Format", async () => {
    await expect(createCreative({ orderId, title: "Ohne Format", formats: [] }, lea())).rejects.toThrow(/Format/);
    const extra = await createCreative({ orderId, title: "Geschenkidee", hook: "Für Kaffeefreunde", formats: ["Feed 1:1"], assigneeId: base.users.staff.id }, lea());
    ids.M5 = extra.id;
    const m5 = await view("M5");
    expect(m5.stage).toBe("IDEA");
    expect(m5.agreed).toBe(false);
    await expect(createCreative({ orderId, title: "Fremd", formats: ["Feed 1:1"], assigneeId: base.users.freelancer.id }, lea())).rejects.toThrow(/Team/);
  });

  it("lässt frühe Schritte frei vor und zurück; Wiederholen ändert nichts", async () => {
    expect((await move("M5", "SCRIPT", lea(), { mayRelease: false })).changed).toBe(true);
    expect((await move("M5", "SCRIPT", lea(), { mayRelease: false })).changed).toBe(false);
    await move("M5", "RAW");
    await move("M5", "PRODUCTION");
    await move("M5", "IDEA");
    expect((await view("M5")).stage).toBe("IDEA");
    expect(await db.auditLog.count({ where: { entityId: ids.M5, action: "creative.moved" } })).toBe(4);
  });

  it("lehnt Schritte ab, für die die Voraussetzung fehlt", async () => {
    await expect(move("M5", "INTERNAL_REVIEW")).rejects.toThrow(/Fassung/);
    await expect(move("M5", "CLIENT_APPROVAL")).rejects.toThrow(/Zur Freigabe vorlegen/);
    await expect(move("M5", "APPROVED")).rejects.toThrow(/freigegeben/);
    await expect(move("M5", "LIVE")).rejects.toThrow(/freigegeben/);
    await expect(move("M5", "EVALUATION")).rejects.toThrow(/im Einsatz/);
    await expect(moveCreative({ orderId: otherOrderId, creativeId: ids.M5, to: "SCRIPT", today: TODAY }, jonas(), lead)).rejects.toThrow(/nicht gefunden/);
  });
});

describe("Formate und Fassungen", () => {
  it("zeigt geplante Formate ohne Fassung als fehlend", async () => {
    const m1 = await view("M1");
    expect(m1.slots.map((s) => `${s.key}:${s.state}`)).toEqual(["FEED:MISSING", "STORY:MISSING", "REEL:UNPLANNED"]);
    expect(m1.cover).toBeNull();
  });

  it("stellt ein Motiv mit der ersten Fassung in die interne Prüfung; die Story fehlt weiter", async () => {
    const result = await uploadCreativeVersion({ orderId, creativeId: ids.M1, format: "FEED", fileId: await image("m1-feed-v1.png"), note: "Erste Fassung" }, lea());
    expect(result).toMatchObject({ versionNo: 1, createdProof: true });
    const m1 = await view("M1");
    expect(m1.stage).toBe("INTERNAL_REVIEW");
    expect(m1.slots.map((s) => s.state)).toEqual(["INTERNAL", "MISSING", "UNPLANNED"]);
    expect(m1.cover?.originalName).toBe("m1-feed-v1.png");
    expect(approvalCandidates([m1])[0]).toMatchObject({ code: "M1", missing: ["STORY"] });
    await expect(move("M1", "SCRIPT")).rejects.toThrow(/Schnitt/);
  });

  it("nimmt für ein Reel nur ein Video an und plant ein neues Format mit ein", async () => {
    await expect(uploadCreativeVersion({ orderId, creativeId: ids.M1, format: "REEL", fileId: await image("kein-video.png") }, lea())).rejects.toThrow(/Video/);
    const foreign = await storeFile({ name: "fremd.png", type: "image/png", buffer: PNG, orderId: otherOrderId });
    await expect(uploadCreativeVersion({ orderId, creativeId: ids.M1, format: "FEED", fileId: foreign.id }, lea())).rejects.toThrow(/nicht gefunden/);
    await uploadCreativeVersion({ orderId, creativeId: ids.M1, format: "REEL", fileId: await video("m1-reel.mp4") }, lea());
    const m1 = await view("M1");
    expect(m1.formats).toEqual(["Feed 1:1", "Story 9:16", "Reels 9:16"]);
    expect((await slot("M1", "REEL")).state).toBe("INTERNAL");
  });
});

describe("Sammelfreigabe (Abnahme 5)", () => {
  let requestId: string;

  it("legt die neuen Fassungen von vier Motiven gemeinsam vor und nennt fehlende Formate", async () => {
    for (const code of ["M2", "M3", "M4"]) await uploadCreativeVersion({ orderId, creativeId: ids[code], format: "FEED", fileId: await image(`${code}-feed.png`) }, lea());
    await expect(requestCreativeApproval({ orderId, creativeIds: [ids.M5], today: TODAY }, jonas())).rejects.toThrow(/keine neue Fassung/);
    const result = await requestCreativeApproval({ orderId, creativeIds: [ids.M1, ids.M2, ids.M3, ids.M4], title: "Vier Anzeigen", today: TODAY }, jonas());
    requestId = result.requestId;
    expect(result).toMatchObject({ motifs: 4, versions: 5 });
    expect(result.missing).toHaveLength(4);
    const all = await views();
    expect(all.filter((c) => c.stage === "CLIENT_APPROVAL").map((c) => c.code)).toEqual(["M1", "M2", "M3", "M4"]);
    expect((await slot("M2", "FEED")).pending?.requestId).toBe(requestId);
    await expect(move("M2", "PRODUCTION")).rejects.toThrow(/liegt dem Kunden/);
  });

  it("gibt drei Anzeigen frei und eine zurück – jede Entscheidung einzeln", async () => {
    const items = await db.approvalItem.findMany({ where: { approvalRequestId: requestId }, include: { proofVersion: { include: { proof: true } } } });
    const client = { userId: customer.contacts.owner.userId, contactId: customer.contacts.owner.id, label: "Kundin" };
    const feed = (code: string) => items.find((i) => i.proofVersion.proof.creativeId === ids[code] && i.proofVersion.proof.placement === "Feed 1:1")!;
    const reel = items.find((i) => i.proofVersion.proof.placement === "Reels 9:16")!;
    await expect(decideItems({ decisions: [{ itemId: feed("M4").id, decision: "CHANGES_REQUESTED" }] }, client)).rejects.toThrow(/geändert werden soll/);
    await decideItems(
      {
        decisions: [
          { itemId: feed("M1").id, decision: "APPROVED" },
          { itemId: reel.id, decision: "APPROVED" },
          { itemId: feed("M2").id, decision: "APPROVED" },
          { itemId: feed("M3").id, decision: "APPROVED" },
          { itemId: feed("M4").id, decision: "CHANGES_REQUESTED", comment: "Bitte die Öffnungszeiten größer." },
        ],
      },
      client,
    );
    const all = await views();
    expect(Object.fromEntries(all.map((c) => [c.code, c.stage]))).toMatchObject({ M1: "APPROVED", M2: "APPROVED", M3: "APPROVED", M4: "EDIT" });
    expect(all.filter((c) => c.ready).map((c) => c.code)).toEqual(["M1", "M2", "M3"]);
    const m4 = await slot("M4", "FEED");
    expect(m4.state).toBe("CHANGES");
    expect(m4.lastDecision).toMatchObject({ decision: "CHANGES_REQUESTED", comment: "Bitte die Öffnungszeiten größer.", versionNo: 1 });
  });

  it("verlangt für eine neue Fassung eine eigene Freigabe", async () => {
    const result = await uploadCreativeVersion({ orderId, creativeId: ids.M4, format: "FEED", fileId: await image("m4-feed-v2.png"), note: "Öffnungszeiten größer" }, lea());
    expect(result).toMatchObject({ versionNo: 2, createdProof: false });
    const m4 = await view("M4");
    expect(m4.slots[0].state).toBe("INTERNAL");
    expect(m4.ready).toBe(false);
    expect(approvalCandidates([m4])[0].versions).toEqual([{ versionId: result.versionId, format: "FEED", versionNo: 2 }]);
    await expect(move("M4", "LIVE")).rejects.toThrow(/freigegeben/);
  });
});

describe("Materialnachschub und Nutzungsrechte", () => {
  it("meldet nichts, solange die Mindestzahl einsatzbereit ist", async () => {
    const supply = await creativeSupply(orderId, TODAY);
    expect(supply).toMatchObject({ ready: 3, shortfall: 0 });
    expect(supply.alerts).toEqual([]);
  });

  it("weist auf zu wenige einsatzbereite Motive hin, wenn die Mindestzahl steigt", async () => {
    await expect(setCreativePlan({ orderId, minReady: 99, rightsWarnDays: 30 }, jonas())).rejects.toThrow(/0 und 50/);
    await setCreativePlan({ orderId, minReady: 4, rightsWarnDays: 14 }, jonas());
    const supply = await creativeSupply(orderId, TODAY);
    expect(supply.shortfall).toBe(1);
    expect(supply.alerts.map((a) => a.kind)).toEqual(["LOW_STOCK"]);
    expect(supply.alerts[0].title).toMatch(/Nur 3 Motive einsatzbereit – mindestens 4/);
  });

  it("warnt vor auslaufenden Rechten erst innerhalb der eingestellten Frist", async () => {
    const keep = async (code: string, until: Date | null) => {
      const c = await view(code);
      await updateCreative({ orderId, creativeId: c.id, title: c.title, hook: c.hook, audience: c.audience, formats: c.formats, usageRightsUntil: until, creatorContractId: c.creatorContract?.id ?? null }, jonas());
    };
    await keep("M1", addDays(TODAY, 20));
    expect((await creativeSupply(orderId, TODAY)).alerts.some((a) => a.kind === "RIGHTS_EXPIRING")).toBe(false);
    await keep("M1", addDays(TODAY, 10));
    const alert = (await creativeSupply(orderId, TODAY)).alerts.find((a) => a.kind === "RIGHTS_EXPIRING");
    expect(alert).toMatchObject({ creativeId: ids.M1, tone: "warn" });
    expect(alert?.title).toMatch(/endet in 10 Tagen/);
  });

  it("nimmt die Rechte aus dem Vertrag: abgelaufen heißt nicht einsatzbereit und nicht startbar", async () => {
    const contract = await saveCreatorContract({ orderId, name: "Mara Lind", kind: "Creator", agreedWork: "Drei Videos", feeCents: 45000, deliveryDate: addDays(TODAY, -8), usageScope: "Bezahlte Anzeigen auf Meta", usageStart: addDays(TODAY, -90), usageEnd: addDays(TODAY, -1), creativeIds: [ids.M2] }, jonas(), { mayEditFee: true });
    ids.contract = contract.id;
    const m2 = await view("M2");
    expect(m2).toMatchObject({ rightsExpired: true, ready: false, stage: "APPROVED" });
    const supply = await creativeSupply(orderId, TODAY);
    expect(supply.ready).toBe(2);
    expect(supply.alerts.find((a) => a.creativeId === ids.M2)).toMatchObject({ kind: "RIGHTS_EXPIRED" });
    await expect(move("M2", "LIVE")).rejects.toThrow(/Nutzungsrechte sind abgelaufen/);
    const everywhere = await creativeSupplyAlerts(TODAY);
    expect(everywhere.map((o) => o.orderId)).toContain(orderId);
    expect(everywhere.find((o) => o.orderId === orderId)?.alerts.length).toBe(supply.alerts.length);
  });

  it("vermerkt den Einsatz nur durch die Projektleitung; ein laufendes Motiv ohne Rechte ist ein dringender Hinweis", async () => {
    await expect(move("M1", "LIVE", lea(), { mayRelease: false })).rejects.toThrow(/Projektleitung/);
    await move("M1", "LIVE");
    expect((await view("M1")).stage).toBe("LIVE");
    const c = await view("M1");
    await updateCreative({ orderId, creativeId: c.id, title: c.title, formats: c.formats, usageRightsUntil: addDays(TODAY, -2) }, jonas());
    expect((await creativeSupply(orderId, TODAY)).alerts.find((a) => a.creativeId === ids.M1)).toMatchObject({ kind: "RIGHTS_EXPIRED_LIVE", tone: "bad" });
    await updateCreative({ orderId, creativeId: c.id, title: c.title, formats: c.formats, usageRightsUntil: null }, jonas());
  });
});

describe("Creator und externe Produktion", () => {
  it("zeigt und ändert Honorare nur mit Einblick in Finanzen", async () => {
    await saveCreatorContract({ orderId, contractId: ids.contract, name: "Mara Lind", kind: "Creator", agreedWork: "Drei Videos, hochkant", feeCents: 1, deliveryDate: addDays(TODAY, -8), usageScope: "Bezahlte Anzeigen auf Meta", usageStart: addDays(TODAY, -90), usageEnd: addDays(TODAY, 60), creativeIds: [ids.M2] }, lea(), { mayEditFee: false });
    expect((await db.creatorContract.findUniqueOrThrow({ where: { id: ids.contract } })).feeCents).toBe(45000);
    const hidden = await loadCreatorContracts(orderId, TODAY, { withFees: false });
    expect(hidden[0].fee).toBeNull();
    expect(JSON.stringify(hidden)).not.toContain("45000");
    const shown = await loadCreatorContracts(orderId, TODAY, { withFees: true });
    expect(shown[0]).toMatchObject({ fee: { cents: 45000 }, deliveryLate: true, usageDaysLeft: 60 });
    expect((await view("M2")).ready).toBe(true);
  });

  it("beauftragt erst mit Leistung und Liefertermin; der Verlauf nennt kein Honorar", async () => {
    const draft = await saveCreatorContract({ orderId, name: "Studio Nordlicht", kind: "Videoproduktion" }, lea(), { mayEditFee: false });
    await expect(setCreatorStatus({ orderId, contractId: draft.id, status: "BEAUFTRAGT" }, lea())).rejects.toThrow(/Leistung/);
    await setCreatorStatus({ orderId, contractId: ids.contract, status: "BEAUFTRAGT" }, lea());
    expect((await setCreatorStatus({ orderId, contractId: ids.contract, status: "BEAUFTRAGT" }, lea())).changed).toBe(false);
    await setCreatorStatus({ orderId, contractId: ids.contract, status: "GELIEFERT" }, lea());
    const row = (await loadCreatorContracts(orderId, TODAY, { withFees: true })).find((c) => c.id === ids.contract)!;
    expect(row.rawMaterialAt).not.toBeNull();
    expect(row.deliveryLate).toBe(false);
    const activities = await db.activity.findMany({ where: { orderId } });
    expect(activities.some((a) => a.title.includes("Mara Lind"))).toBe(true);
    expect(activities.some((a) => /450|Honorar/.test(`${a.title} ${a.body}`))).toBe(false);
    await expect(saveCreatorContract({ orderId: otherOrderId, contractId: ids.contract, name: "Fremd", kind: "Creator" }, jonas(), { mayEditFee: true })).rejects.toThrow(/nicht gefunden/);
  });
});

describe("Testkalender", () => {
  it("plant einen Test mit mindestens zwei Varianten des Auftrags", async () => {
    await expect(saveAdTest({ orderId, name: "Einer", creativeIds: [ids.M2] }, lea())).rejects.toThrow(/zwei Varianten/);
    const { test } = await saveAdTest({ orderId, name: "Hook-Test", creativeIds: [ids.M2, ids.M3], startDate: TODAY, endDate: addDays(TODAY, 13), budgetCents: 30000 }, lea());
    ids.test = test.id;
    const clash = await saveAdTest({ orderId, name: "Zielgruppen-Test", creativeIds: [ids.M3, ids.M4], startDate: addDays(TODAY, 7), endDate: addDays(TODAY, 20) }, lea());
    expect(clash.warnings[0]).toMatch(/Hook-Test.*M3/);
    expect((await loadAdTests(orderId, TODAY)).find((t) => t.id === ids.test)?.clashes).toEqual(["Zielgruppen-Test"]);
  });

  it("startet nur mit Hypothese, Kriterium und freigegebenen Varianten", async () => {
    await expect(startAdTest({ orderId, testId: ids.test, today: TODAY }, jonas())).rejects.toThrow(/Hypothese/);
    await saveAdTest({ orderId, testId: ids.test, name: "Hook-Test", hypothesis: "Der Preis im Hook senkt die Kosten je Kauf.", criterion: "Niedrigere Kosten je Kauf bei mindestens 20 Käufen.", creativeIds: [ids.M2, ids.M4], startDate: TODAY, endDate: addDays(TODAY, 13), budgetCents: 30000 }, lea());
    await expect(startAdTest({ orderId, testId: ids.test, today: TODAY }, jonas())).rejects.toThrow(/Noch nicht einsatzbereit: M4/);
    await saveAdTest({ orderId, testId: ids.test, name: "Hook-Test", hypothesis: "Der Preis im Hook senkt die Kosten je Kauf.", criterion: "Niedrigere Kosten je Kauf bei mindestens 20 Käufen.", creativeIds: [ids.M2, ids.M3], startDate: TODAY, endDate: addDays(TODAY, 13), budgetCents: 30000 }, lea());
    const started = await startAdTest({ orderId, testId: ids.test, today: TODAY }, jonas());
    expect(started).toMatchObject({ changed: true, nowLive: ["M2", "M3"] });
    expect((await startAdTest({ orderId, testId: ids.test, today: TODAY }, jonas())).changed).toBe(false);
    expect((await view("M3")).stage).toBe("LIVE");
  });

  it("hält die Entscheidung fest; danach bleibt der Test, wie er war", async () => {
    expect((await loadAdTests(orderId, addDays(TODAY, 14))).find((t) => t.id === ids.test)?.awaitingDecision).toBe(true);
    await expect(decideAdTest({ orderId, testId: ids.test, decision: " " }, jonas())).rejects.toThrow(/entschieden/);
    await decideAdTest({ orderId, testId: ids.test, decision: "M2 gewinnt, M3 wird ausgewertet." }, jonas());
    expect((await decideAdTest({ orderId, testId: ids.test, decision: "M2 gewinnt, M3 wird ausgewertet." }, jonas())).changed).toBe(false);
    await expect(saveAdTest({ orderId, testId: ids.test, name: "Neu", creativeIds: [ids.M2, ids.M3] }, lea())).rejects.toThrow(/entschieden/);
    expect(await db.activity.count({ where: { orderId, type: "DECISION", title: "Test entschieden: Hook-Test" } })).toBe(1);
  });
});

describe("Ergebnisse je Motiv", () => {
  it("ordnet Ergebnisse dem Motiv zu; fehlende Werte bleiben unbekannt", async () => {
    const values = { impressions: 12000, reach: 8000, clicks: null, costCents: 8450, conversions: null, conversionValueCents: null };
    const saved = await saveCreativeResult({ orderId, creativeId: ids.M2, from: addDays(TODAY, -14), to: addDays(TODAY, -8), values, today: TODAY }, lea());
    expect(saved.created).toBe(true);
    const m2 = (await view("M2")).results!;
    expect(m2).toMatchObject({ costCents: 8450, impressions: 12000, reach: 8000, clicks: null, conversions: null, sources: ["MANUAL"] });
    expect(m2.rows[0].manual).toBe(true);
    expect((await view("M3")).results).toBeNull();
    const row = await db.metricDaily.findUniqueOrThrow({ where: { id: saved.id } });
    expect(row).toMatchObject({ creativeId: ids.M2, adsAccountId: null, orderItemId: null, platform: "META_ADS" });
  });

  it("zählt nichts doppelt: gleicher Zeitraum berichtigt, überschneidende Zeiträume werden abgelehnt", async () => {
    const values = { impressions: 12500, reach: 8000, clicks: 240, costCents: 8450, conversions: null, conversionValueCents: null };
    const again = await saveCreativeResult({ orderId, creativeId: ids.M2, from: addDays(TODAY, -14), to: addDays(TODAY, -8), values, today: TODAY }, lea());
    expect(again.created).toBe(false);
    expect(await db.metricDaily.count({ where: { creativeId: ids.M2 } })).toBe(1);
    await expect(saveCreativeResult({ orderId, creativeId: ids.M2, from: addDays(TODAY, -9), to: addDays(TODAY, -3), values, today: TODAY }, lea())).rejects.toThrow(/überschneiden/);
    await expect(saveCreativeResult({ orderId, creativeId: ids.M2, from: TODAY, to: addDays(TODAY, 1), values, today: TODAY }, lea())).rejects.toThrow(/Zukunft/);
    await expect(saveCreativeResult({ orderId, creativeId: ids.M2, from: addDays(TODAY, -7), to: addDays(TODAY, -1), values: { ...values, clicks: 99999 }, today: TODAY }, lea())).rejects.toThrow(/Klicks/);
    await expect(saveCreativeResult({ orderId: otherOrderId, creativeId: ids.M2, from: addDays(TODAY, -7), to: addDays(TODAY, -1), values, today: TODAY }, lea())).rejects.toThrow(/nicht gefunden/);
  });

  it("summiert bekannte Werte über Zeiträume; Reichweite und nie Gepflegtes bleiben leer", async () => {
    await saveCreativeResult({ orderId, creativeId: ids.M2, from: addDays(TODAY, -7), to: addDays(TODAY, -1), values: { impressions: 9000, reach: 6000, clicks: null, costCents: 6100, conversions: null, conversionValueCents: null }, today: TODAY }, lea());
    const result = (await creativeResults([ids.M2, ids.M3])).get(ids.M2)!;
    expect(result.rows).toHaveLength(2);
    expect(result).toMatchObject({ costCents: 14550, impressions: 21500, clicks: 240, reach: null, conversions: null, conversionValueCents: null });
    expect(result.from).toEqual(addDays(TODAY, -14));
    expect(result.to).toEqual(addDays(TODAY, -1));
  });
});

describe("Auswertung, Archiv und Aufgabenpaket", () => {
  it("archiviert nach dem Einsatz erst mit festgehaltener Auswertung", async () => {
    await expect(move("M3", "ARCHIVED")).rejects.toThrow(/im Einsatz/);
    await move("M3", "EVALUATION");
    await expect(move("M3", "ARCHIVED")).rejects.toThrow(/festhalten|fest,/);
    await saveEvaluation({ orderId, creativeId: ids.M3, evaluation: "Der Nutzen im Hook trägt, das Bild ermüdet nach zehn Tagen." }, jonas());
    await move("M3", "ARCHIVED");
    const m3 = await view("M3");
    expect(m3.stage).toBe("ARCHIVED");
    expect(m3.ready).toBe(false);
    await expect(move("M3", "LIVE")).rejects.toThrow(/archiviert/);
    await restoreCreative({ orderId, creativeId: ids.M3 }, jonas());
    expect((await view("M3")).stage).toBe("EVALUATION");
  });

  it("ergänzt fehlende Abschnitte des Aufgabenpakets genau einmal", async () => {
    const before = await taskPackage(orderId);
    expect(before.map((p) => p.key)).toEqual(["material", "production", "tracking", "approval", "start", "evaluation"]);
    const empty = before.filter((p) => p.total === 0 && p.state !== "done").map((p) => p.label);
    expect(empty.length).toBeGreaterThan(0);
    const first = await ensureTaskPackage({ orderId }, jonas());
    expect(first.created).toEqual(empty);
    expect((await ensureTaskPackage({ orderId }, jonas())).created).toEqual([]);
    expect(await db.task.count({ where: { orderId, sourceType: "META_PACKAGE" } })).toBe(empty.length);
    expect((await taskPackage(orderId)).every((p) => p.total > 0 || p.state === "done")).toBe(true);
  });
});
