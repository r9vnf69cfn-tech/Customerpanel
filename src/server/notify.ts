import "server-only";
import { db, type Db } from "@/lib/db";

export type NotificationType = "ASSIGNMENT" | "REPLY" | "MENTION" | "DECISION" | "SYSTEM";

export interface NotifyInput {
  userId: string;
  type: NotificationType;
  title: string;
  body?: string;
  link?: string;
  /** Ereignisse mit gleichem Schlüssel werden zu einem Eintrag gebündelt, solange er ungelesen ist. */
  groupKey?: string;
  /** Titel für den gebündelten Eintrag; {n} wird durch die Anzahl ersetzt. */
  groupTitle?: string;
}

/** Arten von Einträgen, die jede Person für ihren Eingang abstellen kann. Systemhinweise kommen immer an. */
export const INBOX_CHOICES = ["ASSIGNMENT", "REPLY", "MENTION", "DECISION"] as const;
export type InboxChoice = (typeof INBOX_CHOICES)[number];
export type InboxPrefs = Record<InboxChoice, boolean>;

/** Persönliche Einstellungen für den Eingang; ohne Angabe ist jede Art eingeschaltet. */
export function parseInboxPrefs(raw: unknown): InboxPrefs {
  const stored = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>).inbox : null;
  const inbox = stored && typeof stored === "object" ? (stored as Record<string, unknown>) : {};
  return { ASSIGNMENT: inbox.ASSIGNMENT !== false, REPLY: inbox.REPLY !== false, MENTION: inbox.MENTION !== false, DECISION: inbox.DECISION !== false };
}

/**
 * Legt einen Eintrag im persönlichen Eingang an. Mehrere ungelesene Ereignisse zum selben
 * Vorgang (z. B. vier Kommentare an einem Entwurf) erscheinen als ein Eintrag mit Zähler.
 */
export async function notify(input: NotifyInput, client: Db = db): Promise<void> {
  if (input.type !== "SYSTEM") {
    const recipient = await client.user.findUnique({ where: { id: input.userId }, select: { notificationPrefs: true } });
    if (!parseInboxPrefs(recipient?.notificationPrefs)[input.type]) return;
  }
  if (input.groupKey) {
    const existing = await client.notification.findFirst({
      where: { userId: input.userId, groupKey: input.groupKey, readAt: null },
      orderBy: { createdAt: "desc" },
    });
    if (existing) {
      const count = existing.count + 1;
      await client.notification.update({
        where: { id: existing.id },
        data: {
          count,
          title: input.groupTitle ? input.groupTitle.replace("{n}", String(count)) : input.title,
          body: input.body ?? existing.body,
          link: input.link ?? existing.link,
        },
      });
      return;
    }
  }
  await client.notification.create({
    data: {
      userId: input.userId,
      type: input.type,
      title: input.title,
      body: input.body ?? "",
      link: input.link ?? null,
      groupKey: input.groupKey ?? null,
    },
  });
}

/** Benachrichtigt mehrere Personen; doppelte und leere IDs werden übersprungen. */
export async function notifyMany(userIds: (string | null | undefined)[], input: Omit<NotifyInput, "userId">, client: Db = db): Promise<void> {
  const unique = [...new Set(userIds.filter((id): id is string => !!id))];
  for (const userId of unique) await notify({ ...input, userId }, client);
}

/** Die für einen Auftrag zuständigen internen Personen: Verantwortliche und Mitglieder. */
export async function orderTeamIds(orderId: string, client: Db = db): Promise<string[]> {
  const order = await client.order.findUnique({
    where: { id: orderId },
    select: { leadUserId: true, members: { select: { userId: true, user: { select: { role: true, active: true } } } } },
  });
  if (!order) return [];
  const ids = new Set<string>();
  if (order.leadUserId) ids.add(order.leadUserId);
  for (const m of order.members) if (m.user.active && m.user.role !== "FREELANCER") ids.add(m.userId);
  return [...ids];
}
