import { hasPermission, type Permission, type PermissionSubject } from "@/lib/permissions";

export const DATA_PATH = "/einstellungen/daten";

interface DataTab {
  href: string;
  label: string;
  exact?: boolean;
  /** Eines dieser Rechte genügt. */
  needs: Permission[];
}

// Reiter des Bereichs. Die Seiten prüfen dieselben Rechte noch einmal selbst.
const TABS: DataTab[] = [
  { href: DATA_PATH, label: "Kundenexport", exact: true, needs: ["data.export"] },
  { href: `${DATA_PATH}/archiv`, label: "Archiv", needs: ["data.export", "settings.agency"] },
  { href: `${DATA_PATH}/aufbewahrung`, label: "Aufbewahrung", needs: ["settings.agency"] },
  { href: `${DATA_PATH}/offboarding`, label: "Offboarding", needs: ["settings.agency"] },
  { href: `${DATA_PATH}/sicherung`, label: "Sicherung", needs: ["settings.agency"] },
];

export function visibleDataTabs(user: PermissionSubject) {
  return TABS.filter((tab) => tab.needs.some((p) => hasPermission(user, p))).map(({ href, label, exact }) => ({ href, label, exact }));
}
