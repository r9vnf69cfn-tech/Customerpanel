import "server-only";
import { portalOrderScope, type PortalViewer } from "@/lib/access";
import { audit } from "@/lib/audit";
import { addBusinessDays, formatDay, isoDay, toDay, today } from "@/lib/dates";
import { db, type Db } from "@/lib/db";
import { ActionError, ConflictError, assertVersion } from "@/lib/errors";
import { formatDuration, formatMoney, lineNet } from "@/lib/money";
import { nextNumber } from "@/lib/numbering";
import { logActivity } from "@/server/activity";
import { emitEvent } from "@/server/events";
import { queueMail } from "@/server/mail";
import { notifyMany, orderTeamIds } from "@/server/notify";
import { slugify } from "@/server/orders";
import type { ServiceDomain } from "@/generated/prisma/client";

// Nachträge.
//
// Ein Nachtrag beschreibt, was über den vereinbarten Umfang hinaus gewünscht wird: Leistung,
// Mehraufwand, Preis und Terminfolge. Solange er nicht dokumentiert bestätigt ist, ist er weder
// vereinbarte Leistung noch abrechenbar. Die Bestätigung führt ihn genau einmal in Umfang,
// Aufgaben und Abrechnung über – auch wenn die Übernahme mehrfach angestoßen wird.

export interface ChangeActor {
  userId: string | null;
  contactId?: string | null;
  label: string;
}

const APP_URL = () => (process.env.APP_URL ?? "http://localhost:3000").replace(/\/$/, "");

export interface ChangeInput {
  title: string;
  customerWish?: string;
  agreedScope?: string;
  addition?: string;
  serviceId?: string | null;
  domain?: ServiceDomain;
  quantityMilli?: number;
  unit?: string;
  unitPriceCents?: number;
  taxRateBp?: number;
  extraMinutes?: number | null;
  scheduleImpactDays?: number;
  deliverableTitles?: string[];
  deliverableKind?: string;
}

export function changeNet(change: { quantityMilli: number; unitPriceCents: number }): number {
  return lineNet({ quantityMilli: change.quantityMilli, unitPriceCents: change.unitPriceCents, discountBp: 0 });
}

/** Der bisher vereinbarte Umfang der betroffenen Leistung – als Ausgangspunkt für die Gegenüberstellung. */
export async function agreedScopeText(client: Db, orderId: string, domain: ServiceDomain): Promise<string> {
  const items = await client.orderItem.findMany({
    where: { orderId, domain, status: { not: "CANCELLED" }, costKind: "FEE" },
    include: { deliverables: { orderBy: { sortOrder: "asc" } } },
    orderBy: { sortOrder: "asc" },
  });
  return items
    .map((item) => {
      const list = item.deliverables.map((d) => d.title);
      const parts = [item.title];
      if (list.length) parts.push(list.length > 8 ? `${list.length} Liefergegenstände` : list.join(", "));
      if (item.includedRevisions) parts.push(`${item.includedRevisions} Korrekturschleifen`);
      return parts.join(" · ");
    })
    .join("\n");
}

export async function createChangeRequest(input: ChangeInput & { orderId: string; sourceType?: string | null; sourceId?: string | null }, actor: ChangeActor) {
  return db.$transaction(async (tx) => {
    const order = await tx.order.findUnique({ where: { id: input.orderId } });
    if (!order) throw new ActionError("Der Auftrag wurde nicht gefunden.");
    if (order.status === "COMPLETED" || order.status === "CANCELLED") throw new ActionError("Zu einem abgeschlossenen Auftrag kann kein Nachtrag angelegt werden. Bitte legen Sie einen Folgeauftrag an.");
    let service = null;
    if (input.serviceId) service = await tx.service.findUnique({ where: { id: input.serviceId } });
    const domain = input.domain ?? service?.domain ?? "OTHER";
    const number = await nextNumber(tx, "CHANGE");
    const change = await tx.changeRequest.create({
      data: {
        orderId: order.id,
        number,
        title: input.title,
        customerWish: input.customerWish ?? "",
        agreedScope: input.agreedScope ?? (await agreedScopeText(tx, order.id, domain)),
        addition: input.addition ?? "",
        serviceId: input.serviceId ?? null,
        domain,
        quantityMilli: input.quantityMilli ?? 1000,
        unit: input.unit ?? service?.unit ?? "Pauschal",
        unitPriceCents: input.unitPriceCents ?? 0,
        taxRateBp: input.taxRateBp ?? service?.taxRateBp ?? 1900,
        extraMinutes: input.extraMinutes ?? null,
        scheduleImpactDays: input.scheduleImpactDays ?? 0,
        deliverableTitles: input.deliverableTitles ?? [],
        deliverableKind: input.deliverableKind ?? "OTHER",
        sourceType: input.sourceType ?? null,
        sourceId: input.sourceId ?? null,
        createdById: actor.userId,
      },
    });
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "change.created", entityType: "ChangeRequest", entityId: change.id, summary: `Nachtrag ${number} „${change.title}“ angelegt`, orderId: order.id }, tx);
    return change;
  });
}

export async function updateChangeRequest(input: { changeId: string; patch: Partial<ChangeInput>; expectedVersion?: number | null }, actor: ChangeActor) {
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "ChangeRequest" WHERE id = ${input.changeId} FOR UPDATE`;
    const change = await tx.changeRequest.findUnique({ where: { id: input.changeId } });
    if (!change) throw new ActionError("Der Nachtrag wurde nicht gefunden.");
    if (change.status !== "DRAFT") throw new ActionError("Ein angebotener Nachtrag kann nicht mehr geändert werden. Ziehen Sie ihn zurück und legen Sie einen neuen an.");
    assertVersion(change.lockVersion, input.expectedVersion);
    const p = input.patch;
    const updated = await tx.changeRequest.update({
      where: { id: change.id },
      data: {
        ...(p.title !== undefined ? { title: p.title } : {}),
        ...(p.customerWish !== undefined ? { customerWish: p.customerWish } : {}),
        ...(p.agreedScope !== undefined ? { agreedScope: p.agreedScope } : {}),
        ...(p.addition !== undefined ? { addition: p.addition } : {}),
        ...(p.serviceId !== undefined ? { serviceId: p.serviceId } : {}),
        ...(p.domain !== undefined ? { domain: p.domain } : {}),
        ...(p.quantityMilli !== undefined ? { quantityMilli: p.quantityMilli } : {}),
        ...(p.unit !== undefined ? { unit: p.unit } : {}),
        ...(p.unitPriceCents !== undefined ? { unitPriceCents: p.unitPriceCents } : {}),
        ...(p.taxRateBp !== undefined ? { taxRateBp: p.taxRateBp } : {}),
        ...(p.extraMinutes !== undefined ? { extraMinutes: p.extraMinutes } : {}),
        ...(p.scheduleImpactDays !== undefined ? { scheduleImpactDays: p.scheduleImpactDays } : {}),
        ...(p.deliverableTitles !== undefined ? { deliverableTitles: p.deliverableTitles } : {}),
        ...(p.deliverableKind !== undefined ? { deliverableKind: p.deliverableKind } : {}),
        lockVersion: { increment: 1 },
      },
    });
    void actor;
    return updated;
  });
}

export function offerProblems(change: { title: string; addition: string; unitPriceCents: number; quantityMilli: number }): string[] {
  const problems: string[] = [];
  if (!change.title.trim()) problems.push("Der Nachtrag braucht einen Titel.");
  if (!change.addition.trim()) problems.push("Bitte beschreiben Sie, was zusätzlich geleistet wird.");
  if (change.quantityMilli <= 0) problems.push("Die Menge muss größer als null sein.");
  if (change.unitPriceCents < 0) problems.push("Der Preis darf nicht negativ sein.");
  return problems;
}

/** Legt den Nachtrag dem Kunden vor. Er bleibt unverbindlich, bis die Bestätigung dokumentiert ist. */
export async function offerChangeRequest(changeId: string, actor: ChangeActor) {
  const result = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "ChangeRequest" WHERE id = ${changeId} FOR UPDATE`;
    const change = await tx.changeRequest.findUnique({ where: { id: changeId }, include: { order: { select: { id: true, title: true, companyId: true } } } });
    if (!change) throw new ActionError("Der Nachtrag wurde nicht gefunden.");
    if (change.status !== "DRAFT") throw new ActionError("Der Nachtrag wurde bereits angeboten.");
    const problems = offerProblems(change);
    if (problems.length) throw new ActionError(problems.join(" "));
    const updated = await tx.changeRequest.update({ where: { id: change.id }, data: { status: "OFFERED", offeredAt: new Date(), offeredById: actor.userId, lockVersion: { increment: 1 } } });
    const net = changeNet(change);
    await logActivity(
      { type: "STATUS", title: `Nachtrag ${change.number} angeboten: ${change.title}`, body: change.scheduleImpactDays ? `Der Termin verschiebt sich um ${change.scheduleImpactDays} ${change.scheduleImpactDays === 1 ? "Werktag" : "Werktage"}, wenn der Nachtrag bestätigt wird.` : "Der Zeitplan bleibt unverändert.", orderId: change.orderId, authorUserId: actor.userId, authorLabel: actor.label, clientVisible: true, linkUrl: `/auftraege/${change.orderId}/umfang#nachtrag-${change.id}`, linkLabel: "Nachtrag öffnen" },
      tx,
    );
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "change.offered", entityType: "ChangeRequest", entityId: change.id, summary: `Nachtrag ${change.number} angeboten (${formatMoney(net)} netto)`, orderId: change.orderId }, tx);
    const contacts = await tx.orderContact.findMany({ where: { orderId: change.orderId, portalAccess: true, canApproveBudget: true, contact: { archivedAt: null } }, include: { contact: true } });
    return { change: updated, order: change.order, contacts: contacts.map((c) => c.contact), net };
  });
  for (const contact of result.contacts) {
    if (!contact.email) continue;
    await queueMail({
      to: contact.email,
      toName: `${contact.firstName} ${contact.lastName}`,
      templateKey: "change.offered",
      subject: "Nachtrag {nummer} zu „{auftrag}“",
      body: "Guten Tag,\n\nzu Ihrem Wunsch „{titel}“ haben wir einen Nachtrag vorbereitet: {betrag} netto.{termin}\n\nSie sehen dort, was bisher vereinbart ist, was hinzukommt und was es kostet. Erst mit Ihrer Bestätigung wird der Nachtrag Teil des Auftrags.\n\n{link}",
      vars: {
        nummer: result.change.number,
        auftrag: result.order.title,
        titel: result.change.title,
        betrag: formatMoney(result.net),
        termin: result.change.scheduleImpactDays ? ` Der Fertigstellungstermin verschiebt sich dadurch um ${result.change.scheduleImpactDays} Werktage.` : "",
        link: `${APP_URL()}/portal/auftraege/${result.order.id}/nachtraege/${result.change.id}`,
      },
      dedupeKey: `change.offered:${result.change.id}:${contact.id}`,
      relatedType: "ChangeRequest",
      relatedId: result.change.id,
      companyId: result.order.companyId,
      orderId: result.order.id,
      createdById: actor.userId,
    });
  }
  return result.change;
}

export interface ConfirmChangeInput {
  changeId: string;
  /** Wer hat bestätigt (Name der Person beim Kunden). */
  confirmedByName: string;
  /** Wie wurde bestätigt: Kundenportal, E-Mail, Telefon, vor Ort. */
  method: string;
  note?: string | null;
  /** Betrag, der dem Bestätigenden angezeigt wurde – schützt vor Bestätigung eines veralteten Stands. */
  shownNetCents?: number | null;
  expectedVersion?: number | null;
}

/**
 * Dokumentiert die Bestätigung. Die Übernahme in den Auftrag folgt über die Regel
 * „Nachtrag bestätigt“ oder – wenn sie pausiert ist – über „In Auftrag übernehmen“.
 */
export async function confirmChangeRequest(input: ConfirmChangeInput, actor: ChangeActor) {
  const change = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "ChangeRequest" WHERE id = ${input.changeId} FOR UPDATE`;
    const current = await tx.changeRequest.findUnique({ where: { id: input.changeId } });
    if (!current) throw new ActionError("Der Nachtrag wurde nicht gefunden.");
    if (current.status === "CONFIRMED") return current;
    if (current.status !== "OFFERED") throw new ConflictError(current.status === "DRAFT" ? "Der Nachtrag wurde noch nicht angeboten." : "Dieser Nachtrag ist nicht mehr offen.");
    assertVersion(current.lockVersion, input.expectedVersion);
    const net = changeNet(current);
    if (input.shownNetCents !== undefined && input.shownNetCents !== null && input.shownNetCents !== net) {
      throw new ConflictError("Der Nachtrag wurde inzwischen geändert. Bitte prüfen Sie den aktuellen Stand, bevor Sie bestätigen.");
    }
    if (!input.confirmedByName.trim()) throw new ActionError("Bitte geben Sie an, wer den Nachtrag bestätigt hat.");
    const updated = await tx.changeRequest.update({
      where: { id: current.id },
      data: { status: "CONFIRMED", confirmedAt: new Date(), confirmedByContactId: actor.contactId ?? null, confirmedByName: input.confirmedByName.trim(), confirmationMethod: input.method, confirmationNote: input.note ?? null, lockVersion: { increment: 1 } },
    });
    await audit(
      { actorUserId: actor.contactId ? null : actor.userId, actorContactId: actor.contactId ?? null, actorLabel: actor.label, action: "change.confirmed", entityType: "ChangeRequest", entityId: current.id, summary: `Nachtrag ${current.number} bestätigt von ${input.confirmedByName.trim()} (${input.method})`, after: { netCents: net, method: input.method, note: input.note ?? null }, orderId: current.orderId },
      tx,
    );
    // Verlaufseinträge nennen keinen Betrag: Im Portal sieht den Preis nur, wer über das Budget
    // entscheidet, intern nur, wer die Finanzen sieht. Der Betrag steht im Nachtrag und im Protokoll.
    await logActivity(
      { type: "DECISION", title: `Nachtrag ${current.number} bestätigt: ${current.title}`, body: `Bestätigt von ${input.confirmedByName.trim()} (${input.method}).`, orderId: current.orderId, authorUserId: actor.contactId ? null : actor.userId, authorContactId: actor.contactId ?? null, authorLabel: actor.label, clientVisible: true, linkUrl: `/auftraege/${current.orderId}/umfang#nachtrag-${current.id}`, linkLabel: "Nachtrag öffnen" },
      tx,
    );
    return updated;
  });
  if (actor.contactId) {
    await notifyMany(await orderTeamIds(change.orderId), { type: "DECISION", title: `Nachtrag ${change.number} bestätigt`, body: `${change.title} · bestätigt von ${change.confirmedByName ?? actor.label}`, link: `/auftraege/${change.orderId}/umfang#nachtrag-${change.id}` });
  }
  await emitEvent("change.confirmed", { entityType: "ChangeRequest", entityId: change.id, orderId: change.orderId, actorUserId: actor.contactId ? null : actor.userId, actorLabel: actor.label });
  return change;
}

/**
 * Übernimmt einen bestätigten Nachtrag in den Auftrag: Leistungsposition, Liefergegenstände,
 * Aufgabe, abrechenbare Position und Terminfolge. Je Nachtrag geschieht das genau einmal –
 * ein zweiter Aufruf liefert die vorhandene Position zurück.
 */
export async function applyChangeRequest(changeId: string, actor: { userId: string | null; label: string }) {
  try {
    return await db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM "ChangeRequest" WHERE id = ${changeId} FOR UPDATE`;
        const change = await tx.changeRequest.findUnique({ where: { id: changeId }, include: { order: true } });
        if (!change) throw new ActionError("Der Nachtrag wurde nicht gefunden.");
        if (change.status !== "CONFIRMED") throw new ActionError("Nur ein bestätigter Nachtrag wird Teil des Auftrags.");
        const existing = await tx.orderItem.findUnique({ where: { sourceChangeRequestId: change.id } });
        if (existing) return { orderItem: existing, applied: false };

        const net = changeNet(change);
        const service = change.serviceId ? await tx.service.findUnique({ where: { id: change.serviceId } }) : null;
        // Die bestehende Leistung desselben Bereichs: Seiten und Termine des Nachtrags gehören fachlich zu ihr.
        const base = await tx.orderItem.findFirst({
          where: { orderId: change.orderId, domain: change.domain, sourceChangeRequestId: null, costKind: "FEE", billing: "ONE_TIME", status: { not: "CANCELLED" } },
          orderBy: { sortOrder: "asc" },
          include: { sitePages: { orderBy: { sortOrder: "desc" }, take: 1 } },
        });
        const sort = await tx.orderItem.count({ where: { orderId: change.orderId } });
        const orderItem = await tx.orderItem.create({
          data: {
            orderId: change.orderId,
            sortOrder: sort,
            serviceId: change.serviceId,
            domain: change.domain,
            title: change.title,
            description: change.addition,
            quantityMilli: change.quantityMilli,
            unit: change.unit,
            unitPriceCents: change.unitPriceCents,
            taxRateBp: change.taxRateBp,
            netCents: net,
            costKind: "FEE",
            billing: "ONE_TIME",
            plannedMinutes: change.extraMinutes,
            internalCostRateCents: service?.internalCostRateCents ?? base?.internalCostRateCents ?? null,
            includedRevisions: 0,
            deliverableDefs: change.deliverableTitles.map((title, i) => ({ key: `nachtrag-${i + 1}`, title, kind: change.deliverableKind })),
            startDate: today(),
            sourceChangeRequestId: change.id,
            templateVersionId: base?.templateVersionId ?? null,
          },
        });

        let deliverableSort = await tx.deliverable.count({ where: { orderId: change.orderId } });
        const pageOwner = base ?? orderItem;
        let pageSort = await tx.sitePage.count({ where: { orderItemId: pageOwner.id } });
        const pageFields = base?.sitePages[0]?.contentFields ?? [];
        const deliverableIds: string[] = [];
        for (const title of change.deliverableTitles) {
          const deliverable = await tx.deliverable.create({
            data: { orderId: change.orderId, orderItemId: orderItem.id, key: `nachtrag-${change.number}-${deliverableSort}`, title, kind: change.deliverableKind, sortOrder: deliverableSort++, sourceChangeRequestId: change.id },
          });
          deliverableIds.push(deliverable.id);
          if (change.deliverableKind === "PAGE") {
            await tx.sitePage.create({
              data: { orderItemId: pageOwner.id, deliverableId: deliverable.id, title, path: `/${slugify(title)}`, contentFields: pageFields as object, sortOrder: pageSort++, notes: `Aus Nachtrag ${change.number}` },
            });
          }
        }

        // Terminfolge: geplante Meilensteine der betroffenen Leistung rücken nach hinten.
        const holidays = new Set((await tx.holiday.findMany({ select: { date: true } })).map((h) => isoDay(h.date)));
        const shifted: { title: string; from: Date; to: Date }[] = [];
        if (change.scheduleImpactDays > 0) {
          const now = today();
          const milestones = await tx.milestone.findMany({ where: { orderId: change.orderId, status: "PLANNED", plannedDate: { gte: now }, ...(base ? { orderItemId: base.id } : {}) }, orderBy: { plannedDate: "asc" } });
          for (const m of milestones) {
            if (!m.plannedDate) continue;
            const to = addBusinessDays(m.plannedDate, change.scheduleImpactDays, holidays);
            await tx.milestone.update({ where: { id: m.id }, data: { plannedDate: to } });
            await tx.task.updateMany({ where: { milestoneId: m.id, status: { in: ["TODO", "DOING", "REVIEW"] }, dueDate: m.plannedDate }, data: { dueDate: to } });
            shifted.push({ title: m.title, from: m.plannedDate, to });
          }
          const latest = shifted.reduce<Date | null>((max, s) => (!max || s.to > max ? s.to : max), null);
          if (latest && (!change.order.targetDate || latest > change.order.targetDate)) await tx.order.update({ where: { id: change.orderId }, data: { targetDate: latest } });
        }

        // Aufgabe für die Umsetzung – fällig vor dem nächsten offenen Meilenstein der Leistung.
        const nextMilestone = base ? await tx.milestone.findFirst({ where: { orderItemId: base.id, status: "PLANNED" }, orderBy: { plannedDate: "asc" } }) : null;
        const taskSort = await tx.task.count({ where: { orderId: change.orderId } });
        const task = await tx.task.create({
          data: {
            orderId: change.orderId,
            orderItemId: orderItem.id,
            milestoneId: nextMilestone?.id ?? null,
            deliverableId: deliverableIds.length === 1 ? deliverableIds[0] : null,
            title: `Nachtrag umsetzen: ${change.title}`,
            description: [change.addition, change.customerWish ? `Kundenwunsch: ${change.customerWish}` : ""].filter(Boolean).join("\n\n"),
            assigneeId: change.order.leadUserId,
            dueDate: nextMilestone?.plannedDate ?? addBusinessDays(today(), Math.max(change.scheduleImpactDays, 5), holidays),
            estimateMinutes: change.extraMinutes,
            checklist: change.deliverableTitles.map((text, i) => ({ id: `c${i + 1}`, text, done: false })),
            sourceType: "CHANGE_REQUEST",
            sourceId: change.id,
            sortOrder: taskSort,
          },
        });

        // Abrechenbare Position – der eindeutige Schlüssel verhindert eine zweite.
        await tx.billableItem.create({
          data: {
            orderId: change.orderId,
            orderItemId: orderItem.id,
            uniqueKey: `change:${change.id}`,
            kind: "CHANGE",
            sourceType: "CHANGE_REQUEST",
            sourceId: change.id,
            sourceLabel: `Nachtrag ${change.number}, bestätigt am ${formatDay(change.confirmedAt)} von ${change.confirmedByName ?? "Kunde"}`,
            title: `Nachtrag ${change.number}: ${change.title}`,
            description: change.addition,
            quantityMilli: change.quantityMilli,
            unit: change.unit,
            unitPriceCents: change.unitPriceCents,
            taxRateBp: change.taxRateBp,
            netCents: net,
            costKind: "FEE",
            trigger: "MANUAL",
            status: net > 0 ? "READY" : "CANCELLED",
            readyAt: net > 0 ? new Date() : null,
            sortOrder: 900 + sort,
          },
        });

        await logActivity(
          {
            type: "STATUS",
            title: `Nachtrag ${change.number} in den Auftrag übernommen`,
            body: [change.title, change.extraMinutes ? `Mehraufwand ${formatDuration(change.extraMinutes)}` : "", ...shifted.map((s) => `${s.title}: ${formatDay(s.from)} → ${formatDay(s.to)}`)].filter(Boolean).join("\n"),
            orderId: change.orderId,
            authorUserId: actor.userId,
            authorLabel: actor.label,
            linkUrl: `/auftraege/${change.orderId}/umfang#nachtrag-${change.id}`,
            linkLabel: "Umfang öffnen",
          },
          tx,
        );
        await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "change.applied", entityType: "ChangeRequest", entityId: change.id, summary: `Nachtrag ${change.number} in Umfang, Aufgaben und Abrechnung übernommen`, after: { orderItemId: orderItem.id, taskId: task.id, netCents: net, shifted: shifted.length }, orderId: change.orderId }, tx);
        return { orderItem, applied: true, taskId: task.id, shifted };
      },
      { timeout: 20000 },
    );
  } catch (error) {
    if ((error as { code?: string }).code === "P2002") {
      const orderItem = await db.orderItem.findUnique({ where: { sourceChangeRequestId: changeId } });
      if (orderItem) return { orderItem, applied: false };
    }
    throw error;
  }
}

export async function declineChangeRequest(input: { changeId: string; reason?: string | null }, actor: ChangeActor) {
  const change = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "ChangeRequest" WHERE id = ${input.changeId} FOR UPDATE`;
    const current = await tx.changeRequest.findUnique({ where: { id: input.changeId } });
    if (!current) throw new ActionError("Der Nachtrag wurde nicht gefunden.");
    if (current.status !== "OFFERED") throw new ConflictError("Dieser Nachtrag ist nicht mehr offen.");
    const updated = await tx.changeRequest.update({ where: { id: current.id }, data: { status: "DECLINED", declinedAt: new Date(), declineReason: input.reason ?? null, lockVersion: { increment: 1 } } });
    await logActivity({ type: "DECISION", title: `Nachtrag ${current.number} abgelehnt: ${current.title}`, body: input.reason ?? "", orderId: current.orderId, authorUserId: actor.contactId ? null : actor.userId, authorContactId: actor.contactId ?? null, authorLabel: actor.label, clientVisible: true }, tx);
    await audit({ actorUserId: actor.contactId ? null : actor.userId, actorContactId: actor.contactId ?? null, actorLabel: actor.label, action: "change.declined", entityType: "ChangeRequest", entityId: current.id, summary: `Nachtrag ${current.number} abgelehnt`, after: { reason: input.reason ?? null }, orderId: current.orderId }, tx);
    return updated;
  });
  if (actor.contactId) await notifyMany(await orderTeamIds(change.orderId), { type: "DECISION", title: `Nachtrag ${change.number} abgelehnt`, body: input.reason ?? change.title, link: `/auftraege/${change.orderId}/umfang#nachtrag-${change.id}` });
  return change;
}

export async function withdrawChangeRequest(changeId: string, actor: ChangeActor) {
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "ChangeRequest" WHERE id = ${changeId} FOR UPDATE`;
    const current = await tx.changeRequest.findUnique({ where: { id: changeId } });
    if (!current) throw new ActionError("Der Nachtrag wurde nicht gefunden.");
    if (current.status !== "DRAFT" && current.status !== "OFFERED") throw new ActionError("Ein bestätigter Nachtrag kann nicht zurückgezogen werden.");
    const updated = await tx.changeRequest.update({ where: { id: current.id }, data: { status: "WITHDRAWN", lockVersion: { increment: 1 } } });
    if (current.status === "OFFERED") await logActivity({ type: "STATUS", title: `Nachtrag ${current.number} zurückgezogen`, orderId: current.orderId, authorUserId: actor.userId, authorLabel: actor.label, clientVisible: true }, tx);
    return updated;
  });
}

export interface ChangeView {
  id: string;
  number: string;
  title: string;
  status: string;
  customerWish: string;
  agreedScope: string;
  addition: string;
  quantityMilli: number;
  unit: string;
  unitPriceCents: number;
  taxRateBp: number;
  netCents: number;
  grossCents: number;
  extraMinutes: number | null;
  scheduleImpactDays: number;
  deliverableTitles: string[];
  /** Erst nach Übernahme vorhanden: die Position im Auftrag. */
  orderItemId: string | null;
  billableStatus: string | null;
  invoiceNumber: string | null;
  confirmedAt: Date | null;
  confirmedByName: string | null;
  confirmationMethod: string | null;
  offeredAt: Date | null;
  lockVersion: number;
}

/** Nachträge eines Auftrags mit ihrem Stand in Umfang und Abrechnung. */
export async function changeViews(client: Db, orderId: string): Promise<ChangeView[]> {
  const changes = await client.changeRequest.findMany({ where: { orderId }, orderBy: { createdAt: "asc" } });
  if (changes.length === 0) return [];
  const items = await client.orderItem.findMany({ where: { sourceChangeRequestId: { in: changes.map((c) => c.id) } }, select: { id: true, sourceChangeRequestId: true } });
  const billables = await client.billableItem.findMany({
    where: { uniqueKey: { in: changes.map((c) => `change:${c.id}`) } },
    include: { invoiceLines: { where: { invoice: { status: { in: ["ISSUED", "PARTIALLY_PAID", "PAID"] }, type: { not: "CANCELLATION" } } }, include: { invoice: { select: { number: true } } }, take: 1 } },
  });
  return changes.map((c) => {
    const net = changeNet(c);
    const billable = billables.find((b) => b.uniqueKey === `change:${c.id}`);
    return {
      id: c.id,
      number: c.number,
      title: c.title,
      status: c.status,
      customerWish: c.customerWish,
      agreedScope: c.agreedScope,
      addition: c.addition,
      quantityMilli: c.quantityMilli,
      unit: c.unit,
      unitPriceCents: c.unitPriceCents,
      taxRateBp: c.taxRateBp,
      netCents: net,
      grossCents: net + Math.round((net * c.taxRateBp) / 10000),
      extraMinutes: c.extraMinutes,
      scheduleImpactDays: c.scheduleImpactDays,
      deliverableTitles: c.deliverableTitles,
      orderItemId: items.find((i) => i.sourceChangeRequestId === c.id)?.id ?? null,
      billableStatus: billable?.status ?? null,
      invoiceNumber: billable?.invoiceLines[0]?.invoice.number ?? null,
      confirmedAt: c.confirmedAt,
      confirmedByName: c.confirmedByName,
      confirmationMethod: c.confirmationMethod,
      offeredAt: c.offeredAt,
      lockVersion: c.lockVersion,
    };
  });
}

// ── Herkunft und Terminfolge ───────────────────────────────────────────────

export interface ChangePrefill {
  title: string;
  customerWish: string;
  sourceType: string;
  sourceId: string;
  sourceLabel: string;
}

const SOURCE_KIND: Record<string, string> = { CUSTOMER_REQUEST: "Kundenwunsch", CALL: "Telefonat", EMAIL_IN: "E-Mail", MEETING: "Besprechung", NOTE: "Notiz" };

/** Übernimmt Text und Herkunft eines Verlaufseintrags (z. B. eines Kundenwunsches) als Ausgangspunkt eines Nachtrags. */
export async function changePrefillFromActivity(client: Db, orderId: string, activityId: string): Promise<ChangePrefill | null> {
  const activity = await client.activity.findFirst({ where: { id: activityId, orderId } });
  if (!activity) return null;
  return {
    title: activity.title.slice(0, 160),
    customerWish: (activity.body.trim() || activity.title).slice(0, 4000),
    sourceType: "ACTIVITY",
    sourceId: activity.id,
    sourceLabel: `${SOURCE_KIND[activity.type] ?? "Verlaufseintrag"} vom ${formatDay(toDay(activity.occurredAt))}${activity.authorLabel ? ` · ${activity.authorLabel}` : ""}`,
  };
}

export interface ChangeSource {
  label: string;
  href: string | null;
}

/** Woher die Nachträge stammen – mit Verweis auf die Stelle, an der der Wunsch geäußert wurde. */
export async function changeSources(client: Db, changes: { id: string; orderId: string; sourceType: string | null; sourceId: string | null }[]): Promise<Map<string, ChangeSource>> {
  const out = new Map<string, ChangeSource>();
  const ids = (type: string) => changes.filter((c) => c.sourceType === type && c.sourceId).map((c) => c.sourceId!);
  const [activities, comments] = await Promise.all([
    ids("ACTIVITY").length ? client.activity.findMany({ where: { id: { in: ids("ACTIVITY") } }, select: { id: true, type: true, occurredAt: true, authorLabel: true } }) : [],
    ids("PROOF_COMMENT").length ? client.proofComment.findMany({ where: { id: { in: ids("PROOF_COMMENT") } }, select: { id: true, authorName: true, createdAt: true } }) : [],
  ]);
  for (const c of changes) {
    if (c.sourceType === "ACTIVITY") {
      const a = activities.find((x) => x.id === c.sourceId);
      if (a) out.set(c.id, { label: `${SOURCE_KIND[a.type] ?? "Verlaufseintrag"} vom ${formatDay(toDay(a.occurredAt))}${a.authorLabel ? ` · ${a.authorLabel}` : ""}`, href: `/auftraege/${c.orderId}/verlauf?eintrag=${a.id}#eintrag-${a.id}` });
    } else if (c.sourceType === "PROOF_COMMENT") {
      const k = comments.find((x) => x.id === c.sourceId);
      if (k) out.set(c.id, { label: `Kommentar von ${k.authorName} an einem Entwurf, ${formatDay(toDay(k.createdAt))}`, href: `/auftraege/${c.orderId}/freigaben` });
    }
  }
  return out;
}

export interface ScheduleShift {
  title: string;
  from: Date;
  to: Date;
  customerVisible: boolean;
}

/**
 * Welche geplanten Meilensteine sich mit der Übernahme verschieben würden. Rechnet wie
 * `applyChangeRequest`, speichert aber nichts.
 */
export async function scheduleImpactPreview(client: Db, change: { orderId: string; domain: ServiceDomain; scheduleImpactDays: number }): Promise<ScheduleShift[]> {
  if (change.scheduleImpactDays <= 0) return [];
  const base = await client.orderItem.findFirst({
    where: { orderId: change.orderId, domain: change.domain, sourceChangeRequestId: null, costKind: "FEE", billing: "ONE_TIME", status: { not: "CANCELLED" } },
    orderBy: { sortOrder: "asc" },
    select: { id: true },
  });
  const holidays = new Set((await client.holiday.findMany({ select: { date: true } })).map((h) => isoDay(h.date)));
  const milestones = await client.milestone.findMany({ where: { orderId: change.orderId, status: "PLANNED", plannedDate: { gte: today() }, ...(base ? { orderItemId: base.id } : {}) }, orderBy: { plannedDate: "asc" } });
  return milestones.filter((m) => m.plannedDate).map((m) => ({ title: m.title, from: m.plannedDate!, to: addBusinessDays(m.plannedDate!, change.scheduleImpactDays, holidays), customerVisible: m.customerVisible }));
}

// ── Kundenportal ───────────────────────────────────────────────────────────

const PORTAL_MISSING = "Dieser Nachtrag ist nicht vorhanden oder für Sie nicht freigeschaltet.";

export interface PortalChange {
  id: string;
  orderId: string;
  number: string;
  title: string;
  status: string;
  customerWish: string;
  agreedScope: string;
  addition: string;
  quantityMilli: number;
  unit: string;
  taxRateBp: number;
  /** Preise sieht nur, wer in diesem Auftrag über das Budget entscheidet – sonst null. */
  unitPriceCents: number | null;
  netCents: number | null;
  taxCents: number | null;
  grossCents: number | null;
  extraMinutes: number | null;
  scheduleImpactDays: number;
  /** Für den Kunden sichtbare Termine, die sich mit dem Nachtrag verschieben (nur solange er offen ist). */
  shifts: ScheduleShift[];
  deliverableTitles: string[];
  offeredAt: Date | null;
  confirmedAt: Date | null;
  confirmedByName: string | null;
  confirmationMethod: string | null;
  declinedAt: Date | null;
  declineReason: string | null;
  lockVersion: number;
  /** Der Nachtrag ist als Leistung im Auftrag angekommen. */
  applied: boolean;
  seesPrice: boolean;
  /** Offen, Budgetfreigabe vorhanden, keine Vorschau. */
  mayDecide: boolean;
  /** Wer beim Kunden über Nachträge entscheidet. */
  deciders: string[];
}

async function portalBudgetLink(viewer: PortalViewer, orderId: string) {
  return db.orderContact.findFirst({ where: { contactId: viewer.contactId, portalAccess: true, order: { id: orderId, ...portalOrderScope(viewer) } }, select: { canApproveBudget: true } });
}

/** Ein Nachtrag aus Sicht des Kundenkontakts – null, wenn er ihn nicht sehen darf. Entwürfe erscheinen nie. */
export async function portalChange(viewer: PortalViewer, orderId: string, changeId: string): Promise<PortalChange | null> {
  const link = await portalBudgetLink(viewer, orderId);
  if (!link) return null;
  const change = await db.changeRequest.findFirst({ where: { id: changeId, orderId, offeredAt: { not: null }, status: { not: "DRAFT" } } });
  if (!change) return null;
  const [holders, item, shifts] = await Promise.all([
    db.orderContact.findMany({ where: { orderId, portalAccess: true, canApproveBudget: true, contact: { archivedAt: null } }, select: { contact: { select: { firstName: true, lastName: true } } }, orderBy: { contact: { lastName: "asc" } } }),
    db.orderItem.findUnique({ where: { sourceChangeRequestId: change.id }, select: { id: true } }),
    change.status === "OFFERED" ? scheduleImpactPreview(db, change) : Promise.resolve([]),
  ]);
  const net = changeNet(change);
  const tax = Math.round((net * change.taxRateBp) / 10000);
  const seesPrice = link.canApproveBudget;
  return {
    id: change.id,
    orderId,
    number: change.number,
    title: change.title,
    status: change.status,
    customerWish: change.customerWish,
    agreedScope: change.agreedScope,
    addition: change.addition,
    quantityMilli: change.quantityMilli,
    unit: change.unit,
    taxRateBp: change.taxRateBp,
    unitPriceCents: seesPrice ? change.unitPriceCents : null,
    netCents: seesPrice ? net : null,
    taxCents: seesPrice ? tax : null,
    grossCents: seesPrice ? net + tax : null,
    extraMinutes: change.extraMinutes,
    scheduleImpactDays: change.scheduleImpactDays,
    shifts: shifts.filter((s) => s.customerVisible),
    deliverableTitles: change.deliverableTitles,
    offeredAt: change.offeredAt,
    confirmedAt: change.confirmedAt,
    confirmedByName: change.confirmedByName,
    confirmationMethod: change.confirmationMethod,
    declinedAt: change.declinedAt,
    declineReason: change.declineReason,
    lockVersion: change.lockVersion,
    applied: !!item,
    seesPrice,
    mayDecide: change.status === "OFFERED" && link.canApproveBudget && !viewer.preview,
    deciders: holders.map((h) => `${h.contact.firstName} ${h.contact.lastName}`),
  };
}

async function portalDecider(viewer: PortalViewer, orderId: string, changeId: string) {
  const link = await portalBudgetLink(viewer, orderId);
  if (!link) throw new ActionError(PORTAL_MISSING);
  const change = await db.changeRequest.findFirst({ where: { id: changeId, orderId, offeredAt: { not: null }, status: { not: "DRAFT" } }, select: { id: true } });
  if (!change) throw new ActionError(PORTAL_MISSING);
  if (!link.canApproveBudget) throw new ActionError("Über Nachträge entscheidet, wer in diesem Auftrag das Budget freigibt.");
}

/**
 * Bestätigung im Kundenportal. Bestätigt wird genau der angezeigte Stand (Betrag und Fassung);
 * eine zweite Bestätigung desselben Nachtrags ändert nichts.
 */
export async function portalConfirmChange(viewer: PortalViewer, input: { orderId: string; changeId: string; shownNetCents: number; expectedVersion?: number | null }) {
  await portalDecider(viewer, input.orderId, input.changeId);
  return confirmChangeRequest(
    { changeId: input.changeId, confirmedByName: viewer.name, method: "Kundenportal", shownNetCents: input.shownNetCents, expectedVersion: input.expectedVersion },
    { userId: null, contactId: viewer.contactId, label: viewer.name },
  );
}

export async function portalDeclineChange(viewer: PortalViewer, input: { orderId: string; changeId: string; reason: string }) {
  await portalDecider(viewer, input.orderId, input.changeId);
  if (!input.reason.trim()) throw new ActionError("Bitte nennen Sie kurz den Grund.", { reason: "Grund fehlt." });
  return declineChangeRequest({ changeId: input.changeId, reason: input.reason.trim() }, { userId: null, contactId: viewer.contactId, label: viewer.name });
}
