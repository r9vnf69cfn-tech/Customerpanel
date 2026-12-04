import { beforeAll, describe, expect, it } from "vitest";
import type { PortalViewer } from "@/lib/access";
import { addDays, day, today } from "@/lib/dates";
import type { RoleKey } from "@/lib/permissions";
import type { SessionUser } from "@/lib/session";
import { loadAgencyReport } from "@/server/agency-report";
import { addAdsAccount, saveManualMetric } from "@/server/ads-data";
import { addManualLine, createInvoiceDraft, createManualInvoiceDraft, finalizeInvoice } from "@/server/billing";
import { prepareClientUpdate } from "@/server/client-updates";
import { createReport, discardReport, loadReportMetrics, parseContent, portalReportScope, publishReport, REPORT_INCLUDE, reportView, saveReport, summarizeMetrics, type MetricRow } from "@/server/reports";
import type { BaseData } from "../prisma/seed/base";
import { createCustomer, SECOND_CUSTOMER, type Customer } from "../prisma/seed/scenario";
import { actor, db, freshBase, mainOrder, type MainOrder } from "./helpers";

// Berichte und Agenturauswertung: fehlende Messwerte bleiben leer, der veröffentlichte Stand ist
// fest, Portalzugriff nur mit „sieht Berichte“ und nur in der eigenen Firma, Agenturumsatz ohne
// Werbebudget und in Summe gleich den Belegen.

let base: BaseData;
let main: MainOrder;
let other: Customer;
let lead: { userId: string; label: string };
let accountId: string;
let itemId: string;
let reportId: string;
const now = today();
const from = addDays(now, -9);
const to = addDays(now, -6);

function sessionUser(slot: keyof BaseData["users"], role: RoleKey): SessionUser {
  const u = base.users[slot];
  return { id: u.id, name: u.name, email: u.email, role, title: null, extraPermissions: [], deniedPermissions: [], twoFactorEnabled: false, contactId: null, companyId: null, uiPrefs: {} };
}
function viewerOf(customer: Customer, slot: string): PortalViewer {
  const c = customer.contacts[slot];
  return { contactId: c.id, companyId: customer.company.id, name: `${c.firstName} ${c.lastName}`, email: c.email ?? "", preview: false };
}
const texts = { goal: "Mehr Anfragen aus Bonn", workDone: "Kampagne gepflegt", insights: "", nextSteps: "", decisions: "" };

beforeAll(async () => {
  base = await freshBase();
  main = await mainOrder(base);
  other = await createCustomer({ ...SECOND_CUSTOMER, accountManagerId: base.users.lead.id });
  lead = actor(base.users.lead);
  const item = await db.orderItem.findFirstOrThrow({ where: { orderId: main.orderId, domain: "GOOGLE_ADS", costKind: "FEE" } });
  itemId = item.id;
  accountId = (await addAdsAccount({ orderId: main.orderId, orderItemId: item.id, platform: "GOOGLE_ADS", name: "Testkonto" }, lead)).account.id;
  // Tag 1 und 2 vollständig, Tag 3 fehlt, Tag 4 ohne Conversions (Messung ausgefallen)
  const values = (clicks: number, conversions: number | null) => ({ impressions: clicks * 10, clicks, costCents: clicks * 100, conversions, conversionValueCents: null, reach: null });
  await saveManualMetric({ orderId: main.orderId, orderItemId: item.id, accountId, date: from, values: values(10, 1), today: now }, lead);
  await saveManualMetric({ orderId: main.orderId, orderItemId: item.id, accountId, date: addDays(from, 1), values: values(20, 2), today: now }, lead);
  await saveManualMetric({ orderId: main.orderId, orderItemId: item.id, accountId, date: to, values: values(30, null), today: now }, lead);
});

describe("Kennzahlen", () => {
  it("lassen fehlende Tage und fehlende Werte leer statt 0", () => {
    const row = (date: Date, clicks: number | null, conversions: number | null): MetricRow => ({ date, scopeKey: "a", entityKey: "", source: "CSV", sessions: null, impressions: null, reach: null, clicks, costCents: null, conversions, conversionValueCents: null });
    const s = summarizeMetrics([row(day(2026, 11, 1), 5, 1), row(day(2026, 11, 2), 7, null), row(day(2026, 11, 4), 0, 0)], day(2026, 11, 1), day(2026, 11, 4));
    expect(s.totals.clicks).toEqual({ value: 12, missingDays: 1 });
    expect(s.totals.conversions).toEqual({ value: 1, missingDays: 2 });
    expect(s.totals.sessions).toEqual({ value: null, missingDays: 4 });
    expect(s.fields).toEqual(["clicks", "conversions"]);
    expect(s.buckets[2].values.clicks.value).toBeNull();
    expect(s.buckets[3].values.clicks.value).toBe(0); // gemessene 0 bleibt 0
    expect([s.days, s.daysWithData, s.firstDate, s.lastDate]).toEqual([4, 3, "2026-11-01", "2026-11-04"]);
  });

  it("zählen Kampagnenzeilen statt der Kontozeile und nennen Quelle und Datenstand", async () => {
    const m = await loadReportMetrics({ companyId: main.customer.company.id, orderId: main.orderId, periodStart: from, periodEnd: to });
    const google = m.platforms.find((p) => p.platform === "GOOGLE_ADS")!;
    expect(google.totals.clicks).toEqual({ value: 60, missingDays: 1 });
    expect(google.totals.conversions).toEqual({ value: 3, missingDays: 2 });
    expect(google.totals.reach.value).toBeNull();
    expect(google.accounts).toEqual(["Testkonto"]);
    expect(google.sourceLabels).toEqual(["von Hand gepflegt"]);
    expect(google.updatedAt).not.toBeNull();
    expect(google.previous).toBeNull();
    // Die Website gehört zum Auftrag, hat aber keine Messwerte: als fehlend genannt, nicht als 0.
    expect(m.missing.map((x) => x.platform)).toContain("WEBSITE");
    expect(m.platforms.some((p) => p.platform === "WEBSITE")).toBe(false);
  });
});

describe("Kundenbericht", () => {
  it("entsteht als Entwurf, wird bewusst veröffentlicht und bleibt danach fest", async () => {
    const report = await createReport({ orderId: main.orderId, periodStart: from, periodEnd: to }, lead);
    reportId = report.id;
    expect((await createReport({ orderId: main.orderId, periodStart: from, periodEnd: to }, lead)).id).toBe(report.id);
    expect(report.status).toBe("DRAFT");
    await saveReport({ reportId, title: "Bericht Test", texts, expectedVersion: report.lockVersion }, lead);
    await expect(saveReport({ reportId, title: "veraltet", texts, expectedVersion: report.lockVersion }, lead)).rejects.toThrow();

    const first = await publishReport({ reportId }, lead);
    expect(first.fresh).toBe(true);
    expect(first.report.dataAsOf).not.toBeNull();
    expect((await publishReport({ reportId }, lead)).fresh).toBe(false);
    expect(await db.activity.count({ where: { orderId: main.orderId, visibility: "CLIENT", linkUrl: `/portal/berichte/${reportId}` } })).toBe(1);

    // Nachgetragene Werte ändern den veröffentlichten Bericht nicht.
    await saveManualMetric({ orderId: main.orderId, orderItemId: itemId, accountId, date: addDays(from, 2), values: { impressions: 999, clicks: 99, costCents: 9900, conversions: 9, conversionValueCents: null, reach: null }, today: now }, lead);
    const stored = await db.report.findUniqueOrThrow({ where: { id: reportId }, include: REPORT_INCLUDE });
    const view = await reportView(stored);
    expect(view.frozen).toBe(true);
    expect(view.metrics.platforms[0].totals.clicks).toEqual({ value: 60, missingDays: 1 });
    expect(parseContent(stored.content).goal).toBe("Mehr Anfragen aus Bonn");
    const live = await loadReportMetrics(stored);
    expect(live.platforms[0].totals.clicks.value).toBe(159);

    await expect(saveReport({ reportId, title: "Nachträglich", texts }, lead)).rejects.toThrow(/veröffentlicht/);
    await expect(discardReport(reportId, lead)).rejects.toThrow(/veröffentlicht/);
    expect((await db.report.findUniqueOrThrow({ where: { id: reportId } })).title).toBe("Bericht Test");
  });

  it("ist im Portal nur mit „sieht Berichte“ und nur für die eigene Firma sichtbar", async () => {
    const marlene = viewerOf(main.customer, "owner");
    const stranger = viewerOf(other, "owner");
    const visible = (viewer: PortalViewer, id: string) => db.report.count({ where: { id, ...portalReportScope(viewer) } });
    expect(await visible(marlene, reportId)).toBe(1);
    expect(await visible(stranger, reportId)).toBe(0);
    const draft = await createReport({ orderId: main.orderId, periodStart: addDays(from, -30), periodEnd: addDays(to, -30) }, lead);
    expect(await visible(marlene, draft.id)).toBe(0);
    await db.orderContact.updateMany({ where: { orderId: main.orderId, contactId: marlene.contactId }, data: { seesReports: false } });
    expect(await visible(marlene, reportId)).toBe(0);
    await db.orderContact.updateMany({ where: { orderId: main.orderId, contactId: marlene.contactId }, data: { seesReports: true } });
    expect(await visible(marlene, reportId)).toBe(1);
  });
});

describe("Kundenupdate", () => {
  it("wird aus Projektdaten als Entwurf vorbereitet – je Zeitraum einmal", async () => {
    const a = await prepareClientUpdate({ orderId: main.orderId, kind: "WEEKLY", reference: now, today: now }, lead);
    const b = await prepareClientUpdate({ orderId: main.orderId, kind: "WEEKLY", reference: now, today: now }, lead);
    expect(a.created).toBe(true);
    expect(b.created).toBe(false);
    expect(b.update.id).toBe(a.update.id);
    expect(a.update.status).toBe("DRAFT");
    expect(a.update.body.length).toBeGreaterThan(0);
    expect(await db.activity.count({ where: { orderId: main.orderId, title: a.update.title } })).toBe(0);
  });
});

describe("Agenturauswertung", () => {
  it("zählt Werbebudget nie zum Umsatz und stimmt in Summe mit den Belegen überein", async () => {
    const accounting = actor(base.users.accounting);
    const deposit = await db.billableItem.findFirstOrThrow({ where: { orderId: main.orderId, kind: "DEPOSIT" } });
    await finalizeInvoice({ invoiceId: (await createInvoiceDraft({ billableIds: [deposit.id] }, accounting)).id }, accounting);
    const media = await createManualInvoiceDraft({ companyId: main.customer.company.id, orderId: main.orderId }, accounting);
    await addManualLine({ invoiceId: media.id, line: { title: "Werbebudget Google Ads (verauslagt)", quantityMilli: 1000, unit: "pauschal", unitPriceCents: 30000, taxRateBp: 1900, costKind: "MEDIA_BUDGET" } }, accounting);
    await finalizeInvoice({ invoiceId: media.id }, accounting);

    const period = { from: addDays(now, -30), to: now };
    const report = await loadAgencyReport(sessionUser("owner", "OWNER"), period, now);
    const invoices = await db.invoice.findMany({ where: { status: { not: "DRAFT" } }, select: { netCents: true } });
    expect(report.revenue!.totalCents).toBe(144000);
    expect(report.revenue!.mediaCents).toBe(30000);
    expect(report.revenue!.totalCents + report.revenue!.mediaCents).toBe(invoices.reduce((s, i) => s + i.netCents, 0));
    expect(report.revenue!.invoiceNetCents).toBe(174000);
    expect(report.byCustomer.reduce((s, r) => s + (r.revenueCents ?? 0), 0)).toBe(144000);
    expect(report.byDomain.reduce((s, r) => s + (r.revenueCents ?? 0), 0)).toBe(144000);
    expect(report.margin).not.toBeNull();

    // Ohne Finanzrechte gibt es weder Umsatz noch Deckungsbeitrag – auch nicht in den Gruppen.
    const staff = await loadAgencyReport(sessionUser("staff", "STAFF"), period, now);
    expect(staff.revenue).toBeNull();
    expect(staff.margin).toBeNull();
    expect(staff.byCustomer.every((r) => r.revenueCents === null && r.labourCents === null && r.marginCents === null)).toBe(true);
  });
});
