import { NavTabs } from "@/components/ui/nav-tabs";

/** Bereiche von Support und Pflege mit stabilen Adressen. */
export function SupportNav({ openTickets, reminders }: { openTickets?: number; reminders?: number }) {
  return (
    <div className="mb-6">
      <NavTabs
        label="Support und Pflege"
        items={[
          { href: "/support", label: "Tickets", count: openTickets, exact: true },
          { href: "/support/pflege", label: "Pflege", count: reminders, tone: "warn" },
        ]}
      />
    </div>
  );
}
