import "server-only";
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
