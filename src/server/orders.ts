import "server-only";
import { audit } from "@/lib/audit";
import { addBusinessDays, addDays, addMonths, isoDay, nextBusinessDay, startOfMonth } from "@/lib/dates";
import { db, type Db, type Tx } from "@/lib/db";
import { formatQuantity, lineNet, splitByShares } from "@/lib/money";
import { nextNumber } from "@/lib/numbering";
import { ActionError } from "@/lib/errors";
import { logActivity } from "@/server/activity";
import { notify } from "@/server/notify";
import {
  parseDeliverables,
  parsePaymentPlan,
  parseTemplate,
  validatePaymentPlan,
  DEFAULT_PAYMENT_PLAN,
  type BriefingQuestion,
  type DeliverableDef,
  type PaymentPlanStep,
  type TemplateDefinition,
} from "@/server/template-types";
import type { BillingMode, CostKind, MediaPayer, OrderKind, ServiceDomain } from "@/generated/prisma/client";

// Auftragsanlage.
//
// Aus verkauften Leistungen entsteht ein Plan: Liefergegenstände, Meilensteine, Aufgaben,
// Materialanforderungen, Zugänge, Briefingfragen, abrechenbare Positionen und Verträge.
// `buildOrderPlan` berechnet diesen Plan ohne etwas zu speichern (Vorschau im Assistenten),
// `persistOrderPlan` legt ihn in einer Transaktion an. Jeder erzeugte Datensatz kennt
// seinen Ursprung (Leistungsposition, Vorlagenfassung, Kennung in der Vorlage).

export interface ContractTerms {
  includedMinutes?: number | null;
  rolloverPolicy?: "EXPIRE" | "CARRY_OVER";
  rolloverMaxMinutes?: number | null;
  overagePolicy?: "APPROVAL" | "BILL" | "GOODWILL";
  overageRateCents?: number | null;
  noticeDays?: number;
  minTermMonths?: number;
  renewalMonths?: number;
  portalDisplay?: "HOURS" | "PERCENT" | "HIDDEN";
  billInAdvance?: boolean;
  includedServices?: string;
}

export function parseContractTerms(raw: unknown): ContractTerms {
  return raw && typeof raw === "object" ? (raw as ContractTerms) : {};
}

export interface PlanItemInput {
  ref: string;
  serviceId: string | null;
  domain: ServiceDomain;
  title: string;
  description: string;
  quantityMilli: number;
  unit: string;
  unitPriceCents: number;
  discountBp: number;
  taxRateBp: number;
  costKind: CostKind;
  mediaPayer: MediaPayer | null;
  billing: BillingMode;
  termMonths: number | null;
  plannedMinutes: number | null;
  internalCostRateCents: number | null;
  expectedExternalCostCents: number | null;
  includedRevisions: number;
  deliverables: DeliverableDef[];
  contractTerms: ContractTerms;
  sourceQuoteItemId?: string | null;
  sourceChangeRequestId?: string | null;
}

export interface OrderPlanInput {
  companyId: string;
  startDate: Date;
  leadUserId: string | null;
  items: PlanItemInput[];
  paymentPlan: PaymentPlanStep[];
  /**
   * Nur für die Vorschau im Vorlageneditor: Fassungen (z. B. ein Entwurf), die anstelle der
   * veröffentlichten Fassung ihrer Vorlage gelten. Ein so berechneter Plan wird nie gespeichert.
   */
  previewVersionIds?: string[];
}

export interface PlannedMilestone {
  key: string;
  title: string;
  date: Date;
  customerVisible: boolean;
}
export interface PlannedDeliverable {
  key: string;
  title: string;
  kind: string;
}
export interface PlannedTask {
  key: string;
  title: string;
  description: string;
  assigneeId: string | null;
  dueDate: Date;
  estimateMinutes: number | null;
  milestoneKey: string | null;
  dependsOn: string[];
  blockedByMaterial: string[];
  blockedByAccess: string[];
  needsBriefing: boolean;
  checklist: string[];
  customerVisible: boolean;
}
export interface PlannedMaterial {
  /** Eindeutig je Auftrag; gleiche fachliche Kennung wird nur einmal angefordert. */
  uid: string;
  key: string;
  factKey: string | null;
  title: string;
  description: string;
  required: boolean;
  milestoneKey: string | null;
  neededBy: Date | null;
  itemRef: string;
  /** Weitere Leistungen, die dasselbe Material brauchen. */
  sharedWith: string[];
}
export interface PlannedAccess {
  kind: string;
  label: string;
  required: boolean;
  itemRef: string;
  /** Vorhandener, bereits aktiver Zugang des Kunden wird wiederverwendet. */
  existingId: string | null;
  existingStatus: string | null;
}
export interface PlannedBillable {
  uniqueSuffix: string;
  itemRef: string;
  kind: "DEPOSIT" | "PARTIAL" | "FINAL" | "SINGLE";
  title: string;
  percentBp: number;
  netCents: number;
  taxRateBp: number;
  trigger: PaymentPlanStep["trigger"];
  milestoneKey: string | null;
  plannedDate: Date | null;
}
export interface PlannedContract {
  itemRef: string;
  title: string;
  startDate: Date;
  basePriceCents: number;
  taxRateBp: number;
  terms: ContractTerms;
  minTermMonths: number;
}
export interface PlannedItem extends PlanItemInput {
  netCents: number;
  templateVersionId: string | null;
  templateName: string | null;
  templateVersionNo: number | null;
  definition: TemplateDefinition;
  milestones: PlannedMilestone[];
  deliverables2: PlannedDeliverable[];
  tasks: PlannedTask[];
}
export interface MergedQuestion extends BriefingQuestion {
  /** Leistungen, die diese Angabe brauchen. */
  sources: string[];
}
export interface MergedSection {
  key: string;
  title: string;
  description?: string;
  questions: MergedQuestion[];
}
export interface OrderPlan {
  kind: OrderKind;
  promisedOutcome: string;
  targetDate: Date | null;
  items: PlannedItem[];
  materials: PlannedMaterial[];
  access: PlannedAccess[];
  briefing: { sections: MergedSection[]; questionCount: number; sharedCount: number; prefilled: Record<string, unknown> };
  billables: PlannedBillable[];
  contracts: PlannedContract[];
  mediaBudgets: { itemRef: string; attachToRef: string; monthlyCents: number; payer: MediaPayer }[];
  warnings: string[];
}

function expandDeliverables(defs: DeliverableDef[], quantityMilli: number): PlannedDeliverable[] {
  const out: PlannedDeliverable[] = [];
  for (const def of defs) {
    const count = def.count && def.count > 0 ? def.count : def.perUnit ? Math.max(1, Math.round(quantityMilli / 1000)) : 1;
    for (let i = 0; i < count; i++) {
      const title = def.unitTitles?.[i] ?? (count > 1 ? `${def.title} ${i + 1}` : def.title);
      out.push({ key: count > 1 ? `${def.key}-${i + 1}` : def.key, title, kind: def.kind });
    }
  }
  return out;
}

/** Berechnet, was aus den Leistungen entsteht. Speichert nichts. */
export async function buildOrderPlan(client: Db, input: OrderPlanInput): Promise<OrderPlan> {
  const holidays = new Set((await client.holiday.findMany({ select: { date: true } })).map((h) => isoDay(h.date)));
  const start = nextBusinessDay(input.startDate, holidays);
  const warnings: string[] = [];

  const serviceIds = [...new Set(input.items.map((i) => i.serviceId).filter((id): id is string => !!id))];
  const services = await client.service.findMany({
    where: { id: { in: serviceIds } },
    include: { template: { include: { versions: { where: { status: "PUBLISHED" }, orderBy: { versionNo: "desc" }, take: 1 } } } },
  });
  const serviceById = new Map(services.map((s) => [s.id, s]));
  const previewVersions = input.previewVersionIds?.length ? await client.workflowTemplateVersion.findMany({ where: { id: { in: input.previewVersionIds } } }) : [];
  const previewByTemplate = new Map(previewVersions.map((v) => [v.templateId, v]));
  const facts = await client.companyFact.findMany({ where: { companyId: input.companyId } });
  const factByKey = new Map(facts.map((f) => [f.key, f]));
  const existingAccess = await client.accessGrant.findMany({ where: { companyId: input.companyId } });

  const items: PlannedItem[] = [];
  const materials: PlannedMaterial[] = [];
  const access: PlannedAccess[] = [];
  const sections: MergedSection[] = [];
  const seenFacts = new Map<string, MergedQuestion>();
  let sharedCount = 0;
  const multiTemplate = new Set(input.items.map((i) => (i.serviceId ? serviceById.get(i.serviceId)?.templateId : null)).filter(Boolean)).size > 1;

  for (const item of input.items) {
    const service = item.serviceId ? serviceById.get(item.serviceId) : undefined;
    const version = (service?.templateId ? previewByTemplate.get(service.templateId) : undefined) ?? service?.template?.versions[0] ?? null;
    const def = parseTemplate(version?.definition);
    const isMedia = item.costKind === "MEDIA_BUDGET";
    if (!version && !isMedia && item.costKind === "FEE") {
      warnings.push(`Für „${item.title}“ ist keine Vorlage veröffentlicht. Es entstehen keine Aufgaben, Briefingfragen oder Meilensteine.`);
    }

    const milestones: PlannedMilestone[] = def.milestones.map((m) => ({
      key: m.key,
      title: m.title,
      date: addBusinessDays(start, m.offsetDays, holidays),
      customerVisible: m.customerVisible,
    }));
    const tasks: PlannedTask[] = def.tasks.map((t) => ({
      key: t.key,
      title: t.title,
      description: t.description ?? "",
      assigneeId: t.role === "LEAD" ? input.leadUserId : null,
      dueDate: addBusinessDays(start, t.offsetDays, holidays),
      estimateMinutes: t.estimateMinutes ?? null,
      milestoneKey: t.milestoneKey ?? null,
      dependsOn: t.dependsOn ?? [],
      blockedByMaterial: t.blockedByMaterial ?? [],
      blockedByAccess: t.blockedByAccess ?? [],
      needsBriefing: !!t.needsBriefing,
      checklist: t.checklist ?? [],
      customerVisible: !!t.customerVisible,
    }));
    const deliverables2 = expandDeliverables(item.deliverables, item.quantityMilli);
    if (!isMedia && item.costKind === "FEE" && item.billing === "ONE_TIME" && deliverables2.length === 0) {
      warnings.push(`Für „${item.title}“ ist kein Liefergegenstand hinterlegt. Bitte das geschuldete Ergebnis im Auftrag ergänzen.`);
    }

    for (const m of def.materials) {
      const uid = m.factKey ? `fact:${m.factKey}` : `${item.ref}:${m.key}`;
      const existing = materials.find((x) => x.uid === uid);
      if (existing) {
        existing.sharedWith.push(item.ref);
        continue;
      }
      const milestone = milestones.find((ms) => ms.key === m.milestoneKey);
      materials.push({
        uid,
        key: m.key,
        factKey: m.factKey ?? null,
        title: m.title,
        description: m.description ?? "",
        required: m.required,
        milestoneKey: m.milestoneKey ?? null,
        neededBy: m.neededOffsetDays !== undefined ? addBusinessDays(start, m.neededOffsetDays, holidays) : milestone ? addBusinessDays(milestone.date, -5, holidays) : null,
        itemRef: item.ref,
        sharedWith: [],
      });
    }
    for (const a of def.access) {
      if (access.some((x) => x.kind === a.kind)) continue;
      const found = existingAccess.find((g) => g.kind === a.kind && g.status === "ACTIVE") ?? existingAccess.find((g) => g.kind === a.kind && g.orderId === null);
      access.push({ kind: a.kind, label: a.label, required: a.required, itemRef: item.ref, existingId: found?.id ?? null, existingStatus: found?.status ?? null });
    }

    // Briefing: Fragen mit gleicher fachlicher Kennung werden nur einmal gestellt.
    for (const section of def.briefing) {
      const questions: MergedQuestion[] = [];
      for (const q of section.questions) {
        const dedupeKey = q.factKey ?? null;
        if (dedupeKey && seenFacts.has(dedupeKey)) {
          const first = seenFacts.get(dedupeKey)!;
          if (!first.sources.includes(item.title)) {
            first.sources.push(item.title);
            sharedCount++;
          }
          continue;
        }
        const merged: MergedQuestion = { ...q, key: `${item.ref}.${q.key}`, sources: [item.title] };
        if (q.dependsOn) merged.dependsOn = { key: `${item.ref}.${q.dependsOn.key}`, equals: q.dependsOn.equals };
        if (dedupeKey) seenFacts.set(dedupeKey, merged);
        questions.push(merged);
      }
      if (questions.length > 0) {
        sections.push({
          key: `${item.ref}.${section.key}`,
          title: multiTemplate ? `${item.title}: ${section.title}` : section.title,
          description: section.description,
          questions,
        });
      }
    }

    items.push({
      ...item,
      netCents: lineNet(item),
      templateVersionId: version?.id ?? null,
      templateName: service?.template?.name ?? null,
      templateVersionNo: version?.versionNo ?? null,
      definition: def,
      milestones,
      deliverables2,
      tasks,
    });
  }

  // Vorhandene Angaben des Kunden zur Bestätigung vorbelegen (Folgeaufträge).
  const prefilled: Record<string, unknown> = {};
  for (const section of sections) {
    for (const q of section.questions) {
      const fact = q.factKey ? factByKey.get(q.factKey) : undefined;
      if (fact && q.type !== "file") prefilled[q.key] = fact.value;
    }
  }

  // Zahlungsplan → abrechenbare Positionen je einmaliger Leistung
  const planError = validatePaymentPlan(input.paymentPlan);
  if (planError) warnings.push(`${planError} Es wird eine Rechnung bei Abschluss vorgesehen.`);
  const steps = planError || input.paymentPlan.length === 0 ? DEFAULT_PAYMENT_PLAN : input.paymentPlan;
  const billables: PlannedBillable[] = [];
  const contracts: PlannedContract[] = [];
  const mediaBudgets: OrderPlan["mediaBudgets"] = [];

  for (const item of items) {
    const direct = item.costKind === "MEDIA_BUDGET" && item.mediaPayer !== "VIA_AGENCY";
    if (item.costKind === "MEDIA_BUDGET") {
      const target = items.find((i) => i.domain === item.domain && i.costKind === "FEE") ?? item;
      mediaBudgets.push({ itemRef: item.ref, attachToRef: target.ref, monthlyCents: item.netCents, payer: item.mediaPayer ?? "CLIENT_DIRECT" });
    }
    if (direct) continue; // direkt an die Plattform gezahlt: nie Teil der Agenturabrechnung
    if (item.billing === "MONTHLY") {
      const terms = item.contractTerms;
      const contractStart = start.getUTCDate() === 1 ? start : startOfMonth(addMonths(start, 1));
      contracts.push({
        itemRef: item.ref,
        title: item.title,
        startDate: contractStart,
        basePriceCents: item.netCents,
        taxRateBp: item.taxRateBp,
        terms,
        minTermMonths: item.termMonths ?? terms.minTermMonths ?? 0,
      });
      continue;
    }
    if (item.netCents === 0) continue;
    const parts = splitByShares(item.netCents, steps.map((s) => s.percentBp));
    steps.forEach((step, index) => {
      let trigger = step.trigger;
      let milestoneKey: string | null = null;
      let plannedDate: Date | null = null;
      if (step.trigger === "MILESTONE") {
        const milestone = item.milestones.find((m) => m.key === step.milestoneKey);
        if (milestone) {
          milestoneKey = milestone.key;
          plannedDate = milestone.date;
        } else {
          trigger = "COMPLETION";
          warnings.push(`Zahlungsschritt „${step.label}“ für „${item.title}“: Der Meilenstein fehlt in der Vorlage. Die Abrechnung wird bei Abschluss vorgesehen.`);
        }
      } else if (step.trigger === "DATE") {
        plannedDate = addDays(start, step.offsetDays ?? 0);
      } else if (step.trigger === "ORDER_START") {
        plannedDate = start;
      }
      if (trigger === "COMPLETION") plannedDate = item.milestones.length ? item.milestones[item.milestones.length - 1].date : null;
      const kind: PlannedBillable["kind"] =
        steps.length === 1 ? "SINGLE" : index === steps.length - 1 ? "FINAL" : step.trigger === "ORDER_START" ? "DEPOSIT" : "PARTIAL";
      billables.push({
        uniqueSuffix: String(index),
        itemRef: item.ref,
        kind,
        title: steps.length === 1 ? item.title : `${step.label} – ${item.title}`,
        percentBp: step.percentBp,
        netCents: parts[index],
        taxRateBp: item.taxRateBp,
        trigger,
        milestoneKey,
        plannedDate,
      });
    });
  }

  const hasOneTime = items.some((i) => i.billing === "ONE_TIME" && i.costKind !== "MEDIA_BUDGET");
  const hasMonthly = contracts.length > 0;
  const kind: OrderKind = hasOneTime && hasMonthly ? "COMBINED" : hasMonthly ? "RETAINER" : "PROJECT";

  const allMilestones = items.filter((i) => i.billing === "ONE_TIME").flatMap((i) => i.milestones);
  const targetDate = allMilestones.length ? allMilestones.reduce((max, m) => (m.date > max ? m.date : max), allMilestones[0].date) : null;

  const outcomeParts = items
    .filter((i) => i.costKind !== "MEDIA_BUDGET")
    .map((i) => {
      const pages = i.deliverables2.filter((d) => d.kind === "PAGE").length;
      if (i.billing === "MONTHLY") return `${i.title}, monatlich`;
      const revisions = i.includedRevisions > 0 ? ` (${i.includedRevisions} Korrekturrunde${i.includedRevisions === 1 ? "" : "n"} inklusive)` : "";
      // Nennt der Leistungsname die Seitenzahl schon, wird sie nicht wiederholt.
      if (pages > 0 && !/seite/i.test(i.title)) return `${i.title} mit ${pages} Seiten${revisions}`;
      return `${i.quantityMilli !== 1000 ? `${formatQuantity(i.quantityMilli)} × ` : ""}${i.title}${revisions}`;
    });
  // Der Zieltermin steht eigenständig im Auftrag und wandert bei Terminverschiebungen mit.
  const promisedOutcome = outcomeParts.join(" · ");

  return {
    kind,
    promisedOutcome,
    targetDate,
    items,
    materials,
    access,
    briefing: { sections, questionCount: sections.reduce((n, s) => n + s.questions.length, 0), sharedCount, prefilled },
    billables,
    contracts,
    mediaBudgets,
    warnings: [...new Set(warnings)],
  };
}

export interface PersistOrderInput {
  companyId: string;
  title: string;
  startDate: Date;
  leadUserId: string | null;
  brandId?: string | null;
  quoteId?: string | null;
  quoteVersionId?: string | null;
  paymentTermDays: number;
  actorUserId: string | null;
  actorLabel?: string | null;
  primaryContactId?: string | null;
}

/** Legt den Auftrag mit allem an, was der Plan vorsieht. Muss in einer Transaktion laufen. */
export async function persistOrderPlan(tx: Tx, input: PersistOrderInput, plan: OrderPlan) {
  const number = await nextNumber(tx, "ORDER");
  const billing = await tx.billingAddress.findFirst({ where: { companyId: input.companyId }, orderBy: [{ isDefault: "desc" }, { id: "asc" }] });
  const order = await tx.order.create({
    data: {
      number,
      title: input.title,
      kind: plan.kind,
      status: "PREPARING",
      promisedOutcome: plan.promisedOutcome,
      companyId: input.companyId,
      brandId: input.brandId ?? null,
      billingAddressId: billing?.id ?? null,
      leadUserId: input.leadUserId,
      quoteId: input.quoteId ?? null,
      quoteVersionId: input.quoteVersionId ?? null,
      startDate: input.startDate,
      targetDate: plan.targetDate,
      paymentTermDays: input.paymentTermDays,
    },
  });
  if (input.leadUserId) {
    await tx.orderMember.create({ data: { orderId: order.id, userId: input.leadUserId, role: "Verantwortlich" } });
  }

  // Kontakte und ihre Befugnisse in diesem Auftrag
  const contacts = await tx.contact.findMany({ where: { companyId: input.companyId, archivedAt: null } });
  const has = (c: { responsibilities: string[] }, ...needles: string[]) => c.responsibilities.some((r) => needles.some((n) => r.toLowerCase().includes(n)));
  const anyAccounting = contacts.some((c) => has(c, "buchhaltung", "rechnung"));
  // Freigaberegel der Vorlage: Gibt nur der Hauptansprechpartner frei, erhalten andere Kontakte die Befugnis nicht von selbst.
  const primaryApprovesOnly = plan.items.some((i) => i.definition.approval.approver === "PRIMARY");
  for (const contact of contacts) {
    const primary = contact.id === input.primaryContactId || (!input.primaryContactId && contact.isPrimary);
    await tx.orderContact.create({
      data: {
        orderId: order.id,
        contactId: contact.id,
        roleLabel: contact.responsibilities.join(", ") || contact.position || null,
        portalAccess: true,
        canProvideMaterial: true,
        canApprove: primary || (!primaryApprovesOnly && has(contact, "geschäftsführung", "freigabe", "marketing")),
        canApproveBudget: primary || has(contact, "geschäftsführung", "budget", "inhaber"),
        receivesInvoices: has(contact, "buchhaltung", "rechnung") || (primary && !anyAccounting),
        seesReports: true,
      },
    });
  }

  const itemIdByRef = new Map<string, string>();
  const milestoneId = new Map<string, string>(); // ref:key → id
  const taskId = new Map<string, string>();
  let sort = 0;

  for (const item of plan.items) {
    const created = await tx.orderItem.create({
      data: {
        orderId: order.id,
        sortOrder: sort++,
        serviceId: item.serviceId,
        domain: item.domain,
        title: item.title,
        description: item.description,
        quantityMilli: item.quantityMilli,
        unit: item.unit,
        unitPriceCents: item.unitPriceCents,
        discountBp: item.discountBp,
        taxRateBp: item.taxRateBp,
        netCents: item.netCents,
        costKind: item.costKind,
        mediaPayer: item.mediaPayer,
        billing: item.billing,
        termMonths: item.termMonths,
        plannedMinutes: item.plannedMinutes,
        internalCostRateCents: item.internalCostRateCents,
        expectedExternalCostCents: item.expectedExternalCostCents,
        includedRevisions: item.includedRevisions,
        deliverableDefs: item.deliverables as unknown as object,
        contractTerms: item.contractTerms as object,
        sourceQuoteItemId: item.sourceQuoteItemId ?? null,
        sourceChangeRequestId: item.sourceChangeRequestId ?? null,
        templateVersionId: item.templateVersionId,
        startDate: input.startDate,
      },
    });
    itemIdByRef.set(item.ref, created.id);
    await instantiateItemWork(tx, { orderId: order.id, orderItemId: created.id, item, milestoneId, taskId });
  }

  // Material (je fachlicher Kennung nur einmal)
  const materialId = new Map<string, string>();
  let mSort = 0;
  for (const m of plan.materials) {
    const created = await tx.materialRequest.create({
      data: {
        orderId: order.id,
        orderItemId: itemIdByRef.get(m.itemRef) ?? null,
        milestoneId: m.milestoneKey ? (milestoneId.get(`${m.itemRef}:${m.milestoneKey}`) ?? null) : null,
        key: m.key,
        factKey: m.factKey,
        title: m.title,
        description: m.description,
        required: m.required,
        neededBy: m.neededBy,
        sortOrder: mSort++,
      },
    });
    materialId.set(m.uid, created.id);
    if (m.required && created.milestoneId) {
      await tx.blocker.create({ data: { orderId: order.id, milestoneId: created.milestoneId, materialRequestId: created.id } });
    }
  }

  // Zugänge
  const accessId = new Map<string, string>();
  for (const a of plan.access) {
    let id = a.existingId;
    if (id) {
      await tx.accessGrant.update({ where: { id }, data: { orderId: order.id, orderItemId: itemIdByRef.get(a.itemRef) ?? null, required: a.required } });
    } else {
      const created = await tx.accessGrant.create({
        data: {
          companyId: input.companyId,
          orderId: order.id,
          orderItemId: itemIdByRef.get(a.itemRef) ?? null,
          kind: a.kind as never,
          label: a.label,
          required: a.required,
          ownerLabel: "Kunde",
        },
      });
      id = created.id;
    }
    accessId.set(a.kind, id);
  }

  // Briefing
  let briefingId: string | null = null;
  if (plan.briefing.questionCount > 0) {
    const briefing = await tx.briefing.create({
      data: { orderId: order.id, title: "Briefing", status: "DRAFT", definition: { sections: plan.briefing.sections } as unknown as object },
    });
    briefingId = briefing.id;
    for (const [questionKey, value] of Object.entries(plan.briefing.prefilled)) {
      await tx.briefingAnswer.create({ data: { briefingId: briefing.id, questionKey, value: value as object, prefilled: true, confirmed: false } });
    }
  }

  // Blockierungen der Aufgaben: Material, Zugang, Briefing
  for (const item of plan.items) {
    const orderItemId = itemIdByRef.get(item.ref)!;
    for (const task of item.tasks) {
      const tid = taskId.get(`${item.ref}:${task.key}`)!;
      for (const mk of task.blockedByMaterial) {
        const def = item.definition.materials.find((m) => m.key === mk);
        const mid = materialId.get(def?.factKey ? `fact:${def.factKey}` : `${item.ref}:${mk}`);
        if (mid) await tx.blocker.create({ data: { orderId: order.id, taskId: tid, materialRequestId: mid } });
      }
      for (const kind of task.blockedByAccess) {
        const aid = accessId.get(kind);
        const existing = plan.access.find((a) => a.kind === kind);
        if (aid) {
          await tx.blocker.create({
            data: { orderId: order.id, taskId: tid, orderItemId, accessGrantId: aid, resolvedAt: existing?.existingStatus === "ACTIVE" ? new Date() : null },
          });
        }
      }
      if (task.needsBriefing && briefingId) {
        await tx.blocker.create({ data: { orderId: order.id, taskId: tid, briefingId } });
      }
    }
  }

  // Zahlungsplan → abrechenbare Positionen
  let bSort = 0;
  for (const b of plan.billables) {
    const orderItemId = itemIdByRef.get(b.itemRef)!;
    const item = plan.items.find((i) => i.ref === b.itemRef)!;
    const ready = b.trigger === "ORDER_START";
    await tx.billableItem.create({
      data: {
        orderId: order.id,
        orderItemId,
        uniqueKey: `plan:${orderItemId}:${b.uniqueSuffix}`,
        kind: b.kind,
        sourceType: "PAYMENT_PLAN",
        sourceId: orderItemId,
        sourceLabel: `Zahlungsplan zu „${item.title}“ (${b.percentBp / 100} % von vereinbart ${(item.netCents / 100).toLocaleString("de-DE", { minimumFractionDigits: 2 })} €)`,
        title: b.title,
        description: b.kind === "SINGLE" ? item.description : "",
        quantityMilli: 1000,
        unit: "Pauschal",
        unitPriceCents: b.netCents,
        taxRateBp: b.taxRateBp,
        netCents: b.netCents,
        percentBp: b.percentBp,
        trigger: b.trigger,
        milestoneId: b.milestoneKey ? (milestoneId.get(`${b.itemRef}:${b.milestoneKey}`) ?? null) : null,
        plannedDate: b.plannedDate,
        status: ready ? "READY" : "PLANNED",
        readyAt: ready ? new Date() : null,
        sortOrder: bSort++,
      },
    });
  }

  // Laufende Leistungen → Verträge
  for (const c of plan.contracts) {
    const orderItemId = itemIdByRef.get(c.itemRef)!;
    const contractNumber = await nextNumber(tx, "CONTRACT");
    await tx.contract.create({
      data: {
        number: contractNumber,
        companyId: input.companyId,
        orderId: order.id,
        orderItemId,
        title: c.title,
        status: "ACTIVE",
        startDate: c.startDate,
        minTermMonths: c.minTermMonths,
        noticeDays: c.terms.noticeDays ?? 30,
        renewalMonths: c.terms.renewalMonths ?? 1,
        basePriceCents: c.basePriceCents,
        taxRateBp: c.taxRateBp,
        billInAdvance: c.terms.billInAdvance ?? false,
        includedMinutes: c.terms.includedMinutes ?? null,
        rolloverPolicy: c.terms.rolloverPolicy ?? "EXPIRE",
        rolloverMaxMinutes: c.terms.rolloverMaxMinutes ?? null,
        overagePolicy: c.terms.overagePolicy ?? "APPROVAL",
        overageRateCents: c.terms.overageRateCents ?? null,
        portalDisplay: c.terms.portalDisplay ?? "HOURS",
        includedServices: c.terms.includedServices ?? "",
        responsibleUserId: input.leadUserId,
      },
    });
    await tx.orderItem.update({ where: { id: orderItemId }, data: { startDate: c.startDate } });
  }

  // Mediabudget: als Budgetplan an der betreuenden Leistung führen, nie als Agenturumsatz
  for (const m of plan.mediaBudgets) {
    const attachTo = itemIdByRef.get(m.attachToRef);
    if (!attachTo) continue;
    const contract = plan.contracts.find((c) => c.itemRef === m.attachToRef);
    await tx.budgetChange.create({
      data: {
        orderItemId: attachTo,
        effectiveFrom: contract?.startDate ?? input.startDate,
        oldMonthlyCents: null,
        newMonthlyCents: m.monthlyCents,
        reason: m.payer === "CLIENT_DIRECT" ? "Vereinbart im Angebot. Der Kunde zahlt direkt an die Plattform." : "Vereinbart im Angebot. Abrechnung über die Agentur.",
        createdById: input.actorUserId,
        createdByLabel: input.actorLabel ?? null,
      },
    });
  }

  await logActivity(
    {
      type: "STATUS",
      title: `Auftrag ${number} angelegt`,
      body: plan.promisedOutcome,
      orderId: order.id,
      companyId: input.companyId,
      authorUserId: input.actorUserId,
      authorLabel: input.actorLabel ?? null,
      clientVisible: true,
    },
    tx,
  );
  await audit(
    {
      actorUserId: input.actorUserId,
      actorLabel: input.actorLabel ?? null,
      action: "order.created",
      entityType: "Order",
      entityId: order.id,
      summary: `Auftrag ${number} „${input.title}“ angelegt`,
      after: {
        items: plan.items.map((i) => ({ title: i.title, netCents: i.netCents, billing: i.billing, vorlage: i.templateName, fassung: i.templateVersionNo })),
        billables: plan.billables.map((b) => ({ title: b.title, netCents: b.netCents })),
      },
      companyId: input.companyId,
      orderId: order.id,
    },
    tx,
  );
  if (input.leadUserId && input.leadUserId !== input.actorUserId) {
    await notify({ userId: input.leadUserId, type: "ASSIGNMENT", title: `Neuer Auftrag ${number}: ${input.title}`, body: "Sie sind verantwortlich.", link: `/auftraege/${order.id}` }, tx);
  }
  await tx.company.updateMany({ where: { id: input.companyId, status: { in: ["PROSPECT", "FORMER"] } }, data: { status: "ACTIVE" } });
  return order;
}

/** Erzeugt Meilensteine, Liefergegenstände, Aufgaben, Seiten und Prüflisten einer Leistungsposition. */
export async function instantiateItemWork(
  tx: Tx,
  ctx: { orderId: string; orderItemId: string; item: PlannedItem; milestoneId: Map<string, string>; taskId: Map<string, string>; sourceChangeRequestId?: string | null },
): Promise<void> {
  const { item, orderId, orderItemId } = ctx;
  let order = 0;
  for (const m of item.milestones) {
    const created = await tx.milestone.create({
      data: { orderId, orderItemId, key: m.key, title: m.title, plannedDate: m.date, baselineDate: m.date, customerVisible: m.customerVisible, sortOrder: order++ },
    });
    ctx.milestoneId.set(`${item.ref}:${m.key}`, created.id);
  }
  order = await tx.deliverable.count({ where: { orderId } });
  let pageSort = await tx.sitePage.count({ where: { orderItemId } });
  let creativeSort = await tx.creative.count({ where: { orderItem: { orderId } } });
  for (const d of item.deliverables2) {
    const deliverable = await tx.deliverable.create({
      data: { orderId, orderItemId, key: d.key, title: d.title, kind: d.kind, sortOrder: order++, sourceChangeRequestId: ctx.sourceChangeRequestId ?? null },
    });
    if (d.kind === "PAGE") {
      await tx.sitePage.create({
        data: {
          orderItemId,
          deliverableId: deliverable.id,
          title: d.title,
          path: pageSort === 0 ? "/" : `/${slugify(d.title)}`,
          contentFields: item.definition.pageFields as unknown as object,
          sortOrder: pageSort++,
        },
      });
    }
    if (d.kind === "CREATIVE") {
      // Jedes verkaufte Motiv erscheint in der Creative-Pipeline und trägt eine kurze Kennung.
      creativeSort++;
      await tx.creative.create({ data: { orderItemId, deliverableId: deliverable.id, code: `M${creativeSort}`, title: d.title, sortOrder: creativeSort } });
    }
  }
  order = 0;
  for (const t of item.tasks) {
    const created = await tx.task.create({
      data: {
        orderId,
        orderItemId,
        milestoneId: t.milestoneKey ? (ctx.milestoneId.get(`${item.ref}:${t.milestoneKey}`) ?? null) : null,
        title: t.title,
        description: t.description,
        assigneeId: t.assigneeId,
        dueDate: t.dueDate,
        estimateMinutes: t.estimateMinutes,
        checklist: t.checklist.map((text, i) => ({ id: `c${i + 1}`, text, done: false })),
        templateKey: t.key,
        sourceType: "TEMPLATE",
        sourceId: item.templateVersionId,
        customerVisible: t.customerVisible,
        sortOrder: order++,
      },
    });
    ctx.taskId.set(`${item.ref}:${t.key}`, created.id);
  }
  for (const t of item.tasks) {
    for (const dep of t.dependsOn) {
      const a = ctx.taskId.get(`${item.ref}:${t.key}`);
      const b = ctx.taskId.get(`${item.ref}:${dep}`);
      if (a && b) await tx.taskDependency.create({ data: { taskId: a, dependsOnId: b } });
    }
  }
  for (const list of item.definition.checklists) {
    let i = 0;
    for (const entry of list.items) {
      await tx.checklistItem.create({ data: { orderItemId, listKey: list.key, key: entry.key, title: entry.title, sortOrder: i++ } });
    }
  }
}

export function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue").replace(/ß/g, "ss")
    .replace(/&/g, " und ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

/** Wandelt Angebotspositionen der bestätigten Auswahl in Planpositionen um. */
export function planItemsFromQuote(
  items: {
    id: string; serviceId: string | null; domain: ServiceDomain; title: string; description: string; quantityMilli: number; unit: string;
    unitPriceCents: number; discountBp: number; taxRateBp: number; costKind: CostKind; mediaPayer: MediaPayer | null; billing: BillingMode;
    termMonths: number | null; plannedMinutes: number | null; internalCostRateCents: number | null; expectedExternalCostCents: number | null;
    includedRevisions: number; deliverables: unknown; contractTerms: unknown;
  }[],
): PlanItemInput[] {
  return items.map((item) => ({
    ref: item.id,
    serviceId: item.serviceId,
    domain: item.domain,
    title: item.title,
    description: item.description,
    quantityMilli: item.quantityMilli,
    unit: item.unit,
    unitPriceCents: item.unitPriceCents,
    discountBp: item.discountBp,
    taxRateBp: item.taxRateBp,
    costKind: item.costKind,
    mediaPayer: item.mediaPayer,
    billing: item.billing,
    termMonths: item.termMonths,
    plannedMinutes: item.plannedMinutes,
    internalCostRateCents: item.internalCostRateCents,
    expectedExternalCostCents: item.expectedExternalCostCents,
    includedRevisions: item.includedRevisions,
    deliverables: parseDeliverables(item.deliverables),
    contractTerms: parseContractTerms(item.contractTerms),
    sourceQuoteItemId: item.id,
  }));
}

/**
 * Überführt ein angenommenes Angebot in einen Auftrag. Wiederholte Aufrufe liefern den
 * bereits angelegten Auftrag (je Angebotsversion entsteht genau ein Auftrag).
 */
export async function createOrderFromQuote(versionId: string, actor: { userId: string | null; label?: string | null }) {
  const existing = await db.order.findUnique({ where: { quoteVersionId: versionId } });
  if (existing) return { order: existing, created: false };
  try {
    return await db.$transaction(
      async (tx) => {
        const version = await tx.quoteVersion.findUnique({
          where: { id: versionId },
          include: { quote: true, items: { orderBy: { sortOrder: "asc" } } },
        });
        if (!version) throw new ActionError("Das Angebot wurde nicht gefunden.");
        if (version.status !== "ACCEPTED") throw new ActionError("Ein Auftrag entsteht erst aus einem angenommenen Angebot.");
        const selection = Array.isArray(version.acceptanceSelection) ? (version.acceptanceSelection as string[]) : version.items.filter((i) => i.selected).map((i) => i.id);
        const chosen = version.items.filter((i) => selection.includes(i.id));
        const holidays = new Set((await tx.holiday.findMany({ select: { date: true } })).map((h) => isoDay(h.date)));
        const acceptedDay = new Date(Date.UTC(version.acceptedAt!.getUTCFullYear(), version.acceptedAt!.getUTCMonth(), version.acceptedAt!.getUTCDate()));
        const earliest = addBusinessDays(acceptedDay, 2, holidays);
        const startDate = version.desiredStart && version.desiredStart > earliest ? version.desiredStart : earliest;
        const planInput: OrderPlanInput = {
          companyId: version.quote.companyId,
          startDate,
          leadUserId: version.quote.ownerId,
          items: planItemsFromQuote(chosen),
          paymentPlan: parsePaymentPlan(version.paymentPlan),
        };
        const plan = await buildOrderPlan(tx, planInput);
        const order = await persistOrderPlan(
          tx,
          {
            companyId: version.quote.companyId,
            title: version.quote.title,
            startDate,
            leadUserId: version.quote.ownerId,
            brandId: version.quote.brandId,
            quoteId: version.quoteId,
            quoteVersionId: version.id,
            paymentTermDays: version.paymentTermDays,
            actorUserId: actor.userId,
            actorLabel: actor.label ?? null,
            primaryContactId: version.acceptedByContactId ?? version.quote.contactId,
          },
          plan,
        );
        if (version.quote.leadId) {
          const wonStage = await tx.pipelineStage.findFirst({ where: { kind: "WON" }, orderBy: { sortOrder: "asc" } });
          await tx.lead.updateMany({
            where: { id: version.quote.leadId, status: "OPEN" },
            data: { status: "WON", closedAt: new Date(), nextStep: null, followUpAt: null, ...(wonStage ? { stageId: wonStage.id } : {}) },
          });
        }
        return { order, created: true };
      },
      { timeout: 30000, maxWait: 10000 },
    );
  } catch (error) {
    // Paralleler Aufruf hat den Auftrag bereits angelegt (eindeutige Angebotsversion).
    if ((error as { code?: string }).code === "P2002") {
      const order = await db.order.findUnique({ where: { quoteVersionId: versionId } });
      if (order) return { order, created: false };
    }
    throw error;
  }
}
