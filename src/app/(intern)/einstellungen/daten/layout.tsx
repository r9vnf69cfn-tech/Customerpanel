import type { Metadata } from "next";
import type { ReactNode } from "react";
import { NavTabs } from "@/components/ui/nav-tabs";
import { PageHeader } from "@/components/ui/page";
import { requirePermission } from "@/lib/session";
import { visibleDataTabs } from "./tabs";

export const metadata: Metadata = { title: "Daten und Aufbewahrung" };

export default async function DataLayout({ children }: { children: ReactNode }) {
  const user = await requirePermission("data.export", "settings.agency");
  return (
    <div>
      <PageHeader title="Daten und Aufbewahrung" description="Daten eines Kunden herausgeben, Abgeschlossenes archivieren, Fristen festlegen und Kunden oder Mitarbeitende geordnet verabschieden. Nichts wird ohne bestätigten Schritt gelöscht.">
        <div className="mt-4">
          <NavTabs items={visibleDataTabs(user)} label="Daten und Aufbewahrung" />
        </div>
      </PageHeader>
      {children}
    </div>
  );
}
