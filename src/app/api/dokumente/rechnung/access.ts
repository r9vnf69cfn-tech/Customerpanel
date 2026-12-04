import "server-only";
import { getPortalViewer, type PortalViewer } from "@/lib/access";
import { db } from "@/lib/db";
import { hasPermission, isInternal } from "@/lib/permissions";
import { getSessionUser } from "@/lib/session";
import { invoiceScope } from "@/app/(intern)/finanzen/scope";
import type { Prisma } from "@/generated/prisma/client";

/**
 * Rechnungen, die ein Kundenkontakt abrufen darf: ausgestellt, bewusst im Portal bereitgestellt
 * und zu einem Auftrag gehörend, in dem der Kontakt Rechnungen empfängt. Belege ohne einzelnen
 * Auftrag (Sammelrechnung) sieht, wer in einem Auftrag des Kunden Rechnungen empfängt.
 */
export function portalInvoiceScope(viewer: PortalViewer): Prisma.InvoiceWhereInput {
  const recipient = { contacts: { some: { contactId: viewer.contactId, portalAccess: true, receivesInvoices: true } } };
  return {
    companyId: viewer.companyId,
    status: { not: "DRAFT" },
    publishedAt: { not: null },
    OR: [{ order: { companyId: viewer.companyId, ...recipient } }, { orderId: null, company: { orders: { some: recipient } } }],
  };
}

export type InvoiceForDownload = NonNullable<Awaited<ReturnType<typeof db.invoice.findFirst>>>;

/**
 * Prüft, ob die anfragende Person den Beleg abrufen darf. Intern: Recht „Finanzen einsehen“ und
 * Zugriff auf Kunde und Auftrag. Portal: nur bereitgestellte Belege für Rechnungsempfänger.
 * Unbekannte Belege und fehlende Berechtigung sind von außen nicht unterscheidbar (404).
 */
export async function invoiceForDownload(request: Request, id: string): Promise<{ invoice: InvoiceForDownload; internal: boolean } | Response> {
  const user = await getSessionUser();
  if (!user) return new Response("Nicht angemeldet", { status: 401 });
  const notFound = new Response("Nicht gefunden", { status: 404 });

  const viewer = await getPortalViewer();
  if (viewer && (!isInternal(user) || new URL(request.url).searchParams.get("als") === "kunde")) {
    const invoice = await db.invoice.findFirst({ where: { id, ...portalInvoiceScope(viewer) } });
    return invoice ? { invoice, internal: false } : notFound;
  }
  if (!isInternal(user) || !hasPermission(user, "finance.view")) return notFound;
  const invoice = await db.invoice.findFirst({ where: { id, ...invoiceScope(user) } });
  return invoice ? { invoice, internal: true } : notFound;
}
