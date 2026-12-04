import { hasPermission, type Permission, type PermissionSubject } from "@/lib/permissions";

export interface SettingsEntry {
  href: string;
  label: string;
  hint: string;
  /** Eines dieser Rechte genügt; ohne Angabe für alle internen Rollen. */
  needs?: Permission[];
}

export interface SettingsGroup {
  title: string;
  entries: SettingsEntry[];
}

/** Alle Einstellungsbereiche. Persönliches steht für sich, alles andere gilt agenturweit. */
export const SETTINGS_GROUPS: SettingsGroup[] = [
  {
    title: "Persönlich",
    entries: [{ href: "/einstellungen/konto", label: "Mein Konto", hint: "Passwort, Anmeldung in zwei Schritten, Benachrichtigungen" }],
  },
  {
    title: "Agentur",
    entries: [
      { href: "/einstellungen/agentur", label: "Stammdaten und Dokumente", hint: "Logo, Anschrift, Bank, Texte und Gestaltung der Belege", needs: ["settings.agency"] },
      { href: "/einstellungen/nummernkreise", label: "Nummernkreise", hint: "Angebots-, Auftrags- und Rechnungsnummern", needs: ["settings.agency"] },
      { href: "/einstellungen/arbeitszeiten", label: "Arbeitszeiten und Feiertage", hint: "Ruhezeiten für Erinnerungen, freie Tage", needs: ["settings.agency"] },
    ],
  },
  {
    title: "Leistungen und Preise",
    entries: [
      { href: "/einstellungen/leistungen", label: "Leistungskatalog", hint: "Leistungen, Preisversionen, Kundenpreise", needs: ["catalog.manage"] },
      { href: "/einstellungen/pakete", label: "Pakete", hint: "Vorbereitete Zusammenstellungen für Angebote", needs: ["catalog.manage"] },
    ],
  },
  {
    title: "Team",
    entries: [{ href: "/einstellungen/benutzer", label: "Benutzer und Rollen", hint: "Einladungen, Rollen, Zusatzrechte", needs: ["settings.users"] }],
  },
  {
    title: "Abläufe",
    entries: [
      { href: "/einstellungen/automationen", label: "Regeln", hint: "Auslöser, Bedingungen, Protokoll", needs: ["automation.manage"] },
      { href: "/vorlagen", label: "Vorlagen", hint: "Arbeitsabläufe, Briefings, E-Mails", needs: ["templates.manage"] },
    ],
  },
  {
    title: "Technik und Daten",
    entries: [
      { href: "/einstellungen/integrationen", label: "Integrationen", hint: "E-Mail-Versand, Werbekonten, eingehende E-Mails", needs: ["settings.integrations"] },
      { href: "/einstellungen/testpostfach", label: "Testpostfach", hint: "Im Testbetrieb zurückgehaltene E-Mails" },
      { href: "/einstellungen/daten", label: "Daten und Aufbewahrung", hint: "Export, Archiv, Fristen, Sicherung", needs: ["data.export", "settings.agency"] },
      { href: "/einstellungen/protokoll", label: "Änderungsprotokoll", hint: "Wer hat wann was geändert", needs: ["settings.agency", "settings.users"] },
    ],
  },
];

export function visibleSettings(user: PermissionSubject | null): SettingsGroup[] {
  return SETTINGS_GROUPS.map((group) => ({ ...group, entries: group.entries.filter((e) => !e.needs || e.needs.some((p) => hasPermission(user, p))) })).filter((group) => group.entries.length > 0);
}
