// Die Demogeschichte: fiktive Kunden und Vorgänge, entstanden über dieselben Fachfunktionen
// wie im Betrieb und in zeitlicher Reihenfolge abgespielt. Alle Namen, Adressen und Beträge
// sind frei erfunden.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { addDays, addMonths, isoDay, startOfMonth, today } from "@/lib/dates";
import { db } from "@/lib/db";
import { storeFile } from "@/lib/storage";
import { addComment, addProofVersion, createProof, decideItems, requestApproval, resolveComment } from "@/server/approvals";
import { runScheduledTriggers } from "@/server/automation";
import { addAdsAccount, saveManualMetric } from "@/server/ads-data";
import { addManualLine, cancelInvoice, createCorrectionDraft, createInvoiceDraft, createManualInvoiceDraft, dueReminders, finalizeInvoice, markBillableReady, publishInvoice, recordPayment, recordPaymentPromise, sendReminder } from "@/server/billing";
import { createChangeRequest, offerChangeRequest } from "@/server/changes";
import { closeEndedPeriods, earliestEnd, pauseContract, proposePriceChange, terminateContract } from "@/server/contracts";
import { saveAdTest, saveCreativeResult, saveCreatorContract, setCreatorStatus } from "@/server/creatives";
import { receiveInboundEmail } from "@/server/inbound";
import { inviteUser } from "@/server/invitations";
import { runTick } from "@/server/jobs";
import { logActivity } from "@/server/activity";
import { deliverPending } from "@/server/mail";
import { askQuery, checkMaterial, confirmAnswer, receiveMaterial, reviewBriefing, saveAnswer, submitBriefing, updateAccess } from "@/server/onboarding";
import { completeOrder, setOrderMember, startDueOrders } from "@/server/order-admin";
import { setListPrice } from "@/server/pricing";
import { addTimelineEvent, prefillReport, publishReport, saveReport } from "@/server/reports";
import { addFreeItem, addServiceItem, answerQuoteQuestion, askQuoteQuestion, createQuote, expireQuotes, sendQuote, updateItem, updateVersion } from "@/server/quotes";
import { applyShift, completeMilestone, createTask, setTaskStatus } from "@/server/tasks";
import { logTime } from "@/server/time";
import type { BaseData } from "./base";
import { Story, ago, loadHolidays, moment, realToday, recent, workdayOnOrAfter, workdayOnOrBefore, workdays } from "./clock";
import { MAIN_CUSTOMER, SECOND_CUSTOMER, acceptAs, createCustomer, draftMainQuote, draftMetaQuote, draftSingleQuote, quoteItems, staff, type Customer, type CustomerSpec, type DraftQuote } from "./scenario";

const ASSET_DIR = path.resolve(process.cwd(), "prisma/seed/assets");
const MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", svg: "image/svg+xml", pdf: "application/pdf", mp4: "video/mp4" };

type Person = { id: string; name: string };
type ContactRef = Customer["contacts"][string];

interface Ctx {
  base: BaseData;
  T: Date;
  story: Story;
}

const client = (c: ContactRef) => ({ userId: c.userId, contactId: c.id, label: `${c.firstName} ${c.lastName}` });

async function asset(name: string, opts: { as?: string; orderId?: string; companyId?: string; visibility?: "INTERNAL" | "CLIENT"; by?: Person; contact?: ContactRef; category?: string }) {
  const buffer = await readFile(path.join(ASSET_DIR, name));
  const ext = name.slice(name.lastIndexOf(".") + 1);
  return storeFile({
    name: opts.as ?? name,
    type: MIME[ext],
    buffer,
    category: opts.category,
    visibility: opts.visibility ?? "INTERNAL",
    orderId: opts.orderId ?? null,
    companyId: opts.companyId ?? null,
    uploadedByUserId: opts.by?.id ?? null,
    uploadedByContactId: opts.contact?.id ?? null,
    uploaderLabel: opts.by?.name ?? (opts.contact ? `${opts.contact.firstName} ${opts.contact.lastName}` : null),
  });
}

/** Der späteste Werktag, an dem eine Annahme noch zu einem Auftragsstart vor dem Stichtag führt. */
function acceptDayBefore(limit: Date): Date {
  for (let d = addDays(limit, -3); ; d = addDays(d, -1)) {
    const accept = workdayOnOrBefore(d);
    if (workdays(accept, 2).getTime() < limit.getTime()) return accept;
  }
}

const taskOf = (orderId: string, key: string) => db.task.findFirstOrThrow({ where: { orderId, templateKey: key, contractPeriodId: null } });
const milestoneOf = (orderId: string, key: string) => db.milestone.findFirstOrThrow({ where: { orderId, key } });
const materialOf = (orderId: string, key: string) => db.materialRequest.findFirstOrThrow({ where: { orderId, key } });
const accessOf = (orderId: string, kind: string) => db.accessGrant.findFirstOrThrow({ where: { orderId, kind: kind as never } });
const itemOf = (orderId: string, serviceKey: string) => db.orderItem.findFirstOrThrow({ where: { orderId, service: { key: serviceKey } } });

/** Erledigt eine Aufgabe und bucht die Zeit dazu. */
async function work(orderId: string, key: string, who: Person, minutes: number, note: string, opts: { force?: boolean; activity?: string; kind?: "BILLABLE" | "INTERNAL" | "GOODWILL" } = {}) {
  const task = await taskOf(orderId, key);
  if (minutes > 0) await logTime({ userId: who.id, date: today(), minutes, description: note, kind: opts.kind ?? "BILLABLE", activityType: opts.activity ?? "Umsetzung", taskId: task.id }, { userId: who.id, label: who.name });
  await setTaskStatus({ taskId: task.id, status: "DONE", force: opts.force }, staff(who));
}

/** Gleichmäßig verteilte, wiederholbare Zufallszahlen – die Demo sieht bei jedem Aufbau gleich aus. */
function seeded(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

/** Importierte Tageswerte einer Werbeplattform. Fehlende Werte bleiben leer – nie null. */
async function seedMetrics(input: { platform: "GOOGLE_ADS" | "META_ADS"; companyId: string; orderItemId: string; accountName: string; externalId: string; from: Date; to: Date; campaigns: { key: string; label: string; impressions: number; ctr: number; cpcCents: number; convRate: number }[]; seed: number; missingDays?: number[]; noConversionDays?: number[]; fileName: string; userId: string }) {
  const account = await db.adsAccount.create({ data: { companyId: input.companyId, platform: input.platform, name: input.accountName, externalId: input.externalId, connection: "NOT_CONNECTED" } });
  await db.adsAccountLink.create({ data: { adsAccountId: account.id, orderItemId: input.orderItemId } });
  const batch = await db.importBatch.create({
    data: { kind: input.platform === "GOOGLE_ADS" ? "GOOGLE_ADS_CSV" : "META_ADS_CSV", fileName: input.fileName, fileHash: `demo-${input.externalId}`, scopeKey: account.id, mapping: { date: "Tag", entity: "Kampagne", impressions: "Impressionen", clicks: "Klicks", cost: "Kosten", conversions: "Conversions" }, status: "COMMITTED", createdById: input.userId, committedAt: new Date() },
  });
  const random = seeded(input.seed);
  const rows = [];
  let index = 0;
  for (let d = input.from; d.getTime() <= input.to.getTime(); d = addDays(d, 1), index++) {
    if (input.missingDays?.includes(index)) continue;
    const weekend = d.getUTCDay() === 0 || d.getUTCDay() === 6;
    for (const c of input.campaigns) {
      const impressions = Math.round(c.impressions * (weekend ? 0.62 : 1) * (0.8 + random() * 0.4));
      const clicks = Math.round(impressions * c.ctr * (0.75 + random() * 0.5));
      const conversions = Math.round(clicks * c.convRate * (0.4 + random() * 1.3));
      rows.push({
        platform: input.platform,
        adsAccountId: account.id,
        orderItemId: input.orderItemId,
        scopeKey: account.id,
        date: d,
        entityKey: c.key,
        entityLabel: c.label,
        impressions,
        clicks,
        costCents: Math.round(clicks * c.cpcCents * (0.85 + random() * 0.3)),
        // An Tagen ohne Messung ist der Wert unbekannt, nicht 0.
        conversions: input.noConversionDays?.includes(index) ? null : conversions,
        conversionValueCents: null,
        source: "CSV",
        importBatchId: batch.id,
      });
    }
  }
  await db.metricDaily.createMany({ data: rows });
  await db.importBatch.update({ where: { id: batch.id }, data: { rowsTotal: rows.length, rowsImported: rows.length } });
  return account;
}

// ───────────────────────── Zahnarztpraxis Albers: laufende Betreuung ─────────────────────────

const ALBERS: CustomerSpec = {
  name: "Zahnarztpraxis Dr. Albers & Kollegen",
  legalName: "Dr. Albers & Kollegen Zahnärzte Partnerschaft mbB",
  industry: "Zahnmedizin",
  website: "https://praxis-albers.example",
  origin: "Empfehlung",
  street: "Kaiserstraße 31",
  zip: "53113",
  city: "Bonn",
  contacts: [
    { slot: "owner", salutation: "Herr", firstName: "Henning", lastName: "Albers", email: "h.albers@praxis-albers.example", position: "Praxisinhaber", responsibilities: ["Geschäftsführung", "Freigaben", "Budget"], isPrimary: true, portal: true },
    { slot: "office", salutation: "Frau", firstName: "Sabine", lastName: "Kötter", email: "verwaltung@praxis-albers.example", position: "Praxismanagerin", responsibilities: ["Material", "Rechnungen"], portal: true },
  ],
};

function albers({ base, T, story }: Ctx) {
  const katharina = base.users.owner;
  const lea = base.users.staff;
  const petra = base.users.accounting;
  const firstMonth = addMonths(startOfMonth(T), -4);
  const accept = acceptDayBefore(firstMonth);
  let customer: Customer;
  let draft: DraftQuote;
  let orderId = "";

  story.add(moment(workdays(accept, -5), "09:15"), "Albers: Kunde und Angebot", async () => {
    customer = await createCustomer({ ...ALBERS, accountManagerId: katharina.id });
    await db.company.update({ where: { id: customer.company.id }, data: { notes: "Empfohlen von Steuerberater Lohmann. Entscheidet schnell, möchte monatlich einen kurzen Bericht ohne Fachbegriffe." } });
    await db.customerPrice.create({ data: { companyId: customer.company.id, serviceId: base.services["consulting"].id, unitPriceCents: 10500, validFrom: firstMonth, note: "Rahmenvereinbarung: Beratung zum Sondersatz", createdById: katharina.id } });
    const quote = await createQuote({ companyId: customer.company.id, contactId: customer.contacts.owner.id, brandId: customer.brandId, title: "Google Ads Betreuung und Website-Wartung" }, staff(katharina));
    const versionId = quote.versions[0].id;
    await addServiceItem({ versionId, serviceId: base.services["google-ads-care"].id }, staff(katharina));
    await addServiceItem({ versionId, serviceId: base.services["google-ads-budget"].id }, staff(katharina));
    await addServiceItem({ versionId, serviceId: base.services["care-plus"].id }, staff(katharina));
    const items = await quoteItems(versionId);
    await updateItem({ itemId: items["google-ads-budget"].id, patch: { unitPriceCents: 120000 } }, staff(katharina));
    await updateItem({ itemId: items["care-plus"].id, patch: { isOptional: false, optionGroup: null, selected: true } }, staff(katharina));
    await updateVersion({ versionId, patch: { intro: "vielen Dank für das Gespräch in Ihrer Praxis. Wie besprochen erhalten Sie unser Angebot für die laufende Betreuung Ihrer Google-Ads-Kampagnen und die Wartung Ihrer Website." } }, staff(katharina));
    draft = { quoteId: quote.id, versionId, items: await quoteItems(versionId) };
    await sendQuote({ versionId }, staff(katharina));
  });

  story.add(moment(accept, "16:40"), "Albers: Angebot angenommen", async () => {
    const order = await acceptAs(customer, draft, [], "owner", "Bitte ab dem Ersten starten.");
    orderId = order.id;
    await setOrderMember({ orderId, userId: lea.id, role: "Wartung und Umsetzung" }, staff(katharina));
    // Wartung übernimmt Lea, die Kampagnen bleiben bei Katharina.
    await db.contract.updateMany({ where: { orderId, orderItem: { service: { key: "care-plus" } } }, data: { responsibleUserId: lea.id } });
  });

  story.add(moment(workdays(accept, 3), "11:00"), "Albers: Onboarding", async () => {
    const briefing = await db.briefing.findFirstOrThrow({ where: { orderId } });
    const office = client(customer.contacts.office);
    const key = (suffix: string) => {
      const sections = (briefing.definition as { sections: { questions: { key: string }[] }[] }).sections;
      return sections.flatMap((s) => s.questions).find((q) => q.key.endsWith(`.${suffix}`))!.key;
    };
    await saveAnswer({ briefingId: briefing.id, questionKey: key("company_summary"), value: "Zahnarztpraxis mit vier Behandlern in der Bonner Südstadt. Schwerpunkte: Prophylaxe, Implantologie, Angstpatienten." }, office);
    await saveAnswer({ briefingId: briefing.id, questionKey: key("target_group"), value: "Privat- und Kassenpatienten aus Bonn und Bad Godesberg, 30 bis 65 Jahre. Neupatienten vor allem für Prophylaxe und Implantate." }, office);
    await saveAnswer({ briefingId: briefing.id, questionKey: key("tonality"), value: "Persönlich" }, office);
    await saveAnswer({ briefingId: briefing.id, questionKey: key("ads_goal"), value: "Anfragen über das Formular" }, office);
    await saveAnswer({ briefingId: briefing.id, questionKey: key("ads_regions"), value: "Bonn, Bad Godesberg, Wachtberg" }, office);
    await saveAnswer({ briefingId: briefing.id, questionKey: key("ads_services"), value: "Bewerben: Prophylaxe, Implantate, Bleaching. Nicht bewerben: Notdienst." }, office);
    await saveAnswer({ briefingId: briefing.id, questionKey: key("ads_account"), value: "ja" }, office);
    await saveAnswer({ briefingId: briefing.id, questionKey: key("ads_account_id"), value: "481-220-7731" }, office);
    await submitBriefing(briefing.id, office);
    await reviewBriefing(briefing.id, staff(katharina));
    for (const [kind, externalId] of [["GOOGLE_ADS", "481-220-7731"], ["GA4", "G-ALB4821"], ["HOSTING", null], ["CMS", null]] as const) {
      const grant = await db.accessGrant.findFirst({ where: { orderId, kind } });
      if (grant) await updateAccess({ accessGrantId: grant.id, status: "ACTIVE", externalId, ownerLabel: "Praxis Albers", responsibleContactId: customer.contacts.office.id, checked: true }, staff(katharina));
    }
    for (const key2 of ["request_access", "tracking_check", "structure", "ad_copy", "plan_approval", "account_setup"]) {
      const task = await db.task.findFirst({ where: { orderId, templateKey: key2 } });
      if (task) await setTaskStatus({ taskId: task.id, status: "DONE", force: true }, staff(katharina));
    }
    for (const m of await db.milestone.findMany({ where: { orderId } })) await completeMilestone({ milestoneId: m.id, force: true }, staff(katharina));
    const careItem = await itemOf(orderId, "care-plus");
    const contract = await db.contract.findFirstOrThrow({ where: { orderItemId: careItem.id } });
    const site = await db.managedSite.create({
      data: { companyId: customer.company.id, contractId: contract.id, name: "praxis-albers.example", url: "https://praxis-albers.example", cms: "WordPress", hostingProvider: "Rheinhost (Vertrag des Kunden)", maintenanceIntervalDays: 30, nextMaintenanceAt: addDays(firstMonth, 2), notes: "Staging unter staging.praxis-albers.example. Terminbuchung über externes Werkzeug eingebunden." },
    });
    await db.renewal.createMany({
      data: [
        { managedSiteId: site.id, kind: "Domain", name: "praxis-albers.example", provider: "Rheinhost", renewsOn: addDays(T, 19), costCents: 1800, payer: "Kunde", autoRenew: true, remindDaysBefore: 30 },
        { managedSiteId: site.id, kind: "Lizenz", name: "Formular-Erweiterung", provider: "Hersteller", renewsOn: addDays(T, 46), costCents: 5900, payer: "Agentur", autoRenew: false, remindDaysBefore: 30, notes: "Wird weiterberechnet." },
        { managedSiteId: site.id, kind: "Zertifikat", name: "SSL-Zertifikat", provider: "Rheinhost", renewsOn: addDays(T, 88), payer: "Kunde", autoRenew: true, remindDaysBefore: 14 },
      ],
    });
  });

  // Monat für Monat: Aufgaben erledigen, Zeiten buchen, abrechnen, Zahlung verbuchen
  for (let i = 0; i <= 4; i++) {
    const month = addMonths(firstMonth, i);
    const current = i === 4;
    story.add(moment(workdays(month, 1), "09:20"), `Albers: Abrechnung ${isoDay(month)}`, async () => {
      const ready = await db.billableItem.findMany({ where: { orderId, status: "READY" }, orderBy: { servicePeriodStart: "asc" } });
      if (ready.length === 0) return;
      const invoice = await createInvoiceDraft({ billableIds: ready.map((b) => b.id) }, staff(petra));
      await finalizeInvoice({ invoiceId: invoice.id }, staff(petra));
      await publishInvoice(invoice.id, staff(petra));
    });
    if (!current) {
      const late = i === 3;
      story.add(moment(workdays(month, late ? 22 : 8), "08:05"), `Albers: Zahlung ${isoDay(month)}`, async () => {
        const open = await db.invoice.findMany({ where: { orderId, status: { in: ["ISSUED", "PARTIALLY_PAID"] } }, orderBy: { issueDate: "asc" } });
        for (const invoice of open) {
          await recordPayment({ receivedOn: today(), amountCents: invoice.grossCents - invoice.paidCents, reference: `${invoice.number} Praxis Albers`, payerName: "Dr. Albers & Kollegen", companyId: customer.company.id, allocations: [{ invoiceId: invoice.id, amountCents: invoice.grossCents - invoice.paidCents }] }, staff(petra));
        }
      });
      if (late) {
        story.add(moment(workdays(month, 18), "10:30"), "Albers: Zahlungserinnerung", async () => {
          const invoice = await db.invoice.findFirst({ where: { orderId, status: "ISSUED", dueDate: { lt: today() } } });
          if (invoice) await sendReminder({ invoiceId: invoice.id, level: 1 }, staff(petra));
        });
      }
    }
    // Kleine Änderungswünsche der Praxis verbrauchen einen Teil des Wartungskontingents.
    if (!current) {
      const [ticketMinutes, ticketNote] = ([[50, "Neue Sprechzeiten und Urlaubshinweis eingetragen"], [55, "Teamseite um zwei neue Kolleginnen ergänzt"], [45, "Stellenanzeige für Prophylaxe-Assistenz veröffentlicht"], [50, "Fehler im Kontaktformular behoben, Testanfragen geprüft"]] as const)[i];
      const ticketDay = workdayOnOrAfter(addDays(month, 14));
      story.add(moment(ticketDay, "15:35"), `Albers: Änderungswunsch ${isoDay(ticketDay)}`, async () => {
        const careItem = await itemOf(orderId, "care-plus");
        await logTime({ userId: lea.id, date: today(), minutes: ticketMinutes, description: ticketNote, kind: "BILLABLE", activityType: "Support", orderItemId: careItem.id }, { userId: lea.id, label: lea.name });
      });
    }
    // Wiederkehrende Aufgaben: in abgeschlossenen Monaten alle erledigt, im laufenden die fälligen
    for (const [offset, who] of [[2, lea], [4, katharina], [9, lea], [11, katharina], [17, katharina], [19, lea], [24, katharina]] as const) {
      const dayOf = workdayOnOrAfter(addDays(month, offset));
      story.add(moment(dayOf, offset % 2 ? "14:10" : "10:40"), `Albers: Betreuung ${isoDay(dayOf)}`, async () => {
        const due = await db.task.findMany({ where: { orderId, contractPeriod: { periodStart: month }, status: { in: ["TODO", "DOING"] }, dueDate: { lte: today() }, assigneeId: who.id } });
        for (const task of due) {
          const minutes = Math.round(((task.estimateMinutes ?? 30) * (0.8 + ((offset * 7 + i * 3) % 5) / 10)) / 5) * 5;
          await logTime({ userId: who.id, date: today(), minutes, description: task.title.replace(/ – .*$/, ""), kind: "BILLABLE", activityType: who.id === lea.id ? "Support" : "Kampagnenpflege", taskId: task.id }, { userId: who.id, label: who.name });
          await setTaskStatus({ taskId: task.id, status: "DONE" }, staff(who));
        }
      });
    }
  }

  story.add(moment(workdays(addMonths(firstMonth, 2), 6), "15:20"), "Albers: Werbedaten und Beratung", async () => {
    const adsItem = await itemOf(orderId, "google-ads-care");
    await seedMetrics({
      platform: "GOOGLE_ADS", companyId: customer.company.id, orderItemId: adsItem.id, accountName: "Praxis Dr. Albers", externalId: "481-220-7731", from: firstMonth, to: addDays(T, -2), seed: 4821, fileName: "google-ads-praxis-albers.csv", userId: katharina.id,
      missingDays: [37, 38, 39], noConversionDays: [58, 59, 60, 61],
      campaigns: [
        { key: "zahnarzt-bonn-suche", label: "Zahnarzt Bonn – Suche", impressions: 620, ctr: 0.061, cpcCents: 148, convRate: 0.07 },
        { key: "prophylaxe-suche", label: "Prophylaxe – Suche", impressions: 340, ctr: 0.048, cpcCents: 112, convRate: 0.09 },
        { key: "implantate-suche", label: "Implantate – Suche", impressions: 210, ctr: 0.039, cpcCents: 264, convRate: 0.04 },
      ],
    });
    await db.timelineEvent.createMany({
      data: [
        { companyId: customer.company.id, orderId, date: addDays(firstMonth, 37), kind: "Störung", title: "Import für drei Tage unvollständig", note: "Für diese Tage liegen keine Werte vor.", createdById: katharina.id },
        { companyId: customer.company.id, orderId, date: addDays(firstMonth, 58), kind: "Tracking", title: "Conversion-Messung ausgefallen", note: "Nach Umstellung des Einwilligungsbanners wurden vier Tage lang keine Conversions gemessen.", createdById: katharina.id },
        { companyId: customer.company.id, orderId, date: addDays(firstMonth, 62), kind: "Tracking", title: "Conversion-Messung wiederhergestellt", createdById: katharina.id },
        { companyId: customer.company.id, orderId, date: addDays(firstMonth, 75), kind: "Kampagne", title: "Neue Anzeigentexte für Prophylaxe", createdById: katharina.id },
      ],
    });
  });

  story.add(recent("09:05"), "Albers: Tickets und Kontingent", async () => {
    const site = await db.managedSite.findFirstOrThrow({ where: { companyId: customer.company.id } });
    const careItem = await itemOf(orderId, "care-plus");
    const office = customer.contacts.office;
    await db.ticket.create({ data: { number: "T-0001", companyId: customer.company.id, orderId, managedSiteId: site.id, title: "Neue Sprechzeiten ab Januar eintragen", description: "Bitte auf der Startseite und der Kontaktseite ändern: Mo–Do 8 bis 18 Uhr, Fr 8 bis 14 Uhr.", url: "https://praxis-albers.example/kontakt", priority: "NORMAL", status: "IN_PROGRESS", classification: "INCLUDED", assigneeId: lea.id, reporterContactId: office.id, reporterLabel: "Sabine Kötter" } });
    await db.ticket.create({ data: { number: "T-0002", companyId: customer.company.id, orderId, managedSiteId: site.id, title: "Online-Terminbuchung lädt auf dem iPhone nicht", description: "Zwei Patienten haben angerufen: Der Button „Termin buchen“ reagiert auf dem iPhone nicht.", url: "https://praxis-albers.example/termin", priority: "HIGH", status: "NEW", classification: "UNCLASSIFIED", reporterContactId: office.id, reporterLabel: "Sabine Kötter" } });
    await db.numberSequence.upsert({ where: { key: "TICKET" }, update: { nextValue: 3 }, create: { key: "TICKET", label: "Tickets", pattern: "T-{0000}", nextValue: 3, yearlyReset: false } });
    // Größere Textänderungen: das Wartungskontingent dieses Monats ist fast aufgebraucht
    await logTime({ userId: lea.id, date: today(), minutes: 95, description: "Leistungsseiten nach Praxisumbau überarbeitet", kind: "BILLABLE", activityType: "Support", orderItemId: careItem.id }, { userId: lea.id, label: lea.name });
    await logTime({ userId: lea.id, date: today(), minutes: 20, description: "Rückfrage zur Terminbuchung nachgestellt (Kulanz)", kind: "GOODWILL", activityType: "Support", orderItemId: careItem.id }, { userId: lea.id, label: lea.name });
  });

  // Die Praxis kündigt die Wartung fristgerecht zum Ende der Mindestlaufzeit.
  story.add(ago(3, "11:40"), "Albers: Kündigung der Website-Wartung", async () => {
    const careItem = await itemOf(orderId, "care-plus");
    const contract = await db.contract.findFirstOrThrow({ where: { orderItemId: careItem.id } });
    await terminateContract({ contractId: contract.id, endDate: earliestEnd(contract, today()), note: "Kündigung per E-Mail von Frau Kötter: Die Praxis stellt eine eigene IT-Kraft ein, die die Wartung danach übernimmt." }, staff(katharina));
  });
}

// ───────────────────────── Lindgrün: Website und Google Ads ─────────────────────────

function lindgruen({ base, T, story }: Ctx) {
  const katharina = base.users.owner;
  const jonas = base.users.lead;
  const lea = base.users.staff;
  const petra = base.users.accounting;
  const timo = base.users.freelancer;
  // Die Betreuung beginnt am Ersten des Monats, der mindestens gut fünf Wochen zurückliegt – so
  // liegt die Anfangsphase des Projekts sicher vor den Ereignissen der letzten Tage.
  const careStart = startOfMonth(addDays(T, -37));
  const accept = acceptDayBefore(careStart);
  const start = workdays(accept, 2);
  let customer: Customer;
  let draft: DraftQuote;
  let orderId = "";
  let leadId = "";
  let websiteItemId = "";
  let adsItemId = "";
  const proofs: Record<string, string> = {};
  const versions: Record<string, string> = {};
  const requests: Record<string, string> = {};
  const comments: Record<string, string> = {};
  const bkey = async (suffix: string) => {
    const briefing = await db.briefing.findFirstOrThrow({ where: { orderId } });
    const sections = (briefing.definition as { sections: { questions: { key: string }[] }[] }).sections;
    return { briefingId: briefing.id, questionKey: sections.flatMap((s) => s.questions).find((q) => q.key.endsWith(`.${suffix}`))!.key };
  };

  story.add(moment(workdays(accept, -8), "10:20"), "Lindgrün: Anfrage", async () => {
    const lead = await db.lead.create({
      data: {
        source: "Empfehlung", sourceDetail: "Empfohlen von Tischlerei Brenner", companyName: MAIN_CUSTOMER.name, contactName: "Marlene Hofstetter", email: "m.hofstetter@lindgruen-gartenbau.example", phone: "0228 555 01 77", website: MAIN_CUSTOMER.website,
        services: ["Website", "Google Ads"], budgetRange: "3.000 bis 8.000 €", desiredStart: "möglichst bald, vor der Frühjahrssaison",
        message: "Unsere Website ist zehn Jahre alt und auf dem Handy kaum zu bedienen. Außerdem möchten wir bei Google besser gefunden werden.",
        stageId: base.stages.new, ownerId: jonas.id, valueCents: 480000 + 3 * 65000, nextStep: "Erstgespräch führen", followUpAt: workdays(accept, -7), dedupeKey: "m.hofstetter@lindgruen-gartenbau.example",
      },
    });
    leadId = lead.id;
    await logActivity({ type: "CALL", title: "Anruf: Anfrage Website und Google Ads", body: "Frau Hofstetter ruft auf Empfehlung von Tischlerei Brenner an. Termin für ein Erstgespräch vereinbart.", leadId, authorUserId: katharina.id, authorLabel: katharina.name });
  });

  story.add(moment(workdays(accept, -7), "14:00"), "Lindgrün: Erstgespräch", async () => {
    customer = await createCustomer({ ...MAIN_CUSTOMER, accountManagerId: jonas.id });
    const guide = await db.callGuide.findFirstOrThrow({ where: { name: "Erstgespräch" } });
    const answers = {
      anlass: "Website veraltet, mobil kaum nutzbar. Anfragen kommen fast nur über Empfehlungen.",
      summary: "Wir planen, bauen und pflegen Privatgärten in Bonn und im Rhein-Sieg-Kreis – vom Entwurf bis zur Pflege.",
      zielgruppe: "Eigenheimbesitzer im Raum Bonn, 40 bis 70 Jahre, die ihren Garten neu anlegen oder dauerhaft pflegen lassen möchten.",
      bisher: "Anzeigen im Wochenblatt, ohne messbares Ergebnis. Google-Unternehmensprofil vorhanden, kaum gepflegt.",
      entscheider: "Marlene Hofstetter (Geschäftsführerin)",
      budget: "3.000 bis 8.000 €",
      start: "Vor der Frühjahrssaison",
    };
    await db.callSession.create({ data: { leadId, companyId: customer.company.id, guideId: guide.id, guideSnapshot: guide.questions as object, answers, notes: "Sehr klare Vorstellungen, wenig Zeit. Tobias Reuter kümmert sich um Material.", conductedById: jonas.id, appliedAt: new Date() } });
    // Antworten mit fachlicher Kennung gehen in die Kundenakte und später als Vorschlag ins Briefing.
    await db.companyFact.createMany({
      data: [
        { companyId: customer.company.id, key: "company.summary", label: "Was macht Ihr Unternehmen – in zwei, drei Sätzen?", value: answers.summary, sourceType: "CALL", updatedBy: jonas.name },
        { companyId: customer.company.id, key: "company.target_group", label: "Wen möchten Sie erreichen?", value: answers.zielgruppe, sourceType: "CALL", updatedBy: jonas.name },
      ],
    });
    await db.lead.update({ where: { id: leadId }, data: { companyId: customer.company.id, contactId: customer.contacts.owner.id, stageId: base.stages.qualified, nextStep: "Angebot senden", followUpAt: workdays(accept, -5) } });
    await logActivity({ type: "MEETING", title: "Erstgespräch", body: "Bedarf: neue Website mit sechs Unterseiten, Google Ads für Gartenbau und Gartenpflege. Budget für Werbung rund 2.000 € im Monat.", leadId, companyId: customer.company.id, authorUserId: jonas.id, authorLabel: jonas.name });
  });

  story.add(moment(workdays(accept, -5), "11:30"), "Lindgrün: Angebot", async () => {
    draft = await draftMainQuote(base, customer, { title: "Neue Website und Google Ads" });
    await db.quote.update({ where: { id: draft.quoteId }, data: { leadId } });
    await updateVersion({ versionId: draft.versionId, patch: { intro: "vielen Dank für das offene Gespräch. Sie erhalten unser Angebot für Ihre neue Website und die laufende Betreuung Ihrer Google-Ads-Kampagnen. Die Wartung der Website können Sie als Option hinzuwählen." } }, staff(jonas));
    await sendQuote({ versionId: draft.versionId, message: "Bei Fragen zu einzelnen Positionen können Sie direkt im Angebot nachfragen." }, staff(jonas));
    await db.lead.update({ where: { id: leadId }, data: { stageId: base.stages.quoted, nextStep: "Nachfassen, falls keine Rückmeldung", followUpAt: workdays(accept, -1) } });
  });

  story.add(moment(workdays(accept, -3), "17:45"), "Lindgrün: Rückfrage zum Angebot", async () => {
    await askQuoteQuestion({ versionId: draft.versionId, itemId: draft.items["google-ads-budget"].id, body: "Zahlen wir das Werbebudget an Sie oder direkt an Google? Und können wir es in den Wintermonaten senken?" }, client(customer.contacts.owner));
  });
  story.add(moment(workdays(accept, -2), "09:10"), "Lindgrün: Antwort auf Rückfrage", async () => {
    const question = await db.quoteQuestion.findFirstOrThrow({ where: { quoteVersionId: draft.versionId } });
    await answerQuoteQuestion({ questionId: question.id, answer: "Das Werbebudget zahlen Sie direkt an Google – es läuft nicht über unsere Rechnung. Sie können es jederzeit anpassen; wir stimmen jede Änderung vorher mit Ihnen ab und halten sie im Budgetplan fest." }, staff(jonas));
  });

  story.add(moment(accept, "11:20"), "Lindgrün: Angebot angenommen", async () => {
    const order = await acceptAs(customer, draft, [], "owner");
    orderId = order.id;
    websiteItemId = (await itemOf(orderId, "website")).id;
    adsItemId = (await itemOf(orderId, "google-ads-care")).id;
  });
  story.add(moment(accept, "14:30"), "Lindgrün: Team", async () => {
    await setOrderMember({ orderId, userId: lea.id, role: "Design und Umsetzung" }, staff(jonas));
    await setOrderMember({ orderId, userId: timo.id, role: "Entwicklung (frei)" }, staff(jonas));
    for (const key of ["design_draft", "build_pages", "seo_basics"]) {
      const task = await taskOf(orderId, key);
      await db.task.update({ where: { id: task.id }, data: { assigneeId: key === "build_pages" ? timo.id : lea.id } });
    }
    await db.task.updateMany({ where: { orderId, templateKey: "ad_copy" }, data: { assigneeId: lea.id } });
    await db.orderContact.updateMany({ where: { orderId, contactId: customer.contacts.marketing.id }, data: { canApprove: false, canApproveBudget: false } });
  });

  story.add(moment(workdays(accept, 1), "09:30"), "Lindgrün: Anzahlungsrechnung", async () => {
    const deposit = await db.billableItem.findFirstOrThrow({ where: { orderId, kind: "DEPOSIT" } });
    const invoice = await createInvoiceDraft({ billableIds: [deposit.id] }, staff(petra));
    await finalizeInvoice({ invoiceId: invoice.id }, staff(petra));
    await publishInvoice(invoice.id, staff(petra));
  });
  story.add(moment(workdays(addDays(workdays(accept, 1), 14), 6), "10:15"), "Lindgrün: Zahlungserinnerung Anzahlung", async () => {
    const invoice = await db.invoice.findFirstOrThrow({ where: { orderId, type: "PARTIAL" } });
    const due = (await dueReminders(db, new Date())).find((r) => r.invoiceId === invoice.id);
    if (due) await sendReminder({ invoiceId: invoice.id, level: due.level }, staff(petra));
  });
  story.add(moment(workdays(accept, 9), "08:10"), "Lindgrün: Teilzahlung", async () => {
    const invoice = await db.invoice.findFirstOrThrow({ where: { orderId, type: "PARTIAL" } });
    await recordPayment({ receivedOn: today(), amountCents: 100000, reference: `Abschlag ${invoice.number}`, payerName: "Lindgruen Garten- und Landschaftsbau", companyId: customer.company.id, note: "Laut Frau Paulsen folgt der Rest mit der nächsten Rechnung.", allocations: [{ invoiceId: invoice.id, amountCents: 100000 }] }, staff(petra));
  });

  // Onboarding: das Briefing wird begonnen, aber nicht abgesendet
  story.add(moment(workdays(start, 1), "19:40"), "Lindgrün: Briefing begonnen", async () => {
    const marlene = client(customer.contacts.owner);
    await confirmAnswer(await bkey("company_summary"), marlene);
    await confirmAnswer(await bkey("target_group"), marlene);
    await saveAnswer({ ...(await bkey("competitors")), value: "Gartenbau Siebengebirge, Grünwerk Bonn" }, marlene);
    await saveAnswer({ ...(await bkey("tonality")), value: "Persönlich" }, marlene);
    await saveAnswer({ ...(await bkey("website_goal")), value: "Anfragen gewinnen" }, marlene);
    await saveAnswer({ ...(await bkey("existing_site")), value: "ja" }, marlene);
    await saveAnswer({ ...(await bkey("existing_url")), value: "https://lindgruen-gartenbau.example" }, marlene);
    await saveAnswer({ ...(await bkey("domain_owner")), value: "Bisherige Agentur" }, marlene);
    await saveAnswer({ ...(await bkey("ads_goal")), value: "Anfragen über das Formular" }, marlene);
    await saveAnswer({ ...(await bkey("ads_regions")), value: "Bonn, Rhein-Sieg-Kreis, Köln-Süd" }, marlene);
    await saveAnswer({ ...(await bkey("ads_services")), value: "Bewerben: Gartenplanung, Gartenbau, Pflege im Jahresvertrag. Nicht bewerben: Baumfällungen, Winterdienst." }, marlene);
    await saveAnswer({ ...(await bkey("ads_account")), value: "nein" }, marlene);
  });

  story.add(moment(workdays(start, 2), "10:00"), "Lindgrün: Zugänge angefragt", async () => {
    await updateAccess({ accessGrantId: (await accessOf(orderId, "DOMAIN")).id, status: "REQUESTED", ownerLabel: "Bisherige Agentur (Webkontor Rheinland)", responsibleContactId: customer.contacts.marketing.id, notes: "Die Domain liegt noch bei der bisherigen Agentur. Herr Reuter fordert den Umzugscode an." }, staff(jonas));
    await updateAccess({ accessGrantId: (await accessOf(orderId, "GOOGLE_ADS")).id, status: "INVITED", ownerLabel: "Lindgrün", responsibleContactId: customer.contacts.owner.id, notes: "Neues Konto durch den Kunden angelegt, Einladung an uns verschickt." }, staff(jonas));
    await updateAccess({ accessGrantId: (await accessOf(orderId, "GA4")).id, status: "REQUESTED", ownerLabel: "Lindgrün", responsibleContactId: customer.contacts.marketing.id }, staff(jonas));
  });

  story.add(moment(workdays(start, 3), "10:00"), "Lindgrün: Kickoff", async () => {
    await db.meeting.create({
      data: {
        title: "Kickoff Website und Google Ads", companyId: customer.company.id, orderId, scheduledAt: new Date(), durationMinutes: 90, location: "Bei Lindgrün, Am Mühlenbach 7", status: "HELD", heldAt: new Date(), ownerUserId: jonas.id,
        participants: [{ name: "Marlene Hofstetter", kind: "Kunde" }, { name: "Tobias Reuter", kind: "Kunde" }, { name: jonas.name, kind: "Agentur" }, { name: lea.name, kind: "Agentur" }],
        agenda: [{ title: "Ziele der Website", done: true }, { title: "Seitenstruktur", done: true }, { title: "Material und Zugänge", done: true }, { title: "Zeitplan", done: true }],
        protocol: "Sechs Seiten bestätigt: Startseite, Leistungen, Über uns, Referenzen, Kontakt, Impressum und Datenschutz. Herr Reuter liefert Fotos und Texte, das Logo als Vektordatei besorgt er vom Grafiker. Die Domain liegt noch bei der bisherigen Agentur.",
        outcomes: [{ kind: "DECISION", text: "Seitenstruktur mit sechs Seiten bestätigt." }, { kind: "TASK", text: "Logo als Vektordatei beim Grafiker anfordern (Herr Reuter)." }, { kind: "TASK", text: "Umzugscode der Domain bei der bisherigen Agentur anfordern (Herr Reuter)." }],
      },
    });
    await logActivity({ type: "DECISION", title: "Seitenstruktur bestätigt", body: "Sechs Seiten: Startseite, Leistungen, Über uns, Referenzen, Kontakt, Impressum und Datenschutz.", orderId, authorUserId: jonas.id, authorLabel: jonas.name, clientVisible: true });
    await work(orderId, "kickoff_call", jonas, 105, "Kickoff vor Ort inklusive Anfahrt", { activity: "Abstimmung" });
    await completeMilestone({ milestoneId: (await milestoneOf(orderId, "kickoff")).id }, staff(jonas));
    await work(orderId, "sitemap", jonas, 90, "Seitenstruktur aus dem Kickoff ausgearbeitet", { force: true, activity: "Konzeption" });
    await completeMilestone({ milestoneId: (await milestoneOf(orderId, "structure")).id, force: true }, staff(jonas));
  });

  story.add(moment(workdays(start, 4), "16:15"), "Lindgrün: Material vom Kunden", async () => {
    const tobias = customer.contacts.marketing;
    const photos = [];
    for (const n of [1, 2, 3]) photos.push(await asset(`lindgruen-foto-${n}.jpg`, { as: `garten-projekt-${n}.jpg`, orderId, companyId: customer.company.id, contact: tobias, visibility: "CLIENT" }));
    await receiveMaterial({ materialRequestId: (await materialOf(orderId, "photos")).id, fileIds: photos.map((f) => f.id), note: "Erste Auswahl, weitere Bilder folgen nach der Saison." }, client(tobias));
    const logo = await asset("lindgruen-logo-klein.png", { as: "logo-lindgruen.png", orderId, companyId: customer.company.id, contact: tobias, visibility: "CLIENT" });
    await receiveMaterial({ materialRequestId: (await materialOf(orderId, "logo")).id, fileIds: [logo.id] }, client(tobias));
  });
  story.add(moment(workdays(start, 5), "09:25"), "Lindgrün: Material geprüft", async () => {
    await checkMaterial({ materialRequestId: (await materialOf(orderId, "photos")).id, result: "CHECKED", note: "Auflösung reicht für alle Formate." }, staff(lea));
    await checkMaterial({ materialRequestId: (await materialOf(orderId, "logo")).id, result: "REPLACEMENT_REQUESTED", note: "Die Datei ist nur 180 Pixel breit und wird auf großen Bildschirmen unscharf. Wir brauchen das Logo als Vektordatei (SVG oder PDF) – der Gestalter des Logos oder Ihre Druckerei hat sie in der Regel." }, staff(lea));
  });

  story.add(moment(workdays(start, 6), "11:10"), "Lindgrün: Google-Zugänge aktiv", async () => {
    await updateAccess({ accessGrantId: (await accessOf(orderId, "GOOGLE_ADS")).id, status: "ACTIVE", externalId: "732-118-4409", checked: true }, staff(jonas));
    await updateAccess({ accessGrantId: (await accessOf(orderId, "GA4")).id, status: "ACTIVE", externalId: "G-LG7321", checked: true }, staff(jonas));
    await work(orderId, "request_access", jonas, 25, "Kontozugriff geprüft, Verwaltungszugriff bestätigt", { activity: "Kampagnenpflege" });
    await completeMilestone({ milestoneId: (await milestoneOf(orderId, "access")).id }, staff(jonas));
  });

  // Design der Startseite: Version 1 mit Änderungswunsch, Version 2 freigegeben
  story.add(moment(workdays(start, 9), "16:50"), "Lindgrün: Startseite Version 1", async () => {
    const deliverable = await db.deliverable.findFirstOrThrow({ where: { orderId, title: "Startseite" }, include: { sitePage: true } });
    const proof = await createProof({ orderId, orderItemId: websiteItemId, deliverableId: deliverable.id, sitePageId: deliverable.sitePage?.id ?? null, title: "Startseite", kind: "IMAGE", placement: "Desktop, 1440 px" }, staff(lea));
    proofs.home = proof.id;
    const file = await asset("lindgruen-startseite-v1.png", { as: "startseite-entwurf-v1.png", orderId, companyId: customer.company.id, by: lea });
    versions.home1 = (await addProofVersion({ proofId: proof.id, fileId: file.id, note: "Erster Entwurf. Logo vorläufig von der bisherigen Website übernommen.", viewport: "Desktop" }, staff(lea))).id;
    await addComment({ proofVersionId: versions.home1, body: "Für den Launch tauschen wir das Logo gegen die Vektordatei.", internal: true }, staff(lea));
    await work(orderId, "design_draft", lea, 460, "Startseite gestaltet", { activity: "Design" });
  });
  story.add(moment(workdays(start, 10), "09:40"), "Lindgrün: Freigabe Startseite angefragt", async () => {
    const request = await requestApproval({ orderId, title: "Design der Startseite", message: "Der Entwurf zeigt die Startseite in der Desktop-Ansicht. Bitte markieren Sie Änderungswünsche direkt im Bild.", proofVersionIds: [versions.home1], dueDate: workdays(start, 13), milestoneId: (await milestoneOf(orderId, "design")).id, blocksTaskIds: [(await taskOf(orderId, "build_pages")).id] }, staff(jonas));
    requests.home1 = request.id;
    await work(orderId, "design_approval", jonas, 40, "Entwurf zur Freigabe vorgelegt und erläutert", { activity: "Abstimmung" });
  });
  story.add(moment(workdays(start, 11), "20:15"), "Lindgrün: Änderungswunsch zur Startseite", async () => {
    const marlene = client(customer.contacts.owner);
    comments.phone = (await addComment({ proofVersionId: versions.home1, body: "Die Telefonnummer muss oben sofort zu sehen sein – die meisten Kunden rufen an.", anchor: { x: 86, y: 1.8 } }, marlene)).id;
    comments.green = (await addComment({ proofVersionId: versions.home1, body: "Das Grün wirkt sehr dunkel. Bitte freundlicher, und der Button sollte direkt zur Terminvereinbarung führen.", anchor: { x: 50, y: 17.5 } }, marlene)).id;
    const item = await db.approvalItem.findFirstOrThrow({ where: { approvalRequestId: requests.home1 } });
    await decideItems({ decisions: [{ itemId: item.id, decision: "CHANGES_REQUESTED", comment: "Gefällt uns grundsätzlich gut. Bitte die beiden markierten Punkte ändern." }] }, marlene);
  });
  story.add(moment(workdays(start, 13), "15:30"), "Lindgrün: Startseite Version 2", async () => {
    const file = await asset("lindgruen-startseite-v2.png", { as: "startseite-entwurf-v2.png", orderId, companyId: customer.company.id, by: lea });
    versions.home2 = (await addProofVersion({ proofId: proofs.home, fileId: file.id, note: "Telefonnummer im Kopf, helleres Grün, Button „Beratungstermin vereinbaren“.", viewport: "Desktop" }, staff(lea))).id;
    await resolveComment({ commentId: comments.phone, resolved: true }, staff(lea));
    await resolveComment({ commentId: comments.green, resolved: true }, staff(lea));
    await logTime({ userId: lea.id, date: today(), minutes: 150, description: "Korrekturschleife 1: Startseite überarbeitet", kind: "BILLABLE", activityType: "Design", orderItemId: websiteItemId }, { userId: lea.id, label: lea.name });
    const request = await requestApproval({ orderId, title: "Design der Startseite – Version 2", message: "Beide Punkte sind umgesetzt: Die Telefonnummer steht jetzt im Kopf, das Grün ist heller.", proofVersionIds: [versions.home2], dueDate: workdays(start, 15) }, staff(jonas));
    requests.home2 = request.id;
  });
  story.add(moment(workdays(start, 14), "08:50"), "Lindgrün: Startseite freigegeben", async () => {
    const item = await db.approvalItem.findFirstOrThrow({ where: { approvalRequestId: requests.home2 } });
    await decideItems({ decisions: [{ itemId: item.id, decision: "APPROVED", comment: "So passt es. Freigegeben." }] }, client(customer.contacts.owner));
    const design = await milestoneOf(orderId, "design");
    if (design.status !== "DONE") await completeMilestone({ milestoneId: design.id, force: true }, staff(jonas));
  });

  // Google Ads: Messung geprüft, Kampagnenplan freigegeben, Kampagnen laufen
  story.add(moment(workdays(start, 9), "10:30"), "Lindgrün: Conversion-Messung", async () => {
    await work(orderId, "tracking_check", jonas, 110, "Conversion-Messung für Formular und Anruf geprüft", { activity: "Kampagnenpflege" });
    await db.conversionCheck.createMany({
      data: [
        { orderItemId: adsItemId, kind: "Formular", name: "Kontaktformular abgesendet", result: "OK", notes: "Testanfrage erscheint im Konto.", checkedById: jonas.id, checkedByLabel: jonas.name, checkedAt: new Date() },
        { orderItemId: adsItemId, kind: "Anruf", name: "Klick auf Telefonnummer", result: "OK", notes: "Wird als Ereignis gezählt.", checkedById: jonas.id, checkedByLabel: jonas.name, checkedAt: new Date() },
        { orderItemId: adsItemId, kind: "Einwilligung", name: "Messung nur mit Einwilligung", result: "OPEN", notes: "Erst mit der neuen Website prüfbar." },
      ],
    });
    await completeMilestone({ milestoneId: (await milestoneOf(orderId, "tracking")).id }, staff(jonas));
  });
  story.add(moment(workdays(start, 12), "15:00"), "Lindgrün: Kampagnenplan", async () => {
    await work(orderId, "structure", jonas, 170, "Kampagnenstruktur für Gartenbau und Gartenpflege geplant", { force: true, activity: "Konzeption" });
    await work(orderId, "ad_copy", lea, 140, "Anzeigentexte für zwei Kampagnen geschrieben", { activity: "Text" });
    const garten = await db.campaign.create({ data: { orderItemId: adsItemId, name: "Gartenbau Bonn – Suche", channel: "Suche", goal: "Anfragen über das Formular", regions: "Bonn, Rhein-Sieg-Kreis, Köln-Süd", dailyBudgetCents: 4200, status: "LIVE", negatives: ["kostenlos", "selber machen", "ausbildung", "jobs"], notes: "Hauptkampagne. Zwei Drittel des Budgets.", sortOrder: 0 } });
    const pflege = await db.campaign.create({ data: { orderItemId: adsItemId, name: "Gartenpflege – Suche", channel: "Suche", goal: "Anfragen für Pflege im Jahresvertrag", regions: "Bonn, Rhein-Sieg-Kreis", dailyBudgetCents: 2400, status: "LIVE", negatives: ["winterdienst", "baumfällung", "minijob"], sortOrder: 1 } });
    const g1 = await db.adGroup.create({ data: { campaignId: garten.id, name: "Garten neu anlegen", intent: "Sucht einen Betrieb für die Neuanlage", landingUrl: "https://lindgruen-gartenbau.example/leistungen", keywords: [{ text: "garten neu anlegen lassen", match: "PHRASE" }, { text: "gartenbau bonn", match: "PHRASE" }, { text: "landschaftsgärtner bonn", match: "EXACT" }], sortOrder: 0 } });
    const g2 = await db.adGroup.create({ data: { campaignId: garten.id, name: "Terrasse und Wege", intent: "Sucht Pflaster- und Terrassenbau", landingUrl: "https://lindgruen-gartenbau.example/leistungen", keywords: [{ text: "terrasse bauen lassen bonn", match: "PHRASE" }, { text: "gartenwege pflastern", match: "PHRASE" }], sortOrder: 1 } });
    const g3 = await db.adGroup.create({ data: { campaignId: pflege.id, name: "Pflege im Jahresvertrag", intent: "Sucht regelmäßige Gartenpflege", landingUrl: "https://lindgruen-gartenbau.example/leistungen", keywords: [{ text: "gartenpflege bonn", match: "PHRASE" }, { text: "gartenpflege jahresvertrag", match: "PHRASE" }], sortOrder: 0 } });
    const copies = [
      await db.adCopy.create({ data: { adGroupId: g1.id, label: "Variante A", headlines: ["Gartenbau in Bonn", "Ihr Garten vom Meisterbetrieb", "Entwurf, Bau und Pflege"], descriptions: ["Wir planen und bauen Privatgärten in Bonn und Umgebung. Jetzt Termin vereinbaren.", "Seit 1998. Eigene Kolonnen, ein Ansprechpartner von Anfang bis Ende."], path1: "gartenbau", path2: "bonn", finalUrl: "https://lindgruen-gartenbau.example/leistungen", status: "IN_REVIEW" } }),
      await db.adCopy.create({ data: { adGroupId: g2.id, label: "Variante A", headlines: ["Terrasse bauen lassen", "Naturstein und Holz", "Festpreis nach Aufmaß"], descriptions: ["Terrassen, Wege und Mauern aus einer Hand. Kostenloser Termin im Garten.", "Meisterbetrieb aus Bonn mit über 600 gebauten Gärten."], path1: "terrasse", path2: "", finalUrl: "https://lindgruen-gartenbau.example/leistungen", status: "IN_REVIEW" } }),
      await db.adCopy.create({ data: { adGroupId: g3.id, label: "Variante A", headlines: ["Gartenpflege im Jahresvertrag", "Feste Termine, fester Preis", "Gärtner aus Bonn"], descriptions: ["Schnitt, Düngung, Rasenpflege: Wir halten Ihren Garten das ganze Jahr in Form.", "Pflege ab 95 € im Monat. Jetzt unverbindlich anfragen."], path1: "gartenpflege", path2: "", finalUrl: "https://lindgruen-gartenbau.example/leistungen", status: "IN_REVIEW" } }),
    ];
    const ids: string[] = [];
    for (const copy of copies) {
      const group = [g1, g2, g3].find((g) => g.id === copy.adGroupId)!;
      const proof = await createProof({ orderId, orderItemId: adsItemId, adCopyId: copy.id, title: `Anzeigentext: ${group.name}`, kind: "TEXT", placement: "Google Suche" }, staff(lea));
      ids.push((await addProofVersion({ proofId: proof.id, textContent: { headlines: copy.headlines, descriptions: copy.descriptions, path1: copy.path1, path2: copy.path2, finalUrl: copy.finalUrl } }, staff(lea))).id);
    }
    const request = await requestApproval({ orderId, title: "Kampagnenplan und Anzeigentexte", message: "Zwei Kampagnen mit drei Anzeigengruppen. Nach Ihrer Freigabe richten wir alles im Konto ein.", proofVersionIds: ids, dueDate: workdays(start, 14), milestoneId: (await milestoneOf(orderId, "go")).id, blocksTaskIds: [(await taskOf(orderId, "account_setup")).id] }, staff(jonas));
    requests.ads = request.id;
    await work(orderId, "plan_approval", jonas, 30, "Kampagnenplan zur Freigabe vorgelegt", { activity: "Abstimmung" });
  });
  story.add(moment(workdays(start, 14), "08:55"), "Lindgrün: Anzeigentexte freigegeben", async () => {
    const items = await db.approvalItem.findMany({ where: { approvalRequestId: requests.ads } });
    await decideItems({ decisions: items.map((i) => ({ itemId: i.id, decision: "APPROVED" as const })) }, client(customer.contacts.owner));
  });
  story.add(moment(workdays(start, 15), "13:20"), "Lindgrün: Kampagnen eingerichtet", async () => {
    await work(orderId, "account_setup", jonas, 175, "Freigegebenen Plan im Google-Ads-Konto angelegt", { activity: "Kampagnenpflege" });
    const go = await milestoneOf(orderId, "go");
    if (go.status !== "DONE") await completeMilestone({ milestoneId: go.id, force: true }, staff(jonas));
    await db.optimizationEntry.create({ data: { orderItemId: adsItemId, date: today(), change: "Kampagnen gestartet: Gartenbau Bonn und Gartenpflege.", hypothesis: "Nach zwei Wochen liegen genug Suchbegriffe für die erste Bereinigung vor.", evaluateOn: addDays(today(), 14), authorId: jonas.id, authorLabel: jonas.name } });
    await logActivity({ type: "STATUS", title: "Google-Ads-Kampagnen laufen", body: "Zwei Kampagnen sind seit heute aktiv. Das Werbebudget von 2.000 € im Monat zahlen Sie direkt an Google.", orderId, authorUserId: jonas.id, authorLabel: jonas.name, clientVisible: true });
  });

  // Inhalte
  story.add(moment(workdays(start, 16), "12:05"), "Lindgrün: Texte geliefert", async () => {
    const tobias = customer.contacts.marketing;
    const file = await asset("lindgruen-texte.pdf", { as: "texte-website-stichpunkte.pdf", orderId, companyId: customer.company.id, contact: tobias, visibility: "CLIENT" });
    await receiveMaterial({ materialRequestId: (await materialOf(orderId, "texts")).id, fileIds: [file.id], note: "Stichpunkte für Startseite, Leistungen und Über uns. Referenzen und Kontakt folgen." }, client(tobias));
  });
  story.add(moment(workdays(start, 17), "10:15"), "Lindgrün: Texte geprüft", async () => {
    await checkMaterial({ materialRequestId: (await materialOf(orderId, "texts")).id, result: "CHECKED", note: "Für drei Seiten ausreichend. Referenzen und Kontakt ergänzen wir aus dem Kickoff." }, staff(lea));
    await logTime({ userId: lea.id, date: today(), minutes: 95, description: "Texte gesichtet und für drei Seiten ausformuliert", kind: "BILLABLE", activityType: "Text", orderItemId: websiteItemId }, { userId: lea.id, label: lea.name });
  });

  // Die jüngsten Tage: Unterseite mit Korrekturschleife, Nachtrag, Rückfragen
  story.add(ago(9, "16:20"), "Lindgrün: Leistungsseite Version 1", async () => {
    const deliverable = await db.deliverable.findFirstOrThrow({ where: { orderId, title: "Leistungen" }, include: { sitePage: true } });
    const proof = await createProof({ orderId, orderItemId: websiteItemId, deliverableId: deliverable.id, sitePageId: deliverable.sitePage?.id ?? null, title: "Unterseite Leistungen", kind: "IMAGE", placement: "Desktop, 1440 px" }, staff(lea));
    proofs.services = proof.id;
    const file = await asset("lindgruen-leistungen-v1.png", { as: "leistungen-entwurf-v1.png", orderId, companyId: customer.company.id, by: lea });
    versions.services1 = (await addProofVersion({ proofId: proof.id, fileId: file.id, note: "Aufbau der Leistungsseite; die übrigen Unterseiten folgen diesem Raster.", viewport: "Desktop" }, staff(lea))).id;
    const request = await requestApproval({ orderId, title: "Unterseite Leistungen", message: "Die Leistungsseite ist das Muster für alle weiteren Unterseiten.", proofVersionIds: [versions.services1], dueDate: workdays(today(), 3) }, staff(jonas));
    requests.services1 = request.id;
    await logTime({ userId: lea.id, date: today(), minutes: 240, description: "Leistungsseite gestaltet", kind: "BILLABLE", activityType: "Design", orderItemId: websiteItemId }, { userId: lea.id, label: lea.name });
  });
  story.add(ago(7, "18:30"), "Lindgrün: Änderungswunsch und Wunsch nach Karriere-Seite", async () => {
    const marlene = client(customer.contacts.owner);
    comments.prices = (await addComment({ proofVersionId: versions.services1, body: "Bitte Preise ergänzen – wenigstens „ab“-Angaben, damit Interessenten eine Vorstellung bekommen.", anchor: { x: 68, y: 40 } }, marlene)).id;
    comments.career = (await addComment({ proofVersionId: versions.services1, body: "Uns fehlt eine Seite für Stellenanzeigen. Wir suchen dringend zwei Gärtner – können Sie eine Karriere-Seite ergänzen?" }, marlene)).id;
    const item = await db.approvalItem.findFirstOrThrow({ where: { approvalRequestId: requests.services1 } });
    await decideItems({ decisions: [{ itemId: item.id, decision: "CHANGES_REQUESTED", comment: "Bitte die Preise ergänzen. Die Karriere-Seite hätten wir gern zusätzlich." }] }, marlene);
  });
  story.add(ago(6, "09:45"), "Lindgrün: Nachtrag vorbereitet", async () => {
    await logActivity({ type: "CUSTOMER_REQUEST", title: "Kundenwunsch: zusätzliche Karriere-Seite", body: "Aus dem Kommentar zur Leistungsseite. Nicht Teil der sechs vereinbarten Seiten – als Nachtrag anbieten.", orderId, authorUserId: jonas.id, authorLabel: jonas.name, linkUrl: `/auftraege/${orderId}/freigaben/entwurf/${proofs.services}?version=1#kommentar-${comments.career}`, linkLabel: "Kommentar ansehen" });
    const change = await createChangeRequest(
      { orderId, title: "Zusätzliche Unterseite „Karriere“", customerWish: "Uns fehlt eine Seite für Stellenanzeigen. Wir suchen dringend zwei Gärtner.", addition: "Eine weitere Unterseite „Karriere“ im freigegebenen Design mit zwei Stellenanzeigen und einem Bewerbungsformular.", serviceId: base.services["website-extra-page"].id, domain: "WEBSITE", unitPriceCents: 48000, unit: "Seite", extraMinutes: 300, scheduleImpactDays: 3, deliverableTitles: ["Karriere"], deliverableKind: "PAGE", sourceType: "PROOF_COMMENT", sourceId: comments.career },
      staff(jonas),
    );
    comments.changeId = change.id;
  });
  story.add(ago(3, "11:00"), "Lindgrün: Nachtrag angeboten", async () => {
    await offerChangeRequest(comments.changeId, staff(jonas));
  });
  story.add(ago(4, "14:40"), "Lindgrün: Rückfragen", async () => {
    await askQuery({ orderId, subject: "Gehören Gewerbekunden zur Zielgruppe?", body: "Sie nennen Eigenheimbesitzer im Raum Bonn. Sollen wir auch Hausverwaltungen und Gewerbekunden ansprechen? Das ändert die Texte der Leistungsseite und die Suchbegriffe bei Google.", toContactId: customer.contacts.owner.id, dueDate: workdays(today(), 4), ...(await bkey("target_group")) }, staff(jonas));
    const texts = await materialOf(orderId, "texts");
    await askQuery({ orderId, subject: "Teamfoto für „Über uns“", body: "In den Stichpunkten steht, das Teamfoto folge im März. Sollen wir bis dahin das Gruppenbild aus den gelieferten Fotos verwenden?", toContactId: customer.contacts.marketing.id, dueDate: workdays(today(), 3), materialRequestId: texts.id, blocksTaskId: (await taskOf(orderId, "content_collect")).id }, staff(lea));
  });
  story.add(ago(2, "15:50"), "Lindgrün: Leistungsseite Version 2", async () => {
    const file = await asset("lindgruen-leistungen-v2.png", { as: "leistungen-entwurf-v2.png", orderId, companyId: customer.company.id, by: lea });
    versions.services2 = (await addProofVersion({ proofId: proofs.services, fileId: file.id, note: "„Ab“-Preise je Leistung ergänzt, Bildanteil vergrößert.", viewport: "Desktop" }, staff(lea))).id;
    await resolveComment({ commentId: comments.prices, resolved: true }, staff(lea));
    await logTime({ userId: lea.id, date: today(), minutes: 120, description: "Korrekturschleife 2: Leistungsseite überarbeitet", kind: "BILLABLE", activityType: "Design", orderItemId: websiteItemId }, { userId: lea.id, label: lea.name });
    await requestApproval({ orderId, title: "Unterseite Leistungen – Version 2", message: "Die Preise sind ergänzt. Zur Karriere-Seite haben wir Ihnen einen Nachtrag vorbereitet.", proofVersionIds: [versions.services2], dueDate: workdays(today(), 3) }, staff(jonas));
  });
  story.add(recent("08:45"), "Lindgrün: aktueller Stand", async () => {
    await logActivity({ type: "CALL", title: "Anruf von Frau Hofstetter", body: "Fragt nach dem Stand. Das Logo liegt noch beim Grafiker; sie rechnet mit der Datei in den nächsten Tagen. Zur Karriere-Seite meldet sie sich nach Rücksprache mit Herrn Reuter.", orderId, authorUserId: jonas.id, authorLabel: jonas.name });
    await logActivity({ type: "COMMITMENT", title: "Zwischenstand der Website zeigen", body: "Frau Hofstetter zugesagt: Link zur Vorschau, sobald die Leistungsseite freigegeben ist.", orderId, authorUserId: jonas.id, authorLabel: jonas.name, dueDate: workdays(realToday(), 2), ownerUserId: jonas.id });
    await db.order.update({ where: { id: orderId }, data: { nextStep: "Freigabe der Leistungsseite einholen, danach Unterseiten umsetzen", nextStepDue: workdays(realToday(), 3), nextStepOwnerId: jonas.id } });
    await db.meeting.create({ data: { title: "Abstimmung Inhalte und Launch-Termin", companyId: customer.company.id, orderId, scheduledAt: moment(workdays(realToday(), 2), "10:00"), durationMinutes: 45, location: "Videotermin", ownerUserId: jonas.id, participants: [{ name: "Marlene Hofstetter", kind: "Kunde" }, { name: "Tobias Reuter", kind: "Kunde" }, { name: jonas.name, kind: "Agentur" }], agenda: [{ title: "Offene Inhalte: Referenzen, Kontakt", done: false }, { title: "Logo und Domain-Umzug", done: false }, { title: "Karriere-Seite (Nachtrag)", done: false }] } });
    await createTask({ orderId, orderItemId: websiteItemId, title: "Referenzprojekte mit Herrn Reuter auswählen", assigneeId: lea.id, dueDate: workdays(realToday(), 1), estimateMinutes: 45, checklist: ["Sechs Projekte auswählen", "Bildrechte klären"] }, staff(jonas));
    await createTask({ orderId, orderItemId: websiteItemId, title: "Domain-Umzug mit bisheriger Agentur klären", description: "Umzugscode liegt noch nicht vor. Ohne ihn kann die Website nicht live gehen.", assigneeId: jonas.id, dueDate: workdays(realToday(), -1), estimateMinutes: 30 }, staff(jonas));
    await createTask({ orderId, orderItemId: websiteItemId, title: DNS_TASK, description: "Aktuelle DNS-Einträge sichern, Laufzeit (TTL) zwei Tage vor dem Umschalten senken, Zeitfenster mit dem Kunden abstimmen.", assigneeId: timo.id, dueDate: workdays(realToday(), 8), estimateMinutes: 45 }, staff(jonas));
    // Die bisherige Website bleibt bis zum Launch in Betrieb – mit ihren Laufzeiten für Domain, Hosting und Zertifikat.
    const site = await db.managedSite.create({
      data: { companyId: customer.company.id, name: "lindgruen-gartenbau.example", url: "https://lindgruen-gartenbau.example", cms: "WordPress (neu), Baukasten (bisher)", hostingProvider: "Rheinhost", maintenanceIntervalDays: 30, notes: "Relaunch läuft. Die Domain liegt bis zum Umzug bei der bisherigen Agentur (Webkontor Rheinland). Eine Wartung ist nicht vereinbart." },
    });
    await db.renewal.createMany({
      data: [
        { managedSiteId: site.id, kind: "Domain", name: "lindgruen-gartenbau.example", provider: "Webkontor Rheinland (bisherige Agentur)", renewsOn: addDays(T, 41), costCents: 1500, payer: "Kunde", autoRenew: true, remindDaysBefore: 45, notes: "Umzugscode vor der Verlängerung anfordern, sonst läuft die Domain ein weiteres Jahr beim alten Anbieter." },
        { managedSiteId: site.id, kind: "Hosting", name: "Hosting-Paket „Business“", provider: "Rheinhost", renewsOn: addDays(T, 72), costCents: 14280, payer: "Kunde", autoRenew: true, remindDaysBefore: 30 },
        { managedSiteId: site.id, kind: "Zertifikat", name: "SSL-Zertifikat", provider: "Rheinhost", renewsOn: addDays(T, 25), payer: "Kunde", autoRenew: false, remindDaysBefore: 14, notes: "Wird mit dem Launch auf die neue Website ausgestellt." },
      ],
    });
    await db.expense.createMany({
      data: [
        { orderId, orderItemId: websiteItemId, companyId: customer.company.id, vendor: "Bildagentur Lichtfeld", category: "Bildlizenzen", description: "Zwei Hintergrundbilder für Startseite", date: addDays(realToday(), -20), netCents: 8900, taxCents: 1691, vendorInvoiceNo: "LF-48213", paidOn: addDays(realToday(), -18), rebillable: false, createdById: lea.id },
        { orderId, orderItemId: websiteItemId, companyId: customer.company.id, vendor: "Formularwerk", category: "Lizenzen", description: "Formular-Erweiterung, Jahreslizenz", date: addDays(realToday(), -12), netCents: 5900, taxCents: 1121, vendorInvoiceNo: "FW-2291", rebillable: false, createdById: lea.id },
      ],
    });
  });

  // Betreuung: Monat für Monat Aufgaben erledigen und Zeiten buchen; abgerechnet wird nachträglich
  const careNotes: Record<string, [number, string]> = {
    search_terms: [55, "Suchbegriffe geprüft und unpassende ausgeschlossen"],
    budget_check: [45, "Budgetverteilung und Gebote geprüft"],
    ad_tests: [60, "Anzeigentests ausgewertet, schwächere Variante pausiert"],
    report: [70, "Monatsbericht vorbereitet"],
  };
  const thisMonth = startOfMonth(T);
  for (let month = careStart; month.getTime() <= thisMonth.getTime(); month = addMonths(month, 1)) {
    const periodStart = month;
    for (const dayOffset of [6, 13, 19, 26]) {
      const dayOf = workdayOnOrAfter(addDays(periodStart, dayOffset));
      story.add(moment(dayOf, "11:30"), `Lindgrün: Betreuung ${isoDay(dayOf)}`, async () => {
        const due = await db.task.findFirst({ where: { orderId, contractPeriod: { periodStart }, status: { in: ["TODO", "DOING"] }, dueDate: { lte: today() } }, orderBy: { dueDate: "asc" } });
        if (!due) return;
        const [minutes, note] = careNotes[due.templateKey ?? ""] ?? [45, due.title];
        await logTime({ userId: jonas.id, date: today(), minutes, description: note, kind: "BILLABLE", activityType: "Kampagnenpflege", taskId: due.id }, { userId: jonas.id, label: jonas.name });
        await setTaskStatus({ taskId: due.id, status: "DONE", force: true }, staff(jonas));
      });
    }
    if (periodStart.getTime() === careStart.getTime()) continue;
    // Am zweiten Werktag rechnet die Buchhaltung den Vormonat ab.
    story.add(moment(workdays(periodStart, 1), "09:40"), `Lindgrün: Monatsrechnung ${isoDay(periodStart)}`, async () => {
      const ready = await db.billableItem.findMany({ where: { orderId, status: "READY", sourceType: "CONTRACT_PERIOD" } });
      if (ready.length === 0) return;
      const invoice = await createInvoiceDraft({ billableIds: ready.map((b) => b.id) }, staff(petra));
      await finalizeInvoice({ invoiceId: invoice.id }, staff(petra));
      await publishInvoice(invoice.id, staff(petra));
    });
    // Ältere Monatsrechnungen sind bezahlt; die jüngste, die es heute schon gibt, ist noch offen.
    const nextInvoiceAt = moment(workdays(addMonths(periodStart, 1), 1), "09:40");
    if (nextInvoiceAt.getTime() <= Date.now()) {
      story.add(moment(workdays(periodStart, 10), "08:10"), `Lindgrün: Zahlung Betreuung ${isoDay(periodStart)}`, async () => {
        const open = await db.invoice.findMany({ where: { orderId, type: "INVOICE", status: "ISSUED" }, orderBy: { issueDate: "asc" } });
        for (const invoice of open) {
          await recordPayment({ receivedOn: today(), amountCents: invoice.grossCents, reference: `${invoice.number} Lindgruen`, payerName: "Lindgruen Garten- und Landschaftsbau", companyId: customer.company.id, allocations: [{ invoiceId: invoice.id, amountCents: invoice.grossCents }] }, staff(petra));
        }
      });
    }
  }

  // Der Terminplan wurde angepasst, als klar war, dass Logo und Inhalte nicht rechtzeitig kommen.
  story.add(ago(12, "17:05"), "Lindgrün: Terminplan angepasst", async () => {
    const content = await milestoneOf(orderId, "content");
    if (content.status !== "PLANNED" || !content.plannedDate) return;
    const target = workdays(realToday(), 6);
    let days = 0;
    for (let d = content.plannedDate; d.getTime() < target.getTime(); d = workdays(d, 1)) days++;
    if (days > 0) await applyShift({ orderId, milestoneId: content.id, days, reason: "Das Logo als Vektordatei und die Inhalte für Referenzen und Kontakt liegen noch nicht vor. Mit Frau Hofstetter am Telefon abgestimmt." }, staff(jonas));
  });
  story.add(recent("10:20"), "Lindgrün: Werbedaten", async () => {
    const live = workdays(start, 15);
    await seedMetrics({
      platform: "GOOGLE_ADS", companyId: customer.company.id, orderItemId: adsItemId, accountName: "Lindgrün Garten- und Landschaftsbau", externalId: "732-118-4409", from: live, to: addDays(T, -2), seed: 7321, fileName: "google-ads-lindgruen.csv", userId: jonas.id, noConversionDays: [3],
      campaigns: [
        { key: "gartenbau-bonn-suche", label: "Gartenbau Bonn – Suche", impressions: 540, ctr: 0.052, cpcCents: 156, convRate: 0.06 },
        { key: "gartenpflege-suche", label: "Gartenpflege – Suche", impressions: 310, ctr: 0.044, cpcCents: 121, convRate: 0.08 },
      ],
    });
    await db.leadFeedback.createMany({
      data: [
        { orderItemId: adsItemId, date: addDays(T, -9), label: "Anfrage Terrasse, Bonn-Beuel", channel: "Formular", quality: "GOOD", valueCents: 1450000, note: "Termin vor Ort vereinbart.", reportedByContactId: customer.contacts.marketing.id, reportedAt: new Date() },
        { orderItemId: adsItemId, date: addDays(T, -6), label: "Anfrage Gartenpflege, Siegburg", channel: "Anruf", quality: "GOOD", note: "Jahresvertrag angeboten.", reportedByContactId: customer.contacts.marketing.id, reportedAt: new Date() },
        { orderItemId: adsItemId, date: addDays(T, -5), label: "Anfrage Baumfällung", channel: "Formular", quality: "BAD", note: "Bieten wir nicht an.", reportedByContactId: customer.contacts.marketing.id, reportedAt: new Date() },
        { orderItemId: adsItemId, date: addDays(T, -2), label: "Anfrage Neuanlage, Bad Honnef", channel: "Formular", quality: "OPEN" },
      ],
    });

    // Besuche der bisherigen Website: aus Google Analytics von Hand übertragen (Demo), nicht importiert.
    const random = seeded(2207);
    const visits = [];
    for (let d = addDays(careStart, -14); d.getTime() <= addDays(T, -2).getTime(); d = addDays(d, 1)) {
      const weekend = d.getUTCDay() === 0 || d.getUTCDay() === 6;
      const paid = d.getTime() >= live.getTime() ? 1.45 : 1;
      const sessions = Math.round(38 * (weekend ? 0.7 : 1) * paid * (0.75 + random() * 0.5));
      visits.push({ platform: "WEBSITE" as const, orderItemId: websiteItemId, scopeKey: `website:${websiteItemId}`, date: d, entityKey: "", entityLabel: "lindgruen-gartenbau.example", sessions, conversions: Math.round(sessions * 0.03 * (0.3 + random() * 1.5)), source: "MANUAL" });
    }
    await db.metricDaily.createMany({ data: visits });
  });

  // Ereignisse des Vormonats und der veröffentlichte Monatsbericht der Betreuung
  story.add(recent("11:30"), "Lindgrün: Ereignisse und Monatsbericht", async () => {
    const lastMonth = addMonths(startOfMonth(T), -1);
    const actor = { userId: jonas.id, label: jonas.name };
    const event = (dayOfMonth: number, kind: string, title: string, note?: string) => addTimelineEvent({ companyId: customer.company.id, orderId, date: addDays(lastMonth, dayOfMonth - 1), kind, title, note }, actor);
    await event(4, "Kampagne", "Ausschlussliste erweitert", "Suchanfragen zu Baumfällung, Winterdienst und Stellenangeboten ausgeschlossen.");
    await event(11, "Budget", "Budget zur Gartenpflege verschoben", "Zehn Euro Tagesbudget von „Gartenbau Bonn“ zu „Gartenpflege“ – dort kommen die günstigeren Anfragen.");
    await event(18, "Tracking", "Anruf-Klicks werden als Conversion gezählt", "Bis dahin zählten nur abgesendete Formulare.");
    await event(24, "Kampagne", "Zweite Anzeigenvariante für „Terrasse und Wege“ gestartet");
    const report = await db.report.findFirst({ where: { orderId, periodStart: lastMonth, status: "DRAFT", contractPeriod: { isNot: null } } });
    if (!report) return;
    await prefillReport(report.id, actor);
    const filled = await db.report.findUniqueOrThrow({ where: { id: report.id } });
    const content = filled.content as Record<string, string>;
    await saveReport(
      {
        reportId: report.id,
        title: filled.title,
        texts: {
          goal: "Mehr Anfragen von Eigenheimbesitzern im Raum Bonn für Gartenbau und Gartenpflege im Jahresvertrag.",
          workDone: content.workDone || "Suchbegriffe geprüft, Budgetverteilung angepasst, Anzeigentests ausgewertet.",
          insights: "Die Kampagne „Gartenpflege“ bringt Anfragen zu deutlich geringeren Kosten als „Gartenbau Bonn“. Anfragen zu Baumfällungen kamen trotz Ausschluss vereinzelt durch; die Ausschlussliste ist erweitert. Seit der Zählung der Anruf-Klicks sind die Conversions mit den Vorwochen nur eingeschränkt vergleichbar.",
          nextSteps: "Neue Anzeigentexte für „Terrasse und Wege“ auswerten. Zielseiten auf die neue Website umstellen, sobald sie live ist. Rückmeldungen zur Qualität der Anfragen weiter im Portal sammeln.",
          decisions: "Bitte entscheiden Sie über den Nachtrag zur Karriere-Seite und geben Sie die Leistungsseite frei – erst danach stellen wir die Zielseiten der Anzeigen um.",
        },
        expectedVersion: filled.lockVersion,
      },
      actor,
    );
    await publishReport({ reportId: report.id }, actor);
  });

  // Betreuungsvertrag: Preisänderung liegt beim Kunden, eine Saisonpause ist vereinbart.
  story.add(ago(2, "14:10"), "Lindgrün: Preisänderung und Pause der Betreuung", async () => {
    const contract = await db.contract.findFirstOrThrow({ where: { orderItemId: adsItemId } });
    await proposePriceChange({ contractId: contract.id, newPriceCents: 69000, effectiveFrom: startOfMonth(addMonths(T, 2)), reason: "Eine dritte Kampagne für Terrassenbau kommt hinzu; der monatliche Aufwand steigt um etwa eine halbe Stunde." }, staff(jonas));
    const pauseMonth = startOfMonth(addMonths(T, 3));
    await pauseContract({ contractId: contract.id, fromDate: pauseMonth, toDate: pauseMonth, reason: "Saisonpause auf Wunsch von Frau Hofstetter: In diesem Monat ruhen die Kampagnen, das Werbebudget wird nicht ausgegeben." }, staff(jonas));
  });

  // Zur offenen Anzahlung hat die Buchhaltung des Kunden einen Termin zugesagt.
  story.add(ago(1, "10:05"), "Lindgrün: Zahlungszusage", async () => {
    const invoice = await db.invoice.findFirstOrThrow({ where: { orderId, type: "PARTIAL" } });
    if (invoice.grossCents - invoice.paidCents <= 0) return;
    await recordPaymentPromise({ invoiceId: invoice.id, promisedDate: workdays(realToday(), 4), amountCents: invoice.grossCents - invoice.paidCents, note: "Telefonat mit Frau Paulsen: Der Restbetrag geht mit dem nächsten Zahllauf raus." }, staff(petra));
  });
}

// ───────────────────────── Kaffeerösterei Morgenrot: Meta Ads ─────────────────────────

function morgenrot({ base, T, story }: Ctx) {
  const jonas = base.users.lead;
  const lea = base.users.staff;
  const accept = workdays(T, -16);
  const start = workdays(accept, 2);
  let customer: Customer;
  let draft: DraftQuote;
  let orderId = "";
  let leadId = "";
  let itemId = "";

  story.add(moment(workdays(accept, -5), "21:10"), "Morgenrot: Anfrage über das Formular", async () => {
    const lead = await db.lead.create({
      data: {
        source: "Anfrageformular", sourceDetail: "shield-digital.example/anfrage", companyName: SECOND_CUSTOMER.name, contactName: "Selin Yıldız", email: "selin@roesterei-morgenrot.example", phone: "0251 555 02 30", website: SECOND_CUSTOMER.website,
        services: ["Meta Ads"], budgetRange: "unter 3.000 €", desiredStart: "in den nächsten vier Wochen",
        message: "Wir rösten seit zwei Jahren in Münster und verkaufen vor allem im Laden. Der Onlineshop läuft schleppend. Wir möchten mit Anzeigen auf Instagram das Probierpaket und das Abo bekannter machen.",
        answers: { "Gibt es bereits ein Werbekonto?": "Ja, aber kaum genutzt", "Welches Material gibt es?": "Produktfotos, ein paar Videos aus der Rösterei" },
        stageId: base.stages.new, ownerId: jonas.id, valueCents: 198000, nextStep: "Zurückrufen", followUpAt: workdays(accept, -4), dedupeKey: "selin@roesterei-morgenrot.example",
      },
    });
    leadId = lead.id;
  });
  story.add(moment(workdays(accept, -4), "10:30"), "Morgenrot: Gespräch und Angebot", async () => {
    customer = await createCustomer({ ...SECOND_CUSTOMER, accountManagerId: jonas.id });
    await db.lead.update({ where: { id: leadId }, data: { companyId: customer.company.id, contactId: customer.contacts.owner.id, stageId: base.stages.quoted, nextStep: "Auf Annahme warten", followUpAt: accept } });
    await logActivity({ type: "CALL", title: "Rückruf nach Anfrage", body: "Ziel: Probierpaket und Abo über Instagram verkaufen. Budget für Werbung 1.500 € im Monat, vier Motive zum Start.", leadId, companyId: customer.company.id, authorUserId: jonas.id, authorLabel: jonas.name });
    draft = await draftMetaQuote(base, customer, { title: "Meta Ads Kampagnenstart" });
    await db.quote.update({ where: { id: draft.quoteId }, data: { leadId } });
    await sendQuote({ versionId: draft.versionId }, staff(jonas));
  });
  story.add(moment(accept, "09:05"), "Morgenrot: Angebot angenommen", async () => {
    const order = await acceptAs(customer, draft, [], "owner");
    orderId = order.id;
    itemId = (await itemOf(orderId, "meta-creatives")).id;
    await setOrderMember({ orderId, userId: lea.id, role: "Creatives" }, staff(jonas));
    await db.task.updateMany({ where: { orderId, templateKey: "produce" }, data: { assigneeId: lea.id } });
  });
  story.add(moment(workdays(start, 1), "12:30"), "Morgenrot: Briefing abgesendet", async () => {
    const selin = client(customer.contacts.owner);
    const briefing = await db.briefing.findFirstOrThrow({ where: { orderId } });
    const sections = (briefing.definition as { sections: { questions: { key: string }[] }[] }).sections;
    const key = (suffix: string) => sections.flatMap((s) => s.questions).find((q) => q.key.endsWith(`.${suffix}`))!.key;
    await saveAnswer({ briefingId: briefing.id, questionKey: key("company_summary"), value: "Kleine Rösterei im Hafen von Münster. Wir rösten jeden Dienstag in kleinen Chargen und verkaufen im Laden und online." }, selin);
    await saveAnswer({ briefingId: briefing.id, questionKey: key("target_group"), value: "Kaffeetrinker zwischen 25 und 45 in Münster und bundesweit, die Wert auf Herkunft und Frische legen." }, selin);
    await saveAnswer({ briefingId: briefing.id, questionKey: key("tonality"), value: "Persönlich" }, selin);
    await saveAnswer({ briefingId: briefing.id, questionKey: key("meta_goal"), value: "Verkäufe im Shop" }, selin);
    await saveAnswer({ briefingId: briefing.id, questionKey: key("meta_offer"), value: "Probierpaket mit drei Sorten für 19,90 € und das Kaffee-Abo ab 9,90 € im Monat." }, selin);
    await saveAnswer({ briefingId: briefing.id, questionKey: key("meta_no_go"), value: "Keine Rabattschlachten, keine Vergleiche mit Supermarktkaffee." }, selin);
    await saveAnswer({ briefingId: briefing.id, questionKey: key("meta_assets"), value: ["Produktfotos", "Videos"] }, selin);
    await submitBriefing(briefing.id, selin);
  });
  story.add(moment(workdays(start, 2), "09:15"), "Morgenrot: Zugang und Material", async () => {
    await reviewBriefing((await db.briefing.findFirstOrThrow({ where: { orderId } })).id, staff(jonas));
    await updateAccess({ accessGrantId: (await accessOf(orderId, "META_BUSINESS")).id, status: "REQUESTED", ownerLabel: "Morgenrot", responsibleContactId: customer.contacts.shop.id, notes: "Partnerzugriff angefragt, Herr Dahlmann bestätigt die Anfrage im Business Manager." }, staff(jonas));
    await work(orderId, "request_access", jonas, 20, "Partnerzugriff angefragt", { activity: "Kampagnenpflege" });
    const henrik = customer.contacts.shop;
    const files = [];
    for (const n of [1, 2]) files.push(await asset(`morgenrot-rohmaterial-${n}.jpg`, { as: `roesterei-${n}.jpg`, orderId, companyId: customer.company.id, contact: henrik, visibility: "CLIENT" }));
    await receiveMaterial({ materialRequestId: (await materialOf(orderId, "raw_material")).id, fileIds: files.map((f) => f.id), note: "Fotos aus der Rösterei, Videos schicke ich per Link nach." }, { userId: null, contactId: henrik.id, label: "Henrik Dahlmann" });
  });
  story.add(moment(workdays(start, 3), "14:00"), "Morgenrot: Konzept", async () => {
    await checkMaterial({ materialRequestId: (await materialOf(orderId, "raw_material")).id, result: "CHECKED" }, staff(lea));
    await work(orderId, "concept", jonas, 165, "Zielgruppen und vier Motive geplant", { activity: "Konzeption" });
    const plan: [string, string, string, string, string, string][] = [
      ["Frisch geröstet", "Frisch geröstet. Jeden Dienstag.", "Frische als Kaufgrund", "Probierpaket", "Jetzt probieren", "Kaffeetrinker in Münster, 25–45"],
      ["Probierpaket", "3 Sorten probieren", "Einstieg ohne Risiko", "Probierpaket 19,90 €", "Paket bestellen", "Interessen: Spezialitätenkaffee, bundesweit"],
      ["Kaffee-Abo", "Nie wieder leerer Kaffeeschrank.", "Bequemlichkeit", "Abo ab 9,90 €", "Abo starten", "Käufer der letzten 180 Tage und ähnliche"],
      ["Röstereiverkauf", "Samstags offen: Röstereiverkauf", "Besuch vor Ort", "Samstag 10 bis 14 Uhr", "Route planen", "Münster, Umkreis 15 km"],
    ];
    const creatives = await db.creative.findMany({ where: { orderItemId: itemId }, orderBy: { sortOrder: "asc" } });
    for (const [i, c] of creatives.entries()) {
      const [title, hook, message, offer, cta, audience] = plan[i] ?? plan[0];
      await db.creative.update({ where: { id: c.id }, data: { title, hook, message, offer, cta, audience, formats: ["Feed 1:1", "Story 9:16"], stage: "PRODUCTION", assigneeId: lea.id, dueDate: workdays(T, -2) } });
      if (c.deliverableId) await db.deliverable.update({ where: { id: c.deliverableId }, data: { title: `Motiv ${c.code}: ${title}` } });
    }
  });
  story.add(moment(workdays(start, 4), "10:40"), "Morgenrot: Zugang aktiv", async () => {
    await updateAccess({ accessGrantId: (await accessOf(orderId, "META_BUSINESS")).id, status: "ACTIVE", externalId: "act_5530192", checked: true }, staff(jonas));
    await completeMilestone({ milestoneId: (await milestoneOf(orderId, "access")).id, force: true }, staff(jonas));
    await work(orderId, "pixel_check", jonas, 80, "Pixel und Kaufereignis geprüft", { activity: "Kampagnenpflege" });
  });

  // Motive mit mehreren Versionen: interne Schleifen vor der Vorlage beim Kunden
  const proofIds: Record<number, string> = {};
  const latest: Record<number, string> = {};
  const upload = (n: number, v: number, daysBefore: number, time: string, note: string, internalComment?: { by: Person; body: string; anchor?: object }) =>
    story.add(moment(workdays(T, -daysBefore), time), `Morgenrot: Motiv ${n} Version ${v}`, async () => {
      const creative = (await db.creative.findMany({ where: { orderItemId: itemId }, orderBy: { sortOrder: "asc" } }))[n - 1];
      if (!proofIds[n]) proofIds[n] = (await createProof({ orderId, orderItemId: itemId, deliverableId: creative.deliverableId, creativeId: creative.id, title: `Motiv ${creative.code}: ${creative.title}`, kind: "IMAGE", placement: "Feed 1:1" }, staff(lea))).id;
      const file = await asset(`morgenrot-motiv-${n}-v${v}.png`, { as: `motiv-${n}-feed-v${v}.png`, orderId, companyId: customer.company.id, by: lea });
      latest[n] = (await addProofVersion({ proofId: proofIds[n], fileId: file.id, note, viewport: "Feed 1:1" }, staff(lea))).id;
      if (internalComment) await addComment({ proofVersionId: latest[n], body: internalComment.body, anchor: internalComment.anchor, internal: true }, staff(internalComment.by));
    });
  upload(1, 1, 6, "11:00", "Erste Fassung.");
  upload(2, 1, 6, "15:30", "Erste Fassung, dunkler Hintergrund.", { by: jonas, body: "Der Preis geht unter. Bitte größer und das Paket mittiger.", anchor: { x: 22, y: 86 } });
  upload(3, 1, 5, "10:15", "Erste Fassung.", { by: jonas, body: "Die Überschrift erklärt das Abo nicht. Bitte den Nutzen nennen." });
  upload(4, 1, 5, "16:00", "Erste Fassung.");
  upload(2, 2, 4, "11:20", "Heller Hintergrund, Preis größer, Hinweis auf Versand.");
  upload(3, 2, 4, "14:45", "Neue Überschrift, Tasse ergänzt.", { by: jonas, body: "Besser. Noch etwas direkter formulieren – was verliert man ohne Abo?" });
  upload(3, 3, 3, "10:30", "Überschrift zugespitzt, wärmerer Hintergrund.");
  story.add(moment(workdays(T, -2), "15:10"), "Morgenrot: Video-Entwurf", async () => {
    const proof = await createProof({ orderId, orderItemId: itemId, title: "Reel „Rösttag“", kind: "VIDEO", placement: "Reels 9:16" }, staff(lea));
    const file = await asset("morgenrot-reel-v1.mp4", { as: "reel-roesttag-v1.mp4", orderId, companyId: customer.company.id, by: lea });
    const version = await addProofVersion({ proofId: proof.id, fileId: file.id, note: "Rohschnitt aus drei Einstellungen, noch ohne Musik.", viewport: "Reels 9:16" }, staff(lea));
    await addComment({ proofVersionId: version.id, body: "Der zweite Text steht zu kurz. Bitte eine Sekunde länger.", anchor: { time: 2.5 }, internal: true }, staff(jonas));
    await work(orderId, "produce", lea, 340, "Vier Motive und ein Reel produziert", { activity: "Design" });
  });
  story.add(recent("16:30"), "Morgenrot: Motive zur Freigabe", async () => {
    await requestApproval(
      { orderId, title: "Vier Anzeigenmotive", message: "Bitte entscheiden Sie jedes Motiv einzeln. Freigegebene Motive gehen in die Kampagne, zurückgegebene überarbeiten wir.", proofVersionIds: [latest[1], latest[2], latest[3], latest[4]], dueDate: workdays(realToday(), 3), milestoneId: (await milestoneOf(orderId, "creatives")).id, blocksTaskIds: [(await taskOf(orderId, "launch")).id] },
      staff(jonas),
    );
    await work(orderId, "creative_approval", jonas, 25, "Motive zur Freigabe vorgelegt", { activity: "Abstimmung" });
    await db.order.update({ where: { id: orderId }, data: { nextStep: "Freigabe der vier Motive abwarten, dann Kampagne anlegen", nextStepDue: workdays(realToday(), 3), nextStepOwnerId: jonas.id } });
  });

  // Werbekonto des Kunden: zugeordnet, aber nicht verbunden. Die wenigen Werte der bisherigen,
  // vom Kunden selbst beworbenen Beiträge sind von Hand aus dem Konto übertragen (Demo).
  story.add(moment(workdays(start, 5), "11:15"), "Morgenrot: Werbekonto und bisherige Werte", async () => {
    const actor = { userId: jonas.id, label: jonas.name };
    const startItem = await itemOf(orderId, "meta-ads-start");
    const { account } = await addAdsAccount({ orderId, orderItemId: startItem.id, platform: "META_ADS", name: "Kaffeerösterei Morgenrot", externalId: "act_5530192" }, actor);
    const random = seeded(5530);
    for (let d = addDays(today(), -24); d.getTime() <= addDays(today(), -1).getTime(); d = addDays(d, 1)) {
      const impressions = Math.round(520 + random() * 380);
      const clicks = Math.round(impressions * (0.009 + random() * 0.008));
      await saveManualMetric(
        { orderId, orderItemId: startItem.id, accountId: account.id, date: d, entityLabel: "Beworbene Beiträge (vom Kunden geschaltet)", values: { impressions, reach: Math.round(impressions * (0.7 + random() * 0.15)), clicks, costCents: Math.round(380 + random() * 240), conversions: random() > 0.82 ? 1 : 0, conversionValueCents: null }, today: today() },
        actor,
      );
    }
    await addTimelineEvent({ companyId: customer.company.id, orderId, date: today(), kind: "Kampagne", title: "Beworbene Beiträge des Kunden beendet", note: "Frau Yıldız hat ihre eigenen beworbenen Beiträge gestoppt, damit sie sich nicht mit der neuen Kampagne überschneiden." }, actor);
  });

  // Videos einer Creatorin: Honorar vereinbart, Nutzungsrecht zunächst nur für kurze Zeit.
  story.add(moment(workdays(start, 4), "15:20"), "Morgenrot: Creatorin beauftragt", async () => {
    const actor = { userId: jonas.id, label: jonas.name };
    const contract = await saveCreatorContract(
      {
        orderId,
        name: "Mara Lindqvist",
        kind: "Creator",
        contactInfo: "mara@lindqvist-film.example · 0251 555 07 64",
        agreedWork: "Drei kurze Hochkant-Videos aus der Rösterei (je 15 bis 20 Sekunden) für Reels und Stories, Rohmaterial inklusive.",
        feeCents: 45000,
        deliveryDate: workdays(T, -3),
        usageScope: "Bezahlte Anzeigen auf Facebook und Instagram, keine weitere Verwendung.",
        usageStart: workdays(T, -3),
        usageEnd: addDays(T, 12),
        notes: "Nutzungsrecht zunächst für die Testphase. Verlängerung um sechs Monate für 150 € angeboten – Entscheidung von Frau Yıldız steht aus.",
      },
      actor,
      { mayEditFee: true },
    );
    await setCreatorStatus({ orderId, contractId: contract.id, status: "BEAUFTRAGT" }, actor);
  });

  story.add(recent("17:10"), "Morgenrot: Vorabtest und geplanter Anzeigentest", async () => {
    const actor = { userId: jonas.id, label: jonas.name };
    const creatives = await db.creative.findMany({ where: { orderItemId: itemId }, orderBy: { sortOrder: "asc" } });
    // Motiv 1 lief drei Tage als beworbener Beitrag über das Konto der Rösterei.
    const to = addDays(today(), -1);
    await saveCreativeResult({ orderId, creativeId: creatives[0].id, from: addDays(to, -2), to, values: { impressions: 2140, reach: 1680, clicks: 37, costCents: 3000, conversions: 2, conversionValueCents: 3980 }, today: today() }, actor);
    await logActivity({ type: "NOTE", title: "Vorabtest mit Motiv 1", body: "Frau Yıldız hat „Frisch geröstet“ drei Tage lang mit 30 € selbst beworben. Die Zahlen stammen aus ihrem Konto und sind von Hand eingetragen.", orderId, authorUserId: jonas.id, authorLabel: jonas.name });
    await saveAdTest(
      {
        orderId,
        name: "Frische gegen Probierpaket",
        hypothesis: "Das Motiv mit dem Röstdatum bringt günstigere Käufe als das Motiv mit dem Paketpreis, weil es den Unterschied zum Supermarktkaffee zeigt.",
        creativeIds: [creatives[0].id, creatives[1].id],
        startDate: workdays(realToday(), 5),
        endDate: addDays(workdays(realToday(), 5), 13),
        budgetCents: 30000,
        criterion: "Kosten je Kauf nach 14 Tagen, mindestens 20 Käufe je Variante.",
      },
      actor,
    );
  });
}

// ───────────────────────── Interessenten und Vertrieb ─────────────────────────

const LONG_NAME: CustomerSpec = {
  name: "Rheinische Gesellschaft für nachhaltige Gebäudetechnik und Energieberatung mbH & Co. KG",
  industry: "Gebäudetechnik und Energieberatung",
  website: "https://rheinische-gebaeudetechnik.example",
  origin: "Messe",
  street: "Industriepark Nord, Gebäude C, Aufgang 4, Carl-Friedrich-von-Weizsäcker-Straße 118",
  zip: "50769",
  city: "Köln",
  contacts: [{ slot: "owner", salutation: "Herr", firstName: "Maximilian-Alexander", lastName: "von Hohenstein-Brandenburg", email: "m.hohenstein@rheinische-gebaeudetechnik.example", position: "Leiter Marketing und Unternehmenskommunikation", responsibilities: ["Marketing", "Freigaben", "Budget"], isPrimary: true }],
};

const HOTEL: CustomerSpec = {
  name: "Hotel Seeblick Betriebs GmbH",
  industry: "Hotellerie",
  website: "https://hotel-seeblick.example",
  origin: "Anfrageformular",
  street: "Uferpromenade 3",
  zip: "53604",
  city: "Bad Honnef",
  contacts: [{ slot: "owner", salutation: "Frau", firstName: "Carolin", lastName: "Wessel", email: "c.wessel@hotel-seeblick.example", position: "Direktorin", responsibilities: ["Geschäftsführung", "Budget"], isPrimary: true, portal: true }],
};

function pipeline({ base, T, story }: Ctx) {
  const katharina = base.users.owner;
  const jonas = base.users.lead;

  // Älterer, noch nicht versandter Angebotsentwurf – Grundlage, um eine Preisänderung zu prüfen
  story.add(ago(20, "15:00"), "Vertrieb: Entwurf für langen Firmennamen", async () => {
    const customer = await createCustomer({ ...LONG_NAME, accountManagerId: katharina.id });
    const lead = await db.lead.create({
      data: { source: "Messe", sourceDetail: "Fachmesse Gebäudetechnik, Stand B 14", companyName: LONG_NAME.name, contactName: "Maximilian-Alexander von Hohenstein-Brandenburg", email: LONG_NAME.contacts[0].email, services: ["Website", "Google Ads"], budgetRange: "8.000 bis 15.000 €", desiredStart: "nach Abstimmung mit der Geschäftsführung", message: "Relaunch der Unternehmenswebsite mit Schwerpunkt Energieberatung für Wohnungsbaugesellschaften.", companyId: customer.company.id, contactId: customer.contacts.owner.id, stageId: base.stages.qualified, ownerId: katharina.id, valueCents: 480000 + 12 * 65000, nextStep: "Angebot fertigstellen und senden", followUpAt: workdays(T, 1), dedupeKey: LONG_NAME.contacts[0].email },
    });
    const draft = await draftMainQuote(base, customer, { title: "Relaunch der Unternehmenswebsite mit laufender Google-Ads-Betreuung für den Geschäftsbereich Energieberatung", ownerSlot: "owner" });
    await db.quote.update({ where: { id: draft.quoteId }, data: { leadId: lead.id } });
    await updateVersion({ versionId: draft.versionId, patch: { internalNote: "Wartet auf die Rückmeldung der Geschäftsführung zum Budget. Vor dem Versand Preise prüfen." } }, staff(katharina));
    // Der Relaunch ist umfangreich: zusätzliche Seiten, Workshop, Beratung und Kampagnen für zwei Geschäftsbereiche.
    const extras: [string, number | null, string][] = [
      ["website-extra-page", 8000, "Acht weitere Unterseiten im freigegebenen Design: Energieberatung für Wohnungsbaugesellschaften, Förderprogramme, Sanierungsfahrplan, Wärmepumpen im Bestand, Referenzobjekte, Karriere, Presse und Downloads. Jede Seite erhält eine eigene Gliederung, Bildauswahl und eine Handlungsaufforderung."],
      ["workshop", 1000, "Ganztägiger Workshop mit Marketing, Vertrieb und Geschäftsführung in Köln: Zielgruppen der beiden Geschäftsbereiche, Kernbotschaften, Seitenstruktur und Messgrößen. Vor- und Nachbereitung sowie ein schriftliches Ergebnisprotokoll sind enthalten."],
      ["consulting", 12000, "Beratung nach Aufwand für die Abstimmung mit der IT-Abteilung, die Übernahme der bestehenden Inhalte und die Schulung der Redakteurinnen und Redakteure. Abgerechnet wird je angefangene Viertelstunde, höchstens der genannte Umfang."],
      ["stock-licences", 3000, "Lizenzen für Bildmaterial zu Gebäudetechnik und Energieberatung, soweit eigene Fotos fehlen. Weiterberechnet ohne Aufschlag; die Auswahl stimmen wir vor dem Kauf mit Ihnen ab."],
      ["meta-ads-start", 1000, "Kampagnenstart auf Facebook und Instagram für die Personalgewinnung: Zielgruppen, Kampagnenstruktur, Pixel-Prüfung und Start einer Kampagne für offene Stellen im Kundendienst."],
      ["meta-creatives", 6000, "Sechs Anzeigenmotive aus Ihrem Bildmaterial für die Personalgewinnung, jeweils für Feed und Story. Eine Korrekturschleife je Motiv ist enthalten."],
      ["meta-ads-budget", null, "Monatliches Werbebudget für die Personalkampagne. Sie zahlen es direkt an Meta; die Höhe können Sie jederzeit anpassen."],
    ];
    for (const [key, quantityMilli, description] of extras) {
      const item = await addServiceItem({ versionId: draft.versionId, serviceId: base.services[key].id, quantityMilli }, staff(katharina));
      await updateItem({ itemId: item.id, patch: { description } }, staff(katharina));
    }
    const free: [string, number, string][] = [
      ["Übernahme der bestehenden Inhalte", 96000, "Sichtung von rund 140 Seiten der bisherigen Website, Übernahme der weiterhin gültigen Texte, Datenblätter und Referenzen in die neue Struktur, Weiterleitungen für alle bisherigen Adressen."],
      ["Barrierefreiheit nach BFSG prüfen und nachbessern", 78000, "Prüfung der Vorlagen auf Kontraste, Tastaturbedienung, Alternativtexte und Formularbeschriftungen; Nachbesserung der festgestellten Punkte und ein kurzer Prüfbericht."],
      ["Mehrsprachigkeit: englische Fassung der Kernseiten", 124000, "Technische Einrichtung der Sprachumschaltung und Anlage der zwölf wichtigsten Seiten in englischer Sprache. Die Übersetzung liefern Sie oder ein von Ihnen beauftragtes Büro."],
      ["Schulung für Redakteurinnen und Redakteure", 54000, "Halbtägige Schulung für bis zu sechs Personen: Seiten anlegen, Bilder zuschneiden, Stellenanzeigen und Pressemeldungen veröffentlichen. Mit Kurzanleitung als PDF."],
    ];
    for (const [title, unitPriceCents, description] of free) {
      const item = await addFreeItem({ versionId: draft.versionId, title, billing: "ONE_TIME", costKind: "FEE" }, staff(katharina));
      await updateItem({ itemId: item.id, patch: { description, unitPriceCents, quantityMilli: 1000, unit: "Pauschal" } }, staff(katharina));
    }
  });

  story.add(ago(11, "09:50"), "Vertrieb: Hotel Seeblick", async () => {
    const customer = await createCustomer({ ...HOTEL, accountManagerId: jonas.id });
    const lead = await db.lead.create({
      data: { source: "Anfrageformular", companyName: HOTEL.name, contactName: "Carolin Wessel", email: HOTEL.contacts[0].email, phone: "02224 555 01 12", services: ["Google Ads", "Beratung"], budgetRange: "3.000 bis 8.000 €", desiredStart: "zur Sommersaison", message: "Wir möchten Direktbuchungen steigern und weniger Provision an Buchungsportale zahlen.", companyId: customer.company.id, contactId: customer.contacts.owner.id, stageId: base.stages.negotiation, ownerId: jonas.id, valueCents: 140000 + 6 * 65000, nextStep: "Rückfrage zum Workshop beantworten", followUpAt: T, dedupeKey: HOTEL.contacts[0].email },
    });
    const quote = await createQuote({ companyId: customer.company.id, contactId: customer.contacts.owner.id, brandId: customer.brandId, leadId: lead.id, title: "Strategie-Workshop und Google Ads Betreuung" }, staff(jonas));
    const versionId = quote.versions[0].id;
    await addServiceItem({ versionId, serviceId: base.services["workshop"].id }, staff(jonas));
    await addServiceItem({ versionId, serviceId: base.services["google-ads-care"].id }, staff(jonas));
    await addServiceItem({ versionId, serviceId: base.services["google-ads-budget"].id }, staff(jonas));
    await sendQuote({ versionId, message: "Den Workshop können wir auf Wunsch in Ihrem Haus durchführen." }, staff(jonas));
    hotel.customer = customer;
    hotel.versionId = versionId;
  });
  const hotel: { customer?: Customer; versionId?: string } = {};
  story.add(ago(2, "19:25"), "Vertrieb: Rückfrage Hotel Seeblick", async () => {
    if (!hotel.customer || !hotel.versionId) return;
    const items = await quoteItems(hotel.versionId);
    await askQuoteQuestion({ versionId: hotel.versionId, itemId: items["workshop"].id, body: "Können am Workshop auch unsere beiden Empfangsleiterinnen teilnehmen, oder ist die Teilnehmerzahl begrenzt?" }, client(hotel.customer.contacts.owner));
  });

  story.add(ago(1, "22:40"), "Vertrieb: neue Anfragen", async () => {
    await db.lead.create({ data: { source: "Anfrageformular", sourceDetail: "shield-digital.example/anfrage", companyName: "Tischlerei Bergmann & Söhne", contactName: "Frank Bergmann", email: "info@tischlerei-bergmann.example", phone: "02241 555 03 18", services: ["Website"], budgetRange: "3.000 bis 8.000 €", desiredStart: "im Frühjahr", message: "Wir brauchen eine neue Website mit Referenzen unserer Küchen und Einbauschränke.", answers: { "Gibt es bereits eine Website?": "Ja, veraltet", "Wie viele Seiten ungefähr?": "5 bis 8" }, stageId: base.stages.new, ownerId: null, dedupeKey: "info@tischlerei-bergmann.example" } });
  });
  story.add(ago(240, "11:00"), "Vertrieb: frühere Anfrage Bergmann", async () => {
    const reason = await db.lostReason.findFirstOrThrow({ where: { label: "Zeitpunkt passt nicht" } });
    await db.lead.create({ data: { source: "Empfehlung", companyName: "Tischlerei Bergmann", contactName: "Frank Bergmann", email: "info@tischlerei-bergmann.example", services: ["Website"], message: "Anfrage nach Website, dann wegen Werkstattumzug zurückgestellt.", stageId: base.stages.lost, ownerId: katharina.id, status: "LOST", lostReasonId: reason.id, lostNote: "Werkstattumzug, will sich im Frühjahr wieder melden.", closedAt: new Date(), dedupeKey: "info@tischlerei-bergmann.example" } });
  });
  story.add(ago(16, "13:30"), "Vertrieb: Weingut", async () => {
    const lead = await db.lead.create({ data: { source: "Telefon", companyName: "Weingut Sonnenhang", contactName: "Johanna Reitz", email: "j.reitz@weingut-sonnenhang.example", phone: "02642 555 04 41", services: ["Meta Ads", "Website"], budgetRange: "noch offen", desiredStart: "vor der Weinlese", message: "Möchte den Onlineshop bekannter machen. Unsicher, ob Anzeigen sich lohnen.", stageId: base.stages.qualified, ownerId: jonas.id, valueCents: 198000, nextStep: "Beispielrechnung für Anzeigen schicken", followUpAt: workdays(T, -2), dedupeKey: "j.reitz@weingut-sonnenhang.example" } });
    await logActivity({ type: "CALL", title: "Erstgespräch am Telefon", body: "Interesse an Meta Ads für den Shop. Wünscht eine Beispielrechnung, bevor sie ein Angebot möchte.", leadId: lead.id, authorUserId: jonas.id, authorLabel: jonas.name });
  });
  story.add(ago(34, "10:10"), "Vertrieb: verlorene Anfrage", async () => {
    const reason = await db.lostReason.findFirstOrThrow({ where: { label: "Preis" } });
    await db.lead.create({ data: { source: "Anfrageformular", companyName: "Fahrschule Tempo", contactName: "Deniz Kara", email: "kontakt@fahrschule-tempo.example", services: ["Google Ads"], budgetRange: "unter 3.000 €", message: "Mehr Anmeldungen für Intensivkurse.", stageId: base.stages.lost, ownerId: jonas.id, valueCents: 3 * 65000, status: "LOST", lostReasonId: reason.id, lostNote: "Betreuung zu teuer, macht es vorerst selbst.", closedAt: addDays(new Date(), 6), dedupeKey: "kontakt@fahrschule-tempo.example" } });
  });
}

// ───────────────────────── Internes ─────────────────────────

function internal({ base, T, story }: Ctx) {
  const katharina = base.users.owner;
  const jonas = base.users.lead;
  const lea = base.users.staff;

  story.add(ago(150, "08:30"), "Intern: Preisliste", async () => {
    const consulting = base.services["consulting"].id;
    const first = await db.priceVersion.findFirstOrThrow({ where: { serviceId: consulting }, orderBy: { validFrom: "asc" } });
    await db.priceVersion.create({ data: { serviceId: consulting, validFrom: addMonths(first.validFrom, -12), unitPriceCents: 11000, note: "Preisliste des Vorjahres", createdById: katharina.id } });
  });
  story.add(ago(12, "17:10"), "Intern: künftiger Workshoppreis", async () => {
    await setListPrice(db, { serviceId: base.services["workshop"].id, validFrom: startOfMonth(addMonths(T, 2)), unitPriceCents: 150000, note: "Anpassung an gestiegene Reisekosten", userId: katharina.id });
  });
  story.add(recent("08:20"), "Intern: Abwesenheiten und Allgemeines", async () => {
    await db.absence.createMany({
      data: [
        { userId: lea.id, fromDate: workdays(T, 6), toDate: workdays(T, 10), kind: "Urlaub", note: "Vertretung für Lindgrün: Jonas", substituteId: jonas.id },
        { userId: jonas.id, fromDate: workdays(T, 14), toDate: workdays(T, 14), kind: "Fortbildung" },
      ],
    });
    await createTask({ title: "Angebotsvorlage für Website-Wartung überarbeiten", assigneeId: katharina.id, dueDate: workdays(T, 4), estimateMinutes: 60 }, staff(katharina));
    await createTask({ title: "Quartalsauswertung der Stundensätze vorbereiten", assigneeId: katharina.id, dueDate: workdays(T, 8), estimateMinutes: 120 }, staff(katharina));
    await db.savedView.createMany({
      data: [
        { userId: jonas.id, scope: "auftraege", name: "Meine laufenden Aufträge", query: "status=ACTIVE&lead=me", sortOrder: 0 },
        { userId: jonas.id, scope: "aufgaben", name: "Diese Woche fällig", query: "faellig=woche&person=me", sortOrder: 1 },
        { userId: katharina.id, scope: "rechnungen", name: "Überfällige Rechnungen", query: "status=ueberfaellig", sortOrder: 0 },
      ],
    });
  });
}

// ───────────────────────── Abgeschlossene Website-Projekte aus dem Vorjahr ─────────────────────────

/** Dieselbe von Hand ergänzte Aufgabe in mehreren Website-Projekten – daraus entsteht ein Vorschlag für die Vorlage. */
const DNS_TASK = "DNS-Umstellung vorbereiten";

/**
 * So viele Kunden legt die Erzählung nach den beiden Altprojekten an. Deren Kundennummern
 * (K-00001 bis K-00005) bleiben, wie sie sind; die Altkunden erhalten die Nummern danach.
 */
const LATER_CUSTOMERS = 5;
const earlierCustomerNumber = (index: number) => `K-${String(LATER_CUSTOMERS + index).padStart(5, "0")}`;

async function createEarlierCustomer(spec: CustomerSpec, index: number): Promise<Customer> {
  const customer = await createCustomer(spec);
  const number = earlierCustomerNumber(index);
  await db.company.update({ where: { id: customer.company.id }, data: { number } });
  await db.numberSequence.update({ where: { key: "CUSTOMER" }, data: { nextValue: { decrement: 1 } } });
  return { ...customer, company: { ...customer.company, number } };
}

/** Nach der Erzählung: Der Nummernkreis der Kunden läuft hinter den Altkunden weiter. */
async function settleCustomerNumbers(count: number): Promise<void> {
  const used = await db.company.count({ where: { number: { in: Array.from({ length: count }, (_, i) => earlierCustomerNumber(i + 1)) } } });
  if (used === 0) return;
  const sequence = await db.numberSequence.findUniqueOrThrow({ where: { key: "CUSTOMER" } });
  if (sequence.nextValue !== LATER_CUSTOMERS + 1) throw new Error(`Demodaten: Nach den Altprojekten entstehen ${sequence.nextValue - 1} Kunden – bitte LATER_CUSTOMERS anpassen.`);
  await db.numberSequence.update({ where: { key: "CUSTOMER" }, data: { nextValue: LATER_CUSTOMERS + count + 1 } });
}

const BRENNER: CustomerSpec = {
  name: "Tischlerei Brenner GmbH",
  industry: "Tischlerei und Innenausbau",
  website: "https://tischlerei-brenner.example",
  origin: "Empfehlung",
  street: "Gewerbestraße 14",
  zip: "53227",
  city: "Bonn",
  contacts: [{ slot: "owner", salutation: "Herr", firstName: "Holger", lastName: "Brenner", email: "h.brenner@tischlerei-brenner.example", position: "Geschäftsführer", responsibilities: ["Geschäftsführung", "Freigaben", "Budget", "Rechnungen"], isPrimary: true }],
};

const LOHMANN: CustomerSpec = {
  name: "Steuerkanzlei Lohmann & Partner",
  legalName: "Lohmann & Partner Steuerberatungsgesellschaft mbB",
  industry: "Steuerberatung",
  website: "https://kanzlei-lohmann.example",
  origin: "Netzwerk",
  street: "Poppelsdorfer Allee 58",
  zip: "53115",
  city: "Bonn",
  contacts: [{ slot: "owner", salutation: "Herr", firstName: "Bernd", lastName: "Lohmann", email: "b.lohmann@kanzlei-lohmann.example", position: "Steuerberater, Partner", responsibilities: ["Geschäftsführung", "Freigaben", "Budget", "Rechnungen"], isPrimary: true }],
};

const EARLIER_PROJECTS = [
  {
    short: "Brenner",
    spec: BRENNER,
    title: "Neue Website für die Tischlerei",
    acceptDaysAgo: 413,
    doneDaysAgo: 362,
    summary: "Website mit sechs Seiten übergeben, Zugangsdaten zum Redaktionssystem persönlich erläutert. Wartung wurde nicht vereinbart.",
    wentWell: "Fotos und Texte kamen vollständig vor dem Kickoff. Eine Korrekturschleife genügte.",
    improve: "Die DNS-Umstellung wurde erst am Tag vor dem Launch vorbereitet – beim nächsten Mal früher einplanen.",
    customerFeedback: "Herr Brenner: „Lief ruhig und ohne Überraschungen. Die ersten Anfragen über das Formular kamen in der Woche nach dem Start.“",
    templateNote: "Die Vorbereitung der DNS-Umstellung fehlt als eigene Aufgabe vor dem Launch.",
  },
  {
    short: "Lohmann",
    spec: LOHMANN,
    title: "Relaunch der Kanzlei-Website",
    acceptDaysAgo: 406,
    doneDaysAgo: 352,
    summary: "Relaunch abgeschlossen, alte Adressen weitergeleitet. Die Kanzlei pflegt Stellenanzeigen und Mandanteninformationen selbst.",
    wentWell: "Klare Zuständigkeit bei der Kanzlei, schnelle Freigaben.",
    improve: "Das E-Mail-Postfach hing an der Domain: Die DNS-Einträge mussten vor dem Umschalten einzeln gesichert werden.",
    customerFeedback: "Herr Lohmann empfiehlt uns weiter und hat den Kontakt zur Praxis Dr. Albers hergestellt.",
    templateNote: "Vor dem Launch die DNS-Einträge sichern und die Umstellung als Aufgabe einplanen (E-Mail-Postfächer!).",
  },
];

function earlier({ base, T, story }: Ctx) {
  const jonas = base.users.lead;
  const lea = base.users.staff;
  const petra = base.users.accounting;

  EARLIER_PROJECTS.forEach((project, position) => {
    const accept = workdayOnOrBefore(addDays(T, -project.acceptDaysAgo));
    const done = workdayOnOrBefore(addDays(T, -project.doneDaysAgo));
    let customer: Customer;
    let draft: DraftQuote;
    let orderId = "";

    const invoiceReady = async () => {
      const ready = await db.billableItem.findMany({ where: { orderId, status: "READY" } });
      if (ready.length === 0) return;
      const invoice = await createInvoiceDraft({ billableIds: ready.map((b) => b.id) }, staff(petra));
      await finalizeInvoice({ invoiceId: invoice.id }, staff(petra));
      await publishInvoice(invoice.id, staff(petra));
    };
    const payOpen = async () => {
      const open = await db.invoice.findMany({ where: { orderId, status: { in: ["ISSUED", "PARTIALLY_PAID"] } }, orderBy: { issueDate: "asc" } });
      for (const invoice of open) {
        await recordPayment({ receivedOn: today(), amountCents: invoice.grossCents - invoice.paidCents, reference: `${invoice.number} ${project.spec.name}`, payerName: project.spec.legalName ?? project.spec.name, companyId: customer.company.id, allocations: [{ invoiceId: invoice.id, amountCents: invoice.grossCents - invoice.paidCents }] }, staff(petra));
      }
    };

    story.add(moment(workdays(accept, -4), position ? "14:20" : "10:00"), `${project.short}: Kunde und Angebot`, async () => {
      customer = await createEarlierCustomer({ ...project.spec, accountManagerId: jonas.id }, position + 1);
      draft = await draftSingleQuote(base, customer, "website", project.title);
      await sendQuote({ versionId: draft.versionId }, staff(jonas));
    });
    story.add(moment(accept, "15:10"), `${project.short}: Angebot angenommen`, async () => {
      const order = await acceptAs(customer, draft, [], "owner");
      orderId = order.id;
      await setOrderMember({ orderId, userId: lea.id, role: "Design und Umsetzung" }, staff(jonas));
      await db.task.updateMany({ where: { orderId, templateKey: { in: ["design_draft", "build_pages", "seo_basics"] } }, data: { assigneeId: lea.id } });
    });
    story.add(moment(workdays(accept, 1), "09:35"), `${project.short}: Anzahlungsrechnung`, async () => {
      const deposit = await db.billableItem.findFirst({ where: { orderId, kind: "DEPOSIT" } });
      if (!deposit) return;
      const invoice = await createInvoiceDraft({ billableIds: [deposit.id] }, staff(petra));
      await finalizeInvoice({ invoiceId: invoice.id }, staff(petra));
      await publishInvoice(invoice.id, staff(petra));
    });
    story.add(moment(workdays(accept, 7), "08:10"), `${project.short}: Anzahlung bezahlt`, payOpen);

    // Altprojekt: Briefing, Material und Zugänge lagen vor dem Kickoff vollständig vor.
    story.add(moment(workdays(accept, 3), "16:30"), `${project.short}: Unterlagen vollständig`, async () => {
      await db.briefing.updateMany({ where: { orderId }, data: { status: "REVIEWED", submittedAt: new Date(), reviewedAt: new Date() } });
      await db.materialRequest.updateMany({ where: { orderId }, data: { status: "CHECKED", receivedAt: new Date(), checkedAt: new Date() } });
      for (const grant of await db.accessGrant.findMany({ where: { orderId } })) {
        await updateAccess({ accessGrantId: grant.id, status: "ACTIVE", ownerLabel: project.spec.name, responsibleContactId: customer.contacts.owner.id, checked: true }, staff(jonas));
      }
    });

    story.add(moment(workdays(done, -8), "11:45"), `${project.short}: DNS-Umstellung eingeplant`, async () => {
      const item = await itemOf(orderId, "website");
      await createTask({ orderId, orderItemId: item.id, title: DNS_TASK, description: "Aktuelle DNS-Einträge sichern, Laufzeit (TTL) senken, Zeitfenster mit dem Kunden abstimmen.", assigneeId: lea.id, dueDate: workdays(done, -3), estimateMinutes: position ? 60 : 45 }, staff(jonas));
    });

    // Die Arbeit des Projekts: Aufgaben in der Reihenfolge ihrer Fristen erledigt, Zeiten am Tag der Frist gebucht.
    story.add(moment(done, "15:30"), `${project.short}: Umsetzung und Abschluss`, async () => {
      const tasks = await db.task.findMany({ where: { orderId, status: { in: ["TODO", "DOING", "REVIEW"] } }, orderBy: [{ dueDate: "asc" }, { sortOrder: "asc" }] });
      for (const [i, task] of tasks.entries()) {
        const who = [jonas, lea].find((u) => u.id === task.assigneeId) ?? jonas;
        const minutes = Math.round(((task.estimateMinutes ?? 45) * (0.85 + ((i * 7 + position * 3) % 5) / 10)) / 5) * 5;
        const date = task.dueDate && task.dueDate.getTime() < today().getTime() ? workdayOnOrBefore(task.dueDate) : today();
        // Lange Aufgaben verteilen sich auf mehrere Tage – höchstens sechs Stunden je Tag.
        for (let left = minutes, d = date; left > 0; left -= 360, d = workdays(d, -1)) {
          await logTime({ userId: who.id, date: d, minutes: Math.min(left, 360), description: task.title, kind: "BILLABLE", activityType: "Umsetzung", taskId: task.id }, { userId: who.id, label: who.name });
        }
        await setTaskStatus({ taskId: task.id, status: "DONE", force: true }, staff(who));
      }
      for (const m of await db.milestone.findMany({ where: { orderId, status: "PLANNED" }, orderBy: { sortOrder: "asc" } })) await completeMilestone({ milestoneId: m.id, force: true }, staff(jonas));
      await completeOrder(
        { orderId, notes: { summary: project.summary, wentWell: project.wentWell, improve: project.improve, customerFeedback: project.customerFeedback, templateNotes: [{ templateId: base.templates["website"].id, templateName: "Website-Projekt", versionNo: 1, text: project.templateNote }] } },
        staff(jonas),
      );
      await invoiceReady();
    });
    story.add(moment(workdays(done, 8), "08:10"), `${project.short}: Schlussrechnung bezahlt`, async () => {
      await payOpen();
      // Die Wiedervorlage „Folgeauftrag ansprechen“ ist längst erledigt.
      await db.activity.updateMany({ where: { orderId, type: "COMMITMENT", doneAt: null }, data: { doneAt: new Date() } });
    });
    story.add(moment(workdays(done, 40), "10:00"), `${project.short}: Wiedervorlagen erledigt`, async () => {
      await db.activity.updateMany({ where: { orderId, type: "COMMITMENT", doneAt: null }, data: { doneAt: new Date() } });
    });
  });
}

// ───────────────────────── Finanzen, Eingang, Regeln ─────────────────────────

function office({ base, story }: Ctx) {
  const katharina = base.users.owner;
  const petra = base.users.accounting;
  const company = (name: string) => db.company.findFirstOrThrow({ where: { name } });

  // Eine Rechnung mit Gutschrift: Der Praxis wurde eine Stunde zu viel berechnet. Noch nicht bezahlt.
  let consultingInvoiceId = "";
  story.add(ago(2, "11:20"), "Finanzen: Beratungsrechnung Albers", async () => {
    const albersCompany = await company(ALBERS.name);
    const draft = await createManualInvoiceDraft({ companyId: albersCompany.id }, staff(petra));
    await addManualLine({ invoiceId: draft.id, line: { title: "Beratung: Bewertungen und Praxisprofil bei Google", description: "Termin in der Praxis mit Dr. Albers und Frau Kötter, zum vereinbarten Sondersatz.", quantityMilli: 3000, unit: "Stunde", unitPriceCents: 10500, taxRateBp: 1900 } }, staff(petra));
    await finalizeInvoice({ invoiceId: draft.id }, staff(petra));
    await publishInvoice(draft.id, staff(petra));
    consultingInvoiceId = draft.id;
  });
  story.add(ago(1, "09:30"), "Finanzen: Gutschrift zur Beratungsrechnung", async () => {
    if (!consultingInvoiceId) return;
    const correction = await createCorrectionDraft(
      { invoiceId: consultingInvoiceId, reason: "Der Termin dauerte zwei Stunden, berechnet waren drei.", lines: [{ title: "Gutschrift: eine Stunde Beratung", quantityMilli: -1000, unit: "Stunde", unitPriceCents: 10500, taxRateBp: 1900 }] },
      staff(petra),
    );
    await finalizeInvoice({ invoiceId: correction.id }, staff(petra));
    await publishInvoice(correction.id, staff(petra));
  });

  // Eine Rechnung, die storniert wurde, bevor sie bezahlt war: Die Position ist wieder abrechenbar.
  let startInvoiceId = "";
  story.add(ago(2, "15:45"), "Finanzen: Rechnung Kampagnenstart Morgenrot", async () => {
    const billable = await db.billableItem.findFirst({ where: { order: { company: { name: SECOND_CUSTOMER.name } }, title: "Meta Ads Kampagnenstart", status: "PLANNED" } });
    if (!billable) return;
    await markBillableReady({ billableId: billable.id, reason: "Konzept und Zielgruppen sind erarbeitet; laut Angebot wird der Kampagnenstart nach dem Konzept berechnet." }, staff(petra));
    const invoice = await createInvoiceDraft({ billableIds: [billable.id] }, staff(petra));
    await finalizeInvoice({ invoiceId: invoice.id }, staff(petra));
    await publishInvoice(invoice.id, staff(petra));
    startInvoiceId = invoice.id;
  });
  story.add(ago(1, "13:15"), "Finanzen: Storno Rechnung Kampagnenstart", async () => {
    if (!startInvoiceId) return;
    await cancelInvoice({ invoiceId: startInvoiceId, reason: "Frau Yıldız bittet darum, erst mit dem Start der Kampagne abzurechnen – so war es am Telefon besprochen." }, staff(petra));
  });

  story.add(recent("08:40"), "Finanzen: Zahlungseingang ohne Zuordnung und Rechnungsentwurf", async () => {
    await recordPayment({ receivedOn: addDays(today(), -1), amountCents: 22491, reference: "Rechnung Praxis Danke", payerName: "S. Koetter", note: "Betrag passt zu keiner offenen Rechnung. Bei Frau Kötter nachfragen.", allocations: [] }, staff(petra));
    // Die Lizenz der Formular-Erweiterung wird der Praxis weiterberechnet – der Entwurf wartet auf die Ausstellung.
    const albersCompany = await company(ALBERS.name);
    const order = await db.order.findFirst({ where: { companyId: albersCompany.id } });
    const draft = await createManualInvoiceDraft({ companyId: albersCompany.id, orderId: order?.id ?? null }, staff(petra));
    await addManualLine({ invoiceId: draft.id, line: { title: "Formular-Erweiterung, Jahreslizenz", description: "Weiterberechnung der Herstellerlizenz für das Kontaktformular Ihrer Website, ohne Aufschlag.", quantityMilli: 1000, unit: "Lizenz", unitPriceCents: 5900, taxRateBp: 1900, costKind: "THIRD_PARTY" } }, staff(petra));
  });

  story.add(recent("08:25"), "Einstellungen: offene Einladung", async () => {
    await inviteUser({ email: "n.brandt@shield-digital.example", name: "Nora Brandt", role: "STAFF" }, { userId: katharina.id, label: katharina.name });
  });

  // Eingehende E-Mails, die sich nicht von selbst zuordnen lassen
  story.add(recent("07:50"), "Eingang: E-Mails zu prüfen", async () => {
    await receiveInboundEmail({
      messageId: "<demo-20-bergmann@tischlerei-bergmann.example>",
      from: "info@tischlerei-bergmann.example",
      fromName: "Frank Bergmann",
      to: "projekte@shield-digital.example",
      subject: "Fotos unserer Küchen für die neue Website",
      text: "Guten Morgen,\n\nwie am Telefon besprochen schicke ich Ihnen vorab den Link zu unseren Küchenfotos. Wann können wir über das Angebot sprechen?\n\nViele Grüße\nFrank Bergmann",
    });
    await receiveInboundEmail({
      messageId: "<demo-21-wessel@hotel-seeblick.example>",
      from: HOTEL.contacts[0].email,
      fromName: "Carolin Wessel",
      to: "projekte@shield-digital.example",
      subject: "Termin für den Workshop",
      text: "Guten Tag Herr Brandt,\n\nfür den Workshop käme bei uns die zweite Januarwoche in Frage, am liebsten ein Dienstag. Passt das bei Ihnen?\n\nFreundliche Grüße\nCarolin Wessel",
    });
  });

  // Ein Lauf der Regel „Material unvollständig“, der nach drei Versuchen nicht durchging.
  story.add(ago(1, "06:35"), "Regeln: fehlgeschlagener Lauf", async () => {
    const rule = await db.automationRule.findUnique({ where: { key: "material_incomplete" } });
    const order = await db.order.findFirst({ where: { company: { name: SECOND_CUSTOMER.name } } });
    if (!rule || !order) return;
    const stamp = isoDay(today());
    const error = "Für Henrik Dahlmann ist kein Zugang zum Kundenportal eingerichtet – die Erinnerung enthält einen Link, den er nicht öffnen kann.";
    await db.automationRun.create({
      data: {
        ruleId: rule.id,
        dedupeKey: `material.reminder_due:${order.id}:${stamp}:demo`,
        trigger: "material.reminder_due",
        status: "FAILED",
        attempts: 3,
        error,
        orderId: order.id,
        payload: { entityType: "Order", entityId: order.id, orderId: order.id, companyId: order.companyId, data: { dedupe: `${stamp}:demo` } },
        log: [
          { at: new Date().toISOString(), step: "remind", label: "Offene Punkte gesammelt an den Kunden senden", status: "FAILED", detail: error },
          { at: new Date().toISOString(), step: "retry", label: "Wiederholung", status: "INFO", detail: "Versuch 3. Bereits erledigte Schritte werden nicht noch einmal ausgeführt." },
          { at: new Date().toISOString(), step: "remind", label: "Offene Punkte gesammelt an den Kunden senden", status: "FAILED", detail: error },
        ],
        finishedAt: new Date(),
      },
    });
  });
}

// ───────────────────────── Ablauf ─────────────────────────

/** Was der Zeitgeber im Betrieb täglich tut. */
async function dailyTick(now: Date): Promise<void> {
  await startDueOrders(now);
  await closeEndedPeriods(now);
  await runScheduledTriggers(now);
  await expireQuotes(now);
  await deliverPending(100);
}

export async function playDemo(base: BaseData): Promise<{ played: number; skipped: number; ticks: number }> {
  await loadHolidays();
  const ctx: Ctx = { base, T: realToday(), story: new Story() };
  earlier(ctx);
  albers(ctx);
  lindgruen(ctx);
  morgenrot(ctx);
  pipeline(ctx);
  internal(ctx);
  office(ctx);
  const result = await ctx.story.play(dailyTick);
  await settleCustomerNumbers(EARLIER_PROJECTS.length);
  await deliverPending(200);
  // Zum Schluss läuft der Zeitgeber einmal wie im Betrieb und hält seinen Stand unter Integrationen fest.
  await runTick(new Date());
  // Ältere Meldungen gelten als gelesen – im Eingang liegt nur, was die letzten Tage betrifft.
  await db.$executeRaw`UPDATE "Notification" SET "readAt" = "createdAt" + interval '3 hours' WHERE "createdAt" < now() - interval '4 days'`;
  await db.user.updateMany({ where: { role: { not: "CLIENT" } }, data: { lastSeenAt: new Date() } });
  return result;
}
