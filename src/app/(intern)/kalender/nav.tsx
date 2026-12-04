import { NavTabs } from "@/components/ui/nav-tabs";
import { hasPermission } from "@/lib/permissions";
import type { SessionUser } from "@/lib/session";

/** Unterbereiche des Kalenders. Die Vertretungsansicht braucht den Blick auf das Team. */
export function CalendarNav({ user }: { user: SessionUser }) {
  return (
    <div className="mb-5">
      <NavTabs
        label="Bereiche des Kalenders"
        items={[
          { href: "/kalender", label: "Termine", exact: true },
          { href: "/kalender/auslastung", label: "Auslastung" },
          ...(hasPermission(user, "capacity.view") ? [{ href: "/kalender/vertretung", label: "Vertretung" }] : []),
        ]}
      />
    </div>
  );
}
