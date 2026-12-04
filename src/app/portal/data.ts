import "server-only";
import { cache } from "react";
import { notFound } from "next/navigation";
import { pointTiming } from "@/components/portal/points";
import type { QueryView } from "@/components/portal/query-card";
import { portalOrderScope, requirePortalViewer, type PortalRights, type PortalViewer } from "@/lib/access";
import { clock, formatDay, today, toDay } from "@/lib/dates";
import { db } from "@/lib/db";
import { portalPoints, portalQueryHref, portalQueryScope } from "@/server/portal";
import { parseTemplate } from "@/server/template-types";

// Abfragen des Kundenportals. Jede Abfrage geht vom Betrachter aus und trägt
// `portalOrderScope(viewer)` – eine Auftrags-ID aus der Adresse allein öffnet nichts.

/** Betrachter dieser Anfrage (Kundenkontakt oder interne Vorschau), je Anfrage einmal ermittelt. */
export const getViewer = cache(async (): Promise<PortalViewer> => requirePortalViewer());

export const getAllPoints = cache(async () => portalPoints(await getViewer()));

export const getOrderPoints = cache(async (orderId: string) => portalPoints(await getViewer(), { orderId }));

export interface ContactPerson {
  name: string;
  title: string | null;
  email: string | null;
  phone: string | null;
}

const LEAD = { select: { name: true, title: true, email: true, phone: true } } as const;

/** Auftrag des Betrachters mit seinen Befugnissen – oder „nicht gefunden“. */
export const getOrder = cache(async (orderId: string) => {
  const viewer = await getViewer();
  const order = await db.order.findFirst({
    where: { id: orderId, ...portalOrderScope(viewer) },
    select: {
      id: true,
      number: true,
      title: true,
      status: true,
      kind: true,
      promisedOutcome: true,
      startDate: true,
      targetDate: true,
      completedAt: true,
      companyId: true,
      leadUser: LEAD,
      contacts: { where: { contactId: viewer.contactId, portalAccess: true }, select: { canProvideMaterial: true, canApprove: true, canApproveBudget: true, receivesInvoices: true, seesReports: true } },
    },
  });
  const link = order?.contacts[0];
  if (!order || !link) notFound();
  const rights: PortalRights = { canProvideMaterial: link.canProvideMaterial, canApprove: link.canApprove, canApproveBudget: link.canApproveBudget, receivesInvoices: link.receivesInvoices, seesReports: link.seesReports };
  return { ...order, rights, viewer };
});

export type PortalOrder = Awaited<ReturnType<typeof getOrder>>;

/** Aufträge des Betrachters mit dem jeweils nächsten sichtbaren Termin. */
export const getOrders = cache(async () => {
  const viewer = await getViewer();
  const now = new Date();
  return db.order.findMany({
    where: portalOrderScope(viewer),
    orderBy: [{ status: "asc" }, { createdAt: "desc" }],
    select: {
      id: true,
      number: true,
      title: true,
      status: true,
      completedAt: true,
      leadUser: LEAD,
      milestones: { where: { status: "PLANNED", customerVisible: true, plannedDate: { not: null } }, orderBy: { plannedDate: "asc" }, take: 1, select: { title: true, plannedDate: true } },
      meetings: { where: { status: "PLANNED", customerVisible: true, scheduledAt: { gte: now } }, orderBy: { scheduledAt: "asc" }, take: 1, select: { title: true, scheduledAt: true } },
    },
  });
});

/** Für den Kunden veröffentlichte Verlaufseinträge, neueste zuerst. */
export async function recentActivities(viewer: PortalViewer, opts: { orderId?: string; take: number; skip?: number }) {
  const where = { visibility: "CLIENT" as const, publishedAt: { not: null }, order: { ...portalOrderScope(viewer), ...(opts.orderId ? { id: opts.orderId } : {}) } };
  const [rows, total] = await Promise.all([
    db.activity.findMany({
      where,
      orderBy: [{ occurredAt: "desc" }, { id: "desc" }],
      take: opts.take,
      skip: opts.skip ?? 0,
      select: { id: true, type: true, title: true, body: true, occurredAt: true, orderId: true, authorUserId: true, authorContactId: true, authorLabel: true, linkUrl: true, linkLabel: true },
    }),
    db.activity.count({ where }),
  ]);
  return { rows, total };
}

/** Ansprechperson, wenn kein Auftrag sie vorgibt: Kundenbetreuung der Firma. */
export const getAccountManager = cache(async (): Promise<ContactPerson | null> => {
  const viewer = await getViewer();
  const company = await db.company.findUnique({ where: { id: viewer.companyId }, select: { accountManager: LEAD } });
  return company?.accountManager ?? null;
});

export interface PortalDate {
  key: string;
  kind: "MEETING" | "MILESTONE";
  orderId: string;
  title: string;
  /** Kalendertag (00:00 UTC). */
  day: Date;
  /** Uhrzeit eines Termins in der Agenturzeitzone, z. B. „10:00“. */
  time: string | null;
  durationMinutes: number | null;
  location: string | null;
  /** Ursprünglich geplanter Tag, wenn der Termin verschoben wurde. */
  baseline: Date | null;
}

/** Kommende Termine und geplante Meilensteine, die für den Kunden sichtbar sind – die nächsten zuerst. */
export async function upcomingDates(viewer: PortalViewer, opts: { orderId?: string; take?: number } = {}): Promise<PortalDate[]> {
  const order = { ...portalOrderScope(viewer), ...(opts.orderId ? { id: opts.orderId } : {}) };
  const now = new Date();
  const [meetings, milestones] = await Promise.all([
    db.meeting.findMany({ where: { order, customerVisible: true, status: "PLANNED", scheduledAt: { gte: now } }, orderBy: { scheduledAt: "asc" }, take: opts.take ?? 20, select: { id: true, orderId: true, title: true, scheduledAt: true, durationMinutes: true, location: true } }),
    db.milestone.findMany({ where: { order, customerVisible: true, status: "PLANNED", plannedDate: { not: null } }, orderBy: { plannedDate: "asc" }, take: opts.take ?? 20, select: { id: true, orderId: true, title: true, plannedDate: true, baselineDate: true } }),
  ]);
  const dates: PortalDate[] = [
    ...meetings.map((m) => ({ key: `t-${m.id}`, kind: "MEETING" as const, orderId: m.orderId!, title: m.title, day: toDay(m.scheduledAt), time: clock(m.scheduledAt), durationMinutes: m.durationMinutes, location: m.location, baseline: null })),
    ...milestones.map((m) => ({ key: `m-${m.id}`, kind: "MILESTONE" as const, orderId: m.orderId, title: m.title, day: m.plannedDate!, time: null, durationMinutes: null, location: null, baseline: m.baselineDate && m.baselineDate.getTime() !== m.plannedDate!.getTime() ? m.baselineDate : null })),
  ];
  dates.sort((a, b) => a.day.getTime() - b.day.getTime() || (a.time ?? "").localeCompare(b.time ?? ""));
  return opts.take ? dates.slice(0, opts.take) : dates;
}

export interface PortalQuery extends QueryView {
  createdAt: Date;
  briefingId: string | null;
  questionKey: string | null;
  materialRequestId: string | null;
  /** Der Betrachter darf diese Rückfrage beantworten. */
  canAnswer: boolean;
}

/**
 * Rückfragen eines Auftrags, die der Betrachter sehen darf: an ihn gerichtete und eigene immer,
 * die der Kolleginnen und Kollegen nur, wenn er im Auftrag selbst mitliefert. Offene zuerst.
 */
export async function orderQueries(order: PortalOrder, filter: { briefingId?: string; material?: boolean } = {}): Promise<PortalQuery[]> {
  const { viewer, rights } = order;
  const rows = await db.query.findMany({
    where: {
      orderId: order.id,
      ...portalQueryScope(viewer, rights),
      ...(filter.briefingId ? { briefingId: filter.briefingId, questionKey: { not: null } } : {}),
      ...(filter.material ? { materialRequestId: { not: null } } : {}),
    },
    orderBy: [{ status: "asc" }, { createdAt: "desc" }],
    take: 60,
  });
  if (rows.length === 0) return [];
  const [users, contacts] = await Promise.all([
    db.user.findMany({ where: { id: { in: rows.map((r) => r.fromUserId).filter((id): id is string => !!id) } }, select: { id: true, name: true } }),
    db.contact.findMany({ where: { companyId: viewer.companyId }, select: { id: true, firstName: true, lastName: true } }),
  ]);
  const userName = new Map(users.map((u) => [u.id, u.name]));
  const contactName = new Map(contacts.map((c) => [c.id, `${c.firstName} ${c.lastName}`]));
  const now = today();
  return rows.map((q) => {
    const fromAgency = q.fromContactId === null;
    const here = !q.briefingId && !q.materialRequestId;
    return {
      id: q.id,
      subject: q.subject,
      body: q.body,
      status: q.status,
      fromAgency,
      askedBy: fromAgency ? ((q.fromUserId && userName.get(q.fromUserId)) || "uns") : q.fromContactId === viewer.contactId ? "Ihnen" : (contactName.get(q.fromContactId!) ?? "Ihrem Unternehmen"),
      askedOn: formatDay(toDay(q.createdAt)),
      toName: q.toContactId && q.toContactId !== viewer.contactId ? (contactName.get(q.toContactId) ?? null) : null,
      due: q.dueDate ? pointTiming({ dueDate: q.dueDate, since: null, kind: "QUERY" }, now) : null,
      answer: q.answer,
      answeredBy: q.answeredByLabel,
      answeredOn: q.answeredAt ? formatDay(toDay(q.answeredAt)) : null,
      context: here || !q.contextLabel ? null : { label: q.contextLabel, href: q.materialRequestId && !q.briefingId ? `/portal/auftraege/${q.orderId}/material#material-${q.materialRequestId}` : portalQueryHref(q) },
      createdAt: q.createdAt,
      briefingId: q.briefingId,
      questionKey: q.questionKey,
      materialRequestId: q.materialRequestId,
      canAnswer: !viewer.preview && fromAgency && q.status === "OPEN" && (q.toContactId === viewer.contactId || rights.canProvideMaterial),
    };
  });
}

/** Kategorien, die der Dateiabruf Kunden nie ausliefert (Belege haben eigene, gesondert geprüfte Wege). */
const NOT_LISTED = ["INVOICE_PDF", "EINVOICE", "RECEIPT", "QUOTE_PDF", "EXPORT", "AGENCY_LOGO"];

/**
 * Dateien, die die Agentur für diesen Auftrag veröffentlicht hat. Unterlagen mit Preisen
 * (Auftragsbestätigung) erscheinen nur bei Kontakten, die über das Budget entscheiden oder
 * Rechnungen erhalten.
 */
export async function publishedFiles(order: PortalOrder) {
  const hidden = order.rights.canApproveBudget || order.rights.receivesInvoices ? NOT_LISTED : [...NOT_LISTED, "ORDER_CONFIRMATION"];
  return db.fileAsset.findMany({
    where: { orderId: order.id, order: portalOrderScope(order.viewer), visibility: "CLIENT", publishedAt: { not: null }, deletedAt: null, uploadedByContactId: null, category: { notIn: hidden } },
    orderBy: { publishedAt: "desc" },
    take: 40,
    select: { id: true, originalName: true, mimeType: true, sizeBytes: true, publishedAt: true, category: true },
  });
}

/** Was vereinbart ist: Leistungen mit ihren Ergebnissen – ohne Preise. */
export async function agreedScope(order: PortalOrder) {
  const rows = await db.orderItem.findMany({
    where: { orderId: order.id, order: portalOrderScope(order.viewer), status: { not: "CANCELLED" } },
    orderBy: { sortOrder: "asc" },
    select: {
      id: true,
      title: true,
      description: true,
      quantityMilli: true,
      unit: true,
      costKind: true,
      mediaPayer: true,
      billing: true,
      termMonths: true,
      includedRevisions: true,
      status: true,
      startDate: true,
      sourceChangeRequestId: true,
      deliverables: { orderBy: { sortOrder: "asc" }, select: { id: true, title: true, status: true, dueDate: true } },
      templateVersion: { select: { definition: true } },
    },
  });
  // Aus der Vorlage geht nur die für Kunden geschriebene Einleitung ins Portal.
  return rows.map(({ templateVersion, ...item }) => ({ ...item, intro: templateVersion ? parseTemplate(templateVersion.definition).portalIntro.trim() : "" }));
}

/** Hinweise der Vorlagen zur Freigabe – für eine Freigabe, deren Zugriff bereits geprüft ist. */
export async function approvalNotes(requestId: string): Promise<string[]> {
  const viewer = await requirePortalViewer();
  const items = await db.approvalItem.findMany({
    where: { approvalRequestId: requestId, approvalRequest: { order: portalOrderScope(viewer) } },
    select: { proofVersion: { select: { proof: { select: { orderItem: { select: { templateVersion: { select: { definition: true } } } } } } } } },
  });
  const notes = items.map((i) => { const v = i.proofVersion?.proof.orderItem?.templateVersion; return v ? parseTemplate(v.definition).approval.note.trim() : ""; });
  return [...new Set(notes.filter(Boolean))];
}

/** Erreichte Meilensteine, die der Kunde sehen darf – der jüngste zuerst. */
export async function reachedMilestones(order: PortalOrder) {
  return db.milestone.findMany({
    where: { orderId: order.id, order: portalOrderScope(order.viewer), status: "DONE", customerVisible: true },
    orderBy: [{ doneAt: "desc" }, { plannedDate: "desc" }],
    select: { id: true, title: true, doneAt: true, plannedDate: true },
  });
}
