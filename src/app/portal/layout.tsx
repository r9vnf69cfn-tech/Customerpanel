import type { Metadata } from "next";
import type { ReactNode } from "react";
import { PortalShell, type PortalDestination } from "@/components/portal/shell";
import { db } from "@/lib/db";
import { getAgency } from "@/lib/settings";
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
  const [agency, company] = await Promise.all([getAgency(), db.company.findUnique({ where: { id: viewer.companyId }, select: { name: true } })]);
  // Weitere Bereiche (Freigaben, Rechnungen, Berichte, Support) tragen sich hier ein, sobald es sie gibt.
  const destinations: PortalDestination[] = [{ href: "/portal", label: "Übersicht" }];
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
