import { beforeAll, describe, expect, it } from "vitest";
import type { PortalViewer } from "@/lib/access";
import { charCount, checkGoogleCopy, formatKeyword, GOOGLE_SEARCH_LIMITS, parseKeywordLine, parseKeywords } from "@/lib/ad-limits";
import { addDays, day, isoDay, startOfMonth } from "@/lib/dates";
import {
  addCopyComment,
  addLead,
  budgetPlanAt,
  budgetPlanForMonth,
  changeBudget,
  copyState,
  evaluateOptimization,
  forecastMonth,
  leadQualitySummary,
  moveCampaign,
  parseCopyComments,
  portalAddLead,
  portalLeadItems,
  portalRateLead,
  recordCheckResult,
  removeAdGroup,
  removeConversionCheck,
  removeCopyComment,
  saveAdCopy,
  saveAdGroup,
  saveCampaign,
  saveConversionCheck,
  saveOptimization,
  setCampaignStatus,
  submitCopiesForApproval,
  withdrawBudgetChange,
} from "@/server/ads";
import { sumPeriod, type DayTotal } from "@/server/ads-data";
import { decideItems, withdrawApproval } from "@/server/approvals";
import type { BaseData } from "../prisma/seed/base";
import { createCustomer, SECOND_CUSTOMER, type Customer } from "../prisma/seed/scenario";
import { actor, db, freshBase, mainOrder, type MainOrder } from "./helpers";

// Google-Ads-Arbeitsbereich: Zeichengrenzen, Budgetplan mit Verlauf, Monatsprognose,
// Kampagnenplan, Texte mit Kundenfreigabe, Prüfprotokoll, Journal und Anfragequalität.
// Die Tests bauen aufeinander auf (ein Auftrag, ein Plan).

const TODAY = day(2026, 12, 4);

let base: BaseData;
let main: MainOrder;
let other: Customer;
let itemId: string;
let marlene: PortalViewer;
let stranger: PortalViewer;

const jonas = () => actor(base.users.lead);
const lea = () => actor(base.users.staff);

function viewerOf(customer: Customer, slot: string): PortalViewer {
  const c = customer.contacts[slot];
  return { contactId: c.id, companyId: customer.company.id, name: `${c.firstName} ${c.lastName}`, email: c.email ?? "", preview: false };
}

const cost = (date: Date, costCents: number | null): DayTotal => ({ date: isoDay(date), impressions: null, clicks: null, costCents, conversions: null, conversionValueCents: null, reach: null, sources: ["CSV"] });

beforeAll(async () => {
  base = await freshBase();
  main = await mainOrder(base);
  other = await createCustomer({ ...SECOND_CUSTOMER, accountManagerId: base.users.lead.id });
  itemId = (await db.orderItem.findFirstOrThrow({ where: { orderId: main.orderId, domain: "GOOGLE_ADS", costKind: "FEE" } })).id;
  marlene = viewerOf(main.customer, "owner");
  stranger = viewerOf(other, "owner");
});

describe("Zeichengrenzen", () => {
  const complete = {
    headlines: ["Gartenbau in Bonn", "Ihr Garten vom Meisterbetrieb", "Jetzt Beratung anfragen"],
    descriptions: ["Planung, Neuanlage und Pflege aus einer Hand. Festpreis nach Besichtigung.", "Seit 1998 in Bonn und Umgebung. Kostenlose Erstberatung vor Ort."],
    path1: "gartenbau",
    path2: "bonn",
    finalUrl: "https://lindgruen-gartenbau.example/neuanlage",
  };

  it("zählt Zeichen so, wie man sie sieht", () => {
    expect(charCount("Gärten für Größen")).toBe(17);
    expect(charCount("  Garten  ")).toBe(6);
    expect(charCount("Grün 🌿")).toBe(6);
  });

  it("hält die Grenzen der Plattform an einer Stelle", () => {
    expect(GOOGLE_SEARCH_LIMITS.headline).toMatchObject({ maxChars: 30, min: 3, max: 15 });
    expect(GOOGLE_SEARCH_LIMITS.description).toMatchObject({ maxChars: 90, min: 2, max: 4 });
    expect(GOOGLE_SEARCH_LIMITS.path.maxChars).toBe(15);
  });

  it("lässt genau passende Texte zu und nennt zu lange mit Feld und Überhang", () => {
    expect(checkGoogleCopy(complete, { complete: true })).toEqual([]);
    const exact = "x".repeat(30);
    expect(checkGoogleCopy({ ...complete, headlines: [exact, "Zweiter Titel", "Dritter Titel"] })).toEqual([]);
    const problems = checkGoogleCopy({ ...complete, headlines: ["Gartenbau in Bonn vom Meisterbetrieb", "Zweiter Titel", "Dritter Titel"], descriptions: ["y".repeat(91), "kurz"], path1: "garten und landschaft" });
    expect(problems.find((p) => p.field === "headlines.0")!.message).toMatch(/6 Zeichen zu lang \(höchstens 30\)/);
    expect(problems.find((p) => p.field === "descriptions.0")!.message).toMatch(/1 Zeichen zu lang \(höchstens 90\)/);
    expect(problems.filter((p) => p.field === "path1").map((p) => p.message)).toEqual([expect.stringMatching(/6 Zeichen zu lang/), expect.stringMatching(/weder Leerzeichen noch Schrägstriche/)]);
  });

  it("verlangt vor der Freigabe die Mindestzahl an Titeln und Beschreibungen und eine Zielseite", () => {
    const draft = { headlines: ["Gartenbau in Bonn"], descriptions: [], path1: "", path2: "bonn", finalUrl: "" };
    // Als Entwurf nur der Pfadfehler …
    expect(checkGoogleCopy(draft).map((p) => p.field)).toEqual(["path1"]);
    // … zur Freigabe fehlt mehr.
    const fields = checkGoogleCopy(draft, { complete: true }).map((p) => p.field);
    expect(fields).toEqual(expect.arrayContaining(["headlines", "descriptions", "finalUrl", "path1"]));
    expect(checkGoogleCopy({ ...complete, headlines: ["Gartenbau Bonn", "gartenbau bonn", "Dritter"] }).map((p) => p.message)).toEqual([expect.stringMatching(/kommt doppelt vor/)]);
    expect(checkGoogleCopy({ ...complete, finalUrl: "lindgruen-gartenbau.example" }).map((p) => p.field)).toEqual(["finalUrl"]);
    expect(checkGoogleCopy({ ...complete, headlines: Array.from({ length: 16 }, (_, i) => `Titel ${i + 1}`) }).map((p) => p.message)).toEqual([expect.stringMatching(/Höchstens 15/)]);
  });

  it("liest Keywords in der Schreibweise des Werbekontos", () => {
    expect(parseKeywordLine("[Gartenbau Bonn]")).toEqual({ text: "gartenbau bonn", match: "EXACT" });
    expect(parseKeywordLine('"garten anlegen  lassen"')).toEqual({ text: "garten anlegen lassen", match: "PHRASE" });
    expect(parseKeywordLine("Gärtner Bonn")).toEqual({ text: "gärtner bonn", match: "BROAD" });
    expect(parseKeywordLine("   ")).toBeNull();
    expect(parseKeywordLine("garten!!")).toHaveProperty("error");
    expect(parseKeywordLine("a ".repeat(11))).toHaveProperty("error");
    expect(formatKeyword({ text: "gartenbau bonn", match: "EXACT" })).toBe("[gartenbau bonn]");
    expect(parseKeywords([{ text: "a", match: "PHRASE" }, { text: "" }, "x", { text: "b" }])).toEqual([{ text: "a", match: "PHRASE" }, { text: "b", match: "BROAD" }]);
  });
});

describe("Monatsprognose", () => {
  const plan = [{ effectiveFrom: day(2026, 10, 1), newMonthlyCents: 200000, createdAt: new Date("2026-09-20T10:00:00Z") }];
  const november = [27, 28, 29, 30].map((d) => cost(day(2026, 11, d), 5000));

  it("rechnet nachvollziehbar: bekannte Ausgaben plus Tagesschnitt für die Tage ohne Wert", () => {
    const f = forecastMonth([...november, cost(day(2026, 12, 1), 6000), cost(day(2026, 12, 2), 7000), cost(day(2026, 12, 3), 8000), cost(day(2026, 12, 5), 99999)], plan, TODAY);
    expect(f).toMatchObject({ monthStart: "2026-12-01", monthEnd: "2026-12-31", daysInMonth: 31, spentCents: 21000, daysWithData: 3, gapDays: [], lastDataDay: "2026-12-03", remainingDays: 28, reason: null });
    expect(f.basis).toEqual({ from: "2026-11-27", to: "2026-12-03", days: 7, sumCents: 41000, avgCents: 5857 });
    // 210,00 € bekannt + 410,00 € / 7 Tage × 28 Tage
    expect(f.forecastCents).toBe(21000 + 164000);
    expect(f.plan.cents).toBe(200000);
    expect(f.deviationCents).toBe(-15000);
  });

  it("zählt fehlende oder unbekannte Tage nicht als 0, sondern schätzt sie mit", () => {
    const missing = forecastMonth([...november, cost(day(2026, 12, 1), 6000), cost(day(2026, 12, 3), 8000)], plan, TODAY);
    expect(missing.spentCents).toBe(14000);
    expect(missing.gapDays).toEqual(["2026-12-02"]);
    expect(missing.basis).toMatchObject({ days: 6, sumCents: 34000 });
    expect(missing.forecastCents).toBe(14000 + Math.round((34000 * 29) / 6));
    const unknown = forecastMonth([...november, cost(day(2026, 12, 1), 6000), cost(day(2026, 12, 2), null), cost(day(2026, 12, 3), 8000)], plan, TODAY);
    expect(unknown.forecastCents).toBe(missing.forecastCents);
    expect(unknown.gapDays).toEqual(["2026-12-02"]);
  });

  it("nennt keine Zahl ohne tragfähige Grundlage", () => {
    const few = forecastMonth([cost(day(2026, 12, 2), 7000), cost(day(2026, 12, 3), 8000)], plan, TODAY);
    expect(few.forecastCents).toBeNull();
    expect(few.deviationCents).toBeNull();
    expect(few.reason).toMatch(/mindestens 3 Tage mit Ausgaben/);
    expect(few.spentCents).toBe(15000);
    const stale = forecastMonth([18, 19, 20].map((d) => cost(day(2026, 11, d), 5000)), plan, TODAY);
    expect(stale.forecastCents).toBeNull();
    expect(stale.reason).toMatch(/20\.11\.2026 – zu alt/);
    // Für den laufenden Monat gibt es keinen Wert: leer, nicht 0.
    expect(stale.spentCents).toBeNull();
    const none = forecastMonth([], plan, TODAY);
    expect(none).toMatchObject({ forecastCents: null, spentCents: null, basis: null, reason: "Es liegen noch keine Ausgaben vor." });
  });

  it("rechnet den Monatsplan bei einer Änderung im Monat anteilig", () => {
    const changes = [...plan, { effectiveFrom: day(2026, 12, 16), newMonthlyCents: 300000, createdAt: new Date("2026-12-01T09:00:00Z") }];
    expect(budgetPlanAt(changes, day(2026, 9, 30))).toBeNull();
    expect(budgetPlanAt(changes, day(2026, 12, 15))).toBe(200000);
    expect(budgetPlanAt(changes, day(2026, 12, 16))).toBe(300000);
    const month = budgetPlanForMonth(changes, TODAY);
    expect(month.prorated).toBe(true);
    expect(month.segments).toEqual([
      { from: "2026-12-01", to: "2026-12-15", days: 15, monthlyCents: 200000 },
      { from: "2026-12-16", to: "2026-12-31", days: 16, monthlyCents: 300000 },
    ]);
    expect(month.cents).toBe(Math.round((200000 * 15 + 300000 * 16) / 31));
    expect(budgetPlanForMonth(plan, day(2026, 11, 10))).toMatchObject({ cents: 200000, prorated: false });
    expect(budgetPlanForMonth(plan, day(2026, 8, 10)).cents).toBeNull();
  });
});

describe("Budgetplan mit Verlauf", () => {
  let start: Date;
  let agreed: number;
  let today: Date;
  let from: Date;
  const input = (patch: Partial<Parameters<typeof changeBudget>[0]> = {}) => ({ orderId: main.orderId, orderItemId: itemId, newMonthlyCents: agreed + 50000, effectiveFrom: from, reason: "Mehr Nachfrage im Frühjahr, mit Frau Hofstetter besprochen.", approvedBy: "Marlene Hofstetter, telefonisch", today, ...patch });

  it("beginnt mit dem im Angebot vereinbarten Budget", async () => {
    const changes = await db.budgetChange.findMany({ where: { orderItemId: itemId } });
    expect(changes).toHaveLength(1);
    expect(changes[0].oldMonthlyCents).toBeNull();
    start = changes[0].effectiveFrom;
    agreed = changes[0].newMonthlyCents;
    today = addDays(start, 45);
    from = addDays(today, 10);
  });

  it("verlangt eine Begründung und einen gültigen Betrag", async () => {
    await expect(changeBudget(input({ reason: " " }), jonas())).rejects.toThrow(/begründen Sie die Änderung/);
    await expect(changeBudget(input({ newMonthlyCents: -1 }), jonas())).rejects.toThrow(/gültigen Betrag/);
    await expect(changeBudget(input({ newMonthlyCents: agreed }), jonas())).rejects.toThrow(/beträgt zu diesem Tag bereits/);
    await expect(changeBudget(input({ orderId: "fremd" }), jonas())).rejects.toThrow(/gehört nicht zu diesem Auftrag/);
    expect(await db.budgetChange.count()).toBe(1);
  });

  it("hält fest, wer wann von welchem auf welchen Betrag geändert hat – und ändert nur den Plan", async () => {
    const billables = await db.billableItem.count();
    const media = await db.orderItem.findFirstOrThrow({ where: { orderId: main.orderId, costKind: "MEDIA_BUDGET" } });
    const result = await changeBudget(input(), jonas());
    expect(result.created).toBe(true);
    expect(result.change).toMatchObject({ oldMonthlyCents: agreed, newMonthlyCents: agreed + 50000, reason: "Mehr Nachfrage im Frühjahr, mit Frau Hofstetter besprochen.", approvedBy: "Marlene Hofstetter, telefonisch", createdById: base.users.lead.id, createdByLabel: "Jonas Meier" });
    expect(isoDay(result.change.effectiveFrom)).toBe(isoDay(from));
    // Bis zum Stichtag gilt der alte Plan, danach der neue.
    const changes = await db.budgetChange.findMany({ where: { orderItemId: itemId } });
    expect(budgetPlanAt(changes, addDays(from, -1))).toBe(agreed);
    expect(budgetPlanAt(changes, from)).toBe(agreed + 50000);
    // Nachvollziehbar im Protokoll und im Verlauf des Auftrags
    const log = await db.auditLog.findFirstOrThrow({ where: { action: "ads.budget_changed", entityId: result.change.id } });
    expect(log.before).toEqual({ monthlyCents: agreed });
    expect(log.actorLabel).toBe("Jonas Meier");
    const activity = await db.activity.findFirstOrThrow({ where: { orderId: main.orderId, type: "DECISION", title: { startsWith: "Werbebudget Google Ads ab" } } });
    expect(activity.visibility).toBe("INTERNAL");
    expect(activity.body).toMatch(/Im Werbekonto wird das Budget von Hand angepasst/);
    // Keine Abrechnung, kein Umsatz, keine Änderung an der vereinbarten Position
    expect(await db.billableItem.count()).toBe(billables);
    expect((await db.orderItem.findUniqueOrThrow({ where: { id: media.id } })).netCents).toBe(media.netCents);
  });

  it("legt dieselbe Änderung nicht doppelt an und lässt den Verlauf nicht verfälschen", async () => {
    const again = await changeBudget(input(), jonas());
    expect(again.created).toBe(false);
    expect(await db.budgetChange.count()).toBe(2);
    await expect(changeBudget(input({ newMonthlyCents: agreed + 80000 }), jonas())).rejects.toThrow(/bereits eine Änderung/);
    await expect(changeBudget(input({ effectiveFrom: addDays(from, -3), newMonthlyCents: agreed + 10000 }), jonas())).rejects.toThrow(/spätere Änderung/);
    expect(await db.budgetChange.count()).toBe(2);
  });

  it("zieht nur zurück, was noch nicht gilt", async () => {
    const changes = await db.budgetChange.findMany({ where: { orderItemId: itemId }, orderBy: { effectiveFrom: "asc" } });
    await expect(withdrawBudgetChange({ orderId: main.orderId, changeId: changes[0].id, today }, jonas())).rejects.toThrow(/gilt bereits/);
    expect(await withdrawBudgetChange({ orderId: "fremd", changeId: changes[1].id, today }, jonas())).toEqual({ removed: false });
    expect(await withdrawBudgetChange({ orderId: main.orderId, changeId: changes[1].id, today }, jonas())).toEqual({ removed: true });
    expect(await withdrawBudgetChange({ orderId: main.orderId, changeId: changes[1].id, today }, jonas())).toEqual({ removed: false });
    expect(await db.budgetChange.count()).toBe(1);
    expect(await db.auditLog.count({ where: { action: "ads.budget_change_withdrawn" } })).toBe(1);
  });

  it("ändert rückwirkend nur innerhalb des laufenden Monats", async () => {
    await expect(changeBudget(input({ effectiveFrom: addDays(startOfMonth(today), -1) }), jonas())).rejects.toThrow(/nur innerhalb des laufenden Monats/);
    const result = await changeBudget(input({ effectiveFrom: startOfMonth(today), newMonthlyCents: agreed - 20000, approvedBy: null }), lea());
    expect(result.change).toMatchObject({ oldMonthlyCents: agreed, newMonthlyCents: agreed - 20000, approvedBy: null, createdByLabel: "Lea Sommer" });
  });
});

describe("Kampagnenplan", () => {
  let bonn: string;
  let pflege: string;

  it("legt Kampagnen als Planung an – ohne Doppel", async () => {
    const first = await saveCampaign({ orderId: main.orderId, orderItemId: itemId, name: "Gartenbau Bonn – Suche", goal: "Anfragen für Neuanlagen", regions: "Bonn + 25 km", dailyBudgetCents: 4200, negativeLines: ["kostenlos", "[jobs]", "kostenlos", ""] }, jonas());
    expect(first.created).toBe(true);
    expect(first.campaign).toMatchObject({ status: "PLANNED", channel: "Suche", dailyBudgetCents: 4200, negatives: ["kostenlos", "[jobs]"], sortOrder: 0 });
    bonn = first.campaign.id;
    await expect(saveCampaign({ orderId: main.orderId, orderItemId: itemId, name: "gartenbau bonn – suche", dailyBudgetCents: null }, jonas())).rejects.toThrow(/gibt es in diesem Plan bereits/);
    await expect(saveCampaign({ orderId: main.orderId, orderItemId: itemId, name: " ", dailyBudgetCents: null }, jonas())).rejects.toThrow(/Namen geben/);
    await expect(saveCampaign({ orderId: "fremd", orderItemId: itemId, name: "Fremd", dailyBudgetCents: null }, jonas())).rejects.toThrow(/gehört nicht zu diesem Auftrag/);
    const second = await saveCampaign({ orderId: main.orderId, orderItemId: itemId, name: "Gartenpflege – Suche", dailyBudgetCents: null }, jonas());
    // Kein Tagesbudget geplant: bleibt leer, nicht 0.
    expect(second.campaign.dailyBudgetCents).toBeNull();
    pflege = second.campaign.id;
    expect(await db.campaign.count()).toBe(2);
  });

  it("ändert und ordnet Kampagnen", async () => {
    const changed = await saveCampaign({ orderId: main.orderId, orderItemId: itemId, campaignId: bonn, name: "Gartenbau Bonn – Suche", goal: "Anfragen für Neuanlagen und Terrassen", regions: "Bonn + 25 km", dailyBudgetCents: 4500, negativeLines: ["kostenlos"] }, jonas());
    expect(changed.created).toBe(false);
    expect(changed.campaign).toMatchObject({ goal: "Anfragen für Neuanlagen und Terrassen", dailyBudgetCents: 4500, negatives: ["kostenlos"] });
    const log = await db.auditLog.findFirstOrThrow({ where: { action: "ads.campaign_changed", entityId: bonn } });
    expect(log.before).toMatchObject({ dailyBudgetCents: 4200 });
    expect(await moveCampaign({ orderId: main.orderId, campaignId: pflege, direction: "up" })).toEqual({ moved: true });
    expect((await db.campaign.findMany({ orderBy: { sortOrder: "asc" } })).map((c) => c.id)).toEqual([pflege, bonn]);
    expect(await moveCampaign({ orderId: main.orderId, campaignId: pflege, direction: "up" })).toEqual({ moved: false });
    await expect(moveCampaign({ orderId: "fremd", campaignId: pflege, direction: "down" })).rejects.toThrow(/nicht gefunden/);
  });

  it("führt Anzeigengruppen mit Suchintention, Keywords, ausschließenden Keywords und Zielseite", async () => {
    const input = { orderId: main.orderId, campaignId: bonn, name: "Garten anlegen", intent: "Sucht einen Betrieb, der den Garten neu anlegt.", landingUrl: "https://lindgruen-gartenbau.example/neuanlage" };
    const group = await saveAdGroup({ ...input, keywordLines: ['"garten anlegen lassen"', "[Gartenbau Bonn]", "Gartenbauer  Bonn", "", '"garten anlegen lassen"'], negativeLines: ["selber machen"] }, jonas());
    expect(group.created).toBe(true);
    expect(group.group.keywords).toEqual([
      { text: "garten anlegen lassen", match: "PHRASE" },
      { text: "gartenbau bonn", match: "EXACT" },
      { text: "gartenbauer bonn", match: "BROAD" },
    ]);
    expect(group.group.negatives).toEqual(["selber machen"]);
    await expect(saveAdGroup({ ...input, name: "Zweite", keywordLines: ["ok", "garten!!"] }, jonas())).rejects.toThrow(/Keywords, Zeile 2/);
    await expect(saveAdGroup({ ...input, name: "Zweite", landingUrl: "lindgruen-gartenbau.example", keywordLines: [] }, jonas())).rejects.toThrow(/vollständige Adresse/);
    await expect(saveAdGroup({ ...input, name: "Zweite", keywordLines: ["gartenbau bonn"], negativeLines: ["[gartenbau bonn]"] }, jonas())).rejects.toThrow(/zugleich bei den Keywords/);
    await expect(saveAdGroup({ ...input, keywordLines: [] }, jonas())).rejects.toThrow(/gibt es in dieser Kampagne bereits/);
    await expect(saveAdGroup({ ...input, orderId: "fremd", name: "Fremd", keywordLines: [] }, jonas())).rejects.toThrow(/nicht gefunden/);
    expect(await db.adGroup.count()).toBe(1);
  });

  it("archiviert Kampagnen und holt sie zurück; archivierte lassen sich nicht bearbeiten", async () => {
    expect((await setCampaignStatus({ orderId: main.orderId, campaignId: pflege, status: "ARCHIVED" }, jonas())).changed).toBe(true);
    await expect(saveAdGroup({ orderId: main.orderId, campaignId: pflege, name: "Pflege", keywordLines: [] }, jonas())).rejects.toThrow(/archiviert/);
    // Der Name einer archivierten Kampagne ist wieder frei.
    const twin = await saveCampaign({ orderId: main.orderId, orderItemId: itemId, name: "Gartenpflege – Suche", dailyBudgetCents: 2400 }, jonas());
    expect(twin.created).toBe(true);
    expect((await setCampaignStatus({ orderId: main.orderId, campaignId: pflege, status: "ARCHIVED" }, jonas())).changed).toBe(false);
  });
});

describe("Textwerkstatt und Kundenfreigabe", () => {
  let groupId: string;
  let campaignId: string;
  let copyId: string;
  const text = {
    headlines: ["Gartenbau in Bonn", "Ihr Garten vom Meisterbetrieb", "Jetzt Beratung anfragen"],
    descriptions: ["Planung, Neuanlage und Pflege aus einer Hand. Festpreis nach Besichtigung.", "Seit 1998 in Bonn und Umgebung. Kostenlose Erstberatung vor Ort."],
    path1: "gartenbau",
    path2: "bonn",
    finalUrl: "https://lindgruen-gartenbau.example/neuanlage",
  };
  const customer = () => ({ userId: null, contactId: marlene.contactId, label: marlene.name });
  const copy = () => db.adCopy.findUniqueOrThrow({ where: { id: copyId }, include: { proof: { include: { versions: { orderBy: { versionNo: "asc" } } } } } });
  const submit = () => submitCopiesForApproval({ orderId: main.orderId, orderItemId: itemId, copyIds: [copyId], message: "Bitte prüfen Sie die Texte.", dueDate: addDays(TODAY, 5) }, jonas());

  it("speichert Entwürfe nur innerhalb der Zeichengrenzen", async () => {
    const group = await db.adGroup.findFirstOrThrow({ include: { campaign: true } });
    groupId = group.id;
    campaignId = group.campaignId;
    const tooLong = await saveAdCopy({ orderId: main.orderId, adGroupId: groupId, ...text, headlines: ["Gartenbau in Bonn vom Meisterbetrieb"] }, jonas()).catch((e) => e);
    expect(tooLong.message).toMatch(/Anzeigentitel 1 ist 6 Zeichen zu lang/);
    expect(tooLong.fieldErrors).toHaveProperty(["headlines.0"]);
    await expect(saveAdCopy({ orderId: main.orderId, adGroupId: groupId, ...text, headlines: [] }, jonas())).rejects.toThrow(/mindestens einen Anzeigentitel/);
    await expect(saveAdCopy({ orderId: "fremd", adGroupId: groupId, ...text }, jonas())).rejects.toThrow(/nicht gefunden/);
    const draft = await saveAdCopy({ orderId: main.orderId, adGroupId: groupId, ...text, headlines: ["Gartenbau in Bonn", " "], descriptions: [] }, jonas());
    expect(draft.created).toBe(true);
    expect(draft.copy).toMatchObject({ label: "Variante A", status: "DRAFT", headlines: ["Gartenbau in Bonn"], descriptions: [] });
    copyId = draft.copy.id;
  });

  it("legt nur vollständige Texte vor und vermerkt den Start erst nach der Freigabe", async () => {
    await expect(submit()).rejects.toThrow(/noch nicht vollständig: Es fehlen 2 Anzeigentitel/);
    await expect(setCampaignStatus({ orderId: main.orderId, campaignId, status: "LIVE" }, jonas())).rejects.toThrow(/noch kein Anzeigentext vom Kunden freigegeben/);
    expect(await db.proof.count()).toBe(0);
    const saved = await saveAdCopy({ orderId: main.orderId, adGroupId: groupId, copyId, ...text }, jonas());
    expect(saved).toMatchObject({ created: false, changed: true, reopened: false });
  });

  it("übergibt die aktuelle Fassung an das Freigabecenter", async () => {
    const { request, count } = await submit();
    expect(count).toBe(1);
    expect(request.status).toBe("OPEN");
    const current = await copy();
    expect(current.status).toBe("IN_REVIEW");
    expect(copyState(current)).toBe("IN_REVIEW");
    expect(current.proof).toMatchObject({ kind: "TEXT", status: "IN_REVIEW", orderId: main.orderId, orderItemId: itemId, title: "Anzeigentext: Garten anlegen – Variante A" });
    expect(current.proof!.versions).toHaveLength(1);
    expect(current.proof!.versions[0].textContent).toEqual(text);
    await expect(submit()).rejects.toThrow(/liegt dem Kunden bereits zur Freigabe vor/);
    await expect(saveAdCopy({ orderId: main.orderId, adGroupId: groupId, copyId, ...text, path2: "beuel" }, jonas())).rejects.toThrow(/liegt dem Kunden gerade zur Freigabe vor/);
    await expect(removeAdGroup({ orderId: main.orderId, adGroupId: groupId }, jonas())).rejects.toThrow(/liegt dem Kunden gerade zur Freigabe vor/);
  });

  it("hält interne Kommentare am Text, ohne ihn zu ändern", async () => {
    const before = await copy();
    const comment = await addCopyComment({ orderId: main.orderId, copyId, body: "  Titel 2 klingt gut, Beschreibung 1 ggf. ohne Festpreis.  " }, lea());
    expect(comment).toMatchObject({ authorId: base.users.staff.id, authorLabel: "Lea Sommer", body: "Titel 2 klingt gut, Beschreibung 1 ggf. ohne Festpreis." });
    const after = await copy();
    expect(parseCopyComments(after.internalComments)).toHaveLength(1);
    expect(after.updatedAt).toEqual(before.updatedAt);
    await expect(addCopyComment({ orderId: main.orderId, copyId, body: " " }, lea())).rejects.toThrow(/Kommentar schreiben/);
    await expect(addCopyComment({ orderId: "fremd", copyId, body: "x" }, lea())).rejects.toThrow(/nicht gefunden/);
    await expect(removeCopyComment({ orderId: main.orderId, copyId, commentId: comment.id, allowForeign: false }, jonas())).rejects.toThrow(/nur eigene Kommentare/);
    expect(await removeCopyComment({ orderId: main.orderId, copyId, commentId: comment.id, allowForeign: false }, lea())).toEqual({ removed: true });
    expect(parseCopyComments((await copy()).internalComments)).toHaveLength(0);
    // Kommentare stehen nicht in der Fassung, die der Kunde sieht.
    expect(JSON.stringify((await copy()).proof!.versions[0].textContent)).not.toMatch(/Festpreis\./);
  });

  it("nimmt den Änderungswunsch des Kunden auf und verlangt danach eine neue Fassung", async () => {
    const item = await db.approvalItem.findFirstOrThrow({ where: { decision: "PENDING", proofVersion: { proof: { adCopyId: copyId } } } });
    await decideItems({ decisions: [{ itemId: item.id, decision: "CHANGES_REQUESTED", comment: "Bitte ohne „Festpreis“." }] }, customer());
    expect(copyState(await copy())).toBe("CHANGES_REQUESTED");
    await expect(submit()).rejects.toThrow(/seit dem Änderungswunsch des Kunden nicht geändert/);
    const stale = (await copy()).updatedAt.toISOString();
    const revised = { ...text, descriptions: ["Planung, Neuanlage und Pflege aus einer Hand. Angebot nach Besichtigung.", text.descriptions[1]] };
    const saved = await saveAdCopy({ orderId: main.orderId, adGroupId: groupId, copyId, ...revised, expectedUpdatedAt: stale }, jonas());
    expect(saved.copy.status).toBe("DRAFT");
    // Wer noch die alte Fassung offen hat, überschreibt die neue nicht.
    await expect(saveAdCopy({ orderId: main.orderId, adGroupId: groupId, copyId, ...text, expectedUpdatedAt: stale }, lea())).rejects.toThrow(/inzwischen von jemand anderem geändert/);
    await submit();
    const current = await copy();
    expect(current.proof!.versions.map((v) => v.versionNo)).toEqual([1, 2]);
    expect(current.proof!.versions[1].textContent).toEqual(revised);
  });

  it("übernimmt die Freigabe des Kunden; erst dann lässt sich der Start vermerken", async () => {
    const item = await db.approvalItem.findFirstOrThrow({ where: { decision: "PENDING", proofVersion: { proof: { adCopyId: copyId } } } });
    await decideItems({ decisions: [{ itemId: item.id, decision: "APPROVED" }] }, customer());
    expect((await copy()).status).toBe("APPROVED");
    await expect(submit()).rejects.toThrow(/in dieser Fassung bereits freigegeben/);
    const live = await setCampaignStatus({ orderId: main.orderId, campaignId, status: "LIVE" }, jonas());
    expect(live.campaign.status).toBe("LIVE");
    const activity = await db.activity.findFirstOrThrow({ where: { orderId: main.orderId, title: { contains: "als gestartet vermerkt" } } });
    expect(activity.body).toMatch(/von Hand im Werbekonto/);
  });

  it("macht einen freigegebenen Text durch eine Änderung wieder zum Entwurf", async () => {
    const label = await saveAdCopy({ orderId: main.orderId, adGroupId: groupId, copyId, ...(await copy()), label: "Variante A – Neuanlage" }, jonas());
    // Nur die Bezeichnung geändert: Die Freigabe bleibt.
    expect(label).toMatchObject({ changed: true, reopened: false });
    expect(label.copy.status).toBe("APPROVED");
    const edited = await saveAdCopy({ orderId: main.orderId, adGroupId: groupId, copyId, ...(await copy()), path2: "beuel" }, jonas());
    expect(edited.reopened).toBe(true);
    expect(edited.copy.status).toBe("DRAFT");
  });

  it("gibt den Text wieder frei, wenn die Freigabe zurückgezogen wird", async () => {
    const { request } = await submit();
    expect(copyState(await copy())).toBe("IN_REVIEW");
    await withdrawApproval(request.id, jonas());
    const current = await copy();
    expect(current.proof!.status).toBe("DRAFT");
    expect(copyState(current)).toBe("DRAFT");
    const saved = await saveAdCopy({ orderId: main.orderId, adGroupId: groupId, copyId, ...current, path2: "bonn" }, jonas());
    expect(saved.copy.status).toBe("DRAFT");
    // Ohne laufende Freigabe lässt sich die Gruppe entfernen; der Freigabeverlauf bleibt erhalten.
    expect(await removeAdGroup({ orderId: main.orderId, adGroupId: groupId }, jonas())).toEqual({ removed: true });
    expect(await db.adCopy.count()).toBe(0);
    expect(await db.proof.count()).toBe(1);
    expect(await db.proofVersion.count()).toBe(3);
  });
});

describe("Prüfprotokoll der Conversion-Messung", () => {
  let checkId: string;
  const record = (patch: Partial<Parameters<typeof recordCheckResult>[0]> = {}) => recordCheckResult({ orderId: main.orderId, checkId, result: "FAILED", notes: "Testanfrage erscheint nicht im Konto.", checkedAt: TODAY, today: TODAY, ...patch }, jonas());
  const followUps = () => db.task.findMany({ where: { sourceType: "CONVERSION_CHECK", sourceId: checkId }, orderBy: { createdAt: "asc" } });

  it("führt je Conversion-Art eine Prüfung", async () => {
    const check = await saveConversionCheck({ orderId: main.orderId, orderItemId: itemId, kind: "Formular", name: "Kontaktformular abgesendet" }, jonas());
    expect(check.check).toMatchObject({ result: "OPEN", checkedAt: null, checkedByLabel: null });
    checkId = check.check.id;
    await expect(saveConversionCheck({ orderId: main.orderId, orderItemId: itemId, kind: "Formular", name: "kontaktformular abgesendet" }, jonas())).rejects.toThrow(/gibt es bereits/);
    await expect(saveConversionCheck({ orderId: main.orderId, orderItemId: itemId, kind: "Fax", name: "Fax" }, jonas())).rejects.toThrow(/Art der Conversion/);
    for (const kind of ["Anruf", "Kauf", "Terminbuchung"]) await saveConversionCheck({ orderId: main.orderId, orderItemId: itemId, kind, name: `${kind} gemessen` }, jonas());
    expect(await db.conversionCheck.count()).toBe(4);
  });

  it("hält Prüfer, Datum und Ergebnis fest und legt die Folgeaufgabe genau einmal an", async () => {
    await expect(record({ notes: "" })).rejects.toThrow(/was nicht funktioniert hat/);
    await expect(record({ checkedAt: addDays(TODAY, 1) })).rejects.toThrow(/Zukunft/);
    await expect(record({ followUp: { title: "Formular-Conversion reparieren", assigneeId: base.users.freelancer.id } })).rejects.toThrow(/aus dem Team des Auftrags/);
    const first = await record({ followUp: { title: "Formular-Conversion reparieren", assigneeId: base.users.lead.id, dueDate: addDays(TODAY, 3) } });
    expect(first.taskCreated).toBe(true);
    expect(first.check).toMatchObject({ result: "FAILED", checkedById: base.users.lead.id, checkedByLabel: "Jonas Meier", notes: "Testanfrage erscheint nicht im Konto." });
    expect(isoDay(first.check.checkedAt!)).toBe("2026-12-04");
    const [task] = await followUps();
    expect(task).toMatchObject({ id: first.followUpTaskId, orderId: main.orderId, orderItemId: itemId, title: "Formular-Conversion reparieren", assigneeId: base.users.lead.id, status: "TODO" });
    // Erneut abgeschickt: keine zweite Aufgabe
    const again = await record({ followUp: { title: "Formular-Conversion reparieren", assigneeId: base.users.lead.id } });
    expect(again.taskCreated).toBe(false);
    expect(await followUps()).toHaveLength(1);
  });

  it("hält die Nachprüfung fest; eine neue Folgeaufgabe entsteht erst, wenn die alte erledigt ist", async () => {
    await db.task.updateMany({ where: { sourceType: "CONVERSION_CHECK", sourceId: checkId }, data: { status: "DONE" } });
    const ok = await record({ result: "OK", notes: "Nach Korrektur des Tags kommt die Testanfrage an.", checkedAt: addDays(TODAY, -1) });
    expect(ok.check).toMatchObject({ result: "OK", checkedByLabel: "Jonas Meier" });
    expect(isoDay(ok.check.checkedAt!)).toBe("2026-12-03");
    const failed = await record({ followUp: { title: "Formular erneut prüfen" } });
    expect(failed.taskCreated).toBe(true);
    expect(await followUps()).toHaveLength(2);
    // Der Verlauf der Ergebnisse steht im Protokoll.
    expect(await db.auditLog.count({ where: { action: "ads.check_recorded", entityId: checkId } })).toBe(4);
    const open = await record({ result: "OPEN", notes: "Erst mit der neuen Website prüfbar." });
    expect(open.check).toMatchObject({ result: "OPEN", checkedById: null, checkedByLabel: null, checkedAt: null });
  });

  it("entfernt nur Prüfungen, die noch nie durchgeführt wurden", async () => {
    await record({ result: "OK", notes: "" });
    await expect(removeConversionCheck({ orderId: main.orderId, checkId }, jonas())).rejects.toThrow(/bleibt im Protokoll/);
    const fresh = await db.conversionCheck.findFirstOrThrow({ where: { kind: "Kauf" } });
    expect(await removeConversionCheck({ orderId: "fremd", checkId: fresh.id }, jonas())).toEqual({ removed: false });
    expect(await removeConversionCheck({ orderId: main.orderId, checkId: fresh.id }, jonas())).toEqual({ removed: true });
    expect(await db.conversionCheck.count()).toBe(3);
  });
});

describe("Optimierungsjournal", () => {
  let entryId: string;
  const entry = (patch: Partial<Parameters<typeof saveOptimization>[0]> = {}) => saveOptimization({ orderId: main.orderId, orderItemId: itemId, date: day(2026, 11, 20), change: "Gebotsstrategie auf „Conversions maximieren“ umgestellt.", hypothesis: "Mehr Anfragen bei gleichem Budget.", evaluateOn: day(2026, 12, 4), today: TODAY, ...patch }, jonas());

  it("hält Änderung, Hypothese und Auswertungstermin fest – ohne Doppel", async () => {
    const first = await entry();
    expect(first.created).toBe(true);
    expect(first.entry).toMatchObject({ authorLabel: "Jonas Meier", result: null, evaluatedAt: null });
    entryId = first.entry.id;
    expect((await entry()).created).toBe(false);
    expect(await db.optimizationEntry.count()).toBe(1);
    await expect(entry({ change: " " })).rejects.toThrow(/was geändert wurde/);
    await expect(entry({ date: addDays(TODAY, 1), evaluateOn: null })).rejects.toThrow(/Zukunft/);
    await expect(entry({ evaluateOn: day(2026, 11, 20) })).rejects.toThrow(/Auswertungstermin liegt nach der Änderung/);
    const changed = await entry({ entryId, evaluateOn: day(2026, 12, 11) });
    expect(isoDay(changed.entry.evaluateOn!)).toBe("2026-12-11");
  });

  it("hält das Ergebnis der Auswertung fest; danach bleibt der Eintrag, wie er ist", async () => {
    await expect(evaluateOptimization({ orderId: main.orderId, entryId, result: " " }, jonas())).rejects.toThrow(/Ergebnis der Auswertung/);
    await expect(evaluateOptimization({ orderId: "fremd", entryId, result: "x" }, jonas())).rejects.toThrow(/nicht gefunden/);
    const done = await evaluateOptimization({ orderId: main.orderId, entryId, result: "Anfragen von 9 auf 13 je Woche, Kosten je Anfrage unverändert. Beibehalten." }, jonas());
    expect(done.changed).toBe(true);
    expect(done.entry.evaluatedAt).not.toBeNull();
    expect((await evaluateOptimization({ orderId: main.orderId, entryId, result: "Anfragen von 9 auf 13 je Woche, Kosten je Anfrage unverändert. Beibehalten." }, jonas())).changed).toBe(false);
    await expect(entry({ entryId, change: "Nachträglich umgeschrieben" })).rejects.toThrow(/bereits ausgewertet/);
  });
});

describe("Anfragequalität", () => {
  let leadId: string;
  const lead = (patch: Partial<Parameters<typeof addLead>[0]> = {}) => addLead({ orderId: main.orderId, orderItemId: itemId, date: day(2026, 12, 1), label: "Anfrage Terrasse, Bonn-Beuel", channel: "Formular", today: TODAY, ...patch }, { userId: base.users.lead.id, label: "Jonas Meier" });

  it("erfasst Anfragen ohne Doppel", async () => {
    const first = await lead();
    expect(first.created).toBe(true);
    expect(first.lead).toMatchObject({ quality: "OPEN", reportedAt: null, reportedByContactId: null, valueCents: null });
    leadId = first.lead.id;
    expect((await lead({ label: "anfrage terrasse, bonn-beuel" })).created).toBe(false);
    await expect(lead({ date: addDays(TODAY, 1) })).rejects.toThrow(/Zukunft/);
    await expect(lead({ channel: "Brieftaube" })).rejects.toThrow(/auf welchem Weg/);
    await expect(lead({ label: " " })).rejects.toThrow(/kurz bezeichnen/);
    expect(await db.leadFeedback.count()).toBe(1);
  });

  it("zeigt Anfragen im Portal nur dem eigenen Kunden", async () => {
    const mine = await portalLeadItems(marlene, main.orderId);
    expect(mine).toHaveLength(1);
    expect(mine[0].leadFeedback.map((l) => l.label)).toEqual(["Anfrage Terrasse, Bonn-Beuel"]);
    expect(await portalLeadItems(stranger, main.orderId)).toEqual([]);
    await expect(portalRateLead(stranger, { orderId: main.orderId, leadId, quality: "BAD" })).rejects.toThrow(/nicht gefunden/);
    await expect(portalAddLead(stranger, { orderId: main.orderId, orderItemId: itemId, date: TODAY, label: "Fremd", channel: "Anruf", today: TODAY })).rejects.toThrow(/gehört nicht zu diesem Auftrag/);
    await expect(portalRateLead({ ...marlene, preview: true }, { orderId: main.orderId, leadId, quality: "BAD" })).rejects.toThrow(/In der Vorschau/);
    expect((await db.leadFeedback.findUniqueOrThrow({ where: { id: leadId } })).quality).toBe("OPEN");
  });

  it("nimmt die Rückmeldung des Kunden auf", async () => {
    await expect(portalRateLead(marlene, { orderId: main.orderId, leadId, quality: "PRIMA" as never })).rejects.toThrow(/Bewertung wählen/);
    const rated = await portalRateLead(marlene, { orderId: main.orderId, leadId, quality: "QUOTED", valueCents: 1450000, note: "Termin vor Ort vereinbart." });
    expect(rated.changed).toBe(true);
    expect(rated.lead).toMatchObject({ quality: "QUOTED", valueCents: 1450000, note: "Termin vor Ort vereinbart.", reportedByContactId: marlene.contactId });
    expect(rated.lead.reportedAt).not.toBeNull();
    expect((await portalRateLead(marlene, { orderId: main.orderId, leadId, quality: "QUOTED", valueCents: 1450000, note: "Termin vor Ort vereinbart." })).changed).toBe(false);
    const log = await db.auditLog.findFirstOrThrow({ where: { action: "ads.lead_rated", entityId: leadId } });
    expect(log).toMatchObject({ actorContactId: marlene.contactId, actorUserId: null });
    const own = await portalAddLead(marlene, { orderId: main.orderId, orderItemId: itemId, date: day(2026, 12, 2), label: "Anruf wegen Heckenschnitt", channel: "Anruf", quality: "BAD", note: "Bieten wir nicht an.", today: TODAY });
    expect(own.lead).toMatchObject({ quality: "BAD", reportedByContactId: marlene.contactId });
  });

  it("berechnet Kosten je qualifizierter Anfrage nur bei geeigneter Datengrundlage", () => {
    const days = [1, 2, 3].map((d) => cost(day(2026, 12, d), 3000));
    const full = sumPeriod(days, day(2026, 12, 1), day(2026, 12, 3));
    const leads = (qualities: string[]) => qualities.map((quality, i) => ({ date: day(2026, 12, 1 + (i % 3)), quality, valueCents: quality === "WON" ? 500000 : null }));
    const good = leadQualitySummary(leads(["GOOD", "QUOTED", "WON", "BAD", "OPEN"]), full);
    expect(good).toMatchObject({ total: 5, open: 1, bad: 1, qualified: 3, quoted: 1, won: 1, wonValueCents: 500000, costCents: 9000, costPerQualifiedCents: 3000, reasons: [] });
    // Zu viele unbewertete Anfragen
    const unrated = leadQualitySummary(leads(["GOOD", "QUOTED", "WON", "BAD", "OPEN", "OPEN"]), full);
    expect(unrated.costPerQualifiedCents).toBeNull();
    expect(unrated.reasons).toEqual(["Erst 4 von 6 Anfragen sind bewertet."]);
    // Zu wenige qualifizierte Anfragen
    const few = leadQualitySummary(leads(["GOOD", "WON", "BAD"]), full);
    expect(few.costPerQualifiedCents).toBeNull();
    expect(few.reasons).toEqual([expect.stringMatching(/Erst 2 qualifizierte Anfragen/)]);
    // Ein Tag ohne Werbedaten, ein Tag mit unbekannten Kosten
    const gap = leadQualitySummary(leads(["GOOD", "QUOTED", "WON"]), sumPeriod(days, day(2026, 12, 1), day(2026, 12, 4)));
    expect(gap.costPerQualifiedCents).toBeNull();
    expect(gap.reasons).toEqual(["Für 1 Tag des Zeitraums fehlen die Werbedaten."]);
    const unknown = leadQualitySummary(leads(["GOOD", "QUOTED", "WON"]), sumPeriod([...days.slice(0, 2), cost(day(2026, 12, 3), null)], day(2026, 12, 1), day(2026, 12, 3)));
    expect(unknown.costPerQualifiedCents).toBeNull();
    expect(unknown.reasons).toEqual(["An 1 Tag sind die Kosten nicht bekannt."]);
    // Gar keine Kosten: leer, nicht 0
    const none = leadQualitySummary(leads(["GOOD", "QUOTED", "WON"]), sumPeriod([], day(2026, 12, 1), day(2026, 12, 3)));
    expect(none).toMatchObject({ costCents: null, costPerQualifiedCents: null });
    expect(none.reasons).toContain("Für den Zeitraum liegen keine Kosten vor.");
    // Anfragen außerhalb des Zeitraums zählen nicht
    expect(leadQualitySummary([{ date: day(2026, 11, 30), quality: "GOOD", valueCents: null }], full)).toMatchObject({ total: 0, costPerQualifiedCents: null });
  });
});
