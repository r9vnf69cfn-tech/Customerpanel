import "server-only";
import { audit } from "@/lib/audit";
import { db, type Db } from "@/lib/db";
import { ActionError } from "@/lib/errors";
import type { ActivityType } from "@/generated/prisma/client";

export interface ActivityInput {
  type: ActivityType;
  title: string;
  body?: string;
  companyId?: string | null;
  orderId?: string | null;
  leadId?: string | null;
  authorUserId?: string | null;
  authorContactId?: string | null;
  authorLabel?: string | null;
  /** Für Kunden im Portal sichtbar. Standard: intern. */
  clientVisible?: boolean;
  occurredAt?: Date;
  dueDate?: Date | null;
  ownerUserId?: string | null;
  linkUrl?: string | null;
  linkLabel?: string | null;
  meta?: Record<string, unknown>;
}

/** Schreibt einen Eintrag in den Verlauf von Auftrag und Kunde. */
export async function logActivity(input: ActivityInput, client: Db = db) {
  let companyId = input.companyId ?? null;
  if (!companyId && input.orderId) {
    const order = await client.order.findUnique({ where: { id: input.orderId }, select: { companyId: true } });
    companyId = order?.companyId ?? null;
  }
  return client.activity.create({
    data: {
      type: input.type,
      title: input.title,
      body: input.body ?? "",
      companyId,
      orderId: input.orderId ?? null,
      leadId: input.leadId ?? null,
      authorUserId: input.authorUserId ?? null,
      authorContactId: input.authorContactId ?? null,
      authorLabel: input.authorLabel ?? null,
      visibility: input.clientVisible ? "CLIENT" : "INTERNAL",
      publishedAt: input.clientVisible ? new Date() : null,
      publishedById: input.clientVisible ? (input.authorUserId ?? null) : null,
      occurredAt: input.occurredAt ?? new Date(),
      dueDate: input.dueDate ?? null,
      ownerUserId: input.ownerUserId ?? null,
      linkUrl: input.linkUrl ?? null,
      linkLabel: input.linkLabel ?? null,
      meta: input.meta ? (JSON.parse(JSON.stringify(input.meta)) as object) : undefined,
    },
  });
}

/** Hakt eine Zusage ab. Wiederholtes Abhaken ändert nichts. */
export async function completeCommitment(activityId: string, actor: { userId: string | null; label: string }) {
  const activity = await db.activity.findUnique({ where: { id: activityId } });
  if (!activity || activity.type !== "COMMITMENT") throw new ActionError("Die Zusage wurde nicht gefunden.");
  if (activity.doneAt) return activity;
  const meta = { ...((activity.meta as Record<string, unknown> | null) ?? {}), erledigtVon: actor.label };
  return db.activity.update({ where: { id: activity.id }, data: { doneAt: new Date(), meta } });
}

// ── Sichtbarkeit für den Kunden ────────────────────────────────────────────

/** Arten, die sich für den Kunden eignen. Telefonnotizen, E-Mails und Systemeinträge bleiben intern. */
export const PUBLISHABLE_ACTIVITY_TYPES: readonly ActivityType[] = ["NOTE", "MEETING", "DECISION", "COMMITMENT", "CUSTOMER_REQUEST", "FILE", "STATUS"];

export function isPublishableActivity(activity: { type: string; linkUrl: string | null }): boolean {
  if (!(PUBLISHABLE_ACTIVITY_TYPES as readonly string[]).includes(activity.type)) return false;
  const link = activity.linkUrl ?? "";
  // Rechnungen und Zahlungen erreichen den Kunden über die Belege im Portal, nicht über den Verlauf.
  if (link.startsWith("/finanzen")) return false;
  // Einträge der Dateiablage folgen der Datei: Sichtbar wird sie über „Für Kunden veröffentlichen“
  // – ein Hinweis auf eine Datei, die der Kunde nicht öffnen kann, hilft ihm nicht.
  if (link.startsWith("/api/dateien/") || link.includes("/dateien?datei=")) return false;
  return true;
}

/** Macht einen Eintrag bewusst im Kundenportal sichtbar. Wer und wann, steht im Protokoll. */
export async function publishActivity(activityId: string, actor: { userId: string; label: string }) {
  const activity = await db.activity.findUnique({ where: { id: activityId } });
  if (!activity) throw new ActionError("Der Eintrag wurde nicht gefunden.");
  if (activity.visibility === "CLIENT") return activity;
  if (!isPublishableActivity(activity)) throw new ActionError("Einträge dieser Art bleiben intern und lassen sich nicht für den Kunden sichtbar machen.");
  const updated = await db.activity.update({ where: { id: activity.id }, data: { visibility: "CLIENT", publishedAt: new Date(), publishedById: actor.userId } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "activity.published", entityType: "Activity", entityId: activity.id, summary: `Verlaufseintrag für den Kunden sichtbar gemacht: ${activity.title}`, before: { visibility: "INTERNAL" }, after: { visibility: "CLIENT" }, companyId: activity.companyId, orderId: activity.orderId });
  return updated;
}

/** Nimmt die Sichtbarkeit zurück. Was der Kunde selbst geschrieben hat, bleibt für ihn sichtbar. */
export async function unpublishActivity(activityId: string, actor: { userId: string; label: string }) {
  const activity = await db.activity.findUnique({ where: { id: activityId } });
  if (!activity) throw new ActionError("Der Eintrag wurde nicht gefunden.");
  if (activity.visibility !== "CLIENT") return activity;
  if (activity.authorContactId) throw new ActionError("Diesen Eintrag hat der Kunde selbst geschrieben – er bleibt für ihn sichtbar.");
  const updated = await db.activity.update({ where: { id: activity.id }, data: { visibility: "INTERNAL", publishedAt: null, publishedById: null } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "activity.unpublished", entityType: "Activity", entityId: activity.id, summary: `Verlaufseintrag wieder intern: ${activity.title}`, before: { visibility: "CLIENT", publishedAt: activity.publishedAt }, after: { visibility: "INTERNAL" }, companyId: activity.companyId, orderId: activity.orderId });
  return updated;
}
