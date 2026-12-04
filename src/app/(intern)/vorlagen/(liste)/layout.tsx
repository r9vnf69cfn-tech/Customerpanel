import type { Metadata } from "next";
import type { ReactNode } from "react";
import { NavTabs } from "@/components/ui/nav-tabs";
import { PageHeader } from "@/components/ui/page";
import { requirePermission } from "@/lib/session";

export const metadata: Metadata = { title: "Vorlagen" };

export default async function TemplatesLayout({ children }: { children: ReactNode }) {
  await requirePermission("templates.manage");
  return (
    <div>
      <PageHeader
        title="Vorlagen"
        description="Was aus einer verkauften Leistung entsteht und was Kunden von uns lesen. Änderungen sind zunächst ein Entwurf; veröffentlicht wirken sie auf neue Aufträge und neue Nachrichten."
      />
      <NavTabs
        label="Vorlagen"
        items={[
          { href: "/vorlagen", label: "Arbeitsabläufe", exact: true },
          { href: "/vorlagen/e-mails", label: "E-Mails und Portaltexte" },
        ]}
      />
      <div className="pt-6">{children}</div>
    </div>
  );
}
