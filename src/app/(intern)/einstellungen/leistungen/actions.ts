"use server";

import { z } from "zod";
import { assertCompanyAccess, companyScope } from "@/lib/access";
import { formAction } from "@/lib/action";
import { formatDay, today } from "@/lib/dates";
import { db } from "@/lib/db";
import { formatMoney, parsePercent } from "@/lib/money";
import { hasPermission } from "@/lib/permissions";
import { actionUser, ActionError, type SessionUser } from "@/lib/session";
import {
  zBool,
  zDay,
  zId,
  zInt,
  zLines,
  zMoney,
  zNullableText,
  zOptionalDay,
  zOptionalHours,
  zOptionalId,
  zOptionalInt,
  zOptionalMoney,
  zOptionalText,
  zPercent,
  zQuantity,
  zStringList,
  zText,
  zVersion,
} from "@/lib/validation";
import {
  archiveService,
  createService,
  duplicateService,
  restoreService,
  setServiceContractDefaults,
  setServiceDeliverables,
  setServicePaymentPlan,
  updateService,
  type ServiceMaster,
} from "@/server/catalog";
import { changeListPrice, endCustomerPrice, removeCustomerPrice, setCustomerPrice, withdrawPlannedPrice } from "@/server/pricing";
import { parseDeliverables, type DeliverableDef, type PaymentPlanStep } from "@/server/template-types";
import { readTiers } from "./price-input";
import { BILLING, COST_KINDS, DELIVERABLE_KINDS, DOMAINS, MEDIA_PAYERS, PLAN_TRIGGERS, PRICING } from "./shared";

// Aktionen des Leistungskatalogs. Jede Aktion verlangt das Recht „Leistungen und Preise ändern“
// und ruft danach die Fachfunktion aus `@/server/catalog` bzw. `@/server/pricing`.
// Interne Kalkulation wird nur mit dem Recht „Kalkulation ansehen“ angenommen.

const actor = (user: SessionUser) => ({ userId: user.id, label: user.name });

const blankToUndefined = (v: unknown) => (typeof v === "string" && v.trim() === "" ? undefined : v === null ? undefined : v);
const zOptionalQuantity = z.preprocess(blankToUndefined, zQuantity.optional()).transform((v) => v ?? null);
const zMediaPayer = z.preprocess(blankToUndefined, z.enum(MEDIA_PAYERS).optional()).transform((v) => v ?? null);
const choose = "Bitte eine der angebotenen Möglichkeiten wählen.";

const masterShape = {
  name: zText(120, "Bitte eine Bezeichnung angeben."),
  domain: z.enum(DOMAINS, { error: choose }),
  unit: zText(24, "Bitte eine Einheit angeben."),
  pricingModel: z.enum(PRICING, { error: choose }),
  billing: z.enum(BILLING, { error: choose }),
  costKind: z.enum(COST_KINDS, { error: choose }),
  mediaPayer: zMediaPayer,
  taxRate: zPercent(10000),
};

// ── Leistung ────────────────────────────────────────────────────────────────

export const createServiceAction = formAction(z.object({ ...masterShape, unitPrice: zMoney, validFrom: zDay }), async (data) => {
  const user = await actionUser("catalog.manage");
  if (data.validFrom < today()) throw new ActionError("Der erste Preis gilt frühestens ab heute.", { validFrom: "Bitte heute oder ein späteres Datum wählen." });
  const master: ServiceMaster = {
    name: data.name,
    domain: data.domain,
    description: "",
    exclusions: "",
    unit: data.unit,
    pricingModel: data.pricingModel,
    billing: data.pricingModel === "MONTHLY" ? "MONTHLY" : data.billing,
    costKind: data.costKind,
    mediaPayer: data.mediaPayer,
    taxRateBp: data.taxRate,
    minQuantityMilli: null,
    defaultQuantityMilli: 1000,
    includedRevisions: 0,
    optionalByDefault: false,
    variantGroup: null,
    variantLabel: null,
    templateId: null,
  };
  const service = await createService({ master, price: { unitPriceCents: data.unitPrice, validFrom: data.validFrom } }, actor(user));
  return { message: `„${service.name}“ ist angelegt. Ergänzen Sie jetzt Umfang und Liefergegenstände.`, data: { href: `/einstellungen/leistungen/${service.id}/leistung` } };
});

export const updateServiceAction = formAction(
  z.object({
    serviceId: zId,
    version: zVersion,
    ...masterShape,
    description: zOptionalText(4000),
    exclusions: zOptionalText(2000),
    defaultQuantity: zQuantity,
    minQuantity: zOptionalQuantity,
    includedRevisions: zInt(0, 50),
    optionalByDefault: zBool,
    variantGroup: zNullableText(60),
    variantLabel: zNullableText(60),
    templateId: zOptionalId,
    withCosting: zBool,
    plannedHours: zOptionalHours,
    internalCostRate: zOptionalMoney,
    expectedExternalCost: zOptionalMoney,
  }),
  async (data) => {
    const user = await actionUser("catalog.manage");
    const master: ServiceMaster = {
      name: data.name,
      domain: data.domain,
      description: data.description,
      exclusions: data.exclusions,
      unit: data.unit,
      pricingModel: data.pricingModel,
      billing: data.pricingModel === "MONTHLY" ? "MONTHLY" : data.billing,
      costKind: data.costKind,
      mediaPayer: data.mediaPayer,
      taxRateBp: data.taxRate,
      minQuantityMilli: data.minQuantity,
      defaultQuantityMilli: data.defaultQuantity,
      includedRevisions: data.includedRevisions,
      optionalByDefault: data.optionalByDefault,
      variantGroup: data.variantGroup,
      variantLabel: data.variantLabel,
      templateId: data.templateId ?? null,
    };
    // Ohne das Recht bleibt die Kalkulation unangetastet – auch wenn Felder mitgeschickt werden.
    const costing =
      data.withCosting && hasPermission(user, "finance.margins")
        ? { plannedMinutes: data.plannedHours, internalCostRateCents: data.internalCostRate, expectedExternalCostCents: data.expectedExternalCost }
        : undefined;
    const result = await updateService({ serviceId: data.serviceId, master, costing, expectedVersion: data.version }, actor(user));
    return { message: result.changed ? "Leistung gespeichert. Die Änderung gilt für neue Angebote." : "Es wurde nichts geändert." };
  },
);

export const duplicateServiceAction = formAction(z.object({ serviceId: zId }), async (data) => {
  const user = await actionUser("catalog.manage");
  const copy = await duplicateService(data.serviceId, actor(user));
  return { message: `„${copy.name}“ ist angelegt. Bitte Bezeichnung und Preis prüfen.`, data: { href: `/einstellungen/leistungen/${copy.id}/leistung` } };
});

export const archiveServiceAction = formAction(z.object({ serviceId: zId }), async (data) => {
  const user = await actionUser("catalog.manage");
  const { service, removedFrom } = await archiveService(data.serviceId, actor(user));
  const packages = removedFrom.length === 0 ? "" : removedFrom.length === 1 ? ` Aus dem Paket „${removedFrom[0]}“ entfernt.` : ` Aus ${removedFrom.length} Paketen entfernt.`;
  return { message: `„${service.name}“ ist archiviert.${packages}` };
});

export const restoreServiceAction = formAction(z.object({ serviceId: zId }), async (data) => {
  const user = await actionUser("catalog.manage");
  const service = await restoreService(data.serviceId, actor(user));
  return { message: `„${service.name}“ ist wieder im Katalog.` };
});

// ── Listenpreis ─────────────────────────────────────────────────────────────

/** Legt den Preis fest, den die Vorschau gezeigt hat. Der Server prüft alles erneut. */
export const changePriceAction = formAction(
  z.object({ serviceId: zId, unitPrice: zMoney, validFrom: zDay, note: zNullableText(200), tierQuantity: zStringList, tierPrice: zStringList }),
  async (data) => {
    const user = await actionUser("catalog.manage");
    const { tiers, error } = readTiers(data.tierQuantity, data.tierPrice);
    if (error) throw new ActionError(error);
    const version = await changeListPrice({ serviceId: data.serviceId, validFrom: data.validFrom, unitPriceCents: data.unitPrice, tiers, note: data.note, userId: user.id });
    return { message: `Listenpreis ab ${formatDay(version.validFrom)}: ${formatMoney(version.unitPriceCents)}.`, data: { href: `/einstellungen/leistungen/${data.serviceId}` } };
  },
);

export const withdrawPriceAction = formAction(z.object({ priceVersionId: zId }), async (data) => {
  const user = await actionUser("catalog.manage");
  const version = await withdrawPlannedPrice({ priceVersionId: data.priceVersionId, userId: user.id });
  return { message: `Der geplante Preis ab ${formatDay(version.validFrom)} ist zurückgenommen.` };
});

// ── Kundenpreise ────────────────────────────────────────────────────────────

async function assertCustomerPriceAccess(user: SessionUser, customerPriceId: string): Promise<void> {
  const row = await db.customerPrice.findFirst({ where: { id: customerPriceId, company: companyScope(user) }, select: { id: true } });
  if (!row) throw new ActionError("Dieser Kundenpreis ist nicht vorhanden oder für Sie nicht freigeschaltet.");
}

export const setCustomerPriceAction = formAction(
  z.object({
    serviceId: zId,
    companyId: z.string({ error: "Bitte einen Kunden wählen." }).trim().min(1, "Bitte einen Kunden wählen.").max(64),
    unitPrice: zMoney,
    validFrom: zDay,
    validUntil: zOptionalDay,
    note: zNullableText(200),
  }),
  async (data) => {
    const user = await actionUser("catalog.manage");
    await assertCompanyAccess(user, data.companyId);
    const row = await setCustomerPrice({ serviceId: data.serviceId, companyId: data.companyId, unitPriceCents: data.unitPrice, validFrom: data.validFrom, validUntil: data.validUntil, note: data.note, userId: user.id });
    return { message: `Kundenpreis ab ${formatDay(row.validFrom)}: ${formatMoney(row.unitPriceCents)}.` };
  },
);

export const endCustomerPriceAction = formAction(z.object({ customerPriceId: zId, validUntil: zDay }), async (data) => {
  const user = await actionUser("catalog.manage");
  await assertCustomerPriceAccess(user, data.customerPriceId);
  const row = await endCustomerPrice({ customerPriceId: data.customerPriceId, validUntil: data.validUntil, userId: user.id });
  return { message: `Der Kundenpreis endet am ${formatDay(row.validUntil)}.` };
});

export const removeCustomerPriceAction = formAction(z.object({ customerPriceId: zId }), async (data) => {
  const user = await actionUser("catalog.manage");
  await assertCustomerPriceAccess(user, data.customerPriceId);
  await removeCustomerPrice({ customerPriceId: data.customerPriceId, userId: user.id });
  return { message: "Der geplante Kundenpreis ist entfernt." };
});

// ── Liefergegenstände ───────────────────────────────────────────────────────

async function currentDeliverables(serviceId: string): Promise<DeliverableDef[]> {
  const service = await db.service.findUnique({ where: { id: serviceId }, select: { deliverables: true } });
  if (!service) throw new ActionError("Die Leistung wurde nicht gefunden.");
  return parseDeliverables(service.deliverables);
}

export const saveDeliverableAction = formAction(
  z.object({
    serviceId: zId,
    version: zVersion,
    key: zOptionalId,
    title: zText(120, "Bitte eine Bezeichnung angeben."),
    kind: z.enum(DELIVERABLE_KINDS, { error: choose }),
    mode: z.enum(["COUNT", "PER_UNIT"], { error: choose }),
    count: zOptionalInt(1, 200),
    unitTitles: zLines(200),
  }),
  async (data) => {
    const user = await actionUser("catalog.manage");
    const list = await currentDeliverables(data.serviceId);
    const index = data.key ? list.findIndex((d) => d.key === data.key) : -1;
    if (data.key && index < 0) throw new ActionError("Dieser Liefergegenstand ist nicht mehr vorhanden. Bitte laden Sie die Seite neu.");
    const next: DeliverableDef = {
      key: data.key ?? "",
      title: data.title,
      kind: data.kind,
      ...(data.mode === "PER_UNIT" ? { perUnit: true } : { count: data.count ?? 1 }),
      ...(data.unitTitles.length ? { unitTitles: data.unitTitles } : {}),
    };
    const deliverables = index >= 0 ? list.map((d, i) => (i === index ? next : d)) : [...list, next];
    await setServiceDeliverables({ serviceId: data.serviceId, deliverables, expectedVersion: data.version }, actor(user));
    return { message: index >= 0 ? "Liefergegenstand gespeichert." : "Liefergegenstand hinzugefügt." };
  },
);

export const removeDeliverableAction = formAction(z.object({ serviceId: zId, version: zVersion, key: zId }), async (data) => {
  const user = await actionUser("catalog.manage");
  const list = await currentDeliverables(data.serviceId);
  await setServiceDeliverables({ serviceId: data.serviceId, deliverables: list.filter((d) => d.key !== data.key), expectedVersion: data.version }, actor(user));
  return { message: "Liefergegenstand entfernt." };
});

// ── Zahlungsplan und Vertragsbedingungen ────────────────────────────────────

export const savePaymentPlanAction = formAction(
  z.object({ serviceId: zId, version: zVersion, label: zStringList, percent: zStringList, trigger: zStringList, milestoneKey: zStringList, offsetDays: zStringList }),
  async (data) => {
    const user = await actionUser("catalog.manage");
    const steps: PaymentPlanStep[] = data.label.map((label, i) => {
      const percentBp = parsePercent(data.percent[i] ?? "");
      if (percentBp === null || percentBp <= 0 || percentBp > 10000) throw new ActionError(`Schritt ${i + 1}: Bitte einen Anteil über 0 und bis 100 % angeben.`);
      const trigger = PLAN_TRIGGERS.find((t) => t === data.trigger[i]);
      if (!trigger) throw new ActionError(`Schritt ${i + 1}: Bitte angeben, wann der Betrag fällig wird.`);
      const offsetDays = Number((data.offsetDays[i] ?? "").trim() || "0");
      if (trigger === "DATE" && (!Number.isInteger(offsetDays) || offsetDays < 0 || offsetDays > 730)) throw new ActionError(`Schritt ${i + 1}: Bitte 0 bis 730 Tage angeben.`);
      if (trigger === "MILESTONE" && !data.milestoneKey[i]) throw new ActionError(`Schritt ${i + 1}: Bitte den Meilenstein wählen.`);
      return { label, percentBp, trigger, milestoneKey: data.milestoneKey[i] || undefined, offsetDays };
    });
    await setServicePaymentPlan({ serviceId: data.serviceId, steps, expectedVersion: data.version }, actor(user));
    return { message: steps.length ? "Zahlungsplan gespeichert. Neue Angebote übernehmen ihn." : "Zahlungsplan entfernt. Neue Angebote rechnen bei Abschluss ab." };
  },
);

export const saveContractDefaultsAction = formAction(
  z.object({
    serviceId: zId,
    version: zVersion,
    defaultTermMonths: zOptionalInt(1, 120),
    minTermMonths: zInt(0, 120),
    renewalMonths: zInt(1, 60),
    noticeDays: zInt(0, 730),
    billInAdvance: zBool,
    includedHours: zOptionalHours,
    rolloverPolicy: z.enum(["EXPIRE", "CARRY_OVER"], { error: choose }),
    rolloverMaxHours: zOptionalHours,
    overagePolicy: z.enum(["APPROVAL", "BILL", "GOODWILL"], { error: choose }),
    overageRate: zOptionalMoney,
    portalDisplay: z.enum(["HOURS", "PERCENT", "HIDDEN"], { error: choose }),
    includedServices: zOptionalText(2000),
  }),
  async (data) => {
    const user = await actionUser("catalog.manage");
    await setServiceContractDefaults(
      {
        serviceId: data.serviceId,
        expectedVersion: data.version,
        defaults: {
          defaultTermMonths: data.defaultTermMonths,
          terms: {
            includedMinutes: data.includedHours,
            rolloverPolicy: data.rolloverPolicy,
            rolloverMaxMinutes: data.rolloverMaxHours,
            overagePolicy: data.overagePolicy,
            overageRateCents: data.overageRate,
            noticeDays: data.noticeDays,
            minTermMonths: data.minTermMonths,
            renewalMonths: data.renewalMonths,
            portalDisplay: data.portalDisplay,
            billInAdvance: data.billInAdvance,
            includedServices: data.includedServices,
          },
        },
      },
      actor(user),
    );
    return { message: "Vertragsbedingungen gespeichert. Sie gelten für neue Verträge; laufende bleiben unverändert." };
  },
);
