import "server-only";
import { audit } from "@/lib/audit";
import { addDays, formatDay, isoDay, toDay, today } from "@/lib/dates";
import { db, type Db, type Tx } from "@/lib/db";
import { ActionError, ConflictError } from "@/lib/errors";
import { formatMoney, lineNet, totals } from "@/lib/money";
import { nextNumber } from "@/lib/numbering";
import { loadAgency } from "@/lib/settings";
import { storeFile } from "@/lib/storage";
import { logActivity } from "@/server/activity";
import { addressSnapshot, buildInvoiceDocument, type AddressSnapshot } from "@/server/documents/build";
import { documentFileName, renderDocumentPdf } from "@/server/documents/pdf";
import { DOCUMENT_TITLES } from "@/server/documents/types";
import { buildXRechnung } from "@/server/documents/xrechnung";
import { queueMail, renderPlaceholders } from "@/server/mail";
import { Prisma } from "@/generated/prisma/client";
import type { CostKind, InvoiceType } from "@/generated/prisma/client";

// Abrechnung.
//
// Grundsatz: Abgerechnet wird nur, was vereinbart und abrechenbar ist. Jede abrechenbare
// Position (BillableItem) kennt ihren Ursprung und kann höchstens auf einer gültigen Rechnung
// stehen. Ein Entwurf ist frei änderbar; mit der Finalisierung erhält er genau eine Nummer und
// wird mit Adresse, Positionen, Steuerwerten, Zahlungsdaten und PDF als historischer Stand
// eingefroren.

export interface FinanceActor {
  userId: string | null;
  label: string;
}

const ACTIVE_INVOICE: Prisma.InvoiceWhereInput = { status: { in: ["DRAFT", "ISSUED", "PARTIALLY_PAID", "PAID"] }, type: { not: "CANCELLATION" } };
const ISSUED_STATES = ["ISSUED", "PARTIALLY_PAID", "PAID"] as const;

async function lockInvoice(tx: Tx, invoiceId: string) {
  await tx.$queryRaw`SELECT id FROM "Invoice" WHERE id = ${invoiceId} FOR UPDATE`;
  const invoice = await tx.invoice.findUnique({ where: { id: invoiceId }, include: { lines: { orderBy: { sortOrder: "asc" } }, company: true, order: true } });
  if (!invoice) throw new ActionError("Die Rechnung wurde nicht gefunden.");
  return invoice;
}

/** Offener Betrag einer ausgestellten Rechnung. */
export function openCents(invoice: { grossCents: number; paidCents: number; creditedCents: number; status: string; type: string }): number {
  if (invoice.status === "DRAFT" || invoice.status === "CANCELLED" || invoice.type === "CANCELLATION") return 0;
  return Math.max(0, invoice.grossCents - invoice.creditedCents - invoice.paidCents);
}

function statusFor(invoice: { grossCents: number; paidCents: number; creditedCents: number }): "ISSUED" | "PARTIALLY_PAID" | "PAID" {
  const open = invoice.grossCents - invoice.creditedCents - invoice.paidCents;
  if (open <= 0) return "PAID";
  return invoice.paidCents > 0 || invoice.creditedCents > 0 ? "PARTIALLY_PAID" : "ISSUED";
}

/** Berechnet Summen und Steuer eines Entwurfs aus seinen Zeilen neu. */
export async function recalcInvoice(tx: Tx, invoiceId: string) {
  const lines = await tx.invoiceLine.findMany({ where: { invoiceId } });
  const agency = await loadAgency(tx);
  const t = totals(lines.map((l) => ({ netCents: l.netCents, taxRateBp: agency.smallBusiness ? 0 : l.taxRateBp })));
  const starts = lines.map((l) => l.servicePeriodStart).filter((d): d is Date => !!d);
  const ends = lines.map((l) => l.servicePeriodEnd ?? l.servicePeriodStart).filter((d): d is Date => !!d);
  return tx.invoice.update({
    where: { id: invoiceId },
    data: {
      netCents: t.netCents,
      taxCents: t.taxCents,
      grossCents: t.grossCents,
      taxBreakdown: t.taxGroups as unknown as Prisma.InputJsonValue,
      ...(starts.length ? { servicePeriodStart: new Date(Math.min(...starts.map((d) => d.getTime()))), servicePeriodEnd: new Date(Math.max(...ends.map((d) => d.getTime()))) } : {}),
    },
  });
}

// ── Abrechenbare Positionen ────────────────────────────────────────────────

/**
 * Prüft die geplanten Positionen eines Auftrags und stellt fällige auf „bereit zur
 * Abrechnung“: Meilenstein erreicht, Termin erreicht, Leistung abgeschlossen.
 */
export async function refreshBillables(client: Db, orderId: string, now: Date): Promise<number> {
  const planned = await client.billableItem.findMany({
    where: { orderId, status: "PLANNED" },
    include: { milestone: true, orderItem: true, order: { select: { status: true } } },
  });
  let count = 0;
  for (const b of planned) {
    let ready = false;
    if (b.trigger === "ORDER_START") ready = true;
    else if (b.trigger === "MILESTONE") ready = b.milestone?.status === "DONE";
    else if (b.trigger === "DATE") ready = !!b.plannedDate && b.plannedDate <= now;
    else if (b.trigger === "COMPLETION") ready = b.order.status === "COMPLETED" || b.orderItem?.status === "ACCEPTED" || b.orderItem?.status === "DELIVERED";
    else if (b.trigger === "PERIOD_END") ready = !!b.servicePeriodEnd && b.servicePeriodEnd < now;
    if (ready) {
      await client.billableItem.update({ where: { id: b.id }, data: { status: "READY", readyAt: new Date() } });
      count++;
    }
  }
  return count;
}

/**
 * Stellt alle geplanten Positionen bereit, deren Termin oder Leistungszeitraum inzwischen erreicht
 * ist – für den täglichen Zeitgeber und für die Finanzübersicht. Wiederholbar: bereits bereite
 * Positionen bleiben unberührt, es entsteht kein Beleg.
 */
export async function refreshDueBillables(client: Db, now: Date): Promise<number> {
  const due = await client.billableItem.findMany({
    where: { status: "PLANNED", OR: [{ trigger: "DATE", plannedDate: { lte: now } }, { trigger: "PERIOD_END", servicePeriodEnd: { lt: now } }] },
    select: { orderId: true },
    distinct: ["orderId"],
  });
  let count = 0;
  for (const { orderId } of due) count += await refreshBillables(client, orderId, now);
  return count;
}

/** Stellt eine geplante Position bewusst vorzeitig auf abrechenbar (mit Begründung im Protokoll). */
export async function markBillableReady(input: { billableId: string; reason: string }, actor: FinanceActor) {
  const billable = await db.billableItem.findUnique({ where: { id: input.billableId } });
  if (!billable) throw new ActionError("Die Position wurde nicht gefunden.");
  if (billable.status !== "PLANNED") throw new ActionError("Die Position ist bereits abrechenbar oder abgerechnet.");
  await db.billableItem.update({ where: { id: billable.id }, data: { status: "READY", readyAt: new Date() } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "billable.released", entityType: "BillableItem", entityId: billable.id, summary: `„${billable.title}“ vorzeitig zur Abrechnung freigegeben`, after: { reason: input.reason }, orderId: billable.orderId });
}

/** Auf welcher gültigen Rechnung steht eine Position bereits? */
async function activeInvoiceFor(tx: Tx, billableId: string, exceptInvoiceId?: string) {
  const line = await tx.invoiceLine.findFirst({
    where: { billableItemId: billableId, invoice: { ...ACTIVE_INVOICE, ...(exceptInvoiceId ? { id: { not: exceptInvoiceId } } : {}) } },
    include: { invoice: { select: { id: true, number: true, status: true } } },
  });
  return line?.invoice ?? null;
}

type LineData = Omit<Prisma.InvoiceLineUncheckedCreateInput, "invoiceId">;

/** Baut die Zeilen einer Schlussrechnung: volle Leistung, abzüglich ausgestellter Teilrechnungen. */
async function finalLines(tx: Tx, billable: { id: string; orderItemId: string | null; title: string; sourceLabel: string }, absorbed: Set<string>): Promise<LineData[]> {
  if (!billable.orderItemId) throw new ActionError("Zur Schlussrechnung fehlt die Leistungsposition.");
  const item = await tx.orderItem.findUnique({ where: { id: billable.orderItemId } });
  if (!item) throw new ActionError("Zur Schlussrechnung fehlt die Leistungsposition.");
  const siblings = await tx.billableItem.findMany({ where: { orderItemId: item.id, sourceType: "PAYMENT_PLAN", id: { not: billable.id } }, orderBy: { sortOrder: "asc" } });
  const lines: LineData[] = [
    {
      kind: "ITEM",
      title: item.title,
      description: item.description,
      quantityMilli: item.quantityMilli,
      unit: item.unit,
      unitPriceCents: item.unitPriceCents,
      discountBp: item.discountBp,
      taxRateBp: item.taxRateBp,
      netCents: item.netCents,
      costKind: item.costKind,
      billableItemId: billable.id,
      orderItemId: item.id,
      sourceLabel: "Vereinbarte Leistung laut Auftrag",
    },
  ];
  for (const sibling of siblings) {
    if (sibling.status === "CANCELLED") continue;
    const issued = await tx.invoiceLine.findMany({
      where: { billableItemId: sibling.id, kind: "ITEM", invoice: { status: { in: [...ISSUED_STATES] }, type: { not: "CANCELLATION" } } },
      include: { invoice: true },
    });
    if (issued.length) {
      for (const line of issued) {
        lines.push({
          kind: "DEDUCTION",
          title: `${line.invoice.type === "PARTIAL" ? "Teilrechnung" : "Rechnung"} ${line.invoice.number} vom ${formatDay(line.invoice.issueDate)}`,
          description: line.title,
          // Abzug als negative Menge mit positivem Einzelpreis: Die E-Rechnung (EN 16931, BR-27)
          // lässt keine negativen Einzelpreise zu, negative Mengen dagegen schon.
          quantityMilli: line.netCents < 0 ? 1000 : -1000,
          unit: "",
          unitPriceCents: Math.abs(line.netCents),
          taxRateBp: line.taxRateBp,
          netCents: -line.netCents,
          costKind: line.costKind,
          orderItemId: item.id,
          deductsInvoiceId: line.invoiceId,
        });
      }
      continue;
    }
    const draft = await activeInvoiceFor(tx, sibling.id);
    if (draft) throw new ActionError(`„${sibling.title}“ steht noch im Entwurf einer anderen Rechnung. Bitte stellen Sie diese zuerst aus oder verwerfen Sie den Entwurf.`);
    // Noch nicht berechneter Zahlungsschritt geht in der Schlussrechnung auf.
    absorbed.add(sibling.id);
    lines.push({
      kind: "INCLUDED",
      title: `Enthält „${sibling.title}“ (nicht gesondert berechnet)`,
      quantityMilli: 1000,
      unit: "",
      unitPriceCents: 0,
      taxRateBp: item.taxRateBp,
      netCents: 0,
      costKind: item.costKind,
      billableItemId: sibling.id,
      orderItemId: item.id,
    });
  }
  return lines;
}

async function linesForBillables(tx: Tx, billableIds: string[]) {
  const billables = await tx.billableItem.findMany({ where: { id: { in: billableIds } }, include: { order: true, orderItem: true }, orderBy: [{ orderId: "asc" }, { sortOrder: "asc" }] });
  const finals = billables.filter((b) => b.kind === "FINAL");
  const finalItemIds = new Set(finals.map((b) => b.orderItemId));
  const absorbed = new Set<string>();
  const lines: LineData[] = [];
  for (const b of billables) {
    if (b.kind === "FINAL") {
      lines.push(...(await finalLines(tx, b, absorbed)));
      continue;
    }
    // Zahlungsschritte derselben Leistung gehen in deren Schlussrechnung auf.
    if (b.sourceType === "PAYMENT_PLAN" && finalItemIds.has(b.orderItemId)) continue;
    lines.push({
      kind: "ITEM",
      title: b.title,
      description: b.description,
      quantityMilli: b.quantityMilli,
      unit: b.unit,
      unitPriceCents: b.unitPriceCents,
      taxRateBp: b.taxRateBp,
      netCents: b.netCents,
      costKind: b.costKind,
      servicePeriodStart: b.servicePeriodStart,
      servicePeriodEnd: b.servicePeriodEnd,
      billableItemId: b.id,
      orderItemId: b.orderItemId,
      sourceLabel: b.sourceLabel,
    });
  }
  const type: InvoiceType = finals.length ? "FINAL" : billables.length > 0 && billables.every((b) => b.kind === "DEPOSIT" || b.kind === "PARTIAL") ? "PARTIAL" : "INVOICE";
  return { billables, lines, type };
}

/**
 * Bereitet eine Rechnung aus abrechenbaren Positionen vor. Die Positionen werden gesperrt
 * geprüft – eine Position kann nicht gleichzeitig in zwei Entwürfe geraten.
 */
export async function createInvoiceDraft(input: { billableIds: string[] }, actor: FinanceActor) {
  const ids = [...new Set(input.billableIds)];
  if (ids.length === 0) throw new ActionError("Bitte wählen Sie mindestens eine abrechenbare Position.");
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "BillableItem" WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`;
    const { billables, lines, type } = await linesForBillables(tx, ids);
    if (billables.length !== ids.length) throw new ActionError("Mindestens eine Position wurde nicht gefunden.");
    const companyIds = new Set(billables.map((b) => b.order.companyId));
    if (companyIds.size > 1) throw new ActionError("Eine Rechnung kann nur Positionen eines Kunden enthalten.");
    for (const b of billables) {
      if (b.status === "INVOICED") throw new ActionError(`„${b.title}“ ist bereits abgerechnet.`);
      if (b.status === "CANCELLED") throw new ActionError(`„${b.title}“ wurde storniert und ist nicht abrechenbar.`);
      if (b.status !== "READY") throw new ActionError(`„${b.title}“ ist noch nicht abrechenbar: ${b.sourceLabel}.`);
      const other = await activeInvoiceFor(tx, b.id);
      if (other) throw new ActionError(`„${b.title}“ steht bereits auf ${other.number ? `Rechnung ${other.number}` : "einem Rechnungsentwurf"}.`);
    }
    const orderIds = new Set(billables.map((b) => b.orderId));
    const order = billables[0].order;
    const agency = await loadAgency(tx);
    const address = await addressSnapshot(tx, order.companyId, orderIds.size === 1 ? order.billingAddressId : null);
    const invoice = await tx.invoice.create({
      data: {
        type,
        title: DOCUMENT_TITLES[type],
        companyId: order.companyId,
        orderId: orderIds.size === 1 ? order.id : null,
        billingAddress: address as unknown as Prisma.InputJsonValue,
        paymentTermDays: order.paymentTermDays ?? agency.paymentTermDays,
        buyerReference: address.leitwegId,
        createdById: actor.userId,
        lines: { create: lines.map((line, index) => ({ ...line, sortOrder: index })) },
      },
    });
    await recalcInvoice(tx, invoice.id);
    return invoice;
  });
}

/**
 * Legt einen leeren Entwurf für einen Kunden an – für Leistungen ohne vereinbarte Position
 * (freie Rechnung). Positionen kommen als freie Zeilen hinzu und werden protokolliert.
 */
export async function createManualInvoiceDraft(input: { companyId: string; orderId?: string | null }, actor: FinanceActor) {
  return db.$transaction(async (tx) => {
    const company = await tx.company.findUnique({ where: { id: input.companyId } });
    if (!company) throw new ActionError("Der Kunde wurde nicht gefunden.", { companyId: "Bitte einen Kunden wählen." });
    const order = input.orderId ? await tx.order.findFirst({ where: { id: input.orderId, companyId: company.id } }) : null;
    if (input.orderId && !order) throw new ActionError("Der Auftrag gehört nicht zu diesem Kunden.", { orderId: "Bitte einen Auftrag dieses Kunden wählen." });
    const agency = await loadAgency(tx);
    const address = await addressSnapshot(tx, company.id, order?.billingAddressId ?? null);
    const invoice = await tx.invoice.create({
      data: {
        type: "INVOICE",
        title: DOCUMENT_TITLES.INVOICE,
        companyId: company.id,
        orderId: order?.id ?? null,
        billingAddress: address as unknown as Prisma.InputJsonValue,
        paymentTermDays: order?.paymentTermDays ?? company.paymentTermDays ?? agency.paymentTermDays,
        buyerReference: address.leitwegId,
        createdById: actor.userId,
      },
    });
    await audit(
      { actorUserId: actor.userId, actorLabel: actor.label, action: "invoice.draft_created", entityType: "Invoice", entityId: invoice.id, summary: `Freie Rechnung für ${company.name} begonnen`, companyId: company.id, orderId: order?.id ?? null },
      tx,
    );
    return invoice;
  });
}

/**
 * Nimmt weitere abrechenbare Positionen desselben Kunden in einen bestehenden Entwurf auf.
 * Dieselben Prüfungen wie beim Anlegen: nur bereite Positionen, nie auf zwei gültigen Rechnungen.
 */
export async function addBillablesToDraft(input: { invoiceId: string; billableIds: string[] }, actor: FinanceActor) {
  const ids = [...new Set(input.billableIds)];
  if (ids.length === 0) throw new ActionError("Bitte wählen Sie mindestens eine abrechenbare Position.");
  return db.$transaction(async (tx) => {
    const invoice = await lockInvoice(tx, input.invoiceId);
    if (invoice.status !== "DRAFT") throw new ActionError("Positionen lassen sich nur im Entwurf ergänzen.");
    if (invoice.type === "CORRECTION") throw new ActionError("Eine Rechnungskorrektur enthält nur Korrekturpositionen.");
    await tx.$queryRaw`SELECT id FROM "BillableItem" WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`;
    const added = await tx.billableItem.findMany({ where: { id: { in: ids } }, include: { order: { select: { companyId: true } } } });
    if (added.length !== ids.length) throw new ActionError("Mindestens eine Position wurde nicht gefunden.");
    for (const b of added) {
      if (b.order.companyId !== invoice.companyId) throw new ActionError("Eine Rechnung kann nur Positionen eines Kunden enthalten.");
      if (b.status === "INVOICED") throw new ActionError(`„${b.title}“ ist bereits abgerechnet.`);
      if (b.status !== "READY") throw new ActionError(`„${b.title}“ ist noch nicht abrechenbar: ${b.sourceLabel}.`);
      const other = await activeInvoiceFor(tx, b.id, invoice.id);
      if (other) throw new ActionError(`„${b.title}“ steht bereits auf ${other.number ? `Rechnung ${other.number}` : "einem anderen Rechnungsentwurf"}.`);
    }
    const existing = invoice.lines.filter((l) => l.billableItemId && l.kind === "ITEM").map((l) => l.billableItemId!);
    const fresh = ids.filter((id) => !existing.includes(id));
    if (fresh.length === 0) return invoice;
    const manual = invoice.lines.filter((l) => !l.billableItemId && l.kind === "ITEM");
    const union = await linesForBillables(tx, [...existing, ...fresh]);
    if (union.billables.some((b) => b.kind === "FINAL")) {
      // Schlussrechnung: Abzüge und aufgehende Zahlungsschritte hängen von allen Positionen ab.
      await tx.invoiceLine.deleteMany({ where: { invoiceId: invoice.id, id: { notIn: manual.map((m) => m.id) } } });
      let sort = 0;
      for (const line of union.lines) await tx.invoiceLine.create({ data: { ...line, invoiceId: invoice.id, sortOrder: sort++ } });
      for (const m of manual) await tx.invoiceLine.update({ where: { id: m.id }, data: { sortOrder: sort++ } });
    } else {
      // Bestehende Zeilen (auch angepasste Texte) bleiben; neue Positionen kommen vor die freien Zeilen.
      const firstManual = manual.length ? Math.min(...manual.map((m) => m.sortOrder)) : invoice.lines.length;
      const { lines } = await linesForBillables(tx, fresh);
      await tx.invoiceLine.updateMany({ where: { invoiceId: invoice.id, sortOrder: { gte: firstManual } }, data: { sortOrder: { increment: lines.length } } });
      let sort = firstManual;
      for (const line of lines) await tx.invoiceLine.create({ data: { ...line, invoiceId: invoice.id, sortOrder: sort++ } });
    }
    const orderIds = new Set(union.billables.map((b) => b.orderId));
    await tx.invoice.update({
      where: { id: invoice.id },
      data: { type: union.type, ...(union.type !== invoice.type ? { title: DOCUMENT_TITLES[union.type] } : {}), orderId: orderIds.size === 1 ? [...orderIds][0] : null, lockVersion: { increment: 1 } },
    });
    void actor;
    return recalcInvoice(tx, invoice.id);
  });
}

/** Baut die Zeilen eines Entwurfs aus seinen Positionen neu auf (z. B. nach einer zwischenzeitlich ausgestellten Teilrechnung). */
export async function rebuildInvoiceDraft(invoiceId: string, actor: FinanceActor) {
  return db.$transaction(async (tx) => {
    const invoice = await lockInvoice(tx, invoiceId);
    if (invoice.status !== "DRAFT") throw new ActionError("Nur Entwürfe können neu aufgebaut werden.");
    const billableIds = invoice.lines.filter((l) => l.billableItemId && l.kind === "ITEM").map((l) => l.billableItemId!);
    const manual = invoice.lines.filter((l) => !l.billableItemId && l.kind === "ITEM");
    if (billableIds.length === 0) return invoice;
    const { lines, type } = await linesForBillables(tx, billableIds);
    await tx.invoiceLine.deleteMany({ where: { invoiceId, id: { notIn: manual.map((m) => m.id) } } });
    let sort = 0;
    for (const line of lines) await tx.invoiceLine.create({ data: { ...line, invoiceId, sortOrder: sort++ } });
    for (const m of manual) await tx.invoiceLine.update({ where: { id: m.id }, data: { sortOrder: sort++ } });
    await tx.invoice.update({ where: { id: invoiceId }, data: { type, title: DOCUMENT_TITLES[type], lockVersion: { increment: 1 } } });
    void actor;
    return recalcInvoice(tx, invoiceId);
  });
}

export interface InvoicePatch {
  title?: string;
  intro?: string;
  outro?: string;
  buyerReference?: string | null;
  paymentTermDays?: number;
  servicePeriodStart?: Date | null;
  servicePeriodEnd?: Date | null;
  billingAddress?: AddressSnapshot;
}

export async function updateInvoiceDraft(input: { invoiceId: string; patch: InvoicePatch; expectedVersion?: number | null }, actor: FinanceActor) {
  return db.$transaction(async (tx) => {
    const invoice = await lockInvoice(tx, input.invoiceId);
    if (invoice.status !== "DRAFT") throw new ActionError("Diese Rechnung ist ausgestellt und kann nicht mehr geändert werden. Für Änderungen erstellen Sie eine Korrektur oder ein Storno.");
    if (input.expectedVersion !== undefined && input.expectedVersion !== null && input.expectedVersion !== invoice.lockVersion) throw new ConflictError();
    const { billingAddress, ...rest } = input.patch;
    void actor;
    return tx.invoice.update({
      where: { id: invoice.id },
      data: { ...rest, ...(billingAddress ? { billingAddress: billingAddress as unknown as Prisma.InputJsonValue } : {}), lockVersion: { increment: 1 } },
    });
  });
}

/** Übernimmt die aktuelle Rechnungsadresse des Kunden in den Entwurf. */
export async function refreshDraftAddress(invoiceId: string, billingAddressId: string | null, actor: FinanceActor) {
  return db.$transaction(async (tx) => {
    const invoice = await lockInvoice(tx, invoiceId);
    if (invoice.status !== "DRAFT") throw new ActionError("Die Adresse einer ausgestellten Rechnung bleibt unverändert.");
    const address = await addressSnapshot(tx, invoice.companyId, billingAddressId ?? invoice.order?.billingAddressId);
    void actor;
    return tx.invoice.update({ where: { id: invoiceId }, data: { billingAddress: address as unknown as Prisma.InputJsonValue, lockVersion: { increment: 1 } } });
  });
}

export interface ManualLineInput {
  title: string;
  description?: string;
  quantityMilli: number;
  unit: string;
  unitPriceCents: number;
  discountBp?: number;
  taxRateBp: number;
  costKind?: CostKind;
  servicePeriodStart?: Date | null;
  servicePeriodEnd?: Date | null;
}

/** Freie Position ohne Bezug zu einer vereinbarten Leistung. Wird im Protokoll festgehalten. */
export async function addManualLine(input: { invoiceId: string; line: ManualLineInput }, actor: FinanceActor) {
  return db.$transaction(async (tx) => {
    const invoice = await lockInvoice(tx, input.invoiceId);
    if (invoice.status !== "DRAFT") throw new ActionError("Positionen lassen sich nur im Entwurf ergänzen.");
    const netCents = lineNet({ quantityMilli: input.line.quantityMilli, unitPriceCents: input.line.unitPriceCents, discountBp: input.line.discountBp ?? 0 });
    const line = await tx.invoiceLine.create({
      data: {
        invoiceId: invoice.id,
        sortOrder: invoice.lines.length,
        kind: "ITEM",
        title: input.line.title,
        description: input.line.description ?? "",
        quantityMilli: input.line.quantityMilli,
        unit: input.line.unit,
        unitPriceCents: input.line.unitPriceCents,
        discountBp: input.line.discountBp ?? 0,
        taxRateBp: input.line.taxRateBp,
        netCents,
        costKind: input.line.costKind ?? "FEE",
        servicePeriodStart: input.line.servicePeriodStart ?? null,
        servicePeriodEnd: input.line.servicePeriodEnd ?? null,
        sourceLabel: "Freie Position",
      },
    });
    await tx.invoice.update({ where: { id: invoice.id }, data: { lockVersion: { increment: 1 } } });
    await recalcInvoice(tx, invoice.id);
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "invoice.manual_line", entityType: "Invoice", entityId: invoice.id, summary: `Freie Position „${input.line.title}“ über ${formatMoney(netCents)} ergänzt`, companyId: invoice.companyId, orderId: invoice.orderId });
    return line;
  });
}

export async function updateLine(input: { lineId: string; title?: string; description?: string; manual?: ManualLineInput }, actor: FinanceActor) {
  return db.$transaction(async (tx) => {
    const line = await tx.invoiceLine.findUnique({ where: { id: input.lineId } });
    if (!line) throw new ActionError("Die Position wurde nicht gefunden.");
    const invoice = await lockInvoice(tx, line.invoiceId);
    if (invoice.status !== "DRAFT") throw new ActionError("Positionen lassen sich nur im Entwurf ändern.");
    if (input.manual) {
      // Beträge vereinbarter Positionen sind festgelegt; nur freie Positionen sind frei änderbar.
      if (line.billableItemId || line.kind !== "ITEM") throw new ActionError("Der Betrag dieser Position stammt aus dem Auftrag und kann hier nicht geändert werden.");
      const netCents = lineNet({ quantityMilli: input.manual.quantityMilli, unitPriceCents: input.manual.unitPriceCents, discountBp: input.manual.discountBp ?? 0 });
      await tx.invoiceLine.update({
        where: { id: line.id },
        data: {
          title: input.manual.title,
          description: input.manual.description ?? "",
          quantityMilli: input.manual.quantityMilli,
          unit: input.manual.unit,
          unitPriceCents: input.manual.unitPriceCents,
          discountBp: input.manual.discountBp ?? 0,
          taxRateBp: input.manual.taxRateBp,
          netCents,
          servicePeriodStart: input.manual.servicePeriodStart ?? null,
          servicePeriodEnd: input.manual.servicePeriodEnd ?? null,
        },
      });
    } else {
      await tx.invoiceLine.update({ where: { id: line.id }, data: { ...(input.title !== undefined ? { title: input.title } : {}), ...(input.description !== undefined ? { description: input.description } : {}) } });
    }
    await tx.invoice.update({ where: { id: invoice.id }, data: { lockVersion: { increment: 1 } } });
    void actor;
    return recalcInvoice(tx, invoice.id);
  });
}

/** Entfernt eine Position aus dem Entwurf. Vereinbarte Positionen werden dadurch wieder abrechenbar. */
export async function removeLine(lineId: string, actor: FinanceActor) {
  return db.$transaction(async (tx) => {
    const line = await tx.invoiceLine.findUnique({ where: { id: lineId } });
    if (!line) return;
    const invoice = await lockInvoice(tx, line.invoiceId);
    if (invoice.status !== "DRAFT") throw new ActionError("Positionen lassen sich nur im Entwurf entfernen.");
    if (line.kind !== "ITEM") throw new ActionError("Diese Zeile gehört zur Schlussrechnung. Entfernen Sie stattdessen die Leistungsposition.");
    // Abzugs- und Verweiszeilen derselben Leistung gehören zur Schlussrechnungsposition.
    const linked = line.billableItemId && line.orderItemId ? invoice.lines.filter((l) => l.orderItemId === line.orderItemId && l.kind !== "ITEM").map((l) => l.id) : [];
    await tx.invoiceLine.deleteMany({ where: { id: { in: [line.id, ...linked] } } });
    await tx.invoice.update({ where: { id: invoice.id }, data: { lockVersion: { increment: 1 } } });
    void actor;
    return recalcInvoice(tx, invoice.id);
  });
}

export async function deleteInvoiceDraft(invoiceId: string, actor: FinanceActor) {
  return db.$transaction(async (tx) => {
    const invoice = await lockInvoice(tx, invoiceId);
    if (invoice.status !== "DRAFT") throw new ActionError("Eine ausgestellte Rechnung kann nicht gelöscht werden. Erstellen Sie ein Storno.");
    await tx.invoice.delete({ where: { id: invoiceId } });
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "invoice.draft_deleted", entityType: "Invoice", entityId: invoiceId, summary: `Rechnungsentwurf über ${formatMoney(invoice.grossCents)} verworfen`, companyId: invoice.companyId, orderId: invoice.orderId });
  });
}

/** Was vor der Ausstellung fehlt. */
export async function finalizeProblems(client: Db, invoiceId: string): Promise<string[]> {
  const invoice = await client.invoice.findUnique({ where: { id: invoiceId }, include: { lines: true } });
  if (!invoice) return ["Die Rechnung wurde nicht gefunden."];
  const agency = await loadAgency(client);
  const problems: string[] = [];
  const address = invoice.billingAddress as unknown as AddressSnapshot;
  if (invoice.lines.filter((l) => l.kind === "ITEM").length === 0) problems.push("Die Rechnung enthält keine Position.");
  if (!address?.recipient?.trim() || !address?.street?.trim() || !address?.zip?.trim() || !address?.city?.trim()) problems.push("Die Rechnungsanschrift des Kunden ist unvollständig.");
  if (!agency.legalName.trim() || !agency.street.trim() || !agency.zip.trim() || !agency.city.trim()) problems.push("Name und Anschrift der Agentur fehlen in den Einstellungen.");
  if (!agency.vatId.trim() && !agency.taxNumber.trim()) problems.push("In den Einstellungen fehlt die Steuernummer oder USt-IdNr. der Agentur.");
  if (invoice.type !== "CANCELLATION" && invoice.type !== "CORRECTION" && invoice.grossCents <= 0) problems.push("Der Rechnungsbetrag muss größer als 0 sein.");
  if (invoice.type === "CORRECTION" && invoice.grossCents === 0) problems.push("Die Korrektur hat keinen Betrag.");
  if (invoice.grossCents > 0 && !agency.iban.trim()) problems.push("In den Einstellungen fehlt die Bankverbindung der Agentur.");
  return problems;
}

/**
 * Stellt eine Rechnung aus. Läuft vollständig in einer Transaktion mit Zeilensperre:
 * Zwei gleichzeitige Versuche für denselben Entwurf führen zu genau einer Rechnung mit einer
 * Nummer – der zweite Aufruf erhält die bereits ausgestellte Rechnung zurück.
 * Die Ausstellung ist eine bewusste Aktion eines Menschen und nicht automatisierbar.
 */
export async function finalizeInvoice(input: { invoiceId: string; expectedVersion?: number | null }, actor: FinanceActor) {
  if (!actor.userId) throw new ActionError("Rechnungen stellt eine angemeldete Person aus.");
  return db.$transaction(
    async (tx) => {
      const invoice = await lockInvoice(tx, input.invoiceId);
      if (invoice.status !== "DRAFT") return { invoice, alreadyIssued: true };
      if (input.expectedVersion !== undefined && input.expectedVersion !== null && input.expectedVersion !== invoice.lockVersion) {
        throw new ConflictError("Der Entwurf wurde inzwischen geändert. Bitte prüfen Sie die aktuelle Fassung, bevor Sie die Rechnung ausstellen.");
      }
      const problems = await finalizeProblems(tx, invoice.id);
      if (problems.length) throw new ActionError(`Die Rechnung kann noch nicht ausgestellt werden: ${problems.join(" ")}`);

      // Positionen sperren und erneut prüfen: nichts doppelt, nichts Unvereinbartes.
      const billableIds = [...new Set(invoice.lines.map((l) => l.billableItemId).filter((id): id is string => !!id))];
      if (billableIds.length) {
        await tx.$queryRaw`SELECT id FROM "BillableItem" WHERE id IN (${Prisma.join(billableIds)}) ORDER BY id FOR UPDATE`;
        const billables = await tx.billableItem.findMany({ where: { id: { in: billableIds } } });
        for (const b of billables) {
          if (b.status !== "READY") throw new ConflictError(`„${b.title}“ ist nicht mehr abrechenbar. Bitte bauen Sie den Entwurf neu auf.`);
          const other = await activeInvoiceFor(tx, b.id, invoice.id);
          if (other) throw new ConflictError(`„${b.title}“ steht inzwischen auf ${other.number ? `Rechnung ${other.number}` : "einem anderen Entwurf"}.`);
        }
        // Schlussrechnung: Abzüge müssen dem aktuellen Stand der Teilrechnungen entsprechen.
        if (invoice.type === "FINAL") {
          const { lines: expected } = await linesForBillables(tx, invoice.lines.filter((l) => l.billableItemId && l.kind === "ITEM").map((l) => l.billableItemId!));
          const sum = (rows: { kind?: string | null; netCents?: number | null }[]) => rows.filter((r) => r.kind === "DEDUCTION").reduce((acc, r) => acc + (r.netCents ?? 0), 0);
          if (sum(expected) !== sum(invoice.lines)) {
            throw new ConflictError("Seit dem Aufbau dieses Entwurfs haben sich die Teilrechnungen geändert. Bitte aktualisieren Sie den Entwurf, damit die Abzüge stimmen.");
          }
        }
      }

      const agency = await loadAgency(tx);
      const issueDate = today(agency.timezone);
      const credit = invoice.type === "CANCELLATION" || (invoice.type === "CORRECTION" && invoice.grossCents < 0);
      const number = await nextNumber(tx, credit ? "CREDIT" : "INVOICE", issueDate);
      const dueDate = credit ? null : addDays(issueDate, invoice.paymentTermDays);
      await recalcInvoice(tx, invoice.id);
      await tx.invoice.update({
        where: { id: invoice.id },
        data: { number, issueDate, dueDate, status: credit ? "PAID" : "ISSUED", finalizedAt: new Date(), finalizedById: actor.userId, templateKey: "kontor-1", lockVersion: { increment: 1 } },
      });

      // Historischer Stand: Inhalt, Zahlenwerte und PDF werden jetzt eingefroren.
      const snapshot = await buildInvoiceDocument(tx, invoice.id);
      const pdf = await renderDocumentPdf(snapshot.document);
      const pdfFile = await storeFile(
        { name: documentFileName(snapshot.document), type: "application/pdf", buffer: pdf, category: "INVOICE_PDF", visibility: "INTERNAL", companyId: invoice.companyId, orderId: invoice.orderId, uploadedByUserId: actor.userId, uploaderLabel: actor.label, trusted: true },
        tx,
      );
      let xmlFileId: string | null = null;
      if (agency.einvoice.enabled) {
        const xml = buildXRechnung(snapshot.figures);
        if (xml.errors.length === 0) {
          const xmlFile = await storeFile(
            { name: documentFileName(snapshot.document, "xml"), type: "application/xml", buffer: Buffer.from(xml.xml, "utf8"), category: "EINVOICE", visibility: "INTERNAL", companyId: invoice.companyId, orderId: invoice.orderId, uploadedByUserId: actor.userId, uploaderLabel: actor.label, trusted: true },
            tx,
          );
          xmlFileId = xmlFile.id;
        }
      }
      const issued = await tx.invoice.update({
        where: { id: invoice.id },
        data: { snapshot: snapshot as unknown as Prisma.InputJsonValue, pdfFileId: pdfFile.id, xmlFileId },
      });
      if (billableIds.length) await tx.billableItem.updateMany({ where: { id: { in: billableIds } }, data: { status: "INVOICED" } });

      // Negative Korrektur mindert den offenen Betrag der Ursprungsrechnung.
      if (invoice.type === "CORRECTION" && issued.grossCents < 0 && invoice.relatedInvoiceId) {
        const original = await lockInvoice(tx, invoice.relatedInvoiceId);
        const creditedCents = original.creditedCents + Math.abs(issued.grossCents);
        await tx.invoice.update({ where: { id: original.id }, data: { creditedCents, status: statusFor({ ...original, creditedCents }) } });
      }

      await logActivity(
        {
          type: "STATUS",
          title: `${issued.title} ${number} ausgestellt`,
          body: `${formatMoney(issued.netCents)} netto, ${formatMoney(issued.grossCents)} brutto${dueDate ? `, fällig am ${formatDay(dueDate)}` : ""}.`,
          companyId: invoice.companyId,
          orderId: invoice.orderId,
          authorUserId: actor.userId,
          authorLabel: actor.label,
          linkUrl: `/finanzen/rechnungen/${invoice.id}`,
          linkLabel: "Rechnung öffnen",
        },
        tx,
      );
      await audit(
        {
          actorUserId: actor.userId,
          actorLabel: actor.label,
          action: "invoice.finalized",
          entityType: "Invoice",
          entityId: invoice.id,
          summary: `${issued.title} ${number} über ${formatMoney(issued.grossCents)} ausgestellt`,
          after: { number, type: invoice.type, netCents: issued.netCents, taxCents: issued.taxCents, grossCents: issued.grossCents, issueDate: isoDay(issueDate), dueDate: dueDate ? isoDay(dueDate) : null, lines: invoice.lines.map((l) => ({ title: l.title, netCents: l.netCents, kind: l.kind })) },
          companyId: invoice.companyId,
          orderId: invoice.orderId,
        },
        tx,
      );
      return { invoice: issued, alreadyIssued: false };
    },
    { timeout: 45000, maxWait: 15000, isolationLevel: "ReadCommitted" },
  );
}

/** Gibt eine ausgestellte Rechnung bewusst für die Rechnungskontakte im Kundenportal frei. */
export async function publishInvoice(invoiceId: string, actor: FinanceActor, opts: { notify?: boolean } = {}) {
  const invoice = await db.invoice.findUnique({ where: { id: invoiceId }, include: { order: { include: { contacts: { where: { receivesInvoices: true }, include: { contact: true } } } }, company: true } });
  if (!invoice) throw new ActionError("Die Rechnung wurde nicht gefunden.");
  if (invoice.status === "DRAFT") throw new ActionError("Nur ausgestellte Rechnungen können im Portal freigegeben werden.");
  if (invoice.publishedAt) return invoice;
  const updated = await db.invoice.update({ where: { id: invoiceId }, data: { publishedAt: new Date(), publishedById: actor.userId } });
  for (const fileId of [invoice.pdfFileId, invoice.xmlFileId]) {
    if (fileId) await db.fileAsset.update({ where: { id: fileId }, data: { visibility: "CLIENT", publishedAt: new Date(), publishedById: actor.userId } });
  }
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "invoice.published", entityType: "Invoice", entityId: invoiceId, summary: `${invoice.title} ${invoice.number} im Kundenportal freigegeben`, companyId: invoice.companyId, orderId: invoice.orderId });
  if (opts.notify !== false) {
    const address = invoice.billingAddress as unknown as AddressSnapshot;
    const recipients = new Map<string, string>();
    for (const oc of invoice.order?.contacts ?? []) if (oc.contact.email) recipients.set(oc.contact.email, `${oc.contact.firstName} ${oc.contact.lastName}`);
    if (recipients.size === 0 && address.email) recipients.set(address.email, address.recipient);
    for (const [email, name] of recipients) {
      await queueMail({
        to: email,
        toName: name,
        templateKey: "invoice.published",
        subject: "{titel} {nummer} von {agentur}",
        body: "Guten Tag,\n\n{titel} {nummer} über {betrag} steht im Kundenportal für Sie bereit:\n{link}\n\n{faelligkeit}",
        vars: {
          titel: invoice.title,
          nummer: invoice.number,
          betrag: formatMoney(invoice.grossCents),
          link: `${(process.env.APP_URL ?? "http://localhost:3000").replace(/\/$/, "")}/portal/rechnungen`,
          faelligkeit: invoice.dueDate ? `Zahlbar bis ${formatDay(invoice.dueDate)}.` : "",
        },
        dedupeKey: `invoice.published:${invoice.id}:${email}`,
        relatedType: "Invoice",
        relatedId: invoice.id,
        companyId: invoice.companyId,
        orderId: invoice.orderId,
        createdById: actor.userId,
      });
    }
  }
  return updated;
}

/**
 * Storniert eine ausgestellte Rechnung vollständig: Es entsteht ein Stornobeleg mit eigener
 * Nummer und Bezug zum Ursprung; die abgerechneten Positionen werden wieder abrechenbar.
 */
export async function cancelInvoice(input: { invoiceId: string; reason: string }, actor: FinanceActor) {
  if (!actor.userId) throw new ActionError("Ein Storno erstellt eine angemeldete Person.");
  return db.$transaction(
    async (tx) => {
      const original = await lockInvoice(tx, input.invoiceId);
      if (original.status === "DRAFT") throw new ActionError("Ein Entwurf wird verworfen, nicht storniert.");
      if (original.status === "CANCELLED") throw new ActionError("Diese Rechnung ist bereits storniert.");
      if (original.type === "CANCELLATION") throw new ActionError("Ein Stornobeleg kann nicht storniert werden.");
      const dependent = await tx.invoiceLine.findFirst({ where: { deductsInvoiceId: original.id, invoice: ACTIVE_INVOICE }, include: { invoice: true } });
      if (dependent) {
        throw new ActionError(`Diese Rechnung ist in ${dependent.invoice.number ? `${dependent.invoice.title} ${dependent.invoice.number}` : "einem Entwurf der Schlussrechnung"} als Abzug berücksichtigt. Stornieren bzw. verwerfen Sie diese zuerst.`);
      }
      const agency = await loadAgency(tx);
      const issueDate = today(agency.timezone);
      const number = await nextNumber(tx, "CREDIT", issueDate);
      const storno = await tx.invoice.create({
        data: {
          number,
          type: "CANCELLATION",
          status: "PAID",
          title: DOCUMENT_TITLES.CANCELLATION,
          companyId: original.companyId,
          orderId: original.orderId,
          relatedInvoiceId: original.id,
          billingAddress: original.billingAddress as Prisma.InputJsonValue,
          issueDate,
          servicePeriodStart: original.servicePeriodStart,
          servicePeriodEnd: original.servicePeriodEnd,
          paymentTermDays: original.paymentTermDays,
          buyerReference: original.buyerReference,
          intro: `hiermit stornieren wir ${original.title} ${original.number} vom ${formatDay(original.issueDate)}.${input.reason ? ` Grund: ${input.reason}` : ""}`,
          finalizedAt: new Date(),
          finalizedById: actor.userId,
          createdById: actor.userId,
          templateKey: "kontor-1",
          lines: {
            create: original.lines
              .filter((l) => l.kind !== "INCLUDED")
              .map((l, index) => ({
                sortOrder: index,
                kind: "ITEM",
                title: l.title,
                description: l.description,
                // Vorzeichen über die Menge umkehren; ältere Abzugszeilen mit negativem Einzelpreis über den Preis.
                quantityMilli: l.unitPriceCents < 0 ? l.quantityMilli : -l.quantityMilli,
                unit: l.unit,
                unitPriceCents: Math.abs(l.unitPriceCents),
                discountBp: l.discountBp,
                taxRateBp: l.taxRateBp,
                netCents: -l.netCents,
                costKind: l.costKind,
                servicePeriodStart: l.servicePeriodStart,
                servicePeriodEnd: l.servicePeriodEnd,
                orderItemId: l.orderItemId,
              })),
          },
        },
      });
      await recalcInvoice(tx, storno.id);
      const snapshot = await buildInvoiceDocument(tx, storno.id);
      const pdf = await renderDocumentPdf(snapshot.document);
      const pdfFile = await storeFile(
        { name: documentFileName(snapshot.document), type: "application/pdf", buffer: pdf, category: "INVOICE_PDF", visibility: original.publishedAt ? "CLIENT" : "INTERNAL", companyId: original.companyId, orderId: original.orderId, uploadedByUserId: actor.userId, uploaderLabel: actor.label, trusted: true },
        tx,
      );
      // E-Rechnung zum Stornobeleg (Typ 384 mit Bezug auf die Ursprungsrechnung) – wie bei der Ausstellung.
      let xmlFileId: string | null = null;
      if (agency.einvoice.enabled) {
        const xml = buildXRechnung(snapshot.figures);
        if (xml.errors.length === 0) {
          const xmlFile = await storeFile(
            { name: documentFileName(snapshot.document, "xml"), type: "application/xml", buffer: Buffer.from(xml.xml, "utf8"), category: "EINVOICE", visibility: original.publishedAt ? "CLIENT" : "INTERNAL", companyId: original.companyId, orderId: original.orderId, uploadedByUserId: actor.userId, uploaderLabel: actor.label, trusted: true },
            tx,
          );
          xmlFileId = xmlFile.id;
        }
      }
      await tx.invoice.update({ where: { id: storno.id }, data: { snapshot: snapshot as unknown as Prisma.InputJsonValue, pdfFileId: pdfFile.id, xmlFileId, publishedAt: original.publishedAt ? new Date() : null } });

      // Zahlungen bleiben erhalten, sind aber wieder nicht zugeordnet.
      const freed = await tx.paymentAllocation.aggregate({ where: { invoiceId: original.id }, _sum: { amountCents: true } });
      await tx.paymentAllocation.deleteMany({ where: { invoiceId: original.id } });
      await tx.invoice.update({ where: { id: original.id }, data: { status: "CANCELLED", cancelledAt: new Date(), paidCents: 0, lockVersion: { increment: 1 } } });
      const billableIds = original.lines.map((l) => l.billableItemId).filter((id): id is string => !!id);
      if (billableIds.length) await tx.billableItem.updateMany({ where: { id: { in: billableIds }, status: "INVOICED" }, data: { status: "READY" } });

      await logActivity(
        { type: "STATUS", title: `${original.title} ${original.number} storniert`, body: `Stornobeleg ${number}. ${input.reason}`, companyId: original.companyId, orderId: original.orderId, authorUserId: actor.userId, authorLabel: actor.label, linkUrl: `/finanzen/rechnungen/${storno.id}`, linkLabel: "Stornobeleg öffnen" },
        tx,
      );
      await audit(
        { actorUserId: actor.userId, actorLabel: actor.label, action: "invoice.cancelled", entityType: "Invoice", entityId: original.id, summary: `${original.title} ${original.number} mit ${number} storniert`, before: { status: original.status, paidCents: original.paidCents }, after: { reason: input.reason, cancellationNumber: number, freedPaymentCents: freed._sum.amountCents ?? 0 }, companyId: original.companyId, orderId: original.orderId },
        tx,
      );
      return { cancellationId: storno.id, number, freedPaymentCents: freed._sum.amountCents ?? 0 };
    },
    { timeout: 45000, maxWait: 15000 },
  );
}

/** Legt den Entwurf einer Rechnungskorrektur an (Gutschrift oder Nachberechnung mit Bezug zur Ursprungsrechnung). */
export async function createCorrectionDraft(input: { invoiceId: string; reason: string; lines: ManualLineInput[] }, actor: FinanceActor) {
  return db.$transaction(async (tx) => {
    const original = await lockInvoice(tx, input.invoiceId);
    if (!ISSUED_STATES.includes(original.status as (typeof ISSUED_STATES)[number]) || original.type === "CANCELLATION") {
      throw new ActionError("Korrigiert werden können nur ausgestellte, nicht stornierte Rechnungen.");
    }
    if (input.lines.length === 0) throw new ActionError("Bitte geben Sie mindestens eine Korrekturposition an.");
    const correction = await tx.invoice.create({
      data: {
        type: "CORRECTION",
        title: DOCUMENT_TITLES.CORRECTION,
        companyId: original.companyId,
        orderId: original.orderId,
        relatedInvoiceId: original.id,
        billingAddress: original.billingAddress as Prisma.InputJsonValue,
        paymentTermDays: original.paymentTermDays,
        buyerReference: original.buyerReference,
        servicePeriodStart: original.servicePeriodStart,
        servicePeriodEnd: original.servicePeriodEnd,
        intro: `zu ${original.title} ${original.number} vom ${formatDay(original.issueDate)} korrigieren wir wie folgt. ${input.reason}`.trim(),
        createdById: actor.userId,
        lines: {
          create: input.lines.map((l, index) => ({
            sortOrder: index,
            kind: "ITEM",
            title: l.title,
            description: l.description ?? "",
            quantityMilli: l.quantityMilli,
            unit: l.unit,
            unitPriceCents: l.unitPriceCents,
            discountBp: l.discountBp ?? 0,
            taxRateBp: l.taxRateBp,
            netCents: lineNet({ quantityMilli: l.quantityMilli, unitPriceCents: l.unitPriceCents, discountBp: l.discountBp ?? 0 }),
            costKind: l.costKind ?? "FEE",
            sourceLabel: `Korrektur zu ${original.number}`,
          })),
        },
      },
    });
    const totalsNow = await recalcInvoice(tx, correction.id);
    if (totalsNow.grossCents < 0 && Math.abs(totalsNow.grossCents) > original.grossCents - original.creditedCents) {
      throw new ActionError("Die Gutschrift übersteigt den Betrag der Ursprungsrechnung.");
    }
    return correction;
  });
}

// ── Zahlungen ──────────────────────────────────────────────────────────────

export interface AllocationInput {
  invoiceId: string;
  amountCents: number;
}

async function applyAllocations(tx: Tx, paymentId: string, allocations: AllocationInput[], actor: FinanceActor) {
  for (const allocation of allocations.slice().sort((a, b) => a.invoiceId.localeCompare(b.invoiceId))) {
    if (allocation.amountCents <= 0) continue;
    const invoice = await lockInvoice(tx, allocation.invoiceId);
    const open = openCents(invoice);
    if (invoice.status === "DRAFT" || invoice.status === "CANCELLED" || invoice.type === "CANCELLATION") throw new ActionError(`Auf ${invoice.number ?? "diesen Beleg"} kann keine Zahlung gebucht werden.`);
    if (allocation.amountCents > open) {
      throw new ActionError(`Auf ${invoice.number} sind nur noch ${formatMoney(open)} offen. Bitte ordnen Sie höchstens diesen Betrag zu; der Rest bleibt als nicht zugeordnete Zahlung stehen.`);
    }
    const existing = await tx.paymentAllocation.findUnique({ where: { paymentId_invoiceId: { paymentId, invoiceId: invoice.id } } });
    if (existing) await tx.paymentAllocation.update({ where: { id: existing.id }, data: { amountCents: existing.amountCents + allocation.amountCents } });
    else await tx.paymentAllocation.create({ data: { paymentId, invoiceId: invoice.id, amountCents: allocation.amountCents } });
    const paidCents = invoice.paidCents + allocation.amountCents;
    const status = statusFor({ ...invoice, paidCents });
    await tx.invoice.update({ where: { id: invoice.id }, data: { paidCents, status } });
    if (status === "PAID") await tx.paymentPromise.updateMany({ where: { invoiceId: invoice.id, status: "OPEN" }, data: { status: "KEPT" } });
    await audit(
      { actorUserId: actor.userId, actorLabel: actor.label, action: "payment.allocated", entityType: "Invoice", entityId: invoice.id, summary: `${formatMoney(allocation.amountCents)} auf ${invoice.number} gebucht`, before: { paidCents: invoice.paidCents, status: invoice.status }, after: { paidCents, status, paymentId }, companyId: invoice.companyId, orderId: invoice.orderId },
      tx,
    );
  }
}

export interface PaymentInput {
  receivedOn: Date;
  amountCents: number;
  method?: string;
  reference?: string;
  payerName?: string;
  companyId?: string | null;
  note?: string | null;
  allocations: AllocationInput[];
  importKey?: string | null;
  importBatchId?: string | null;
}

/** Bucht einen Zahlungseingang und ordnet ihn einer oder mehreren Rechnungen zu (auch teilweise). */
export async function recordPayment(input: PaymentInput, actor: FinanceActor) {
  if (input.amountCents <= 0) throw new ActionError("Der Zahlungsbetrag muss größer als 0 sein.", { amount: "Bitte einen Betrag über 0 angeben." });
  const allocated = input.allocations.reduce((sum, a) => sum + a.amountCents, 0);
  if (allocated > input.amountCents) throw new ActionError(`Zugeordnet sind ${formatMoney(allocated)}, eingegangen aber nur ${formatMoney(input.amountCents)}.`);
  return db.$transaction(async (tx) => {
    if (input.importKey) {
      const duplicate = await tx.payment.findUnique({ where: { importKey: input.importKey } });
      if (duplicate) return { payment: duplicate, duplicate: true, unallocatedCents: 0 };
    }
    const payment = await tx.payment.create({
      data: {
        receivedOn: input.receivedOn,
        amountCents: input.amountCents,
        method: input.method ?? "Überweisung",
        reference: input.reference ?? "",
        payerName: input.payerName ?? "",
        companyId: input.companyId ?? null,
        note: input.note ?? null,
        importKey: input.importKey ?? null,
        importBatchId: input.importBatchId ?? null,
        createdById: actor.userId,
      },
    });
    await audit(
      {
        actorUserId: actor.userId,
        actorLabel: actor.label,
        action: "payment.recorded",
        entityType: "Payment",
        entityId: payment.id,
        summary: `Zahlungseingang über ${formatMoney(payment.amountCents)} vom ${formatDay(payment.receivedOn)} erfasst`,
        after: { amountCents: payment.amountCents, receivedOn: isoDay(payment.receivedOn), method: payment.method, reference: payment.reference, payerName: payment.payerName },
        companyId: payment.companyId,
      },
      tx,
    );
    await applyAllocations(tx, payment.id, input.allocations, actor);
    return { payment, duplicate: false, unallocatedCents: input.amountCents - allocated };
  });
}

/**
 * Entfernt einen irrtümlich erfassten Zahlungseingang. Nur ohne Zuordnung möglich – sonst
 * zuerst die Zuordnungen lösen, damit die Rechnungen wieder ihren offenen Betrag zeigen.
 */
export async function deletePayment(paymentId: string, actor: FinanceActor) {
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Payment" WHERE id = ${paymentId} FOR UPDATE`;
    const payment = await tx.payment.findUnique({ where: { id: paymentId }, include: { allocations: true } });
    if (!payment) return { deleted: false };
    if (payment.allocations.length) throw new ActionError("Dieser Zahlungseingang ist Rechnungen zugeordnet. Bitte lösen Sie zuerst die Zuordnungen.");
    await tx.payment.delete({ where: { id: payment.id } });
    await audit(
      {
        actorUserId: actor.userId,
        actorLabel: actor.label,
        action: "payment.deleted",
        entityType: "Payment",
        entityId: payment.id,
        summary: `Zahlungseingang über ${formatMoney(payment.amountCents)} vom ${formatDay(payment.receivedOn)} entfernt`,
        before: { amountCents: payment.amountCents, receivedOn: isoDay(payment.receivedOn), method: payment.method, reference: payment.reference, payerName: payment.payerName },
        companyId: payment.companyId,
      },
      tx,
    );
    return { deleted: true };
  });
}

/** Zahlungseingänge, deren Betrag nicht vollständig Rechnungen zugeordnet ist – älteste zuerst. */
export async function unallocatedPayments(client: Db): Promise<{ paymentId: string; freeCents: number }[]> {
  const rows = await client.$queryRaw<{ id: string; free: bigint | number }[]>`
    SELECT p.id, p."amountCents" - COALESCE(SUM(a."amountCents"), 0) AS free
    FROM "Payment" p
    LEFT JOIN "PaymentAllocation" a ON a."paymentId" = p.id
    GROUP BY p.id
    HAVING p."amountCents" - COALESCE(SUM(a."amountCents"), 0) > 0
    ORDER BY p."receivedOn" ASC, p."createdAt" ASC`;
  return rows.map((row) => ({ paymentId: row.id, freeCents: Number(row.free) }));
}

/** Ordnet den noch freien Teil einer Zahlung nachträglich Rechnungen zu. */
export async function allocatePayment(input: { paymentId: string; allocations: AllocationInput[] }, actor: FinanceActor) {
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Payment" WHERE id = ${input.paymentId} FOR UPDATE`;
    const payment = await tx.payment.findUnique({ where: { id: input.paymentId }, include: { allocations: true } });
    if (!payment) throw new ActionError("Die Zahlung wurde nicht gefunden.");
    const free = payment.amountCents - payment.allocations.reduce((sum, a) => sum + a.amountCents, 0);
    const wanted = input.allocations.reduce((sum, a) => sum + a.amountCents, 0);
    if (wanted > free) throw new ActionError(`Von dieser Zahlung sind nur noch ${formatMoney(free)} nicht zugeordnet.`);
    await applyAllocations(tx, payment.id, input.allocations, actor);
    return { unallocatedCents: free - wanted };
  });
}

/** Löst eine Zuordnung wieder (z. B. Fehlbuchung). Die Zahlung bleibt als nicht zugeordnet bestehen. */
export async function removeAllocation(allocationId: string, actor: FinanceActor) {
  return db.$transaction(async (tx) => {
    const allocation = await tx.paymentAllocation.findUnique({ where: { id: allocationId } });
    if (!allocation) return;
    const invoice = await lockInvoice(tx, allocation.invoiceId);
    await tx.paymentAllocation.delete({ where: { id: allocationId } });
    const paidCents = Math.max(0, invoice.paidCents - allocation.amountCents);
    const status = invoice.status === "CANCELLED" ? "CANCELLED" : statusFor({ ...invoice, paidCents });
    await tx.invoice.update({ where: { id: invoice.id }, data: { paidCents, status } });
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "payment.unallocated", entityType: "Invoice", entityId: invoice.id, summary: `Zuordnung von ${formatMoney(allocation.amountCents)} zu ${invoice.number} gelöst`, before: { paidCents: invoice.paidCents }, after: { paidCents }, companyId: invoice.companyId, orderId: invoice.orderId }, tx);
  });
}

export interface AllocationSuggestion {
  invoiceId: string;
  number: string;
  company: string;
  openCents: number;
  amountCents: number;
  reason: string;
}

/**
 * Schlägt vor, auf welche offenen Rechnungen ein Zahlungseingang passt: zuerst Rechnungsnummern
 * im Verwendungszweck, dann exakte Beträge, dann eine Sammelüberweisung für mehrere Rechnungen
 * desselben Kunden.
 */
export async function suggestAllocations(client: Db, input: { amountCents: number; reference?: string; payerName?: string; companyId?: string | null; /** Bereits verplante Beträge je Rechnung (z. B. frühere Zeilen eines Imports). */ reserved?: ReadonlyMap<string, number> }): Promise<AllocationSuggestion[]> {
  const open = (
    await client.invoice.findMany({
      where: { status: { in: ["ISSUED", "PARTIALLY_PAID"] }, type: { not: "CANCELLATION" }, ...(input.companyId ? { companyId: input.companyId } : {}) },
      include: { company: { select: { name: true } } },
      orderBy: { dueDate: "asc" },
      take: 500,
    })
  )
    .map((i) => ({ invoice: i, open: openCents(i) - (input.reserved?.get(i.id) ?? 0) }))
    .filter((i) => i.open > 0);
  const text = `${input.reference ?? ""}`.toUpperCase().replace(/\s+/g, "");
  const named = open.filter((i) => i.invoice.number && text.includes(i.invoice.number.toUpperCase().replace(/\s+/g, "")));
  const toSuggestion = (rows: typeof open, reason: string): AllocationSuggestion[] => {
    let rest = input.amountCents;
    const out: AllocationSuggestion[] = [];
    for (const row of rows) {
      if (rest <= 0) break;
      const amount = Math.min(rest, row.open);
      out.push({ invoiceId: row.invoice.id, number: row.invoice.number ?? "", company: row.invoice.company.name, openCents: row.open, amountCents: amount, reason });
      rest -= amount;
    }
    return out;
  };
  if (named.length) return toSuggestion(named, named.length > 1 ? "Rechnungsnummern im Verwendungszweck (Sammelüberweisung)" : "Rechnungsnummer im Verwendungszweck");
  const exact = open.filter((i) => i.open === input.amountCents);
  if (exact.length === 1) return toSuggestion(exact, "Betrag entspricht genau dem offenen Betrag");
  // Sammelüberweisung: zwei oder drei offene Rechnungen eines Kunden ergeben zusammen den Betrag
  const byCompany = new Map<string, typeof open>();
  for (const row of open) byCompany.set(row.invoice.companyId, [...(byCompany.get(row.invoice.companyId) ?? []), row]);
  for (const rows of byCompany.values()) {
    for (let a = 0; a < rows.length; a++) {
      for (let b = a + 1; b < rows.length; b++) {
        if (rows[a].open + rows[b].open === input.amountCents) return toSuggestion([rows[a], rows[b]], "Summe zweier offener Rechnungen dieses Kunden");
        for (let c = b + 1; c < rows.length && rows.length <= 12; c++) {
          if (rows[a].open + rows[b].open + rows[c].open === input.amountCents) return toSuggestion([rows[a], rows[b], rows[c]], "Summe dreier offener Rechnungen dieses Kunden");
        }
      }
    }
  }
  if (input.companyId && open.length) return toSuggestion(open, "Älteste offene Rechnungen zuerst");
  return [];
}

// ── Mahnwesen ──────────────────────────────────────────────────────────────

export interface ReminderDue {
  invoiceId: string;
  number: string;
  company: string;
  level: number;
  daysOverdue: number;
  openCents: number;
}

/**
 * Frühester Tag einer Erinnerungsstufe: die Frist ab Fälligkeit laut Einstellungen – aber nie
 * dichter auf die vorige Erinnerung als der Abstand der beiden Stufen. Wurde die erste
 * Erinnerung spät versendet, folgt die Mahnung also nicht am selben Tag.
 */
function reminderLevelFrom(levels: number[], index: number, dueDate: Date, reminders: { level: number; sentAt: Date | null; createdAt: Date }[], timezone: string): Date {
  const byRule = addDays(dueDate, levels[index]);
  const previous = index > 0 ? reminders.find((r) => r.level === index) : undefined;
  if (!previous) return byRule;
  const afterPrevious = addDays(toDay(previous.sentAt ?? previous.createdAt, timezone), Math.max(1, levels[index] - levels[index - 1]));
  return afterPrevious > byRule ? afterPrevious : byRule;
}

/** Welche Erinnerungen sind fällig? Pausierte Rechnungen (z. B. wegen Zahlungszusage) bleiben außen vor. */
export async function dueReminders(client: Db, now: Date): Promise<ReminderDue[]> {
  const agency = await loadAgency(client);
  const levels = agency.reminderRules.invoiceLevels;
  const invoices = await client.invoice.findMany({
    where: { status: { in: ["ISSUED", "PARTIALLY_PAID"] }, type: { not: "CANCELLATION" }, dueDate: { lt: now }, remindersPaused: false, OR: [{ remindersPausedUntil: null }, { remindersPausedUntil: { lt: now } }] },
    include: { reminders: true, company: { select: { name: true } } },
  });
  const due: ReminderDue[] = [];
  for (const invoice of invoices) {
    const open = openCents(invoice);
    if (open <= 0 || !invoice.dueDate) continue;
    const daysOverdue = Math.round((now.getTime() - invoice.dueDate.getTime()) / 86400000);
    const sent = new Set(invoice.reminders.map((r) => r.level));
    const nextLevel = levels.findIndex((_, index) => !sent.has(index + 1));
    if (nextLevel < 0 || now.getTime() < reminderLevelFrom(levels, nextLevel, invoice.dueDate, invoice.reminders, agency.timezone).getTime()) continue;
    due.push({ invoiceId: invoice.id, number: invoice.number ?? "", company: invoice.company.name, level: nextLevel + 1, daysOverdue, openCents: open });
  }
  return due;
}

/** Empfänger einer Erinnerung: Rechnungskontakt des Auftrags, ersatzweise die E-Mail der Rechnungsanschrift. */
function reminderEmail(invoice: { billingAddress: unknown; order: { contacts: { contact: { email: string | null } }[] } | null }): string | null {
  const address = invoice.billingAddress as unknown as AddressSnapshot;
  return invoice.order?.contacts.find((c) => c.contact.email)?.contact.email ?? address?.email ?? null;
}

export interface ReminderState {
  invoiceId: string;
  number: string;
  title: string;
  companyId: string;
  company: string;
  orderId: string | null;
  dueDate: Date;
  daysOverdue: number;
  openCents: number;
  sent: { level: number; sentAt: Date | null; status: string }[];
  /** Nächste noch nicht versendete Stufe; null, wenn alle Stufen versendet sind. */
  nextLevel: number | null;
  /** Tage bis zur Fälligkeit der nächsten Stufe; 0 = jetzt fällig. */
  nextLevelInDays: number | null;
  /** Tag, ab dem die nächste Stufe fällig ist (Frist ab Fälligkeit und Abstand zur vorigen Erinnerung). */
  nextLevelFrom: Date | null;
  /** true, wenn die nächste Stufe jetzt versendet werden soll (nicht pausiert, Frist erreicht). */
  due: boolean;
  paused: boolean;
  pausedUntil: Date | null;
  pauseNote: string | null;
  promise: { promisedDate: Date; amountCents: number | null; note: string } | null;
  /** Adresse, an die die nächste Erinnerung ginge; null, wenn keine hinterlegt ist. */
  recipient: string | null;
}

/**
 * Stand des Mahnwesens für alle überfälligen offenen Rechnungen: versendete Stufen, nächste
 * Stufe, Pause und Zahlungszusage. Gleiche Regeln wie `dueReminders`.
 */
export async function reminderOverview(client: Db, now: Date, where: Prisma.InvoiceWhereInput = {}): Promise<ReminderState[]> {
  const agency = await loadAgency(client);
  const levels = agency.reminderRules.invoiceLevels;
  const invoices = await client.invoice.findMany({
    where: { AND: [where, { status: { in: ["ISSUED", "PARTIALLY_PAID"] }, type: { not: "CANCELLATION" }, dueDate: { lt: now } }] },
    include: {
      reminders: { orderBy: { level: "asc" } },
      company: { select: { name: true } },
      promises: { where: { status: "OPEN" }, orderBy: { createdAt: "desc" }, take: 1 },
      order: { select: { contacts: { where: { receivesInvoices: true }, select: { contact: { select: { email: true } } } } } },
    },
    orderBy: { dueDate: "asc" },
  });
  const rows: ReminderState[] = [];
  for (const invoice of invoices) {
    const open = openCents(invoice);
    if (open <= 0 || !invoice.dueDate) continue;
    const daysOverdue = Math.round((now.getTime() - invoice.dueDate.getTime()) / 86400000);
    const sentLevels = new Set(invoice.reminders.map((r) => r.level));
    const nextIndex = levels.findIndex((_, index) => !sentLevels.has(index + 1));
    const nextLevel = nextIndex >= 0 ? nextIndex + 1 : null;
    const nextLevelFrom = nextIndex >= 0 ? reminderLevelFrom(levels, nextIndex, invoice.dueDate, invoice.reminders, agency.timezone) : null;
    const nextLevelInDays = nextLevelFrom ? Math.max(0, Math.ceil((nextLevelFrom.getTime() - now.getTime()) / 86400000)) : null;
    const paused = invoice.remindersPaused || (!!invoice.remindersPausedUntil && invoice.remindersPausedUntil >= now);
    const promise = invoice.promises[0] ?? null;
    rows.push({
      invoiceId: invoice.id,
      number: invoice.number ?? "",
      title: invoice.title,
      companyId: invoice.companyId,
      company: invoice.company.name,
      orderId: invoice.orderId,
      dueDate: invoice.dueDate,
      daysOverdue,
      openCents: open,
      sent: invoice.reminders.map((r) => ({ level: r.level, sentAt: r.sentAt, status: r.status })),
      nextLevel,
      nextLevelInDays,
      nextLevelFrom,
      due: !paused && nextLevel !== null && nextLevelInDays === 0,
      paused,
      pausedUntil: invoice.remindersPausedUntil,
      pauseNote: invoice.reminderPauseNote,
      promise: promise ? { promisedDate: promise.promisedDate, amountCents: promise.amountCents, note: promise.note } : null,
      recipient: reminderEmail(invoice),
    });
  }
  return rows;
}

/** Versendet eine Zahlungserinnerung. Je Rechnung und Stufe genau einmal. */
export async function sendReminder(input: { invoiceId: string; level: number }, actor: FinanceActor) {
  const invoice = await db.invoice.findUnique({ where: { id: input.invoiceId }, include: { order: { include: { contacts: { where: { receivesInvoices: true }, include: { contact: true } } } }, reminders: true } });
  if (!invoice || !invoice.number) throw new ActionError("Die Rechnung wurde nicht gefunden.");
  const open = openCents(invoice);
  if (open <= 0) throw new ActionError("Diese Rechnung ist ausgeglichen.");
  const agency = await loadAgency();
  const now = today(agency.timezone);
  if (invoice.remindersPaused || (invoice.remindersPausedUntil && invoice.remindersPausedUntil >= now)) {
    throw new ActionError(`Erinnerungen zu dieser Rechnung sind pausiert${invoice.remindersPausedUntil ? ` bis ${formatDay(invoice.remindersPausedUntil)}` : ""}${invoice.reminderPauseNote ? `: ${invoice.reminderPauseNote}` : ""}.`);
  }
  if (invoice.reminders.some((r) => r.level === input.level)) throw new ActionError(`Die ${input.level}. Erinnerung wurde bereits versendet.`);
  if (!invoice.dueDate || invoice.dueDate >= now) throw new ActionError("Diese Rechnung ist noch nicht überfällig.");
  if (input.level < 1 || input.level > agency.reminderRules.invoiceLevels.length) throw new ActionError(`Die Stufe ${input.level} ist in den Einstellungen nicht vorgesehen.`);
  for (let level = 1; level < input.level; level++) {
    if (!invoice.reminders.some((r) => r.level === level)) throw new ActionError(`Vor der ${input.level}. Stufe steht noch die ${level}. Erinnerung aus.`);
  }
  const email = reminderEmail(invoice);
  const text = [agency.documentTexts.reminder1, agency.documentTexts.reminder2, agency.documentTexts.reminder3][Math.min(input.level, 3) - 1];
  const vars = { nummer: invoice.number, betrag: formatMoney(invoice.grossCents), offen: formatMoney(open), faellig: formatDay(invoice.dueDate), frist: formatDay(addDays(now, 7)) };
  let outboxId: string | null = null;
  if (email) {
    const message = await queueMail({
      to: email,
      subject: `${input.level === 1 ? "Zahlungserinnerung" : `${input.level}. Mahnung`} zu Rechnung ${invoice.number}`,
      body: `Guten Tag,\n\n${renderPlaceholders(text, vars)}`,
      dedupeKey: `reminder:${invoice.id}:${input.level}`,
      relatedType: "Invoice",
      relatedId: invoice.id,
      companyId: invoice.companyId,
      orderId: invoice.orderId,
      createdById: actor.userId,
    });
    outboxId = message.id;
  }
  try {
    await db.invoiceReminder.create({ data: { invoiceId: invoice.id, level: input.level, status: email ? "SENT" : "NO_ADDRESS", sentAt: new Date(), outboxId, createdById: actor.userId, note: email ? null : "Keine E-Mail-Adresse für Rechnungen hinterlegt" } });
  } catch (error) {
    // Zwei gleichzeitige Versuche: Die Stufe ist je Rechnung eindeutig, die E-Mail über ihren Schlüssel ebenfalls.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") throw new ActionError(`Die ${input.level}. Erinnerung wurde bereits versendet.`);
    throw error;
  }
  await logActivity({ type: "EMAIL_OUT", title: `${input.level === 1 ? "Zahlungserinnerung" : `${input.level}. Mahnung`} zu ${invoice.number}`, body: `Offen: ${formatMoney(open)}.`, companyId: invoice.companyId, orderId: invoice.orderId, authorUserId: actor.userId, authorLabel: actor.label, linkUrl: `/finanzen/rechnungen/${invoice.id}`, linkLabel: "Rechnung öffnen" });
  return { sentTo: email ?? null };
}

/** Hält eine Zahlungszusage fest und pausiert die Erinnerungen bis zum zugesagten Termin. */
export async function recordPaymentPromise(input: { invoiceId: string; promisedDate: Date; amountCents?: number | null; note?: string }, actor: FinanceActor) {
  return db.$transaction(async (tx) => {
    const invoice = await lockInvoice(tx, input.invoiceId);
    if (openCents(invoice) <= 0) throw new ActionError("Diese Rechnung ist nicht offen.");
    await tx.paymentPromise.updateMany({ where: { invoiceId: invoice.id, status: "OPEN" }, data: { status: "REPLACED" } });
    const promise = await tx.paymentPromise.create({ data: { invoiceId: invoice.id, promisedDate: input.promisedDate, amountCents: input.amountCents ?? null, note: input.note ?? "", createdById: actor.userId } });
    await tx.invoice.update({ where: { id: invoice.id }, data: { remindersPausedUntil: input.promisedDate, reminderPauseNote: `Zahlung zugesagt bis ${formatDay(input.promisedDate)}${input.note ? ` – ${input.note}` : ""}` } });
    await logActivity({ type: "COMMITMENT", title: `Zahlungszusage zu ${invoice.number}`, body: `Zugesagt bis ${formatDay(input.promisedDate)}${input.amountCents ? ` über ${formatMoney(input.amountCents)}` : ""}. ${input.note ?? ""}`.trim(), companyId: invoice.companyId, orderId: invoice.orderId, authorUserId: actor.userId, authorLabel: actor.label, dueDate: input.promisedDate, linkUrl: `/finanzen/rechnungen/${invoice.id}`, linkLabel: "Rechnung öffnen" }, tx);
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "invoice.payment_promise", entityType: "Invoice", entityId: invoice.id, summary: `Zahlungszusage zu ${invoice.number} bis ${formatDay(input.promisedDate)}`, after: { promisedDate: isoDay(input.promisedDate), amountCents: input.amountCents ?? null }, companyId: invoice.companyId, orderId: invoice.orderId }, tx);
    return promise;
  });
}

export async function setRemindersPaused(input: { invoiceId: string; paused: boolean; note?: string | null }, actor: FinanceActor) {
  const current = await db.invoice.findUnique({ where: { id: input.invoiceId } });
  if (!current) throw new ActionError("Die Rechnung wurde nicht gefunden.");
  if (input.paused && openCents(current) <= 0) throw new ActionError("Diese Rechnung ist nicht offen.");
  const invoice = await db.invoice.update({ where: { id: input.invoiceId }, data: { remindersPaused: input.paused, remindersPausedUntil: input.paused ? undefined : null, reminderPauseNote: input.paused ? (input.note ?? null) : null } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: input.paused ? "invoice.reminders_paused" : "invoice.reminders_resumed", entityType: "Invoice", entityId: invoice.id, summary: `Erinnerungen zu ${invoice.number} ${input.paused ? "pausiert" : "fortgesetzt"}`, after: { note: input.note ?? null }, companyId: invoice.companyId, orderId: invoice.orderId });
  return invoice;
}

// ── Auftragsfinanzen ───────────────────────────────────────────────────────

export interface OrderFinance {
  /** Vereinbartes Honorar der ursprünglichen einmaligen Leistungen. */
  originalFeeCents: number;
  /** Bestätigte Nachträge (einmalig). */
  changeFeeCents: number;
  /** Laufendes Honorar je Monat. */
  monthlyFeeCents: number;
  /** Über die Agentur abgerechnete Fremdkosten (vereinbart). */
  thirdPartyCents: number;
  /** Mediabudget: nie Agenturhonorar. */
  mediaDirectMonthlyCents: number;
  mediaViaAgencyMonthlyCents: number;
  plannedMinutes: number | null;
  actualMinutes: number;
  plannedLabourCents: number | null;
  actualLabourCents: number;
  /** Erfasste Zeit ohne hinterlegten Kostensatz (in Minuten). */
  unratedMinutes: number;
  expectedExternalCents: number | null;
  actualExpenseCents: number;
  /** Erwarteter Deckungsbeitrag der einmaligen Leistungen; null, wenn Kostenangaben fehlen. */
  expectedMarginCents: number | null;
  /** Bisheriger Deckungsbeitrag: berechnet − Arbeit − Fremdkosten. */
  actualMarginCents: number;
  invoicedNetCents: number;
  invoicedGrossCents: number;
  paidCents: number;
  openCents: number;
  overdueCents: number;
  readyCents: number;
  plannedCents: number;
  missing: string[];
}

/**
 * Wirtschaftliche Sicht auf einen Auftrag. Gewinn (Honorar − Kosten) und Liquidität
 * (berechnet, bezahlt, offen) werden getrennt ausgewiesen; direkt bezahltes Mediabudget
 * zählt in keine der Größen.
 */
export async function orderFinance(client: Db, orderId: string, now: Date): Promise<OrderFinance> {
  const [items, billables, invoices, expenses, entries] = await Promise.all([
    client.orderItem.findMany({ where: { orderId, status: { not: "CANCELLED" } } }),
    client.billableItem.findMany({ where: { orderId } }),
    client.invoice.findMany({ where: { orderId, status: { in: ["ISSUED", "PARTIALLY_PAID", "PAID", "CANCELLED"] } }, include: { lines: true } }),
    client.expense.findMany({ where: { orderId } }),
    client.timeEntry.findMany({ where: { orderId, kind: { not: "INTERNAL" } }, include: { user: { select: { costRateCents: true } } } }),
  ]);
  const direct = (i: { costKind: string; mediaPayer: string | null }) => i.costKind === "MEDIA_BUDGET" && i.mediaPayer !== "VIA_AGENCY";
  const fee = items.filter((i) => i.costKind === "FEE");
  const oneTimeFee = fee.filter((i) => i.billing === "ONE_TIME");
  const missing: string[] = [];
  let plannedMinutes: number | null = 0;
  let plannedLabourCents: number | null = 0;
  let expectedExternalCents: number | null = 0;
  for (const item of oneTimeFee) {
    if (item.plannedMinutes === null) {
      plannedMinutes = null;
      plannedLabourCents = null;
      missing.push(`Zeitansatz für „${item.title}“`);
    } else if (item.internalCostRateCents === null) {
      if (plannedMinutes !== null) plannedMinutes += item.plannedMinutes;
      plannedLabourCents = null;
      missing.push(`Kostensatz für „${item.title}“`);
    } else {
      if (plannedMinutes !== null) plannedMinutes += item.plannedMinutes;
      if (plannedLabourCents !== null) plannedLabourCents += Math.round((item.plannedMinutes * item.internalCostRateCents) / 60);
    }
  }
  for (const item of items.filter((i) => i.billing === "ONE_TIME" && i.costKind !== "MEDIA_BUDGET")) {
    if (item.costKind === "THIRD_PARTY" && item.expectedExternalCostCents === null) {
      expectedExternalCents = null;
      missing.push(`Fremdkosten für „${item.title}“`);
    } else if (expectedExternalCents !== null) expectedExternalCents += item.expectedExternalCostCents ?? 0;
  }
  let actualMinutes = 0;
  let actualLabourCents = 0;
  let unratedMinutes = 0;
  for (const entry of entries) {
    actualMinutes += entry.minutes;
    const rate = entry.costRateCents ?? entry.user.costRateCents;
    if (rate === null || rate === undefined) unratedMinutes += entry.minutes;
    else actualLabourCents += Math.round((entry.minutes * rate) / 60);
  }
  if (unratedMinutes > 0) missing.push("Kostensatz für einen Teil der erfassten Zeit");
  const originalFeeCents = oneTimeFee.filter((i) => !i.sourceChangeRequestId).reduce((sum, i) => sum + i.netCents, 0);
  const changeFeeCents = oneTimeFee.filter((i) => i.sourceChangeRequestId).reduce((sum, i) => sum + i.netCents, 0);
  const thirdPartyCents = items.filter((i) => i.costKind === "THIRD_PARTY" && i.billing === "ONE_TIME").reduce((sum, i) => sum + i.netCents, 0);
  const valid = invoices.filter((i) => i.status !== "CANCELLED");
  // Stornobelege heben stornierte Rechnungen auf; beide zählen nicht.
  const counted = valid.filter((i) => i.type !== "CANCELLATION");
  const invoicedNetCents = counted.reduce((sum, i) => sum + i.netCents, 0);
  const invoicedGrossCents = counted.reduce((sum, i) => sum + i.grossCents, 0);
  const paidCents = counted.reduce((sum, i) => sum + i.paidCents, 0);
  const open = counted.reduce((sum, i) => sum + openCents(i), 0);
  const overdueCents = counted.filter((i) => i.dueDate && i.dueDate < now).reduce((sum, i) => sum + openCents(i), 0);
  const actualExpenseCents = expenses.reduce((sum, e) => sum + e.netCents, 0);
  const oneTimeRevenue = originalFeeCents + changeFeeCents + thirdPartyCents;
  return {
    originalFeeCents,
    changeFeeCents,
    monthlyFeeCents: fee.filter((i) => i.billing === "MONTHLY").reduce((sum, i) => sum + i.netCents, 0),
    thirdPartyCents,
    mediaDirectMonthlyCents: items.filter((i) => direct(i)).reduce((sum, i) => sum + i.netCents, 0),
    mediaViaAgencyMonthlyCents: items.filter((i) => i.costKind === "MEDIA_BUDGET" && !direct(i)).reduce((sum, i) => sum + i.netCents, 0),
    plannedMinutes,
    actualMinutes,
    plannedLabourCents,
    actualLabourCents,
    unratedMinutes,
    expectedExternalCents,
    actualExpenseCents,
    expectedMarginCents: plannedLabourCents === null || expectedExternalCents === null ? null : oneTimeRevenue - plannedLabourCents - expectedExternalCents,
    actualMarginCents: invoicedNetCents - actualLabourCents - actualExpenseCents,
    invoicedNetCents,
    invoicedGrossCents,
    paidCents,
    openCents: open,
    overdueCents,
    readyCents: billables.filter((b) => b.status === "READY").reduce((sum, b) => sum + b.netCents, 0),
    plannedCents: billables.filter((b) => b.status === "PLANNED").reduce((sum, b) => sum + b.netCents, 0),
    missing: [...new Set(missing)],
  };
}
