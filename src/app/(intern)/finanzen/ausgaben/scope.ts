import "server-only";
import { companyScope, orderScope } from "@/lib/access";
import { db } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import { ActionError, type SessionUser } from "@/lib/session";
import type { Prisma } from "@/generated/prisma/client";

/**
 * Ausgaben, die ein interner Benutzer sehen darf. Wer nicht alle Aufträge und Kunden sieht, sieht
 * die Ausgaben seiner Aufträge und seiner Kunden – allgemeine Ausgaben der Agentur nicht.
 * (Innerhalb von `OR` stehen die Filter hinter `is`; ein leerer Filter träfe dort nie zu.)
 */
export function expenseScope(user: SessionUser): Prisma.ExpenseWhereInput {
  if (hasPermission(user, "orders.view_all") && hasPermission(user, "customers.view")) return {};
  return { OR: [{ order: { is: orderScope(user) } }, { orderId: null, company: { is: companyScope(user) } }] };
}

export async function assertExpenseAccess(user: SessionUser, expenseId: string): Promise<void> {
  const found = await db.expense.findFirst({ where: { AND: [{ id: expenseId }, expenseScope(user)] }, select: { id: true } });
  if (!found) throw new ActionError("Diese Ausgabe ist nicht vorhanden oder für Sie nicht freigeschaltet.");
}
