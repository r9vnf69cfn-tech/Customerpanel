import "server-only";
import { audit, changedFields } from "@/lib/audit";
import { isoDay, today as todayFn } from "@/lib/dates";
import { db, type Tx } from "@/lib/db";
import { ActionError, assertVersion } from "@/lib/errors";
import { formatQuantity } from "@/lib/money";
import { parseTiers, setListPrice, type PriceTier } from "@/server/pricing";
import { parseDeliverables, parsePaymentPlan, parseTemplate, validatePaymentPlan, type DeliverableDef, type PaymentPlanStep } from "@/server/template-types";
import type { ContractTerms } from "@/server/orders";
import type { BillingMode, CostKind, MediaPayer, Prisma, PricingModel, Service, ServiceDomain } from "@/generated/prisma/client";

// Leistungskatalog.
//
// Der Katalog beschreibt, was die Agentur anbietet: Umfang, Einheit, Abrechnungsart,
// Liefergegenstände, Korrekturrunden, Zahlungsplan bzw. Vertragsbedingungen und die interne
// Kalkulation. Der Preis selbst liegt in Preisfassungen mit „gültig ab“ (`pricing.ts`).
//
// Angebote, Aufträge, Verträge und Belege kopieren beim Anlegen, was sie brauchen. Änderungen
// am Katalog wirken deshalb nur auf neue Vorgänge; jede Änderung wird mit Person, Zeitpunkt
// und vorherigem Wert protokolliert.

export interface CatalogActor {
  userId: string;
  label: string;
}

export const SERVICE_DOMAINS: ServiceDomain[] = ["WEBSITE", "GOOGLE_ADS", "META_ADS", "CARE", "CONSULTING", "OTHER"];
export const PRICING_MODELS: PricingModel[] = ["FIXED", "HOURLY", "DAILY", "MONTHLY", "TIERED"];

/** Übliche Einheit je Abrechnungsart – Vorschlag beim Anlegen. */
export const DEFAULT_UNIT: Record<PricingModel, string> = { FIXED: "Pauschal", HOURLY: "Std.", DAILY: "Tag", MONTHLY: "Monat", TIERED: "Stück" };

export interface ServiceMaster {
  name: string;
  domain: ServiceDomain;
  description: string;
  exclusions: string;
  unit: string;
  pricingModel: PricingModel;
  billing: BillingMode;
  costKind: CostKind;
  mediaPayer: MediaPayer | null;
  taxRateBp: number;
  minQuantityMilli: number | null;
  defaultQuantityMilli: number;
  includedRevisions: number;
  optionalByDefault: boolean;
  variantGroup: string | null;
  variantLabel: string | null;
  templateId: string | null;
}

/** Interne Kalkulation – nur mit dem Recht „Kalkulation ansehen“ les- und änderbar. */
export interface ServiceCosting {
  plannedMinutes: number | null;
  internalCostRateCents: number | null;
  expectedExternalCostCents: number | null;
}

function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue").replace(/ß/g, "ss")
    .replace(/&/g, " und ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

async function uniqueServiceKey(tx: Tx, name: string): Promise<string> {
  const base = slug(name) || "leistung";
  for (let n = 1; n < 500; n++) {
    const key = n === 1 ? base : `${base}-${n}`;
    if (!(await tx.service.findUnique({ where: { key }, select: { id: true } }))) return key;
  }
  throw new ActionError("Für diese Bezeichnung konnte keine Kennung vergeben werden. Bitte wählen Sie eine andere Bezeichnung.");
}

/** Prüft die Stammdaten und bringt sie in eine einheitliche Form. */
async function checkMaster(tx: Tx, master: ServiceMaster, selfId: string | null): Promise<ServiceMaster> {
  const name = master.name.trim();
  const errors: Record<string, string> = {};
  if (!name) errors.name = "Bitte eine Bezeichnung angeben.";
  const unit = master.unit.trim();
  if (!unit) errors.unit = "Bitte eine Einheit angeben, zum Beispiel Pauschal, Std. oder Monat.";
  if (master.pricingModel === "MONTHLY" && master.billing !== "MONTHLY") errors.billing = "Eine Monatspauschale wird monatlich abgerechnet.";
  if (master.costKind === "MEDIA_BUDGET" && !master.mediaPayer) errors.mediaPayer = "Bitte angeben, wer das Werbebudget bezahlt.";
  if (master.taxRateBp < 0 || master.taxRateBp > 10000) errors.taxRate = "Bitte einen Steuersatz zwischen 0 und 100 angeben.";
  if (master.defaultQuantityMilli <= 0) errors.defaultQuantity = "Bitte eine Menge größer als 0 angeben.";
  if (master.minQuantityMilli !== null && master.minQuantityMilli <= 0) errors.minQuantity = "Bitte eine Menge größer als 0 angeben oder das Feld leer lassen.";
  if (master.minQuantityMilli !== null && master.minQuantityMilli > 0 && master.defaultQuantityMilli < master.minQuantityMilli) {
    errors.defaultQuantity = `Die übliche Menge darf nicht unter der Mindestmenge (${formatQuantity(master.minQuantityMilli)}) liegen.`;
  }
  if (master.includedRevisions < 0 || master.includedRevisions > 50) errors.includedRevisions = "Bitte eine Zahl zwischen 0 und 50 angeben.";
  const variantGroup = master.variantGroup?.trim() || null;
  const variantLabel = master.variantLabel?.trim() || null;
  if (variantLabel && !variantGroup) errors.variantGroup = "Eine Variante braucht eine Gruppe, zum Beispiel „Wartung“.";
  if (variantGroup && !variantLabel) errors.variantLabel = "Bitte die Variante benennen, zum Beispiel „Basis“.";
  if (name) {
    const twin = await tx.service.findFirst({ where: { name: { equals: name, mode: "insensitive" }, archivedAt: null, ...(selfId ? { id: { not: selfId } } : {}) }, select: { id: true } });
    if (twin) errors.name = "Es gibt bereits eine aktive Leistung mit dieser Bezeichnung.";
  }
  if (master.templateId) {
    const template = await tx.workflowTemplate.findUnique({ where: { id: master.templateId }, select: { archivedAt: true } });
    if (!template || template.archivedAt) errors.templateId = "Diese Arbeitsvorlage ist nicht mehr verfügbar.";
  }
  if (Object.keys(errors).length) throw new ActionError("Bitte prüfen Sie die markierten Felder.", errors);
  return {
    ...master,
    name,
    unit,
    description: master.description.trim(),
    exclusions: master.exclusions.trim(),
    mediaPayer: master.costKind === "MEDIA_BUDGET" ? master.mediaPayer : null,
    variantGroup,
    variantLabel,
    templateId: master.templateId || null,
  };
}

function checkCosting(costing: ServiceCosting): ServiceCosting {
  const errors: Record<string, string> = {};
  if (costing.plannedMinutes !== null && costing.plannedMinutes < 0) errors.plannedHours = "Bitte eine Dauer ab 0 angeben.";
  if (costing.internalCostRateCents !== null && costing.internalCostRateCents < 0) errors.internalCostRate = "Der Kostensatz darf nicht negativ sein.";
  if (costing.expectedExternalCostCents !== null && costing.expectedExternalCostCents < 0) errors.expectedExternalCost = "Die Fremdkosten dürfen nicht negativ sein.";
  if (Object.keys(errors).length) throw new ActionError("Bitte prüfen Sie die markierten Felder.", errors);
  return costing;
}

const masterOf = (s: Service): ServiceMaster => ({
  name: s.name,
  domain: s.domain,
  description: s.description,
  exclusions: s.exclusions,
  unit: s.unit,
  pricingModel: s.pricingModel,
  billing: s.billing,
  costKind: s.costKind,
  mediaPayer: s.mediaPayer,
  taxRateBp: s.taxRateBp,
  minQuantityMilli: s.minQuantityMilli,
  defaultQuantityMilli: s.defaultQuantityMilli,
  includedRevisions: s.includedRevisions,
  optionalByDefault: s.optionalByDefault,
  variantGroup: s.variantGroup,
  variantLabel: s.variantLabel,
  templateId: s.templateId,
});

const costingOf = (s: Service): ServiceCosting => ({ plannedMinutes: s.plannedMinutes, internalCostRateCents: s.internalCostRateCents, expectedExternalCostCents: s.expectedExternalCostCents });

/** Legt eine Leistung mit ihrem ersten Listenpreis an. */
export async function createService(
  input: { master: ServiceMaster; costing?: ServiceCosting; price: { unitPriceCents: number; validFrom: Date; tiers?: PriceTier[] } },
  actor: CatalogActor,
) {
  if (!Number.isInteger(input.price.unitPriceCents) || input.price.unitPriceCents < 0) throw new ActionError("Bitte einen Preis angeben.", { unitPrice: "Bitte einen Preis angeben." });
  return db.$transaction(async (tx) => {
    const master = await checkMaster(tx, input.master, null);
    const costing = input.costing ? checkCosting(input.costing) : null;
    const last = await tx.service.findFirst({ orderBy: { sortOrder: "desc" }, select: { sortOrder: true } });
    const service = await tx.service.create({
      data: { ...master, ...(costing ?? {}), key: await uniqueServiceKey(tx, master.name), sortOrder: (last?.sortOrder ?? -1) + 1 },
    });
    await audit(
      { actorUserId: actor.userId, actorLabel: actor.label, action: "service.created", entityType: "Service", entityId: service.id, summary: `Leistung „${service.name}“ angelegt`, after: { ...master, ...(costing ?? {}) } },
      tx,
    );
    await setListPrice(tx, { serviceId: service.id, validFrom: input.price.validFrom, unitPriceCents: input.price.unitPriceCents, tiers: input.price.tiers, note: "Erster Listenpreis", userId: actor.userId });
    return service;
  });
}

/**
 * Ändert die Stammdaten einer Leistung. Wirkt auf neue Angebotspositionen; bestehende
 * Angebote, Aufträge und Belege behalten ihren Stand. Liefert `changed: false`, wenn
 * nichts abweicht.
 */
export async function updateService(input: { serviceId: string; master: ServiceMaster; costing?: ServiceCosting; expectedVersion?: number | null }, actor: CatalogActor) {
  return db.$transaction(async (tx) => {
    const current = await tx.service.findUnique({ where: { id: input.serviceId } });
    if (!current) throw new ActionError("Die Leistung wurde nicht gefunden.");
    assertVersion(current.lockVersion, input.expectedVersion);
    const master = await checkMaster(tx, input.master, current.id);
    const costing = input.costing ? checkCosting(input.costing) : null;
    const before = { ...masterOf(current), ...(costing ? costingOf(current) : {}) } as Record<string, unknown>;
    const after = { ...master, ...(costing ?? {}) } as Record<string, unknown>;
    const diff = changedFields(before, after);
    if (!diff) return { service: current, changed: false as const };
    const service = await tx.service.update({ where: { id: current.id }, data: { ...master, ...(costing ?? {}), lockVersion: { increment: 1 } } });
    await audit(
      { actorUserId: actor.userId, actorLabel: actor.label, action: "service.updated", entityType: "Service", entityId: service.id, summary: `Leistung „${service.name}“ geändert`, before: diff.before, after: diff.after },
      tx,
    );
    return { service, changed: true as const };
  });
}

// ── Liefergegenstände ───────────────────────────────────────────────────────

/** Arten von Liefergegenständen. Aus „PAGE“ und „CREATIVE“ entstehen im Auftrag eigene Arbeitsbereiche. */
export const DELIVERABLE_KINDS = ["PAGE", "CREATIVE", "OTHER"] as const;

function checkDeliverables(list: DeliverableDef[]): DeliverableDef[] {
  const used = new Set<string>();
  return list.map((raw, index) => {
    const title = raw.title?.trim() ?? "";
    if (!title) throw new ActionError(`Liefergegenstand ${index + 1}: Bitte eine Bezeichnung angeben.`, { title: "Bitte eine Bezeichnung angeben." });
    const kind = (DELIVERABLE_KINDS as readonly string[]).includes(raw.kind) ? raw.kind : "OTHER";
    const perUnit = !!raw.perUnit;
    const count = perUnit ? undefined : Math.trunc(raw.count ?? 1);
    if (count !== undefined && (count < 1 || count > 200)) throw new ActionError(`„${title}“: Bitte eine Anzahl zwischen 1 und 200 angeben.`, { count: "Bitte eine Anzahl zwischen 1 und 200 angeben." });
    const unitTitles = (raw.unitTitles ?? []).map((t) => t.trim()).filter(Boolean);
    if (perUnit && unitTitles.length) throw new ActionError(`„${title}“: Einzeltitel gibt es nur bei fester Anzahl.`, { unitTitles: "Nur bei fester Anzahl möglich." });
    if (count !== undefined && unitTitles.length > count) {
      throw new ActionError(`„${title}“: Es sind ${unitTitles.length} Einzeltitel angegeben, aber nur ${count} vorgesehen.`, { unitTitles: `Höchstens ${count} Zeilen.` });
    }
    let key = /^[a-z0-9][a-z0-9-]{0,47}$/.test(raw.key ?? "") ? raw.key : slug(title) || `ergebnis-${index + 1}`;
    for (let n = 2; used.has(key); n++) key = `${key.replace(/-\d+$/, "")}-${n}`;
    used.add(key);
    return { key, title, kind, ...(perUnit ? { perUnit: true } : { count }), ...(unitTitles.length ? { unitTitles } : {}) };
  });
}

/** Ersetzt die Liefergegenstände einer Leistung. Daraus entstehen bei neuen Aufträgen die Ergebnisse. */
export async function setServiceDeliverables(input: { serviceId: string; deliverables: DeliverableDef[]; expectedVersion?: number | null }, actor: CatalogActor) {
  return db.$transaction(async (tx) => {
    const current = await tx.service.findUnique({ where: { id: input.serviceId } });
    if (!current) throw new ActionError("Die Leistung wurde nicht gefunden.");
    assertVersion(current.lockVersion, input.expectedVersion);
    const next = checkDeliverables(input.deliverables);
    const before = parseDeliverables(current.deliverables);
    if (JSON.stringify(before) === JSON.stringify(next)) return current;
    const service = await tx.service.update({ where: { id: current.id }, data: { deliverables: next as unknown as Prisma.InputJsonValue, lockVersion: { increment: 1 } } });
    await audit(
      { actorUserId: actor.userId, actorLabel: actor.label, action: "service.deliverables", entityType: "Service", entityId: service.id, summary: `Liefergegenstände „${service.name}“ geändert`, before: { deliverables: before }, after: { deliverables: next } },
      tx,
    );
    return service;
  });
}

// ── Zahlungsplan und Vertragsbedingungen ────────────────────────────────────

/** Meilensteine der veröffentlichten Arbeitsvorlage einer Leistung – Bezugspunkte für den Zahlungsplan. */
export async function templateMilestones(templateId: string | null): Promise<{ key: string; title: string }[]> {
  if (!templateId) return [];
  const version = await db.workflowTemplateVersion.findFirst({ where: { templateId, status: "PUBLISHED" }, orderBy: { versionNo: "desc" } });
  if (!version) return [];
  return parseTemplate(version.definition).milestones.map((m) => ({ key: m.key, title: m.title }));
}

/** Legt den Zahlungsplan fest, den neue Angebote mit dieser Leistung übernehmen. Leer = eine Rechnung bei Abschluss. */
export async function setServicePaymentPlan(input: { serviceId: string; steps: PaymentPlanStep[]; expectedVersion?: number | null }, actor: CatalogActor) {
  const steps: PaymentPlanStep[] = input.steps.map((s) => ({
    label: s.label.trim(),
    percentBp: s.percentBp,
    trigger: s.trigger,
    ...(s.trigger === "MILESTONE" ? { milestoneKey: s.milestoneKey ?? "" } : {}),
    ...(s.trigger === "DATE" ? { offsetDays: Math.max(0, Math.trunc(s.offsetDays ?? 0)) } : {}),
  }));
  if (steps.some((s) => !s.label)) throw new ActionError("Jeder Schritt des Zahlungsplans braucht eine Bezeichnung, zum Beispiel „Anzahlung 30 %“.");
  const problem = validatePaymentPlan(steps);
  if (problem) throw new ActionError(problem);
  if (steps.filter((s) => s.trigger === "COMPLETION").length > 1) throw new ActionError("Nur ein Schritt kann „bei Abschluss“ fällig werden.");
  return db.$transaction(async (tx) => {
    const current = await tx.service.findUnique({ where: { id: input.serviceId } });
    if (!current) throw new ActionError("Die Leistung wurde nicht gefunden.");
    assertVersion(current.lockVersion, input.expectedVersion);
    if (current.billing !== "ONE_TIME") throw new ActionError("Einen Zahlungsplan gibt es nur für einmalig abgerechnete Leistungen. Monatliche Leistungen werden je Monat berechnet.");
    if (steps.some((s) => s.trigger === "MILESTONE")) {
      const known = new Set((await templateMilestones(current.templateId)).map((m) => m.key));
      const missing = steps.find((s) => s.trigger === "MILESTONE" && !known.has(s.milestoneKey ?? ""));
      if (missing) throw new ActionError(`„${missing.label}“ verweist auf einen Meilenstein, den die Arbeitsvorlage dieser Leistung nicht kennt.`);
    }
    const before = parsePaymentPlan(current.defaultPaymentPlan);
    if (JSON.stringify(before) === JSON.stringify(steps)) return current;
    const service = await tx.service.update({
      where: { id: current.id },
      data: { defaultPaymentPlan: steps as unknown as Prisma.InputJsonValue, lockVersion: { increment: 1 } },
    });
    await audit(
      { actorUserId: actor.userId, actorLabel: actor.label, action: "service.payment_plan", entityType: "Service", entityId: service.id, summary: `Zahlungsplan „${service.name}“ geändert`, before: { paymentPlan: before }, after: { paymentPlan: steps } },
      tx,
    );
    return service;
  });
}

export interface ContractDefaults {
  defaultTermMonths: number | null;
  terms: Required<Pick<ContractTerms, "rolloverPolicy" | "overagePolicy" | "portalDisplay" | "billInAdvance">> &
    Pick<ContractTerms, "includedMinutes" | "rolloverMaxMinutes" | "overageRateCents" | "noticeDays" | "minTermMonths" | "renewalMonths" | "includedServices">;
}

/** Bedingungen, mit denen neue Betreuungsverträge dieser Leistung beginnen. Laufende Verträge bleiben unberührt. */
export async function setServiceContractDefaults(input: { serviceId: string; defaults: ContractDefaults; expectedVersion?: number | null }, actor: CatalogActor) {
  const t = input.defaults.terms;
  const errors: Record<string, string> = {};
  if (t.includedMinutes !== null && t.includedMinutes !== undefined && t.includedMinutes < 0) errors.includedHours = "Bitte eine Dauer ab 0 angeben.";
  if (t.rolloverPolicy === "CARRY_OVER" && t.rolloverMaxMinutes !== null && t.rolloverMaxMinutes !== undefined && t.rolloverMaxMinutes < 0) errors.rolloverMaxHours = "Bitte eine Dauer ab 0 angeben.";
  if (t.overagePolicy !== "GOODWILL" && (t.overageRateCents === null || t.overageRateCents === undefined) && (t.includedMinutes ?? 0) > 0) {
    errors.overageRate = "Bitte den Stundensatz für Mehraufwand angeben.";
  }
  if ((t.noticeDays ?? 0) < 0 || (t.noticeDays ?? 0) > 730) errors.noticeDays = "Bitte eine Frist zwischen 0 und 730 Tagen angeben.";
  if ((t.minTermMonths ?? 0) < 0 || (t.minTermMonths ?? 0) > 120) errors.minTermMonths = "Bitte eine Laufzeit zwischen 0 und 120 Monaten angeben.";
  if ((t.renewalMonths ?? 1) < 1 || (t.renewalMonths ?? 1) > 60) errors.renewalMonths = "Bitte 1 bis 60 Monate angeben.";
  if (input.defaults.defaultTermMonths !== null && (input.defaults.defaultTermMonths < 1 || input.defaults.defaultTermMonths > 120)) errors.defaultTermMonths = "Bitte 1 bis 120 Monate angeben oder leer lassen.";
  if (Object.keys(errors).length) throw new ActionError("Bitte prüfen Sie die markierten Felder.", errors);
  const terms: ContractTerms = {
    includedMinutes: t.includedMinutes ?? null,
    rolloverPolicy: t.rolloverPolicy,
    ...(t.rolloverPolicy === "CARRY_OVER" ? { rolloverMaxMinutes: t.rolloverMaxMinutes ?? null } : {}),
    overagePolicy: t.overagePolicy,
    overageRateCents: t.overageRateCents ?? null,
    noticeDays: t.noticeDays ?? 30,
    minTermMonths: t.minTermMonths ?? 0,
    renewalMonths: t.renewalMonths ?? 1,
    portalDisplay: t.portalDisplay,
    billInAdvance: t.billInAdvance,
    includedServices: t.includedServices?.trim() ?? "",
  };
  return db.$transaction(async (tx) => {
    const current = await tx.service.findUnique({ where: { id: input.serviceId } });
    if (!current) throw new ActionError("Die Leistung wurde nicht gefunden.");
    assertVersion(current.lockVersion, input.expectedVersion);
    if (current.billing !== "MONTHLY" || current.costKind !== "FEE") throw new ActionError("Vertragsbedingungen gibt es nur für monatlich abgerechnetes Agenturhonorar.");
    const before = { defaultTermMonths: current.defaultTermMonths, ...((current.contractTerms ?? {}) as Record<string, unknown>) };
    const after = { defaultTermMonths: input.defaults.defaultTermMonths, ...terms } as Record<string, unknown>;
    const diff = changedFields(before, after);
    if (!diff) return current;
    const service = await tx.service.update({
      where: { id: current.id },
      data: { defaultTermMonths: input.defaults.defaultTermMonths, contractTerms: terms as unknown as Prisma.InputJsonValue, lockVersion: { increment: 1 } },
    });
    await audit(
      { actorUserId: actor.userId, actorLabel: actor.label, action: "service.contract_terms", entityType: "Service", entityId: service.id, summary: `Vertragsbedingungen „${service.name}“ geändert`, before: diff.before, after: diff.after },
      tx,
    );
    return service;
  });
}

// ── Duplizieren, Archivieren, Wiederherstellen ──────────────────────────────

/**
 * Kopiert eine Leistung mit Umfang, Liefergegenständen, Bedingungen und dem heute gültigen
 * Listenpreis. Geplante Preise und Kundenpreise werden nicht kopiert.
 */
export async function duplicateService(serviceId: string, actor: CatalogActor, reference: Date = todayFn()) {
  return db.$transaction(async (tx) => {
    const source = await tx.service.findUnique({ where: { id: serviceId }, include: { priceVersions: { orderBy: { validFrom: "asc" } } } });
    if (!source) throw new ActionError("Die Leistung wurde nicht gefunden.");
    let name = `${source.name} (Kopie)`;
    for (let n = 2; await tx.service.findFirst({ where: { name: { equals: name, mode: "insensitive" }, archivedAt: null }, select: { id: true } }); n++) name = `${source.name} (Kopie ${n})`;
    await tx.service.updateMany({ where: { sortOrder: { gt: source.sortOrder } }, data: { sortOrder: { increment: 1 } } });
    const copy = await tx.service.create({
      data: {
        ...masterOf(source),
        ...costingOf(source),
        name,
        key: await uniqueServiceKey(tx, name),
        variantLabel: source.variantLabel ? `${source.variantLabel} (Kopie)` : null,
        deliverables: source.deliverables as Prisma.InputJsonValue,
        defaultTermMonths: source.defaultTermMonths,
        defaultPaymentPlan: (source.defaultPaymentPlan ?? undefined) as Prisma.InputJsonValue | undefined,
        contractTerms: (source.contractTerms ?? undefined) as Prisma.InputJsonValue | undefined,
        sortOrder: source.sortOrder + 1,
      },
    });
    await audit(
      { actorUserId: actor.userId, actorLabel: actor.label, action: "service.duplicated", entityType: "Service", entityId: copy.id, summary: `Leistung „${copy.name}“ als Kopie von „${source.name}“ angelegt`, after: { copiedFrom: source.name } },
      tx,
    );
    const price = source.priceVersions.filter((v) => v.validFrom <= reference).pop() ?? source.priceVersions[0] ?? null;
    if (price) {
      await setListPrice(tx, {
        serviceId: copy.id,
        validFrom: price.validFrom > reference ? price.validFrom : reference,
        unitPriceCents: price.unitPriceCents,
        tiers: parseTiers(price.tiers),
        note: `Übernommen von „${source.name}“`,
        userId: actor.userId,
      });
    }
    return copy;
  });
}

/** Wo eine Leistung verwendet wird – Grundlage für die Rückfrage vor dem Archivieren. */
export async function serviceUsage(serviceId: string) {
  const [packages, draftItems, sentItems, runningItems, contracts] = await Promise.all([
    db.package.findMany({ where: { items: { some: { serviceId } } }, select: { id: true, name: true, archivedAt: true }, orderBy: { sortOrder: "asc" } }),
    db.quoteItem.count({ where: { serviceId, quoteVersion: { status: "DRAFT" } } }),
    db.quoteItem.count({ where: { serviceId, quoteVersion: { status: "SENT" } } }),
    db.orderItem.count({ where: { serviceId, order: { status: { in: ["PREPARING", "ACTIVE", "PAUSED"] } } } }),
    db.contract.count({ where: { orderItem: { serviceId }, status: { in: ["ACTIVE", "PAUSED"] } } }),
  ]);
  return { packages, draftItems, sentItems, runningItems, contracts };
}

/**
 * Nimmt eine Leistung aus dem Katalog. Sie lässt sich nicht mehr in neue Angebote einfügen
 * und wird aus Paketen entfernt; bestehende Angebote, Aufträge und Belege bleiben lesbar.
 */
export async function archiveService(serviceId: string, actor: CatalogActor) {
  return db.$transaction(async (tx) => {
    const service = await tx.service.findUnique({ where: { id: serviceId } });
    if (!service) throw new ActionError("Die Leistung wurde nicht gefunden.");
    if (service.archivedAt) return { service, removedFrom: [] as string[] };
    const inPackages = await tx.packageItem.findMany({ where: { serviceId }, include: { package: { select: { name: true } } } });
    if (inPackages.length) await tx.packageItem.deleteMany({ where: { serviceId } });
    const removedFrom = [...new Set(inPackages.map((i) => i.package.name))];
    const archived = await tx.service.update({ where: { id: serviceId }, data: { archivedAt: new Date(), lockVersion: { increment: 1 } } });
    await audit(
      { actorUserId: actor.userId, actorLabel: actor.label, action: "service.archived", entityType: "Service", entityId: serviceId, summary: `Leistung „${service.name}“ archiviert`, before: { archived: false }, after: { archived: true, removedFromPackages: removedFrom } },
      tx,
    );
    return { service: archived, removedFrom };
  });
}

export async function restoreService(serviceId: string, actor: CatalogActor) {
  return db.$transaction(async (tx) => {
    const service = await tx.service.findUnique({ where: { id: serviceId } });
    if (!service) throw new ActionError("Die Leistung wurde nicht gefunden.");
    if (!service.archivedAt) return service;
    const twin = await tx.service.findFirst({ where: { name: { equals: service.name, mode: "insensitive" }, archivedAt: null, id: { not: service.id } }, select: { id: true } });
    if (twin) throw new ActionError("Inzwischen gibt es eine aktive Leistung mit dieser Bezeichnung. Benennen Sie eine der beiden um und stellen Sie die Leistung dann wieder her.");
    const restored = await tx.service.update({ where: { id: serviceId }, data: { archivedAt: null, lockVersion: { increment: 1 } } });
    await audit(
      { actorUserId: actor.userId, actorLabel: actor.label, action: "service.restored", entityType: "Service", entityId: serviceId, summary: `Leistung „${service.name}“ wiederhergestellt`, before: { archived: true, archivedAt: isoDay(service.archivedAt) }, after: { archived: false } },
      tx,
    );
    return restored;
  });
}

// ── Pakete ──────────────────────────────────────────────────────────────────

export interface PackageItemInput {
  serviceId: string;
  quantityMilli: number;
  discountBp: number;
  isOptional: boolean;
  optionGroup: string | null;
}

async function checkPackageName(tx: Tx, raw: string, selfId: string | null): Promise<string> {
  const name = raw.trim();
  if (!name) throw new ActionError("Bitte einen Namen angeben.", { name: "Bitte einen Namen angeben." });
  const twin = await tx.package.findFirst({ where: { name: { equals: name, mode: "insensitive" }, archivedAt: null, ...(selfId ? { id: { not: selfId } } : {}) }, select: { id: true } });
  if (twin) throw new ActionError("Es gibt bereits ein Paket mit diesem Namen.", { name: "Es gibt bereits ein Paket mit diesem Namen." });
  return name;
}

async function checkPackageItem(tx: Tx, input: PackageItemInput) {
  const service = await tx.service.findUnique({ where: { id: input.serviceId } });
  if (!service || service.archivedAt) throw new ActionError("Die Leistung ist nicht mehr im Katalog.", { serviceId: "Bitte eine aktive Leistung wählen." });
  if (input.quantityMilli <= 0) throw new ActionError("Bitte eine Menge größer als 0 angeben.", { quantity: "Bitte eine Menge größer als 0 angeben." });
  if (service.minQuantityMilli && input.quantityMilli < service.minQuantityMilli) {
    throw new ActionError(`Die Mindestmenge für „${service.name}“ ist ${formatQuantity(service.minQuantityMilli)} ${service.unit}.`, { quantity: `Mindestens ${formatQuantity(service.minQuantityMilli)}.` });
  }
  if (input.discountBp < 0 || input.discountBp > 10000) throw new ActionError("Bitte einen Rabatt zwischen 0 und 100 % angeben.", { discount: "Zwischen 0 und 100." });
  return { service, optionGroup: input.optionGroup?.trim() || null };
}

export async function createPackage(input: { name: string; description: string }, actor: CatalogActor) {
  return db.$transaction(async (tx) => {
    const name = await checkPackageName(tx, input.name, null);
    const last = await tx.package.findFirst({ orderBy: { sortOrder: "desc" }, select: { sortOrder: true } });
    const pkg = await tx.package.create({ data: { name, description: input.description.trim(), sortOrder: (last?.sortOrder ?? -1) + 1 } });
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "package.created", entityType: "Package", entityId: pkg.id, summary: `Paket „${pkg.name}“ angelegt`, after: { name: pkg.name, description: pkg.description } }, tx);
    return pkg;
  });
}

export async function updatePackage(input: { packageId: string; name: string; description: string }, actor: CatalogActor) {
  return db.$transaction(async (tx) => {
    const current = await tx.package.findUnique({ where: { id: input.packageId } });
    if (!current) throw new ActionError("Das Paket wurde nicht gefunden.");
    const name = await checkPackageName(tx, input.name, current.id);
    const diff = changedFields({ name: current.name, description: current.description }, { name, description: input.description.trim() });
    if (!diff) return current;
    const pkg = await tx.package.update({ where: { id: current.id }, data: { name, description: input.description.trim() } });
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "package.updated", entityType: "Package", entityId: pkg.id, summary: `Paket „${pkg.name}“ geändert`, before: diff.before, after: diff.after }, tx);
    return pkg;
  });
}

export async function addPackageItem(input: { packageId: string } & PackageItemInput, actor: CatalogActor) {
  return db.$transaction(async (tx) => {
    const pkg = await tx.package.findUnique({ where: { id: input.packageId }, include: { items: true } });
    if (!pkg) throw new ActionError("Das Paket wurde nicht gefunden.");
    const { service, optionGroup } = await checkPackageItem(tx, input);
    if (pkg.items.some((i) => i.serviceId === service.id)) throw new ActionError(`„${service.name}“ ist bereits Teil dieses Pakets.`, { serviceId: "Diese Leistung ist bereits im Paket." });
    const item = await tx.packageItem.create({
      data: { packageId: pkg.id, serviceId: service.id, quantityMilli: input.quantityMilli, discountBp: input.discountBp, isOptional: input.isOptional, optionGroup, sortOrder: pkg.items.reduce((max, i) => Math.max(max, i.sortOrder), -1) + 1 },
    });
    await audit(
      { actorUserId: actor.userId, actorLabel: actor.label, action: "package.item_added", entityType: "Package", entityId: pkg.id, summary: `„${service.name}“ in Paket „${pkg.name}“ aufgenommen`, after: { service: service.name, quantityMilli: input.quantityMilli, discountBp: input.discountBp, isOptional: input.isOptional, optionGroup } },
      tx,
    );
    return item;
  });
}

export async function updatePackageItem(input: { itemId: string } & Omit<PackageItemInput, "serviceId">, actor: CatalogActor) {
  return db.$transaction(async (tx) => {
    const current = await tx.packageItem.findUnique({ where: { id: input.itemId }, include: { package: true } });
    if (!current) throw new ActionError("Diese Position ist nicht mehr im Paket.");
    const { service, optionGroup } = await checkPackageItem(tx, { ...input, serviceId: current.serviceId });
    const next = { quantityMilli: input.quantityMilli, discountBp: input.discountBp, isOptional: input.isOptional, optionGroup };
    const diff = changedFields({ quantityMilli: current.quantityMilli, discountBp: current.discountBp, isOptional: current.isOptional, optionGroup: current.optionGroup }, next);
    if (!diff) return current;
    const item = await tx.packageItem.update({ where: { id: current.id }, data: next });
    await audit(
      { actorUserId: actor.userId, actorLabel: actor.label, action: "package.item_changed", entityType: "Package", entityId: current.packageId, summary: `„${service.name}“ in Paket „${current.package.name}“ geändert`, before: { service: service.name, ...diff.before }, after: { service: service.name, ...diff.after } },
      tx,
    );
    return item;
  });
}

export async function removePackageItem(itemId: string, actor: CatalogActor) {
  return db.$transaction(async (tx) => {
    const current = await tx.packageItem.findUnique({ where: { id: itemId }, include: { package: true, service: { select: { name: true } } } });
    if (!current) return null;
    await tx.packageItem.delete({ where: { id: itemId } });
    await audit(
      { actorUserId: actor.userId, actorLabel: actor.label, action: "package.item_removed", entityType: "Package", entityId: current.packageId, summary: `„${current.service.name}“ aus Paket „${current.package.name}“ entfernt`, before: { service: current.service.name, quantityMilli: current.quantityMilli, discountBp: current.discountBp, isOptional: current.isOptional, optionGroup: current.optionGroup } },
      tx,
    );
    return current;
  });
}

/** Verschiebt eine Position um einen Platz nach oben (−1) oder unten (+1). */
export async function movePackageItem(itemId: string, direction: -1 | 1) {
  return db.$transaction(async (tx) => {
    const current = await tx.packageItem.findUnique({ where: { id: itemId } });
    if (!current) throw new ActionError("Diese Position ist nicht mehr im Paket.");
    const items = await tx.packageItem.findMany({ where: { packageId: current.packageId }, orderBy: [{ sortOrder: "asc" }, { id: "asc" }] });
    const index = items.findIndex((i) => i.id === itemId);
    const target = index + direction;
    if (target < 0 || target >= items.length) return;
    const order = items.map((i) => i.id);
    [order[index], order[target]] = [order[target], order[index]];
    for (const [position, id] of order.entries()) await tx.packageItem.update({ where: { id }, data: { sortOrder: position } });
  });
}

export async function duplicatePackage(packageId: string, actor: CatalogActor) {
  return db.$transaction(async (tx) => {
    const source = await tx.package.findUnique({ where: { id: packageId }, include: { items: { orderBy: { sortOrder: "asc" }, include: { service: { select: { archivedAt: true } } } } } });
    if (!source) throw new ActionError("Das Paket wurde nicht gefunden.");
    let name = `${source.name} (Kopie)`;
    for (let n = 2; await tx.package.findFirst({ where: { name: { equals: name, mode: "insensitive" }, archivedAt: null }, select: { id: true } }); n++) name = `${source.name} (Kopie ${n})`;
    const last = await tx.package.findFirst({ orderBy: { sortOrder: "desc" }, select: { sortOrder: true } });
    const copy = await tx.package.create({
      data: {
        name,
        description: source.description,
        sortOrder: (last?.sortOrder ?? -1) + 1,
        items: {
          create: source.items
            .filter((i) => !i.service.archivedAt)
            .map((i, index) => ({ serviceId: i.serviceId, quantityMilli: i.quantityMilli, discountBp: i.discountBp, isOptional: i.isOptional, optionGroup: i.optionGroup, sortOrder: index })),
        },
      },
    });
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "package.duplicated", entityType: "Package", entityId: copy.id, summary: `Paket „${copy.name}“ als Kopie von „${source.name}“ angelegt`, after: { copiedFrom: source.name } }, tx);
    return copy;
  });
}

export async function setPackageArchived(packageId: string, archived: boolean, actor: CatalogActor) {
  return db.$transaction(async (tx) => {
    const current = await tx.package.findUnique({ where: { id: packageId } });
    if (!current) throw new ActionError("Das Paket wurde nicht gefunden.");
    if (!!current.archivedAt === archived) return current;
    if (!archived) await checkPackageName(tx, current.name, current.id);
    const pkg = await tx.package.update({ where: { id: packageId }, data: { archivedAt: archived ? new Date() : null } });
    await audit(
      { actorUserId: actor.userId, actorLabel: actor.label, action: archived ? "package.archived" : "package.restored", entityType: "Package", entityId: pkg.id, summary: `Paket „${pkg.name}“ ${archived ? "archiviert" : "wiederhergestellt"}`, before: { archived: !archived }, after: { archived } },
      tx,
    );
    return pkg;
  });
}
