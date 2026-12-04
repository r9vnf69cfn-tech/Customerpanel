import { NavTabs } from "@/components/ui/nav-tabs";
import { hasPermission } from "@/lib/permissions";
import { getSessionUser } from "@/lib/session";

/** Unterbereiche der Finanzen. Steht über den Listen, nicht über einzelnen Belegen. */
export async function FinanceNav() {
  const user = await getSessionUser();
  return (
    <div className="mb-6">
      <NavTabs
        label="Bereiche der Finanzen"
        items={[
          { href: "/finanzen", label: "Übersicht", exact: true },
          { href: "/finanzen/rechnungen", label: "Rechnungen" },
          { href: "/finanzen/zahlungen", label: "Zahlungen" },
          { href: "/finanzen/mahnungen", label: "Erinnerungen" },
          { href: "/finanzen/ausgaben", label: "Ausgaben" },
          { href: "/finanzen/liquiditaet", label: "Liquidität" },
          ...(hasPermission(user, "data.export") ? [{ href: "/finanzen/export", label: "Buchhaltungsexport" }] : []),
        ]}
      />
    </div>
  );
}
