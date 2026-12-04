import "server-only";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { createHmac, timingSafeEqual } from "node:crypto";
import { db } from "@/lib/db";
import type { Prisma } from "@/generated/prisma/client";
import { hasPermission, isInternal } from "@/lib/permissions";
import { ActionError, getSessionUser, type SessionUser } from "@/lib/session";

// ── Interne Sicht ───────────────────────────────────────────────────────────

/** Filter für Aufträge, die ein interner Benutzer sehen darf. */
export function orderScope(user: SessionUser): Prisma.OrderWhereInput {
  if (hasPermission(user, "orders.view_all")) return {};
  return { OR: [{ leadUserId: user.id }, { members: { some: { userId: user.id } } }] };
}

/** Filter für Kunden, die ein interner Benutzer sehen darf. */
export function companyScope(user: SessionUser): Prisma.CompanyWhereInput {
  if (hasPermission(user, "customers.view")) return {};
  return { orders: { some: orderScope(user) } };
}

/** Lädt den Auftrag nur, wenn der Benutzer ihn sehen darf. */
export async function findOrderForUser<T extends Prisma.OrderInclude | undefined>(
  user: SessionUser,
  orderId: string,
  include?: T,
) {
  return db.order.findFirst({ where: { id: orderId, ...orderScope(user) }, include });
}

export async function assertOrderAccess(user: SessionUser, orderId: string): Promise<void> {
  const found = await db.order.findFirst({ where: { id: orderId, ...orderScope(user) }, select: { id: true } });
  if (!found) throw new ActionError("Dieser Auftrag ist nicht vorhanden oder für Sie nicht freigeschaltet.");
}

/** Wie `assertOrderAccess`, für einen Kunden: prüft den Zugriff auf genau diese Firma. */
export async function assertCompanyAccess(user: SessionUser, companyId: string): Promise<void> {
  const found = await db.company.findFirst({ where: { id: companyId, ...companyScope(user) }, select: { id: true } });
  if (!found) throw new ActionError("Dieser Kunde ist nicht vorhanden oder für Sie nicht freigeschaltet.");
}

// ── Portalsicht ─────────────────────────────────────────────────────────────

export interface PortalViewer {
  contactId: string;
  companyId: string;
  name: string;
  email: string | null;
  /** true, wenn ein interner Benutzer die Sicht des Kontakts als Vorschau betrachtet. */
  preview: boolean;
  previewBy?: string;
}

const PREVIEW_COOKIE = "shield_portal_vorschau";

function sign(value: string): string {
  return createHmac("sha256", process.env.APP_SECRET ?? "dev").update(value).digest("hex");
}

export function encodePreview(contactId: string, userId: string): string {
  const payload = `${contactId}.${userId}.${Date.now() + 2 * 60 * 60 * 1000}`;
  return `${payload}.${sign(payload)}`;
}

function decodePreview(raw: string | undefined, userId: string): string | null {
  if (!raw) return null;
  const parts = raw.split(".");
  if (parts.length !== 4) return null;
  const [contactId, uid, expires, mac] = parts;
  const expected = sign(`${contactId}.${uid}.${expires}`);
  if (mac.length !== expected.length || !timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) return null;
  if (uid !== userId || Number(expires) < Date.now()) return null;
  return contactId;
}

export const PREVIEW_COOKIE_NAME = PREVIEW_COOKIE;

/**
 * Betrachter des Kundenportals: entweder der angemeldete Kundenkontakt selbst
 * oder ein interner Benutzer in der Vorschau eines Kontakts (nur lesend).
 */
export async function getPortalViewer(): Promise<PortalViewer | null> {
  const user = await getSessionUser();
  if (!user) return null;
  if (user.role === "CLIENT") {
    if (!user.contactId || !user.companyId) return null;
    return { contactId: user.contactId, companyId: user.companyId, name: user.name, email: user.email, preview: false };
  }
  if (!isInternal(user) || !hasPermission(user, "customers.view")) return null;
  const store = await cookies();
  const contactId = decodePreview(store.get(PREVIEW_COOKIE)?.value, user.id);
  if (!contactId) return null;
  const contact = await db.contact.findFirst({
    // Archivierte Kontakte haben keinen Zugang mehr – auch die Vorschau zeigt dann nichts.
    where: { id: contactId, archivedAt: null, company: companyScope(user) },
    select: { id: true, companyId: true, firstName: true, lastName: true, email: true },
  });
  if (!contact) return null;
  return {
    contactId: contact.id,
    companyId: contact.companyId,
    name: `${contact.firstName} ${contact.lastName}`,
    email: contact.email,
    preview: true,
    previewBy: user.name,
  };
}

export async function requirePortalViewer(): Promise<PortalViewer> {
  const viewer = await getPortalViewer();
  if (!viewer) {
    const user = await getSessionUser();
    redirect(user ? "/heute" : "/anmelden");
  }
  return viewer;
}

/** Für Portalaktionen: in der Vorschau sind Änderungen gesperrt. */
export async function portalActor(): Promise<PortalViewer> {
  const viewer = await getPortalViewer();
  if (!viewer) throw new ActionError("Ihre Sitzung ist abgelaufen. Bitte melden Sie sich erneut an.");
  if (viewer.preview) throw new ActionError("In der Vorschau können keine Änderungen vorgenommen werden.");
  return viewer;
}

/** Filter für Aufträge, die ein Kundenkontakt im Portal sehen darf. */
export function portalOrderScope(viewer: PortalViewer): Prisma.OrderWhereInput {
  return {
    companyId: viewer.companyId,
    status: { not: "CANCELLED" },
    contacts: { some: { contactId: viewer.contactId, portalAccess: true } },
  };
}

/**
 * Filter für Angebote, die ein Kundenkontakt im Portal sehen darf: an ihn gerichtet oder er ist
 * Hauptkontakt der Firma – und nur, wenn mindestens eine Fassung versandt wurde (nie Entwürfe).
 */
export function portalQuoteScope(viewer: PortalViewer): Prisma.QuoteWhereInput {
  return {
    companyId: viewer.companyId,
    OR: [{ contactId: viewer.contactId }, { company: { contacts: { some: { id: viewer.contactId, isPrimary: true, archivedAt: null } } } }],
    versions: { some: { status: { not: "DRAFT" } } },
  };
}

export interface PortalRights {
  canProvideMaterial: boolean;
  canApprove: boolean;
  canApproveBudget: boolean;
  receivesInvoices: boolean;
  seesReports: boolean;
}

/** Befugnisse des Kontakts in einem bestimmten Auftrag; null, wenn kein Zugang besteht. */
export async function portalRights(viewer: PortalViewer, orderId: string): Promise<PortalRights | null> {
  const link = await db.orderContact.findFirst({
    where: { orderId, contactId: viewer.contactId, portalAccess: true, order: { companyId: viewer.companyId } },
  });
  if (!link) return null;
  return {
    canProvideMaterial: link.canProvideMaterial,
    canApprove: link.canApprove,
    canApproveBudget: link.canApproveBudget,
    receivesInvoices: link.receivesInvoices,
    seesReports: link.seesReports,
  };
}
