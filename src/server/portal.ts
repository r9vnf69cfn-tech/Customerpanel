import "server-only";
import type { Prisma } from "@/generated/prisma/client";
import { portalOrderScope, portalQuoteScope, type PortalRights, type PortalViewer } from "@/lib/access";
import { audit, changedFields } from "@/lib/audit";
import { formatDay, isoDay, parseDay } from "@/lib/dates";
import { db } from "@/lib/db";
import { ActionError } from "@/lib/errors";
import { formatMoney, lineNet } from "@/lib/money";
import { logActivity } from "@/server/activity";
import { reevaluateBlockers } from "@/server/blockers";
import { contactMailPrefs, saveContactMailPrefs, type ContactMailPrefs } from "@/server/contact-prefs";
import { notifyMany, orderTeamIds } from "@/server/notify";
import {
  answerQuery,
  askQuery,
  briefingProgress,
  briefingSections,
  confirmAnswer,
  isAnswered,
  markMaterialUnavailable,
  receiveMaterial,
  saveAnswer,
  submitBriefing,
  updateAccess,
  type OnboardingActor,
} from "@/server/onboarding";
import type { MergedQuestion } from "@/server/orders";

// Kundenportal: Was ist für einen Kontakt offen – und was darf er tun?
//
// Jede Funktion nimmt den Betrachter entgegen und prüft selbst, ob der konkrete Datensatz zu
// einem Auftrag gehört, den dieser Kontakt im Portal sehen darf (`portalOrderScope`), und ob
// seine Befugnis in genau diesem Auftrag reicht. IDs aus dem Browser sind nie ein Nachweis.
// Die fachliche Arbeit erledigen dieselben Funktionen wie in der Agenturoberfläche.

const MISSING = "Dieser Eintrag ist nicht vorhanden oder für Sie nicht freigeschaltet.";
const PREVIEW = "In der Vorschau können keine Änderungen vorgenommen werden.";

/**
 * Passwörter gehören nicht ins Portal: Zugänge entstehen über Einladungen. Erkannt wird die
 * übliche Schreibweise „Passwort: …“ – wer nur über ein Passwort schreibt, wird nicht aufgehalten.
 */
const SECRET_PATTERN = /\b(pass(wor[dt]|phrase)?|kennwort|pwd?|pin)\b\s*[:=]\s*\S+/i;
export const NO_PASSWORDS = "Das sieht nach einem Passwort aus. Bitte senden Sie uns keine Passwörter – Zugänge richten wir über eine Einladung ein.";

export function looksLikePassword(text: string | null | undefined): boolean {
  return !!text && SECRET_PATTERN.test(text);
}

function actorOf(viewer: PortalViewer): OnboardingActor {
  if (viewer.preview) throw new ActionError(PREVIEW);
  return { userId: null, contactId: viewer.contactId, label: viewer.name };
}

export interface PortalOrderAccess {
  orderId: string;
  companyId: string;
  title: string;
  rights: PortalRights;
}

/** Auftrag und Befugnisse des Betrachters – null, wenn er den Auftrag im Portal nicht sehen darf. */
export async function portalOrderAccess(viewer: PortalViewer, orderId: string): Promise<PortalOrderAccess | null> {
  const link = await db.orderContact.findFirst({
    where: { contactId: viewer.contactId, portalAccess: true, order: { id: orderId, ...portalOrderScope(viewer) } },
    select: { canProvideMaterial: true, canApprove: true, canApproveBudget: true, receivesInvoices: true, seesReports: true, order: { select: { id: true, companyId: true, title: true } } },
  });
  if (!link) return null;
  return {
    orderId: link.order.id,
    companyId: link.order.companyId,
    title: link.order.title,
    rights: { canProvideMaterial: link.canProvideMaterial, canApprove: link.canApprove, canApproveBudget: link.canApproveBudget, receivesInvoices: link.receivesInvoices, seesReports: link.seesReports },
  };
}

async function requireAccess(viewer: PortalViewer, orderId: string): Promise<PortalOrderAccess> {
  const access = await portalOrderAccess(viewer, orderId);
  if (!access) throw new ActionError(MISSING);
  return access;
}

// ── Offene Punkte ──────────────────────────────────────────────────────────

export type PortalPointKind = "BRIEFING" | "MATERIAL" | "ACCESS" | "QUERY" | "APPROVAL" | "CHANGE" | "QUOTE" | "INVOICE" | "CONTENT" | "SUPPORT" | "BUDGET" | "PRICE";

export interface PortalPoint {
  key: string;
  kind: PortalPointKind;
  targetId: string;
  orderId: string | null;
  orderTitle: string | null;
  /** Die Handlung als kurzer Satz, z. B. „Logo neu hochladen“. */
  title: string;
  /** Was genau und warum – nur Angaben, die für den Kunden bestimmt sind. */
  detail: string | null;
  /** Beschriftung der Schaltfläche. */
  action: string;
  /** Direktes Ziel; null, wenn der Betrachter dort nichts tun kann. */
  href: string | null;
  /** Bis wann erbeten. */
  dueDate: Date | null;
  /** Seit wann offen. */
  since: Date | null;
  /** Frühester Termin, an dem Arbeit darauf wartet – bestimmt die Reihenfolge. */
  urgency: Date | null;
  /** Kundensichtbarer Termin, der davon abhängt. */
  holds: { title: string; date: Date | null } | null;
  /** Was nach der Handlung des Kunden geschieht. */
  after: string;
  /** Freiwillige Lieferung: hält nichts auf. */
  optional: boolean;
  /** Bei wem der Punkt liegt, wenn nicht beim Betrachter. */
  waitingFor: string | null;
}

export interface PortalPoints {
  /** Was dieser Kontakt selbst erledigen kann – das Dringendste zuerst. */
  mine: PortalPoint[];
  /** Was ausdrücklich bei Kolleginnen oder Kollegen liegt. */
  others: PortalPoint[];
}

interface Waiting {
  urgency: Date | null;
  holds: { title: string; date: Date | null } | null;
}

function earlier(a: Date | null, b: Date | null | undefined): Date | null {
  if (!b) return a;
  if (!a) return b;
  return b.getTime() < a.getTime() ? b : a;
}

function byUrgency(a: PortalPoint, b: PortalPoint): number {
  if (a.optional !== b.optional) return a.optional ? 1 : -1;
  const ua = a.urgency?.getTime() ?? Number.POSITIVE_INFINITY;
  const ub = b.urgency?.getTime() ?? Number.POSITIVE_INFINITY;
  if (ua !== ub) return ua - ub;
  const sa = a.since?.getTime() ?? Number.POSITIVE_INFINITY;
  const sb = b.since?.getTime() ?? Number.POSITIVE_INFINITY;
  if (sa !== sb) return sa - sb;
  return a.key.localeCompare(b.key);
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}

/**
 * Rückfragen, die ein Kontakt im Portal sehen darf: Rückfragen der Agentur an ihn und eigene Fragen
 * immer, die an oder von Kolleginnen und Kollegen nur, wenn er im Auftrag selbst mitliefert.
 * Rückfragen unter Mitarbeitenden der Agentur (`toUserId` ohne Kundenkontakt) gehören nie dazu.
 */
export function portalQueryScope(viewer: PortalViewer, rights: Pick<PortalRights, "canProvideMaterial">): Prisma.QueryWhereInput {
  return {
    order: portalOrderScope(viewer),
    OR: [
      { fromContactId: null, toUserId: null, ...(rights.canProvideMaterial ? {} : { toContactId: viewer.contactId }) },
      { fromContactId: rights.canProvideMaterial ? { not: null } : viewer.contactId },
    ],
  };
}

/** Wohin eine Rückfrage führt: genau zu dem Feld oder Material, auf das sie sich bezieht. */
export function portalQueryHref(query: { id: string; orderId: string; briefingId: string | null; questionKey: string | null; materialRequestId: string | null }): string {
  if (query.briefingId && query.questionKey) {
    const key = encodeURIComponent(query.questionKey);
    return `/portal/auftraege/${query.orderId}/briefing?frage=${key}#frage-${key}`;
  }
  if (query.materialRequestId) return `/portal/auftraege/${query.orderId}/material#rueckfrage-${query.id}`;
  return `/portal/auftraege/${query.orderId}#rueckfrage-${query.id}`;
}

/**
 * Alle offenen Punkte, an denen der Kunde am Zug ist – über alle Aufträge des Betrachters oder
 * für einen einzelnen. Der erste Eintrag von `mine` ist die nächste Handlung.
 *
 * Reihenfolge: zuerst, worauf Arbeit am frühesten wartet (erbetener Termin, blockierte Aufgabe,
 * blockierter Meilenstein); Punkte ohne Termin nach ihrem Alter; Freiwilliges zuletzt.
 */
export async function portalPoints(viewer: PortalViewer, opts: { orderId?: string } = {}): Promise<PortalPoints> {
  const links = await db.orderContact.findMany({
    where: { contactId: viewer.contactId, portalAccess: true, order: { ...portalOrderScope(viewer), ...(opts.orderId ? { id: opts.orderId } : {}) } },
    select: { orderId: true, canProvideMaterial: true, canApprove: true, canApproveBudget: true, receivesInvoices: true, order: { select: { title: true } } },
  });
  const orderIds = links.map((l) => l.orderId);
  const titles = new Map(links.map((l) => [l.orderId, l.order.title]));
  const mayDeliver = new Set(links.filter((l) => l.canProvideMaterial).map((l) => l.orderId));
  const mayApprove = new Set(links.filter((l) => l.canApprove).map((l) => l.orderId));
  const mayBudget = new Set(links.filter((l) => l.canApproveBudget).map((l) => l.orderId));
  const invoiceOrders = links.filter((l) => l.receivesInvoices).map((l) => l.orderId);

  const [team, colleagues, briefings, materials, grants, queries, approvals, changes, quotes, invoices, blockers] = await Promise.all([
    db.orderContact.findMany({ where: { orderId: { in: orderIds }, portalAccess: true, contact: { archivedAt: null } }, select: { orderId: true, contactId: true, canProvideMaterial: true, canApprove: true, canApproveBudget: true } }),
    db.contact.findMany({ where: { companyId: viewer.companyId }, select: { id: true, firstName: true, lastName: true } }),
    db.briefing.findMany({ where: { orderId: { in: orderIds }, status: { in: ["SENT", "IN_PROGRESS"] } }, include: { answers: { select: { questionKey: true, value: true, prefilled: true, confirmed: true } } } }),
    db.materialRequest.findMany({ where: { orderId: { in: orderIds }, status: { in: ["REQUESTED", "UNSUITABLE", "REPLACEMENT_REQUESTED"] } }, orderBy: { sortOrder: "asc" } }),
    db.accessGrant.findMany({ where: { orderId: { in: orderIds }, companyId: viewer.companyId, status: { in: ["REQUESTED", "PROBLEM"] } } }),
    // Nur Rückfragen der Agentur an den Kunden – Rückfragen unter Kolleginnen (toUserId) bleiben intern.
    db.query.findMany({ where: { orderId: { in: orderIds }, status: "OPEN", fromContactId: null, toUserId: null } }),
    db.approvalRequest.findMany({ where: { orderId: { in: orderIds }, status: "OPEN" }, include: { items: { select: { decision: true } } } }),
    db.changeRequest.findMany({ where: { orderId: { in: orderIds }, status: "OFFERED" } }),
    opts.orderId
      ? Promise.resolve([])
      : db.quote.findMany({ where: { ...portalQuoteScope(viewer), status: "SENT" }, select: { id: true, number: true, title: true, versions: { where: { status: "SENT" }, orderBy: { versionNo: "desc" }, take: 1, select: { validUntil: true, sentAt: true } } } }),
    db.invoice.findMany({
      where: { companyId: viewer.companyId, orderId: { in: invoiceOrders }, status: { in: ["ISSUED", "PARTIALLY_PAID"] }, type: { in: ["INVOICE", "PARTIAL", "FINAL"] }, publishedAt: { not: null } },
      select: { id: true, number: true, orderId: true, grossCents: true, paidCents: true, creditedCents: true, dueDate: true, publishedAt: true },
    }),
    db.blocker.findMany({
      where: { orderId: { in: orderIds }, resolvedAt: null },
      select: {
        materialRequestId: true,
        accessGrantId: true,
        queryId: true,
        approvalRequestId: true,
        briefingId: true,
        milestone: { select: { title: true, plannedDate: true, status: true, customerVisible: true } },
        task: { select: { status: true, dueDate: true, milestone: { select: { title: true, plannedDate: true, status: true, customerVisible: true } } } },
      },
    }),
  ]);

  // Worauf wartet Arbeit – und welcher sichtbare Termin hängt daran?
  const waiting = new Map<string, Waiting>();
  for (const b of blockers) {
    const cause = b.materialRequestId ? `MATERIAL:${b.materialRequestId}` : b.accessGrantId ? `ACCESS:${b.accessGrantId}` : b.queryId ? `QUERY:${b.queryId}` : b.approvalRequestId ? `APPROVAL:${b.approvalRequestId}` : b.briefingId ? `BRIEFING:${b.briefingId}` : null;
    if (!cause) continue;
    if (b.task && (b.task.status === "DONE" || b.task.status === "CANCELLED")) continue;
    if (b.milestone && b.milestone.status !== "PLANNED") continue;
    const milestone = b.milestone ?? (b.task?.milestone?.status === "PLANNED" ? b.task.milestone : null);
    const entry = waiting.get(cause) ?? { urgency: null, holds: null };
    entry.urgency = earlier(earlier(entry.urgency, b.task?.dueDate), milestone?.plannedDate);
    if (milestone?.customerVisible && (!entry.holds || (milestone.plannedDate && (!entry.holds.date || milestone.plannedDate.getTime() < entry.holds.date.getTime())))) {
      entry.holds = { title: milestone.title, date: milestone.plannedDate };
    }
    waiting.set(cause, entry);
  }

  const nameOf = new Map(colleagues.map((c) => [c.id, `${c.firstName} ${c.lastName}`]));
  const holders = (orderId: string, right: "canProvideMaterial" | "canApprove" | "canApproveBudget"): string | null => {
    const names = team.filter((t) => t.orderId === orderId && t[right] && t.contactId !== viewer.contactId).map((t) => nameOf.get(t.contactId)).filter((n): n is string => !!n);
    return names.length ? names.join(", ") : null;
  };

  const mine: PortalPoint[] = [];
  const others: PortalPoint[] = [];
  const add = (point: Omit<PortalPoint, "key" | "orderTitle" | "urgency" | "holds" | "optional"> & { optional?: boolean }, own: boolean) => {
    const key = `${point.kind}:${point.targetId}`;
    const wait = waiting.get(key);
    const full: PortalPoint = {
      ...point,
      key,
      orderTitle: point.orderId ? (titles.get(point.orderId) ?? null) : null,
      urgency: earlier(point.dueDate, wait?.urgency),
      holds: wait?.holds ?? null,
      optional: point.optional ?? false,
    };
    if (own) mine.push({ ...full, waitingFor: null });
    else if (full.waitingFor) others.push(full);
  };

  for (const b of briefings) {
    const progress = briefingProgress(briefingSections(b.definition), b.answers);
    const missing = progress.requiredOpen.length;
    const ready = missing === 0;
    add(
      {
        kind: "BRIEFING",
        targetId: b.id,
        orderId: b.orderId,
        title: ready ? "Briefing absenden" : b.status === "IN_PROGRESS" ? "Briefing fortsetzen" : "Briefing ausfüllen",
        detail: ready
          ? "Alle Pflichtangaben sind vollständig. Bitte prüfen Sie Ihre Angaben und senden Sie das Briefing ab."
          : `${progress.answered} von ${progress.total} Fragen beantwortet, ${missing} ${plural(missing, "Pflichtangabe fehlt", "Pflichtangaben fehlen")} noch.`,
        action: ready ? "Prüfen und absenden" : b.status === "IN_PROGRESS" ? "Weiter ausfüllen" : "Briefing öffnen",
        href: `/portal/auftraege/${b.orderId}/briefing`,
        dueDate: null,
        since: b.sentAt ?? b.createdAt,
        after: "Wir prüfen Ihre Angaben und melden uns, falls etwas unklar ist.",
        waitingFor: holders(b.orderId, "canProvideMaterial"),
      },
      mayDeliver.has(b.orderId),
    );
  }

  for (const m of materials) {
    const again = m.status !== "REQUESTED";
    const own = mayDeliver.has(m.orderId) && (!m.responsibleContactId || m.responsibleContactId === viewer.contactId);
    add(
      {
        kind: "MATERIAL",
        targetId: m.id,
        orderId: m.orderId,
        title: again ? `${m.title} neu hochladen` : `${m.title} hochladen`,
        detail: (again ? m.statusNote : null) || m.description || null,
        action: "Datei hochladen",
        href: `/portal/auftraege/${m.orderId}/material#material-${m.id}`,
        dueDate: m.neededBy,
        since: again ? (m.checkedAt ?? m.requestedAt) : m.requestedAt,
        after: "Wir prüfen die Datei und melden uns, falls etwas nicht passt.",
        optional: !m.required,
        waitingFor: m.responsibleContactId && m.responsibleContactId !== viewer.contactId ? (nameOf.get(m.responsibleContactId) ?? null) : holders(m.orderId, "canProvideMaterial"),
      },
      own,
    );
  }

  for (const g of grants) {
    if (!g.orderId) continue;
    const own = mayDeliver.has(g.orderId) && (!g.responsibleContactId || g.responsibleContactId === viewer.contactId);
    add(
      {
        kind: "ACCESS",
        targetId: g.id,
        orderId: g.orderId,
        title: g.status === "PROBLEM" ? `Zugang prüfen: ${g.label}` : /^zugang/i.test(g.label) ? `${g.label} einrichten` : `Zugang einrichten: ${g.label}`,
        detail: g.status === "PROBLEM" ? "Der Zugriff funktioniert derzeit nicht. Bitte prüfen Sie die Einladung." : "Wir brauchen eine Einladung auf unser Konto – kein Passwort.",
        action: "Anleitung öffnen",
        href: `/portal/auftraege/${g.orderId}/material#zugang-${g.id}`,
        dueDate: null,
        since: g.requestedAt ?? g.createdAt,
        after: "Wir nehmen die Einladung an und prüfen, ob der Zugriff funktioniert.",
        optional: !g.required,
        waitingFor: g.responsibleContactId && g.responsibleContactId !== viewer.contactId ? (nameOf.get(g.responsibleContactId) ?? null) : holders(g.orderId, "canProvideMaterial"),
      },
      own,
    );
  }

  for (const q of queries) {
    const addressed = q.toContactId === viewer.contactId;
    const own = addressed || (!q.toContactId && mayDeliver.has(q.orderId));
    // Rückfragen an Kolleginnen und Kollegen sieht nur, wer selbst am Auftrag mitliefert.
    if (!own && !mayDeliver.has(q.orderId)) continue;
    add(
      {
        kind: "QUERY",
        targetId: q.id,
        orderId: q.orderId,
        title: `Rückfrage beantworten: ${q.subject}`,
        detail: q.body || null,
        action: "Antwort schreiben",
        href: portalQueryHref(q),
        dueDate: q.dueDate,
        since: q.createdAt,
        after: "Mit Ihrer Antwort arbeiten wir an dieser Stelle weiter.",
        waitingFor: q.toContactId && !addressed ? (nameOf.get(q.toContactId) ?? null) : null,
      },
      own,
    );
  }

  for (const r of approvals) {
    const pending = r.items.filter((i) => i.decision === "PENDING").length;
    const own = mayApprove.has(r.orderId);
    add(
      {
        kind: "APPROVAL",
        targetId: r.id,
        orderId: r.orderId,
        title: `${r.items.length > 1 ? "Entwürfe" : "Entwurf"} prüfen: ${r.title}`,
        detail: r.items.length > 1 ? `${pending} von ${r.items.length} Ergebnissen warten auf Ihre Entscheidung.` : r.message || null,
        action: "Zur Freigabe",
        href: own ? `/portal/freigaben/${r.id}` : null,
        dueDate: r.dueDate,
        since: r.requestedAt ?? r.createdAt,
        after: "Freigegebenes setzen wir um. Änderungswünsche arbeiten wir ein und legen eine neue Version vor.",
        waitingFor: holders(r.orderId, "canApprove"),
      },
      own,
    );
  }

  for (const c of changes) {
    const own = mayBudget.has(c.orderId);
    add(
      {
        kind: "CHANGE",
        targetId: c.id,
        orderId: c.orderId,
        title: `Nachtrag prüfen: ${c.title}`,
        // Den Preis sieht nur, wer über das Budget entscheidet.
        detail: own ? `${c.number} · zusätzliche Leistung für ${formatMoney(lineNet({ quantityMilli: c.quantityMilli, unitPriceCents: c.unitPriceCents }))} netto.` : c.number,
        action: "Nachtrag ansehen",
        href: own ? `/portal/auftraege/${c.orderId}/nachtraege/${c.id}` : null,
        dueDate: null,
        since: c.offeredAt ?? c.createdAt,
        after: "Erst mit Ihrer Bestätigung wird der Nachtrag Teil des Auftrags und eingeplant.",
        waitingFor: holders(c.orderId, "canApproveBudget"),
      },
      own,
    );
  }

  for (const q of quotes) {
    const version = q.versions[0];
    add(
      {
        kind: "QUOTE",
        targetId: q.id,
        orderId: null,
        title: `Angebot prüfen: ${q.title}`,
        detail: q.number,
        action: "Angebot ansehen",
        href: `/portal/angebote/${q.id}`,
        dueDate: version?.validUntil ?? null,
        since: version?.sentAt ?? null,
        after: "Mit Ihrer Bestätigung entsteht der Auftrag. Danach erhalten Sie das Briefing.",
        waitingFor: null,
      },
      true,
    );
  }

  for (const i of invoices) {
    const open = i.grossCents - i.paidCents - i.creditedCents;
    if (open <= 0 || !i.orderId) continue;
    add(
      {
        kind: "INVOICE",
        targetId: i.id,
        orderId: i.orderId,
        title: `Rechnung ${i.number ?? ""} begleichen`.replace(/\s+/g, " "),
        detail: `Offen: ${formatMoney(open)}.`,
        action: "Rechnung ansehen",
        href: "/portal/rechnungen",
        dueDate: i.dueDate,
        since: i.publishedAt,
        after: "Nach dem Zahlungseingang ist die Rechnung hier als bezahlt vermerkt.",
        waitingFor: null,
      },
      true,
    );
  }

  // Inhalte je Unterseite, Rückfragen im Support, Zusatzbudget und Preisänderungen der Betreuung.
  const { extraBudgetRequests } = await import("@/server/contracts");
  const { portalTicketScope } = await import("@/server/support");
  const [sitePages, tickets, priceChanges, extra] = await Promise.all([
    db.sitePage.findMany({
      where: { orderItem: { orderId: { in: orderIds }, domain: "WEBSITE", status: { not: "CANCELLED" } }, acceptanceStatus: { not: "DROPPED" }, contentStatus: { in: ["REQUESTED", "PARTIAL", "REVISION"] } },
      select: { contentStatus: true, createdAt: true, orderItem: { select: { orderId: true } } },
    }),
    db.ticket.findMany({ where: { ...portalTicketScope(viewer), status: "WAITING_CUSTOMER", ...(opts.orderId ? { orderId: opts.orderId } : {}) }, select: { id: true, number: true, title: true, orderId: true, updatedAt: true } }),
    db.contractPriceChange.findMany({ where: { status: "PROPOSED", contract: { orderId: { in: orderIds }, status: { not: "DRAFT" } } }, select: { id: true, effectiveFrom: true, createdAt: true, contract: { select: { orderId: true, title: true } } } }),
    Promise.all(orderIds.map((orderId) => extraBudgetRequests(db, { orderId }))),
  ]);

  for (const orderId of orderIds) {
    const pages = sitePages.filter((p) => p.orderItem.orderId === orderId);
    if (pages.length === 0) continue;
    const revise = pages.filter((p) => p.contentStatus === "REVISION").length;
    const own = mayDeliver.has(orderId);
    add(
      {
        kind: "CONTENT",
        targetId: orderId,
        orderId,
        title: `Inhalte für ${pages.length} ${plural(pages.length, "Unterseite", "Unterseiten")} liefern`,
        detail: revise ? `${revise} ${plural(revise, "Unterseite hat", "Unterseiten haben")} eine Rückmeldung von uns.` : null,
        action: "Inhalte öffnen",
        href: own ? `/portal/auftraege/${orderId}/inhalte` : null,
        dueDate: null,
        since: pages.reduce<Date | null>((min, p) => earlier(min, p.createdAt), null),
        after: "Wir prüfen die Inhalte und bauen sie in die Seite ein.",
        waitingFor: holders(orderId, "canProvideMaterial"),
      },
      own,
    );
  }

  for (const t of tickets) {
    add(
      {
        kind: "SUPPORT",
        targetId: t.id,
        orderId: t.orderId && titles.has(t.orderId) ? t.orderId : null,
        title: `Rückfrage zu Ihrem Anliegen beantworten: ${t.title}`,
        detail: t.number,
        action: "Anliegen öffnen",
        href: `/portal/support/${t.id}`,
        dueDate: null,
        since: t.updatedAt,
        after: "Mit Ihrer Antwort arbeiten wir an dem Anliegen weiter.",
        waitingFor: null,
      },
      true,
    );
  }

  for (const r of extra.flat()) {
    if (r.status !== "OPEN" || !r.orderId) continue;
    const own = mayBudget.has(r.orderId);
    add(
      {
        kind: "BUDGET",
        targetId: r.id,
        orderId: r.orderId,
        title: "Über zusätzliche Stunden entscheiden",
        detail: r.reason || null,
        action: "Anfrage ansehen",
        href: own ? `/portal/auftraege/${r.orderId}/betreuung#anfrage-${r.id}` : null,
        dueDate: null,
        since: r.requestedAt,
        after: "Erst mit Ihrer Zustimmung leisten und berechnen wir die zusätzlichen Stunden.",
        waitingFor: holders(r.orderId, "canApproveBudget"),
      },
      own,
    );
  }

  for (const c of priceChanges) {
    const orderId = c.contract.orderId;
    if (!orderId) continue;
    const own = mayBudget.has(orderId);
    add(
      {
        kind: "PRICE",
        targetId: c.id,
        orderId,
        title: `Preisänderung prüfen: ${c.contract.title}`,
        detail: `Gilt ab ${formatDay(c.effectiveFrom)}.`,
        action: "Preisänderung ansehen",
        href: own ? `/portal/auftraege/${orderId}/betreuung#preis-${c.id}` : null,
        dueDate: c.effectiveFrom,
        since: c.createdAt,
        after: "Der neue Preis gilt erst, wenn Sie ihn bestätigt haben.",
        waitingFor: holders(orderId, "canApproveBudget"),
      },
      own,
    );
  }

  return { mine: mine.sort(byUrgency), others: others.sort(byUrgency) };
}

// ── Briefing ───────────────────────────────────────────────────────────────

/** Briefing eines sichtbaren Auftrags; Entwürfe der Agentur gehören nicht dazu. */
async function briefingFor(viewer: PortalViewer, briefingId: string) {
  const briefing = await db.briefing.findFirst({ where: { id: briefingId, status: { not: "DRAFT" }, order: portalOrderScope(viewer) } });
  if (!briefing) throw new ActionError(MISSING);
  const access = await requireAccess(viewer, briefing.orderId);
  return { briefing, access };
}

function questionOf(definition: unknown, questionKey: string): MergedQuestion {
  const question = briefingSections(definition)
    .flatMap((s) => s.questions)
    .find((q) => q.key === questionKey);
  if (!question) throw new ActionError("Diese Frage gehört nicht zum Briefing.");
  return question;
}

function invalid(question: MergedQuestion, message: string): ActionError {
  return new ActionError(message, { [question.key]: message });
}

function isEmpty(raw: unknown): boolean {
  return raw === null || raw === undefined || (typeof raw === "string" && raw.trim() === "") || (Array.isArray(raw) && raw.length === 0);
}

/** Bringt eine Antwort aus dem Browser in die gespeicherte Form ihrer Fragenart. Dateien prüft `ownFiles`. */
function normaliseAnswer(question: MergedQuestion, raw: unknown): unknown {
  if (isEmpty(raw)) return null;
  switch (question.type) {
    case "text":
    case "url":
    case "textarea": {
      if (typeof raw !== "string") throw invalid(question, "Bitte Text eingeben.");
      const max = question.type === "textarea" ? 5000 : 500;
      const text = raw.trim();
      if (text.length > max) throw invalid(question, `Höchstens ${max} Zeichen.`);
      if (looksLikePassword(text)) throw invalid(question, NO_PASSWORDS);
      return text;
    }
    case "number":
      if (typeof raw === "number" && Number.isFinite(raw)) return raw;
      if (typeof raw === "string" && raw.length <= 30) return raw.trim();
      throw invalid(question, "Bitte eine Zahl angeben.");
    case "date": {
      const date = typeof raw === "string" ? parseDay(raw) : null;
      if (!date) throw invalid(question, "Bitte ein Datum angeben, zum Beispiel 04.12.2026.");
      return isoDay(date);
    }
    case "yesno": {
      const value = raw === true ? "ja" : raw === false ? "nein" : String(raw).trim().toLowerCase();
      if (value !== "ja" && value !== "nein") throw invalid(question, "Bitte Ja oder Nein wählen.");
      return value;
    }
    case "select":
      if (typeof raw !== "string") throw invalid(question, "Bitte eine der Möglichkeiten wählen.");
      return raw;
    case "multiselect": {
      const list = (Array.isArray(raw) ? raw : [raw]).map(String);
      if (list.length > 50) throw invalid(question, "Zu viele Angaben.");
      return [...new Set(list)];
    }
    case "file":
      if (!Array.isArray(raw) || raw.some((id) => typeof id !== "string")) throw invalid(question, "Die Datei konnte nicht zugeordnet werden. Bitte laden Sie sie erneut hoch.");
      if (raw.length > 20) throw invalid(question, "Höchstens 20 Dateien je Frage.");
      return [...new Set(raw as string[])];
  }
}

function idList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : typeof value === "string" && value ? [value] : [];
}

/** Macht vom Kunden gelieferte Dateien für alle Kontakte des Auftrags sichtbar – es sind seine eigenen. */
async function showToCustomer(fileIds: string[], viewer: PortalViewer): Promise<void> {
  if (fileIds.length === 0) return;
  await db.fileAsset.updateMany({ where: { id: { in: fileIds }, uploadedByContactId: viewer.contactId, visibility: "INTERNAL" }, data: { visibility: "CLIENT", publishedAt: new Date() } });
}

/**
 * Speichert eine einzelne Briefingantwort des Kunden (automatisches Zwischenspeichern).
 * Eine hochgeladene Datei gilt sofort als geliefert: Gehört die Frage zu einer Materialanforderung
 * (gleiche fachliche Kennung), geht die Datei dort ein – sie wird nie zweimal verlangt.
 */
export async function portalSaveAnswer(viewer: PortalViewer, input: { briefingId: string; questionKey: string; value: unknown }): Promise<{ value: unknown; savedAt: Date }> {
  const actor = actorOf(viewer);
  const { briefing, access } = await briefingFor(viewer, input.briefingId);
  if (!access.rights.canProvideMaterial) throw new ActionError("Sie können dieses Briefing ansehen, aber nicht ausfüllen. Bitte wenden Sie sich an Ihre Ansprechperson bei uns.");
  if (briefing.status === "SUBMITTED" || briefing.status === "REVIEWED") throw new ActionError("Das Briefing ist bereits abgesendet. Für Änderungen schreiben Sie uns bitte kurz.");
  const question = questionOf(briefing.definition, input.questionKey);
  let value = normaliseAnswer(question, input.value);

  if (question.type !== "file") {
    const answer = await saveAnswer({ briefingId: briefing.id, questionKey: question.key, value }, actor);
    return { value: answer.value, savedAt: answer.updatedAt };
  }

  const previous = await db.briefingAnswer.findUnique({ where: { briefingId_questionKey: { briefingId: briefing.id, questionKey: question.key } }, select: { value: true } });
  const before = idList(previous?.value);
  const wanted = idList(value);
  // Zulässig sind eigene Uploads zu diesem Auftrag und Dateien, die schon in der Antwort standen.
  const files = await db.fileAsset.findMany({
    where: { id: { in: wanted }, deletedAt: null, OR: [{ orderId: briefing.orderId }, { orderId: null }], AND: [{ OR: [{ uploadedByContactId: viewer.contactId }, { id: { in: before } }] }] },
    select: { id: true, orderId: true, uploadedByContactId: true, materialRequestId: true },
  });
  const known = new Map(files.map((f) => [f.id, f]));
  const kept = wanted.filter((id) => known.has(id));
  if (wanted.length > 0 && kept.length === 0) throw invalid(question, "Die hochgeladene Datei wurde nicht gefunden. Bitte laden Sie sie erneut hoch.");
  value = kept.length ? kept : null;
  const added = kept.filter((id) => !before.includes(id));
  const removed = before.filter((id) => !kept.includes(id));

  await db.fileAsset.updateMany({ where: { id: { in: added }, orderId: null, uploadedByContactId: viewer.contactId }, data: { orderId: briefing.orderId, companyId: access.companyId } });
  await showToCustomer(added, viewer);
  const answer = await saveAnswer({ briefingId: briefing.id, questionKey: question.key, value }, actor);
  // Entfernte eigene Uploads, die noch nirgends eingegangen sind, verschwinden ganz.
  if (removed.length) await db.fileAsset.updateMany({ where: { id: { in: removed }, uploadedByContactId: viewer.contactId, materialRequestId: null, category: "BRIEFING" }, data: { deletedAt: new Date() } });

  // Eigene Uploads, die noch bei keiner Anforderung eingegangen sind, gehen jetzt dort ein.
  const fresh = kept.filter((id) => known.get(id)?.uploadedByContactId === viewer.contactId && !known.get(id)?.materialRequestId);
  if (fresh.length && question.factKey) {
    const material = await db.materialRequest.findFirst({ where: { orderId: briefing.orderId, factKey: question.factKey, status: { in: ["REQUESTED", "UNSUITABLE", "REPLACEMENT_REQUESTED", "RECEIVED", "NOT_AVAILABLE"] } } });
    // Ein Hinweis aus einer früheren Lieferung bleibt stehen, wenn nur eine weitere Datei dazukommt.
    if (material) await receiveMaterial({ materialRequestId: material.id, fileIds: fresh, note: material.status === "RECEIVED" ? material.statusNote : null }, actor);
  }
  return { value: answer.value, savedAt: answer.updatedAt };
}

/** Bestätigt eine aus einem früheren Auftrag übernommene Angabe unverändert. */
export async function portalConfirmAnswer(viewer: PortalViewer, input: { briefingId: string; questionKey: string }): Promise<void> {
  const actor = actorOf(viewer);
  const { briefing, access } = await briefingFor(viewer, input.briefingId);
  if (!access.rights.canProvideMaterial) throw new ActionError("Sie können dieses Briefing ansehen, aber nicht ausfüllen.");
  if (briefing.status === "SUBMITTED" || briefing.status === "REVIEWED") throw new ActionError("Das Briefing ist bereits abgesendet.");
  questionOf(briefing.definition, input.questionKey);
  await confirmAnswer({ briefingId: briefing.id, questionKey: input.questionKey }, actor);
  if (briefing.status === "SENT") await db.briefing.updateMany({ where: { id: briefing.id, status: "SENT" }, data: { status: "IN_PROGRESS" } });
}

/** Sendet das Briefing ab. Wiederholtes Absenden ändert nichts. */
export async function portalSubmitBriefing(viewer: PortalViewer, briefingId: string): Promise<{ orderId: string; already: boolean }> {
  const actor = actorOf(viewer);
  const { briefing, access } = await briefingFor(viewer, briefingId);
  if (!access.rights.canProvideMaterial) throw new ActionError("Sie können dieses Briefing ansehen, aber nicht absenden.");
  return submitBriefing(briefing.id, actor);
}

// ── Material ───────────────────────────────────────────────────────────────

async function materialFor(viewer: PortalViewer, materialRequestId: string) {
  const material = await db.materialRequest.findFirst({ where: { id: materialRequestId, order: portalOrderScope(viewer) } });
  if (!material) throw new ActionError(MISSING);
  const access = await requireAccess(viewer, material.orderId);
  if (!access.rights.canProvideMaterial) throw new ActionError("Für diesen Auftrag liefern andere Kontakte Ihres Unternehmens das Material.");
  return { material, access };
}

/**
 * Der Kunde liefert Dateien zu einer Materialanforderung. Angenommen werden nur eigene Uploads.
 * Gehört zum offenen Briefing eine Dateifrage mit derselben fachlichen Kennung, gilt sie damit
 * als beantwortet.
 */
export async function portalDeliverMaterial(viewer: PortalViewer, input: { materialRequestId: string; fileIds: string[]; note?: string | null }): Promise<{ files: number }> {
  const actor = actorOf(viewer);
  const { material, access } = await materialFor(viewer, input.materialRequestId);
  if (material.status === "CHECKED") throw new ActionError("Dieses Material ist bereits geprüft. Wenn Sie eine neue Fassung haben, schreiben Sie uns bitte kurz.");
  const files = await db.fileAsset.findMany({
    where: { id: { in: input.fileIds }, deletedAt: null, uploadedByContactId: viewer.contactId, OR: [{ orderId: material.orderId }, { orderId: null }], AND: [{ OR: [{ materialRequestId: null }, { materialRequestId: material.id }] }] },
    select: { id: true, materialRequestId: true },
  });
  if (files.length === 0) throw new ActionError("Die hochgeladene Datei wurde nicht gefunden. Bitte laden Sie sie erneut hoch.", { files: "Bitte laden Sie mindestens eine Datei hoch." });
  // Wiederholung derselben Lieferung (doppeltes Absenden) ändert nichts.
  if (material.status === "RECEIVED" && files.every((f) => f.materialRequestId === material.id)) return { files: files.length };
  if (looksLikePassword(input.note)) throw new ActionError(NO_PASSWORDS, { note: NO_PASSWORDS });
  const fileIds = files.map((f) => f.id);
  await showToCustomer(fileIds, viewer);
  await receiveMaterial({ materialRequestId: material.id, fileIds, note: input.note?.trim() || (material.status === "RECEIVED" ? material.statusNote : null) }, actor);

  if (material.factKey) {
    const briefings = await db.briefing.findMany({ where: { orderId: access.orderId, status: { in: ["SENT", "IN_PROGRESS"] } }, include: { answers: { select: { questionKey: true, value: true } } } });
    for (const briefing of briefings) {
      const question = briefingSections(briefing.definition)
        .flatMap((s) => s.questions)
        .find((q) => q.type === "file" && q.factKey === material.factKey);
      if (!question) continue;
      const current = idList(briefing.answers.find((a) => a.questionKey === question.key)?.value);
      await saveAnswer({ briefingId: briefing.id, questionKey: question.key, value: [...new Set([...current, ...fileIds])] }, actor);
    }
  }
  return { files: fileIds.length };
}

/** Der Kunde teilt mit, dass es das Material nicht gibt. */
export async function portalMaterialUnavailable(viewer: PortalViewer, input: { materialRequestId: string; note: string }): Promise<void> {
  const actor = actorOf(viewer);
  const { material } = await materialFor(viewer, input.materialRequestId);
  if (material.status === "NOT_AVAILABLE") return;
  if (material.status === "RECEIVED" || material.status === "CHECKED") throw new ActionError("Zu dieser Anforderung liegt bereits Material vor.");
  const note = input.note.trim();
  if (note.length < 3) throw new ActionError("Bitte schreiben Sie kurz, warum das Material nicht vorliegt.", { note: "Bitte kurz begründen." });
  if (looksLikePassword(note)) throw new ActionError(NO_PASSWORDS, { note: NO_PASSWORDS });
  await markMaterialUnavailable({ materialRequestId: material.id, note }, actor);
}

// ── Zugänge ────────────────────────────────────────────────────────────────

/**
 * Der Kunde meldet, dass er die Einladung für einen Zugang verschickt hat. Gespeichert wird nur
 * dieser Stand und – wenn angegeben – die Kennung des Kontos, nie ein Passwort.
 */
export async function portalAccessInvited(viewer: PortalViewer, input: { accessGrantId: string; externalId?: string | null; note?: string | null }): Promise<void> {
  const actor = actorOf(viewer);
  const grant = await db.accessGrant.findFirst({ where: { id: input.accessGrantId, companyId: viewer.companyId, order: portalOrderScope(viewer) } });
  if (!grant || !grant.orderId) throw new ActionError(MISSING);
  const access = await requireAccess(viewer, grant.orderId);
  if (!access.rights.canProvideMaterial) throw new ActionError("Für diesen Auftrag richten andere Kontakte Ihres Unternehmens die Zugänge ein.");
  if (grant.status === "INVITED") return;
  if (grant.status !== "REQUESTED" && grant.status !== "PROBLEM") throw new ActionError("Für diesen Zugang ist im Moment nichts zu tun.");
  const externalId = input.externalId?.trim() || null;
  const note = input.note?.trim() || null;
  if (looksLikePassword(note)) throw new ActionError(NO_PASSWORDS, { note: NO_PASSWORDS });
  if (looksLikePassword(externalId)) throw new ActionError(NO_PASSWORDS, { externalId: NO_PASSWORDS });
  await updateAccess({ accessGrantId: grant.id, status: "INVITED", ...(externalId ? { externalId } : {}) }, actor);
  const link = `/auftraege/${grant.orderId}/material#zugang-${grant.id}`;
  await logActivity({ type: "STATUS", title: `Einladung verschickt: ${grant.label}`, body: note ?? "", orderId: grant.orderId, authorContactId: viewer.contactId, authorLabel: viewer.name, clientVisible: true, linkUrl: link, linkLabel: "Zugang prüfen" });
  await notifyMany(await orderTeamIds(grant.orderId), { type: "REPLY", title: `Einladung verschickt: ${grant.label}`, body: `${viewer.name} hat die Einladung verschickt. Bitte annehmen und den Zugriff prüfen.${note ? ` Hinweis: ${note}` : ""}`, link });
}

// ── Rückfragen ─────────────────────────────────────────────────────────────

/**
 * Beantwortet eine Rückfrage der Agentur. Antworten darf, an wen sie gerichtet ist, und wer im
 * Auftrag Material liefern darf. Bei Bezug zu einer Briefingfrage kann die Angabe dort gleich
 * berichtigt werden.
 */
export async function portalAnswerQuery(viewer: PortalViewer, input: { queryId: string; answer: string; newValue?: unknown }): Promise<void> {
  const actor = actorOf(viewer);
  // Nur Rückfragen der Agentur an den Kunden; interne Rückfragen unter Kolleginnen gibt es im Portal nicht.
  const query = await db.query.findFirst({ where: { id: input.queryId, fromContactId: null, toUserId: null, order: portalOrderScope(viewer) } });
  if (!query) throw new ActionError(MISSING);
  const access = await requireAccess(viewer, query.orderId);
  if (query.toContactId !== viewer.contactId && !access.rights.canProvideMaterial) throw new ActionError("Diese Rückfrage ist an eine Kollegin oder einen Kollegen gerichtet.");
  if (query.status !== "OPEN") throw new ActionError("Diese Rückfrage ist bereits beantwortet.");
  const answer = input.answer.trim();
  if (!answer) throw new ActionError("Bitte schreiben Sie eine Antwort.", { answer: "Bitte ausfüllen." });
  if (looksLikePassword(answer)) throw new ActionError(NO_PASSWORDS, { answer: NO_PASSWORDS });
  let newValue: unknown = undefined;
  if (input.newValue !== undefined && query.briefingId && query.questionKey) {
    const briefing = await db.briefing.findFirst({ where: { id: query.briefingId, orderId: query.orderId } });
    const question = briefing ? questionOf(briefing.definition, query.questionKey) : null;
    // Dateien gehen über die Dateifrage selbst ein, nicht über die Antwort auf die Rückfrage.
    if (question && question.type !== "file") {
      const value = normaliseAnswer(question, input.newValue);
      if (question.type === "number" && typeof value === "string") {
        const parsed = Number(value.replace(/\./g, "").replace(",", "."));
        if (!Number.isFinite(parsed)) throw invalid(question, "Bitte eine Zahl angeben.");
        newValue = parsed;
      } else if (question.type === "url" && typeof value === "string" && !/^https?:\/\/\S+\.\S+/.test(value)) {
        throw invalid(question, "Adresse mit https:// angeben.");
      } else if ((question.type === "select" || question.type === "multiselect") && question.options && idList(value).some((v) => !question.options!.includes(v))) {
        throw invalid(question, "Diese Auswahl steht nicht zur Verfügung.");
      } else if (isAnswered(value)) {
        newValue = value;
      }
    }
  }
  await answerQuery({ queryId: query.id, answer, ...(newValue !== undefined ? { newValue } : {}) }, actor);
  // Unabhängig vom Regelwerk: Was auf diese Antwort gewartet hat, kann weitergehen.
  await reevaluateBlockers(db, query.orderId);
}

/** Der Kunde stellt eine Frage zum Auftrag; sie geht an die Projektleitung. */
export async function portalAskQuestion(viewer: PortalViewer, input: { orderId: string; subject: string; body: string }): Promise<{ queryId: string }> {
  const actor = actorOf(viewer);
  const access = await requireAccess(viewer, input.orderId);
  const subject = input.subject.trim();
  const body = input.body.trim();
  if (!subject) throw new ActionError("Bitte geben Sie Ihrer Frage einen kurzen Betreff.", { subject: "Bitte ausfüllen." });
  if (!body) throw new ActionError("Bitte beschreiben Sie Ihre Frage.", { body: "Bitte ausfüllen." });
  if (looksLikePassword(body)) throw new ActionError(NO_PASSWORDS, { body: NO_PASSWORDS });
  const query = await askQuery({ orderId: access.orderId, subject, body }, actor);
  await logActivity({ type: "NOTE", title: `Frage gestellt: ${subject}`, body, orderId: access.orderId, authorContactId: viewer.contactId, authorLabel: viewer.name, clientVisible: true, linkUrl: `/auftraege/${access.orderId}/material#rueckfrage-${query.id}`, linkLabel: "Frage ansehen" });
  return { queryId: query.id };
}

// ── Konto ──────────────────────────────────────────────────────────────────

export interface PortalProfile {
  firstName: string;
  lastName: string;
  position: string | null;
  phone: string | null;
  mobile: string | null;
  email: string | null;
  company: string;
}

/** Angaben des eigenen Kontakts – immer der Kontakt aus der Sitzung, nie eine Kennung aus dem Browser. */
export async function portalProfile(viewer: PortalViewer): Promise<PortalProfile | null> {
  const contact = await db.contact.findFirst({
    where: { id: viewer.contactId, companyId: viewer.companyId },
    select: { firstName: true, lastName: true, position: true, phone: true, mobile: true, email: true, company: { select: { name: true } } },
  });
  if (!contact) return null;
  return { firstName: contact.firstName, lastName: contact.lastName, position: contact.position, phone: contact.phone, mobile: contact.mobile, email: contact.email, company: contact.company.name };
}

/**
 * Der Kontakt ändert seine eigenen Angaben. Die E-Mail-Adresse ist die Anmeldung und bleibt der
 * Agentur vorbehalten. Der Name im Portalkonto folgt dem Namen des Kontakts.
 */
export async function portalUpdateProfile(viewer: PortalViewer, input: { firstName: string; lastName: string; position?: string | null; phone?: string | null; mobile?: string | null }): Promise<{ name: string; changed: boolean }> {
  actorOf(viewer);
  const contact = await db.contact.findFirst({ where: { id: viewer.contactId, companyId: viewer.companyId, archivedAt: null }, include: { user: { select: { id: true } } } });
  if (!contact) throw new ActionError(MISSING);
  const firstName = input.firstName.trim();
  const lastName = input.lastName.trim();
  if (!firstName) throw new ActionError("Bitte geben Sie Ihren Vornamen an.", { firstName: "Bitte ausfüllen." });
  if (!lastName) throw new ActionError("Bitte geben Sie Ihren Nachnamen an.", { lastName: "Bitte ausfüllen." });
  const phonePattern = /^[0-9+()\/\s.-]{4,40}$/;
  const phone = input.phone?.trim() || null;
  const mobile = input.mobile?.trim() || null;
  if (phone && !phonePattern.test(phone)) throw new ActionError("Bitte prüfen Sie die Telefonnummer.", { phone: "Nur Ziffern, Leerzeichen und + ( ) / -" });
  if (mobile && !phonePattern.test(mobile)) throw new ActionError("Bitte prüfen Sie die Mobilnummer.", { mobile: "Nur Ziffern, Leerzeichen und + ( ) / -" });
  const data = { firstName, lastName, position: input.position?.trim() || null, phone, mobile };
  const name = `${firstName} ${lastName}`;
  const diff = changedFields({ firstName: contact.firstName, lastName: contact.lastName, position: contact.position, phone: contact.phone, mobile: contact.mobile }, data);
  if (!diff) return { name, changed: false };
  await db.$transaction(async (tx) => {
    await tx.contact.update({ where: { id: contact.id }, data });
    if (contact.user) await tx.user.update({ where: { id: contact.user.id }, data: { name } });
    await audit({ actorContactId: viewer.contactId, actorLabel: viewer.name, action: "contact.updated", entityType: "Contact", entityId: contact.id, summary: `${name} hat die eigenen Angaben im Kundenportal geändert`, before: diff.before, after: diff.after, companyId: viewer.companyId }, tx);
  });
  return { name, changed: true };
}

export async function portalMailPrefs(viewer: PortalViewer): Promise<ContactMailPrefs> {
  return contactMailPrefs(viewer.contactId);
}

/** Der Kontakt legt fest, welche abschaltbaren Nachrichten er erhalten möchte. */
export async function portalSaveMailPrefs(viewer: PortalViewer, prefs: ContactMailPrefs): Promise<void> {
  actorOf(viewer);
  const before = await contactMailPrefs(viewer.contactId);
  if (before.reminders === prefs.reminders && before.feedback === prefs.feedback) return;
  await saveContactMailPrefs(viewer.contactId, prefs);
  await audit({ actorContactId: viewer.contactId, actorLabel: viewer.name, action: "contact.notifications", entityType: "Contact", entityId: viewer.contactId, summary: `${viewer.name} hat die Benachrichtigungen im Kundenportal geändert`, before, after: prefs, companyId: viewer.companyId });
}

/** Vermerkt eine Passwortänderung im Protokoll – ohne das Passwort selbst. */
export async function portalPasswordChanged(viewer: PortalViewer): Promise<void> {
  await audit({ actorContactId: viewer.contactId, actorLabel: viewer.name, action: "account.password_changed", entityType: "Contact", entityId: viewer.contactId, summary: `${viewer.name} hat das Passwort für das Kundenportal geändert`, companyId: viewer.companyId });
}

/** Was der Kontakt in seinen Aufträgen tun darf – für die Übersicht im Konto. */
export async function portalOrderRights(viewer: PortalViewer): Promise<{ orderId: string; number: string; title: string; rights: PortalRights }[]> {
  const links = await db.orderContact.findMany({
    where: { contactId: viewer.contactId, portalAccess: true, order: portalOrderScope(viewer) },
    orderBy: { order: { createdAt: "desc" } },
    select: { canProvideMaterial: true, canApprove: true, canApproveBudget: true, receivesInvoices: true, seesReports: true, order: { select: { id: true, number: true, title: true } } },
  });
  return links.map((l) => ({
    orderId: l.order.id,
    number: l.order.number,
    title: l.order.title,
    rights: { canProvideMaterial: l.canProvideMaterial, canApprove: l.canApprove, canApproveBudget: l.canApproveBudget, receivesInvoices: l.receivesInvoices, seesReports: l.seesReports },
  }));
}
