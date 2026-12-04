import { NavTabs } from "@/components/ui/nav-tabs";

/** Unterbereiche des Vertriebs. Steht über den Listen, nicht über einzelnen Vorgängen. */
export function SalesNav() {
  return (
    <div className="mb-6">
      <NavTabs
        label="Bereiche des Vertriebs"
        items={[
          { href: "/vertrieb", label: "Pipeline", exact: true },
          { href: "/vertrieb/angebote", label: "Angebote" },
          { href: "/vertrieb/vertraege", label: "Verträge" },
          { href: "/vertrieb/auswertung", label: "Auswertung" },
        ]}
      />
    </div>
  );
}
