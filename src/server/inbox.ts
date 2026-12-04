import "server-only";
import { db } from "@/lib/db";

// Persönlicher Eingang: Einträge gehören immer genau einer Person.

export const NOTIFICATION_TYPE_LABELS: Record<string, string> = {
  ASSIGNMENT: "Zuweisung",
  REPLY: "Antwort",
  MENTION: "Erwähnung",
  DECISION: "Entscheidung",
  SYSTEM: "Hinweis",
};

/** Markiert Einträge der Person als gelesen; ohne Auswahl alle ungelesenen. */
export async function markRead(userId: string, ids?: string[]): Promise<number> {
  const result = await db.notification.updateMany({ where: { userId, readAt: null, ...(ids ? { id: { in: ids } } : {}) }, data: { readAt: new Date() } });
  return result.count;
}

export async function markUnread(userId: string, id: string): Promise<void> {
  await db.notification.updateMany({ where: { userId, id }, data: { readAt: null } });
}

/** Öffnet einen Eintrag: markiert ihn als gelesen und liefert das Ziel. Fremde Einträge gibt es nicht. */
export async function openNotification(userId: string, id: string): Promise<string | null> {
  const entry = await db.notification.findFirst({ where: { id, userId }, select: { id: true, link: true, readAt: true } });
  if (!entry) return null;
  if (!entry.readAt) await db.notification.update({ where: { id: entry.id }, data: { readAt: new Date() } });
  // Nur Ziele innerhalb der Anwendung.
  return entry.link && entry.link.startsWith("/") && !entry.link.startsWith("//") ? entry.link : "/eingang";
}
