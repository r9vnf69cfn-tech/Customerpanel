import "server-only";
import { companyScope, orderScope } from "@/lib/access";
import { db } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import { ActionError, type SessionUser } from "@/lib/session";
import type { Prisma } from "@/generated/prisma/client";

// Zugriffsfilter der Finanzen. Das Recht `finance.view` öffnet den Bereich; welche Belege
// jemand sieht, richtet sich zusätzlich nach den Kunden und Aufträgen, die er sehen darf.

// Achtung Prisma: Ein leerer Filter (`{}`) innerhalb von `OR` zählt als „trifft nie zu“ und macht
// die Bedingung damit strenger statt weiter. Deshalb entstehen die Bedingungen hier nur, wenn die
// Sicht des Benutzers tatsächlich eingeschränkt ist, und stehen innerhalb von `OR` hinter `is`.

/** Rechnungen, die ein interner Benutzer sehen darf. */
export function invoiceScope(user: SessionUser): Prisma.InvoiceWhereInput {
  const parts: Prisma.InvoiceWhereInput[] = [];
  if (!hasPermission(user, "customers.view")) parts.push({ company: companyScope(user) });
  if (!hasPermission(user, "orders.view_all")) parts.push({ OR: [{ orderId: null }, { order: { is: orderScope(user) } }] });
  return parts.length ? { AND: parts } : {};
}

/** Zahlungseingänge, die ein interner Benutzer sehen darf. */
export function paymentScope(user: SessionUser): Prisma.PaymentWhereInput {
  if (hasPermission(user, "customers.view")) return {};
  return { OR: [{ companyId: null }, { company: { is: companyScope(user) } }] };
}

/** Abrechenbare Positionen, die ein interner Benutzer sehen darf. */
export function billableScope(user: SessionUser): Prisma.BillableItemWhereInput {
  const parts: Prisma.OrderWhereInput[] = [];
  if (!hasPermission(user, "orders.view_all")) parts.push(orderScope(user));
  if (!hasPermission(user, "customers.view")) parts.push({ company: companyScope(user) });
  return parts.length ? { order: { AND: parts } } : {};
}

export async function assertInvoiceAccess(user: SessionUser, invoiceId: string): Promise<void> {
  const found = await db.invoice.findFirst({ where: { id: invoiceId, ...invoiceScope(user) }, select: { id: true } });
  if (!found) throw new ActionError("Diese Rechnung ist nicht vorhanden oder für Sie nicht freigeschaltet.");
}

export async function assertPaymentAccess(user: SessionUser, paymentId: string): Promise<void> {
  const found = await db.payment.findFirst({ where: { id: paymentId, ...paymentScope(user) }, select: { id: true } });
  if (!found) throw new ActionError("Diese Zahlung ist nicht vorhanden oder für Sie nicht freigeschaltet.");
}

export const financeActor = (user: SessionUser) => ({ userId: user.id, label: user.name });
