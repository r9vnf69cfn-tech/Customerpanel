import { beforeAll, describe, expect, it } from "vitest";
import type { PortalViewer } from "@/lib/access";
import { addDays, addMonths, isoDay, startOfMonth, today } from "@/lib/dates";
import { confirmChangeRequest, offerChangeRequest, updateChangeRequest } from "@/server/changes";
import { ensurePeriod, periodUsage } from "@/server/contracts";
import {
  classifyTicket,
  completeRenewal,
  createTicket,
  logMaintenance,
  logTicketTime,
  portalCreateTicket,
  portalReply,
  portalTicketScope,
  removeRenewal,
  renewalState,
  replyToCustomer,
  saveManagedSite,
  saveRenewal,
  setTicketStatus,
  supportReminders,
  ticketThread,
} from "@/server/support";
import type { BaseData } from "../prisma/seed/base";
import { createCustomer, SECOND_CUSTOMER, type Customer } from "../prisma/seed/scenario";
import { actor, db, freshBase, mainOrder, type MainOrder } from "./helpers";

// Support und Pflege: Einordnung eines Tickets (Fehlerbehebung, enthaltene Wartung gegen das
// Kontingent, Zusatzleistung mit genau einem Nachtrag), Gespräch mit dem Kunden, Sichtbarkeit im
// Portal, Wartungsprotokoll und Verlängerungen.

let base: BaseData;
let main: MainOrder;
let marlene: PortalViewer;
let stranger: PortalViewer;
let contractId: string;
let siteId: string;

const now = today();
const lea = () => actor(base.users.staff);
const jonas = () => actor(base.users.lead);
const timeActor = () => ({ ...actor(base.users.staff), manageOthers: false });

function viewerOf(customer: Customer, slot: string): PortalViewer {
  const c = customer.contacts[slot];
  return { contactId: c.id, companyId: customer.company.id, name: `${c.firstName} ${c.lastName}`, email: c.email ?? "", preview: false };
}

const newTicket = (title: string, extra: { managedSiteId?: string | null; orderId?: string | null } = {}) => createTicket({ companyId: main.customer.company.id, title, description: "Beschreibung", url: "www.lindgruen-gartenbau.example/kontakt", ...extra }, lea());

beforeAll(async () => {
  base = await freshBase();
  main = await mainOrder(base);
  const other = await createCustomer({ ...SECOND_CUSTOMER, accountManagerId: base.users.lead.id });
  marlene = viewerOf(main.customer, "owner");
  stranger = viewerOf(other, "owner");
  const contract = await db.contract.findFirstOrThrow({ where: { orderId: main.orderId, includedMinutes: { not: null } } });
  contractId = contract.id;
  // Der Vertrag läuft bereits, damit Zeit dem laufenden Monat zugeordnet wird.
  await db.contract.update({ where: { id: contractId }, data: { startDate: startOfMonth(addMonths(now, -1)), status: "ACTIVE" } });
  await ensurePeriod(contractId, now);
  const site = await saveManagedSite({ companyId: main.customer.company.id, contractId, name: "lindgruen-gartenbau.example", url: "lindgruen-gartenbau.example", cms: "WordPress", maintenanceIntervalDays: 30, nextMaintenanceAt: addDays(now, 3) }, lea());
  siteId = site.id;
});

describe("Tickets", () => {
  it("entstehen mit Nummer, geprüfter Adresse und dem Auftrag der betreuten Website", async () => {
    const ticket = await newTicket("Kontaktformular sendet nicht", { managedSiteId: siteId });
    expect(ticket.number).toMatch(/^T-/);
    expect(ticket.url).toBe("https://www.lindgruen-gartenbau.example/kontakt");
    expect(ticket.orderId).toBe(main.orderId);
    expect(ticket.classification).toBe("UNCLASSIFIED");
    await expect(createTicket({ companyId: main.customer.company.id, title: "Skript", url: "javascript:alert(1)" }, lea())).rejects.toThrow(/http/);
    await expect(createTicket({ companyId: stranger.companyId, title: "Fremd", managedSiteId: siteId }, lea())).rejects.toThrow(/Website wurde nicht gefunden/);
  });

  it("verlangen die Einordnung, bevor Zeit gebucht wird", async () => {
    const ticket = await newTicket("Bild verrutscht", { managedSiteId: siteId });
    await expect(logTicketTime({ ticketId: ticket.id, userId: base.users.staff.id, date: now, minutes: 30, description: "Analyse" }, timeActor())).rejects.toThrow(/zuerst ein/);
  });

  it("buchen enthaltene Wartung gegen das Kontingent des Vertragsmonats", async () => {
    const ticket = await newTicket("Öffnungszeiten ändern", { managedSiteId: siteId });
    await classifyTicket({ ticketId: ticket.id, classification: "INCLUDED_MAINTENANCE" }, lea());
    const period = await db.contractPeriod.findUniqueOrThrow({ where: { contractId_periodStart: { contractId, periodStart: startOfMonth(now) } } });
    const before = await periodUsage(db, period.id, new Date());
    const result = await logTicketTime({ ticketId: ticket.id, userId: base.users.staff.id, date: now, minutes: 45, description: "Zeiten geändert" }, timeActor());
    expect(result.booking.quota).toBe(true);
    expect(result.usage?.usedMinutes).toBe(before.usedMinutes + 45);
    const entry = await db.timeEntry.findUniqueOrThrow({ where: { id: result.entryId } });
    expect(entry.kind).toBe("BILLABLE");
    expect(entry.contractPeriodId).toBe(period.id);
    expect(entry.ticketId).toBe(ticket.id);
    // Die erste Buchung nimmt das Ticket in Arbeit.
    expect((await db.ticket.findUniqueOrThrow({ where: { id: ticket.id } })).status).toBe("IN_PROGRESS");
  });

  it("buchen eine Fehlerbehebung als Kulanz, ohne das Kontingent zu belasten", async () => {
    const ticket = await newTicket("Fehler nach unserem Update", { managedSiteId: siteId });
    await classifyTicket({ ticketId: ticket.id, classification: "BUG_FIX" }, lea());
    const period = await db.contractPeriod.findUniqueOrThrow({ where: { contractId_periodStart: { contractId, periodStart: startOfMonth(now) } } });
    const before = await periodUsage(db, period.id, new Date());
    const result = await logTicketTime({ ticketId: ticket.id, userId: base.users.staff.id, date: now, minutes: 60, description: "Fehler behoben" }, timeActor());
    expect(result.booking.kind).toBe("GOODWILL");
    expect((await periodUsage(db, period.id, new Date())).usedMinutes).toBe(before.usedMinutes);
  });

  it("legen für eine Zusatzleistung genau einen Nachtrag an – auch bei gleichzeitigen Aufrufen", async () => {
    const ticket = await newTicket("Neue Unterseite Karriere", { managedSiteId: siteId });
    const results = await Promise.all([1, 2, 3].map(() => classifyTicket({ ticketId: ticket.id, classification: "PAID_EXTRA" }, lea())));
    expect(results.filter((r) => r.changeCreated)).toHaveLength(1);
    expect(new Set(results.map((r) => r.change?.id)).size).toBe(1);
    const changes = await db.changeRequest.findMany({ where: { sourceType: "TICKET", sourceId: ticket.id } });
    expect(changes).toHaveLength(1);
    expect(changes[0].status).toBe("DRAFT");
    expect(changes[0].orderId).toBe(main.orderId);
    expect((await classifyTicket({ ticketId: ticket.id, classification: "PAID_EXTRA" }, lea())).changeCreated).toBe(false);

    // Vor der Bestätigung: nichts Abrechenbares, die Zeit ist intern und belastet kein Kontingent.
    expect(await db.orderItem.count({ where: { sourceChangeRequestId: changes[0].id } })).toBe(0);
    expect(await db.billableItem.count({ where: { sourceId: changes[0].id } })).toBe(0);
    const early = await logTicketTime({ ticketId: ticket.id, userId: base.users.staff.id, date: now, minutes: 30, description: "Aufwand geschätzt" }, timeActor());
    expect(early.booking.kind).toBe("INTERNAL");
    expect((await db.timeEntry.findUniqueOrThrow({ where: { id: early.entryId } })).contractPeriodId).toBeNull();

    // Nach Angebot und Bestätigung ist die Einordnung bindend und die Zeit abrechenbar.
    await updateChangeRequest({ changeId: changes[0].id, patch: { addition: "Gestaltung und Umsetzung der Seite Karriere.", serviceId: base.services["website-extra-page"].id, unitPriceCents: 48000, unit: "Seite", deliverableTitles: ["Karriere"], deliverableKind: "PAGE" } }, jonas());
    await offerChangeRequest(changes[0].id, jonas());
    await expect(classifyTicket({ ticketId: ticket.id, classification: "BUG_FIX" }, lea())).rejects.toThrow(/bereits angeboten/);
    await confirmChangeRequest({ changeId: changes[0].id, confirmedByName: "Marlene Hofstetter", method: "Telefon" }, jonas());
    const { applyChangeRequest } = await import("@/server/changes");
    await applyChangeRequest(changes[0].id, jonas());
    expect(await db.orderItem.count({ where: { sourceChangeRequestId: changes[0].id } })).toBe(1);
    const late = await logTicketTime({ ticketId: ticket.id, userId: base.users.staff.id, date: now, minutes: 90, description: "Seite umgesetzt" }, timeActor());
    expect(late.booking.kind).toBe("BILLABLE");
    expect(late.booking.quota).toBe(false);
    expect(late.booking.orderItemId).not.toBeNull();
  });

  it("zieht einen Nachtragsentwurf zurück, wenn das Ticket doch anders eingeordnet wird", async () => {
    const ticket = await newTicket("Zusätzliches Formularfeld", { managedSiteId: siteId });
    const paid = await classifyTicket({ ticketId: ticket.id, classification: "PAID_EXTRA" }, lea());
    await classifyTicket({ ticketId: ticket.id, classification: "INCLUDED_MAINTENANCE" }, lea());
    expect((await db.changeRequest.findUniqueOrThrow({ where: { id: paid.change!.id } })).status).toBe("WITHDRAWN");
    expect((await db.ticket.findUniqueOrThrow({ where: { id: ticket.id } })).changeRequestId).toBeNull();
    // Ohne Vertrag mit Kontingent gibt es keine enthaltene Wartung.
    const loose = await createTicket({ companyId: stranger.companyId, title: "Ohne Vertrag" }, lea());
    await expect(classifyTicket({ ticketId: loose.id, classification: "INCLUDED_MAINTENANCE" }, lea())).rejects.toThrow(/kein Betreuungsvertrag/);
    await expect(classifyTicket({ ticketId: loose.id, classification: "PAID_EXTRA" }, lea())).rejects.toThrow(/braucht das Ticket einen Auftrag/);
  });

  it("brauchen zum Lösen eine Angabe und nehmen den Zustand nur einmal", async () => {
    const ticket = await newTicket("Tippfehler im Footer", { managedSiteId: siteId });
    await expect(setTicketStatus({ ticketId: ticket.id, status: "RESOLVED" }, lea())).rejects.toThrow(/wie das Anliegen gelöst wurde/);
    expect((await setTicketStatus({ ticketId: ticket.id, status: "RESOLVED", resolution: "Korrigiert." }, lea())).changed).toBe(true);
    expect((await setTicketStatus({ ticketId: ticket.id, status: "RESOLVED", resolution: "Korrigiert." }, lea())).changed).toBe(false);
    expect((await db.ticket.findUniqueOrThrow({ where: { id: ticket.id } })).resolvedAt).not.toBeNull();
  });
});

describe("Kundenportal", () => {
  it("nimmt ein Anliegen mit Adresse an und zeigt dem Kunden nur, was bewusst gesendet wurde", async () => {
    await expect(portalCreateTicket(marlene, { title: "Ohne Text", description: " " })).rejects.toThrow(/beschreiben Sie kurz/);
    await expect(portalCreateTicket(stranger, { title: "Fremde Website", description: "x", managedSiteId: siteId })).rejects.toThrow(/nicht vorhanden oder für Sie nicht freigeschaltet/);
    const ticket = await portalCreateTicket(marlene, { title: "Startseite lädt langsam", description: "Seit gestern dauert es lange.", url: "lindgruen-gartenbau.example", managedSiteId: siteId, urgent: true });
    expect(ticket.priority).toBe("HIGH");
    expect(ticket.reporterContactId).toBe(marlene.contactId);

    await replyToCustomer({ ticketId: ticket.id, body: "Wir sehen uns das heute an.", waitForCustomer: true }, lea());
    const { addTicketNote } = await import("@/server/support");
    await addTicketNote({ ticketId: ticket.id, body: "Vermutlich das neue Plugin." }, lea());
    await classifyTicket({ ticketId: ticket.id, classification: "BUG_FIX" }, lea());
    const forClient = await ticketThread(ticket, { clientOnly: true });
    expect(forClient.map((e) => e.kind)).toEqual(["created", "reply"]);
    expect(forClient.some((e) => /Plugin|Fehlerbehebung/.test(`${e.title} ${e.body}`))).toBe(false);
    expect((await ticketThread(ticket)).length).toBeGreaterThan(forClient.length);
    expect((await db.ticket.findUniqueOrThrow({ where: { id: ticket.id } })).status).toBe("WAITING_CUSTOMER");

    const reply = await portalReply(marlene, { ticketId: ticket.id, body: "Danke, jetzt geht es wieder." });
    expect(reply.reopened).toBe(false);
    expect((await db.ticket.findUniqueOrThrow({ where: { id: ticket.id } })).status).toBe("IN_PROGRESS");

    // Ein fremder Kunde sieht das Ticket nicht und kann nicht antworten.
    expect(await db.ticket.count({ where: portalTicketScope(stranger) })).toBe(0);
    await expect(portalReply(stranger, { ticketId: ticket.id, body: "Hallo" })).rejects.toThrow(/nicht vorhanden oder für Sie nicht freigeschaltet/);
    expect(await db.ticket.count({ where: { AND: [{ id: ticket.id }, portalTicketScope(marlene)] } })).toBe(1);
  });
});

describe("Pflege", () => {
  it("protokolliert eine Wartung je Tag einmal und setzt den nächsten Termin", async () => {
    await expect(logMaintenance({ siteId, date: addDays(now, 1) }, lea())).rejects.toThrow(/Zukunft/);
    const first = await logMaintenance({ siteId, date: now, note: "Updates eingespielt" }, lea());
    expect(first.changed).toBe(true);
    expect(isoDay(first.nextMaintenanceAt)).toBe(isoDay(addDays(now, 30)));
    expect((await logMaintenance({ siteId, date: now }, lea())).changed).toBe(false);
    expect(await db.activity.count({ where: { title: "Wartung durchgeführt: lindgruen-gartenbau.example" } })).toBe(1);
    await expect(logMaintenance({ siteId, date: addDays(now, -5) }, lea())).rejects.toThrow(/spätere Wartung/);
  });

  it("führt Verlängerungen als fällig, erledigt und verlängert bis – ohne doppelten Folgetermin", async () => {
    const domain = await saveRenewal({ managedSiteId: siteId, kind: "Domain", name: "lindgruen-gartenbau.example", provider: "Beispiel-Registrar", renewsOn: addDays(now, 10), costCents: 1800, payer: "Kunde", autoRenew: false, remindDaysBefore: 30 }, lea());
    const hosting = await saveRenewal({ managedSiteId: siteId, kind: "Hosting", name: "Webhosting", renewsOn: addDays(now, 200), payer: "Agentur", autoRenew: true, remindDaysBefore: 30 }, lea());
    const licence = await saveRenewal({ managedSiteId: siteId, kind: "Lizenz", name: "Formular-Erweiterung", renewsOn: addDays(now, -2), payer: "Agentur", autoRenew: false, remindDaysBefore: 14 }, lea());
    expect(renewalState(domain, now)).toBe("DUE");
    expect(renewalState(hosting, now)).toBe("UPCOMING");
    expect(renewalState(licence, now)).toBe("OVERDUE");
    // Wer den Betrag nicht mitsendet (kein Recht auf Finanzen), lässt ihn unverändert.
    await saveRenewal({ managedSiteId: siteId, renewalId: domain.id, kind: "Domain", name: "lindgruen-gartenbau.example", renewsOn: addDays(now, 10), payer: "Kunde", autoRenew: false, remindDaysBefore: 30 }, lea());
    expect((await db.renewal.findUniqueOrThrow({ where: { id: domain.id } })).costCents).toBe(1800);

    const reminders = await supportReminders({ id: siteId }, now);
    expect(reminders.map((r) => r.title)).toEqual(["Lizenz: Formular-Erweiterung", "Domain: lindgruen-gartenbau.example"]);
    expect(reminders[0].state).toBe("OVERDUE");

    const until = addDays(now, 375);
    await expect(completeRenewal({ renewalId: domain.id, renewedUntil: addDays(now, 5) }, lea())).rejects.toThrow(/nach dem bisherigen Termin/);
    const results = await Promise.all([completeRenewal({ renewalId: domain.id, renewedUntil: until }, lea()), completeRenewal({ renewalId: domain.id, renewedUntil: until }, lea())]);
    expect(results.filter((r) => !r.already)).toHaveLength(1);
    const domains = await db.renewal.findMany({ where: { managedSiteId: siteId, kind: "Domain" }, orderBy: { renewsOn: "asc" } });
    expect(domains).toHaveLength(2);
    expect(renewalState(domains[0], now)).toBe("DONE");
    expect(isoDay(domains[1].renewsOn)).toBe(isoDay(until));
    expect(domains[1].costCents).toBe(1800);

    await expect(removeRenewal({ renewalId: domains[0].id, reason: "Irrtum" }, lea())).rejects.toThrow(/Nachweis/);
    expect((await removeRenewal({ renewalId: licence.id, reason: "Erweiterung gekündigt" }, lea())).removed).toBe(true);
    expect((await supportReminders({ id: siteId }, now)).map((r) => r.kind)).toEqual([]);
  });
});
