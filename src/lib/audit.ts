import "server-only";
import { db, type Db } from "@/lib/db";

export interface AuditInput {
  actorUserId?: string | null;
  actorContactId?: string | null;
  actorLabel?: string | null;
  action: string;
  entityType: string;
  entityId: string;
  summary: string;
  before?: unknown;
  after?: unknown;
  companyId?: string | null;
  orderId?: string | null;
}

/** Schreibt einen Protokolleintrag. Innerhalb einer Transaktion den Transaktions-Client übergeben. */
export async function audit(input: AuditInput, client: Db = db): Promise<void> {
  await client.auditLog.create({
    data: {
      actorUserId: input.actorUserId ?? null,
      actorContactId: input.actorContactId ?? null,
      actorLabel: input.actorLabel ?? null,
      action: input.action,
      entityType: input.entityType,
      entityId: input.entityId,
      summary: input.summary,
      before: input.before === undefined ? undefined : (JSON.parse(JSON.stringify(input.before)) as object),
      after: input.after === undefined ? undefined : (JSON.parse(JSON.stringify(input.after)) as object),
      companyId: input.companyId ?? null,
      orderId: input.orderId ?? null,
    },
  });
}

/** Liefert nur die Felder, die sich zwischen zwei Ständen unterscheiden. */
export function changedFields<T extends Record<string, unknown>>(before: T, after: Partial<T>): { before: Partial<T>; after: Partial<T> } | null {
  const b: Partial<T> = {};
  const a: Partial<T> = {};
  for (const key of Object.keys(after) as (keyof T)[]) {
    const left = before[key];
    const right = after[key];
    if (JSON.stringify(left) !== JSON.stringify(right)) {
      b[key] = left;
      a[key] = right;
    }
  }
  return Object.keys(a).length ? { before: b, after: a } : null;
}
