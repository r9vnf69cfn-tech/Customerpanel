import type { Metadata } from "next";
import type { ReactNode } from "react";
import { NavTabs } from "@/components/ui/nav-tabs";
import { PageHeader } from "@/components/ui/page";
import { requirePermission } from "@/lib/session";
import { getAgencyState } from "./data";
import { DraftBar } from "./draft-bar";

export const metadata: Metadata = { title: "Stammdaten und Dokumente" };

export default async function AgencyLayout({ children }: { children: ReactNode }) {
  await requirePermission("settings.agency");
  const state = await getAgencyState();
  return (
    <div>
      <PageHeader
        title="Stammdaten und Dokumente"
        description="Angaben der Agentur, wie sie auf Belegen, in E-Mails und im Kundenportal stehen. Änderungen sind zunächst ein Entwurf: erst ansehen, dann veröffentlichen."
      />
      <DraftBar state={state} />
      <NavTabs
        label="Stammdaten und Dokumente"
        items={[
          { href: "/einstellungen/agentur", label: "Angaben", exact: true },
          { href: "/einstellungen/agentur/vorschau", label: "Vorschau" },
          { href: "/einstellungen/agentur/protokoll", label: "Protokoll" },
        ]}
      />
      <div className="pt-6">{children}</div>
    </div>
  );
}
