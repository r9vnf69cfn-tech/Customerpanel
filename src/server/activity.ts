import "server-only";
import { db, type Db } from "@/lib/db";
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
