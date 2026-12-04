import { beforeAll, describe, expect, it } from "vitest";
import { isoDay } from "@/lib/dates";
import { quoteTotals } from "@/lib/quote-calc";
import { orderFinance } from "@/server/billing";
import { applyChangeRequest, confirmChangeRequest, createChangeRequest, offerChangeRequest } from "@/server/changes";
import { briefingSections } from "@/server/onboarding";
import { createOrderFromQuote } from "@/server/orders";
import type { BaseData } from "../prisma/seed/base";
import { actor, db, freshBase, mainOrder, type MainOrder } from "./helpers";

let base: BaseData;
let main: MainOrder;

beforeAll(async () => {
  base = await freshBase();
  main = await mainOrder(base);
});

describe("Abnahme 1 – Anfrage, Angebot, bestätigte Version, Auftrag", () => {
  it("friert die angenommene Version mit Auswahl und Beträgen ein", async () => {
    const version = await db.quoteVersion.findUniqueOrThrow({ where: { id: main.versionId }, include: { items: true } });
    expect(version.status).toBe("ACCEPTED");
    expect(version.acceptedByName).toBe("Marlene Hofstetter");
    expect(version.confirmedNetCents).toBe(480000);
    expect(version.confirmedGrossCents).toBe(571200);
    expect(version.confirmedMonthlyNetCents).toBe(65000);
    const selection = version.acceptanceSelection as string[];
    const titles = version.items.filter((i) => selection.includes(i.id)).map((i) => i.title).sort();
    expect(titles).toEqual(["Google Ads Betreuung", "Website mit sechs Unterseiten", "Werbebudget Google Ads"]);
    expect(version.pdfFileId).toBeTruthy();
    // Direkt gezahltes Werbebudget gehört nicht in die Angebotssumme der Agentur.
    const totals = quoteTotals(version.items);
    expect(totals.monthly.netCents).toBe(65000);
    expect(totals.mediaDirectMonthlyCents).toBe(200000);
  });

  it("legt genau einen Auftrag mit sechs Seiten, zwei Korrekturschleifen, Betreuung und Zahlungsplan an", async () => {
    const orders = await db.order.findMany({ where: { quoteVersionId: main.versionId }, include: { items: { orderBy: { sortOrder: "asc" } } } });
    expect(orders).toHaveLength(1);
    const order = orders[0];
    expect(order.kind).toBe("COMBINED");
    const website = order.items.find((i) => i.domain === "WEBSITE")!;
    expect(website.netCents).toBe(480000);
    expect(website.includedRevisions).toBe(2);
    expect(website.sourceQuoteItemId).toBeTruthy();
    const pages = await db.sitePage.findMany({ where: { orderItemId: website.id }, orderBy: { sortOrder: "asc" } });
    expect(pages.map((p) => p.title)).toEqual(["Startseite", "Leistungen", "Über uns", "Referenzen", "Kontakt", "Impressum und Datenschutz"]);
    expect(await db.deliverable.count({ where: { orderItemId: website.id, kind: "PAGE" } })).toBe(6);

    // Zahlungsplan: 30 % Anzahlung sofort abrechenbar, 70 % mit Abschluss
    const billables = await db.billableItem.findMany({ where: { orderItemId: website.id }, orderBy: { sortOrder: "asc" } });
    expect(billables.map((b) => [b.kind, b.netCents, b.status])).toEqual([
      ["DEPOSIT", 144000, "READY"],
      ["FINAL", 336000, "PLANNED"],
    ]);

    // Betreuung: Vertrag ab dem nächsten Monatsersten, 650 € je Monat, Mindestlaufzeit 3 Monate
    const contract = await db.contract.findFirstOrThrow({ where: { orderId: order.id } });
    expect(contract.basePriceCents).toBe(65000);
    expect(contract.includedMinutes).toBe(300);
    expect(contract.minTermMonths).toBe(3);
    expect(contract.startDate.getUTCDate()).toBe(1);

    // Werbebudget: dokumentiert, aber nie abrechenbar
    const media = order.items.find((i) => i.costKind === "MEDIA_BUDGET")!;
    expect(media.netCents).toBe(200000);
    expect(await db.billableItem.count({ where: { orderItemId: media.id } })).toBe(0);
    expect(await db.budgetChange.count({ where: { orderItem: { orderId: order.id } } })).toBe(1);

    // Aufgaben, Meilensteine, Briefing, Material und Zugänge stammen aus den Vorlagen
    expect(await db.milestone.count({ where: { orderId: order.id } })).toBe(11);
    expect(await db.task.count({ where: { orderId: order.id } })).toBe(16);
    expect(await db.materialRequest.count({ where: { orderId: order.id } })).toBe(4);
    const access = await db.accessGrant.findMany({ where: { orderId: order.id } });
    expect(access.map((a) => a.kind).sort()).toEqual(["DOMAIN", "GA4", "GOOGLE_ADS", "TAG_MANAGER"]);
    const briefing = await db.briefing.findFirstOrThrow({ where: { orderId: order.id } });
    expect(briefing.status).toBe("SENT");
  });

  it("stellt gemeinsame Briefingfragen nur einmal", async () => {
    const briefing = await db.briefing.findFirstOrThrow({ where: { orderId: main.orderId } });
    const all = briefingSections(briefing.definition).flatMap((s) => s.questions);
    const facts = all.map((q) => q.factKey).filter(Boolean);
    expect(new Set(facts).size).toBe(facts.length);
    expect(all.filter((q) => q.factKey === "company.summary")).toHaveLength(1);
    expect(all.some((q) => q.label.includes("Google-Ads-Konto"))).toBe(true);
    expect(all.some((q) => q.label.includes("Website vor allem erreichen"))).toBe(true);
    // Keine Frage verlangt ein Passwort
    expect(all.some((q) => /passwort/i.test(q.label) && !/kein passwort/i.test(q.label))).toBe(false);
  });

  it("legt bei wiederholter und paralleler Übernahme keinen zweiten Auftrag an", async () => {
    const results = await Promise.all([1, 2, 3].map(() => createOrderFromQuote(main.versionId, actor(base.users.lead))));
    expect(results.every((r) => r.created === false)).toBe(true);
    expect(await db.order.count({ where: { quoteVersionId: main.versionId } })).toBe(1);
    const run = await db.automationRun.findMany({ where: { rule: { key: "quote_accepted" }, isTest: false } });
    expect(run).toHaveLength(1);
    expect(run[0].status).toBe("SUCCESS");
  });

  it("stellt Auftragsbestätigung und Briefing-Nachricht bereit", async () => {
    const confirmation = await db.fileAsset.findMany({ where: { orderId: main.orderId, category: "ORDER_CONFIRMATION" } });
    expect(confirmation).toHaveLength(1);
    expect(confirmation[0].visibility).toBe("CLIENT");
    const mails = await db.outboxMessage.findMany({ where: { templateKey: "briefing.sent", orderId: main.orderId } });
    // Marlene, Tobias und Ingrid dürfen Material liefern – jede Person erhält genau eine Nachricht
    expect(mails).toHaveLength(3);
    expect(mails.every((m) => m.status === "TEST_CAPTURED")).toBe(true);
  });
});

describe("Abnahme 6 und 7 – Nachtrag, Anzahlung, Restwert, Werbebudget", () => {
  let changeId: string;

  it("zeigt Anzahlung 1.440 € und verbleibenden ursprünglichen Auftragswert 3.360 €", async () => {
    const finance = await orderFinance(db, main.orderId, new Date());
    expect(finance.originalFeeCents).toBe(480000);
    expect(finance.changeFeeCents).toBe(0);
    expect(finance.monthlyFeeCents).toBe(65000);
    expect(finance.mediaDirectMonthlyCents).toBe(200000);
    expect(finance.readyCents).toBe(144000);
    expect(finance.plannedCents).toBe(336000);
  });

  it("macht einen angebotenen Nachtrag weder zur vereinbarten Leistung noch abrechenbar", async () => {
    const lead = actor(base.users.lead);
    const change = await createChangeRequest(
      { orderId: main.orderId, title: "Zusätzliche Unterseite „Karriere“", customerWish: "Wir suchen Auszubildende und möchten eine eigene Seite dafür.", addition: "Gestaltung und Umsetzung einer Unterseite „Karriere“ mit Stellenübersicht.", serviceId: base.services["website-extra-page"].id, domain: "WEBSITE", unitPriceCents: 48000, unit: "Seite", extraMinutes: 300, scheduleImpactDays: 3, deliverableTitles: ["Karriere"], deliverableKind: "PAGE" },
      lead,
    );
    changeId = change.id;
    expect(change.agreedScope).toContain("Website mit sechs Unterseiten");
    await offerChangeRequest(change.id, lead);
    expect(await db.orderItem.count({ where: { orderId: main.orderId, sourceChangeRequestId: change.id } })).toBe(0);
    expect(await db.billableItem.count({ where: { uniqueKey: `change:${change.id}` } })).toBe(0);
    expect(await db.sitePage.count({ where: { orderItem: { orderId: main.orderId } } })).toBe(6);
    const finance = await orderFinance(db, main.orderId, new Date());
    expect(finance.originalFeeCents).toBe(480000);
    expect(finance.changeFeeCents).toBe(0);
    // Übernahme ohne Bestätigung ist nicht möglich
    await expect(applyChangeRequest(change.id, lead)).rejects.toThrow(/bestätigter Nachtrag/);
  });

  it("übernimmt den bestätigten Nachtrag genau einmal – auch bei parallelen Versuchen", async () => {
    const contact = main.customer.contacts.owner;
    const launchBefore = await db.milestone.findFirstOrThrow({ where: { orderId: main.orderId, key: "launch" } });
    await confirmChangeRequest(
      { changeId, confirmedByName: "Marlene Hofstetter", method: "Kundenportal", shownNetCents: 48000 },
      { userId: contact.userId, contactId: contact.id, label: "Marlene Hofstetter" },
    );
    // Die Regel hat bereits übernommen; weitere Versuche ändern nichts.
    const again = await Promise.all([1, 2, 3].map(() => applyChangeRequest(changeId, actor(base.users.lead))));
    expect(again.every((r) => r.applied === false)).toBe(true);
    expect(await db.orderItem.count({ where: { sourceChangeRequestId: changeId } })).toBe(1);
    expect(await db.billableItem.count({ where: { uniqueKey: `change:${changeId}` } })).toBe(1);
    expect(await db.task.count({ where: { sourceType: "CHANGE_REQUEST", sourceId: changeId } })).toBe(1);
    const pages = await db.sitePage.findMany({ where: { orderItem: { orderId: main.orderId } } });
    expect(pages).toHaveLength(7);
    expect(pages.filter((p) => p.title === "Karriere")).toHaveLength(1);
    // Terminfolge: Launch rückt um drei Werktage
    const launchAfter = await db.milestone.findFirstOrThrow({ where: { orderId: main.orderId, key: "launch" } });
    expect(isoDay(launchAfter.plannedDate!) > isoDay(launchBefore.plannedDate!)).toBe(true);
    expect(isoDay(launchAfter.baselineDate!)).toBe(isoDay(launchBefore.plannedDate!));
    const change = await db.changeRequest.findUniqueOrThrow({ where: { id: changeId } });
    expect(change.confirmedByName).toBe("Marlene Hofstetter");
    expect(change.confirmationMethod).toBe("Kundenportal");
  });

  it("weist den Nachtrag getrennt vom ursprünglichen Auftragswert aus und hält das Werbebudget aus dem Umsatz", async () => {
    const finance = await orderFinance(db, main.orderId, new Date());
    expect(finance.originalFeeCents).toBe(480000);
    expect(finance.changeFeeCents).toBe(48000);
    expect(finance.readyCents).toBe(144000 + 48000);
    expect(finance.plannedCents).toBe(336000);
    expect(finance.mediaDirectMonthlyCents).toBe(200000);
    const billables = await db.billableItem.findMany({ where: { orderId: main.orderId } });
    expect(billables.some((b) => b.costKind === "MEDIA_BUDGET")).toBe(false);
    expect(billables.reduce((sum, b) => sum + b.netCents, 0)).toBe(480000 + 48000);
  });
});
