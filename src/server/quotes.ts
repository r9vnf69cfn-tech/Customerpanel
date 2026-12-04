import "server-only";
import { audit } from "@/lib/audit";
import { addDays, formatDay, today } from "@/lib/dates";
import { db, type Db, type Tx } from "@/lib/db";
import { formatMoney, lineNet } from "@/lib/money";
import { nextNumber } from "@/lib/numbering";
import { isDirectMedia, normalizeSelection, quoteTotals } from "@/lib/quote-calc";
import { loadAgency } from "@/lib/settings";
import { ActionError, ConflictError } from "@/lib/errors";
import { storeFile } from "@/lib/storage";

import { logActivity } from "@/server/activity";
import { buildQuoteDocument } from "@/server/documents/build";
import { documentFileName, renderDocumentPdf } from "@/server/documents/pdf";
import { emitEvent } from "@/server/events";
import { composeMail, queueMail, type MailInput } from "@/server/mail";
import { notify } from "@/server/notify";
import { applyPriceListUpdate, resolvePrice } from "@/server/pricing";
import { parsePaymentPlan, validatePaymentPlan, type PaymentPlanStep } from "@/server/template-types";
import type { Prisma } from "@/generated/prisma/client";

// Angebote.
//
// Ein Angebot hat Versionen. Nur ein Entwurf ist änderbar; mit dem Versand wird die Version
// eingefroren (Positionen, Preise, Texte, PDF). Jede Änderung danach erzeugt eine neue
// Version. Der Kunde nimmt genau eine konkrete Version mit seiner Auswahl an – daraus
// entsteht der Auftrag.

export interface Actor {
  userId: string | null;
  contactId?: string | null;
  label: string;
}

const APP_URL = () => (process.env.APP_URL ?? "http://localhost:3000").replace(/\/$/, "");

async function lockVersion(tx: Tx, versionId: string) {
  await tx.$queryRaw`SELECT id FROM "QuoteVersion" WHERE id = ${versionId} FOR UPDATE`;
  const version = await tx.quoteVersion.findUnique({ where: { id: versionId }, include: { quote: { include: { company: true, contact: true } }, items: { orderBy: { sortOrder: "asc" } } } });
  if (!version) throw new ActionError("Das Angebot wurde nicht gefunden.");
  return version;
}

function assertDraft(version: { status: string }) {
  if (version.status !== "DRAFT") {
    throw new ActionError("Diese Version ist bereits versandt und kann nicht mehr geändert werden. Legen Sie für Änderungen eine neue Version an.");
  }
}

export async function createQuote(
  input: { companyId: string; contactId?: string | null; brandId?: string | null; leadId?: string | null; title: string; desiredStart?: Date | null },
  actor: Actor,
) {
  return db.$transaction(async (tx) => {
    const company = await tx.company.findUnique({ where: { id: input.companyId }, include: { contacts: { where: { archivedAt: null }, orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }] } } });
    if (!company) throw new ActionError("Der Kunde wurde nicht gefunden.");
    if (input.contactId && !company.contacts.some((c) => c.id === input.contactId)) throw new ActionError("Der Kontakt gehört nicht zu diesem Kunden.", { contactId: "Bitte einen Kontakt dieses Kunden wählen." });
    if (input.brandId && !(await tx.brand.findFirst({ where: { id: input.brandId, companyId: company.id }, select: { id: true } }))) {
      throw new ActionError("Die Marke gehört nicht zu diesem Kunden.", { brandId: "Bitte eine Marke dieses Kunden wählen." });
    }
    if (input.leadId && !(await tx.lead.findUnique({ where: { id: input.leadId }, select: { id: true } }))) throw new ActionError("Die Anfrage wurde nicht gefunden.");
    const agency = await loadAgency(tx);
    const number = await nextNumber(tx, "QUOTE");
    const now = today(agency.timezone);
    const quote = await tx.quote.create({
      data: {
        number,
        title: input.title,
        companyId: company.id,
        contactId: input.contactId ?? company.contacts[0]?.id ?? null,
        brandId: input.brandId ?? null,
        leadId: input.leadId ?? null,
        ownerId: actor.userId,
        versions: {
          create: {
            versionNo: 1,
            priceDate: now,
            validUntil: addDays(now, agency.quoteValidDays),
            desiredStart: input.desiredStart ?? null,
            paymentTermDays: company.paymentTermDays ?? agency.paymentTermDays,
          },
        },
      },
      include: { versions: true },
    });
    await audit({ actorUserId: actor.userId, action: "quote.created", entityType: "Quote", entityId: quote.id, summary: `Angebot ${number} „${input.title}“ angelegt`, companyId: company.id }, tx);
    return quote;
  });
}

/** Stellt die Daten einer Angebotsposition aus einer Katalogleistung zusammen (Preis am Stichtag). */
export async function itemFromService(
  client: Db,
  input: { serviceId: string; companyId: string; priceDate: Date; quantityMilli?: number | null },
): Promise<Omit<Prisma.QuoteItemUncheckedCreateInput, "quoteVersionId">> {
  const service = await client.service.findUnique({ where: { id: input.serviceId } });
  if (!service || service.archivedAt) throw new ActionError("Die Leistung ist nicht mehr im Katalog.");
  const quantityMilli = Math.max(input.quantityMilli ?? service.defaultQuantityMilli, service.minQuantityMilli ?? 0) || 1000;
  const price = await resolvePrice(client, { serviceId: service.id, companyId: input.companyId, date: input.priceDate, quantityMilli });
  return {
    serviceId: service.id,
    domain: service.domain,
    title: service.name,
    description: [service.description, service.exclusions ? `Nicht enthalten: ${service.exclusions}` : ""].filter(Boolean).join("\n\n"),
    quantityMilli,
    unit: service.unit,
    unitPriceCents: price.unitPriceCents ?? 0,
    listPriceCents: price.listPriceCents,
    priceVersionId: price.priceVersionId,
    priceSource: price.source,
    taxRateBp: service.taxRateBp,
    costKind: service.costKind,
    mediaPayer: service.mediaPayer,
    billing: service.billing,
    termMonths: service.defaultTermMonths,
    isOptional: service.optionalByDefault,
    optionGroup: service.variantGroup,
    selected: !service.optionalByDefault,
    plannedMinutes: service.plannedMinutes,
    internalCostRateCents: service.internalCostRateCents,
    expectedExternalCostCents: service.expectedExternalCostCents,
    includedRevisions: service.includedRevisions,
    deliverables: service.deliverables as Prisma.InputJsonValue,
    contractTerms: (service.contractTerms ?? undefined) as Prisma.InputJsonValue | undefined,
  };
}

async function touch(tx: Tx, versionId: string) {
  await tx.quoteVersion.update({ where: { id: versionId }, data: { lockVersion: { increment: 1 } } });
}

export async function addServiceItem(input: { versionId: string; serviceId: string; quantityMilli?: number | null }, actor: Actor) {
  return db.$transaction(async (tx) => {
    const version = await lockVersion(tx, input.versionId);
    assertDraft(version);
    const data = await itemFromService(tx, { serviceId: input.serviceId, companyId: version.quote.companyId, priceDate: version.priceDate, quantityMilli: input.quantityMilli });
    // In einer Variantengruppe ist genau eine Möglichkeit vorgewählt: die erste.
    if (data.optionGroup) data.selected = !data.isOptional && !version.items.some((i) => i.optionGroup === data.optionGroup && i.selected);
    const item = await tx.quoteItem.create({ data: { ...data, quoteVersionId: version.id, sortOrder: version.items.length } });
    // Zahlungsplan der ersten einmaligen Leistung übernehmen, solange keiner festgelegt ist.
    if (parsePaymentPlan(version.paymentPlan).length === 0 && data.billing === "ONE_TIME") {
      const service = await tx.service.findUnique({ where: { id: input.serviceId }, select: { defaultPaymentPlan: true } });
      const plan = parsePaymentPlan(service?.defaultPaymentPlan);
      if (plan.length) await tx.quoteVersion.update({ where: { id: version.id }, data: { paymentPlan: plan as unknown as Prisma.InputJsonValue } });
    }
    await touch(tx, version.id);
    void actor;
    return item;
  });
}

export async function addPackage(input: { versionId: string; packageId: string }, actor: Actor) {
  return db.$transaction(async (tx) => {
    const version = await lockVersion(tx, input.versionId);
    assertDraft(version);
    const pkg = await tx.package.findUnique({ where: { id: input.packageId }, include: { items: { orderBy: { sortOrder: "asc" } } } });
    if (!pkg || pkg.archivedAt) throw new ActionError("Das Paket ist nicht mehr verfügbar.");
    let sort = version.items.length;
    let plan = parsePaymentPlan(version.paymentPlan);
    const chosenGroups = new Set(version.items.filter((i) => i.optionGroup && i.selected).map((i) => i.optionGroup));
    for (const entry of pkg.items) {
      const data = await itemFromService(tx, { serviceId: entry.serviceId, companyId: version.quote.companyId, priceDate: version.priceDate, quantityMilli: entry.quantityMilli });
      const optionGroup = entry.optionGroup ?? data.optionGroup ?? null;
      const isOptional = entry.isOptional || !!data.isOptional;
      let selected = !isOptional;
      if (optionGroup) {
        // Pflichtvariante: die erste ist vorgewählt. Optionale Variante: nichts ist vorgewählt.
        selected = !isOptional && !chosenGroups.has(optionGroup);
        if (selected) chosenGroups.add(optionGroup);
      }
      await tx.quoteItem.create({ data: { ...data, quoteVersionId: version.id, sortOrder: sort++, discountBp: entry.discountBp, isOptional, optionGroup, selected } });
      if (plan.length === 0 && data.billing === "ONE_TIME") {
        const service = await tx.service.findUnique({ where: { id: entry.serviceId }, select: { defaultPaymentPlan: true } });
        plan = parsePaymentPlan(service?.defaultPaymentPlan);
        if (plan.length) await tx.quoteVersion.update({ where: { id: version.id }, data: { paymentPlan: plan as unknown as Prisma.InputJsonValue } });
      }
    }
    await touch(tx, version.id);
    void actor;
    return pkg;
  });
}

export async function addFreeItem(
  input: { versionId: string; title: string; billing: "ONE_TIME" | "MONTHLY"; costKind: "FEE" | "THIRD_PARTY" | "MEDIA_BUDGET"; mediaPayer?: "CLIENT_DIRECT" | "VIA_AGENCY" | null },
  actor: Actor,
) {
  return db.$transaction(async (tx) => {
    const version = await lockVersion(tx, input.versionId);
    assertDraft(version);
    const agency = await loadAgency(tx);
    const item = await tx.quoteItem.create({
      data: {
        quoteVersionId: version.id,
        sortOrder: version.items.length,
        title: input.title,
        unit: input.billing === "MONTHLY" ? "Monat" : "Pauschal",
        billing: input.billing,
        costKind: input.costKind,
        mediaPayer: input.costKind === "MEDIA_BUDGET" ? (input.mediaPayer ?? "CLIENT_DIRECT") : null,
        taxRateBp: agency.defaultTaxRateBp,
        priceSource: "MANUAL",
      },
    });
    await touch(tx, version.id);
    void actor;
    return item;
  });
}

export interface ItemPatch {
  title?: string;
  description?: string;
  quantityMilli?: number;
  unit?: string;
  unitPriceCents?: number;
  discountBp?: number;
  taxRateBp?: number;
  isOptional?: boolean;
  optionGroup?: string | null;
  selected?: boolean;
  termMonths?: number | null;
  includedRevisions?: number;
  plannedMinutes?: number | null;
  internalCostRateCents?: number | null;
  expectedExternalCostCents?: number | null;
  mediaPayer?: "CLIENT_DIRECT" | "VIA_AGENCY" | null;
}

/**
 * Ändert eine Position. `expectedVersion` ist die Fassung, die der Bearbeiter gesehen hat.
 * Für das Speichern einzelner Zellen kann zusätzlich `before` mitgegeben werden – der Stand der
 * geänderten Angaben, wie er dem Bearbeiter vorlag: Hat sich inzwischen nur etwas anderes am
 * Angebot geändert, gilt die Änderung; wurde genau diese Angabe geändert, entsteht ein Konflikt.
 */
export async function updateItem(input: { itemId: string; patch: ItemPatch; expectedVersion?: number | null; before?: ItemPatch | null }, actor: Actor) {
  return db.$transaction(async (tx) => {
    const found = await tx.quoteItem.findUnique({ where: { id: input.itemId } });
    if (!found) throw new ActionError("Die Position wurde nicht gefunden.");
    const version = await lockVersion(tx, found.quoteVersionId);
    assertDraft(version);
    // Stand nach der Sperre – der Stand von davor kann schon überholt sein.
    const item = version.items.find((i) => i.id === found.id);
    if (!item) throw new ActionError("Die Position wurde inzwischen entfernt.");
    if (input.expectedVersion !== undefined && input.expectedVersion !== null && input.expectedVersion !== version.lockVersion) {
      const before = input.before;
      const untouched = !!before && (Object.keys(input.patch) as (keyof ItemPatch)[]).every((key) => key in before && (item[key] ?? null) === (before[key] ?? null));
      if (!untouched) throw new ConflictError("Diese Angabe wurde inzwischen an anderer Stelle geändert. Bitte laden Sie den aktuellen Stand, bevor Sie sie erneut ändern.");
    }
    const patch = { ...input.patch };
    const data: Prisma.QuoteItemUncheckedUpdateInput = { ...patch };
    const service = item.serviceId ? await tx.service.findUnique({ where: { id: item.serviceId } }) : null;
    if (patch.quantityMilli !== undefined) {
      if (patch.quantityMilli <= 0) throw new ActionError("Die Menge muss größer als 0 sein.", { quantity: "Bitte eine Menge über 0 angeben." });
      if (service?.minQuantityMilli && patch.quantityMilli < service.minQuantityMilli) {
        throw new ActionError(`Die Mindestmenge für „${service.name}“ beträgt ${service.minQuantityMilli / 1000} ${service.unit}.`, { quantity: "Mindestmenge unterschritten." });
      }
    }
    const priceTouched = patch.unitPriceCents !== undefined && patch.unitPriceCents !== item.unitPriceCents;
    let manualPrice = false;
    if (priceTouched) {
      // Manuelle Abweichung vom Listen- oder Kundenpreis sichtbar halten. Entspricht der eingegebene
      // Preis wieder dem Preis der Liste am Stichtag, ist es keine Abweichung mehr.
      const regular = item.serviceId
        ? await resolvePrice(tx, { serviceId: item.serviceId, companyId: version.quote.companyId, date: version.priceDate, quantityMilli: patch.quantityMilli ?? item.quantityMilli })
        : null;
      if (regular && regular.unitPriceCents !== null && regular.unitPriceCents === patch.unitPriceCents) {
        data.priceSource = regular.source;
        data.listPriceCents = regular.listPriceCents;
        data.priceVersionId = regular.priceVersionId;
      } else {
        data.priceSource = "MANUAL";
        manualPrice = true;
      }
    } else if (patch.quantityMilli !== undefined && patch.quantityMilli !== item.quantityMilli && item.serviceId && (item.priceSource === "LIST" || item.priceSource === "TIER")) {
      // Staffelpreis folgt der Menge, solange der Preis nicht manuell gesetzt wurde
      const price = await resolvePrice(tx, { serviceId: item.serviceId, companyId: version.quote.companyId, date: version.priceDate, quantityMilli: patch.quantityMilli });
      if (price.unitPriceCents !== null) {
        data.unitPriceCents = price.unitPriceCents;
        data.listPriceCents = price.listPriceCents;
        data.priceSource = price.source;
        data.priceVersionId = price.priceVersionId;
      }
    }
    const group = patch.optionGroup !== undefined ? patch.optionGroup?.trim() || null : item.optionGroup;
    if (patch.optionGroup !== undefined) data.optionGroup = group;
    if (group !== null && group !== item.optionGroup) {
      // Kommt eine Position zu einer bestehenden Variante, übernimmt sie deren Art (Pflicht oder
      // optional) und steht als Alternative da, solange dort schon eine Möglichkeit vorgewählt ist.
      const members = version.items.filter((i) => i.optionGroup === group && i.id !== item.id);
      if (members.length) {
        const optional = patch.isOptional ?? members[0].isOptional;
        if (patch.isOptional === undefined) data.isOptional = optional;
        if (patch.selected === undefined) data.selected = members.some((m) => m.selected) ? false : optional ? item.selected : true;
      }
    }
    const updated = await tx.quoteItem.update({ where: { id: item.id }, data });
    if (updated.optionGroup) {
      const others = { quoteVersionId: version.id, optionGroup: updated.optionGroup, id: { not: updated.id } };
      // Ob eine Variante Pflicht oder optional ist, gilt für alle ihre Möglichkeiten.
      if (patch.isOptional !== undefined) await tx.quoteItem.updateMany({ where: others, data: { isOptional: updated.isOptional } });
      // Höchstens eine Möglichkeit ist vorgewählt.
      if (updated.selected) await tx.quoteItem.updateMany({ where: others, data: { selected: false } });
    }
    if (!updated.optionGroup && !updated.isOptional && !updated.selected) await tx.quoteItem.update({ where: { id: updated.id }, data: { selected: true } });
    // In einer Pflichtvariante ist immer eine Möglichkeit vorgewählt – auch in der Variante, die die Position verlassen hat.
    for (const name of new Set([updated.optionGroup, item.optionGroup])) {
      if (!name) continue;
      const members = await tx.quoteItem.findMany({ where: { quoteVersionId: version.id, optionGroup: name }, orderBy: { sortOrder: "asc" } });
      if (members.length && !members.every((m) => m.isOptional) && !members.some((m) => m.selected)) await tx.quoteItem.update({ where: { id: members[0].id }, data: { selected: true } });
    }
    if (manualPrice) {
      await audit(
        {
          actorUserId: actor.userId,
          action: "quote.price_override",
          entityType: "QuoteItem",
          entityId: item.id,
          summary: `Preis für „${item.title}“ in ${version.quote.number} manuell gesetzt`,
          before: { unitPriceCents: item.unitPriceCents, priceSource: item.priceSource },
          after: { unitPriceCents: patch.unitPriceCents, listPriceCents: item.listPriceCents },
          companyId: version.quote.companyId,
        },
        tx,
      );
    }
    await touch(tx, version.id);
    return updated;
  });
}

export async function removeItem(itemId: string, actor: Actor) {
  return db.$transaction(async (tx) => {
    const item = await tx.quoteItem.findUnique({ where: { id: itemId } });
    if (!item) return;
    const version = await lockVersion(tx, item.quoteVersionId);
    assertDraft(version);
    await tx.quoteItem.delete({ where: { id: itemId } });
    const rest = version.items.filter((i) => i.id !== itemId);
    for (let i = 0; i < rest.length; i++) if (rest[i].sortOrder !== i) await tx.quoteItem.update({ where: { id: rest[i].id }, data: { sortOrder: i } });
    if (item.optionGroup && item.selected) {
      const next = rest.find((i) => i.optionGroup === item.optionGroup);
      if (next) await tx.quoteItem.update({ where: { id: next.id }, data: { selected: true } });
    }
    await touch(tx, version.id);
    void actor;
  });
}

/** Abschnitt, in dem eine Position im Angebot steht: einmalig, monatlich oder direkt bezahltes Werbebudget. */
export function itemSection(item: { billing: "ONE_TIME" | "MONTHLY"; costKind: "FEE" | "THIRD_PARTY" | "MEDIA_BUDGET"; mediaPayer?: "CLIENT_DIRECT" | "VIA_AGENCY" | null }): "ONE_TIME" | "MONTHLY" | "MEDIA" {
  return isDirectMedia(item) ? "MEDIA" : item.billing;
}

/**
 * Verschiebt eine Position um einen Platz. Mit `withinGroup` zählt nur die Nachbarposition im
 * selben Abschnitt des Angebots (einmalig, monatlich, Werbebudget) – so wie sie im Dokument steht.
 */
export async function moveItem(itemId: string, direction: "up" | "down", actor: Actor, opts: { withinGroup?: boolean } = {}) {
  return db.$transaction(async (tx) => {
    const item = await tx.quoteItem.findUnique({ where: { id: itemId } });
    if (!item) return;
    const version = await lockVersion(tx, item.quoteVersionId);
    assertDraft(version);
    const index = version.items.findIndex((i) => i.id === itemId);
    const step = direction === "up" ? -1 : 1;
    let target = index + step;
    if (opts.withinGroup) {
      const section = itemSection(item);
      while (target >= 0 && target < version.items.length && itemSection(version.items[target]) !== section) target += step;
    }
    if (target < 0 || target >= version.items.length) return;
    const order = version.items.map((i) => i.id);
    order.splice(index, 1);
    order.splice(target, 0, itemId);
    const current = new Map(version.items.map((i) => [i.id, i.sortOrder]));
    for (let i = 0; i < order.length; i++) if (current.get(order[i]) !== i) await tx.quoteItem.update({ where: { id: order[i] }, data: { sortOrder: i } });
    await touch(tx, version.id);
    void actor;
  });
}

/** Legt eine Kopie der Position direkt darunter an (z. B. als Ausgangspunkt für eine Variante). */
export async function duplicateItem(itemId: string, actor: Actor) {
  return db.$transaction(async (tx) => {
    const item = await tx.quoteItem.findUnique({ where: { id: itemId } });
    if (!item) throw new ActionError("Die Position wurde nicht gefunden.");
    const version = await lockVersion(tx, item.quoteVersionId);
    assertDraft(version);
    const { id: _id, deliverables, contractTerms, ...rest } = item;
    for (const other of version.items) if (other.sortOrder > item.sortOrder) await tx.quoteItem.update({ where: { id: other.id }, data: { sortOrder: other.sortOrder + 1 } });
    const copy = await tx.quoteItem.create({
      data: {
        ...rest,
        sortOrder: item.sortOrder + 1,
        // In einer Variantengruppe bleibt das Original vorgewählt.
        selected: item.optionGroup ? false : item.selected,
        deliverables: deliverables as Prisma.InputJsonValue,
        contractTerms: (contractTerms ?? undefined) as Prisma.InputJsonValue | undefined,
      },
    });
    await touch(tx, version.id);
    void actor;
    return copy;
  });
}

/**
 * Setzt den Preis einer Katalogposition auf den Preis zurück, der am Preisstichtag der Fassung
 * gilt (Listen-, Staffel- oder Kundenpreis). Der Stichtag selbst bleibt, wie er ist.
 */
export async function resetItemPrice(itemId: string, actor: Actor) {
  return db.$transaction(async (tx) => {
    const found = await tx.quoteItem.findUnique({ where: { id: itemId } });
    if (!found) throw new ActionError("Die Position wurde nicht gefunden.");
    const version = await lockVersion(tx, found.quoteVersionId);
    assertDraft(version);
    const item = version.items.find((i) => i.id === found.id);
    if (!item) throw new ActionError("Die Position wurde inzwischen entfernt.");
    if (!item.serviceId) throw new ActionError("Eine freie Position hat keinen Listenpreis.");
    const price = await resolvePrice(tx, { serviceId: item.serviceId, companyId: version.quote.companyId, date: version.priceDate, quantityMilli: item.quantityMilli });
    if (price.unitPriceCents === null) throw new ActionError(`Für „${item.title}“ gilt am Preisstichtag ${formatDay(version.priceDate)} kein Listenpreis.`);
    const updated = await tx.quoteItem.update({
      where: { id: item.id },
      data: { unitPriceCents: price.unitPriceCents, listPriceCents: price.listPriceCents, priceVersionId: price.priceVersionId, priceSource: price.source },
    });
    await audit(
      {
        actorUserId: actor.userId,
        action: "quote.price_reset",
        entityType: "QuoteItem",
        entityId: item.id,
        summary: `Preis für „${item.title}“ in ${version.quote.number} auf den Preis der Liste zurückgesetzt`,
        before: { unitPriceCents: item.unitPriceCents, priceSource: item.priceSource },
        after: { unitPriceCents: price.unitPriceCents, priceSource: price.source },
        companyId: version.quote.companyId,
      },
      tx,
    );
    await touch(tx, version.id);
    return updated;
  });
}

/**
 * Übernimmt für die gewählten Positionen eines Entwurfs die Preise, die am neuen Stichtag gelten,
 * und setzt den Preisstichtag der Fassung. Positionen, die bewusst beim bisherigen Preis bleiben,
 * werden als manuelle Abweichung von der neuen Liste gekennzeichnet – nichts ändert sich still.
 */
export async function adoptPriceList(input: { versionId: string; itemIds: string[]; date: Date; expectedVersion?: number | null }, actor: Actor) {
  return db.$transaction(async (tx) => {
    const version = await lockVersion(tx, input.versionId);
    assertDraft(version);
    if (input.expectedVersion !== undefined && input.expectedVersion !== null && input.expectedVersion !== version.lockVersion) throw new ConflictError();
    if (!actor.userId) throw new ActionError("Neue Preise kann nur eine angemeldete Person aus der Agentur übernehmen.");
    const chosen = new Set(input.itemIds);
    const changes = await applyPriceListUpdate(tx, { quoteVersionId: version.id, itemIds: input.itemIds, date: input.date, userId: actor.userId });
    const kept: { title: string; unitPriceCents: number; listPriceCents: number | null }[] = [];
    for (const item of version.items) {
      if (!item.serviceId || chosen.has(item.id)) continue;
      const price = await resolvePrice(tx, { serviceId: item.serviceId, companyId: version.quote.companyId, date: input.date, quantityMilli: item.quantityMilli });
      if (price.unitPriceCents === null) continue;
      if (price.unitPriceCents === item.unitPriceCents) {
        // Der Preis entspricht der Liste am neuen Stichtag: nur den Bezug nachziehen.
        await tx.quoteItem.update({ where: { id: item.id }, data: { listPriceCents: price.listPriceCents, priceVersionId: price.priceVersionId, priceSource: price.source } });
      } else {
        await tx.quoteItem.update({ where: { id: item.id }, data: { listPriceCents: price.listPriceCents, priceVersionId: price.priceVersionId, priceSource: "MANUAL" } });
        kept.push({ title: item.title, unitPriceCents: item.unitPriceCents, listPriceCents: price.listPriceCents });
      }
    }
    if (kept.length) {
      await audit(
        {
          actorUserId: actor.userId,
          action: "quote.prices_kept",
          entityType: "QuoteVersion",
          entityId: version.id,
          summary: `${kept.length === 1 ? "Eine Position bleibt" : `${kept.length} Positionen bleiben`} in ${version.quote.number} (Version ${version.versionNo}) beim bisherigen Preis`,
          after: { kept },
          companyId: version.quote.companyId,
        },
        tx,
      );
    }
    return { changes, kept };
  });
}

export interface VersionPatch {
  title?: string;
  contactId?: string | null;
  /** Verantwortliche Person in der Agentur. */
  ownerId?: string | null;
  intro?: string;
  outro?: string;
  validUntil?: Date | null;
  desiredStart?: Date | null;
  paymentTermDays?: number;
  paymentPlan?: PaymentPlanStep[];
  internalNote?: string | null;
}

export async function updateVersion(input: { versionId: string; patch: VersionPatch; expectedVersion?: number | null }, actor: Actor) {
  return db.$transaction(async (tx) => {
    const version = await lockVersion(tx, input.versionId);
    assertDraft(version);
    if (input.expectedVersion !== undefined && input.expectedVersion !== null && input.expectedVersion !== version.lockVersion) throw new ConflictError();
    const { title, contactId, ownerId, paymentPlan, ...rest } = input.patch;
    if (paymentPlan) {
      const problem = validatePaymentPlan(paymentPlan);
      if (problem) throw new ActionError(problem, { paymentPlan: problem });
    }
    if (title !== undefined || contactId !== undefined || ownerId !== undefined) {
      if (contactId) {
        const contact = await tx.contact.findFirst({ where: { id: contactId, companyId: version.quote.companyId } });
        if (!contact) throw new ActionError("Der Kontakt gehört nicht zu diesem Kunden.");
      }
      if (ownerId) {
        const owner = await tx.user.findFirst({ where: { id: ownerId, active: true, role: { not: "CLIENT" } }, select: { id: true } });
        if (!owner) throw new ActionError("Verantwortlich kann nur eine aktive Person aus der Agentur sein.", { ownerId: "Bitte eine Person wählen." });
      }
      await tx.quote.update({
        where: { id: version.quoteId },
        data: { ...(title !== undefined ? { title } : {}), ...(contactId !== undefined ? { contactId } : {}), ...(ownerId !== undefined ? { ownerId } : {}) },
      });
    }
    const updated = await tx.quoteVersion.update({
      where: { id: version.id },
      data: { ...rest, ...(paymentPlan ? { paymentPlan: paymentPlan as unknown as Prisma.InputJsonValue } : {}), lockVersion: { increment: 1 } },
    });
    void actor;
    return updated;
  });
}

/** Was vor dem Versand noch fehlt. Leere Liste = versandbereit. */
export function sendProblems(version: {
  validUntil: Date | null;
  paymentPlan: unknown;
  items: { title: string; unitPriceCents: number; priceSource: string; selected: boolean; costKind: string; billing: string; optionGroup: string | null; isOptional: boolean }[];
  quote: { contact: { email: string | null } | null };
}, now: Date): string[] {
  const problems: string[] = [];
  if (version.items.length === 0) problems.push("Das Angebot enthält noch keine Position.");
  for (const item of version.items) {
    if (item.unitPriceCents === 0 && item.costKind !== "MEDIA_BUDGET") problems.push(`„${item.title}“ hat noch keinen Preis.`);
  }
  if (!version.validUntil) problems.push("Die Gültigkeit fehlt.");
  else if (version.validUntil < now) problems.push("Die Gültigkeit liegt in der Vergangenheit.");
  const plan = parsePaymentPlan(version.paymentPlan);
  const planProblem = validatePaymentPlan(plan);
  if (planProblem) problems.push(planProblem);
  if (version.items.length > 0 && !version.items.some((i) => i.selected || i.isOptional || i.optionGroup)) problems.push("Es ist keine Position gewählt.");
  if (!version.quote.contact) problems.push("Es ist kein Kontakt als Empfänger gewählt.");
  return problems;
}

type MailVersion = {
  id: string;
  quoteId: string;
  validUntil: Date | null;
  quote: { number: string; title: string; contact: { salutation: string | null; firstName: string; lastName: string } | null };
};

/** Nachricht, mit der eine Version an den Kontakt geht – dieselbe Zusammenstellung für Vorschau und Versand. */
function sentMail(version: MailVersion, message?: string | null): Pick<MailInput, "templateKey" | "subject" | "body" | "vars"> {
  const contact = version.quote.contact;
  return {
    templateKey: "quote.sent",
    subject: "Ihr Angebot {nummer} von {agentur}",
    body: "{anrede}\n\nIhr Angebot „{titel}“ liegt für Sie bereit. Sie können es im Kundenportal prüfen, Optionen wählen und verbindlich annehmen:\n{link}\n\nDas Angebot ist bis zum {gueltig_bis} gültig.{nachricht}",
    vars: {
      anrede: !contact ? "Guten Tag," : contact.salutation ? `Guten Tag ${contact.salutation} ${contact.lastName},` : `Guten Tag ${contact.firstName} ${contact.lastName},`,
      nummer: version.quote.number,
      titel: version.quote.title,
      link: `${APP_URL()}/portal/angebote/${version.quoteId}`,
      gueltig_bis: formatDay(version.validUntil),
      nachricht: message?.trim() ? `\n\n${message.trim()}` : "",
    },
  };
}

/** Zeigt vor dem Versand, welche E-Mail der Kontakt erhält. Liefert null, wenn kein Kontakt mit E-Mail gewählt ist. */
export async function previewQuoteMail(versionId: string, message?: string | null, client: Db = db): Promise<{ to: string; toName: string; subject: string; body: string } | null> {
  const version = await client.quoteVersion.findUnique({ where: { id: versionId }, include: { quote: { include: { contact: true } } } });
  if (!version?.quote.contact?.email) return null;
  const mail = await composeMail(sentMail(version, message), client);
  return { to: version.quote.contact.email, toName: `${version.quote.contact.firstName} ${version.quote.contact.lastName}`, ...mail };
}

/**
 * Versendet eine Version: friert sie ein, erzeugt das PDF, löst ältere versandte Versionen ab
 * und benachrichtigt den Kontakt. Der Versand ist eine bewusste Aktion eines Menschen.
 */
export async function sendQuote(input: { versionId: string; message?: string | null }, actor: Actor) {
  const result = await db.$transaction(
    async (tx) => {
      const version = await lockVersion(tx, input.versionId);
      assertDraft(version);
      const agency = await loadAgency(tx);
      const problems = sendProblems(version, today(agency.timezone));
      if (problems.length) throw new ActionError(`Das Angebot kann noch nicht versendet werden: ${problems.join(" ")}`);
      const sentAt = new Date();
      await tx.quoteVersion.update({ where: { id: version.id }, data: { sentAt } });
      const document = await buildQuoteDocument(tx, version.id);
      const pdf = await renderDocumentPdf(document);
      const file = await storeFile(
        {
          name: documentFileName({ title: `Angebot ${version.quote.number} Version ${version.versionNo}`, number: null }).replace(" Entwurf", ""),
          type: "application/pdf",
          buffer: pdf,
          category: "QUOTE_PDF",
          visibility: "CLIENT",
          companyId: version.quote.companyId,
          uploadedByUserId: actor.userId,
          uploaderLabel: actor.label,
          trusted: true,
        },
        tx,
      );
      await tx.quoteVersion.updateMany({ where: { quoteId: version.quoteId, status: "SENT", id: { not: version.id } }, data: { status: "SUPERSEDED" } });
      await tx.quoteVersion.update({
        where: { id: version.id },
        data: { status: "SENT", sentById: actor.userId, snapshot: document as unknown as Prisma.InputJsonValue, pdfFileId: file.id, lockVersion: { increment: 1 } },
      });
      await tx.quote.update({ where: { id: version.quoteId }, data: { status: "SENT" } });
      const totals = quoteTotals(version.items);
      await logActivity(
        {
          type: "STATUS",
          title: `Angebot ${version.quote.number} (Version ${version.versionNo}) versendet`,
          body: `Einmalig ${formatMoney(totals.oneTime.netCents)} netto${totals.monthly.netCents ? `, monatlich ${formatMoney(totals.monthly.netCents)} netto` : ""}. Gültig bis ${formatDay(version.validUntil)}.`,
          companyId: version.quote.companyId,
          leadId: version.quote.leadId,
          authorUserId: actor.userId,
          authorLabel: actor.label,
          linkUrl: `/vertrieb/angebote/${version.quoteId}`,
          linkLabel: "Angebot öffnen",
        },
        tx,
      );
      await audit(
        {
          actorUserId: actor.userId,
          action: "quote.sent",
          entityType: "QuoteVersion",
          entityId: version.id,
          summary: `Angebot ${version.quote.number} Version ${version.versionNo} versendet`,
          after: { oneTimeNetCents: totals.oneTime.netCents, monthlyNetCents: totals.monthly.netCents, validUntil: version.validUntil, items: version.items.map((i) => ({ title: i.title, unitPriceCents: i.unitPriceCents, priceSource: i.priceSource })) },
          companyId: version.quote.companyId,
        },
        tx,
      );
      const contact = version.quote.contact;
      if (contact?.email) {
        await queueMail(
          {
            to: contact.email,
            toName: `${contact.firstName} ${contact.lastName}`,
            ...sentMail(version, input.message),
            dedupeKey: `quote.sent:${version.id}`,
            relatedType: "QuoteVersion",
            relatedId: version.id,
            companyId: version.quote.companyId,
            createdById: actor.userId,
          },
          tx,
        );
      }
      return { quoteId: version.quoteId, number: version.quote.number, versionNo: version.versionNo, hasEmail: !!contact?.email };
    },
    { timeout: 30000, maxWait: 10000 },
  );
  return result;
}

/** Neue Version als Kopie der jüngsten. Gibt einen vorhandenen Entwurf zurück, statt einen zweiten anzulegen. */
export async function createNewVersion(quoteId: string, actor: Actor) {
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Quote" WHERE id = ${quoteId} FOR UPDATE`;
    const quote = await tx.quote.findUnique({ where: { id: quoteId }, include: { versions: { orderBy: { versionNo: "desc" }, include: { items: { orderBy: { sortOrder: "asc" } } } } } });
    if (!quote) throw new ActionError("Das Angebot wurde nicht gefunden.");
    if (quote.status === "ACCEPTED") throw new ActionError("Das Angebot ist bereits angenommen. Änderungen am Auftrag erfolgen über einen Nachtrag.");
    const latest = quote.versions[0];
    const draft = quote.versions.find((v) => v.status === "DRAFT");
    if (draft) {
      // Ein zurückgezogenes, abgelehntes oder abgelaufenes Angebot wird mit seinem Entwurf wieder aufgenommen.
      if (quote.status === "DECLINED" || quote.status === "EXPIRED" || quote.status === "WITHDRAWN") {
        await tx.quote.update({ where: { id: quoteId }, data: { status: "DRAFT" } });
        await audit({ actorUserId: actor.userId, action: "quote.reopened", entityType: "Quote", entityId: quoteId, summary: `Angebot ${quote.number} wieder aufgenommen`, companyId: quote.companyId }, tx);
      }
      return draft;
    }
    const agency = await loadAgency(tx);
    const now = today(agency.timezone);
    const minValid = addDays(now, agency.quoteValidDays);
    const version = await tx.quoteVersion.create({
      data: {
        quoteId,
        versionNo: latest.versionNo + 1,
        priceDate: latest.priceDate,
        validUntil: latest.validUntil && latest.validUntil > minValid ? latest.validUntil : minValid,
        desiredStart: latest.desiredStart,
        intro: latest.intro,
        outro: latest.outro,
        paymentTermDays: latest.paymentTermDays,
        paymentPlan: latest.paymentPlan as Prisma.InputJsonValue,
        internalNote: latest.internalNote,
        items: {
          create: latest.items.map(({ id: _id, quoteVersionId: _v, deliverables, contractTerms, ...item }) => ({
            ...item,
            deliverables: deliverables as Prisma.InputJsonValue,
            contractTerms: (contractTerms ?? undefined) as Prisma.InputJsonValue | undefined,
          })),
        },
      },
    });
    await tx.quote.update({ where: { id: quoteId }, data: { status: quote.status === "DECLINED" || quote.status === "EXPIRED" || quote.status === "WITHDRAWN" ? "DRAFT" : quote.status } });
    await audit({ actorUserId: actor.userId, action: "quote.version_created", entityType: "Quote", entityId: quoteId, summary: `Version ${version.versionNo} von ${quote.number} angelegt`, companyId: quote.companyId }, tx);
    return version;
  });
}

/**
 * Verwirft den Entwurf einer Folgeversion. Die zuletzt versandte Fassung bleibt unverändert;
 * der Zustand des Angebots richtet sich wieder nach ihr.
 */
export async function discardDraftVersion(versionId: string, actor: Actor) {
  return db.$transaction(async (tx) => {
    const version = await lockVersion(tx, versionId);
    assertDraft(version);
    const others = await tx.quoteVersion.findMany({ where: { quoteId: version.quoteId, id: { not: version.id } }, orderBy: { versionNo: "desc" } });
    if (others.length === 0) throw new ActionError("Dies ist die einzige Fassung des Angebots. Ziehen Sie das Angebot zurück, wenn es nicht mehr gebraucht wird.");
    await tx.quoteVersion.delete({ where: { id: version.id } });
    const agency = await loadAgency(tx);
    const latest = others[0];
    const status =
      latest.status === "SENT" ? (latest.validUntil && latest.validUntil < today(agency.timezone) ? "EXPIRED" : "SENT") : latest.status === "DECLINED" ? "DECLINED" : latest.status === "ACCEPTED" ? "ACCEPTED" : "WITHDRAWN";
    await tx.quote.update({ where: { id: version.quoteId }, data: { status } });
    await audit({ actorUserId: actor.userId, action: "quote.version_discarded", entityType: "Quote", entityId: version.quoteId, summary: `Entwurf der Version ${version.versionNo} von ${version.quote.number} verworfen`, companyId: version.quote.companyId }, tx);
    return { quoteId: version.quoteId, versionNo: latest.versionNo };
  });
}

export interface AcceptInput {
  versionId: string;
  /** IDs der gewählten optionalen Positionen und Varianten. */
  selectedIds: string[];
  /** Name der Person, die bestätigt. */
  name: string;
  note?: string | null;
  /** Bestätigter Betrag, wie er dem Kunden angezeigt wurde (einmalig brutto) – schützt vor veraltetem Stand. */
  shownOneTimeGrossCents?: number | null;
  shownMonthlyNetCents?: number | null;
  /** Bei interner Erfassung: wie die Annahme belegt ist (z. B. „Telefonisch am …“). */
  method?: string | null;
}

/**
 * Nimmt eine konkrete, versandte Version mit einer konkreten Auswahl an. Gespeichert werden
 * die finale Auswahl und die bestätigten Beträge. Danach entsteht der Auftrag über die
 * Regel „Angebot angenommen“ (oder manuell, wenn die Regel pausiert ist).
 */
export async function acceptQuote(input: AcceptInput, actor: Actor) {
  const accepted = await db.$transaction(async (tx) => {
    const version = await lockVersion(tx, input.versionId);
    const agency = await loadAgency(tx);
    if (version.status === "ACCEPTED") throw new ActionError("Dieses Angebot wurde bereits angenommen.");
    if (version.status === "SUPERSEDED") throw new ConflictError("Zu diesem Angebot gibt es inzwischen eine neuere Version. Bitte prüfen Sie die aktuelle Fassung.");
    if (version.status !== "SENT") throw new ActionError("Dieses Angebot kann nicht angenommen werden.");
    if (version.validUntil && version.validUntil < today(agency.timezone)) {
      throw new ActionError(`Das Angebot war bis zum ${formatDay(version.validUntil)} gültig. Bitte fordern Sie eine aktuelle Fassung an.`);
    }
    const { selectedIds, error } = normalizeSelection(version.items, input.selectedIds);
    if (error) throw new ActionError(error);
    const chosen = new Set(selectedIds);
    const items = version.items.map((i) => ({ ...i, selected: chosen.has(i.id) }));
    const totals = quoteTotals(items);
    if (
      (input.shownOneTimeGrossCents !== undefined && input.shownOneTimeGrossCents !== null && input.shownOneTimeGrossCents !== totals.oneTime.grossCents) ||
      (input.shownMonthlyNetCents !== undefined && input.shownMonthlyNetCents !== null && input.shownMonthlyNetCents !== totals.monthly.netCents)
    ) {
      throw new ConflictError("Der angezeigte Betrag stimmt nicht mehr mit Ihrer Auswahl überein. Bitte prüfen Sie die Summe und bestätigen Sie erneut.");
    }
    for (const item of version.items) {
      if (item.selected !== chosen.has(item.id)) await tx.quoteItem.update({ where: { id: item.id }, data: { selected: chosen.has(item.id) } });
    }
    const acceptedAt = new Date();
    await tx.quoteVersion.update({
      where: { id: version.id },
      data: {
        status: "ACCEPTED",
        acceptedAt,
        acceptedByContactId: actor.contactId ?? null,
        acceptedByName: input.name,
        acceptanceNote: [input.method, input.note].filter((v) => v && v.trim()).join(" – ") || null,
        acceptanceSelection: selectedIds,
        confirmedNetCents: totals.oneTime.netCents,
        confirmedGrossCents: totals.oneTime.grossCents,
        confirmedMonthlyNetCents: totals.monthly.netCents,
        lockVersion: { increment: 1 },
      },
    });
    await tx.quote.update({ where: { id: version.quoteId }, data: { status: "ACCEPTED" } });
    const summary = `Einmalig ${formatMoney(totals.oneTime.netCents)} netto (${formatMoney(totals.oneTime.grossCents)} brutto)${totals.monthly.netCents ? `, monatlich ${formatMoney(totals.monthly.netCents)} netto` : ""}`;
    await logActivity(
      {
        type: "DECISION",
        title: `Angebot ${version.quote.number} (Version ${version.versionNo}) angenommen`,
        body: `${input.name} hat das Angebot verbindlich angenommen. ${summary}.${input.method ? ` Beleg: ${input.method}.` : ""}`,
        companyId: version.quote.companyId,
        leadId: version.quote.leadId,
        authorUserId: actor.contactId ? null : actor.userId,
        authorContactId: actor.contactId ?? null,
        authorLabel: actor.label,
        clientVisible: true,
        linkUrl: `/vertrieb/angebote/${version.quoteId}`,
        linkLabel: "Angebot öffnen",
      },
      tx,
    );
    await audit(
      {
        actorUserId: actor.contactId ? null : actor.userId,
        actorContactId: actor.contactId ?? null,
        actorLabel: actor.label,
        action: "quote.accepted",
        entityType: "QuoteVersion",
        entityId: version.id,
        summary: `Angebot ${version.quote.number} Version ${version.versionNo} angenommen von ${input.name}`,
        after: {
          selection: items.filter((i) => i.selected).map((i) => ({ title: i.title, netCents: lineNet(i), billing: i.billing })),
          confirmedNetCents: totals.oneTime.netCents,
          confirmedGrossCents: totals.oneTime.grossCents,
          confirmedMonthlyNetCents: totals.monthly.netCents,
          method: input.method ?? (actor.contactId ? "Kundenportal" : "intern erfasst"),
        },
        companyId: version.quote.companyId,
      },
      tx,
    );
    if (version.quote.ownerId) {
      await notify(
        { userId: version.quote.ownerId, type: "DECISION", title: `${version.quote.company.name} hat das Angebot ${version.quote.number} angenommen`, body: summary, link: `/vertrieb/angebote/${version.quoteId}` },
        tx,
      );
    }
    return { versionId: version.id, quoteId: version.quoteId, companyId: version.quote.companyId };
  });
  await emitEvent("quote.accepted", { entityType: "QuoteVersion", entityId: accepted.versionId, companyId: accepted.companyId, actorUserId: actor.userId, actorLabel: actor.label });
  return accepted;
}

export async function declineQuote(input: { versionId: string; reason?: string | null }, actor: Actor) {
  return db.$transaction(async (tx) => {
    const version = await lockVersion(tx, input.versionId);
    if (version.status !== "SENT") throw new ActionError("Dieses Angebot ist nicht mehr offen.");
    await tx.quoteVersion.update({ where: { id: version.id }, data: { status: "DECLINED", declinedAt: new Date(), declineReason: input.reason ?? null, lockVersion: { increment: 1 } } });
    await tx.quote.update({ where: { id: version.quoteId }, data: { status: "DECLINED" } });
    await logActivity(
      {
        type: "DECISION",
        title: `Angebot ${version.quote.number} abgelehnt`,
        body: input.reason ?? "",
        companyId: version.quote.companyId,
        leadId: version.quote.leadId,
        authorUserId: actor.contactId ? null : actor.userId,
        authorContactId: actor.contactId ?? null,
        authorLabel: actor.label,
        clientVisible: !!actor.contactId,
      },
      tx,
    );
    await audit({ actorUserId: actor.contactId ? null : actor.userId, actorContactId: actor.contactId ?? null, actorLabel: actor.label, action: "quote.declined", entityType: "QuoteVersion", entityId: version.id, summary: `Angebot ${version.quote.number} abgelehnt`, after: { reason: input.reason }, companyId: version.quote.companyId }, tx);
    if (version.quote.ownerId && actor.contactId) {
      await notify({ userId: version.quote.ownerId, type: "DECISION", title: `${version.quote.company.name} hat das Angebot ${version.quote.number} abgelehnt`, body: input.reason ?? "", link: `/vertrieb/angebote/${version.quoteId}` }, tx);
    }
    return { quoteId: version.quoteId };
  });
}

/** Zieht ein offenes Angebot zurück (intern). */
export async function withdrawQuote(quoteId: string, actor: Actor) {
  return db.$transaction(async (tx) => {
    const quote = await tx.quote.findUnique({ where: { id: quoteId } });
    if (!quote) throw new ActionError("Das Angebot wurde nicht gefunden.");
    if (quote.status === "ACCEPTED") throw new ActionError("Ein angenommenes Angebot kann nicht zurückgezogen werden.");
    await tx.quoteVersion.updateMany({ where: { quoteId, status: "SENT" }, data: { status: "SUPERSEDED" } });
    await tx.quote.update({ where: { id: quoteId }, data: { status: "WITHDRAWN" } });
    await audit({ actorUserId: actor.userId, action: "quote.withdrawn", entityType: "Quote", entityId: quoteId, summary: `Angebot ${quote.number} zurückgezogen`, companyId: quote.companyId }, tx);
  });
}

export async function askQuoteQuestion(input: { versionId: string; itemId?: string | null; body: string }, actor: Actor) {
  const version = await db.quoteVersion.findUnique({ where: { id: input.versionId }, include: { quote: { include: { company: true } }, items: true } });
  if (!version) throw new ActionError("Das Angebot wurde nicht gefunden.");
  const item = input.itemId ? version.items.find((i) => i.id === input.itemId) : null;
  if (input.itemId && !item) throw new ActionError("Die Position gehört nicht zu diesem Angebot.");
  const question = await db.quoteQuestion.create({
    data: { quoteVersionId: version.id, quoteItemId: item?.id ?? null, authorContactId: actor.contactId ?? null, authorUserId: actor.contactId ? null : actor.userId, authorName: actor.label, body: input.body },
  });
  if (version.quote.ownerId && actor.contactId) {
    await notify({
      userId: version.quote.ownerId,
      type: "REPLY",
      title: `Rückfrage zum Angebot ${version.quote.number}${item ? `: ${item.title}` : ""}`,
      body: input.body.slice(0, 200),
      link: `/vertrieb/angebote/${version.quoteId}#fragen`,
      groupKey: `quote-question:${version.quoteId}`,
      groupTitle: `{n} Rückfragen zum Angebot ${version.quote.number}`,
    });
  }
  return question;
}

export async function answerQuoteQuestion(input: { questionId: string; answer: string }, actor: Actor) {
  const question = await db.quoteQuestion.findUnique({ where: { id: input.questionId }, include: { quoteVersion: { include: { quote: { include: { contact: true } } } }, quoteItem: true } });
  if (!question) throw new ActionError("Die Rückfrage wurde nicht gefunden.");
  await db.quoteQuestion.update({ where: { id: question.id }, data: { answer: input.answer, answeredAt: new Date(), answeredById: actor.userId } });
  const quote = question.quoteVersion.quote;
  if (quote.contact?.email) {
    await queueMail({
      to: quote.contact.email,
      toName: `${quote.contact.firstName} ${quote.contact.lastName}`,
      templateKey: "quote.answer",
      subject: "Antwort auf Ihre Rückfrage zum Angebot {nummer}",
      body: "Guten Tag,\n\nzu Ihrer Rückfrage{position} haben wir geantwortet:\n\n{antwort}\n\nZum Angebot: {link}",
      vars: { nummer: quote.number, position: question.quoteItem ? ` zur Position „${question.quoteItem.title}“` : "", antwort: input.answer, link: `${APP_URL()}/portal/angebote/${quote.id}` },
      dedupeKey: `quote.answer:${question.id}`,
      relatedType: "QuoteQuestion",
      relatedId: question.id,
      companyId: quote.companyId,
      createdById: actor.userId,
    });
  }
}

/** Markiert versandte Angebote mit abgelaufener Gültigkeit. Wird vom Tageslauf aufgerufen. */
export async function expireQuotes(now: Date): Promise<number> {
  const expired = await db.quoteVersion.findMany({ where: { status: "SENT", validUntil: { lt: now }, quote: { status: "SENT" } }, select: { quoteId: true } });
  if (expired.length === 0) return 0;
  await db.quote.updateMany({ where: { id: { in: expired.map((e) => e.quoteId) }, status: "SENT" }, data: { status: "EXPIRED" } });
  return expired.length;
}
