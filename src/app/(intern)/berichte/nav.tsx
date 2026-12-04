import { NavTabs } from "@/components/ui/nav-tabs";
import { hasPermission } from "@/lib/permissions";
import { getSessionUser } from "@/lib/session";

export async function ReportsNav() {
  const user = await getSessionUser();
  const items = [
    ...(hasPermission(user, "reports.clients") ? [{ href: "/berichte", label: "Kundenberichte", exact: true }] : []),
    ...(hasPermission(user, "reports.agency") ? [{ href: "/berichte/agentur", label: "Agenturauswertung" }] : []),
  ];
  if (items.length < 2) return null;
  return (
    <div className="mb-6">
      <NavTabs label="Bereiche der Berichte" items={items} />
    </div>
  );
}
