import "server-only";
import type { Prisma, ServiceDomain, TimeKind } from "@/generated/prisma/client";
import { companyScope, orderScope, portalOrderScope, type PortalViewer } from "@/lib/access";
import { audit } from "@/lib/audit";
import { addDays, daysBetween, formatDay, isoDay, startOfMonth, today } from "@/lib/dates";
import { db, type Db } from "@/lib/db";
import { ActionError } from "@/lib/errors";
import { TICKET_CLASS, TICKET_PRIORITY, TICKET_STATUS, labelOf } from "@/lib/labels";
import { nextNumber } from "@/lib/numbering";
import type { SessionUser } from "@/lib/session";
import { ticketClass } from "@/lib/site-labels";
import { logActivity } from "@/server/activity";
import { createChangeRequest, withdrawChangeRequest } from "@/server/changes";
import { periodUsage, type PeriodUsage } from "@/server/contracts";
import { queueMail } from "@/server/mail";
import { notify, notifyMany, orderTeamIds } from "@/server/notify";
import { logTime, type TimeActor } from "@/server/time";

// Support und Pflege: Tickets mit Einordnung (Fehlerbehebung, enthaltene Wartung, kostenpflichtige
// Zusatzleistung), der Gesprächsverlauf eines Tickets, betreute Websites mit Wartungsterminen und
// Verlängerungen.
//
// Für den Gesprächsverlauf gibt es im Datenmodell keine eigene Tabelle. Notizen, Antworten und
// Zustandswechsel stehen deshalb als Verlaufseinträge (`Activity`) mit `meta.ticketId` – so
// erscheinen sie zugleich in der Akte von Auftrag und Kunde.
//
// Die Zugriffsprüfung auf Kunde und Auftrag ist Sache des Aufrufers (Aktion mit `ticketScope`
// bzw. die Portalfunktionen mit `portalTicketScope`).

export interface SupportActor {
  userId: string | null;
  contactId?: string | null;
  label: string;
}

const APP_URL = () => (process.env.APP_URL ?? "http://localhost:3000").replace(/\/$/, "");

export const TICKET_STATUSES = ["NEW", "IN_PROGRESS", "WAITING_CUSTOMER", "RESOLVED", "CLOSED"] as const;
export type TicketStatus = (typeof TICKET_STATUSES)[number];
export const TICKET_PRIORITIES = ["LOW", "NORMAL", "HIGH", "URGENT"] as const;
export const TICKET_CLASSES = ["BUG_FIX", "INCLUDED_MAINTENANCE", "PAID_EXTRA"] as const;
export type TicketClass = (typeof TICKET_CLASSES)[number];
const OPEN_STATUSES: string[] = ["NEW", "IN_PROGRESS", "WAITING_CUSTOMER"];

// ── Zugriff ────────────────────────────────────────────────────────────────

/** Tickets, die ein interner Benutzer sehen darf: über den Auftrag, ohne Auftrag über den Kunden. */
export function ticketScope(user: SessionUser): Prisma.TicketWhereInput {
  return {
    OR: [
      { orderId: { not: null }, order: { is: orderScope(user) } },
      { orderId: null, company: { is: companyScope(user) } },
    ],
  };
}

export function siteScope(user: SessionUser): Prisma.ManagedSiteWhereInput {
  return { company: { is: companyScope(user) } };
}

/** Tickets, die ein Kundenkontakt sieht: selbst gemeldete und die seiner freigeschalteten Aufträge. */
export function portalTicketScope(viewer: PortalViewer): Prisma.TicketWhereInput {
  return { companyId: viewer.companyId, OR: [{ reporterContactId: viewer.contactId }, { order: { is: portalOrderScope(viewer) } }] };
}

/** Betreute Websites, zu denen ein Kundenkontakt ein Anliegen melden kann. */
export function portalSiteScope(viewer: PortalViewer): Prisma.ManagedSiteWhereInput {
  return { companyId: viewer.companyId, OR: [{ contractId: null }, { contract: { is: { order: { is: portalOrderScope(viewer) } } } }] };
}

// ── Hilfen ─────────────────────────────────────────────────────────────────

/** Adresse aus einer Eingabe – nur http(s), ohne Schema wird https ergänzt. */
export function normalizeUrl(input: string | null | undefined): string | null {
  const raw = (input ?? "").trim();
  if (!raw) return null;
  if (raw.length > 500) throw new ActionError("Die Adresse ist zu lang.", { url: "Höchstens 500 Zeichen." });
  const candidate = /^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw.replace(/^\/+/, "")}`;
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    throw new ActionError("Bitte eine gültige Adresse angeben, zum Beispiel https://www.firma.example/kontakt.", { url: "Adresse nicht lesbar." });
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new ActionError("Bitte eine Adresse angeben, die mit http:// oder https:// beginnt.", { url: "Nur Webadressen." });
  if (!url.hostname.includes(".") && url.hostname !== "localhost") throw new ActionError("Bitte eine vollständige Adresse angeben, zum Beispiel www.firma.example/kontakt.", { url: "Adresse unvollständig." });
  return url.toString();
}

async function assertStaffUser(userId: string | null | undefined, field = "assigneeId"): Promise<string | null> {
  if (!userId) return null;
  const user = await db.user.findFirst({ where: { id: userId, active: true, role: { not: "CLIENT" } }, select: { id: true } });
  if (!user) throw new ActionError("Die zuständige Person wurde nicht gefunden.", { [field]: "Bitte neu wählen." });
  return user.id;
}

const ticketInclude = {
  company: { select: { id: true, name: true, number: true } },
  order: { select: { id: true, number: true, title: true, status: true } },
  managedSite: { select: { id: true, name: true, url: true, contractId: true, contract: { select: { id: true, number: true, title: true, status: true, orderId: true, orderItemId: true, includedMinutes: true } } } },
  reporterContact: { select: { id: true, firstName: true, lastName: true, email: true, archivedAt: true } },
} satisfies Prisma.TicketInclude;

export type TicketFull = Prisma.TicketGetPayload<{ include: typeof ticketInclude }>;

async function ticketOf(ticketId: string, client: Db = db): Promise<TicketFull> {
  const ticket = await client.ticket.findUnique({ where: { id: ticketId }, include: ticketInclude });
  if (!ticket) throw new ActionError("Das Ticket wurde nicht gefunden.");
  return ticket;
}

const ticketHref = (id: string) => `/support/${id}`;

async function threadEntry(
  ticket: { id: string; number: string; title: string; companyId: string; orderId: string | null },
  entry: { kind: "created" | "note" | "reply" | "customer" | "status" | "class" | "time"; type: "NOTE" | "STATUS" | "CUSTOMER_REQUEST" | "DECISION"; title: string; body?: string; clientVisible?: boolean; extra?: Record<string, unknown> },
  actor: SupportActor,
  client: Db = db,
) {
  return logActivity(
    {
      type: entry.type,
      title: entry.title,
      body: entry.body ?? "",
      companyId: ticket.companyId,
      orderId: ticket.orderId,
      authorUserId: actor.contactId ? null : actor.userId,
      authorContactId: actor.contactId ?? null,
      authorLabel: actor.label,
      clientVisible: entry.clientVisible ?? false,
      linkUrl: ticketHref(ticket.id),
      linkLabel: `Ticket ${ticket.number} öffnen`,
      meta: { ticketId: ticket.id, kind: entry.kind, ...(entry.extra ?? {}) },
    },
    client,
  );
}

export interface ThreadEntry {
  id: string;
  kind: string;
  title: string;
  body: string;
  at: Date;
  author: string | null;
  byCustomer: boolean;
  clientVisible: boolean;
}

/** Verlauf eines Tickets in zeitlicher Folge. Für das Portal nur, was dem Kunden bewusst gezeigt wurde. */
export async function ticketThread(ticket: { id: string; companyId: string }, options: { clientOnly?: boolean } = {}, client: Db = db): Promise<ThreadEntry[]> {
  const rows = await client.activity.findMany({
    where: { companyId: ticket.companyId, meta: { path: ["ticketId"], equals: ticket.id }, ...(options.clientOnly ? { visibility: "CLIENT" } : {}) },
    orderBy: [{ occurredAt: "asc" }, { id: "asc" }],
    select: { id: true, title: true, body: true, occurredAt: true, authorLabel: true, authorContactId: true, visibility: true, meta: true },
  });
  return rows.map((row) => ({
    id: row.id,
    kind: typeof (row.meta as { kind?: unknown } | null)?.kind === "string" ? ((row.meta as { kind: string }).kind) : "note",
    title: row.title,
    body: row.body,
    at: row.occurredAt,
    author: row.authorLabel,
    byCustomer: !!row.authorContactId,
    clientVisible: row.visibility === "CLIENT",
  }));
}

// ── Tickets anlegen und pflegen ────────────────────────────────────────────

export interface TicketInput {
  companyId: string;
  orderId?: string | null;
  managedSiteId?: string | null;
  title: string;
  description?: string | null;
  url?: string | null;
  screenshotFileId?: string | null;
  priority?: string | null;
  assigneeId?: string | null;
  reporterContactId?: string | null;
  reporterLabel?: string | null;
}

async function resolvePlace(companyId: string, orderId: string | null | undefined, managedSiteId: string | null | undefined) {
  let site: { id: string; name: string; contract: { orderId: string; responsibleUserId: string | null } | null } | null = null;
  if (managedSiteId) {
    site = await db.managedSite.findFirst({ where: { id: managedSiteId, companyId }, select: { id: true, name: true, contract: { select: { orderId: true, responsibleUserId: true } } } });
    if (!site) throw new ActionError("Die Website wurde nicht gefunden.", { managedSiteId: "Bitte neu wählen." });
  }
  // Ohne ausdrücklich genannten Auftrag gehört ein Ticket zur Betreuung der Website.
  const resolvedOrderId = orderId || site?.contract?.orderId || null;
  if (resolvedOrderId) {
    const order = await db.order.findFirst({ where: { id: resolvedOrderId, companyId }, select: { id: true } });
    if (!order) throw new ActionError("Der Auftrag gehört nicht zu diesem Kunden.", { orderId: "Bitte neu wählen." });
  }
  return { site, orderId: resolvedOrderId };
}

async function checkedScreenshot(fileId: string | null | undefined, companyId: string, byContactId: string | null): Promise<string | null> {
  if (!fileId) return null;
  const file = await db.fileAsset.findFirst({
    where: { id: fileId, deletedAt: null, OR: [{ companyId }, { order: { is: { companyId } } }], ...(byContactId ? { uploadedByContactId: byContactId } : {}) },
    select: { id: true, mimeType: true },
  });
  if (!file) throw new ActionError("Das Bildschirmfoto wurde nicht gefunden. Bitte laden Sie es erneut hoch.", { screenshotFileId: "Datei fehlt." });
  if (!file.mimeType.startsWith("image/") && file.mimeType !== "application/pdf") throw new ActionError("Als Bildschirmfoto bitte ein Bild oder ein PDF hochladen.", { screenshotFileId: "Kein Bild." });
  return file.id;
}

/** Legt ein Ticket an – intern oder (mit `reporterContactId` und Kontakt als Handelndem) aus dem Portal. */
export async function createTicket(input: TicketInput, actor: SupportActor) {
  const title = input.title.trim();
  if (!title) throw new ActionError("Bitte beschreiben Sie das Anliegen in einer Zeile.", { title: "Titel fehlt." });
  const company = await db.company.findUnique({ where: { id: input.companyId }, select: { id: true, name: true } });
  if (!company) throw new ActionError("Der Kunde wurde nicht gefunden.", { companyId: "Bitte neu wählen." });
  const priority = input.priority && (TICKET_PRIORITIES as readonly string[]).includes(input.priority) ? input.priority : "NORMAL";
  const { site, orderId } = await resolvePlace(company.id, input.orderId, input.managedSiteId);
  const url = normalizeUrl(input.url);
  const assigneeId = await assertStaffUser(input.assigneeId);
  let reporterContactId: string | null = null;
  let reporterLabel = input.reporterLabel?.trim() || null;
  if (input.reporterContactId) {
    const contact = await db.contact.findFirst({ where: { id: input.reporterContactId, companyId: company.id }, select: { id: true, firstName: true, lastName: true } });
    if (!contact) throw new ActionError("Der Kontakt gehört nicht zu diesem Kunden.", { reporterContactId: "Bitte neu wählen." });
    reporterContactId = contact.id;
    reporterLabel = `${contact.firstName} ${contact.lastName}`;
  }
  const screenshotFileId = await checkedScreenshot(input.screenshotFileId, company.id, actor.contactId ?? null);
  const description = (input.description ?? "").replace(/\r\n/g, "\n").trim();

  const ticket = await db.$transaction(async (tx) => {
    const number = await nextNumber(tx, "TICKET");
    const created = await tx.ticket.create({
      data: { number, companyId: company.id, orderId, managedSiteId: site?.id ?? null, title, description, url, screenshotFileId, priority, assigneeId, reporterContactId, reporterLabel: reporterLabel ?? (actor.contactId ? actor.label : null) },
    });
    if (screenshotFileId) {
      // Was der Kunde selbst mitschickt, sehen auch die anderen Kontakte seines Auftrags.
      await tx.fileAsset.update({ where: { id: screenshotFileId }, data: { category: "SCREENSHOT", companyId: company.id, ...(actor.contactId ? { visibility: "CLIENT", publishedAt: new Date() } : {}) } });
    }
    await threadEntry(
      created,
      { kind: "created", type: actor.contactId ? "CUSTOMER_REQUEST" : "NOTE", title: `Ticket ${number}: ${title}`, body: description.length > 400 ? `${description.slice(0, 400)} …` : description, clientVisible: !!actor.contactId },
      actor,
      tx,
    );
    await audit({ actorUserId: actor.contactId ? null : actor.userId, actorContactId: actor.contactId ?? null, actorLabel: actor.label, action: "ticket.created", entityType: "Ticket", entityId: created.id, summary: `Ticket ${number} „${title}“ angelegt`, after: { priority, url, managedSiteId: site?.id ?? null }, companyId: company.id, orderId }, tx);
    return created;
  });

  if (assigneeId && assigneeId !== actor.userId) {
    await notify({ userId: assigneeId, type: "ASSIGNMENT", title: `Ticket ${ticket.number} zugewiesen: ${title}`, body: company.name, link: ticketHref(ticket.id) });
  } else if (actor.contactId) {
    const team = orderId ? await orderTeamIds(orderId) : [];
    const fallback = team.length || site?.contract?.responsibleUserId ? [] : (await db.user.findMany({ where: { active: true, role: { in: ["OWNER", "PROJECT_LEAD"] } }, select: { id: true } })).map((u) => u.id);
    await notifyMany([site?.contract?.responsibleUserId, ...team, ...fallback], { type: "REPLY", title: `Neues Ticket ${ticket.number}: ${title}`, body: `${actor.label} · ${company.name}`, link: ticketHref(ticket.id), groupKey: `tickets-neu:${company.id}`, groupTitle: `{n} neue Tickets von ${company.name}` });
  }
  return ticket;
}

export interface TicketPatch {
  title?: string;
  description?: string;
  url?: string | null;
  priority?: string;
  assigneeId?: string | null;
  orderId?: string | null;
  managedSiteId?: string | null;
  reporterContactId?: string | null;
  screenshotFileId?: string | null;
}

/** Ändert Angaben eines Tickets. Eine neue Zuständigkeit benachrichtigt die Person. */
export async function updateTicket(input: { ticketId: string; patch: TicketPatch }, actor: SupportActor) {
  const ticket = await ticketOf(input.ticketId);
  const { patch } = input;
  const data: Prisma.TicketUncheckedUpdateInput = {};
  if (patch.title !== undefined) {
    const title = patch.title.trim();
    if (!title) throw new ActionError("Bitte einen Titel angeben.", { title: "Titel fehlt." });
    if (title !== ticket.title) data.title = title;
  }
  if (patch.description !== undefined && patch.description.trim() !== ticket.description) data.description = patch.description.replace(/\r\n/g, "\n").trim();
  if (patch.url !== undefined) {
    const url = normalizeUrl(patch.url);
    if (url !== ticket.url) data.url = url;
  }
  if (patch.priority !== undefined && patch.priority !== ticket.priority) {
    if (!(TICKET_PRIORITIES as readonly string[]).includes(patch.priority)) throw new ActionError("Diese Dringlichkeit gibt es nicht.", { priority: "Bitte neu wählen." });
    data.priority = patch.priority;
  }
  if (patch.assigneeId !== undefined && (patch.assigneeId || null) !== ticket.assigneeId) data.assigneeId = await assertStaffUser(patch.assigneeId);
  if (patch.orderId !== undefined || patch.managedSiteId !== undefined) {
    const siteId = patch.managedSiteId !== undefined ? patch.managedSiteId : ticket.managedSiteId;
    const wantedOrder = patch.orderId !== undefined ? patch.orderId : ticket.orderId;
    const place = await resolvePlace(ticket.companyId, wantedOrder, siteId);
    if ((place.site?.id ?? null) !== ticket.managedSiteId) data.managedSiteId = place.site?.id ?? null;
    if (place.orderId !== ticket.orderId) {
      if (ticket.changeRequestId) throw new ActionError("Zu diesem Ticket gibt es bereits einen Nachtrag im bisherigen Auftrag. Der Auftrag lässt sich deshalb nicht mehr ändern.", { orderId: "Nicht änderbar." });
      data.orderId = place.orderId;
    }
  }
  if (patch.reporterContactId !== undefined && (patch.reporterContactId || null) !== ticket.reporterContactId) {
    if (patch.reporterContactId) {
      const contact = await db.contact.findFirst({ where: { id: patch.reporterContactId, companyId: ticket.companyId }, select: { id: true, firstName: true, lastName: true } });
      if (!contact) throw new ActionError("Der Kontakt gehört nicht zu diesem Kunden.", { reporterContactId: "Bitte neu wählen." });
      data.reporterContactId = contact.id;
      data.reporterLabel = `${contact.firstName} ${contact.lastName}`;
    } else {
      data.reporterContactId = null;
    }
  }
  if (patch.screenshotFileId !== undefined && (patch.screenshotFileId || null) !== ticket.screenshotFileId) {
    data.screenshotFileId = await checkedScreenshot(patch.screenshotFileId, ticket.companyId, null);
    if (data.screenshotFileId) await db.fileAsset.update({ where: { id: data.screenshotFileId as string }, data: { category: "SCREENSHOT", companyId: ticket.companyId } });
  }
  const changed = Object.keys(data);
  if (changed.length === 0) return ticket;
  const updated = await db.ticket.update({ where: { id: ticket.id }, data });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "ticket.updated", entityType: "Ticket", entityId: ticket.id, summary: `Ticket ${ticket.number} geändert (${changed.join(", ")})`, before: Object.fromEntries(changed.map((k) => [k, (ticket as unknown as Record<string, unknown>)[k]])), after: data, companyId: ticket.companyId, orderId: updated.orderId });
  if (typeof data.assigneeId === "string" && data.assigneeId !== actor.userId) {
    await notify({ userId: data.assigneeId, type: "ASSIGNMENT", title: `Ticket ${ticket.number} zugewiesen: ${updated.title}`, body: ticket.company.name, link: ticketHref(ticket.id) });
  }
  return updated;
}

/**
 * Setzt den Zustand. „Gelöst“ und „Abgeschlossen“ brauchen eine kurze Lösung; ein Wiederöffnen
 * nimmt den Lösungszeitpunkt zurück. Der gleiche Zustand ein zweites Mal ändert nichts.
 */
export async function setTicketStatus(input: { ticketId: string; status: TicketStatus; resolution?: string | null }, actor: SupportActor) {
  const ticket = await ticketOf(input.ticketId);
  if (!(TICKET_STATUSES as readonly string[]).includes(input.status)) throw new ActionError("Diesen Zustand gibt es nicht.");
  const resolution = input.resolution === undefined || input.resolution === null ? ticket.resolution : input.resolution.trim() || null;
  const closing = input.status === "RESOLVED" || input.status === "CLOSED";
  if (ticket.status === input.status && (!closing || resolution === ticket.resolution)) return { ticket, changed: false };
  if (closing && !resolution) throw new ActionError(input.status === "RESOLVED" ? "Bitte halten Sie kurz fest, wie das Anliegen gelöst wurde." : "Bitte halten Sie kurz fest, warum das Ticket geschlossen wird.", { resolution: "Angabe fehlt." });
  const updated = await db.ticket.update({
    where: { id: ticket.id },
    data: { status: input.status, resolution, resolvedAt: closing ? (ticket.resolvedAt ?? new Date()) : null },
  });
  if (ticket.status !== input.status) {
    await threadEntry(ticket, { kind: "status", type: "STATUS", title: `Ticket ${ticket.number}: ${labelOf(TICKET_STATUS, input.status)}`, body: closing ? (resolution ?? "") : "", extra: { from: ticket.status, to: input.status } }, actor);
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "ticket.status", entityType: "Ticket", entityId: ticket.id, summary: `Ticket ${ticket.number}: ${labelOf(TICKET_STATUS, ticket.status)} → ${labelOf(TICKET_STATUS, input.status)}`, before: { status: ticket.status }, after: { status: input.status, resolution }, companyId: ticket.companyId, orderId: ticket.orderId });
  }
  return { ticket: updated, changed: true };
}

// ── Einordnung ─────────────────────────────────────────────────────────────

export interface QuotaContract {
  id: string;
  number: string;
  title: string;
  orderId: string;
  orderItemId: string;
  includedMinutes: number;
}

/**
 * Der Betreuungsvertrag, gegen dessen Kontingent ein Ticket läuft: der Vertrag der betreuten
 * Website, sonst der einzige laufende Vertrag mit Kontingent des Auftrags bzw. des Kunden.
 */
export async function quotaContract(ticket: { companyId: string; orderId: string | null; managedSite?: { contract: { id: string } | null } | null }, client: Db = db): Promise<QuotaContract | null> {
  const usable = { status: "ACTIVE", includedMinutes: { not: null }, orderItemId: { not: null } } as const;
  const select = { id: true, number: true, title: true, orderId: true, orderItemId: true, includedMinutes: true } as const;
  const shape = (c: { id: string; number: string; title: string; orderId: string; orderItemId: string | null; includedMinutes: number | null } | null | undefined): QuotaContract | null =>
    c && c.orderItemId && c.includedMinutes !== null ? { id: c.id, number: c.number, title: c.title, orderId: c.orderId, orderItemId: c.orderItemId, includedMinutes: c.includedMinutes } : null;
  if (ticket.managedSite?.contract) return shape(await client.contract.findFirst({ where: { id: ticket.managedSite.contract.id, ...usable }, select }));
  if (ticket.orderId) {
    const ofOrder = await client.contract.findMany({ where: { orderId: ticket.orderId, ...usable }, select, take: 2 });
    if (ofOrder.length === 1) return shape(ofOrder[0]);
    if (ofOrder.length > 1) return null;
  }
  const ofCompany = await client.contract.findMany({ where: { companyId: ticket.companyId, ...usable }, select, take: 2 });
  return ofCompany.length === 1 ? shape(ofCompany[0]) : null;
}

export interface TicketChange {
  id: string;
  number: string;
  title: string;
  status: string;
  orderId: string;
  /** Leistung, die mit der Bestätigung entstanden ist – erst darauf läuft abrechenbare Zeit. */
  orderItemId: string | null;
}

export async function ticketChange(changeRequestId: string | null, client: Db = db): Promise<TicketChange | null> {
  if (!changeRequestId) return null;
  const change = await client.changeRequest.findUnique({ where: { id: changeRequestId }, select: { id: true, number: true, title: true, status: true, orderId: true } });
  if (!change) return null;
  const item = change.status === "CONFIRMED" ? await client.orderItem.findUnique({ where: { sourceChangeRequestId: change.id }, select: { id: true } }) : null;
  return { ...change, orderItemId: item?.id ?? null };
}

/**
 * Ordnet ein Ticket ein.
 * – Fehlerbehebung: Zeit wird als Kulanz gebucht.
 * – Enthaltene Wartung: braucht einen laufenden Betreuungsvertrag mit Kontingent.
 * – Kostenpflichtige Zusatzleistung: legt im Auftrag genau einen Nachtrag (Entwurf) an. Ein
 *   zweiter Aufruf – auch gleichzeitig – liefert denselben Nachtrag.
 */
export async function classifyTicket(input: { ticketId: string; classification: TicketClass }, actor: SupportActor): Promise<{ changed: boolean; classification: TicketClass; change: TicketChange | null; changeCreated: boolean }> {
  if (!(TICKET_CLASSES as readonly string[]).includes(input.classification)) throw new ActionError("Diese Einordnung gibt es nicht.", { classification: "Bitte neu wählen." });
  const ticket = await ticketOf(input.ticketId);
  const before = ticketClass(ticket.classification);
  const orderId = ticket.orderId ?? ticket.managedSite?.contract?.orderId ?? null;

  if (input.classification === "PAID_EXTRA") {
    if (!orderId) throw new ActionError("Für eine kostenpflichtige Zusatzleistung braucht das Ticket einen Auftrag, in dem der Nachtrag entsteht. Bitte ordnen Sie das Ticket zuerst einem Auftrag zu.", { classification: "Auftrag fehlt." });
    const domainItem = await db.orderItem.findFirst({ where: { orderId, status: { not: "CANCELLED" }, domain: { in: ["WEBSITE", "CARE"] } }, orderBy: { sortOrder: "asc" }, select: { domain: true } });
    const domain: ServiceDomain | undefined = ticket.managedSite ? "WEBSITE" : domainItem?.domain;
    const result = await db.$transaction(
      async (tx) => {
        // Zeilensperre: Zwei gleichzeitige Einordnungen laufen nacheinander, die zweite findet den Nachtrag vor.
        await tx.$queryRaw`SELECT id FROM "Ticket" WHERE id = ${ticket.id} FOR UPDATE`;
        const current = await tx.ticket.findUnique({ where: { id: ticket.id }, select: { changeRequestId: true, classification: true } });
        if (!current) throw new ActionError("Das Ticket wurde nicht gefunden.");
        let changeId = current.changeRequestId;
        let created = false;
        if (changeId) {
          const linked = await tx.changeRequest.findUnique({ where: { id: changeId }, select: { status: true } });
          if (!linked || linked.status === "WITHDRAWN" || linked.status === "DECLINED") changeId = null;
        }
        if (!changeId) {
          // Ein früherer Versuch kann den Nachtrag angelegt, die Verknüpfung aber nicht mehr geschrieben haben.
          const orphan = await tx.changeRequest.findFirst({ where: { orderId, sourceType: "TICKET", sourceId: ticket.id, status: { in: ["DRAFT", "OFFERED", "CONFIRMED"] } }, orderBy: { createdAt: "asc" }, select: { id: true } });
          changeId = orphan?.id ?? null;
        }
        if (!changeId) {
          const reporter = ticket.reporterLabel ? ` von ${ticket.reporterLabel}` : "";
          const change = await createChangeRequest(
            {
              orderId,
              title: ticket.title,
              customerWish: `Aus Ticket ${ticket.number}${reporter} (${formatDay(ticket.createdAt)}).${ticket.description ? `\n\n${ticket.description}` : ""}${ticket.url ? `\n\nBetroffene Adresse: ${ticket.url}` : ""}`,
              ...(domain ? { domain } : {}),
              sourceType: "TICKET",
              sourceId: ticket.id,
            },
            { userId: actor.userId, label: actor.label },
          );
          changeId = change.id;
          created = true;
        }
        const changed = current.changeRequestId !== changeId || ticketClass(current.classification) !== "PAID_EXTRA";
        if (changed) await tx.ticket.update({ where: { id: ticket.id }, data: { classification: "PAID_EXTRA", changeRequestId: changeId, ...(ticket.orderId ? {} : { orderId }) } });
        return { changeId, created, changed };
      },
      { timeout: 15000 },
    );
    const change = await ticketChange(result.changeId);
    if (result.changed) {
      await threadEntry({ ...ticket, orderId }, { kind: "class", type: "STATUS", title: `Ticket ${ticket.number}: ${TICKET_CLASS.PAID_EXTRA}`, body: change ? `Nachtrag ${change.number} ${result.created ? "als Entwurf angelegt" : "verknüpft"}. Abrechenbar ist die Leistung erst nach der Bestätigung des Kunden.` : "", extra: { from: before, to: "PAID_EXTRA", changeRequestId: result.changeId } }, actor);
      await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "ticket.classified", entityType: "Ticket", entityId: ticket.id, summary: `Ticket ${ticket.number} als kostenpflichtige Zusatzleistung eingeordnet${change ? ` (Nachtrag ${change.number})` : ""}`, before: { classification: before }, after: { classification: "PAID_EXTRA", changeRequestId: result.changeId }, companyId: ticket.companyId, orderId });
      if (result.created && change) {
        await notifyMany((await orderTeamIds(orderId)).filter((id) => id !== actor.userId), { type: "SYSTEM", title: `Nachtrag ${change.number} aus Ticket ${ticket.number}`, body: `${ticket.title} · Preis und Angebot fehlen noch.`, link: `/auftraege/${orderId}/umfang#nachtrag-${change.id}` });
      }
    }
    return { changed: result.changed, classification: "PAID_EXTRA", change, changeCreated: result.created };
  }

  if (input.classification === "INCLUDED_MAINTENANCE") {
    const contract = await quotaContract(ticket);
    if (!contract) throw new ActionError("Für dieses Ticket läuft kein Betreuungsvertrag mit Zeitkontingent. Wählen Sie die betreute Website am Ticket – oder ordnen Sie es als Fehlerbehebung oder kostenpflichtige Zusatzleistung ein.", { classification: "Kein Vertrag mit Kontingent." });
  }
  if (before === input.classification && ticket.classification === input.classification) return { changed: false, classification: input.classification, change: null, changeCreated: false };

  // Weg von der Zusatzleistung: Ein noch nicht angebotener Nachtrag wird zurückgezogen, ein angebotener oder bestätigter bleibt bindend.
  if (ticket.changeRequestId) {
    const linked = await ticketChange(ticket.changeRequestId);
    if (linked && (linked.status === "OFFERED" || linked.status === "CONFIRMED")) {
      throw new ActionError(`Der Nachtrag ${linked.number} ist bereits ${linked.status === "OFFERED" ? "angeboten" : "bestätigt"}. Die Einordnung lässt sich erst ändern, wenn er im Auftrag zurückgezogen wurde.`, { classification: "Nachtrag ist bindend." });
    }
    if (linked && linked.status === "DRAFT") await withdrawChangeRequest(linked.id, { userId: actor.userId, label: actor.label });
  }
  await db.ticket.update({ where: { id: ticket.id }, data: { classification: input.classification, changeRequestId: null } });
  await threadEntry(ticket, { kind: "class", type: "STATUS", title: `Ticket ${ticket.number}: ${TICKET_CLASS[input.classification]}`, body: ticket.changeRequestId ? "Der zugehörige Nachtragsentwurf wurde zurückgezogen." : "", extra: { from: before, to: input.classification } }, actor);
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "ticket.classified", entityType: "Ticket", entityId: ticket.id, summary: `Ticket ${ticket.number} eingeordnet: ${TICKET_CLASS[input.classification]}`, before: { classification: before }, after: { classification: input.classification }, companyId: ticket.companyId, orderId: ticket.orderId });
  return { changed: true, classification: input.classification, change: null, changeCreated: false };
}

// ── Zeit ───────────────────────────────────────────────────────────────────

export interface TicketBooking {
  kind: TimeKind;
  /** Läuft gegen das Kontingent eines Vertragsmonats. */
  quota: boolean;
  orderId: string | null;
  orderItemId: string | null;
  /** Verständlicher Satz, wie die Zeit gebucht wird. */
  note: string;
}

/** Wie Zeit auf diesem Ticket gebucht wird – folgt aus der Einordnung. Wirft, wenn noch nichts gebucht werden kann. */
export async function ticketBooking(ticket: TicketFull, client: Db = db): Promise<TicketBooking> {
  const cls = ticketClass(ticket.classification);
  if (cls === "UNCLASSIFIED") throw new ActionError("Bitte ordnen Sie das Ticket zuerst ein: Fehlerbehebung, enthaltene Wartung oder kostenpflichtige Zusatzleistung. Davon hängt ab, wie die Zeit zählt.");
  if (cls === "BUG_FIX") return { kind: "GOODWILL", quota: false, orderId: null, orderItemId: null, note: "Fehlerbehebung: Die Zeit wird als Kulanz gebucht und belastet kein Kontingent." };
  if (cls === "INCLUDED_MAINTENANCE") {
    const contract = await quotaContract(ticket, client);
    if (!contract) throw new ActionError("Für dieses Ticket läuft kein Betreuungsvertrag mit Zeitkontingent mehr. Bitte ordnen Sie es neu ein.");
    return { kind: "BILLABLE", quota: true, orderId: contract.orderId, orderItemId: contract.orderItemId, note: `Enthaltene Wartung: Die Zeit läuft gegen das Kontingent von ${contract.number}.` };
  }
  const change = await ticketChange(ticket.changeRequestId, client);
  if (!change) throw new ActionError("Zu diesem Ticket fehlt der Nachtrag. Bitte ordnen Sie es erneut als kostenpflichtige Zusatzleistung ein.");
  if (change.status === "DECLINED" || change.status === "WITHDRAWN") throw new ActionError(`Der Nachtrag ${change.number} wurde ${change.status === "DECLINED" ? "abgelehnt" : "zurückgezogen"}. Bitte ordnen Sie das Ticket neu ein, bevor Sie Zeit buchen.`);
  if (change.status === "CONFIRMED" && change.orderItemId) return { kind: "BILLABLE", quota: false, orderId: change.orderId, orderItemId: change.orderItemId, note: `Nachtrag ${change.number} ist bestätigt: Die Zeit wird abrechenbar auf die Zusatzleistung gebucht.` };
  return { kind: "INTERNAL", quota: false, orderId: change.orderId, orderItemId: null, note: `Nachtrag ${change.number} ist noch nicht bestätigt: Die Zeit wird intern gebucht und ist nicht abrechenbar.` };
}

/**
 * Bucht Zeit auf ein Ticket. Die Art folgt aus der Einordnung: enthaltene Wartung läuft gegen
 * das Vertragskontingent, Fehlerbehebung ist Kulanz, eine Zusatzleistung ist erst nach der
 * Bestätigung des Nachtrags abrechenbar.
 */
export async function logTicketTime(input: { ticketId: string; userId: string; date: Date; minutes: number; description: string }, actor: TimeActor): Promise<{ entryId: string; booking: TicketBooking; usage: PeriodUsage | null }> {
  const ticket = await ticketOf(input.ticketId);
  if (ticket.status === "CLOSED") throw new ActionError("Das Ticket ist abgeschlossen. Öffnen Sie es wieder, um Zeit nachzutragen.");
  const booking = await ticketBooking(ticket);
  let entry = await logTime(
    { userId: input.userId, date: input.date, minutes: input.minutes, description: input.description, kind: booking.kind, activityType: "Support", ticketId: ticket.id, ...(booking.orderId ? { orderId: booking.orderId } : {}), ...(booking.orderItemId ? { orderItemId: booking.orderItemId } : {}) },
    actor,
  );
  if (ticketClass(ticket.classification) === "PAID_EXTRA" && !booking.orderItemId && (entry.orderItemId || entry.contractPeriodId)) {
    // Arbeit an einer Zusatzleistung gehört nicht in den Vertragsmonat der Betreuung – auch nicht als interne Zeit.
    entry = await db.timeEntry.update({ where: { id: entry.id }, data: { orderItemId: null, contractPeriodId: null } });
  }
  if (ticket.status === "NEW") await setTicketStatus({ ticketId: ticket.id, status: "IN_PROGRESS" }, { userId: actor.userId, label: actor.label });
  const usage = entry.contractPeriodId && booking.quota ? await periodUsage(db, entry.contractPeriodId, new Date()) : null;
  return { entryId: entry.id, booking, usage };
}

/** Stand des Kontingents im laufenden Vertragsmonat – `null`, wenn der Monat noch nicht angelegt ist. */
export async function currentQuota(contractId: string, now: Date = today(), client: Db = db): Promise<PeriodUsage | null> {
  const period = await client.contractPeriod.findUnique({ where: { contractId_periodStart: { contractId, periodStart: startOfMonth(now) } }, select: { id: true } });
  return period ? periodUsage(client, period.id, new Date()) : null;
}

// ── Gespräch ───────────────────────────────────────────────────────────────

/** Interne Notiz am Ticket. Der Kunde sieht sie nicht. */
export async function addTicketNote(input: { ticketId: string; body: string }, actor: SupportActor) {
  const ticket = await ticketOf(input.ticketId);
  const body = input.body.replace(/\r\n/g, "\n").trim();
  if (!body) throw new ActionError("Bitte eine Notiz eingeben.", { body: "Notiz fehlt." });
  return threadEntry(ticket, { kind: "note", type: "NOTE", title: `Notiz zu Ticket ${ticket.number}`, body }, actor);
}

/**
 * Antwort an den Kunden – eine bewusste Handlung: Sie wird im Portal sichtbar und geht per
 * E-Mail an die Person, die das Ticket gemeldet hat (sofern eine Adresse hinterlegt ist).
 */
export async function replyToCustomer(input: { ticketId: string; body: string; waitForCustomer?: boolean }, actor: SupportActor): Promise<{ entryId: string; mailedTo: string | null }> {
  const ticket = await ticketOf(input.ticketId);
  if (ticket.status === "CLOSED") throw new ActionError("Das Ticket ist abgeschlossen. Öffnen Sie es wieder, um dem Kunden zu antworten.");
  const body = input.body.replace(/\r\n/g, "\n").trim();
  if (!body) throw new ActionError("Bitte eine Antwort eingeben.", { body: "Antwort fehlt." });
  const entry = await threadEntry(ticket, { kind: "reply", type: "NOTE", title: `Antwort zu Ticket ${ticket.number}: ${ticket.title}`, body, clientVisible: true }, actor);
  let mailedTo: string | null = null;
  const contact = ticket.reporterContact;
  if (contact?.email && !contact.archivedAt) {
    await queueMail({
      to: contact.email,
      toName: `${contact.firstName} ${contact.lastName}`,
      subject: `Antwort zu Ihrem Anliegen ${ticket.number}: ${ticket.title}`,
      body: `Guten Tag ${contact.firstName} ${contact.lastName},\n\n${body}\n\nSie können im Kundenportal direkt antworten:\n${APP_URL()}/portal/support/${ticket.id}\n\n${actor.label}`,
      dedupeKey: `ticket.reply:${entry.id}`,
      relatedType: "Ticket",
      relatedId: ticket.id,
      companyId: ticket.companyId,
      orderId: ticket.orderId,
      createdById: actor.userId,
    });
    mailedTo = contact.email;
  }
  if (input.waitForCustomer && ticket.status !== "WAITING_CUSTOMER") await setTicketStatus({ ticketId: ticket.id, status: "WAITING_CUSTOMER" }, actor);
  else if (ticket.status === "NEW") await setTicketStatus({ ticketId: ticket.id, status: "IN_PROGRESS" }, actor);
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "ticket.replied", entityType: "Ticket", entityId: ticket.id, summary: `Antwort an den Kunden zu Ticket ${ticket.number}${mailedTo ? " (mit E-Mail)" : " (nur im Portal)"}`, companyId: ticket.companyId, orderId: ticket.orderId });
  return { entryId: entry.id, mailedTo };
}

// ── Portal ─────────────────────────────────────────────────────────────────

const HIDDEN = "Dieses Anliegen ist nicht vorhanden oder für Sie nicht freigeschaltet.";
const contactActor = (viewer: PortalViewer): SupportActor => ({ userId: null, contactId: viewer.contactId, label: viewer.name });

/** Ein Kundenkontakt meldet ein Anliegen. Auftrag und Website müssen für ihn sichtbar sein. */
export async function portalCreateTicket(viewer: PortalViewer, input: { title: string; description?: string | null; url?: string | null; screenshotFileId?: string | null; orderId?: string | null; managedSiteId?: string | null; urgent?: boolean }) {
  let orderId: string | null = null;
  if (input.orderId) {
    const order = await db.order.findFirst({ where: { id: input.orderId, ...portalOrderScope(viewer) }, select: { id: true } });
    if (!order) throw new ActionError("Dieser Auftrag ist nicht vorhanden oder für Sie nicht freigeschaltet.", { orderId: "Bitte neu wählen." });
    orderId = order.id;
  }
  let managedSiteId: string | null = null;
  if (input.managedSiteId) {
    const site = await db.managedSite.findFirst({ where: { id: input.managedSiteId, ...portalSiteScope(viewer) }, select: { id: true } });
    if (!site) throw new ActionError("Diese Website ist nicht vorhanden oder für Sie nicht freigeschaltet.", { managedSiteId: "Bitte neu wählen." });
    managedSiteId = site.id;
  }
  if (!(input.description ?? "").trim()) throw new ActionError("Bitte beschreiben Sie kurz, was nicht stimmt oder was Sie brauchen.", { description: "Beschreibung fehlt." });
  const recent = await db.ticket.count({ where: { reporterContactId: viewer.contactId, createdAt: { gte: new Date(Date.now() - 24 * 3600 * 1000) } } });
  if (recent >= 15) throw new ActionError("Sie haben in den letzten 24 Stunden bereits viele Anliegen gemeldet. Bitte ergänzen Sie ein bestehendes Anliegen oder rufen Sie uns an.");
  return createTicket(
    { companyId: viewer.companyId, orderId, managedSiteId, title: input.title, description: input.description, url: input.url, screenshotFileId: input.screenshotFileId, priority: input.urgent ? "HIGH" : "NORMAL", reporterContactId: viewer.contactId },
    contactActor(viewer),
  );
}

/** Der Kunde antwortet im Ticket. Wartete es auf ihn oder galt es als gelöst, ist es wieder in Arbeit. */
export async function portalReply(viewer: PortalViewer, input: { ticketId: string; body: string }) {
  const visible = await db.ticket.findFirst({ where: { id: input.ticketId, ...portalTicketScope(viewer) }, select: { id: true } });
  if (!visible) throw new ActionError(HIDDEN);
  const ticket = await ticketOf(visible.id);
  if (ticket.status === "CLOSED") throw new ActionError("Dieses Anliegen ist abgeschlossen. Bitte melden Sie ein neues Anliegen, wenn noch etwas offen ist.");
  const body = input.body.replace(/\r\n/g, "\n").trim();
  if (!body) throw new ActionError("Bitte eine Nachricht eingeben.", { body: "Nachricht fehlt." });
  if (body.length > 5000) throw new ActionError("Die Nachricht ist zu lang (höchstens 5.000 Zeichen).", { body: "Zu lang." });
  const actor = contactActor(viewer);
  const entry = await threadEntry(ticket, { kind: "customer", type: "NOTE", title: `Nachricht zu Ticket ${ticket.number}: ${ticket.title}`, body, clientVisible: true }, actor);
  const reopened = ticket.status === "RESOLVED";
  if (ticket.status === "WAITING_CUSTOMER" || reopened) {
    await db.ticket.update({ where: { id: ticket.id }, data: { status: "IN_PROGRESS", resolvedAt: null } });
    await threadEntry(ticket, { kind: "status", type: "STATUS", title: `Ticket ${ticket.number}: ${reopened ? "wieder geöffnet" : labelOf(TICKET_STATUS, "IN_PROGRESS")}`, body: reopened ? "Der Kunde hat nach der Lösung geantwortet." : "Der Kunde hat geantwortet.", extra: { from: ticket.status, to: "IN_PROGRESS" } }, { userId: null, label: "System" });
  }
  const team = ticket.assigneeId ? [ticket.assigneeId] : ticket.orderId ? await orderTeamIds(ticket.orderId) : [];
  await notifyMany(team, { type: "REPLY", title: `Antwort zu Ticket ${ticket.number}: ${ticket.title}`, body: `${viewer.name} · ${ticket.company.name}`, link: ticketHref(ticket.id), groupKey: `ticket:${ticket.id}`, groupTitle: `{n} Nachrichten zu Ticket ${ticket.number}` });
  return { entryId: entry.id, reopened };
}

/** Zeigt das Portal einen Bereich „Support“? Nur, wenn es für den Kontakt etwas zu melden oder zu lesen gibt. */
export async function portalHasSupport(viewer: PortalViewer): Promise<boolean> {
  const [sites, website, tickets] = await Promise.all([
    db.managedSite.count({ where: portalSiteScope(viewer) }),
    db.order.count({ where: { ...portalOrderScope(viewer), items: { some: { domain: { in: ["WEBSITE", "CARE"] }, status: { not: "CANCELLED" } } } } }),
    db.ticket.count({ where: portalTicketScope(viewer) }),
  ]);
  return sites + website + tickets > 0;
}

// ── Betreute Websites, Wartung, Verlängerungen ─────────────────────────────

export type RenewalStateKey = "OVERDUE" | "DUE" | "UPCOMING" | "DONE";

/** Zustand einer Verlängerung am Stichtag: erledigt, überfällig, fällig (im Erinnerungszeitraum) oder geplant. */
export function renewalState(renewal: { renewsOn: Date; remindDaysBefore: number; doneAt: Date | null }, now: Date): RenewalStateKey {
  if (renewal.doneAt) return "DONE";
  if (isoDay(renewal.renewsOn) < isoDay(now)) return "OVERDUE";
  return daysBetween(now, renewal.renewsOn) <= renewal.remindDaysBefore ? "DUE" : "UPCOMING";
}

export type MaintenanceStateKey = "OVERDUE" | "DUE" | "PLANNED" | "NONE";
const MAINTENANCE_LEAD_DAYS = 7;

export function maintenanceState(site: { nextMaintenanceAt: Date | null }, now: Date): MaintenanceStateKey {
  if (!site.nextMaintenanceAt) return "NONE";
  if (isoDay(site.nextMaintenanceAt) < isoDay(now)) return "OVERDUE";
  return daysBetween(now, site.nextMaintenanceAt) <= MAINTENANCE_LEAD_DAYS ? "DUE" : "PLANNED";
}

async function siteOf(siteId: string) {
  const site = await db.managedSite.findUnique({ where: { id: siteId }, include: { company: { select: { id: true, name: true } }, contract: { select: { id: true, orderId: true, number: true } } } });
  if (!site) throw new ActionError("Die Website wurde nicht gefunden.");
  return site;
}

export interface SiteInput {
  companyId: string;
  contractId?: string | null;
  name: string;
  url: string;
  cms?: string | null;
  hostingProvider?: string | null;
  maintenanceIntervalDays: number;
  nextMaintenanceAt?: Date | null;
  notes?: string | null;
}

/** Legt eine betreute Website an oder ändert sie. */
export async function saveManagedSite(input: SiteInput & { siteId?: string | null }, actor: SupportActor) {
  const name = input.name.trim();
  if (!name) throw new ActionError("Bitte die Website benennen.", { name: "Name fehlt." });
  const url = normalizeUrl(input.url);
  if (!url) throw new ActionError("Bitte die Adresse der Website angeben.", { url: "Adresse fehlt." });
  if (!Number.isInteger(input.maintenanceIntervalDays) || input.maintenanceIntervalDays < 1 || input.maintenanceIntervalDays > 730) throw new ActionError("Bitte einen Wartungsabstand zwischen 1 und 730 Tagen angeben.", { maintenanceIntervalDays: "1 bis 730 Tage." });
  const existing = input.siteId ? await siteOf(input.siteId) : null;
  const companyId = existing?.companyId ?? input.companyId;
  const company = await db.company.findUnique({ where: { id: companyId }, select: { id: true, name: true } });
  if (!company) throw new ActionError("Der Kunde wurde nicht gefunden.", { companyId: "Bitte neu wählen." });
  let contractId: string | null = null;
  if (input.contractId) {
    const contract = await db.contract.findFirst({ where: { id: input.contractId, companyId }, select: { id: true } });
    if (!contract) throw new ActionError("Der Vertrag gehört nicht zu diesem Kunden.", { contractId: "Bitte neu wählen." });
    contractId = contract.id;
  }
  const data = { name, url, cms: input.cms?.trim() ?? "", hostingProvider: input.hostingProvider?.trim() ?? "", maintenanceIntervalDays: input.maintenanceIntervalDays, nextMaintenanceAt: input.nextMaintenanceAt ?? null, notes: input.notes?.trim() ?? "", contractId };
  if (existing) {
    const updated = await db.managedSite.update({ where: { id: existing.id }, data });
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "site.updated", entityType: "ManagedSite", entityId: existing.id, summary: `Betreute Website „${name}“ geändert`, before: { name: existing.name, url: existing.url, maintenanceIntervalDays: existing.maintenanceIntervalDays, nextMaintenanceAt: existing.nextMaintenanceAt, contractId: existing.contractId }, after: data, companyId });
    return updated;
  }
  const created = await db.managedSite.create({ data: { companyId, ...data } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "site.created", entityType: "ManagedSite", entityId: created.id, summary: `Betreute Website „${name}“ für ${company.name} angelegt`, after: data, companyId });
  return created;
}

/**
 * Protokolliert eine durchgeführte Wartung: letzter Termin, nächster Termin im vereinbarten
 * Abstand, Eintrag im Verlauf. Derselbe Tag ein zweites Mal ändert nichts.
 */
export async function logMaintenance(input: { siteId: string; date: Date; note?: string | null }, actor: SupportActor): Promise<{ changed: boolean; nextMaintenanceAt: Date | null }> {
  const site = await siteOf(input.siteId);
  if (isoDay(input.date) > isoDay(today())) throw new ActionError("Eine Wartung lässt sich nicht für die Zukunft protokollieren.", { date: "Datum liegt in der Zukunft." });
  if (site.lastMaintenanceAt && isoDay(site.lastMaintenanceAt) === isoDay(input.date)) return { changed: false, nextMaintenanceAt: site.nextMaintenanceAt };
  if (site.lastMaintenanceAt && isoDay(site.lastMaintenanceAt) > isoDay(input.date)) throw new ActionError(`Es ist bereits eine spätere Wartung protokolliert (${formatDay(site.lastMaintenanceAt)}).`, { date: "Liegt vor der letzten Wartung." });
  const next = addDays(input.date, site.maintenanceIntervalDays);
  // Der Vergleich im WHERE verhindert, dass zwei gleichzeitige Aufrufe denselben Tag doppelt protokollieren.
  const result = await db.managedSite.updateMany({ where: { id: site.id, OR: [{ lastMaintenanceAt: null }, { lastMaintenanceAt: { lt: input.date } }] }, data: { lastMaintenanceAt: input.date, nextMaintenanceAt: next } });
  if (result.count === 0) return { changed: false, nextMaintenanceAt: site.nextMaintenanceAt };
  const note = input.note?.trim() ?? "";
  await logActivity({ type: "STATUS", title: `Wartung durchgeführt: ${site.name}`, body: `${formatDay(input.date)}${note ? ` · ${note}` : ""} · nächste Wartung ${formatDay(next)}`, companyId: site.companyId, orderId: site.contract?.orderId ?? null, authorUserId: actor.userId, authorLabel: actor.label, linkUrl: `/support/pflege#website-${site.id}`, linkLabel: "Pflege öffnen", meta: { managedSiteId: site.id, kind: "maintenance", date: isoDay(input.date), note } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "site.maintained", entityType: "ManagedSite", entityId: site.id, summary: `Wartung von „${site.name}“ am ${formatDay(input.date)} protokolliert`, before: { lastMaintenanceAt: site.lastMaintenanceAt, nextMaintenanceAt: site.nextMaintenanceAt }, after: { lastMaintenanceAt: input.date, nextMaintenanceAt: next, note }, companyId: site.companyId, orderId: site.contract?.orderId ?? null });
  return { changed: true, nextMaintenanceAt: next };
}

export interface MaintenanceLogEntry {
  id: string;
  date: string | null;
  note: string;
  by: string | null;
  at: Date;
}

/** Wartungsprotokoll je Website (neueste zuerst). */
export async function maintenanceLog(siteIds: string[], perSite = 5, client: Db = db): Promise<Map<string, MaintenanceLogEntry[]>> {
  const out = new Map<string, MaintenanceLogEntry[]>();
  if (siteIds.length === 0) return out;
  const rows = await client.activity.findMany({ where: { OR: siteIds.map((id) => ({ meta: { path: ["managedSiteId"], equals: id } })), AND: [{ meta: { path: ["kind"], equals: "maintenance" } }] }, orderBy: { occurredAt: "desc" }, take: Math.min(400, siteIds.length * perSite * 3), select: { id: true, occurredAt: true, authorLabel: true, meta: true } });
  for (const row of rows) {
    const meta = (row.meta ?? {}) as { managedSiteId?: string; date?: string; note?: string };
    if (!meta.managedSiteId) continue;
    const list = out.get(meta.managedSiteId) ?? [];
    if (list.length < perSite) list.push({ id: row.id, date: meta.date ?? null, note: meta.note ?? "", by: row.authorLabel, at: row.occurredAt });
    out.set(meta.managedSiteId, list);
  }
  return out;
}

export interface RenewalInput {
  managedSiteId: string;
  kind: string;
  name: string;
  provider?: string | null;
  renewsOn: Date;
  /** `undefined` lässt den gespeicherten Betrag unverändert (wer keine Finanzen sieht, ändert ihn nicht). */
  costCents?: number | null;
  payer: string;
  autoRenew: boolean;
  remindDaysBefore: number;
  notes?: string | null;
}

export const RENEWAL_PAYERS = ["Kunde", "Agentur"] as const;

/** Legt eine Verlängerung (Domain, Hosting, Lizenz, Zertifikat) an oder ändert sie. */
export async function saveRenewal(input: RenewalInput & { renewalId?: string | null }, actor: SupportActor) {
  const site = await siteOf(input.managedSiteId);
  const name = input.name.trim();
  if (!name) throw new ActionError("Bitte benennen, was sich verlängert – zum Beispiel die Domain.", { name: "Bezeichnung fehlt." });
  const kind = input.kind.trim() || "Sonstiges";
  if (!(RENEWAL_PAYERS as readonly string[]).includes(input.payer)) throw new ActionError("Bitte angeben, wer die Verlängerung bezahlt.", { payer: "Bitte wählen." });
  if (!Number.isInteger(input.remindDaysBefore) || input.remindDaysBefore < 0 || input.remindDaysBefore > 365) throw new ActionError("Die Erinnerung liegt zwischen 0 und 365 Tagen vor dem Termin.", { remindDaysBefore: "0 bis 365 Tage." });
  if (input.costCents !== undefined && input.costCents !== null && (!Number.isInteger(input.costCents) || input.costCents < 0)) throw new ActionError("Bitte einen gültigen Betrag angeben.", { costCents: "Betrag ungültig." });
  const data = { kind, name, provider: input.provider?.trim() ?? "", renewsOn: input.renewsOn, payer: input.payer, autoRenew: input.autoRenew, remindDaysBefore: input.remindDaysBefore, notes: input.notes?.trim() ?? "", ...(input.costCents !== undefined ? { costCents: input.costCents } : {}) };
  if (input.renewalId) {
    const existing = await db.renewal.findFirst({ where: { id: input.renewalId, managedSiteId: site.id } });
    if (!existing) throw new ActionError("Die Verlängerung wurde nicht gefunden.");
    if (existing.doneAt) throw new ActionError("Diese Verlängerung ist erledigt. Für den nächsten Zeitraum gibt es einen eigenen Eintrag.");
    const updated = await db.renewal.update({ where: { id: existing.id }, data });
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "renewal.updated", entityType: "Renewal", entityId: existing.id, summary: `Verlängerung „${name}“ (${site.name}) geändert`, before: { renewsOn: existing.renewsOn, payer: existing.payer, autoRenew: existing.autoRenew }, after: { renewsOn: input.renewsOn, payer: input.payer, autoRenew: input.autoRenew }, companyId: site.companyId });
    return updated;
  }
  const created = await db.renewal.create({ data: { managedSiteId: site.id, ...data } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "renewal.created", entityType: "Renewal", entityId: created.id, summary: `Verlängerung „${name}“ (${site.name}) zum ${formatDay(input.renewsOn)} angelegt`, companyId: site.companyId });
  return created;
}

/**
 * Hält eine Verlängerung als erledigt fest. Mit „verlängert bis“ entsteht – genau einmal – der
 * Eintrag für den nächsten Termin. Ein zweiter Aufruf ändert nichts.
 */
export async function completeRenewal(input: { renewalId: string; renewedUntil?: Date | null; note?: string | null }, actor: SupportActor): Promise<{ already: boolean; nextId: string | null }> {
  const result = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Renewal" WHERE id = ${input.renewalId} FOR UPDATE`;
    const renewal = await tx.renewal.findUnique({ where: { id: input.renewalId }, include: { managedSite: { select: { id: true, name: true, companyId: true, contract: { select: { orderId: true } } } } } });
    if (!renewal) throw new ActionError("Die Verlängerung wurde nicht gefunden.");
    if (renewal.doneAt) return { already: true, nextId: null as string | null, renewal };
    if (input.renewedUntil && isoDay(input.renewedUntil) <= isoDay(renewal.renewsOn)) throw new ActionError(`„Verlängert bis“ muss nach dem bisherigen Termin (${formatDay(renewal.renewsOn)}) liegen.`, { renewedUntil: "Liegt nicht nach dem Termin." });
    await tx.renewal.update({ where: { id: renewal.id }, data: { doneAt: new Date() } });
    let nextId: string | null = null;
    if (input.renewedUntil) {
      const twin = await tx.renewal.findFirst({ where: { managedSiteId: renewal.managedSiteId, kind: renewal.kind, name: renewal.name, renewsOn: input.renewedUntil, doneAt: null }, select: { id: true } });
      nextId = twin?.id ?? (await tx.renewal.create({ data: { managedSiteId: renewal.managedSiteId, kind: renewal.kind, name: renewal.name, provider: renewal.provider, renewsOn: input.renewedUntil, costCents: renewal.costCents, payer: renewal.payer, autoRenew: renewal.autoRenew, remindDaysBefore: renewal.remindDaysBefore, notes: renewal.notes } })).id;
    }
    const note = input.note?.trim() ?? "";
    await logActivity({ type: "STATUS", title: `Verlängert: ${renewal.name} (${renewal.managedSite.name})`, body: `${input.renewedUntil ? `Verlängert bis ${formatDay(input.renewedUntil)}` : "Erledigt, kein Folgetermin"}${note ? ` · ${note}` : ""}`, companyId: renewal.managedSite.companyId, orderId: renewal.managedSite.contract?.orderId ?? null, authorUserId: actor.userId, authorLabel: actor.label, linkUrl: `/support/pflege#website-${renewal.managedSite.id}`, linkLabel: "Pflege öffnen", meta: { managedSiteId: renewal.managedSite.id, renewalId: renewal.id, kind: "renewal" } }, tx);
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "renewal.completed", entityType: "Renewal", entityId: renewal.id, summary: `Verlängerung „${renewal.name}“ (${renewal.managedSite.name}) erledigt${input.renewedUntil ? `, verlängert bis ${formatDay(input.renewedUntil)}` : ""}`, after: { renewedUntil: input.renewedUntil ?? null, nextId }, companyId: renewal.managedSite.companyId }, tx);
    return { already: false, nextId, renewal };
  });
  return { already: result.already, nextId: result.nextId };
}

/** Entfernt eine offene Verlängerung (zum Beispiel, weil die Domain gekündigt wurde). */
export async function removeRenewal(input: { renewalId: string; reason: string }, actor: SupportActor) {
  const renewal = await db.renewal.findUnique({ where: { id: input.renewalId }, include: { managedSite: { select: { name: true, companyId: true } } } });
  if (!renewal) return { removed: false };
  if (renewal.doneAt) throw new ActionError("Erledigte Verlängerungen bleiben als Nachweis erhalten.");
  const reason = input.reason.trim();
  if (!reason) throw new ActionError("Bitte kurz begründen, warum der Termin entfällt.", { reason: "Begründung fehlt." });
  await db.renewal.delete({ where: { id: renewal.id } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "renewal.removed", entityType: "Renewal", entityId: renewal.id, summary: `Verlängerung „${renewal.name}“ (${renewal.managedSite.name}) entfernt: ${reason}`, before: { renewsOn: renewal.renewsOn, payer: renewal.payer }, companyId: renewal.managedSite.companyId });
  return { removed: true };
}

export interface Reminder {
  key: string;
  kind: "RENEWAL" | "MAINTENANCE";
  day: Date;
  state: "OVERDUE" | "DUE";
  title: string;
  siteId: string;
  siteName: string;
  companyId: string;
  companyName: string;
  detail: string;
}

/**
 * Erinnerungen nach Datum: Verlängerungen im Erinnerungszeitraum und fällige Wartungen. Dieselbe
 * Liste nutzt die Pflegeübersicht; eine Regel kann sie für Benachrichtigungen aufrufen.
 */
export async function supportReminders(where: Prisma.ManagedSiteWhereInput, now: Date = today(), client: Db = db): Promise<Reminder[]> {
  const sites = await client.managedSite.findMany({ where, select: { id: true, name: true, nextMaintenanceAt: true, maintenanceIntervalDays: true, company: { select: { id: true, name: true } }, renewals: { where: { doneAt: null }, select: { id: true, kind: true, name: true, renewsOn: true, remindDaysBefore: true, doneAt: true, payer: true, autoRenew: true } } } });
  const out: Reminder[] = [];
  for (const site of sites) {
    const base = { siteId: site.id, siteName: site.name, companyId: site.company.id, companyName: site.company.name };
    const m = maintenanceState(site, now);
    if ((m === "OVERDUE" || m === "DUE") && site.nextMaintenanceAt) out.push({ ...base, key: `wartung-${site.id}`, kind: "MAINTENANCE", day: site.nextMaintenanceAt, state: m, title: "Wartung", detail: `alle ${site.maintenanceIntervalDays} Tage` });
    for (const r of site.renewals) {
      const s = renewalState(r, now);
      if (s === "OVERDUE" || s === "DUE") out.push({ ...base, key: `verlaengerung-${r.id}`, kind: "RENEWAL", day: r.renewsOn, state: s, title: `${r.kind}: ${r.name}`, detail: `zahlt: ${r.payer}${r.autoRenew ? " · verlängert sich automatisch" : " · muss aktiv verlängert werden"}` });
    }
  }
  return out.sort((a, b) => isoDay(a.day).localeCompare(isoDay(b.day)) || a.companyName.localeCompare(b.companyName, "de"));
}

export { OPEN_STATUSES as TICKET_OPEN, labelOf as ticketLabel, TICKET_PRIORITY };

/** Ein Ticket mit Kunde, Auftrag, Website und Meldendem – begrenzt auf das, was der Filter zulässt. */
export async function loadTicket(where: Prisma.TicketWhereInput, client: Db = db): Promise<TicketFull | null> {
  return client.ticket.findFirst({ where, include: ticketInclude });
}
