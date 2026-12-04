import { NavTabs } from "@/components/ui/nav-tabs";
import { hasPermission } from "@/lib/permissions";
import { getSessionUser } from "@/lib/session";

export async function ReportsNav() {
  const user = await getSessionUser();
  const clients = hasPermission(user, "reports.clients");
  const items = [
    ...(clients ? [{ href: "/berichte", label: "Kundenberichte", exact: true }] : []),
    ...(clients ? [{ href: "/berichte/updates", label: "Wochen- und Monatsupdates" }] : []),
    ...(hasPermission(user, "reports.agency") ? [{ href: "/berichte/agentur", label: "Agenturauswertung" }] : []),
  ];
  if (items.length < 2) return null;
  return (
    <div className="mb-6">
      <NavTabs label="Bereiche der Berichte" items={items} />
    </div>
  );
}
