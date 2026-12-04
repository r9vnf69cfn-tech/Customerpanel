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
import { parseDeliverables, parsePaymentPlan, validatePaymentPlan, type PaymentPlanStep } from "@/server/template-types";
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
  if (before?.portalAccess && !input.rights.portalAccess) {
    const remaining = await db.orderContact.count({ where: { orderId: order.id, contactId: { not: contact.id }, portalAccess: true, contact: { archivedAt: null } } });
    if (remaining === 0) throw new ActionError("Mindestens ein Kontakt mit Portalzugang muss dem Auftrag zugeordnet bleiben.");
  }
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

export interface TemplateNote {
  templateId: string;
  templateName: string;
  versionNo: number;
  text: string;
}

export interface ClosingNotes {
  /** Abschlussvermerk: ein Satz dazu, was übergeben und was vereinbart wurde. */
  summary?: string;
  wentWell?: string;
  improve?: string;
  followUp?: string;
  /** Rückmeldung des Kunden zum Projekt, wie sie bei uns ankam. */
  customerFeedback?: string;
  /** Vorschläge zur Verbesserung der verwendeten Vorlagen – je Vorlage und Fassung. */
  templateNotes?: TemplateNote[];
}

export function parseClosingNotes(raw: unknown): ClosingNotes {
  if (!raw || typeof raw !== "object") return {};
  const r = raw as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === "string" && v.trim() ? v : undefined);
  const notes = Array.isArray(r.templateNotes)
    ? (r.templateNotes as Record<string, unknown>[])
        .filter((n) => n && typeof n.templateId === "string" && typeof n.text === "string" && (n.text as string).trim())
        .map((n) => ({ templateId: n.templateId as string, templateName: typeof n.templateName === "string" ? n.templateName : "", versionNo: typeof n.versionNo === "number" ? n.versionNo : 0, text: n.text as string }))
    : [];
  return { summary: text(r.summary), wentWell: text(r.wentWell), improve: text(r.improve), followUp: text(r.followUp), customerFeedback: text(r.customerFeedback), ...(notes.length ? { templateNotes: notes } : {}) };
}

/** Rückblick festhalten – vor oder nach dem Abschluss. Ändert nichts am Zustand des Auftrags. */
export async function saveClosingNotes(input: { orderId: string; notes: ClosingNotes }, actor: OrderActor) {
  const order = await db.order.findUnique({ where: { id: input.orderId } });
  if (!order) throw new ActionError("Der Auftrag wurde nicht gefunden.");
  const before = parseClosingNotes(order.closingNotes);
  const after = parseClosingNotes(input.notes);
  if (JSON.stringify(before) === JSON.stringify(after)) return { changed: false };
  await db.order.update({ where: { id: order.id }, data: { closingNotes: after as object } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "order.closing_notes", entityType: "Order", entityId: order.id, summary: `Rückblick zu Auftrag ${order.number} festgehalten`, before, after, companyId: order.companyId, orderId: order.id });
  return { changed: true };
}

export interface UsedTemplate {
  templateId: string;
  templateName: string;
  versionNo: number;
  /** Aktuell veröffentlichte Fassung der Vorlage – weicht sie ab, wurde die Vorlage seit der Anlage geändert. */
  currentVersionNo: number | null;
  items: string[];
}

/** Die Vorlagen, nach denen dieser Auftrag angelegt wurde – mit der damals gültigen Fassung. */
export async function usedTemplates(client: Db, orderId: string): Promise<UsedTemplate[]> {
  const items = await client.orderItem.findMany({
    where: { orderId, templateVersionId: { not: null }, status: { not: "CANCELLED" } },
    orderBy: { sortOrder: "asc" },
    select: { title: true, templateVersion: { select: { versionNo: true, template: { select: { id: true, name: true, versions: { where: { status: "PUBLISHED" }, orderBy: { versionNo: "desc" }, take: 1, select: { versionNo: true } } } } } } },
  });
  const out = new Map<string, UsedTemplate>();
  for (const item of items) {
    const v = item.templateVersion;
    if (!v) continue;
    const key = `${v.template.id}:${v.versionNo}`;
    const row = out.get(key) ?? { templateId: v.template.id, templateName: v.template.name, versionNo: v.versionNo, currentVersionNo: v.template.versions[0]?.versionNo ?? null, items: [] };
    row.items.push(item.title);
    out.set(key, row);
  }
  return [...out.values()];
}

/**
 * Wiedervorlage für einen Folgeauftrag. Je Auftrag gibt es eine offene Wiedervorlage; ein
 * zweiter Aufruf ändert Termin und Notiz der vorhandenen (die Regel „Projekt beendet“ legt
 * dann keine weitere an).
 */
export async function planFollowUp(input: { orderId: string; dueDate: Date; note?: string | null }, actor: OrderActor) {
  const order = await db.order.findUnique({ where: { id: input.orderId }, include: { company: { select: { name: true } } } });
  if (!order) throw new ActionError("Der Auftrag wurde nicht gefunden.");
  if (isoDay(input.dueDate) < isoDay(today())) throw new ActionError("Die Wiedervorlage liegt in der Vergangenheit.", { dueDate: "Bitte ein künftiges Datum wählen." });
  const existing = await db.activity.findFirst({ where: { orderId: order.id, type: "COMMITMENT", doneAt: null, title: { startsWith: "Folgeauftrag ansprechen" } } });
  const body = input.note?.trim() || `Anschluss an „${order.title}“.`;
  if (existing) {
    await db.activity.update({ where: { id: existing.id }, data: { dueDate: input.dueDate, body, ownerUserId: existing.ownerUserId ?? order.leadUserId ?? actor.userId } });
    return { activityId: existing.id, created: false };
  }
  const activity = await logActivity({ type: "COMMITMENT", title: `Folgeauftrag ansprechen: ${order.company.name}`, body, orderId: order.id, companyId: order.companyId, authorUserId: actor.userId, authorLabel: actor.label, dueDate: input.dueDate, ownerUserId: order.leadUserId ?? actor.userId, linkUrl: `/kunden/${order.companyId}`, linkLabel: "Kundenakte öffnen" });
  return { activityId: activity.id, created: true };
}

// ── Übergabepaket ──────────────────────────────────────────────────────────

export const HANDOVER_KINDS = ["Datei", "Anleitung", "Zugang", "Zuständigkeit", "Wartung"] as const;

export interface HandoverInput {
  kind: string;
  title: string;
  description?: string;
  fileId?: string | null;
  url?: string | null;
}

async function openOrder(orderId: string) {
  const order = await db.order.findUnique({ where: { id: orderId } });
  if (!order) throw new ActionError("Der Auftrag wurde nicht gefunden.");
  if (order.status === "CANCELLED") throw new ActionError("Dieser Auftrag ist storniert.");
  return order;
}

/** Was nach Art des Auftrags üblicherweise übergeben wird. Vorschläge – angelegt wird erst auf Wunsch. */
export async function handoverSuggestions(client: Db, orderId: string): Promise<HandoverInput[]> {
  const order = await client.order.findUnique({
    where: { id: orderId },
    include: {
      items: { where: { status: { not: "CANCELLED" } }, select: { domain: true, costKind: true } },
      contracts: { where: { status: { in: ["ACTIVE", "PAUSED"] } }, select: { title: true, number: true } },
      accessGrants: { where: { status: "ACTIVE" }, select: { id: true } },
    },
  });
  if (!order) return [];
  const has = (domain: string) => order.items.some((i) => i.domain === domain && i.costKind === "FEE");
  const out: HandoverInput[] = [{ kind: "Datei", title: "Finale Dateien im Kundenportal bereitstellen", description: "Was der Kunde behalten soll: Quelldateien, Exporte, Bildrechte." }];
  if (has("WEBSITE")) {
    out.push({ kind: "Zugang", title: "Zugang zum Redaktionssystem übergeben", description: "Eigenes Benutzerkonto für den Kunden, per Einladung – kein Passwort per E-Mail." });
    out.push({ kind: "Anleitung", title: "Kurzanleitung: Inhalte selbst pflegen" });
    out.push({ kind: "Zuständigkeit", title: "Domain und Hosting: wer verlängert, wer zahlt?" });
  }
  if (has("GOOGLE_ADS") || has("META_ADS")) out.push({ kind: "Zuständigkeit", title: "Eigentum und Administration der Werbekonten bestätigen" });
  if (order.accessGrants.length) out.push({ kind: "Zugang", title: `Aktive Zugänge prüfen (${order.accessGrants.length})`, description: "Was bleibt bestehen, was wird entzogen?" });
  if (order.contracts.length) out.push(...order.contracts.map((c) => ({ kind: "Wartung", title: `Betreuung läuft weiter: ${c.title}`, description: `Vertrag ${c.number}` })));
  else if (has("WEBSITE")) out.push({ kind: "Wartung", title: "Wartungsvereinbarung klären", description: "Updates, Sicherungen und Reaktionszeiten – oder ausdrücklich ohne Wartung." });
  out.push({ kind: "Zuständigkeit", title: "Ansprechperson nach dem Abschluss benennen" });
  return out;
}

export async function addHandoverItem(input: HandoverInput & { orderId: string }, actor: OrderActor) {
  const order = await openOrder(input.orderId);
  const title = input.title.trim();
  if (!title) throw new ActionError("Bitte benennen Sie, was übergeben wird.", { title: "Bezeichnung fehlt." });
  const url = input.url?.trim() || null;
  if (url && !/^https?:\/\/\S+$/i.test(url)) throw new ActionError("Bitte eine vollständige Adresse angeben (https://…).", { url: "Keine gültige Adresse." });
  if (input.fileId) {
    const file = await db.fileAsset.findFirst({ where: { id: input.fileId, orderId: order.id, deletedAt: null }, select: { id: true } });
    if (!file) throw new ActionError("Diese Datei gehört nicht zum Auftrag.", { fileId: "Bitte eine Datei des Auftrags wählen." });
  }
  const duplicate = await db.handoverItem.findFirst({ where: { orderId: order.id, title } });
  if (duplicate) return { item: duplicate, created: false };
  const sortOrder = await db.handoverItem.count({ where: { orderId: order.id } });
  const item = await db.handoverItem.create({ data: { orderId: order.id, kind: (HANDOVER_KINDS as readonly string[]).includes(input.kind) ? input.kind : "Datei", title, description: input.description?.trim() ?? "", fileId: input.fileId ?? null, url, sortOrder } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "order.handover_added", entityType: "HandoverItem", entityId: item.id, summary: `Übergabe ergänzt: ${item.title}`, companyId: order.companyId, orderId: order.id });
  return { item, created: true };
}

/** Übernimmt die Vorschläge, die noch nicht im Übergabepaket stehen. */
export async function addSuggestedHandover(orderId: string, actor: OrderActor): Promise<number> {
  let created = 0;
  for (const suggestion of await handoverSuggestions(db, orderId)) {
    const result = await addHandoverItem({ ...suggestion, orderId }, actor);
    if (result.created) created++;
  }
  return created;
}

export async function setHandoverDone(input: { itemId: string; done: boolean }, actor: OrderActor) {
  const item = await db.handoverItem.findUnique({ where: { id: input.itemId }, include: { order: { select: { companyId: true } } } });
  if (!item) throw new ActionError("Der Punkt wurde nicht gefunden.");
  if (item.done === input.done) return item;
  const updated = await db.handoverItem.update({ where: { id: item.id }, data: { done: input.done } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: input.done ? "order.handover_done" : "order.handover_reopened", entityType: "HandoverItem", entityId: item.id, summary: `Übergabe „${item.title}“ ${input.done ? "erledigt" : "wieder offen"}`, companyId: item.order.companyId, orderId: item.orderId });
  return updated;
}

export async function removeHandoverItem(itemId: string, actor: OrderActor) {
  const item = await db.handoverItem.findUnique({ where: { id: itemId }, include: { order: { select: { companyId: true } } } });
  if (!item) return;
  if (item.publishedAt) throw new ActionError("Dieser Punkt wurde dem Kunden bereits mitgeteilt und bleibt deshalb stehen.");
  await db.handoverItem.delete({ where: { id: item.id } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "order.handover_removed", entityType: "HandoverItem", entityId: item.id, summary: `Übergabe „${item.title}“ entfernt`, companyId: item.order.companyId, orderId: item.orderId });
}

/**
 * Teilt dem Kunden die erledigten Punkte der Übergabe mit: ein Eintrag im Projektverlauf des
 * Portals. Jeder Punkt wird genau einmal mitgeteilt; Dateien müssen zuvor für den Kunden
 * freigegeben sein.
 */
export async function publishHandover(orderId: string, actor: OrderActor) {
  const order = await openOrder(orderId);
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${order.id} FOR UPDATE`;
    const items = await tx.handoverItem.findMany({ where: { orderId: order.id, done: true, publishedAt: null }, orderBy: { sortOrder: "asc" } });
    if (items.length === 0) return { published: 0 };
    const fileIds = items.map((i) => i.fileId).filter((id): id is string => !!id);
    const files = fileIds.length ? await tx.fileAsset.findMany({ where: { id: { in: fileIds } }, select: { id: true, originalName: true, visibility: true, publishedAt: true, deletedAt: true } }) : [];
    const hidden = files.filter((f) => f.deletedAt || f.visibility !== "CLIENT" || !f.publishedAt);
    if (hidden.length) throw new ActionError(`Noch nicht für den Kunden freigegeben: ${hidden.map((f) => f.originalName).join(", ")}. Bitte zuerst unter „Dateien“ freigeben.`);
    const now = new Date();
    await tx.handoverItem.updateMany({ where: { id: { in: items.map((i) => i.id) } }, data: { publishedAt: now } });
    const lines = items.map((i) => {
      const file = files.find((f) => f.id === i.fileId);
      return `– ${i.title}${i.description ? `: ${i.description}` : ""}${file ? ` (Datei: ${file.originalName})` : ""}${i.url ? ` ${i.url}` : ""}`;
    });
    await logActivity({ type: "STATUS", title: `Übergabe: ${items.length === 1 ? "1 Punkt" : `${items.length} Punkte`} für Sie zusammengestellt`, body: lines.join("\n"), orderId: order.id, authorUserId: actor.userId, authorLabel: actor.label, clientVisible: true }, tx);
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "order.handover_published", entityType: "Order", entityId: order.id, summary: `Übergabe zu Auftrag ${order.number} dem Kunden mitgeteilt (${items.length})`, after: { items: items.map((i) => i.title) }, companyId: order.companyId, orderId: order.id }, tx);
    return { published: items.length };
  });
}

// ── Umfang: Stand je Leistung ──────────────────────────────────────────────

export interface ItemLedger {
  orderItemId: string;
  deliverablesTotal: number;
  /** Dem Kunden vorgelegt (wartet auf Freigabe, Änderung verlangt, freigegeben oder übergeben). */
  deliverablesPresented: number;
  deliverablesApproved: number;
  /** Verbrauchte Korrekturrunden, die auf die enthaltenen zählen. */
  revisionsUsed: number;
  /** Noch nicht fällige Positionen des Zahlungsplans. */
  plannedCents: number;
  /** Bereit zur Abrechnung, aber noch auf keiner ausgestellten Rechnung. */
  readyCents: number;
  /** Auf ausgestellten Rechnungen (netto). */
  invoicedCents: number;
  /** Bezahlter Nettoanteil; Zahlungen werden anteilig auf die Positionen einer Rechnung verteilt. */
  paidCents: number;
}

const PRESENTED_STATES = ["AWAITING_APPROVAL", "CHANGES_REQUESTED", "APPROVED", "DELIVERED"];
const APPROVED_STATES = ["APPROVED", "DELIVERED"];

/**
 * Stand je Leistung, getrennt nach geliefert, abgenommen, abrechenbar, berechnet und bezahlt.
 * Werbebudget hat keinen Abrechnungsstand: Es ist kein Honorar der Agentur.
 */
export async function orderLedger(client: Db, orderId: string): Promise<Map<string, ItemLedger>> {
  const [items, billables] = await Promise.all([
    client.orderItem.findMany({
      where: { orderId },
      select: { id: true, deliverables: { select: { status: true } }, revisionRounds: { where: { countsAgainstIncluded: true }, select: { id: true } } },
    }),
    client.billableItem.findMany({
      where: { orderId, orderItemId: { not: null }, status: { not: "CANCELLED" }, costKind: { not: "MEDIA_BUDGET" } },
      select: { orderItemId: true, status: true, netCents: true, invoiceLines: { where: { invoice: { status: { in: ["ISSUED", "PARTIALLY_PAID", "PAID"] }, type: { not: "CANCELLATION" } } }, select: { invoice: { select: { grossCents: true, paidCents: true } } }, take: 1 } },
    }),
  ]);
  const out = new Map<string, ItemLedger>();
  for (const item of items) {
    out.set(item.id, {
      orderItemId: item.id,
      deliverablesTotal: item.deliverables.length,
      deliverablesPresented: item.deliverables.filter((d) => PRESENTED_STATES.includes(d.status)).length,
      deliverablesApproved: item.deliverables.filter((d) => APPROVED_STATES.includes(d.status)).length,
      revisionsUsed: item.revisionRounds.length,
      plannedCents: 0,
      readyCents: 0,
      invoicedCents: 0,
      paidCents: 0,
    });
  }
  for (const b of billables) {
    const row = out.get(b.orderItemId!);
    if (!row) continue;
    if (b.status === "PLANNED") row.plannedCents += b.netCents;
    else if (b.status === "READY") row.readyCents += b.netCents;
    else if (b.status === "INVOICED") {
      row.invoicedCents += b.netCents;
      const invoice = b.invoiceLines[0]?.invoice;
      if (invoice && invoice.grossCents > 0) row.paidCents += Math.round((b.netCents * Math.min(invoice.paidCents, invoice.grossCents)) / invoice.grossCents);
    }
  }
  return out;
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
  const notes = parseClosingNotes(input.notes ?? order.closingNotes);
  const updated = await db.$transaction(async (tx) => {
    await tx.orderItem.updateMany({ where: { orderId: order.id, billing: "ONE_TIME", costKind: { not: "MEDIA_BUDGET" }, status: { notIn: ["ACCEPTED", "CANCELLED"] } }, data: { status: "ACCEPTED", endDate: today() } });
    await tx.deliverable.updateMany({ where: { orderId: order.id, status: "APPROVED" }, data: { status: "DELIVERED", deliveredAt: new Date() } });
    return tx.order.update({ where: { id: order.id }, data: { status: "COMPLETED", completedAt: new Date(), closingNotes: notes as object, nextStep: null, nextStepDue: null, lockVersion: { increment: 1 } } });
  });
  const readyCount = await refreshBillables(db, order.id, new Date());
  await logActivity({ type: "STATUS", title: "Auftrag abgeschlossen", body: [notes.summary ?? "", notes.wentWell ? `Gut gelaufen: ${notes.wentWell}` : "", notes.improve ? `Beim nächsten Mal: ${notes.improve}` : ""].filter(Boolean).join("\n"), orderId: order.id, authorUserId: actor.userId, authorLabel: actor.label });
  await logActivity({ type: "STATUS", title: "Projekt abgeschlossen", body: "Alle Dateien bleiben im Kundenportal verfügbar.", orderId: order.id, authorUserId: actor.userId, authorLabel: actor.label, clientVisible: true });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "order.completed", entityType: "Order", entityId: order.id, summary: `Auftrag ${order.number} abgeschlossen`, after: { notes, readyCount }, companyId: order.companyId, orderId: order.id });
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
  /** Hauptansprechpartner beim Kunden; ohne Angabe der Hauptkontakt der Firma. */
  primaryContactId?: string | null;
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

export const PAYMENT_PLAN_CHOICES = ["vorgabe", "anzahlung", "abschluss"] as const;
export type PaymentPlanChoice = (typeof PAYMENT_PLAN_CHOICES)[number];

/**
 * Zahlungsplan aus der Auswahl im Auftragsassistenten. „vorgabe“ liefert keinen eigenen Plan:
 * dann gilt der Zahlungsplan der Leistung bzw. eine Rechnung bei Abschluss.
 */
export function paymentPlanFromChoice(choice: PaymentPlanChoice, depositPercent: number): PaymentPlanStep[] {
  if (choice === "abschluss") return [{ label: "Rechnung bei Abschluss", percentBp: 10000, trigger: "COMPLETION" }];
  if (choice === "anzahlung") {
    if (!Number.isInteger(depositPercent) || depositPercent < 1 || depositPercent > 99) throw new ActionError("Die Anzahlung liegt zwischen 1 und 99 %.", { deposit: "Zwischen 1 und 99 %." });
    return [
      { label: `Anzahlung ${depositPercent} %`, percentBp: depositPercent * 100, trigger: "ORDER_START" },
      { label: "Schlussrechnung", percentBp: 10000 - depositPercent * 100, trigger: "COMPLETION" },
    ];
  }
  return [];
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
  if (input.primaryContactId) {
    const contact = await db.contact.findFirst({ where: { id: input.primaryContactId, companyId: company.id, archivedAt: null }, select: { id: true } });
    if (!contact) throw new ActionError("Dieser Kontakt gehört nicht zum Kunden.", { primaryContactId: "Bitte einen Kontakt des Kunden wählen." });
  }
  if (input.leadUserId) {
    const lead = await db.user.findFirst({ where: { id: input.leadUserId, active: true, role: { in: ["OWNER", "PROJECT_LEAD", "STAFF"] } }, select: { id: true } });
    if (!lead) throw new ActionError("Verantwortlich kann nur eine aktive Person aus der Agentur sein.", { leadUserId: "Bitte eine Person wählen." });
  }
  const planError = input.paymentPlan?.length ? validatePaymentPlan(input.paymentPlan) : null;
  if (planError) throw new ActionError(planError);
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
          primaryContactId: input.primaryContactId ?? null,
        },
        plan,
      );
    },
    { timeout: 30000, maxWait: 10000 },
  );
  if (isoDay(input.startDate) <= isoDay(today())) await startOrder(order.id, actor);
  return order;
}
