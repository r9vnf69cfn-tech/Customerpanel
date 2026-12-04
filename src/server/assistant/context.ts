import "server-only";
import { companyScope, orderScope } from "@/lib/access";
import { redactText } from "@/lib/activity-view";
import { db } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import type { SessionUser } from "@/lib/session";
import type { Prisma } from "@/generated/prisma/client";

// Assistent: gemeinsamer Rahmen. Jede Zusammenstellung beginnt hier – der Kunde und seine
// Aufträge werden mit denselben Zugriffsfiltern geladen wie in der Oberfläche. Was eine Person
// dort nicht sieht, kommt in keiner Zusammenstellung vor (und damit auch nie bei einem
// KI-Anbieter an).

export interface AssistantOrder {
  id: string;
  number: string;
  title: string;
  status: string;
}

export interface AssistantContext {
  company: { id: string; name: string };
  /** Ganze Kundenakte (Recht „Kunden ansehen“); sonst nur der Ausschnitt zu den eigenen Aufträgen. */
  full: boolean;
  /** Alle Aufträge dieses Kunden, die die Person sehen darf. */
  orders: AssistantOrder[];
  /** Gewählter Auftrag – sonst gilt die Zusammenstellung für den ganzen Kunden. */
  order: AssistantOrder | null;
  /** Aufträge, auf die sich die Zusammenstellung bezieht. */
  focusIds: string[];
}

/** Lädt Kunde und Aufträge für die anfragende Person. `null`, wenn sie keinen Zugriff hat. */
export async function resolveContext(user: SessionUser, input: { orderId?: string | null; companyId?: string | null }): Promise<AssistantContext | null> {
  let companyId = input.companyId ?? null;
  if (input.orderId) {
    const order = await db.order.findFirst({ where: { id: input.orderId, ...orderScope(user) }, select: { companyId: true } });
    if (!order) return null;
    companyId = order.companyId;
  }
  if (!companyId) return null;
  const company = await db.company.findFirst({ where: { id: companyId, ...companyScope(user) }, select: { id: true, name: true } });
  if (!company) return null;
  const orders = await db.order.findMany({
    where: { companyId: company.id, ...orderScope(user) },
    orderBy: { createdAt: "desc" },
    take: 100,
    select: { id: true, number: true, title: true, status: true },
  });
  const order = input.orderId ? (orders.find((o) => o.id === input.orderId) ?? null) : null;
  if (input.orderId && !order) return null;
  return { company, full: hasPermission(user, "customers.view"), orders, order, focusIds: order ? [order.id] : orders.map((o) => o.id) };
}

/** Verlaufseinträge im Blick: die der Aufträge und – mit ganzer Kundenakte – die des Kunden ohne Auftrag. */
export function activityScope(ctx: AssistantContext): Prisma.ActivityWhereInput {
  return { OR: [{ orderId: { in: ctx.focusIds } }, ...(ctx.full ? [{ companyId: ctx.company.id, orderId: null }] : [])] };
}

/** Besprechungen im Blick, nach derselben Regel. */
export function meetingScope(ctx: AssistantContext): Prisma.MeetingWhereInput {
  return { OR: [{ orderId: { in: ctx.focusIds } }, ...(ctx.full ? [{ companyId: ctx.company.id, orderId: null }] : [])] };
}

export interface Source {
  label: string;
  href: string;
}

export type EntryTone = "neutral" | "ok" | "warn" | "bad" | "info";

/** Eine Zeile einer Zusammenstellung. Jede Zeile nennt die Stelle, aus der sie stammt. */
export interface Entry {
  id: string;
  text: string;
  detail: string | null;
  /** Kalendertag (Frist, Termin, Datum der Entscheidung). */
  day: Date | null;
  /** Kurzer Zustand in Worten, z. B. „offen“, „erledigt am …“. */
  note: string | null;
  tone: EntryTone;
  /** Betrag in Cent – nur gesetzt, wenn die Person Finanzen sehen darf. */
  cents: number | null;
  source: Source;
}

export interface EntryGroup {
  key: string;
  title: string;
  /** Satz für den Fall, dass nichts vorliegt. */
  empty: string;
  entries: Entry[];
}

export function verlaufHref(ctx: AssistantContext, activity: { id: string; orderId: string | null }): string {
  return activity.orderId ? `/auftraege/${activity.orderId}/verlauf?eintrag=${activity.id}#eintrag-${activity.id}` : `/kunden/${ctx.company.id}/verlauf?eintrag=${activity.id}#eintrag-${activity.id}`;
}

export function orderLabel(ctx: AssistantContext, orderId: string | null): string {
  const order = orderId ? ctx.orders.find((o) => o.id === orderId) : null;
  return order ? order.number : ctx.company.name;
}

/** Kürzt lange Texte für Listen; Beträge sind vorher schon nach Recht ausgelassen. */
export function excerpt(user: SessionUser, text: string | null | undefined, max = 260): string | null {
  const clean = redactText(user, (text ?? "").replace(/\s+/g, " ").trim());
  if (!clean) return null;
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}
