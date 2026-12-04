import "server-only";
import { db, type Db } from "@/lib/db";

// Benachrichtigungswünsche eines Kundenkontakts (Konto im Kundenportal).
//
// Abschaltbar sind nur Nachrichten, ohne die nichts liegen bleibt: gesammelte Erinnerungen an
// fehlendes Material und die Bitte um Rückmeldung nach dem Abschluss. Rückfragen, Freigaben,
// Angebote, Nachträge und Rechnungen gehen immer hinaus.

export interface ContactMailPrefs {
  /** Gesammelte Erinnerungen an offenes Material. */
  reminders: boolean;
  /** Bitte um Rückmeldung nach Abschluss eines Auftrags. */
  feedback: boolean;
}

export const DEFAULT_CONTACT_PREFS: ContactMailPrefs = { reminders: true, feedback: true };

export function parseContactPrefs(raw: unknown): ContactMailPrefs {
  const mail = (raw as { mail?: Partial<Record<keyof ContactMailPrefs, unknown>> } | null)?.mail;
  return {
    reminders: mail?.reminders === false ? false : DEFAULT_CONTACT_PREFS.reminders,
    feedback: mail?.feedback === false ? false : DEFAULT_CONTACT_PREFS.feedback,
  };
}

/** Kontakte ohne Portalkonto haben nichts abbestellt und erhalten alles. */
export async function contactMailPrefs(contactId: string, client: Db = db): Promise<ContactMailPrefs> {
  const user = await client.user.findUnique({ where: { contactId }, select: { notificationPrefs: true } });
  return parseContactPrefs(user?.notificationPrefs);
}

/** Speichert die Wünsche am Portalkonto des Kontakts; andere Einstellungen dort bleiben erhalten. */
export async function saveContactMailPrefs(contactId: string, prefs: ContactMailPrefs, client: Db = db): Promise<void> {
  const user = await client.user.findUnique({ where: { contactId }, select: { id: true, notificationPrefs: true } });
  if (!user) return;
  const current = user.notificationPrefs && typeof user.notificationPrefs === "object" && !Array.isArray(user.notificationPrefs) ? (user.notificationPrefs as Record<string, unknown>) : {};
  await client.user.update({ where: { id: user.id }, data: { notificationPrefs: { ...current, mail: { reminders: prefs.reminders, feedback: prefs.feedback } } } });
}

/** Welche der Kontakte möchten diese Art Nachricht erhalten? */
export async function contactsWanting(contactIds: string[], kind: keyof ContactMailPrefs, client: Db = db): Promise<Set<string>> {
  const wanted = new Set(contactIds);
  if (wanted.size === 0) return wanted;
  const users = await client.user.findMany({ where: { contactId: { in: [...wanted] } }, select: { contactId: true, notificationPrefs: true } });
  for (const user of users) {
    if (user.contactId && !parseContactPrefs(user.notificationPrefs)[kind]) wanted.delete(user.contactId);
  }
  return wanted;
}
