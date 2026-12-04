import type { Metadata } from "next";
import type { ReactNode } from "react";
import { PortalShell, type PortalDestination } from "@/components/portal/shell";
import { db } from "@/lib/db";
import { getAgency } from "@/lib/settings";
import { portalHasSupport } from "@/server/support";
import { endPreviewAction } from "./actions";
import { getViewer } from "./data";

export async function generateMetadata(): Promise<Metadata> {
  const agency = await getAgency();
  return { title: { default: `Kundenportal · ${agency.name}`, template: `%s · ${agency.name}` } };
}

/**
 * Rahmen des Kundenportals. Zutritt hat ein angemeldeter Kundenkontakt – oder ein interner
 * Benutzer in der Vorschau eines Kontakts (nur lesend). Alle anderen werden weitergeleitet.
 */
export default async function PortalLayout({ children }: { children: ReactNode }) {
  const viewer = await getViewer();
  const [agency, company, invoiceRecipient] = await Promise.all([
    getAgency(),
    db.company.findUnique({ where: { id: viewer.companyId }, select: { name: true } }),
    db.orderContact.count({ where: { contactId: viewer.contactId, portalAccess: true, receivesInvoices: true, order: { companyId: viewer.companyId } } }),
  ]);
  // Weitere Bereiche (Freigaben, Rechnungen, Berichte, Support) tragen sich hier ein, sobald es sie gibt.
  const destinations: PortalDestination[] = [{ href: "/portal", label: "Übersicht" }];
  if (await portalHasSupport(viewer)) destinations.push({ href: "/portal/support", label: "Support" });
  // Rechnungen sieht nur, wer in einem Auftrag Rechnungen empfängt (gleiche Regel wie die Seite selbst).
  if (invoiceRecipient > 0) destinations.push({ href: "/portal/rechnungen", label: "Rechnungen" });
  // Berichte sieht, wer in mindestens einem Auftrag Berichte sehen darf (gleiche Regel wie die Seite selbst).
  const reportReader = await db.orderContact.count({ where: { contactId: viewer.contactId, portalAccess: true, seesReports: true, order: { companyId: viewer.companyId, status: { not: "CANCELLED" } } } });
  if (reportReader > 0) destinations.push({ href: "/portal/berichte", label: "Berichte" });
  return (
    <PortalShell
      identity={{ name: agency.name, logoUrl: agency.logoFileId ? "/api/agentur/logo" : null }}
      viewer={{ name: viewer.name, email: viewer.email, company: company?.name ?? "", preview: viewer.preview, previewBy: viewer.previewBy }}
      destinations={destinations}
      agency={{ name: agency.name, phone: agency.phone || null, email: agency.email || null, testMode: agency.testMode }}
      endPreview={endPreviewAction}
    >
      {children}
    </PortalShell>
  );
}
