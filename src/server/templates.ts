import "server-only";
import { audit } from "@/lib/audit";
import { addBusinessDays, isoDay, nextBusinessDay, today } from "@/lib/dates";
import { db, type Db, type Tx } from "@/lib/db";
import { ActionError, ConflictError, assertVersion } from "@/lib/errors";
import { logActivity } from "@/server/activity";
import { composeMail, queueMail } from "@/server/mail";
import { parseClosingNotes } from "@/server/order-admin";
import { buildOrderPlan, parseContractTerms, type MergedQuestion, type MergedSection, type OrderPlan, type PlanItemInput } from "@/server/orders";
import {
  diffTemplates,
  makeKey,
  parseDeliverables,
  parseTemplate,
  templateIssues,
  type BriefingQuestion,
  type DiffGroup,
  type TaskDef,
  type TemplateDefinition,
  type TemplateIssue,
} from "@/server/template-types";
import type { Prisma, ServiceDomain } from "@/generated/prisma/client";

// Vorlagen für Arbeitsabläufe und E-Mails.
//
// Eine Arbeitsablauf-Vorlage hat Fassungen. Bearbeitet wird immer ein Entwurf (die nächste
// Fassung); wirksam wird er erst durch die bewusste Veröffentlichung. Neue Aufträge nehmen die
// zuletzt veröffentlichte Fassung und merken sie an jeder Leistungsposition. Bestehende
// Aufträge behalten ihre Fassung – einzelne neue Teile lassen sich gezielt übernehmen.

export interface TemplateActor {
  userId: string | null;
  label: string;
}

const text = (value: unknown, max = 2000): string => (typeof value === "string" ? value.replace(/\r\n?/g, "\n").trim().slice(0, max) : "");
const optional = (value: unknown, max = 2000): string | undefined => text(value, max) || undefined;
const list = (value: unknown): string[] => (Array.isArray(value) ? [...new Set(value.map((v) => text(v, 200)).filter(Boolean))] : []);
const int = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? Math.round(value) : undefined);
const some = <T,>(rows: T[]): T[] | undefined => (rows.length ? rows : undefined);

/** Bringt eine Definition in die gespeicherte Form: feste Feldfolge, leere Angaben entfallen. */
export function normalizeTemplate(raw: unknown): TemplateDefinition {
  const def = parseTemplate(raw);
  return {
    briefing: def.briefing.map((s) => ({
      key: text(s.key, 60),
      title: text(s.title, 160),
      ...(optional(s.description) ? { description: optional(s.description) } : {}),
      questions: (Array.isArray(s.questions) ? s.questions : []).map((q): BriefingQuestion => {
        const choice = q.type === "select" || q.type === "multiselect";
        const dependsKey = text(q.dependsOn?.key, 60);
        return {
          key: text(q.key, 60),
          ...(optional(q.factKey, 60) ? { factKey: optional(q.factKey, 60) } : {}),
          label: text(q.label, 300),
          ...(optional(q.help, 600) ? { help: optional(q.help, 600) } : {}),
          ...(optional(q.example, 300) ? { example: optional(q.example, 300) } : {}),
          type: q.type,
          ...(choice ? { options: list(q.options) } : {}),
          required: !!q.required,
          ...(dependsKey ? { dependsOn: { key: dependsKey, equals: list(q.dependsOn?.equals) } } : {}),
        };
      }),
    })),
    materials: def.materials.map((m) => ({
      key: text(m.key, 60),
      title: text(m.title, 200),
      ...(optional(m.description, 600) ? { description: optional(m.description, 600) } : {}),
      required: !!m.required,
      ...(optional(m.milestoneKey, 60) ? { milestoneKey: optional(m.milestoneKey, 60) } : {}),
      ...(optional(m.factKey, 60) ? { factKey: optional(m.factKey, 60) } : {}),
      ...(int(m.neededOffsetDays) !== undefined ? { neededOffsetDays: int(m.neededOffsetDays) } : {}),
    })),
    access: def.access.map((a) => ({ kind: text(a.kind, 40), label: text(a.label, 200), required: !!a.required })),
    milestones: def.milestones.map((m) => ({ key: text(m.key, 60), title: text(m.title, 200), offsetDays: int(m.offsetDays) ?? 0, customerVisible: !!m.customerVisible })),
    tasks: def.tasks.map((t): TaskDef => ({
      key: text(t.key, 60),
      title: text(t.title, 200),
      ...(optional(t.description) ? { description: optional(t.description) } : {}),
      role: t.role === "LEAD" ? "LEAD" : "UNASSIGNED",
      offsetDays: int(t.offsetDays) ?? 0,
      ...(int(t.estimateMinutes) !== undefined ? { estimateMinutes: int(t.estimateMinutes) } : {}),
      ...(optional(t.milestoneKey, 60) ? { milestoneKey: optional(t.milestoneKey, 60) } : {}),
      ...(some(list(t.dependsOn)) ? { dependsOn: list(t.dependsOn) } : {}),
      ...(some(list(t.blockedByMaterial)) ? { blockedByMaterial: list(t.blockedByMaterial) } : {}),
      ...(some(list(t.blockedByAccess)) ? { blockedByAccess: list(t.blockedByAccess) } : {}),
      ...(t.needsBriefing ? { needsBriefing: true } : {}),
      ...(some(list(t.checklist)) ? { checklist: list(t.checklist) } : {}),
      ...(t.customerVisible ? { customerVisible: true } : {}),
    })),
    checklists: def.checklists.map((c) => ({
      key: text(c.key, 60),
      title: text(c.title, 200),
      items: (Array.isArray(c.items) ? c.items : []).map((i) => ({ key: text(i.key, 60), title: text(i.title, 300) })),
    })),
    // Wiederkehrende Aufgaben und Seitenfelder pflegt der Editor nicht – sie bleiben unverändert.
    recurringTasks: def.recurringTasks,
    pageFields: def.pageFields,
    approval: {
      reminderDays: int(def.approval.reminderDays) ?? 2,
      note: text(def.approval.note, 1200),
      ...(int(def.approval.includedRevisions) !== undefined ? { includedRevisions: int(def.approval.includedRevisions) } : {}),
      ...(def.approval.approver === "PRIMARY" ? { approver: "PRIMARY" as const } : {}),
    },
    portalIntro: text(def.portalIntro, 1200),
  };
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

async function lockTemplate(tx: Tx, templateId: string) {
  await tx.$queryRaw`SELECT "id" FROM "WorkflowTemplate" WHERE "id" = ${templateId} FOR UPDATE`;
  const template = await tx.workflowTemplate.findUnique({ where: { id: templateId }, include: { versions: { orderBy: { versionNo: "desc" } } } });
  if (!template) throw new ActionError("Die Vorlage wurde nicht gefunden.");
  return template;
}

const latestPublished = <T extends { status: string }>(versions: T[]): T | null => versions.find((v) => v.status === "PUBLISHED") ?? null;
const openDraft = <T extends { status: string }>(versions: T[]): T | null => versions.find((v) => v.status === "DRAFT") ?? null;

// ── Übersicht ────────────────────────────────────────────────────────────────

export interface TemplateRow {
  id: string;
  name: string;
  domain: ServiceDomain;
  description: string;
  archived: boolean;
  services: string[];
  published: { versionNo: number; at: Date | null; note: string | null } | null;
  draft: { versionNo: number; at: Date; issues: number } | null;
  /** Aufträge je Fassung (nur Aufträge, die der Benutzer sehen darf). */
  orders: { versionNo: number; count: number; running: number }[];
}

export async function listTemplates(scope: Prisma.OrderWhereInput): Promise<TemplateRow[]> {
  const [templates, items] = await Promise.all([
    db.workflowTemplate.findMany({
      orderBy: [{ archivedAt: { sort: "asc", nulls: "first" } }, { name: "asc" }],
      include: { versions: { orderBy: { versionNo: "desc" } }, services: { where: { archivedAt: null }, select: { name: true }, orderBy: { sortOrder: "asc" } } },
    }),
    db.orderItem.findMany({
      where: { templateVersionId: { not: null }, status: { not: "CANCELLED" }, order: scope },
      select: { orderId: true, templateVersionId: true, order: { select: { status: true } } },
    }),
  ]);
  return templates.map((t) => {
    const published = latestPublished(t.versions);
    const draft = openDraft(t.versions);
    const orders = t.versions
      .map((v) => {
        const mine = items.filter((i) => i.templateVersionId === v.id);
        const running = mine.filter((i) => ["PREPARING", "ACTIVE", "PAUSED"].includes(i.order.status));
        return { versionNo: v.versionNo, count: new Set(mine.map((i) => i.orderId)).size, running: new Set(running.map((i) => i.orderId)).size };
      })
      .filter((o) => o.count > 0);
    return {
      id: t.id,
      name: t.name,
      domain: t.domain,
      description: t.description,
      archived: !!t.archivedAt,
      services: t.services.map((s) => s.name),
      published: published ? { versionNo: published.versionNo, at: published.publishedAt, note: published.changeNote } : null,
      draft: draft ? { versionNo: draft.versionNo, at: draft.updatedAt, issues: templateIssues(parseTemplate(draft.definition)).length } : null,
      orders,
    };
  });
}

export interface TemplateState {
  template: { id: string; key: string; name: string; domain: ServiceDomain; description: string; archivedAt: Date | null };
  services: { id: string; name: string; includedRevisions: number; costKind: string }[];
  published: { id: string; versionNo: number; at: Date | null; note: string | null; definition: TemplateDefinition } | null;
  draft: { id: string; versionNo: number; lockVersion: number; updatedAt: Date; definition: TemplateDefinition; issues: TemplateIssue[]; diff: DiffGroup[] } | null;
  /** Stand, an dem gearbeitet wird: Entwurf, sonst die veröffentlichte Fassung. */
  working: TemplateDefinition;
  versions: { id: string; versionNo: number; status: string; note: string | null; publishedAt: Date | null; publishedBy: string | null }[];
}

export async function loadTemplateState(templateId: string, client: Db = db): Promise<TemplateState | null> {
  const template = await client.workflowTemplate.findUnique({
    where: { id: templateId },
    include: { versions: { orderBy: { versionNo: "desc" } }, services: { where: { archivedAt: null }, select: { id: true, name: true, includedRevisions: true, costKind: true }, orderBy: { sortOrder: "asc" } } },
  });
  if (!template) return null;
  const published = latestPublished(template.versions);
  const draft = openDraft(template.versions);
  const publishedDef = published ? normalizeTemplate(published.definition) : null;
  const draftDef = draft ? normalizeTemplate(draft.definition) : null;
  const userIds = [...new Set(template.versions.map((v) => v.publishedById).filter((id): id is string => !!id))];
  const users = userIds.length ? await client.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } }) : [];
  const nameOf = new Map(users.map((u) => [u.id, u.name]));
  return {
    template: { id: template.id, key: template.key, name: template.name, domain: template.domain, description: template.description, archivedAt: template.archivedAt },
    services: template.services,
    published: published && publishedDef ? { id: published.id, versionNo: published.versionNo, at: published.publishedAt, note: published.changeNote, definition: publishedDef } : null,
    draft:
      draft && draftDef
        ? { id: draft.id, versionNo: draft.versionNo, lockVersion: draft.lockVersion, updatedAt: draft.updatedAt, definition: draftDef, issues: templateIssues(draftDef), diff: diffTemplates(publishedDef ?? normalizeTemplate(null), draftDef) }
        : null,
    working: draftDef ?? publishedDef ?? normalizeTemplate(null),
    versions: template.versions.map((v) => ({ id: v.id, versionNo: v.versionNo, status: v.status, note: v.changeNote, publishedAt: v.publishedAt, publishedBy: v.publishedById ? (nameOf.get(v.publishedById) ?? null) : null })),
  };
}

// ── Entwurf ──────────────────────────────────────────────────────────────────

export interface SaveDraftResult {
  /** false: Der Stand entspricht der veröffentlichten Fassung – es gibt keinen Entwurf. */
  draft: boolean;
  versionNo: number | null;
  lockVersion: number | null;
  issues: TemplateIssue[];
}

async function writeDraft(tx: Tx, templateId: string, raw: unknown, expectedVersion: number | null | undefined, actor: TemplateActor): Promise<SaveDraftResult> {
  const template = await lockTemplate(tx, templateId);
  if (template.archivedAt) throw new ActionError("Diese Vorlage ist archiviert und lässt sich nicht mehr bearbeiten.");
  const definition = normalizeTemplate(raw);
  const published = latestPublished(template.versions);
  const draft = openDraft(template.versions);
  if (draft) assertVersion(draft.lockVersion, expectedVersion);
  else if (expectedVersion !== undefined && expectedVersion !== null) throw new ConflictError("Der Entwurf wurde inzwischen veröffentlicht oder verworfen. Bitte laden Sie die Seite neu.");
  if (published && same(normalizeTemplate(published.definition), definition)) {
    if (draft) await tx.workflowTemplateVersion.delete({ where: { id: draft.id } });
    return { draft: false, versionNo: null, lockVersion: null, issues: [] };
  }
  const issues = templateIssues(definition);
  if (draft) {
    if (same(normalizeTemplate(draft.definition), definition)) return { draft: true, versionNo: draft.versionNo, lockVersion: draft.lockVersion, issues };
    const updated = await tx.workflowTemplateVersion.update({ where: { id: draft.id }, data: { definition: definition as unknown as object, lockVersion: { increment: 1 } } });
    return { draft: true, versionNo: updated.versionNo, lockVersion: updated.lockVersion, issues };
  }
  const versionNo = (template.versions[0]?.versionNo ?? 0) + 1;
  const created = await tx.workflowTemplateVersion.create({ data: { templateId, versionNo, status: "DRAFT", definition: definition as unknown as object, createdById: actor.userId } });
  await audit(
    { actorUserId: actor.userId, actorLabel: actor.label, action: "template.draft_created", entityType: "WorkflowTemplate", entityId: templateId, summary: `Entwurf für Fassung ${versionNo} der Vorlage „${template.name}“ begonnen` },
    tx,
  );
  return { draft: true, versionNo: created.versionNo, lockVersion: created.lockVersion, issues };
}

/**
 * Speichert den Stand als Entwurf der nächsten Fassung. Ein Entwurf darf Fehler enthalten
 * (sie kommen mit Fundstelle zurück); an Aufträgen und der veröffentlichten Fassung ändert er nichts.
 */
export async function saveTemplateDraft(input: { templateId: string; definition: unknown; expectedVersion?: number | null }, actor: TemplateActor): Promise<SaveDraftResult> {
  return db.$transaction((tx) => writeDraft(tx, input.templateId, input.definition, input.expectedVersion, actor));
}

export async function discardTemplateDraft(templateId: string, actor: TemplateActor): Promise<{ discarded: boolean }> {
  return db.$transaction(async (tx) => {
    const template = await lockTemplate(tx, templateId);
    const draft = openDraft(template.versions);
    if (!draft) return { discarded: false };
    await tx.workflowTemplateVersion.delete({ where: { id: draft.id } });
    await audit(
      { actorUserId: actor.userId, actorLabel: actor.label, action: "template.draft_discarded", entityType: "WorkflowTemplate", entityId: templateId, summary: `Entwurf für Fassung ${draft.versionNo} der Vorlage „${template.name}“ verworfen` },
      tx,
    );
    return { discarded: true };
  });
}

/**
 * Veröffentlicht den Entwurf als neue Fassung. Ab jetzt nehmen neue Aufträge diese Fassung;
 * bestehende Aufträge behalten ihre. Nennt die Vorlage eine Zahl enthaltener Korrekturrunden,
 * wird sie zur Vorgabe der verknüpften Leistungen (neue Angebote und Aufträge).
 */
export async function publishTemplateDraft(input: { templateId: string; changeNote: string; expectedVersion?: number | null }, actor: TemplateActor) {
  const changeNote = input.changeNote.trim();
  if (!changeNote) throw new ActionError("Bitte halten Sie kurz fest, was sich ändert.", { changeNote: "Änderungsvermerk fehlt." });
  return db.$transaction(async (tx) => {
    const template = await lockTemplate(tx, input.templateId);
    const draft = openDraft(template.versions);
    if (!draft) throw new ActionError("Es gibt keinen Entwurf, der veröffentlicht werden könnte.");
    assertVersion(draft.lockVersion, input.expectedVersion);
    const definition = normalizeTemplate(draft.definition);
    const issues = templateIssues(definition);
    if (issues.length) throw new ActionError(`Der Entwurf enthält noch ${issues.length === 1 ? "einen Fehler" : `${issues.length} Fehler`}. Bitte zuerst im Editor beheben: ${issues[0].message}`);
    const published = latestPublished(template.versions);
    const diff = diffTemplates(published ? normalizeTemplate(published.definition) : normalizeTemplate(null), definition);
    if (published && diff.length === 0) throw new ActionError("Der Entwurf unterscheidet sich nicht von der veröffentlichten Fassung.");
    await tx.workflowTemplateVersion.updateMany({ where: { templateId: template.id, status: "PUBLISHED" }, data: { status: "ARCHIVED" } });
    await tx.workflowTemplateVersion.update({
      where: { id: draft.id },
      data: { status: "PUBLISHED", definition: definition as unknown as object, changeNote, publishedAt: new Date(), publishedById: actor.userId, lockVersion: { increment: 1 } },
    });
    const services: string[] = [];
    const revisions = definition.approval.includedRevisions;
    if (typeof revisions === "number") {
      const linked = await tx.service.findMany({ where: { templateId: template.id, archivedAt: null, costKind: "FEE", includedRevisions: { not: revisions } } });
      for (const service of linked) {
        await tx.service.update({ where: { id: service.id }, data: { includedRevisions: revisions, lockVersion: { increment: 1 } } });
        await audit(
          {
            actorUserId: actor.userId,
            actorLabel: actor.label,
            action: "service.updated",
            entityType: "Service",
            entityId: service.id,
            summary: `Leistung „${service.name}“ geändert (Korrekturrunden aus Vorlage „${template.name}“, Fassung ${draft.versionNo})`,
            before: { includedRevisions: service.includedRevisions },
            after: { includedRevisions: revisions },
          },
          tx,
        );
        services.push(service.name);
      }
    }
    await audit(
      {
        actorUserId: actor.userId,
        actorLabel: actor.label,
        action: "template.published",
        entityType: "WorkflowTemplate",
        entityId: template.id,
        summary: `Vorlage „${template.name}“: Fassung ${draft.versionNo} veröffentlicht – ${changeNote}`,
        before: { fassung: published?.versionNo ?? null },
        after: { fassung: draft.versionNo, aenderungen: diff.map((g) => ({ bereich: g.label, neu: g.added.map((e) => e.title), entfaellt: g.removed.map((e) => e.title), geaendert: g.changed.map((e) => e.title) })) },
      },
      tx,
    );
    return { versionNo: draft.versionNo, versionId: draft.id, services };
  });
}

/** Legt eine neue, leere Vorlage mit einem ersten Entwurf an. Zugeordnet wird sie im Leistungskatalog. */
export async function createTemplate(input: { name: string; domain: ServiceDomain; description?: string }, actor: TemplateActor) {
  const name = input.name.trim();
  if (!name) throw new ActionError("Bitte geben Sie der Vorlage einen Namen.", { name: "Name fehlt." });
  return db.$transaction(async (tx) => {
    const twin = await tx.workflowTemplate.findFirst({ where: { name: { equals: name, mode: "insensitive" } }, select: { id: true } });
    if (twin) throw new ActionError("Eine Vorlage mit diesem Namen gibt es bereits.", { name: "Name ist vergeben." });
    const keys = await tx.workflowTemplate.findMany({ select: { key: true } });
    const template = await tx.workflowTemplate.create({ data: { key: makeKey(name, keys.map((k) => k.key)).replace(/_/g, "-"), name, domain: input.domain, description: (input.description ?? "").trim() } });
    await tx.workflowTemplateVersion.create({ data: { templateId: template.id, versionNo: 1, status: "DRAFT", definition: normalizeTemplate(null) as unknown as object, createdById: actor.userId } });
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "template.created", entityType: "WorkflowTemplate", entityId: template.id, summary: `Vorlage „${name}“ angelegt` }, tx);
    return template;
  });
}

// ── Testen: Was würde ein neuer Auftrag erzeugen? ────────────────────────────

export interface TemplateTest {
  plan: OrderPlan;
  service: { id: string; name: string };
  version: { versionNo: number; draft: boolean };
  start: Date;
}

/** Plan eines neuen Auftrags mit dem Entwurf (sonst der veröffentlichten Fassung). Speichert nichts. */
export async function testTemplate(input: { templateId: string; serviceId?: string | null; startDate?: Date | null }, client: Db = db): Promise<TemplateTest | null> {
  const template = await client.workflowTemplate.findUnique({
    where: { id: input.templateId },
    include: { versions: { orderBy: { versionNo: "desc" } }, services: { where: { archivedAt: null }, orderBy: { sortOrder: "asc" } } },
  });
  if (!template) return null;
  const version = openDraft(template.versions) ?? latestPublished(template.versions);
  const service = template.services.find((s) => s.id === input.serviceId) ?? template.services[0];
  if (!version || !service) return null;
  const start = input.startDate ?? today();
  const item: PlanItemInput = {
    ref: "test",
    serviceId: service.id,
    domain: service.domain,
    title: service.name,
    description: service.description,
    quantityMilli: service.defaultQuantityMilli,
    unit: service.unit,
    // Preise spielen für die Vorschau der Vorlage keine Rolle und werden nicht gezeigt.
    unitPriceCents: 0,
    discountBp: 0,
    taxRateBp: service.taxRateBp,
    costKind: service.costKind,
    mediaPayer: service.mediaPayer,
    billing: service.billing,
    termMonths: service.defaultTermMonths,
    plannedMinutes: service.plannedMinutes,
    internalCostRateCents: null,
    expectedExternalCostCents: null,
    includedRevisions: parseTemplate(version.definition).approval.includedRevisions ?? service.includedRevisions,
    deliverables: parseDeliverables(service.deliverables),
    contractTerms: parseContractTerms(service.contractTerms),
  };
  const plan = await buildOrderPlan(client, { companyId: "vorschau-ohne-kunde", startDate: start, leadUserId: null, items: [item], paymentPlan: [], previewVersionIds: [version.id] });
  return { plan, service: { id: service.id, name: service.name }, version: { versionNo: version.versionNo, draft: version.status === "DRAFT" }, start };
}

// ── Gezielte Übernahme auf einen bestehenden Auftrag ─────────────────────────

export type TransferKind = "question" | "material" | "milestone" | "task" | "checklist";
export interface TransferPiece {
  /** Eindeutig je Vorschau, z. B. "task:seo_check". */
  id: string;
  kind: TransferKind;
  key: string;
  title: string;
  note?: string;
}
export interface TransferPreview {
  orderItemId: string;
  orderId: string;
  orderNumber: string;
  orderTitle: string;
  orderStatus: string;
  companyName: string;
  itemTitle: string;
  fromVersionNo: number;
  toVersionNo: number;
  toVersionId: string;
  pieces: TransferPiece[];
  /** Was die neue Fassung an Vorhandenem ändert oder streicht – bleibt im Auftrag, wie es ist. */
  untouched: { changed: string[]; removed: string[] };
  briefingStatus: string | null;
}

const RUNNING = ["PREPARING", "ACTIVE", "PAUSED"] as const;

function briefingRef(sections: MergedSection[], item: { title: string; sourceQuoteItemId: string | null; id: string }, oldKeys: Set<string>): string {
  for (const section of sections) {
    for (const q of section.questions) {
      const dot = q.key.indexOf(".");
      if (dot > 0 && oldKeys.has(q.key.slice(dot + 1)) && q.sources.includes(item.title)) return q.key.slice(0, dot);
    }
  }
  return item.sourceQuoteItemId ?? `p${item.id.slice(-8)}`;
}

async function loadTransfer(client: Db, orderItemId: string) {
  const item = await client.orderItem.findUnique({
    where: { id: orderItemId },
    include: {
      order: { include: { company: { select: { name: true } }, briefings: { orderBy: { createdAt: "asc" }, take: 1 } } },
      templateVersion: { include: { template: { include: { versions: { where: { status: "PUBLISHED" }, orderBy: { versionNo: "desc" }, take: 1 } } } } },
      tasks: { select: { id: true, templateKey: true } },
      milestones: { select: { id: true, key: true } },
      checklistItems: { select: { listKey: true, key: true } },
    },
  });
  if (!item || !item.templateVersion) return null;
  const target = item.templateVersion.template.versions[0];
  if (!target) return null;
  const materials = await client.materialRequest.findMany({ where: { orderId: item.orderId }, select: { id: true, key: true, factKey: true, orderItemId: true } });
  return { item, target, materials };
}

function computeTransfer(loaded: NonNullable<Awaited<ReturnType<typeof loadTransfer>>>) {
  const { item, target, materials } = loaded;
  const from = normalizeTemplate(item.templateVersion!.definition);
  const to = normalizeTemplate(target.definition);
  const briefing = item.order.briefings[0] ?? null;
  const sections = briefing ? (((briefing.definition as { sections?: MergedSection[] } | null)?.sections ?? []) as MergedSection[]) : [];
  const oldQuestionKeys = new Set(from.briefing.flatMap((s) => s.questions.map((q) => q.key)));
  const ref = briefingRef(sections, item, oldQuestionKeys);
  const presentKeys = new Set(sections.flatMap((s) => s.questions.map((q) => q.key)));
  const presentFacts = new Set(sections.flatMap((s) => s.questions.map((q) => q.factKey).filter((k): k is string => !!k)));
  const pieces: TransferPiece[] = [];
  const submitted = briefing && (briefing.status === "SUBMITTED" || briefing.status === "REVIEWED");
  for (const section of to.briefing) {
    for (const q of section.questions) {
      if (oldQuestionKeys.has(q.key) || presentKeys.has(`${ref}.${q.key}`) || (q.factKey && presentFacts.has(q.factKey))) continue;
      pieces.push({
        id: `question:${q.key}`,
        kind: "question",
        key: q.key,
        title: q.label,
        note: `Abschnitt „${section.title}“${q.required ? " · Pflichtfrage" : ""}${submitted ? " · Das Briefing ist bereits abgesendet; die Frage bleibt offen, bis der Kunde sie beantwortet." : ""}`,
      });
    }
  }
  const oldMaterial = new Set(from.materials.map((m) => m.key));
  for (const m of to.materials) {
    const exists = materials.some((x) => (x.orderItemId === item.id && x.key === m.key) || (!!m.factKey && x.factKey === m.factKey));
    if (!oldMaterial.has(m.key) && !exists) pieces.push({ id: `material:${m.key}`, kind: "material", key: m.key, title: m.title, note: m.required ? "Pflichtmaterial" : "Freiwillig" });
  }
  const oldMilestones = new Set(from.milestones.map((m) => m.key));
  for (const m of to.milestones) {
    if (!oldMilestones.has(m.key) && !item.milestones.some((x) => x.key === m.key)) pieces.push({ id: `milestone:${m.key}`, kind: "milestone", key: m.key, title: m.title });
  }
  const oldTasks = new Set(from.tasks.map((t) => t.key));
  for (const t of to.tasks) {
    if (!oldTasks.has(t.key) && !item.tasks.some((x) => x.templateKey === t.key)) {
      pieces.push({ id: `task:${t.key}`, kind: "task", key: t.key, title: t.title, note: t.estimateMinutes ? `Zeitansatz ${(t.estimateMinutes / 60).toLocaleString("de-DE", { maximumFractionDigits: 2 })} Std.` : undefined });
    }
  }
  const oldChecks = new Set(from.checklists.flatMap((l) => l.items.map((i) => `${l.key}/${i.key}`)));
  for (const l of to.checklists) {
    for (const i of l.items) {
      const id = `${l.key}/${i.key}`;
      if (!oldChecks.has(id) && !item.checklistItems.some((x) => x.listKey === l.key && x.key === i.key)) pieces.push({ id: `checklist:${id}`, kind: "checklist", key: id, title: i.title, note: l.title });
    }
  }
  const diff = diffTemplates(from, to);
  const names = (pick: (g: DiffGroup) => { key: string; title: string }[]) => diff.flatMap((g) => pick(g).filter((e) => e.key !== "#reihenfolge").map((e) => `${g.label}: ${e.title}`));
  return { from, to, ref, briefing, sections, pieces, untouched: { changed: names((g) => g.changed), removed: names((g) => g.removed) } };
}

/** Was die veröffentlichte Fassung für diese Leistungsposition neu mitbrächte. Ändert nichts. */
export async function transferPreview(client: Db, orderItemId: string): Promise<TransferPreview | null> {
  const loaded = await loadTransfer(client, orderItemId);
  if (!loaded) return null;
  const { item, target } = loaded;
  const computed = computeTransfer(loaded);
  return {
    orderItemId: item.id,
    orderId: item.orderId,
    orderNumber: item.order.number,
    orderTitle: item.order.title,
    orderStatus: item.order.status,
    companyName: item.order.company.name,
    itemTitle: item.title,
    fromVersionNo: item.templateVersion!.versionNo,
    toVersionNo: target.versionNo,
    toVersionId: target.id,
    pieces: computed.pieces,
    untouched: computed.untouched,
    briefingStatus: computed.briefing?.status ?? null,
  };
}

/** Laufende Aufträge, die noch mit einer älteren Fassung der Vorlage arbeiten. */
export async function transferCandidates(templateId: string, scope: Prisma.OrderWhereInput): Promise<TransferPreview[]> {
  const published = await db.workflowTemplateVersion.findFirst({ where: { templateId, status: "PUBLISHED" }, orderBy: { versionNo: "desc" }, select: { id: true } });
  if (!published) return [];
  const items = await db.orderItem.findMany({
    where: { templateVersion: { is: { templateId } }, templateVersionId: { not: published.id }, status: { not: "CANCELLED" }, order: { AND: [{ status: { in: [...RUNNING] } }, scope] } },
    select: { id: true },
    orderBy: [{ order: { number: "asc" } }, { sortOrder: "asc" }],
    take: 100,
  });
  const previews = await Promise.all(items.map((i) => transferPreview(db, i.id)));
  return previews.filter((p): p is TransferPreview => !!p);
}

/**
 * Übernimmt ausgewählte neue Teile der veröffentlichten Fassung in einen laufenden Auftrag.
 * Es wird nur ergänzt: Vorhandene Aufgaben, Antworten, Material und Prüfpunkte bleiben
 * unberührt. Wiederholte Aufrufe legen nichts doppelt an.
 */
export async function applyTransfer(input: { orderItemId: string; pick: string[] }, actor: TemplateActor) {
  return db.$transaction(
    async (tx) => {
      const loaded = await loadTransfer(tx, input.orderItemId);
      if (!loaded) throw new ActionError("Für diese Leistung gibt es keine veröffentlichte Vorlage, aus der sich etwas übernehmen ließe.");
      const { item, target } = loaded;
      if (!(RUNNING as readonly string[]).includes(item.order.status)) throw new ActionError("Übernommen wird nur in laufende Aufträge.");
      await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${item.orderId} FOR UPDATE`;
      const { to, ref, briefing, sections, pieces } = computeTransfer(loaded);
      const chosen = pieces.filter((p) => input.pick.includes(p.id));
      if (chosen.length === 0) return { applied: 0, orderId: item.orderId, orderNumber: item.order.number, titles: [] as string[] };
      const has = (kind: TransferKind, key: string) => chosen.some((p) => p.kind === kind && p.key === key);
      const holidays = new Set((await tx.holiday.findMany({ select: { date: true } })).map((h) => isoDay(h.date)));
      const base = nextBusinessDay(item.startDate ?? item.order.startDate ?? today(), holidays);
      const earliest = nextBusinessDay(today(), holidays);
      const dateFor = (offsetDays: number) => {
        const date = addBusinessDays(base, offsetDays, holidays);
        return date < earliest ? earliest : date;
      };

      // Meilensteine
      const milestoneId = new Map(item.milestones.filter((m) => m.key).map((m) => [m.key!, m.id]));
      let mSort = await tx.milestone.count({ where: { orderId: item.orderId } });
      for (const m of to.milestones.filter((x) => has("milestone", x.key))) {
        const date = dateFor(m.offsetDays);
        const created = await tx.milestone.create({ data: { orderId: item.orderId, orderItemId: item.id, key: m.key, title: m.title, plannedDate: date, baselineDate: date, customerVisible: m.customerVisible, sortOrder: mSort++ } });
        milestoneId.set(m.key, created.id);
      }

      // Material
      const materialId = new Map<string, string>();
      for (const x of loaded.materials) if (x.key && x.orderItemId === item.id) materialId.set(x.key, x.id);
      let matSort = loaded.materials.length;
      for (const m of to.materials.filter((x) => has("material", x.key))) {
        const mid = m.milestoneKey ? (milestoneId.get(m.milestoneKey) ?? null) : null;
        const created = await tx.materialRequest.create({
          data: { orderId: item.orderId, orderItemId: item.id, milestoneId: mid, key: m.key, factKey: m.factKey ?? null, title: m.title, description: m.description ?? "", required: m.required, neededBy: m.neededOffsetDays !== undefined ? dateFor(m.neededOffsetDays) : null, sortOrder: matSort++ },
        });
        materialId.set(m.key, created.id);
        if (m.required && mid) await tx.blocker.create({ data: { orderId: item.orderId, milestoneId: mid, materialRequestId: created.id } });
      }
      for (const m of to.materials) {
        if (materialId.has(m.key) || !m.factKey) continue;
        const shared = loaded.materials.find((x) => x.factKey === m.factKey);
        if (shared) materialId.set(m.key, shared.id);
      }

      // Briefingfragen
      const questionPicks = to.briefing.flatMap((s) => s.questions.filter((q) => has("question", q.key)).map((q) => ({ section: s, q })));
      let briefingId = briefing?.id ?? null;
      if (questionPicks.length) {
        const next: MergedSection[] = sections.map((s) => ({ ...s, questions: [...s.questions] }));
        for (const { section, q } of questionPicks) {
          const merged: MergedQuestion = { ...q, key: `${ref}.${q.key}`, sources: [item.title] };
          if (q.dependsOn) merged.dependsOn = { key: `${ref}.${q.dependsOn.key}`, equals: q.dependsOn.equals };
          let home = next.find((s) => s.key === `${ref}.${section.key}`);
          if (!home) {
            home = { key: `${ref}.${section.key}`, title: section.title, description: section.description, questions: [] };
            next.push(home);
          }
          home.questions.push(merged);
        }
        if (briefing) await tx.briefing.update({ where: { id: briefing.id }, data: { definition: { sections: next } as unknown as object, lockVersion: { increment: 1 } } });
        else briefingId = (await tx.briefing.create({ data: { orderId: item.orderId, title: "Briefing", status: "DRAFT", definition: { sections: next } as unknown as object } })).id;
      }

      // Aufgaben mit Vorgängern und Wartegründen
      const taskId = new Map(item.tasks.filter((t) => t.templateKey).map((t) => [t.templateKey!, t.id]));
      const newTasks = to.tasks.filter((x) => has("task", x.key));
      let tSort = await tx.task.count({ where: { orderId: item.orderId } });
      for (const t of newTasks) {
        const created = await tx.task.create({
          data: {
            orderId: item.orderId,
            orderItemId: item.id,
            milestoneId: t.milestoneKey ? (milestoneId.get(t.milestoneKey) ?? null) : null,
            title: t.title,
            description: t.description ?? "",
            assigneeId: t.role === "LEAD" ? item.order.leadUserId : null,
            dueDate: dateFor(t.offsetDays),
            estimateMinutes: t.estimateMinutes ?? null,
            checklist: (t.checklist ?? []).map((entry, i) => ({ id: `c${i + 1}`, text: entry, done: false })),
            templateKey: t.key,
            sourceType: "TEMPLATE",
            sourceId: target.id,
            customerVisible: !!t.customerVisible,
            sortOrder: tSort++,
            createdById: actor.userId,
          },
        });
        taskId.set(t.key, created.id);
      }
      const briefingOpen = briefing ? briefing.status !== "SUBMITTED" && briefing.status !== "REVIEWED" : !!briefingId;
      for (const t of newTasks) {
        const tid = taskId.get(t.key)!;
        for (const dep of t.dependsOn ?? []) {
          const other = taskId.get(dep);
          if (other) await tx.taskDependency.create({ data: { taskId: tid, dependsOnId: other } });
        }
        for (const mk of t.blockedByMaterial ?? []) {
          const mid = materialId.get(mk);
          if (mid) await tx.blocker.create({ data: { orderId: item.orderId, taskId: tid, materialRequestId: mid } });
        }
        for (const kind of t.blockedByAccess ?? []) {
          const grant = await tx.accessGrant.findFirst({ where: { orderId: item.orderId, kind: kind as never } });
          if (grant) await tx.blocker.create({ data: { orderId: item.orderId, taskId: tid, orderItemId: item.id, accessGrantId: grant.id, resolvedAt: grant.status === "ACTIVE" ? new Date() : null } });
        }
        if (t.needsBriefing && briefingId && briefingOpen) await tx.blocker.create({ data: { orderId: item.orderId, taskId: tid, briefingId } });
      }

      // Prüfpunkte
      for (const l of to.checklists) {
        let sort = await tx.checklistItem.count({ where: { orderItemId: item.id, listKey: l.key } });
        for (const entry of l.items.filter((i) => has("checklist", `${l.key}/${i.key}`))) {
          await tx.checklistItem.create({ data: { orderItemId: item.id, listKey: l.key, key: entry.key, title: entry.title, sortOrder: sort++ } });
        }
      }

      const titles = chosen.map((p) => p.title);
      const summary = `Aus Vorlage „${item.templateVersion!.template.name}“ (Fassung ${target.versionNo}) übernommen: ${titles.slice(0, 4).join(", ")}${titles.length > 4 ? ` und ${titles.length - 4} weitere` : ""}`;
      await logActivity({ type: "SYSTEM", title: summary, body: `Leistung „${item.title}“. Vorhandene Aufgaben, Antworten und Material wurden nicht verändert.`, orderId: item.orderId, companyId: item.order.companyId, authorUserId: actor.userId, authorLabel: actor.label }, tx);
      await audit(
        {
          actorUserId: actor.userId,
          actorLabel: actor.label,
          action: "template.transferred",
          entityType: "OrderItem",
          entityId: item.id,
          summary,
          after: { fassung: target.versionNo, teile: chosen.map((p) => ({ art: p.kind, kennung: p.key, titel: p.title })) },
          companyId: item.order.companyId,
          orderId: item.orderId,
        },
        tx,
      );
      return { applied: chosen.length, orderId: item.orderId, orderNumber: item.order.number, titles };
    },
    { timeout: 30000, maxWait: 10000 },
  );
}

// ── Verbesserungsvorschläge ──────────────────────────────────────────────────

export interface TemplateSuggestion {
  /** Vergleichsform des Titels – Schlüssel für „in Entwurf übernehmen“. */
  id: string;
  title: string;
  orders: { id: string; number: string; title: string }[];
  estimateMinutes: number | null;
  offsetDays: number;
}
export interface TemplateFeedback {
  orderId: string;
  orderNumber: string;
  versionNo: number;
  text: string;
}

const norm = (title: string) => title.toLowerCase().replace(/\s+/g, " ").trim();
const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)] : null;
};

/**
 * Regel: Eine Aufgabe, die in mindestens zwei abgeschlossenen Aufträgen dieser Vorlage von Hand
 * ergänzt wurde und in der Vorlage fehlt, wird als Ergänzung vorgeschlagen.
 */
export async function templateSuggestions(templateId: string, scope: Prisma.OrderWhereInput, client: Db = db): Promise<{ suggestions: TemplateSuggestion[]; feedback: TemplateFeedback[] }> {
  const state = await loadTemplateState(templateId, client);
  if (!state) return { suggestions: [], feedback: [] };
  const orders = await client.order.findMany({
    where: { AND: [{ status: "COMPLETED" }, { items: { some: { templateVersion: { is: { templateId } } } } }, scope] },
    select: {
      id: true,
      number: true,
      title: true,
      startDate: true,
      closingNotes: true,
      items: { select: { id: true, templateVersion: { select: { templateId: true } } } },
      tasks: { where: { sourceType: "MANUAL", status: { not: "CANCELLED" }, contractPeriodId: null }, select: { title: true, orderItemId: true, dueDate: true, estimateMinutes: true } },
    },
    orderBy: { number: "asc" },
  });
  const known = new Set(state.working.tasks.map((t) => norm(t.title)));
  interface Group { title: string; orders: Map<string, { id: string; number: string; title: string }>; estimates: number[]; offsets: number[] }
  const groups = new Map<string, Group>();
  const feedback: TemplateFeedback[] = [];
  for (const order of orders) {
    const mine = new Set(order.items.filter((i) => i.templateVersion?.templateId === templateId).map((i) => i.id));
    const onlyTemplate = new Set(order.items.map((i) => i.templateVersion?.templateId).filter(Boolean)).size === 1;
    for (const task of order.tasks) {
      const belongs = task.orderItemId ? mine.has(task.orderItemId) : onlyTemplate;
      const id = norm(task.title);
      if (!belongs || !id || known.has(id)) continue;
      const group: Group = groups.get(id) ?? { title: task.title.trim(), orders: new Map(), estimates: [], offsets: [] };
      group.orders.set(order.id, { id: order.id, number: order.number, title: order.title });
      if (task.estimateMinutes) group.estimates.push(task.estimateMinutes);
      if (task.dueDate && order.startDate) group.offsets.push(Math.max(0, Math.round(((task.dueDate.getTime() - order.startDate.getTime()) / 86400000) * (5 / 7))));
      groups.set(id, group);
    }
    for (const note of parseClosingNotes(order.closingNotes).templateNotes ?? []) {
      if (note.templateId === templateId) feedback.push({ orderId: order.id, orderNumber: order.number, versionNo: note.versionNo, text: note.text });
    }
  }
  const suggestions = [...groups.entries()]
    .filter(([, g]) => g.orders.size >= 2)
    .map(([id, g]) => ({ id, title: g.title, orders: [...g.orders.values()], estimateMinutes: median(g.estimates), offsetDays: median(g.offsets) ?? 0 }))
    .sort((a, b) => b.orders.length - a.orders.length || a.title.localeCompare(b.title, "de"));
  return { suggestions, feedback };
}

/** Nimmt einen Vorschlag als Aufgabe in den Entwurf auf (legt den Entwurf bei Bedarf an). */
export async function adoptSuggestion(input: { templateId: string; suggestionId: string }, scope: Prisma.OrderWhereInput, actor: TemplateActor): Promise<{ added: boolean; title: string | null }> {
  return db.$transaction(async (tx) => {
    const { suggestions } = await templateSuggestions(input.templateId, scope, tx);
    const suggestion = suggestions.find((s) => s.id === input.suggestionId);
    if (!suggestion) return { added: false, title: null };
    const state = await loadTemplateState(input.templateId, tx);
    if (!state) throw new ActionError("Die Vorlage wurde nicht gefunden.");
    const working = state.working;
    const task: TaskDef = {
      key: makeKey(suggestion.title, working.tasks.map((t) => t.key)),
      title: suggestion.title,
      role: "UNASSIGNED",
      offsetDays: Math.min(730, suggestion.offsetDays),
      ...(suggestion.estimateMinutes ? { estimateMinutes: suggestion.estimateMinutes } : {}),
    };
    await writeDraft(tx, input.templateId, { ...working, tasks: [...working.tasks, task] }, state.draft?.lockVersion ?? null, actor);
    return { added: true, title: suggestion.title };
  });
}

// ── E-Mail-Vorlagen ──────────────────────────────────────────────────────────

export interface PlaceholderInfo {
  name: string;
  description: string;
  sample: string;
}

const PLACEHOLDERS: Record<string, { description: string; sample: string }> = {
  agentur: { description: "Name der Agentur", sample: "" },
  anrede: { description: "Anrede des Kontakts mit Komma", sample: "Guten Tag Frau Hofstetter," },
  auftrag: { description: "Titel des Auftrags", sample: "Neue Website und Google Ads" },
  nummer: { description: "Nummer des Belegs oder Vorgangs", sample: "AN-2026-0042" },
  titel: { description: "Titel des Vorgangs", sample: "Startseite, Entwurf 2" },
  link: { description: "Adresse im Kundenportal", sample: "https://portal.shield-digital.example/portal" },
  gueltig_bis: { description: "Letzter Tag der Gültigkeit", sample: "18.12.2026" },
  nachricht: { description: "Persönliche Nachricht des Absenders; leer, wenn keine geschrieben wurde", sample: "" },
  position: { description: "Bezug auf die Angebotsposition; leer bei allgemeinen Rückfragen", sample: " zur Position „Website mit sechs Unterseiten“" },
  antwort: { description: "Antwort der Agentur", sample: "Ja, die Startseite zählt als eine der sechs Unterseiten." },
  anzahl: { description: "Anzahl in Worten, passend zum Satz der Vorlage", sample: "3" },
  betreff: { description: "Betreff der Rückfrage", sample: "Öffnungszeiten" },
  kontext: { description: "Bezug der Rückfrage; leer, wenn es keinen gibt", sample: " zum Briefing" },
  frage: { description: "Text der Rückfrage", sample: "Gelten die Öffnungszeiten auch an Feiertagen?" },
  frist: { description: "Satz zur Frist; leer, wenn keine gesetzt ist", sample: " Bitte bis zum 11.12.2026." },
  liste: { description: "Offene Punkte, je Zeile einer", sample: "– Logo\n– Fotos von Team und Projekten" },
  material: { description: "Bezeichnung des Materials", sample: "Logo" },
  hinweis: { description: "Begründung der Agentur", sample: "Die Datei ist zu klein für den Druck. Bitte als Vektordatei liefern." },
  betrag: { description: "Betrag mit Währung", sample: "480,00 €" },
  termin: { description: "Satz zur Terminauswirkung; leer, wenn sich nichts verschiebt", sample: " Der Launch verschiebt sich um drei Arbeitstage." },
  faelligkeit: { description: "Satz zur Fälligkeit der Rechnung", sample: "Zahlbar bis zum 18.12.2026." },
  vertrag: { description: "Bezeichnung des Vertrags", sample: "Google Ads Betreuung" },
  monat: { description: "Abrechnungsmonat", sample: "Dezember 2026" },
  prozent: { description: "Verbrauch in Prozent", sample: "85" },
};

const TEMPLATE_VARS: Record<string, string[]> = {
  "quote.sent": ["anrede", "nummer", "titel", "link", "gueltig_bis", "nachricht"],
  "quote.answer": ["nummer", "position", "antwort", "link"],
  "briefing.sent": ["anrede", "auftrag", "anzahl", "link"],
  "query.asked": ["anrede", "auftrag", "betreff", "kontext", "frage", "frist", "link"],
  "material.reminder": ["anrede", "auftrag", "anzahl", "liste", "link"],
  "material.replacement": ["anrede", "material", "hinweis", "link"],
  "approval.requested": ["auftrag", "anzahl", "titel", "frist", "nachricht", "link"],
  "change.offered": ["nummer", "auftrag", "titel", "betrag", "termin", "link"],
  "invoice.published": ["titel", "nummer", "betrag", "link", "faelligkeit"],
  "contingent.low": ["vertrag", "monat", "prozent", "link"],
  "order.feedback": ["auftrag", "link"],
};

const SAMPLE_OVERRIDES: Record<string, Record<string, string>> = {
  "briefing.sent": { anzahl: "14" },
  "material.reminder": { anzahl: "2 Punkte" },
  "approval.requested": { anzahl: "steht ein Entwurf" },
  "invoice.published": { titel: "Rechnung", nummer: "RE-2026-0031", betrag: "2.856,00 €" },
  "change.offered": { nummer: "NT-2026-001", titel: "Zusätzliche Unterseite „Karriere“" },
  "quote.sent": { titel: "Neue Website und Google Ads" },
};

const usedPlaceholders = (value: string) => [...value.matchAll(/\{\{\s*([\w.]+)\s*\}\}|\{([\w.]+)\}/g)].map((m) => m[1] ?? m[2]);

/** Platzhalter, die eine Vorlage verwenden darf – mit Erklärung und Beispielwert. */
export function emailPlaceholders(template: { key: string; subject: string; body: string }, agencyName = ""): PlaceholderInfo[] {
  // Was der veröffentlichte Text schon nutzt, bleibt erlaubt – auch wenn es hier nicht beschrieben ist.
  const names = [...new Set(["agentur", ...(TEMPLATE_VARS[template.key] ?? []), ...usedPlaceholders(template.subject), ...usedPlaceholders(template.body)])];
  return names.map((name) => ({
    name,
    description: PLACEHOLDERS[name]?.description ?? "Wird beim Versand eingesetzt",
    sample: name === "agentur" ? agencyName : (SAMPLE_OVERRIDES[template.key]?.[name] ?? PLACEHOLDERS[name]?.sample ?? `(${name})`),
  }));
}

export interface EmailTemplateState {
  key: string;
  name: string;
  description: string;
  published: { subject: string; body: string };
  draft: { subject: string; body: string } | null;
  stamp: string;
  updatedAt: Date;
  updatedBy: string | null;
  placeholders: PlaceholderInfo[];
}

function emailState(row: { key: string; name: string; description: string; subject: string; body: string; draftSubject: string | null; draftBody: string | null; updatedAt: Date }, agencyName: string, updatedBy: string | null): EmailTemplateState {
  const hasDraft = row.draftSubject !== null || row.draftBody !== null;
  return {
    key: row.key,
    name: row.name,
    description: row.description,
    published: { subject: row.subject, body: row.body },
    draft: hasDraft ? { subject: row.draftSubject ?? row.subject, body: row.draftBody ?? row.body } : null,
    stamp: row.updatedAt.toISOString(),
    updatedAt: row.updatedAt,
    updatedBy,
    placeholders: emailPlaceholders(row, agencyName),
  };
}

export async function listEmailTemplates(client: Db = db): Promise<EmailTemplateState[]> {
  const [rows, agency] = await Promise.all([client.emailTemplate.findMany({ orderBy: { name: "asc" } }), client.agencySettings.findUnique({ where: { id: "agency" }, select: { name: true } })]);
  return rows.map((row) => emailState(row, agency?.name ?? "", null));
}

export async function loadEmailTemplate(key: string, client: Db = db): Promise<EmailTemplateState | null> {
  const row = await client.emailTemplate.findUnique({ where: { key } });
  if (!row) return null;
  const [agency, user] = await Promise.all([
    client.agencySettings.findUnique({ where: { id: "agency" }, select: { name: true } }),
    row.updatedById ? client.user.findUnique({ where: { id: row.updatedById }, select: { name: true } }) : null,
  ]);
  return emailState(row, agency?.name ?? "", user?.name ?? null);
}

/** Betreff und Text mit Beispielwerten, so wie die Nachricht im Ausgang stünde (mit Signatur). */
export async function emailPreview(state: EmailTemplateState, which: "draft" | "published", client: Db = db): Promise<{ subject: string; body: string }> {
  const source = which === "draft" && state.draft ? state.draft : state.published;
  const vars = Object.fromEntries(state.placeholders.filter((p) => p.name !== "agentur").map((p) => [p.name, p.sample]));
  return composeMail({ subject: source.subject, body: source.body, vars }, client);
}

function checkEmailText(state: EmailTemplateState, subjectRaw: string, bodyRaw: string) {
  const subject = subjectRaw.replace(/\s+/g, " ").trim();
  const body = bodyRaw.replace(/\r\n?/g, "\n").trim();
  const errors: Record<string, string> = {};
  const allowed = new Set(state.placeholders.map((p) => p.name));
  const hint = `Möglich sind: ${state.placeholders.map((p) => `{${p.name}}`).join(", ")}.`;
  if (!subject) errors.subject = "Der Betreff fehlt.";
  else if (subject.length > 200) errors.subject = "Höchstens 200 Zeichen.";
  if (!body) errors.body = "Der Text fehlt.";
  else if (body.length > 5000) errors.body = "Höchstens 5.000 Zeichen.";
  const unknownSubject = usedPlaceholders(subject).find((name) => !allowed.has(name));
  const unknownBody = usedPlaceholders(body).find((name) => !allowed.has(name));
  if (unknownSubject && !errors.subject) errors.subject = `Unbekannter Platzhalter {${unknownSubject}}. ${hint}`;
  if (unknownBody && !errors.body) errors.body = `Unbekannter Platzhalter {${unknownBody}}. ${hint}`;
  if (Object.keys(errors).length) throw new ActionError("Bitte prüfen Sie die markierten Felder.", errors);
  return { subject, body };
}

async function lockEmail(tx: Tx, key: string, expectedStamp: string | null | undefined): Promise<EmailTemplateState> {
  await tx.$queryRaw`SELECT "key" FROM "EmailTemplate" WHERE "key" = ${key} FOR UPDATE`;
  const state = await loadEmailTemplate(key, tx);
  if (!state) throw new ActionError("Die E-Mail-Vorlage wurde nicht gefunden.");
  if (expectedStamp && expectedStamp !== state.stamp) throw new ConflictError("Diese Vorlage wurde inzwischen von jemand anderem geändert. Bitte laden Sie die Seite neu.");
  return state;
}

/** Speichert Betreff und Text als Entwurf. Versendet wird weiter der veröffentlichte Stand. */
export async function saveEmailDraft(input: { key: string; subject: string; body: string; expectedStamp?: string | null }, actor: TemplateActor): Promise<{ draft: boolean }> {
  return db.$transaction(async (tx) => {
    const state = await lockEmail(tx, input.key, input.expectedStamp);
    const { subject, body } = checkEmailText(state, input.subject, input.body);
    const unchanged = subject === state.published.subject && body === state.published.body;
    if (unchanged && !state.draft) return { draft: false };
    if (state.draft && state.draft.subject === subject && state.draft.body === body) return { draft: true };
    await tx.emailTemplate.update({ where: { key: input.key }, data: unchanged ? { draftSubject: null, draftBody: null, updatedById: actor.userId } : { draftSubject: subject, draftBody: body, updatedById: actor.userId } });
    return { draft: !unchanged };
  });
}

export async function discardEmailDraft(input: { key: string }, actor: TemplateActor): Promise<{ discarded: boolean }> {
  return db.$transaction(async (tx) => {
    const state = await lockEmail(tx, input.key, null);
    if (!state.draft) return { discarded: false };
    await tx.emailTemplate.update({ where: { key: input.key }, data: { draftSubject: null, draftBody: null, updatedById: actor.userId } });
    return { discarded: true };
  });
}

/** Macht den Entwurf zum versendeten Stand. Bereits versendete Nachrichten bleiben, wie sie sind. */
export async function publishEmailDraft(input: { key: string; expectedStamp?: string | null }, actor: TemplateActor): Promise<{ name: string }> {
  return db.$transaction(async (tx) => {
    const state = await lockEmail(tx, input.key, input.expectedStamp);
    if (!state.draft) throw new ActionError("Es gibt keinen Entwurf, der veröffentlicht werden könnte.");
    const { subject, body } = checkEmailText(state, state.draft.subject, state.draft.body);
    await tx.emailTemplate.update({ where: { key: input.key }, data: { subject, body, draftSubject: null, draftBody: null, updatedById: actor.userId } });
    await audit(
      { actorUserId: actor.userId, actorLabel: actor.label, action: "email_template.published", entityType: "EmailTemplate", entityId: input.key, summary: `E-Mail-Vorlage „${state.name}“ veröffentlicht`, before: state.published, after: { subject, body } },
      tx,
    );
    return { name: state.name };
  });
}

/**
 * Schickt den Entwurf (sonst den veröffentlichten Stand) mit Beispielwerten an die eigene Adresse.
 * Im Testbetrieb bleibt die Nachricht im Testpostfach.
 */
export async function sendTestEmail(input: { key: string }, actor: TemplateActor & { email: string }): Promise<{ mode: string; to: string; draft: boolean }> {
  const state = await loadEmailTemplate(input.key);
  if (!state) throw new ActionError("Die E-Mail-Vorlage wurde nicht gefunden.");
  const source = state.draft ?? state.published;
  const { subject, body } = checkEmailText(state, source.subject, source.body);
  const vars = Object.fromEntries(state.placeholders.filter((p) => p.name !== "agentur").map((p) => [p.name, p.sample]));
  const message = await queueMail({ to: actor.email, toName: actor.label, subject: `[Test] ${subject}`, body, vars, relatedType: "EmailTemplate", relatedId: state.key, createdById: actor.userId });
  return { mode: message.mode, to: message.toEmail, draft: !!state.draft };
}
