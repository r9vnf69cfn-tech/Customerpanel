import "server-only";
import { notFound } from "next/navigation";
import { cache } from "react";
import { companyScope, orderScope } from "@/lib/access";
import { today } from "@/lib/dates";
import { db } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import { requireStaff } from "@/lib/session";
import { openBlockers } from "@/server/blockers";
import { portalAccessOf } from "@/server/invitations";

export const OPEN_ORDER_STATES = ["PREPARING", "ACTIVE", "PAUSED"] as const;

/**
 * Kopf der Kundenakte. Je Anfrage einmal geladen und von Rahmen und Reitern gemeinsam genutzt.
 *
 * Sichtbarkeit: `companyScope` – wer den Kunden nicht sehen darf, erhält „nicht gefunden“, auch
 * bei direktem Aufruf der Adresse. Wer nur über einen zugewiesenen Auftrag hierher kommt
 * (ohne „Kunden ansehen“), bekommt eine verkleinerte Akte: seine Aufträge, deren
 * Ansprechpartner, Marke und Zugänge – keine Stammdaten, Rechnungsadressen oder Finanzen.
 * Aufträge sind in jedem Fall auf `orderScope` begrenzt.
 */
export const loadCompanyFile = cache(async (companyId: string) => {
  const user = await requireStaff();
  const company = await db.company.findFirst({
    where: { id: companyId, ...companyScope(user) },
    include: { accountManager: { select: { id: true, name: true, title: true } } },
  });
  if (!company) notFound();
  const full = hasPermission(user, "customers.view");
  const perms = {
    /** Ganze Akte (Recht „Kunden ansehen“); sonst nur der Ausschnitt zu den eigenen Aufträgen. */
    full,
    manage: full && hasPermission(user, "customers.manage"),
    finance: full && hasPermission(user, "finance.view"),
    sales: full && hasPermission(user, "sales.view"),
    salesManage: full && hasPermission(user, "sales.manage"),
    orders: hasPermission(user, "orders.manage"),
  };
  const orders = await db.order.findMany({
    where: { companyId: company.id, ...orderScope(user) },
    orderBy: [{ createdAt: "desc" }],
    take: 200,
    select: {
      id: true,
      number: true,
      title: true,
      kind: true,
      status: true,
      nextStep: true,
      nextStepDue: true,
      targetDate: true,
      completedAt: true,
      billingAddressId: true,
      leadUser: { select: { id: true, name: true } },
      milestones: { where: { status: "PLANNED", plannedDate: { not: null } }, orderBy: { plannedDate: "asc" }, take: 1, select: { title: true, plannedDate: true } },
    },
  });
  return { user, company, perms, orders, openOrders: orders.filter((o) => (OPEN_ORDER_STATES as readonly string[]).includes(o.status)), today: today() };
});

export type CompanyFile = Awaited<ReturnType<typeof loadCompanyFile>>;

/** Offene Blockierungen über alle sichtbaren laufenden Aufträge des Kunden. */
export const loadCompanyBlockers = cache(async (companyId: string) => {
  const { openOrders } = await loadCompanyFile(companyId);
  if (openOrders.length === 0) return [];
  return openBlockers(db, { orderIds: openOrders.map((o) => o.id) });
});

/**
 * Ansprechpartner mit Portalzugang und ihren Befugnissen in den sichtbaren Aufträgen.
 * Ohne „Kunden ansehen“ nur die Kontakte der eigenen Aufträge – und ohne Angaben zum Zugang.
 */
export const loadCompanyContacts = cache(async (companyId: string) => {
  const { perms, orders } = await loadCompanyFile(companyId);
  const orderIds = orders.map((o) => o.id);
  const contacts = await db.contact.findMany({
    where: { companyId, ...(perms.full ? {} : { archivedAt: null, orderContacts: { some: { orderId: { in: orderIds } } } }) },
    orderBy: [{ isPrimary: "desc" }, { lastName: "asc" }, { firstName: "asc" }],
    include: {
      user: { select: { id: true, active: true, lastSeenAt: true, email: true, createdAt: true } },
      orderContacts: { where: { orderId: { in: orderIds } } },
    },
  });
  const invitations = perms.full
    ? await db.invitation.findMany({
        where: { contactId: { in: contacts.map((c) => c.id) }, acceptedAt: null, revokedAt: null },
        select: { id: true, contactId: true, createdAt: true, expiresAt: true, acceptedAt: true, revokedAt: true },
      })
    : [];
  const now = new Date();
  return contacts.map((contact) => ({
    ...contact,
    name: `${contact.firstName} ${contact.lastName}`.trim(),
    access: portalAccessOf({ user: contact.user, invitations: invitations.filter((i) => i.contactId === contact.id) }, now),
  }));
});

export type CompanyContact = Awaited<ReturnType<typeof loadCompanyContacts>>[number];

/** Zugänge, die der Benutzer sehen darf: alle des Kunden oder nur die seiner Aufträge. */
export const loadCompanyAccess = cache(async (companyId: string) => {
  const { perms, orders } = await loadCompanyFile(companyId);
  const orderIds = orders.map((o) => o.id);
  return db.accessGrant.findMany({
    where: { companyId, ...(perms.full ? { OR: [{ orderId: null }, { orderId: { in: orderIds } }] } : { orderId: { in: orderIds } }) },
    orderBy: [{ kind: "asc" }, { createdAt: "asc" }],
    include: { responsibleContact: { select: { id: true, firstName: true, lastName: true, archivedAt: true } }, _count: { select: { blockers: true } } },
  });
});

/** Zugänge, um die sich jemand kümmern muss: angefragt, eingeladen, gestört oder nötig und noch nicht angefragt. */
export function accessNeedsAttention(grant: { status: string; required: boolean }): boolean {
  return grant.status === "REQUESTED" || grant.status === "INVITED" || grant.status === "PROBLEM" || (grant.status === "NOT_REQUESTED" && grant.required);
}

/** Zähler an den Reitern. */
export const loadCompanyCounts = cache(async (companyId: string) => {
  const [access, facts] = await Promise.all([loadCompanyAccess(companyId), db.companyFact.count({ where: { companyId, confirmedAt: null } })]);
  return { access: access.filter(accessNeedsAttention).length, facts };
});

/** Filter für Verlaufseinträge, die der Benutzer zu diesem Kunden sehen darf. */
export async function activityWhere(companyId: string) {
  const { perms, orders } = await loadCompanyFile(companyId);
  const orderIds = orders.map((o) => o.id);
  // Einträge am Kunden selbst (ohne Auftrag) gehören zur ganzen Akte; Einträge eines Auftrags
  // sieht nur, wer den Auftrag sieht.
  return perms.full ? { OR: [{ companyId, orderId: null }, { orderId: { in: orderIds } }] } : { orderId: { in: orderIds } };
}

const AMOUNT = /(?:\d{1,3}(?:\.\d{3})+|\d+)(?:,\d{1,2})?\s?(?:€|EUR\b)/;
const AMOUNTS = new RegExp(AMOUNT.source, "g");

/**
 * Verlaufseinträge so, wie der Benutzer sie sehen darf. Ohne Einblick in Finanzen bleibt der
 * Vorgang sichtbar, Beträge nicht: Der Text zu Rechnungen und Angeboten entfällt, einzelne
 * Beträge in Notizen werden ausgelassen. Links in Bereiche ohne Zugriff entfallen.
 */
export async function forViewer<T extends { title: string; body: string; linkUrl: string | null; linkLabel: string | null }>(companyId: string, items: T[]): Promise<T[]> {
  const { user } = await loadCompanyFile(companyId);
  const amounts = hasPermission(user, "finance.view");
  const sales = hasPermission(user, "sales.view");
  if (amounts && sales) return items;
  return items.map((item) => {
    const area = item.linkUrl?.startsWith("/finanzen") ? "finance" : item.linkUrl?.startsWith("/vertrieb") ? "sales" : null;
    const blocked = (area === "finance" && !amounts) || (area === "sales" && !sales);
    let { title, body } = item;
    if (!amounts) {
      title = title.replace(AMOUNTS, "(Betrag)");
      body = area && AMOUNT.test(body) ? "" : body.replace(AMOUNTS, "(Betrag)");
    }
    return { ...item, title, body, linkUrl: blocked ? null : item.linkUrl, linkLabel: blocked ? null : item.linkLabel };
  });
}
