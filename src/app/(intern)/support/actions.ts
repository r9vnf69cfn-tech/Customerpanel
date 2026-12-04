"use server";

import { z } from "zod";
import { assertCompanyAccess, assertOrderAccess } from "@/lib/access";
import { ActionError, formAction } from "@/lib/action";
import { db } from "@/lib/db";
import { formatDuration } from "@/lib/money";
import { actionUser, can, type SessionUser } from "@/lib/session";
import { zBool, zDay, zHours, zId, zInt, zOptionalDay, zOptionalId, zOptionalMoney, zOptionalText, zText } from "@/lib/validation";
import {
  addTicketNote,
  classifyTicket,
  completeRenewal,
  createTicket,
  logMaintenance,
  logTicketTime,
  removeRenewal,
  replyToCustomer,
  saveManagedSite,
  saveRenewal,
  setTicketStatus,
  siteScope,
  TICKET_CLASSES,
  TICKET_PRIORITIES,
  TICKET_STATUSES,
  ticketScope,
  updateTicket,
} from "@/server/support";

// Support und Pflege. Jede Aktion verlangt `support.manage` und prüft, dass Ticket, Website,
// Kunde und Auftrag für die Person sichtbar sind – die ID aus dem Browser allein genügt nicht.
// Beträge von Verlängerungen liest und ändert nur, wer `finance.view` hat.

const actor = (user: SessionUser) => ({ userId: user.id, label: user.name });

async function ticketFor(ticketId: string, ...extra: Parameters<typeof actionUser>) {
  const user = await actionUser("support.manage", ...extra);
  const ticket = await db.ticket.findFirst({ where: { AND: [{ id: ticketId }, ticketScope(user)] }, select: { id: true, companyId: true, orderId: true, number: true } });
  if (!ticket) throw new ActionError("Das Ticket ist nicht vorhanden oder für Sie nicht freigeschaltet.");
  return { user, ticket };
}

async function siteFor(siteId: string) {
  const user = await actionUser("support.manage");
  const site = await db.managedSite.findFirst({ where: { AND: [{ id: siteId }, siteScope(user)] }, select: { id: true, companyId: true } });
  if (!site) throw new ActionError("Die Website ist nicht vorhanden oder für Sie nicht freigeschaltet.");
  return { user, site };
}

// ── Tickets ─────────────────────────────────────────────────────────────────

const zPriority = z.enum(TICKET_PRIORITIES);

export const createTicketAction = formAction(
  z.object({ companyId: zId, orderId: zOptionalId, managedSiteId: zOptionalId, reporterContactId: zOptionalId, title: zText(160, "Bitte das Anliegen in einer Zeile beschreiben."), description: zOptionalText(5000), url: zOptionalText(500), priority: zPriority, assigneeId: zOptionalId, screenshotFileId: zOptionalId }),
  async (data) => {
    const user = await actionUser("support.manage");
    await assertCompanyAccess(user, data.companyId);
    if (data.orderId) await assertOrderAccess(user, data.orderId);
    const ticket = await createTicket({ ...data, reporterLabel: null }, actor(user));
    return { message: `Ticket ${ticket.number} angelegt.`, redirectTo: `/support/${ticket.id}` };
  },
);

export const updateTicketAction = formAction(
  z.object({ ticketId: zId, title: zText(160, "Bitte einen Titel angeben."), description: zOptionalText(5000), url: zOptionalText(500), priority: zPriority, assigneeId: zOptionalId, orderId: zOptionalId, managedSiteId: zOptionalId, reporterContactId: zOptionalId, screenshotFileId: zOptionalId }),
  async (data) => {
    const { user, ticket } = await ticketFor(data.ticketId);
    if (data.orderId && data.orderId !== ticket.orderId) await assertOrderAccess(user, data.orderId);
    await updateTicket(
      { ticketId: ticket.id, patch: { title: data.title, description: data.description ?? "", url: data.url ?? null, priority: data.priority, assigneeId: data.assigneeId ?? null, orderId: data.orderId ?? null, managedSiteId: data.managedSiteId ?? null, reporterContactId: data.reporterContactId ?? null, ...(data.screenshotFileId ? { screenshotFileId: data.screenshotFileId } : {}) } },
      actor(user),
    );
    return { message: "Ticket gespeichert." };
  },
);

export const assignTicketAction = formAction(z.object({ ticketId: zId, assigneeId: zOptionalId }), async (data) => {
  const { user, ticket } = await ticketFor(data.ticketId);
  await updateTicket({ ticketId: ticket.id, patch: { assigneeId: data.assigneeId ?? null } }, actor(user));
  return { message: data.assigneeId ? "Zuständigkeit gespeichert." : "Zuständigkeit entfernt." };
});

export const ticketStatusAction = formAction(z.object({ ticketId: zId, status: z.enum(TICKET_STATUSES), resolution: zOptionalText(1000) }), async (data) => {
  const { user, ticket } = await ticketFor(data.ticketId);
  await setTicketStatus({ ticketId: ticket.id, status: data.status, resolution: data.resolution }, actor(user));
  return { message: data.status === "RESOLVED" ? "Als gelöst vermerkt." : data.status === "CLOSED" ? "Ticket geschlossen." : "Zustand geändert." };
});

export const classifyTicketAction = formAction(z.object({ ticketId: zId, classification: z.enum(TICKET_CLASSES) }), async (data) => {
  const { user, ticket } = await ticketFor(data.ticketId);
  const result = await classifyTicket({ ticketId: ticket.id, classification: data.classification }, actor(user));
  if (result.classification === "PAID_EXTRA" && result.change) return { message: result.changeCreated ? `Nachtrag ${result.change.number} als Entwurf angelegt. Preis und Angebot fehlen noch.` : `Mit Nachtrag ${result.change.number} verknüpft.` };
  return { message: result.changed ? "Einordnung gespeichert." : "Die Einordnung war bereits gesetzt." };
});

export const ticketTimeAction = formAction(z.object({ ticketId: zId, date: zDay, hours: zHours, description: zText(300, "Bitte kurz beschreiben, was getan wurde.") }), async (data) => {
  const { user, ticket } = await ticketFor(data.ticketId, "time.track");
  const result = await logTicketTime({ ticketId: ticket.id, userId: user.id, date: data.date, minutes: data.hours, description: data.description }, { userId: user.id, label: user.name, manageOthers: can(user, "time.view_all") });
  const rest = result.usage?.remainingMinutes;
  return { message: `${formatDuration(data.hours)} gebucht. ${result.booking.quota && rest !== null && rest !== undefined ? `Im Kontingent bleiben ${formatDuration(rest)}.` : result.booking.note}` };
});

export const ticketNoteAction = formAction(z.object({ ticketId: zId, body: zText(5000, "Bitte eine Notiz eingeben.") }), async (data) => {
  const { user, ticket } = await ticketFor(data.ticketId);
  await addTicketNote({ ticketId: ticket.id, body: data.body }, actor(user));
  return { message: "Notiz gespeichert. Der Kunde sieht sie nicht." };
});

export const ticketReplyAction = formAction(z.object({ ticketId: zId, body: zText(5000, "Bitte eine Antwort eingeben."), waitForCustomer: zBool }), async (data) => {
  const { user, ticket } = await ticketFor(data.ticketId);
  const result = await replyToCustomer({ ticketId: ticket.id, body: data.body, waitForCustomer: data.waitForCustomer }, actor(user));
  return { message: result.mailedTo ? `Antwort gesendet an ${result.mailedTo}.` : "Antwort steht im Portal. Für eine E-Mail fehlt eine Adresse des Meldenden." };
});

// ── Betreute Websites, Wartung, Verlängerungen ──────────────────────────────

const siteFields = { name: zText(120, "Bitte die Website benennen."), url: zText(500, "Bitte die Adresse angeben."), cms: zOptionalText(80), hostingProvider: zOptionalText(120), contractId: zOptionalId, maintenanceIntervalDays: zInt(1, 730), nextMaintenanceAt: zOptionalDay, notes: zOptionalText(2000) };

export const saveSiteAction = formAction(z.object({ siteId: zOptionalId, companyId: zOptionalId, ...siteFields }), async (data) => {
  let user: SessionUser;
  let companyId: string;
  if (data.siteId) {
    const found = await siteFor(data.siteId);
    user = found.user;
    companyId = found.site.companyId;
  } else {
    user = await actionUser("support.manage");
    if (!data.companyId) throw new ActionError("Bitte den Kunden wählen.", { companyId: "Auswahl fehlt." });
    await assertCompanyAccess(user, data.companyId);
    companyId = data.companyId;
  }
  await saveManagedSite({ siteId: data.siteId ?? null, companyId, name: data.name, url: data.url, cms: data.cms, hostingProvider: data.hostingProvider, contractId: data.contractId ?? null, maintenanceIntervalDays: data.maintenanceIntervalDays, nextMaintenanceAt: data.nextMaintenanceAt, notes: data.notes }, actor(user));
  return { message: data.siteId ? "Website gespeichert." : "Website in die Pflege aufgenommen." };
});

export const logMaintenanceAction = formAction(z.object({ siteId: zId, date: zDay, note: zOptionalText(600) }), async (data) => {
  const { user, site } = await siteFor(data.siteId);
  const result = await logMaintenance({ siteId: site.id, date: data.date, note: data.note }, actor(user));
  return { message: result.changed ? "Wartung protokolliert. Der nächste Termin ist eingetragen." : "Für diesen Tag ist die Wartung bereits protokolliert." };
});

export const saveRenewalAction = formAction(
  z.object({ siteId: zId, renewalId: zOptionalId, kind: zText(40, "Bitte die Art wählen."), name: zText(160, "Bitte benennen, was sich verlängert."), provider: zOptionalText(120), renewsOn: zDay, cost: zOptionalMoney, payer: zText(20), autoRenew: zBool, remindDaysBefore: zInt(0, 365), notes: zOptionalText(1000) }),
  async (data, formData) => {
    const { user, site } = await siteFor(data.siteId);
    // Wer keine Finanzen sieht, bekommt das Feld nicht – der gespeicherte Betrag bleibt dann unverändert.
    const costCents = can(user, "finance.view") && formData.has("cost") ? data.cost : undefined;
    await saveRenewal({ managedSiteId: site.id, renewalId: data.renewalId ?? null, kind: data.kind, name: data.name, provider: data.provider, renewsOn: data.renewsOn, costCents, payer: data.payer, autoRenew: data.autoRenew, remindDaysBefore: data.remindDaysBefore, notes: data.notes }, actor(user));
    return { message: data.renewalId ? "Verlängerung gespeichert." : "Verlängerung hinterlegt." };
  },
);

async function renewalFor(renewalId: string) {
  const user = await actionUser("support.manage");
  const renewal = await db.renewal.findFirst({ where: { id: renewalId, managedSite: { is: siteScope(user) } }, select: { id: true } });
  if (!renewal) throw new ActionError("Die Verlängerung ist nicht vorhanden oder für Sie nicht freigeschaltet.");
  return { user, renewal };
}

export const completeRenewalAction = formAction(z.object({ renewalId: zId, renewedUntil: zOptionalDay, note: zOptionalText(600) }), async (data) => {
  const { user, renewal } = await renewalFor(data.renewalId);
  const result = await completeRenewal({ renewalId: renewal.id, renewedUntil: data.renewedUntil, note: data.note }, actor(user));
  return { message: result.already ? "Die Verlängerung war bereits erledigt." : result.nextId ? "Erledigt. Der nächste Termin ist eingetragen." : "Als erledigt vermerkt." };
});

export const removeRenewalAction = formAction(z.object({ renewalId: zId, reason: zText(300, "Bitte kurz begründen.") }), async (data) => {
  const { user, renewal } = await renewalFor(data.renewalId);
  await removeRenewal({ renewalId: renewal.id, reason: data.reason }, actor(user));
  return { message: "Termin entfernt." };
});
