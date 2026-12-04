import "server-only";
import { audit, changedFields } from "@/lib/audit";
import { formatDay, isoDay, today } from "@/lib/dates";
import { db, type Db } from "@/lib/db";
import { ActionError, assertVersion } from "@/lib/errors";
import { logActivity } from "@/server/activity";
import { refreshBillables } from "@/server/billing";
import { emitEvent } from "@/server/events";
import { notify, notifyMany } from "@/server/notify";
import { buildOrderPlan, parseContractTerms, persistOrderPlan, type OrderPlan, type PlanItemInput } from "@/server/orders";
import { resolvePrice } from "@/server/pricing";
import { parseDeliverables, parsePaymentPlan, type PaymentPlanStep } from "@/server/template-types";
import type { OrderStatus } from "@/generated/prisma/client";

// Verwaltung eines Auftrags über seinen Lebenslauf: starten, pausieren, Leistungen abnehmen,
// abschließen – und der Auftragsassistent für Aufträge ohne vorheriges Angebot.

export interface OrderActor {
  userId: string | null;
  label: string;
}

const OPEN_STATES: OrderStatus[] = ["PREPARING", "ACTIVE", "PAUSED"];

// ── Kopf ───────────────────────────────────────────────────────────────────

export interface OrderHeaderPatch {
  title?: string;
  promisedOutcome?: string;
  leadUserId?: string | null;
  targetDate?: Date | null;
  nextStep?: string | null;
  nextStepDue?: Date | null;
  nextStepOwnerId?: string | null;
  internalNotes?: string | null;
  billingAddressId?: string | null;
  paymentTermDays?: number;
}

export async function updateOrderHeader(input: { orderId: string; patch: OrderHeaderPatch; expectedVersion?: number | null }, actor: OrderActor) {
  const order = await db.order.findUnique({ where: { id: input.orderId } });
  if (!order) throw new ActionError("Der Auftrag wurde nicht gefunden.");
  assertVersion(order.lockVersion, input.expectedVersion);
  if (input.patch.billingAddressId) {
    const address = await db.billingAddress.findFirst({ where: { id: input.patch.billingAddressId, companyId: order.companyId } });
    if (!address) throw new ActionError("Diese Rechnungsadresse gehört nicht zum Kunden.");
  }
  const diff = changedFields(order as unknown as Record<string, unknown>, input.patch as Record<string, unknown>);
  if (!diff) return order;
  const updated = await db.order.update({ where: { id: order.id }, data: { ...input.patch, lockVersion: { increment: 1 } } });
  if (input.patch.leadUserId && input.patch.leadUserId !== order.leadUserId) {
    await db.orderMember.upsert({
      where: { orderId_userId: { orderId: order.id, userId: input.patch.leadUserId } },
      create: { orderId: order.id, userId: input.patch.leadUserId, role: "Verantwortlich" },
      update: { role: "Verantwortlich" },
    });
    if (input.patch.leadUserId !== actor.userId) {
      await notify({ userId: input.patch.leadUserId, type: "ASSIGNMENT", title: `Sie sind jetzt verantwortlich: ${order.title}`, body: `Auftrag ${order.number}`, link: `/auftraege/${order.id}` });
    }
  }
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "order.updated", entityType: "Order", entityId: order.id, summary: `Auftrag ${order.number} geändert`, before: diff.before, after: diff.after, companyId: order.companyId, orderId: order.id });
  return updated;
}

// ── Team und Kundenkontakte ────────────────────────────────────────────────

export async function setOrderMember(input: { orderId: string; userId: string; role: string }, actor: OrderActor) {
  const [order, user] = await Promise.all([db.order.findUnique({ where: { id: input.orderId } }), db.user.findUnique({ where: { id: input.userId } })]);
  if (!order || !user) throw new ActionError("Auftrag oder Person wurde nicht gefunden.");
  if (user.role === "CLIENT") throw new ActionError("Kundenkontakte werden über „Ansprechpartner“ zugeordnet.");
  if (!user.active) throw new ActionError("Diese Person ist deaktiviert.");
  if (user.role === "FREELANCER") {
    // Freie Mitarbeitende arbeiten in genau einem Auftrag.
    const other = await db.orderMember.findFirst({ where: { userId: user.id, orderId: { not: order.id } }, include: { order: { select: { number: true, title: true } } } });
    if (other) throw new ActionError(`${user.name} ist bereits dem Auftrag ${other.order.number} „${other.order.title}“ zugeordnet. Freie Mitarbeitende sehen genau einen Auftrag – entfernen Sie die Zuordnung dort zuerst.`);
  }
  const member = await db.orderMember.upsert({
    where: { orderId_userId: { orderId: order.id, userId: user.id } },
    create: { orderId: order.id, userId: user.id, role: input.role || "Mitarbeit" },
    update: { role: input.role || "Mitarbeit" },
  });
  if (user.id !== actor.userId) await notify({ userId: user.id, type: "ASSIGNMENT", title: `Sie arbeiten jetzt mit an: ${order.title}`, body: `Auftrag ${order.number} · ${member.role}`, link: `/auftraege/${order.id}` });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "order.member_set", entityType: "Order", entityId: order.id, summary: `${user.name} dem Auftrag ${order.number} zugeordnet (${member.role})`, companyId: order.companyId, orderId: order.id });
  return member;
}

export async function removeOrderMember(input: { orderId: string; userId: string }, actor: OrderActor) {
  const order = await db.order.findUnique({ where: { id: input.orderId } });
  if (!order) throw new ActionError("Der Auftrag wurde nicht gefunden.");
  if (order.leadUserId === input.userId) throw new ActionError("Die verantwortliche Person kann nicht entfernt werden. Legen Sie zuerst eine andere Verantwortung fest.");
  const open = await db.task.count({ where: { orderId: order.id, assigneeId: input.userId, status: { in: ["TODO", "DOING", "REVIEW"] } } });
  if (open > 0) throw new ActionError(`Diese Person hat in diesem Auftrag noch ${open} offene Aufgabe${open === 1 ? "" : "n"}. Bitte zuerst neu zuordnen.`);
  await db.orderMember.deleteMany({ where: { orderId: order.id, userId: input.userId } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "order.member_removed", entityType: "Order", entityId: order.id, summary: `Person aus Auftrag ${order.number} entfernt`, after: { userId: input.userId }, companyId: order.companyId, orderId: order.id });
}

export interface OrderContactRights {
  roleLabel?: string | null;
  portalAccess: boolean;
  canProvideMaterial: boolean;
  canApprove: boolean;
  canApproveBudget: boolean;
  receivesInvoices: boolean;
  seesReports: boolean;
}

/** Legt fest, was ein Kundenkontakt in diesem Auftrag darf. */
export async function setOrderContact(input: { orderId: string; contactId: string; rights: OrderContactRights }, actor: OrderActor) {
  const order = await db.order.findUnique({ where: { id: input.orderId } });
  if (!order) throw new ActionError("Der Auftrag wurde nicht gefunden.");
  const contact = await db.contact.findFirst({ where: { id: input.contactId, companyId: order.companyId, archivedAt: null } });
  if (!contact) throw new ActionError("Dieser Kontakt gehört nicht zum Kunden des Auftrags.");
  const before = await db.orderContact.findUnique({ where: { orderId_contactId: { orderId: order.id, contactId: contact.id } } });
  const rights = input.rights.portalAccess ? input.rights : { ...input.rights, canProvideMaterial: false, canApprove: false, canApproveBudget: false, receivesInvoices: input.rights.receivesInvoices, seesReports: false };
  const row = await db.orderContact.upsert({
    where: { orderId_contactId: { orderId: order.id, contactId: contact.id } },
    create: { orderId: order.id, contactId: contact.id, ...rights },
    update: rights,
  });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "order.contact_rights", entityType: "Order", entityId: order.id, summary: `Befugnisse von ${contact.firstName} ${contact.lastName} im Auftrag ${order.number} festgelegt`, before: before ?? undefined, after: rights, companyId: order.companyId, orderId: order.id });
  return row;
}

export async function removeOrderContact(input: { orderId: string; contactId: string }, actor: OrderActor) {
  const order = await db.order.findUnique({ where: { id: input.orderId } });
  if (!order) throw new ActionError("Der Auftrag wurde nicht gefunden.");
  const remaining = await db.orderContact.count({ where: { orderId: order.id, contactId: { not: input.contactId }, portalAccess: true } });
  if (remaining === 0) throw new ActionError("Mindestens ein Kontakt mit Portalzugang muss dem Auftrag zugeordnet bleiben.");
  await db.orderContact.deleteMany({ where: { orderId: order.id, contactId: input.contactId } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "order.contact_removed", entityType: "Order", entityId: order.id, summary: `Kontakt aus Auftrag ${order.number} entfernt`, after: { contactId: input.contactId }, companyId: order.companyId, orderId: order.id });
}

// ── Lebenslauf ─────────────────────────────────────────────────────────────

/** Startet einen vorbereiteten Auftrag. */
export async function startOrder(orderId: string, actor: OrderActor) {
  const order = await db.order.findUnique({ where: { id: orderId } });
  if (!order) throw new ActionError("Der Auftrag wurde nicht gefunden.");
  if (order.status === "ACTIVE") return order;
  if (order.status !== "PREPARING" && order.status !== "PAUSED") throw new ActionError("Dieser Auftrag ist abgeschlossen oder storniert.");
  const resumed = order.status === "PAUSED";
  const updated = await db.order.update({ where: { id: order.id }, data: { status: "ACTIVE", lockVersion: { increment: 1 } } });
  await db.orderItem.updateMany({ where: { orderId: order.id, status: "AGREED", costKind: { not: "MEDIA_BUDGET" } }, data: { status: "IN_PROGRESS" } });
  await logActivity({ type: "STATUS", title: resumed ? "Auftrag fortgesetzt" : "Auftrag gestartet", orderId: order.id, authorUserId: actor.userId, authorLabel: actor.label, clientVisible: true });
  return updated;
}

/** Startet alle vorbereiteten Aufträge, deren Starttermin erreicht ist (zeitgesteuert). */
export async function startDueOrders(now: Date): Promise<number> {
  const day = today(undefined, now);
  const due = await db.order.findMany({ where: { status: "PREPARING", startDate: { lte: day } }, select: { id: true } });
  for (const order of due) await startOrder(order.id, { userId: null, label: "Starttermin erreicht" });
  return due.length;
}

export async function pauseOrder(input: { orderId: string; reason: string }, actor: OrderActor) {
  const order = await db.order.findUnique({ where: { id: input.orderId } });
  if (!order) throw new ActionError("Der Auftrag wurde nicht gefunden.");
  if (order.status !== "ACTIVE" && order.status !== "PREPARING") throw new ActionError("Nur laufende Aufträge können pausiert werden.");
  if (!input.reason.trim()) throw new ActionError("Bitte nennen Sie den Grund der Pause.", { reason: "Grund fehlt." });
  await db.order.update({ where: { id: order.id }, data: { status: "PAUSED", lockVersion: { increment: 1 } } });
  await logActivity({ type: "STATUS", title: "Auftrag pausiert", body: input.reason, orderId: order.id, authorUserId: actor.userId, authorLabel: actor.label });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "order.paused", entityType: "Order", entityId: order.id, summary: `Auftrag ${order.number} pausiert`, after: { reason: input.reason }, companyId: order.companyId, orderId: order.id });
}

/** Offene Punkte einer einmaligen Leistung vor der Abnahme. */
export async function itemAcceptanceIssues(client: Db, orderItemId: string): Promise<string[]> {
  const item = await client.orderItem.findUnique({
    where: { id: orderItemId },
    include: {
      deliverables: true,
      tasks: { where: { status: { in: ["TODO", "DOING", "REVIEW"] } }, select: { id: true } },
      milestones: { where: { status: "PLANNED" }, select: { title: true } },
      checklistItems: { where: { result: "OPEN" }, select: { id: true } },
    },
  });
  if (!item) return ["Die Leistung wurde nicht gefunden."];
  const issues: string[] = [];
  const openDeliverables = item.deliverables.filter((d) => d.status !== "APPROVED" && d.status !== "DELIVERED");
  if (openDeliverables.length) issues.push(`${openDeliverables.length} von ${item.deliverables.length} Liefergegenständen sind noch nicht freigegeben (${openDeliverables.slice(0, 3).map((d) => d.title).join(", ")}${openDeliverables.length > 3 ? " …" : ""}).`);
  if (item.milestones.length) issues.push(`Offene Meilensteine: ${item.milestones.map((m) => m.title).join(", ")}.`);
  if (item.tasks.length) issues.push(`${item.tasks.length} Aufgabe${item.tasks.length === 1 ? " ist" : "n sind"} noch offen.`);
  if (item.checklistItems.length) issues.push(`${item.checklistItems.length} Punkt${item.checklistItems.length === 1 ? "" : "e"} der Prüfliste sind ungeprüft.`);
  const openChanges = await client.changeRequest.count({ where: { orderId: item.orderId, domain: item.domain, status: { in: ["DRAFT", "OFFERED"] } } });
  if (openChanges) issues.push(`${openChanges} Nachtrag${openChanges === 1 ? " ist" : "e sind"} noch nicht entschieden.`);
  return issues;
}

/**
 * Nimmt eine einmalige Leistung ab. Damit werden die bei Abschluss fälligen Positionen des
 * Zahlungsplans abrechenbar. Offene Punkte verhindern die Abnahme, außer sie wird bewusst erzwungen.
 */
export async function acceptOrderItem(input: { orderItemId: string; note?: string | null; acceptedByName?: string | null; force?: boolean }, actor: OrderActor) {
  const item = await db.orderItem.findUnique({ where: { id: input.orderItemId }, include: { order: true } });
  if (!item) throw new ActionError("Die Leistung wurde nicht gefunden.");
  if (item.billing !== "ONE_TIME" || item.costKind === "MEDIA_BUDGET") throw new ActionError("Abgenommen werden einmalige Leistungen. Laufende Betreuung endet über den Vertrag.");
  if (item.status === "ACCEPTED") return { item, readyCount: 0, already: true };
  if (item.status === "CANCELLED") throw new ActionError("Diese Leistung ist storniert.");
  const issues = await itemAcceptanceIssues(db, item.id);
  if (issues.length && !input.force) throw new ActionError(`Die Leistung ist noch nicht vollständig: ${issues.join(" ")}`);
  const updated = await db.orderItem.update({ where: { id: item.id }, data: { status: "ACCEPTED", endDate: today() } });
  await db.deliverable.updateMany({ where: { orderItemId: item.id, status: "APPROVED" }, data: { status: "DELIVERED", deliveredAt: new Date() } });
  const readyCount = await refreshBillables(db, item.orderId, new Date());
  await logActivity({
    type: "STATUS",
    title: `Leistung abgenommen: ${item.title}`,
    body: [input.acceptedByName ? `Abnahme durch ${input.acceptedByName}.` : "", input.note ?? "", issues.length && input.force ? `Trotz offener Punkte abgenommen: ${issues.join(" ")}` : ""].filter(Boolean).join(" "),
    orderId: item.orderId,
    authorUserId: actor.userId,
    authorLabel: actor.label,
    clientVisible: true,
  });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "order.item_accepted", entityType: "OrderItem", entityId: item.id, summary: `„${item.title}“ abgenommen`, after: { force: !!input.force, issues }, companyId: item.order.companyId, orderId: item.orderId });
  if (readyCount > 0) {
    const accounting = await db.user.findMany({ where: { role: { in: ["ACCOUNTING", "OWNER"] }, active: true }, select: { id: true } });
    await notifyMany(accounting.map((u) => u.id), { type: "SYSTEM", title: `Abrechenbar: ${item.title}`, body: `${item.order.number} · ${readyCount} Position${readyCount === 1 ? "" : "en"} zur Abrechnung bereit.`, link: `/auftraege/${item.orderId}/finanzen` });
  }
  // Sind alle Projektleistungen abgenommen, endet der Projektteil – auch wenn eine Betreuung weiterläuft.
  const remaining = await db.orderItem.count({ where: { orderId: item.orderId, billing: "ONE_TIME", costKind: "FEE", status: { notIn: ["ACCEPTED", "CANCELLED"] } } });
  if (remaining === 0) {
    const contracts = await db.contract.count({ where: { orderId: item.orderId, status: { in: ["ACTIVE", "PAUSED"] } } });
    if (contracts > 0) await emitEvent("order.completed", { entityType: "Order", entityId: item.orderId, orderId: item.orderId, companyId: item.order.companyId, actorUserId: actor.userId, actorLabel: actor.label, data: { scope: "PROJECT_PART" } });
  }
  return { item: updated, readyCount, already: false };
}

export interface ClosingReview {
  canClose: boolean;
  blocking: string[];
  hints: string[];
  openTasks: number;
  unbilledCents: number;
  openInvoiceCents: number;
  activeAccess: number;
  runningContracts: { id: string; title: string; number: string }[];
}

/** Was vor dem Abschluss eines Auftrags noch offen ist. */
export async function closingReview(client: Db, orderId: string): Promise<ClosingReview> {
  const order = await client.order.findUnique({
    where: { id: orderId },
    include: {
      items: true,
      tasks: { where: { status: { in: ["TODO", "DOING", "REVIEW"] } }, select: { id: true } },
      billables: { where: { status: { in: ["PLANNED", "READY"] } } },
      invoices: { where: { status: { in: ["DRAFT", "ISSUED", "PARTIALLY_PAID"] } } },
      contracts: { where: { status: { in: ["ACTIVE", "PAUSED"] } }, select: { id: true, title: true, number: true } },
      accessGrants: { where: { status: "ACTIVE" }, select: { id: true } },
      changeRequests: { where: { status: { in: ["DRAFT", "OFFERED"] } }, select: { number: true } },
      approvalRequests: { where: { status: "OPEN" }, select: { title: true } },
      handoverItems: { where: { done: false }, select: { id: true } },
    },
  });
  if (!order) throw new ActionError("Der Auftrag wurde nicht gefunden.");
  const blocking: string[] = [];
  const hints: string[] = [];
  if (order.contracts.length) blocking.push(`Laufende Betreuung: ${order.contracts.map((c) => c.title).join(", ")}. Der Auftrag bleibt offen, bis der Vertrag endet – Projektleistungen können einzeln abgenommen werden.`);
  if (order.approvalRequests.length) blocking.push(`Offene Freigaben: ${order.approvalRequests.map((a) => a.title).join(", ")}.`);
  if (order.changeRequests.length) blocking.push(`Nicht entschiedene Nachträge: ${order.changeRequests.map((c) => c.number).join(", ")}.`);
  const openItems = order.items.filter((i) => i.billing === "ONE_TIME" && i.costKind === "FEE" && i.status !== "ACCEPTED" && i.status !== "CANCELLED");
  if (openItems.length) hints.push(`${openItems.length} Leistung${openItems.length === 1 ? " wird" : "en werden"} mit dem Abschluss abgenommen: ${openItems.map((i) => i.title).join(", ")}.`);
  if (order.tasks.length) hints.push(`${order.tasks.length} offene Aufgabe${order.tasks.length === 1 ? " wird" : "n werden"} beim Abschluss nicht erledigt, sondern bleiben sichtbar.`);
  if (order.handoverItems.length) hints.push(`${order.handoverItems.length} Punkt${order.handoverItems.length === 1 ? "" : "e"} der Übergabe sind noch offen.`);
  const unbilledCents = order.billables.reduce((sum, b) => sum + b.netCents, 0);
  if (unbilledCents > 0) hints.push("Es gibt noch nicht abgerechnete Positionen. Sie werden mit dem Abschluss abrechenbar.");
  const drafts = order.invoices.filter((i) => i.status === "DRAFT").length;
  if (drafts) hints.push(`${drafts} Rechnungsentwurf${drafts === 1 ? " ist" : "e sind"} noch nicht ausgestellt.`);
  const openInvoiceCents = order.invoices.filter((i) => i.status !== "DRAFT").reduce((sum, i) => sum + (i.grossCents - i.paidCents - i.creditedCents), 0);
  if (order.accessGrants.length) hints.push(`${order.accessGrants.length} aktive Zugänge sollten nach dem Abschluss geprüft werden.`);
  return { canClose: blocking.length === 0, blocking, hints, openTasks: order.tasks.length, unbilledCents, openInvoiceCents, activeAccess: order.accessGrants.length, runningContracts: order.contracts };
}

export interface ClosingNotes {
  wentWell?: string;
  improve?: string;
  followUp?: string;
}

/** Schließt einen Auftrag ab. Die Regel „Projekt beendet“ legt Übergabe und Wiedervorlage an. */
export async function completeOrder(input: { orderId: string; notes?: ClosingNotes; expectedVersion?: number | null }, actor: OrderActor) {
  const order = await db.order.findUnique({ where: { id: input.orderId } });
  if (!order) throw new ActionError("Der Auftrag wurde nicht gefunden.");
  if (order.status === "COMPLETED") return { order, readyCount: 0, already: true };
  if (order.status === "CANCELLED") throw new ActionError("Ein stornierter Auftrag kann nicht abgeschlossen werden.");
  assertVersion(order.lockVersion, input.expectedVersion);
  const review = await closingReview(db, order.id);
  if (!review.canClose) throw new ActionError(`Der Auftrag kann noch nicht abgeschlossen werden. ${review.blocking.join(" ")}`);
  const updated = await db.$transaction(async (tx) => {
    await tx.orderItem.updateMany({ where: { orderId: order.id, billing: "ONE_TIME", costKind: { not: "MEDIA_BUDGET" }, status: { notIn: ["ACCEPTED", "CANCELLED"] } }, data: { status: "ACCEPTED", endDate: today() } });
    await tx.deliverable.updateMany({ where: { orderId: order.id, status: "APPROVED" }, data: { status: "DELIVERED", deliveredAt: new Date() } });
    return tx.order.update({ where: { id: order.id }, data: { status: "COMPLETED", completedAt: new Date(), closingNotes: (input.notes ?? {}) as object, nextStep: null, nextStepDue: null, lockVersion: { increment: 1 } } });
  });
  const readyCount = await refreshBillables(db, order.id, new Date());
  await logActivity({ type: "STATUS", title: "Auftrag abgeschlossen", body: [input.notes?.wentWell ? `Gut gelaufen: ${input.notes.wentWell}` : "", input.notes?.improve ? `Beim nächsten Mal: ${input.notes.improve}` : ""].filter(Boolean).join("\n"), orderId: order.id, authorUserId: actor.userId, authorLabel: actor.label });
  await logActivity({ type: "STATUS", title: "Projekt abgeschlossen", body: "Alle Dateien bleiben im Kundenportal verfügbar.", orderId: order.id, authorUserId: actor.userId, authorLabel: actor.label, clientVisible: true });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "order.completed", entityType: "Order", entityId: order.id, summary: `Auftrag ${order.number} abgeschlossen`, after: { notes: input.notes ?? {}, readyCount }, companyId: order.companyId, orderId: order.id });
  await emitEvent("order.completed", { entityType: "Order", entityId: order.id, orderId: order.id, companyId: order.companyId, actorUserId: actor.userId, actorLabel: actor.label });
  return { order: updated, readyCount, already: false };
}

/** Storniert einen Auftrag. Noch nicht abgerechnete Positionen entfallen; ausgestellte Rechnungen bleiben. */
export async function cancelOrder(input: { orderId: string; reason: string }, actor: OrderActor) {
  const order = await db.order.findUnique({ where: { id: input.orderId }, include: { contracts: { where: { status: { in: ["ACTIVE", "PAUSED"] } } } } });
  if (!order) throw new ActionError("Der Auftrag wurde nicht gefunden.");
  if (!OPEN_STATES.includes(order.status)) throw new ActionError("Dieser Auftrag ist bereits abgeschlossen oder storniert.");
  if (!input.reason.trim()) throw new ActionError("Bitte nennen Sie den Grund der Stornierung.", { reason: "Grund fehlt." });
  if (order.contracts.length) throw new ActionError("Der Auftrag enthält einen laufenden Vertrag. Bitte kündigen Sie den Vertrag zuerst zum vereinbarten Termin.");
  const drafts = await db.invoice.count({ where: { orderId: order.id, status: "DRAFT" } });
  if (drafts) throw new ActionError("Zu diesem Auftrag gibt es Rechnungsentwürfe. Bitte verwerfen oder ausstellen Sie diese zuerst.");
  await db.$transaction(async (tx) => {
    await tx.billableItem.updateMany({ where: { orderId: order.id, status: { in: ["PLANNED", "READY"] } }, data: { status: "CANCELLED" } });
    await tx.task.updateMany({ where: { orderId: order.id, status: { in: ["TODO", "DOING", "REVIEW"] } }, data: { status: "CANCELLED" } });
    await tx.milestone.updateMany({ where: { orderId: order.id, status: "PLANNED" }, data: { status: "CANCELLED" } });
    await tx.blocker.updateMany({ where: { orderId: order.id, resolvedAt: null }, data: { resolvedAt: new Date(), note: "Auftrag storniert" } });
    await tx.orderItem.updateMany({ where: { orderId: order.id, status: { notIn: ["ACCEPTED", "DELIVERED"] } }, data: { status: "CANCELLED" } });
    await tx.order.update({ where: { id: order.id }, data: { status: "CANCELLED", completedAt: new Date(), nextStep: null, nextStepDue: null, lockVersion: { increment: 1 } } });
  });
  await logActivity({ type: "STATUS", title: "Auftrag storniert", body: input.reason, orderId: order.id, authorUserId: actor.userId, authorLabel: actor.label });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "order.cancelled", entityType: "Order", entityId: order.id, summary: `Auftrag ${order.number} storniert`, after: { reason: input.reason }, companyId: order.companyId, orderId: order.id });
}

// ── Auftragsassistent ──────────────────────────────────────────────────────

export interface ManualOrderItem {
  serviceId: string;
  quantityMilli?: number | null;
  /** Abweichender Einzelpreis; ohne Angabe gilt der Kunden- bzw. Listenpreis am Starttag. */
  unitPriceCents?: number | null;
  discountBp?: number | null;
}

export interface ManualOrderInput {
  companyId: string;
  title: string;
  startDate: Date;
  leadUserId: string | null;
  brandId?: string | null;
  items: ManualOrderItem[];
  /** Zahlungsplan für einmalige Leistungen; leer = Vorgabe der Leistung bzw. eine Rechnung bei Abschluss. */
  paymentPlan?: PaymentPlanStep[];
  paymentTermDays?: number | null;
}

async function manualPlanItems(client: Db, input: ManualOrderInput): Promise<{ items: PlanItemInput[]; paymentPlan: PaymentPlanStep[] }> {
  if (input.items.length === 0) throw new ActionError("Bitte wählen Sie mindestens eine Leistung.");
  const services = await client.service.findMany({ where: { id: { in: input.items.map((i) => i.serviceId) }, archivedAt: null } });
  const byId = new Map(services.map((s) => [s.id, s]));
  const items: PlanItemInput[] = [];
  let defaultPlan: PaymentPlanStep[] = [];
  for (const [index, row] of input.items.entries()) {
    const service = byId.get(row.serviceId);
    if (!service) throw new ActionError("Eine gewählte Leistung ist nicht mehr im Katalog.");
    const quantityMilli = row.quantityMilli ?? service.defaultQuantityMilli;
    if (service.minQuantityMilli && quantityMilli < service.minQuantityMilli) throw new ActionError(`„${service.name}“: Die Mindestmenge ist ${service.minQuantityMilli / 1000} ${service.unit}.`);
    const price = await resolvePrice(client, { serviceId: service.id, companyId: input.companyId, date: input.startDate, quantityMilli });
    const unitPriceCents = row.unitPriceCents ?? price.unitPriceCents;
    if (unitPriceCents === null) throw new ActionError(`Für „${service.name}“ gilt am ${formatDay(input.startDate)} kein Preis. Bitte einen Preis angeben oder eine Preisfassung anlegen.`);
    const terms = parseContractTerms(service.contractTerms);
    if (defaultPlan.length === 0 && service.billing === "ONE_TIME") defaultPlan = parsePaymentPlan(service.defaultPaymentPlan);
    items.push({
      ref: `m${index + 1}`,
      serviceId: service.id,
      domain: service.domain,
      title: service.name,
      description: service.description,
      quantityMilli,
      unit: service.unit,
      unitPriceCents,
      discountBp: row.discountBp ?? 0,
      taxRateBp: service.taxRateBp,
      costKind: service.costKind,
      mediaPayer: service.mediaPayer,
      billing: service.billing,
      termMonths: service.defaultTermMonths,
      plannedMinutes: service.plannedMinutes,
      internalCostRateCents: service.internalCostRateCents,
      expectedExternalCostCents: service.expectedExternalCostCents,
      includedRevisions: service.includedRevisions,
      deliverables: parseDeliverables(service.deliverables),
      contractTerms: terms,
    });
  }
  return { items, paymentPlan: input.paymentPlan && input.paymentPlan.length ? input.paymentPlan : defaultPlan };
}

/** Vorschau: was aus der Auswahl entstünde – ohne zu speichern. */
export async function previewManualOrder(client: Db, input: ManualOrderInput): Promise<OrderPlan> {
  const { items, paymentPlan } = await manualPlanItems(client, input);
  return buildOrderPlan(client, { companyId: input.companyId, startDate: input.startDate, leadUserId: input.leadUserId, items, paymentPlan });
}

/** Legt einen Auftrag ohne vorheriges Angebot an (Einzelauftrag, kombiniertes Projekt oder Monatsbetreuung). */
export async function createManualOrder(input: ManualOrderInput, actor: OrderActor) {
  if (!input.title.trim()) throw new ActionError("Bitte geben Sie dem Auftrag einen Titel.", { title: "Titel fehlt." });
  const company = await db.company.findUnique({ where: { id: input.companyId } });
  if (!company || company.archivedAt) throw new ActionError("Der Kunde wurde nicht gefunden oder ist archiviert.");
  const agency = await db.agencySettings.findUnique({ where: { id: "agency" }, select: { paymentTermDays: true } });
  const order = await db.$transaction(
    async (tx) => {
      const { items, paymentPlan } = await manualPlanItems(tx, input);
      const plan = await buildOrderPlan(tx, { companyId: input.companyId, startDate: input.startDate, leadUserId: input.leadUserId, items, paymentPlan });
      return persistOrderPlan(
        tx,
        {
          companyId: input.companyId,
          title: input.title.trim(),
          startDate: input.startDate,
          leadUserId: input.leadUserId,
          brandId: input.brandId ?? null,
          paymentTermDays: input.paymentTermDays ?? company.paymentTermDays ?? agency?.paymentTermDays ?? 14,
          actorUserId: actor.userId,
          actorLabel: actor.label,
        },
        plan,
      );
    },
    { timeout: 30000, maxWait: 10000 },
  );
  if (isoDay(input.startDate) <= isoDay(today())) await startOrder(order.id, actor);
  return order;
}
