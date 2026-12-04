import "server-only";
import { notFound } from "next/navigation";
import { cache } from "react";
import { orderScope } from "@/lib/access";
import { today } from "@/lib/dates";
import { db } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import { requireStaff } from "@/lib/session";
import { openBlockers } from "@/server/blockers";

/**
 * Kopf der Auftragsakte. Je Anfrage einmal geladen und von Rahmen und Reitern gemeinsam genutzt.
 * Die Sichtbarkeit richtet sich nach `orderScope`: Wer den Auftrag nicht sehen darf, erhält
 * „nicht gefunden“ – auch bei direktem Aufruf der Adresse.
 */
export const loadOrderFile = cache(async (orderId: string) => {
  const user = await requireStaff();
  const order = await db.order.findFirst({
    where: { id: orderId, ...orderScope(user) },
    include: {
      company: { select: { id: true, name: true, number: true } },
      brand: { select: { id: true, name: true } },
      leadUser: { select: { id: true, name: true, title: true } },
      items: { orderBy: { sortOrder: "asc" }, include: { contract: { select: { id: true, number: true, status: true } } } },
      members: { include: { user: { select: { id: true, name: true, title: true, role: true, active: true } } }, orderBy: { user: { name: "asc" } } },
      contacts: { include: { contact: { select: { id: true, firstName: true, lastName: true, position: true, email: true, phone: true, archivedAt: true, user: { select: { id: true } } } } } },
      milestones: { where: { status: { not: "CANCELLED" } }, orderBy: [{ plannedDate: "asc" }, { sortOrder: "asc" }] },
    },
  });
  if (!order) notFound();
  const perms = {
    manage: hasPermission(user, "orders.manage"),
    tasks: hasPermission(user, "tasks.manage"),
    approvals: hasPermission(user, "approvals.manage"),
    publish: hasPermission(user, "portal.publish"),
    finance: hasPermission(user, "finance.view"),
    financePrepare: hasPermission(user, "finance.prepare"),
    margins: hasPermission(user, "finance.margins"),
    customers: hasPermission(user, "customers.view"),
  };
  return { user, order, perms, today: today() };
});

export type OrderFile = Awaited<ReturnType<typeof loadOrderFile>>;

/** Offene Blockierungen des Auftrags, je Anfrage einmal ermittelt. */
export const loadOrderBlockers = cache(async (orderId: string) => openBlockers(db, { orderId }));

/** Zähler an den Reitern: was in diesem Auftrag gerade offen ist. */
export const loadOrderCounts = cache(async (orderId: string) => {
  const [tasks, material, queries, approvals, changes] = await Promise.all([
    db.task.count({ where: { orderId, status: { in: ["TODO", "DOING", "REVIEW"] } } }),
    db.materialRequest.count({ where: { orderId, required: true, status: { in: ["REQUESTED", "RECEIVED", "UNSUITABLE", "REPLACEMENT_REQUESTED"] } } }),
    db.query.count({ where: { orderId, status: "OPEN" } }),
    db.approvalRequest.count({ where: { orderId, status: "OPEN" } }),
    db.changeRequest.count({ where: { orderId, status: { in: ["DRAFT", "OFFERED"] } } }),
  ]);
  return { tasks, material: material + queries, approvals, changes };
});

/** Der nächste feste Termin: Meilenstein oder Besprechung – was früher liegt. */
export const loadNextDate = cache(async (orderId: string) => {
  const now = new Date();
  const [milestone, meeting] = await Promise.all([
    db.milestone.findFirst({ where: { orderId, status: "PLANNED", plannedDate: { not: null } }, orderBy: { plannedDate: "asc" } }),
    db.meeting.findFirst({ where: { orderId, status: "PLANNED", scheduledAt: { gte: now } }, orderBy: { scheduledAt: "asc" } }),
  ]);
  return { milestone, meeting };
});
