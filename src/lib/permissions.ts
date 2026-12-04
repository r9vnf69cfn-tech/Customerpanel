// Rollen und Rechte. Diese Datei ist die einzige Quelle für die Rechtematrix;
// Oberfläche, Serveraktionen, Suche, Exporte und Downloads prüfen ausschließlich hierüber.

export type RoleKey = "OWNER" | "PROJECT_LEAD" | "STAFF" | "ACCOUNTING" | "FREELANCER" | "CLIENT";

export const ROLE_LABELS: Record<RoleKey, string> = {
  OWNER: "Inhaber",
  PROJECT_LEAD: "Projektleitung",
  STAFF: "Mitarbeit",
  ACCOUNTING: "Buchhaltung",
  FREELANCER: "Freelancer",
  CLIENT: "Kundenkontakt",
};

export const ROLE_DESCRIPTIONS: Record<RoleKey, string> = {
  OWNER: "Voller Zugriff einschließlich Preisen, Rollen und Agentureinstellungen.",
  PROJECT_LEAD: "Führt Vertrieb, Kunden und Aufträge, bereitet Rechnungen vor und sieht die Kalkulation.",
  STAFF: "Arbeitet in Aufträgen, Aufgaben und Freigaben. Keine Finanzzahlen.",
  ACCOUNTING: "Rechnungen, Zahlungen, Ausgaben und Buchhaltungsexport.",
  FREELANCER: "Sieht nur ausdrücklich freigeschaltete Aufträge, keine Finanzzahlen.",
  CLIENT: "Zugang zum Kundenportal für freigegebene Bereiche.",
};

export const PERMISSIONS = {
  "sales.view": { label: "Vertrieb ansehen", group: "Vertrieb", description: "Anfragen, Pipeline und Angebote lesen." },
  "sales.manage": { label: "Vertrieb bearbeiten", group: "Vertrieb", description: "Anfragen bearbeiten, Angebote erstellen und versenden." },
  "customers.view": { label: "Kunden ansehen", group: "Kunden", description: "Kundenakten, Kontakte und Markenbibliothek lesen." },
  "customers.manage": { label: "Kunden bearbeiten", group: "Kunden", description: "Kundenakten, Kontakte und Zugänge pflegen." },
  "orders.view_all": { label: "Alle Aufträge ansehen", group: "Aufträge", description: "Ohne dieses Recht sind nur zugewiesene Aufträge sichtbar." },
  "orders.manage": { label: "Aufträge führen", group: "Aufträge", description: "Aufträge anlegen, Umfang, Meilensteine und Nachträge bearbeiten." },
  "tasks.manage": { label: "Aufgaben verwalten", group: "Aufträge", description: "Aufgaben anlegen, zuweisen und verschieben." },
  "approvals.manage": { label: "Freigaben einholen", group: "Aufträge", description: "Entwürfe hochladen und Freigaben anfordern." },
  "portal.publish": { label: "Im Kundenportal veröffentlichen", group: "Aufträge", description: "Dateien, Updates und Berichte für Kunden sichtbar machen." },
  "support.manage": { label: "Support bearbeiten", group: "Aufträge", description: "Tickets einordnen und bearbeiten." },
  "time.track": { label: "Zeiten erfassen", group: "Zeit", description: "Eigene Zeiten und Timer." },
  "time.view_all": { label: "Alle Zeiten ansehen", group: "Zeit", description: "Zeiteinträge aller Personen lesen und korrigieren." },
  "capacity.view": { label: "Auslastung ansehen", group: "Zeit", description: "Kapazitätsplanung und Abwesenheiten." },
  "finance.view": { label: "Finanzen ansehen", group: "Finanzen", description: "Rechnungen, offene Posten und Zahlungen lesen." },
  "finance.prepare": { label: "Rechnungen vorbereiten", group: "Finanzen", description: "Rechnungsentwürfe und Ausgaben anlegen." },
  "finance.finalize": { label: "Rechnungen ausstellen", group: "Finanzen", description: "Rechnungen finalisieren, stornieren und Zahlungen buchen." },
  "finance.margins": { label: "Kalkulation ansehen", group: "Finanzen", description: "Interne Kostensätze, Deckungsbeiträge und Vorkalkulation." },
  "reports.clients": { label: "Kundenberichte erstellen", group: "Berichte", description: "Berichte und Updates vorbereiten." },
  "reports.agency": { label: "Agenturauswertung ansehen", group: "Berichte", description: "Umsatz, Deckungsbeitrag und Auslastung der Agentur." },
  "catalog.manage": { label: "Leistungen und Preise ändern", group: "Einstellungen", description: "Leistungskatalog, Preisversionen und Kundenpreise." },
  "templates.manage": { label: "Vorlagen bearbeiten", group: "Einstellungen", description: "Arbeitsabläufe, Briefings und E-Mail-Vorlagen." },
  "automation.manage": { label: "Regeln bearbeiten", group: "Einstellungen", description: "Automationen ändern, testen und pausieren." },
  "settings.agency": { label: "Agentureinstellungen ändern", group: "Einstellungen", description: "Stammdaten, Dokumente, Nummernkreise." },
  "settings.users": { label: "Benutzer und Rollen verwalten", group: "Einstellungen", description: "Einladungen, Rollen und Zusatzrechte." },
  "settings.integrations": { label: "Integrationen verwalten", group: "Einstellungen", description: "SMTP, Werbekonten und weitere Anbindungen." },
  "data.export": { label: "Daten exportieren", group: "Einstellungen", description: "Kundenexport, Buchhaltungsexport, Archivierung." },
} as const;

export type Permission = keyof typeof PERMISSIONS;

const ALL = Object.keys(PERMISSIONS) as Permission[];

export const ROLE_PERMISSIONS: Record<RoleKey, readonly Permission[]> = {
  OWNER: ALL,
  PROJECT_LEAD: [
    "sales.view", "sales.manage", "customers.view", "customers.manage", "orders.view_all", "orders.manage",
    "tasks.manage", "approvals.manage", "portal.publish", "support.manage", "time.track", "time.view_all",
    "capacity.view", "finance.view", "finance.prepare", "finance.margins", "reports.clients", "reports.agency",
    "templates.manage",
  ],
  STAFF: [
    "customers.view", "orders.view_all", "tasks.manage", "approvals.manage", "support.manage", "time.track",
    "capacity.view", "reports.clients",
  ],
  ACCOUNTING: [
    "customers.view", "orders.view_all", "time.track", "time.view_all", "finance.view", "finance.prepare",
    "finance.finalize", "finance.margins", "reports.agency", "data.export",
  ],
  FREELANCER: ["time.track"],
  CLIENT: [],
};

export interface PermissionSubject {
  role: RoleKey;
  extraPermissions: string[];
  deniedPermissions: string[];
}

export function hasPermission(user: PermissionSubject | null | undefined, permission: Permission): boolean {
  if (!user) return false;
  if (user.role === "CLIENT") return false;
  if (user.deniedPermissions.includes(permission)) return false;
  if (ROLE_PERMISSIONS[user.role].includes(permission)) return true;
  return user.extraPermissions.includes(permission);
}

export function effectivePermissions(user: PermissionSubject): Permission[] {
  return ALL.filter((p) => hasPermission(user, p));
}

export function isInternal(user: { role: RoleKey } | null | undefined): boolean {
  return !!user && user.role !== "CLIENT";
}
