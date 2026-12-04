import "server-only";
import { audit } from "@/lib/audit";
import {
  CREATOR_STATUS,
  CREATOR_STATUSES,
  EARLY_STAGES,
  READY_STAGES,
  effectiveStage,
  formatKeyOf,
  formatOf,
  formatSlots,
  moveBlocker,
  parseCreativePlan,
  periodsOverlap,
  pipelineStage,
  plannedFormats,
  rightsEnd,
  rightsExpired,
  type CreativePlan,
  type CreatorStatus,
  type FormatKey,
  type PipelineStage,
  type SlotState,
  type TestStatus,
} from "@/lib/creative-pipeline";
import { daysBetween, formatDay, formatPeriod, isoDay, parseDay } from "@/lib/dates";
import { db, type Db } from "@/lib/db";
import { ActionError } from "@/lib/errors";
import { plural } from "@/lib/format";
import { CREATIVE_STAGE } from "@/lib/labels";
import { hasPermission, type RoleKey } from "@/lib/permissions";
import { logActivity } from "@/server/activity";
import { addProofVersion, createProof, requestApproval } from "@/server/approvals";
import { createTask } from "@/server/tasks";
import type { Prisma } from "@/generated/prisma/client";

// Meta Ads: Creative-Pipeline, Formate, Creator und Nutzungsrechte, Testkalender, Materialnachschub
// und die Ergebnisse je Motiv.
//
// Die Anwendung plant und dokumentiert. Sie veröffentlicht keine Anzeigen und gibt kein Budget aus:
// „Im Einsatz“ und „Test läuft“ halten fest, was jemand im Werbekonto getan hat.
//
// Ergebnisse je Motiv liegen in `MetricDaily` mit `creativeId` und dem Schlüssel `creative:<id>`.
// Eine Zeile steht dort für einen Zeitraum: `date` ist der letzte Tag, `entityKey` der erste.
// Diese Zeilen tragen bewusst weder Konto noch Leistung – so zählen sie in den Kontosummen der
// Werbedaten nicht ein zweites Mal mit.

export interface CreativeActor {
  userId: string;
  label: string;
}

const stageLabel = (stage: PipelineStage) => CREATIVE_STAGE[stage]?.label ?? stage;

// ── Auftrag und Leistungen ──────────────────────────────────────────────────

/** Die Meta-Leistungen eines Auftrags und die Leistung, an der Motive, Tests und der Plan hängen. */
export async function creativeHome(orderId: string, client: Db = db) {
  const items = await client.orderItem.findMany({
    where: { orderId, domain: "META_ADS", status: { not: "CANCELLED" } },
    orderBy: { sortOrder: "asc" },
    select: { id: true, title: true, costKind: true, billing: true, deliverableDefs: true, contractTerms: true, quantityMilli: true, order: { select: { id: true, companyId: true, number: true } }, _count: { select: { creatives: true } } },
  });
  const fee = items.filter((i) => i.costKind === "FEE");
  const sellsCreatives = (defs: unknown) => Array.isArray(defs) && defs.some((d) => !!d && typeof d === "object" && (d as { kind?: string }).kind === "CREATIVE");
  const creativeItem = fee.find((i) => i._count.creatives > 0) ?? fee.find((i) => sellsCreatives(i.deliverableDefs)) ?? fee[0] ?? null;
  return { items, creativeItem, plan: parseCreativePlan(creativeItem?.contractTerms) };
}

async function requireHome(orderId: string, client: Db = db) {
  const home = await creativeHome(orderId, client);
  if (!home.creativeItem) throw new ActionError("Dieser Auftrag enthält keine Meta-Ads-Leistung.");
  return { ...home, creativeItem: home.creativeItem };
}

/** Legt fest, wie viele einsatzbereite Motive mindestens vorliegen sollen und wann vor Rechteablauf gewarnt wird. */
export async function setCreativePlan(input: { orderId: string; minReady: number; rightsWarnDays: number }, actor: CreativeActor): Promise<CreativePlan> {
  if (!Number.isInteger(input.minReady) || input.minReady < 0 || input.minReady > 50) throw new ActionError("Bitte eine Mindestzahl zwischen 0 und 50 angeben.", { minReady: "0 bis 50." });
  if (!Number.isInteger(input.rightsWarnDays) || input.rightsWarnDays < 1 || input.rightsWarnDays > 365) throw new ActionError("Bitte 1 bis 365 Tage angeben.", { rightsWarnDays: "1 bis 365 Tage." });
  const home = await requireHome(input.orderId);
  const before = home.plan;
  const plan: CreativePlan = { minReady: input.minReady, rightsWarnDays: input.rightsWarnDays };
  if (before.minReady === plan.minReady && before.rightsWarnDays === plan.rightsWarnDays) return plan;
  const terms = { ...((home.creativeItem.contractTerms && typeof home.creativeItem.contractTerms === "object" ? home.creativeItem.contractTerms : {}) as Record<string, unknown>), creativePlan: plan };
  await db.orderItem.update({ where: { id: home.creativeItem.id }, data: { contractTerms: terms as unknown as Prisma.InputJsonValue } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "creative.plan_changed", entityType: "OrderItem", entityId: home.creativeItem.id, summary: `Materialnachschub: mindestens ${plan.minReady} einsatzbereite Motive, Hinweis ${plan.rightsWarnDays} Tage vor Ablauf der Nutzungsrechte`, before, after: plan, companyId: home.creativeItem.order.companyId, orderId: input.orderId });
  return plan;
}

// ── Motive lesen ────────────────────────────────────────────────────────────

const FILE_SELECT = { id: true, originalName: true, mimeType: true, sizeBytes: true, deletedAt: true } as const;

const CREATIVE_INCLUDE = {
  creatorContract: { select: { id: true, name: true, kind: true, status: true, usageEnd: true, usageScope: true } },
  proofs: {
    orderBy: { createdAt: "asc" },
    include: {
      versions: {
        orderBy: { versionNo: "desc" },
        include: {
          file: { select: FILE_SELECT },
          approvalItems: { select: { id: true, decision: true, decidedAt: true, decidedByName: true, comment: true, approvalRequest: { select: { id: true, title: true, status: true, dueDate: true } } } },
        },
      },
    },
  },
} satisfies Prisma.CreativeInclude;

type CreativeRow = Prisma.CreativeGetPayload<{ include: typeof CREATIVE_INCLUDE }>;
type ProofRow = CreativeRow["proofs"][number];

export interface FileView {
  id: string;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
}

export interface SlotView {
  key: FormatKey;
  planned: boolean;
  state: SlotState;
  proofId: string | null;
  /** Neueste Fassung dieses Formats. */
  version: { id: string; versionNo: number; note: string | null; createdAt: Date; file: FileView | null } | null;
  versionCount: number;
  /** Offene Freigabe, in der diese Fassung dem Kunden vorliegt. */
  pending: { requestId: string; title: string; dueDate: Date | null } | null;
  /** Letzte Entscheidung des Kunden zu diesem Format. */
  lastDecision: { decision: string; at: Date | null; by: string | null; comment: string | null; versionNo: number; requestId: string } | null;
}

export interface CreativeView {
  id: string;
  code: string;
  title: string;
  /** Station, wie sie aus dem Stand der Fassungen folgt. */
  stage: PipelineStage;
  hook: string;
  message: string;
  offer: string;
  cta: string;
  audience: string;
  formats: string[];
  script: string;
  notes: string;
  assigneeId: string | null;
  dueDate: Date | null;
  /** Teil des vereinbarten Umfangs (aus einer verkauften Leistung entstanden). */
  agreed: boolean;
  creatorContract: { id: string; name: string; kind: string; status: string; usageEnd: Date | null; usageScope: string } | null;
  usageRightsUntil: Date | null;
  rightsEnd: Date | null;
  rightsDaysLeft: number | null;
  rightsExpired: boolean;
  evaluation: string | null;
  archivedAt: Date | null;
  slots: SlotView[];
  /** Bild oder Video, das das Motiv zeigt: die neueste Fassung, Feed zuerst. */
  cover: FileView | null;
  atClient: boolean;
  /** Freigegeben und nutzbar: kann im Werbekonto eingesetzt werden. */
  ready: boolean;
  results: ResultSummary | null;
}

function fileView(file: { id: string; originalName: string; mimeType: string; sizeBytes: number; deletedAt: Date | null } | null): FileView | null {
  return file && !file.deletedAt ? { id: file.id, originalName: file.originalName, mimeType: file.mimeType, sizeBytes: file.sizeBytes } : null;
}

function slotViews(row: Pick<CreativeRow, "formats" | "proofs">): SlotView[] {
  return formatSlots<ProofRow["versions"][number], ProofRow>(row.formats, row.proofs).map((slot) => {
    const latest = slot.proof?.versions[0] ?? null;
    const open = latest?.approvalItems.find((i) => i.decision === "PENDING" && i.approvalRequest.status === "OPEN") ?? null;
    const decided = (slot.proof?.versions ?? [])
      .flatMap((v) => v.approvalItems.filter((i) => i.decision !== "PENDING").map((i) => ({ item: i, versionNo: v.versionNo })))
      .sort((a, b) => (b.item.decidedAt?.getTime() ?? 0) - (a.item.decidedAt?.getTime() ?? 0))[0];
    return {
      key: slot.key,
      planned: slot.planned,
      state: slot.state,
      proofId: slot.proof?.id ?? null,
      version: latest ? { id: latest.id, versionNo: latest.versionNo, note: latest.note, createdAt: latest.createdAt, file: fileView(latest.file) } : null,
      versionCount: slot.proof?.versions.length ?? 0,
      pending: open ? { requestId: open.approvalRequest.id, title: open.approvalRequest.title, dueDate: open.approvalRequest.dueDate } : null,
      lastDecision: decided ? { decision: decided.item.decision, at: decided.item.decidedAt, by: decided.item.decidedByName, comment: decided.item.comment, versionNo: decided.versionNo, requestId: decided.item.approvalRequest.id } : null,
    };
  });
}

function toView(row: CreativeRow, today: Date, results: ResultSummary | null): CreativeView {
  const slots = slotViews(row);
  const stage = effectiveStage(row, slots);
  const end = rightsEnd(row);
  const expired = rightsExpired(end, today);
  const cover = slots.map((s) => s.version?.file).find((f): f is FileView => !!f && f.mimeType.startsWith("image/")) ?? slots.map((s) => s.version?.file).find((f): f is FileView => !!f) ?? null;
  return {
    id: row.id,
    code: row.code,
    title: row.title,
    stage,
    hook: row.hook,
    message: row.message,
    offer: row.offer,
    cta: row.cta,
    audience: row.audience,
    formats: row.formats,
    script: row.script,
    notes: row.notes,
    assigneeId: row.assigneeId,
    dueDate: row.dueDate,
    agreed: !!row.deliverableId,
    creatorContract: row.creatorContract,
    usageRightsUntil: row.usageRightsUntil,
    rightsEnd: end,
    rightsDaysLeft: end ? daysBetween(today, end) : null,
    rightsExpired: expired,
    evaluation: row.evaluation,
    archivedAt: row.archivedAt,
    slots,
    cover,
    atClient: slots.some((s) => s.state === "AT_CLIENT"),
    ready: READY_STAGES.includes(stage) && !expired,
    results,
  };
}

/** Alle Motive eines Auftrags mit Formaten, Rechten und Ergebnissen – auch archivierte. */
export async function loadCreatives(orderId: string, today: Date, client: Db = db): Promise<CreativeView[]> {
  const rows = await client.creative.findMany({ where: { orderItem: { orderId } }, orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }], include: CREATIVE_INCLUDE });
  const results = await creativeResults(rows.map((r) => r.id), client);
  return rows.map((row) => toView(row, today, results.get(row.id) ?? null));
}

async function creativeOf(client: Db, orderId: string, creativeId: string) {
  const row = await client.creative.findFirst({ where: { id: creativeId, orderItem: { orderId } }, include: { ...CREATIVE_INCLUDE, orderItem: { select: { id: true, order: { select: { id: true, companyId: true } } } } } });
  if (!row) throw new ActionError("Das Motiv wurde nicht gefunden.");
  return row;
}

/** Entwürfe der Meta-Leistungen, die noch keinem Motiv zugeordnet sind (zum Beispiel ein Reel für mehrere Motive). */
export async function looseProofs(orderId: string, client: Db = db) {
  const proofs = await client.proof.findMany({
    where: { orderId, creativeId: null, adCopyId: null, sitePageId: null, orderItem: { domain: "META_ADS" } },
    orderBy: { createdAt: "asc" },
    include: { versions: { orderBy: { versionNo: "desc" }, take: 1, include: { file: { select: FILE_SELECT } } } },
  });
  return proofs.map((p) => ({ id: p.id, title: p.title, placement: p.placement, format: formatKeyOf(p.placement), status: p.status, versionNo: p.versions[0]?.versionNo ?? null, file: fileView(p.versions[0]?.file ?? null) }));
}

// ── Motive anlegen und pflegen ──────────────────────────────────────────────

export interface CreativeInput {
  title: string;
  hook?: string;
  message?: string;
  offer?: string;
  cta?: string;
  audience?: string;
  formats: string[];
  script?: string;
  notes?: string;
  assigneeId?: string | null;
  dueDate?: Date | null;
  creatorContractId?: string | null;
  usageRightsUntil?: Date | null;
}

function cleanFormats(formats: string[]): string[] {
  const keys = plannedFormats(formats);
  if (keys.length === 0) throw new ActionError("Bitte mindestens ein Format wählen: Feed, Story oder Reel.", { formats: "Format fehlt." });
  return keys.map((k) => formatOf(k).value);
}

/** Zuständig sein kann, wer den Auftrag auch öffnen kann. */
async function assertTeamMember(client: Db, orderId: string, userId: string) {
  const person = await client.user.findFirst({ where: { id: userId, active: true, role: { not: "CLIENT" } }, select: { id: true, name: true, role: true, extraPermissions: true, deniedPermissions: true } });
  if (!person) throw new ActionError("Diese Person wurde nicht gefunden.", { assigneeId: "Bitte neu wählen." });
  if (hasPermission({ role: person.role as RoleKey, extraPermissions: person.extraPermissions, deniedPermissions: person.deniedPermissions }, "orders.view_all")) return;
  const inTeam = await client.order.findFirst({ where: { id: orderId, OR: [{ leadUserId: userId }, { members: { some: { userId } } }] }, select: { id: true } });
  if (!inTeam) throw new ActionError(`${person.name} gehört nicht zum Team dieses Auftrags und könnte das Motiv nicht öffnen.`, { assigneeId: "Bitte eine Person aus dem Team wählen." });
}

async function assertContract(client: Db, orderId: string, companyId: string, contractId: string) {
  const contract = await client.creatorContract.findFirst({ where: { id: contractId, companyId, OR: [{ orderId }, { orderId: null }] }, select: { id: true, status: true, name: true } });
  if (!contract) throw new ActionError("Dieser Vertrag gehört nicht zu diesem Auftrag.", { creatorContractId: "Bitte neu wählen." });
  if (contract.status === "ABGESAGT") throw new ActionError(`Der Vertrag mit ${contract.name} ist abgesagt.`, { creatorContractId: "Abgesagt." });
}

const text = (value: string | undefined, max: number) => (value ?? "").trim().slice(0, max);

/** Legt ein Motiv als Idee an. Motive außerhalb des verkauften Umfangs sind als solche erkennbar (kein Liefergegenstand). */
export async function createCreative(input: { orderId: string } & CreativeInput, actor: CreativeActor) {
  const title = input.title.trim();
  if (!title) throw new ActionError("Bitte dem Motiv einen Namen geben.", { title: "Name fehlt." });
  const formats = cleanFormats(input.formats);
  return db.$transaction(async (tx) => {
    const home = await requireHome(input.orderId, tx);
    await tx.$queryRaw`SELECT id FROM "OrderItem" WHERE id = ${home.creativeItem.id} FOR UPDATE`;
    if (input.assigneeId) await assertTeamMember(tx, input.orderId, input.assigneeId);
    if (input.creatorContractId) await assertContract(tx, input.orderId, home.creativeItem.order.companyId, input.creatorContractId);
    const existing = await tx.creative.findMany({ where: { orderItem: { orderId: input.orderId } }, select: { code: true, sortOrder: true } });
    const highest = existing.reduce((max, c) => Math.max(max, Number(/^M(\d+)$/.exec(c.code)?.[1] ?? 0)), 0);
    const creative = await tx.creative.create({
      data: {
        orderItemId: home.creativeItem.id,
        code: `M${highest + 1}`,
        title,
        stage: "IDEA",
        hook: text(input.hook, 300),
        message: text(input.message, 500),
        offer: text(input.offer, 300),
        cta: text(input.cta, 120),
        audience: text(input.audience, 300),
        formats,
        script: text(input.script, 8000),
        notes: text(input.notes, 4000),
        assigneeId: input.assigneeId ?? null,
        dueDate: input.dueDate ?? null,
        creatorContractId: input.creatorContractId ?? null,
        usageRightsUntil: input.usageRightsUntil ?? null,
        sortOrder: existing.reduce((max, c) => Math.max(max, c.sortOrder), 0) + 1,
      },
    });
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "creative.created", entityType: "Creative", entityId: creative.id, summary: `Motiv ${creative.code} angelegt: ${creative.title}`, after: { title, formats }, companyId: home.creativeItem.order.companyId, orderId: input.orderId }, tx);
    await logActivity({ type: "NOTE", title: `Motiv ${creative.code} als Idee angelegt: ${creative.title}`, body: creative.hook, orderId: input.orderId, authorUserId: actor.userId, authorLabel: actor.label, linkUrl: creativeLink(input.orderId, creative.id), linkLabel: "Motiv öffnen" }, tx);
    return creative;
  });
}

export function creativeLink(orderId: string, creativeId: string): string {
  return `/auftraege/${orderId}/meta-ads/motive/${creativeId}`;
}

/** Inhalt und Zuordnung eines Motivs ändern. Formate mit vorhandener Fassung bleiben geplant. */
export async function updateCreative(input: { orderId: string; creativeId: string } & CreativeInput, actor: CreativeActor) {
  const title = input.title.trim();
  if (!title) throw new ActionError("Bitte dem Motiv einen Namen geben.", { title: "Name fehlt." });
  return db.$transaction(async (tx) => {
    const row = await creativeOf(tx, input.orderId, input.creativeId);
    if (row.archivedAt) throw new ActionError("Das Motiv ist archiviert. Holen Sie es zuerst zurück.");
    const withFiles = slotViews(row).filter((s) => s.proofId).map((s) => formatOf(s.key).value);
    const formats = cleanFormats([...input.formats, ...withFiles]);
    if (input.assigneeId && input.assigneeId !== row.assigneeId) await assertTeamMember(tx, input.orderId, input.assigneeId);
    if (input.creatorContractId && input.creatorContractId !== row.creatorContractId) await assertContract(tx, input.orderId, row.orderItem.order.companyId, input.creatorContractId);
    const data = {
      title,
      hook: text(input.hook, 300),
      message: text(input.message, 500),
      offer: text(input.offer, 300),
      cta: text(input.cta, 120),
      audience: text(input.audience, 300),
      formats,
      script: text(input.script, 8000),
      notes: text(input.notes, 4000),
      assigneeId: input.assigneeId ?? null,
      dueDate: input.dueDate ?? null,
      creatorContractId: input.creatorContractId ?? null,
      usageRightsUntil: input.usageRightsUntil ?? null,
    };
    const updated = await tx.creative.update({ where: { id: row.id }, data });
    // Der Liefergegenstand und die Entwürfe tragen den Namen des Motivs.
    if (title !== row.title) {
      if (row.deliverableId) await tx.deliverable.update({ where: { id: row.deliverableId }, data: { title: `Motiv ${row.code}: ${title}` } });
      for (const proof of row.proofs) {
        const format = formatKeyOf(proof.placement);
        await tx.proof.update({ where: { id: proof.id }, data: { title: proofTitle(row.code, title, format, row.proofs.length > 1) } });
      }
    }
    const changedRights = isoDay(row.usageRightsUntil) !== isoDay(updated.usageRightsUntil) || row.creatorContractId !== updated.creatorContractId;
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: changedRights ? "creative.rights_changed" : "creative.updated", entityType: "Creative", entityId: row.id, summary: changedRights ? `Nutzungsrechte von Motiv ${row.code} geändert${updated.usageRightsUntil ? `: bis ${formatDay(updated.usageRightsUntil)}` : ""}` : `Motiv ${row.code} bearbeitet: ${title}`, before: { title: row.title, hook: row.hook, message: row.message, offer: row.offer, cta: row.cta, audience: row.audience, formats: row.formats, usageRightsUntil: row.usageRightsUntil, creatorContractId: row.creatorContractId }, after: { ...data, script: undefined, notes: undefined }, companyId: row.orderItem.order.companyId, orderId: input.orderId }, tx);
    return updated;
  });
}

function proofTitle(code: string, title: string, format: FormatKey | null, withFormat: boolean): string {
  return `Motiv ${code}: ${title}${withFormat && format ? ` – ${formatOf(format).label}` : ""}`;
}

// ── Schritte ────────────────────────────────────────────────────────────────

const RELEASE_STAGES: readonly PipelineStage[] = ["LIVE", "EVALUATION", "ARCHIVED"];

/**
 * Führt ein Motiv an eine andere Station. Wiederholtes Aufrufen ändert nichts. `mayRelease`:
 * Einsatz, Auswertung und Archiv verantwortet, wer Aufgaben oder den Auftrag führt.
 */
export async function moveCreative(input: { orderId: string; creativeId: string; to: PipelineStage; today: Date }, actor: CreativeActor, opts: { mayRelease: boolean }) {
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Creative" WHERE id = ${input.creativeId} FOR UPDATE`;
    const row = await creativeOf(tx, input.orderId, input.creativeId);
    const view = toView(row, input.today, null);
    const from = view.stage;
    if (from === input.to) return { from, to: from, changed: false, code: row.code };
    if (!opts.mayRelease && (RELEASE_STAGES.includes(input.to) || RELEASE_STAGES.includes(from) || from === "APPROVED")) throw new ActionError("Einsatz, Auswertung und Archiv führt die Projektleitung.");
    const reason = moveBlocker(from, input.to, {
      hasVersion: view.slots.some((s) => !!s.version),
      atClient: view.atClient,
      hasApproved: view.slots.some((s) => s.state === "APPROVED"),
      rightsExpired: view.rightsExpired,
      hasEvaluation: !!row.evaluation?.trim(),
    });
    if (reason) throw new ActionError(reason);
    if (input.to === "ARCHIVED") await tx.creative.update({ where: { id: row.id }, data: { archivedAt: new Date(), ...(row.stage !== from ? { stage: from } : {}) } });
    else await tx.creative.update({ where: { id: row.id }, data: { stage: input.to } });
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "creative.moved", entityType: "Creative", entityId: row.id, summary: `Motiv ${row.code}: ${stageLabel(from)} → ${stageLabel(input.to)}`, before: { stage: from }, after: { stage: input.to }, companyId: row.orderItem.order.companyId, orderId: input.orderId }, tx);
    if (RELEASE_STAGES.includes(input.to) || (from === "LIVE" && input.to === "APPROVED")) {
      const title =
        input.to === "LIVE"
          ? `Motiv ${row.code} ist im Einsatz: ${row.title}`
          : input.to === "EVALUATION"
            ? `Motiv ${row.code} wird ausgewertet: ${row.title}`
            : input.to === "ARCHIVED"
              ? `Motiv ${row.code} archiviert: ${row.title}`
              : `Motiv ${row.code} aus dem Einsatz genommen: ${row.title}`;
      await logActivity({ type: "STATUS", title, body: input.to === "LIVE" ? "Im Werbekonto eingerichtet – hier nur vermerkt." : "", orderId: input.orderId, authorUserId: actor.userId, authorLabel: actor.label, linkUrl: creativeLink(input.orderId, row.id), linkLabel: "Motiv öffnen" }, tx);
    }
    return { from, to: input.to, changed: true, code: row.code };
  });
}

/** Holt ein archiviertes Motiv zurück an die Station, an der es abgelegt wurde. */
export async function restoreCreative(input: { orderId: string; creativeId: string }, actor: CreativeActor) {
  const row = await creativeOf(db, input.orderId, input.creativeId);
  if (!row.archivedAt) return { changed: false };
  await db.creative.update({ where: { id: row.id }, data: { archivedAt: null } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "creative.restored", entityType: "Creative", entityId: row.id, summary: `Motiv ${row.code} aus dem Archiv zurückgeholt`, companyId: row.orderItem.order.companyId, orderId: input.orderId });
  return { changed: true };
}

/** Hält fest, was das Motiv im Einsatz gezeigt hat. Voraussetzung für das Archivieren nach der Auswertung. */
export async function saveEvaluation(input: { orderId: string; creativeId: string; evaluation: string }, actor: CreativeActor) {
  const evaluation = input.evaluation.trim();
  if (!evaluation) throw new ActionError("Bitte halten Sie fest, was das Motiv gezeigt hat.", { evaluation: "Auswertung fehlt." });
  const row = await creativeOf(db, input.orderId, input.creativeId);
  if (row.evaluation?.trim() === evaluation) return { changed: false };
  await db.creative.update({ where: { id: row.id }, data: { evaluation } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "creative.evaluated", entityType: "Creative", entityId: row.id, summary: `Auswertung zu Motiv ${row.code} festgehalten`, before: { evaluation: row.evaluation }, after: { evaluation }, companyId: row.orderItem.order.companyId, orderId: input.orderId });
  await logActivity({ type: "NOTE", title: `Auswertung zu Motiv ${row.code}: ${row.title}`, body: evaluation, orderId: input.orderId, authorUserId: actor.userId, authorLabel: actor.label, linkUrl: creativeLink(input.orderId, row.id), linkLabel: "Motiv öffnen" });
  return { changed: true };
}

// ── Fassungen und Freigabe ──────────────────────────────────────────────────

/**
 * Legt eine neue Fassung eines Formats ab. Der Entwurf dazu entsteht beim ersten Mal; Versionen,
 * Kommentare und die Kundenfreigabe führt das Freigabecenter. Eine neue Fassung braucht eine
 * eigene Freigabe.
 */
export async function uploadCreativeVersion(input: { orderId: string; creativeId: string; format: FormatKey; fileId: string; note?: string | null }, actor: CreativeActor) {
  const row = await creativeOf(db, input.orderId, input.creativeId);
  if (row.archivedAt) throw new ActionError("Das Motiv ist archiviert. Holen Sie es zuerst zurück.");
  const file = await db.fileAsset.findFirst({ where: { id: input.fileId, orderId: input.orderId, deletedAt: null }, select: { id: true, mimeType: true } });
  if (!file) throw new ActionError("Die hochgeladene Datei wurde nicht gefunden. Bitte laden Sie sie erneut hoch.", { fileId: "Datei fehlt." });
  const video = file.mimeType.startsWith("video/");
  if (!video && !file.mimeType.startsWith("image/")) throw new ActionError("Ein Motiv ist ein Bild oder ein Video.", { fileId: "Bitte ein Bild oder Video wählen." });
  if (input.format === "REEL" && !video) throw new ActionError("Ein Reel ist ein Video. Bilder gehören in Feed oder Story.", { fileId: "Bitte ein Video wählen." });
  const format = formatOf(input.format);
  let proof = row.proofs.find((p) => formatKeyOf(p.placement) === input.format) ?? null;
  const created = !proof;
  if (!proof) {
    const fresh = await createProof(
      // Der Liefergegenstand hängt am ersten Entwurf des Motivs: Seine Freigabe zählt für die verkaufte Leistung.
      { orderId: input.orderId, orderItemId: row.orderItemId, deliverableId: row.proofs.some((p) => p.deliverableId) ? null : row.deliverableId, creativeId: row.id, title: proofTitle(row.code, row.title, input.format, row.proofs.length > 0), kind: video ? "VIDEO" : "IMAGE", placement: format.value },
      actor,
    );
    proof = { ...fresh, versions: [] };
  }
  const version = await addProofVersion({ proofId: proof.id, fileId: file.id, note: input.note?.trim() || null, viewport: format.value }, actor);
  // Das Freigabecenter stellt Motive aus Schnitt und Überarbeitung in die interne Prüfung; für die
  // früheren Stationen geschieht es hier. Ein fehlendes Format wird dabei Teil des Plans.
  const planned = plannedFormats(row.formats);
  const stage = pipelineStage(row);
  await db.creative.update({
    where: { id: row.id },
    data: {
      ...(planned.includes(input.format) ? {} : { formats: [...planned, input.format].sort((a, b) => formatIndex(a) - formatIndex(b)).map((k) => formatOf(k).value) }),
      ...(stage === "IDEA" || stage === "SCRIPT" || stage === "RAW" ? { stage: "INTERNAL_REVIEW" } : {}),
    },
  });
  return { proofId: proof.id, versionId: version.id, versionNo: version.versionNo, createdProof: created };
}

const formatIndex = (key: FormatKey) => ["FEED", "STORY", "REEL"].indexOf(key);

/** Ordnet einen Entwurf ohne Motiv (etwa ein Reel) einem Motiv und Format zu. */
export async function attachProof(input: { orderId: string; proofId: string; creativeId: string; format: FormatKey }, actor: CreativeActor) {
  return db.$transaction(async (tx) => {
    const row = await creativeOf(tx, input.orderId, input.creativeId);
    if (row.archivedAt) throw new ActionError("Das Motiv ist archiviert.");
    const proof = await tx.proof.findFirst({ where: { id: input.proofId, orderId: input.orderId, creativeId: null, adCopyId: null, sitePageId: null }, include: { versions: { orderBy: { versionNo: "desc" }, take: 1, include: { file: { select: { mimeType: true } } } } } });
    if (!proof) throw new ActionError("Der Entwurf wurde nicht gefunden oder ist bereits einem Motiv zugeordnet.");
    if (row.proofs.some((p) => formatKeyOf(p.placement) === input.format)) throw new ActionError(`Für ${formatOf(input.format).label} hat Motiv ${row.code} bereits einen Entwurf. Laden Sie dort eine neue Fassung hoch.`, { format: "Bereits vorhanden." });
    if (input.format === "REEL" && proof.versions[0]?.file && !proof.versions[0].file.mimeType.startsWith("video/")) throw new ActionError("Ein Reel ist ein Video.", { format: "Kein Video." });
    const format = formatOf(input.format);
    await tx.proof.update({ where: { id: proof.id }, data: { creativeId: row.id, placement: format.value, orderItemId: proof.orderItemId ?? row.orderItemId } });
    const planned = plannedFormats(row.formats);
    if (!planned.includes(input.format)) await tx.creative.update({ where: { id: row.id }, data: { formats: [...planned, input.format].sort((a, b) => formatIndex(a) - formatIndex(b)).map((k) => formatOf(k).value) } });
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "creative.proof_attached", entityType: "Creative", entityId: row.id, summary: `Entwurf „${proof.title}“ dem Motiv ${row.code} als ${format.label} zugeordnet`, after: { proofId: proof.id, format: input.format }, companyId: row.orderItem.order.companyId, orderId: input.orderId }, tx);
    return { code: row.code, format: format.label };
  });
}

export interface ApprovalCandidate {
  creativeId: string;
  code: string;
  title: string;
  /** Fassungen, die intern vorliegen und dem Kunden noch nicht gezeigt wurden. */
  versions: { versionId: string; format: FormatKey; versionNo: number }[];
  /** Geplante Formate ohne Fassung. */
  missing: FormatKey[];
}

/** Was sich dem Kunden vorlegen lässt – je Motiv die neuen Fassungen und was noch fehlt. */
export function approvalCandidates(creatives: CreativeView[]): ApprovalCandidate[] {
  return creatives
    .filter((c) => c.stage !== "ARCHIVED")
    .map((c) => ({
      creativeId: c.id,
      code: c.code,
      title: c.title,
      versions: c.slots.filter((s) => s.state === "INTERNAL" && s.version).map((s) => ({ versionId: s.version!.id, format: s.key, versionNo: s.version!.versionNo })),
      missing: c.slots.filter((s) => s.state === "MISSING").map((s) => s.key),
    }))
    .filter((c) => c.versions.length > 0);
}

/**
 * Legt die neuen Fassungen der gewählten Motive als Sammelfreigabe vor – jedes Format wird
 * einzeln entschieden. Die Freigabe selbst führt das Freigabecenter.
 */
export async function requestCreativeApproval(input: { orderId: string; creativeIds: string[]; title?: string | null; message?: string | null; dueDate?: Date | null; today: Date }, actor: CreativeActor) {
  const ids = new Set(input.creativeIds);
  if (ids.size === 0) throw new ActionError("Bitte wählen Sie mindestens ein Motiv.", { creativeIds: "Auswahl fehlt." });
  const candidates = approvalCandidates(await loadCreatives(input.orderId, input.today)).filter((c) => ids.has(c.creativeId));
  if (candidates.length === 0) throw new ActionError("Für die gewählten Motive gibt es keine neue Fassung, die sich vorlegen lässt.");
  const versionIds = candidates.flatMap((c) => c.versions.map((v) => v.versionId));
  const title = input.title?.trim() || (candidates.length === 1 ? `Motiv ${candidates[0].code}: ${candidates[0].title}` : `${plural(candidates.length, "Anzeigenmotiv", "Anzeigenmotive")}`);
  const request = await requestApproval({ orderId: input.orderId, title, message: input.message?.trim() || "", proofVersionIds: versionIds, dueDate: input.dueDate ?? null }, actor);
  return { requestId: request.id, title, motifs: candidates.length, versions: versionIds.length, missing: candidates.flatMap((c) => c.missing.map((format) => ({ code: c.code, format }))) };
}

// ── Materialnachschub und Nutzungsrechte ────────────────────────────────────

export interface SupplyAlert {
  key: string;
  kind: "LOW_STOCK" | "RIGHTS_EXPIRED_LIVE" | "RIGHTS_EXPIRED" | "RIGHTS_EXPIRING";
  tone: "warn" | "bad";
  title: string;
  detail: string;
  creativeId: string | null;
}

export interface Supply {
  plan: CreativePlan;
  ready: number;
  atClient: number;
  inWork: number;
  shortfall: number;
  alerts: SupplyAlert[];
}

/** Bestand einsatzbereiter Motive gegen die Mindestzahl und Hinweise zu auslaufenden Nutzungsrechten. */
export function supplyOf(creatives: CreativeView[], plan: CreativePlan): Supply {
  const active = creatives.filter((c) => c.stage !== "ARCHIVED");
  const ready = active.filter((c) => c.ready).length;
  const atClient = active.filter((c) => c.stage === "CLIENT_APPROVAL").length;
  const inWork = active.filter((c) => EARLY_STAGES.includes(c.stage) || c.stage === "INTERNAL_REVIEW").length;
  const alerts: SupplyAlert[] = [];
  const shortfall = Math.max(0, plan.minReady - ready);
  if (shortfall > 0) {
    const coming = [atClient ? `${atClient} ${atClient === 1 ? "liegt" : "liegen"} beim Kunden` : "", inWork ? `${inWork} ${inWork === 1 ? "ist" : "sind"} in Arbeit` : ""].filter(Boolean).join(", ");
    alerts.push({
      key: "low-stock",
      kind: "LOW_STOCK",
      tone: ready === 0 ? "bad" : "warn",
      title: `${ready === 0 ? "Kein Motiv" : `Nur ${plural(ready, "Motiv", "Motive")}`} einsatzbereit – mindestens ${plan.minReady} sollen es sein`,
      detail: coming ? `${coming.charAt(0).toUpperCase()}${coming.slice(1)}. Planen Sie Nachschub, bevor die laufenden Motive ermüden.` : "Es ist nichts in Arbeit. Planen Sie neue Motive.",
      creativeId: null,
    });
  }
  for (const c of active) {
    if (!c.rightsEnd || c.rightsDaysLeft === null) continue;
    const source = c.creatorContract?.usageEnd && isoDay(c.creatorContract.usageEnd) === isoDay(c.rightsEnd) ? ` (Vertrag mit ${c.creatorContract.name})` : "";
    if (c.rightsExpired) {
      const live = c.stage === "LIVE";
      alerts.push({
        key: `rights-${c.id}`,
        kind: live ? "RIGHTS_EXPIRED_LIVE" : "RIGHTS_EXPIRED",
        tone: live ? "bad" : "warn",
        title: live ? `Motiv ${c.code} läuft ohne Nutzungserlaubnis` : `Nutzungserlaubnis für Motiv ${c.code} abgelaufen`,
        detail: `Die Rechte endeten am ${formatDay(c.rightsEnd)}${source}. ${live ? "Nehmen Sie das Motiv aus dem Einsatz oder verlängern Sie die Rechte." : "Vor einem Einsatz müssen die Rechte verlängert werden."}`,
        creativeId: c.id,
      });
    } else if (c.rightsDaysLeft <= plan.rightsWarnDays) {
      alerts.push({
        key: `rights-${c.id}`,
        kind: "RIGHTS_EXPIRING",
        tone: "warn",
        title: `Nutzungserlaubnis für Motiv ${c.code} endet ${c.rightsDaysLeft === 0 ? "heute" : `in ${plural(c.rightsDaysLeft, "Tag", "Tagen")}`}`,
        detail: `Gültig bis ${formatDay(c.rightsEnd)}${source}. Verlängern Sie die Rechte oder planen Sie Ersatz.`,
        creativeId: c.id,
      });
    }
  }
  return { plan, ready, atClient, inWork, shortfall, alerts };
}

export async function creativeSupply(orderId: string, today: Date, client: Db = db): Promise<Supply> {
  const [home, creatives] = await Promise.all([creativeHome(orderId, client), loadCreatives(orderId, today, client)]);
  return supplyOf(creatives, home.plan);
}

/**
 * Hinweise aller laufenden Aufträge mit Motiven – für eine Regel oder einen Zeitgeber, der daran
 * erinnert. Liest nur; wer erinnert wird und wie oft, entscheidet der Aufrufer.
 */
export async function creativeSupplyAlerts(today: Date, client: Db = db) {
  const orders = await client.order.findMany({ where: { status: { in: ["PREPARING", "ACTIVE"] }, items: { some: { domain: "META_ADS", creatives: { some: {} } } } }, select: { id: true, number: true, title: true, leadUserId: true, company: { select: { name: true } } }, orderBy: { number: "asc" } });
  const result: { orderId: string; number: string; title: string; company: string; leadUserId: string | null; alerts: SupplyAlert[] }[] = [];
  for (const order of orders) {
    const supply = await creativeSupply(order.id, today, client);
    if (supply.alerts.length) result.push({ orderId: order.id, number: order.number, title: order.title, company: order.company.name, leadUserId: order.leadUserId, alerts: supply.alerts });
  }
  return result;
}

// ── Creator und externe Produktion ──────────────────────────────────────────

export interface CreatorContractInput {
  orderId: string;
  contractId?: string | null;
  name: string;
  kind: string;
  contactInfo?: string;
  agreedWork?: string;
  /** Honorar in Cent; nur wirksam, wenn der Aufrufer Finanzen sehen darf. */
  feeCents?: number | null;
  deliveryDate?: Date | null;
  usageScope?: string;
  usageStart?: Date | null;
  usageEnd?: Date | null;
  notes?: string;
  creativeIds?: string[];
}

/** Vertrag mit einem Creator oder einer externen Produktion anlegen oder ändern. */
export async function saveCreatorContract(input: CreatorContractInput, actor: CreativeActor, opts: { mayEditFee: boolean }) {
  const name = input.name.trim();
  if (!name) throw new ActionError("Bitte den Namen angeben.", { name: "Name fehlt." });
  const kind = input.kind.trim() || "Creator";
  if (input.usageStart && input.usageEnd && input.usageEnd < input.usageStart) throw new ActionError("Die Nutzungserlaubnis endet vor ihrem Beginn.", { usageEnd: "Bitte prüfen." });
  if (input.feeCents != null && (!Number.isInteger(input.feeCents) || input.feeCents < 0)) throw new ActionError("Bitte ein gültiges Honorar angeben.", { fee: "Bitte prüfen." });
  return db.$transaction(async (tx) => {
    const home = await requireHome(input.orderId, tx);
    const companyId = home.creativeItem.order.companyId;
    const before = input.contractId ? await tx.creatorContract.findFirst({ where: { id: input.contractId, orderId: input.orderId } }) : null;
    if (input.contractId && !before) throw new ActionError("Der Vertrag wurde nicht gefunden.");
    const wanted = [...new Set(input.creativeIds ?? [])];
    if (wanted.length) {
      const found = await tx.creative.count({ where: { id: { in: wanted }, orderItem: { orderId: input.orderId } } });
      if (found !== wanted.length) throw new ActionError("Ein gewähltes Motiv gehört nicht zu diesem Auftrag.", { creativeIds: "Bitte neu wählen." });
    }
    const data = {
      name,
      kind: kind.slice(0, 80),
      contactInfo: text(input.contactInfo, 500),
      agreedWork: text(input.agreedWork, 4000),
      deliveryDate: input.deliveryDate ?? null,
      usageScope: text(input.usageScope, 2000),
      usageStart: input.usageStart ?? null,
      usageEnd: input.usageEnd ?? null,
      notes: text(input.notes, 4000),
      // Ohne Einblick in Finanzen bleibt das Honorar, wie es ist.
      ...(opts.mayEditFee && input.feeCents !== undefined ? { feeCents: input.feeCents } : {}),
    };
    const contract = before ? await tx.creatorContract.update({ where: { id: before.id }, data }) : await tx.creatorContract.create({ data: { ...data, companyId, orderId: input.orderId } });
    if (input.creativeIds !== undefined) {
      await tx.creative.updateMany({ where: { creatorContractId: contract.id, id: { notIn: wanted } }, data: { creatorContractId: null } });
      if (wanted.length) await tx.creative.updateMany({ where: { id: { in: wanted } }, data: { creatorContractId: contract.id } });
    }
    await audit(
      {
        actorUserId: actor.userId,
        actorLabel: actor.label,
        action: before ? "creator.updated" : "creator.created",
        entityType: "CreatorContract",
        entityId: contract.id,
        summary: before ? `Vertrag mit ${name} geändert` : `Vertrag mit ${name} (${kind}) angelegt`,
        before: before ? { name: before.name, agreedWork: before.agreedWork, feeCents: before.feeCents, deliveryDate: before.deliveryDate, usageScope: before.usageScope, usageStart: before.usageStart, usageEnd: before.usageEnd } : undefined,
        after: { name, agreedWork: contract.agreedWork, feeCents: contract.feeCents, deliveryDate: contract.deliveryDate, usageScope: contract.usageScope, usageStart: contract.usageStart, usageEnd: contract.usageEnd },
        companyId,
        orderId: input.orderId,
      },
      tx,
    );
    return contract;
  });
}

/** Stand eines Vertrags: beauftragen, Lieferung vermerken, abschließen, absagen. */
export async function setCreatorStatus(input: { orderId: string; contractId: string; status: CreatorStatus }, actor: CreativeActor) {
  if (!CREATOR_STATUSES.includes(input.status)) throw new ActionError("Diesen Stand gibt es nicht.");
  return db.$transaction(async (tx) => {
    const contract = await tx.creatorContract.findFirst({ where: { id: input.contractId, orderId: input.orderId } });
    if (!contract) throw new ActionError("Der Vertrag wurde nicht gefunden.");
    if (contract.status === input.status) return { changed: false, name: contract.name };
    if (input.status === "BEAUFTRAGT" || input.status === "GELIEFERT" || input.status === "ABGESCHLOSSEN") {
      if (!contract.agreedWork.trim()) throw new ActionError("Bitte halten Sie zuerst fest, welche Leistung vereinbart ist.", { agreedWork: "Vereinbarte Leistung fehlt." });
      if (!contract.deliveryDate) throw new ActionError("Bitte tragen Sie zuerst den Liefertermin ein.", { deliveryDate: "Liefertermin fehlt." });
    }
    if (input.status === "ABGESCHLOSSEN" && !contract.usageScope.trim()) throw new ActionError("Bitte halten Sie vor dem Abschluss fest, wofür das Material genutzt werden darf.", { usageScope: "Umfang der Nutzungsrechte fehlt." });
    await tx.creatorContract.update({ where: { id: contract.id }, data: { status: input.status, ...(input.status === "GELIEFERT" && !contract.rawMaterialAt ? { rawMaterialAt: new Date() } : {}) } });
    // Ein abgesagter Vertrag räumt keine Rechte ein: Die Motive hängen nicht mehr daran.
    if (input.status === "ABGESAGT") await tx.creative.updateMany({ where: { creatorContractId: contract.id }, data: { creatorContractId: null } });
    const label = CREATOR_STATUS[input.status].label;
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "creator.status", entityType: "CreatorContract", entityId: contract.id, summary: `Vertrag mit ${contract.name}: ${label}`, before: { status: contract.status }, after: { status: input.status }, companyId: contract.companyId, orderId: input.orderId }, tx);
    const title = input.status === "BEAUFTRAGT" ? `${contract.kind} beauftragt: ${contract.name}` : input.status === "GELIEFERT" ? `Rohmaterial geliefert: ${contract.name}` : input.status === "ABGESAGT" ? `Zusammenarbeit abgesagt: ${contract.name}` : null;
    if (title) await logActivity({ type: "STATUS", title, body: input.status === "BEAUFTRAGT" ? `Lieferung bis ${formatDay(contract.deliveryDate)}.` : "", orderId: input.orderId, authorUserId: actor.userId, authorLabel: actor.label, linkUrl: `/auftraege/${input.orderId}/meta-ads/creator#vertrag-${contract.id}`, linkLabel: "Vertrag ansehen" }, tx);
    return { changed: true, name: contract.name };
  });
}

/** Vermerkt, wann Rohmaterial eingegangen ist – oder nimmt den Vermerk zurück. */
export async function markRawMaterial(input: { orderId: string; contractId: string; received: boolean }, actor: CreativeActor) {
  const contract = await db.creatorContract.findFirst({ where: { id: input.contractId, orderId: input.orderId } });
  if (!contract) throw new ActionError("Der Vertrag wurde nicht gefunden.");
  if (!!contract.rawMaterialAt === input.received) return { changed: false };
  await db.creatorContract.update({ where: { id: contract.id }, data: { rawMaterialAt: input.received ? new Date() : null } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "creator.raw_material", entityType: "CreatorContract", entityId: contract.id, summary: input.received ? `Rohmaterial von ${contract.name} eingegangen` : `Eingang des Rohmaterials von ${contract.name} zurückgenommen`, companyId: contract.companyId, orderId: input.orderId });
  return { changed: true };
}

/** Entfernt einen Vertrag, der nie zustande kam. Beauftragte Verträge bleiben in der Akte. */
export async function removeCreatorContract(input: { orderId: string; contractId: string }, actor: CreativeActor) {
  const contract = await db.creatorContract.findFirst({ where: { id: input.contractId, orderId: input.orderId }, include: { _count: { select: { expenses: true } } } });
  if (!contract) return { removed: false };
  if (contract.status !== "ANGEFRAGT" && contract.status !== "ABGESAGT") throw new ActionError("Ein beauftragter Vertrag bleibt in der Akte. Sagen Sie ihn ab, wenn er nicht zustande kommt.");
  if (contract._count.expenses > 0) throw new ActionError("Zu diesem Vertrag sind Ausgaben erfasst. Er bleibt deshalb in der Akte.");
  await db.creatorContract.delete({ where: { id: contract.id } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "creator.removed", entityType: "CreatorContract", entityId: contract.id, summary: `Vertrag mit ${contract.name} entfernt`, companyId: contract.companyId, orderId: input.orderId });
  return { removed: true };
}

/** Verträge eines Auftrags. Das Honorar ist nur enthalten, wenn `withFees` gesetzt ist. */
export async function loadCreatorContracts(orderId: string, today: Date, opts: { withFees: boolean }, client: Db = db) {
  const rows = await client.creatorContract.findMany({
    where: { orderId },
    orderBy: [{ deliveryDate: { sort: "asc", nulls: "last" } }, { createdAt: "asc" }],
    include: { creatives: { select: { id: true, code: true, title: true, archivedAt: true }, orderBy: { sortOrder: "asc" } }, _count: { select: { expenses: true } } },
  });
  return rows.map((c) => ({
    id: c.id,
    name: c.name,
    kind: c.kind,
    contactInfo: c.contactInfo,
    agreedWork: c.agreedWork,
    fee: opts.withFees ? { cents: c.feeCents } : null,
    deliveryDate: c.deliveryDate,
    deliveryLate: !!c.deliveryDate && c.deliveryDate < today && !c.rawMaterialAt && (c.status === "BEAUFTRAGT" || c.status === "ANGEFRAGT"),
    rawMaterialAt: c.rawMaterialAt,
    status: (CREATOR_STATUSES as readonly string[]).includes(c.status) ? (c.status as CreatorStatus) : "ANGEFRAGT",
    usageScope: c.usageScope,
    usageStart: c.usageStart,
    usageEnd: c.usageEnd,
    usageDaysLeft: c.usageEnd ? daysBetween(today, c.usageEnd) : null,
    notes: c.notes,
    creatives: c.creatives,
    expenses: c._count.expenses,
  }));
}

export type CreatorContractView = Awaited<ReturnType<typeof loadCreatorContracts>>[number];

// ── Testkalender ────────────────────────────────────────────────────────────

export interface AdTestInput {
  orderId: string;
  testId?: string | null;
  name: string;
  hypothesis?: string;
  creativeIds: string[];
  startDate?: Date | null;
  endDate?: Date | null;
  budgetCents?: number | null;
  criterion?: string;
}

const testStatus = (status: string): TestStatus => (status === "RUNNING" || status === "DECIDED" || status === "CANCELLED" ? status : "PLANNED");

async function testOf(client: Db, orderId: string, testId: string) {
  const test = await client.adTest.findFirst({ where: { id: testId, orderItem: { orderId } }, include: { orderItem: { select: { order: { select: { companyId: true } } } } } });
  if (!test) throw new ActionError("Der Test wurde nicht gefunden.");
  return test;
}

/** Andere geplante oder laufende Tests, die im selben Zeitraum dieselbe Variante verwenden. */
async function testOverlaps(client: Db, orderId: string, test: { id?: string | null; creativeIds: string[]; startDate: Date | null; endDate: Date | null }) {
  const others = await client.adTest.findMany({ where: { orderItem: { orderId }, status: { in: ["PLANNED", "RUNNING"] }, ...(test.id ? { id: { not: test.id } } : {}), creativeIds: { hasSome: test.creativeIds } } });
  return others.filter((o) => periodsOverlap({ from: test.startDate, to: test.endDate }, { from: o.startDate, to: o.endDate }));
}

/** Test planen oder ändern. Ein entschiedener Test bleibt, wie er war. */
export async function saveAdTest(input: AdTestInput, actor: CreativeActor) {
  const name = input.name.trim();
  if (!name) throw new ActionError("Bitte dem Test einen Namen geben.", { name: "Name fehlt." });
  const creativeIds = [...new Set(input.creativeIds)];
  if (creativeIds.length < 2) throw new ActionError("Ein Test vergleicht mindestens zwei Varianten.", { creativeIds: "Bitte mindestens zwei Motive wählen." });
  if (input.startDate && input.endDate && input.endDate < input.startDate) throw new ActionError("Das Ende liegt vor dem Beginn.", { endDate: "Bitte prüfen." });
  if (input.budgetCents != null && (!Number.isInteger(input.budgetCents) || input.budgetCents < 0)) throw new ActionError("Bitte ein gültiges Budget angeben.", { budget: "Bitte prüfen." });
  return db.$transaction(async (tx) => {
    const home = await requireHome(input.orderId, tx);
    const before = input.testId ? await testOf(tx, input.orderId, input.testId) : null;
    if (before && (before.status === "DECIDED" || before.status === "CANCELLED")) throw new ActionError(before.status === "DECIDED" ? "Der Test ist entschieden und bleibt, wie er war." : "Der Test ist abgesagt.");
    const variants = await tx.creative.findMany({ where: { id: { in: creativeIds }, orderItem: { orderId: input.orderId } }, select: { id: true, code: true, archivedAt: true } });
    if (variants.length !== creativeIds.length) throw new ActionError("Eine gewählte Variante gehört nicht zu diesem Auftrag.", { creativeIds: "Bitte neu wählen." });
    const archived = variants.filter((v) => v.archivedAt);
    if (archived.length) throw new ActionError(`Motiv ${archived.map((v) => v.code).join(", ")} ist archiviert und kann nicht getestet werden.`, { creativeIds: "Archiviertes Motiv gewählt." });
    const data = { name, hypothesis: text(input.hypothesis, 2000), creativeIds, startDate: input.startDate ?? null, endDate: input.endDate ?? null, budgetCents: input.budgetCents ?? null, criterion: text(input.criterion, 1000) };
    const test = before ? await tx.adTest.update({ where: { id: before.id }, data }) : await tx.adTest.create({ data: { ...data, orderItemId: home.creativeItem.id } });
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: before ? "adtest.updated" : "adtest.created", entityType: "AdTest", entityId: test.id, summary: before ? `Test „${name}“ geändert` : `Test „${name}“ geplant (${variants.map((v) => v.code).sort().join(", ")})`, before: before ? { name: before.name, creativeIds: before.creativeIds, startDate: before.startDate, endDate: before.endDate, budgetCents: before.budgetCents, criterion: before.criterion } : undefined, after: data, companyId: home.creativeItem.order.companyId, orderId: input.orderId }, tx);
    const overlaps = await testOverlaps(tx, input.orderId, { id: test.id, creativeIds, startDate: test.startDate, endDate: test.endDate });
    const codeOf = new Map(variants.map((v) => [v.id, v.code]));
    const warnings = overlaps.map((o) => `„${o.name}“ verwendet im selben Zeitraum ${o.creativeIds.filter((id) => codeOf.has(id)).map((id) => codeOf.get(id)).join(", ")} – die Ergebnisse lassen sich dann nicht trennen.`);
    return { test, created: !before, warnings };
  });
}

/**
 * Vermerkt den Start eines Tests. Voraussetzung: Hypothese, Erfolgskriterium, Laufzeit und
 * einsatzbereite Varianten. Die Anzeigen selbst laufen im Werbekonto – hier wird nichts geschaltet.
 */
export async function startAdTest(input: { orderId: string; testId: string; today: Date }, actor: CreativeActor) {
  const test = await testOf(db, input.orderId, input.testId);
  if (test.status === "RUNNING") return { changed: false, name: test.name, nowLive: [] as string[] };
  if (test.status !== "PLANNED") throw new ActionError("Nur ein geplanter Test lässt sich starten.");
  const missing: Record<string, string> = {};
  if (!test.hypothesis.trim()) missing.hypothesis = "Hypothese fehlt.";
  if (!test.criterion.trim()) missing.criterion = "Erfolgskriterium fehlt.";
  if (!test.startDate) missing.startDate = "Beginn fehlt.";
  if (!test.endDate) missing.endDate = "Ende fehlt.";
  if (Object.keys(missing).length) throw new ActionError("Vor dem Start braucht der Test Hypothese, Erfolgskriterium und Laufzeit – sonst lässt sich später nichts entscheiden.", missing);
  const creatives = (await loadCreatives(input.orderId, input.today)).filter((c) => test.creativeIds.includes(c.id));
  if (creatives.length < 2) throw new ActionError("Ein Test vergleicht mindestens zwei Varianten.");
  const notReady = creatives.filter((c) => !c.ready);
  if (notReady.length) throw new ActionError(`Noch nicht einsatzbereit: ${notReady.map((c) => `${c.code} (${c.rightsExpired ? "Nutzungsrechte abgelaufen" : stageLabel(c.stage)})`).join(", ")}. Getestet wird nur, was der Kunde freigegeben hat.`);
  const nowLive = creatives.filter((c) => c.stage === "APPROVED");
  await db.$transaction(async (tx) => {
    await tx.adTest.update({ where: { id: test.id }, data: { status: "RUNNING" } });
    if (nowLive.length) await tx.creative.updateMany({ where: { id: { in: nowLive.map((c) => c.id) } }, data: { stage: "LIVE" } });
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "adtest.started", entityType: "AdTest", entityId: test.id, summary: `Test „${test.name}“ läuft (${creatives.map((c) => c.code).join(", ")})`, before: { status: "PLANNED" }, after: { status: "RUNNING", nowLive: nowLive.map((c) => c.code) }, companyId: test.orderItem.order.companyId, orderId: input.orderId }, tx);
    await logActivity({ type: "STATUS", title: `Test läuft: ${test.name}`, body: `${test.hypothesis}\nVarianten: ${creatives.map((c) => `${c.code} ${c.title}`).join(", ")} · ${formatPeriod(test.startDate, test.endDate)}`, orderId: input.orderId, authorUserId: actor.userId, authorLabel: actor.label, linkUrl: `/auftraege/${input.orderId}/meta-ads/tests#test-${test.id}`, linkLabel: "Test ansehen" }, tx);
  });
  return { changed: true, name: test.name, nowLive: nowLive.map((c) => c.code) };
}

/** Hält die Entscheidung fest. Sie steht danach im Verlauf des Auftrags unter den Entscheidungen. */
export async function decideAdTest(input: { orderId: string; testId: string; decision: string }, actor: CreativeActor) {
  const decision = input.decision.trim();
  if (!decision) throw new ActionError("Bitte halten Sie fest, was entschieden wurde und warum.", { decision: "Entscheidung fehlt." });
  const test = await testOf(db, input.orderId, input.testId);
  if (test.status === "DECIDED" && test.decision === decision) return { changed: false, name: test.name };
  if (test.status !== "RUNNING") throw new ActionError(test.status === "DECIDED" ? "Der Test ist bereits entschieden." : "Entschieden wird ein Test, der gelaufen ist.");
  await db.$transaction(async (tx) => {
    await tx.adTest.update({ where: { id: test.id }, data: { status: "DECIDED", decision } });
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "adtest.decided", entityType: "AdTest", entityId: test.id, summary: `Test „${test.name}“ entschieden`, before: { status: test.status }, after: { status: "DECIDED", decision }, companyId: test.orderItem.order.companyId, orderId: input.orderId }, tx);
    await logActivity({ type: "DECISION", title: `Test entschieden: ${test.name}`, body: decision, orderId: input.orderId, authorUserId: actor.userId, authorLabel: actor.label, linkUrl: `/auftraege/${input.orderId}/meta-ads/tests#test-${test.id}`, linkLabel: "Test ansehen" }, tx);
  });
  return { changed: true, name: test.name };
}

export async function cancelAdTest(input: { orderId: string; testId: string }, actor: CreativeActor) {
  const test = await testOf(db, input.orderId, input.testId);
  if (test.status === "CANCELLED") return { changed: false, name: test.name };
  if (test.status === "DECIDED") throw new ActionError("Der Test ist entschieden und bleibt, wie er war.");
  await db.adTest.update({ where: { id: test.id }, data: { status: "CANCELLED" } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "adtest.cancelled", entityType: "AdTest", entityId: test.id, summary: `Test „${test.name}“ abgesagt`, before: { status: test.status }, after: { status: "CANCELLED" }, companyId: test.orderItem.order.companyId, orderId: input.orderId });
  return { changed: true, name: test.name };
}

/** Tests eines Auftrags, der Reihe nach: laufende und geplante zuerst. */
export async function loadAdTests(orderId: string, today: Date, client: Db = db) {
  const [tests, creatives] = await Promise.all([
    client.adTest.findMany({ where: { orderItem: { orderId } }, orderBy: [{ startDate: { sort: "asc", nulls: "last" } }, { createdAt: "asc" }] }),
    client.creative.findMany({ where: { orderItem: { orderId } }, select: { id: true, code: true, title: true } }),
  ]);
  const byId = new Map(creatives.map((c) => [c.id, c]));
  const active = tests.filter((t) => t.status === "PLANNED" || t.status === "RUNNING");
  return tests.map((t) => {
    const status = testStatus(t.status);
    const clashes = status === "PLANNED" || status === "RUNNING" ? active.filter((o) => o.id !== t.id && o.creativeIds.some((id) => t.creativeIds.includes(id)) && periodsOverlap({ from: t.startDate, to: t.endDate }, { from: o.startDate, to: o.endDate })).map((o) => o.name) : [];
    return {
      id: t.id,
      name: t.name,
      hypothesis: t.hypothesis,
      criterion: t.criterion,
      decision: t.decision,
      status,
      startDate: t.startDate,
      endDate: t.endDate,
      budgetCents: t.budgetCents,
      creativeIds: t.creativeIds,
      variants: t.creativeIds.map((id) => byId.get(id)).filter((c): c is NonNullable<typeof c> => !!c),
      /** Die Laufzeit ist vorbei, entschieden ist noch nichts. */
      awaitingDecision: status === "RUNNING" && !!t.endDate && t.endDate < today,
      clashes,
    };
  });
}

export type AdTestView = Awaited<ReturnType<typeof loadAdTests>>[number];

// ── Ergebnisse je Motiv ─────────────────────────────────────────────────────

export interface ResultValues {
  impressions: number | null;
  reach: number | null;
  clicks: number | null;
  costCents: number | null;
  conversions: number | null;
  conversionValueCents: number | null;
}

const RESULT_FIELDS = ["impressions", "reach", "clicks", "costCents", "conversions", "conversionValueCents"] as const;

export interface ResultRow extends ResultValues {
  id: string;
  from: Date;
  to: Date;
  source: string;
  updatedAt: Date;
  /** Von Hand am Motiv gepflegt (änderbar) – im Unterschied zu importierten Tageswerten. */
  manual: boolean;
}

export interface ResultSummary extends ResultValues {
  rows: ResultRow[];
  from: Date;
  to: Date;
  /** Wann der jüngste Wert eingetragen oder importiert wurde. */
  dataAsOf: Date;
  sources: string[];
}

const scopeOf = (creativeId: string) => `creative:${creativeId}`;
const known = (a: number | null, b: number | null) => (a === null ? b : b === null ? a : a + b);

/** Ergebnisse je Motiv. Unbekannte Werte bleiben unbekannt (`null`) – auch in der Summe, wenn kein Zeitraum sie kennt. */
export async function creativeResults(creativeIds: string[], client: Db = db): Promise<Map<string, ResultSummary>> {
  const map = new Map<string, ResultSummary>();
  if (creativeIds.length === 0) return map;
  const rows = await client.metricDaily.findMany({ where: { creativeId: { in: creativeIds } }, orderBy: [{ date: "desc" }, { entityKey: "desc" }] });
  for (const row of rows) {
    if (!row.creativeId) continue;
    const manual = row.scopeKey === scopeOf(row.creativeId);
    const from = manual ? (parseDay(row.entityKey) ?? row.date) : row.date;
    const entry: ResultRow = { id: row.id, from, to: row.date, source: row.source, updatedAt: row.updatedAt, manual, impressions: row.impressions, reach: row.reach, clicks: row.clicks, costCents: row.costCents, conversions: row.conversions, conversionValueCents: row.conversionValueCents };
    const summary = map.get(row.creativeId);
    if (!summary) {
      map.set(row.creativeId, { rows: [entry], from, to: row.date, dataAsOf: row.updatedAt, sources: [row.source], impressions: row.impressions, reach: row.reach, clicks: row.clicks, costCents: row.costCents, conversions: row.conversions, conversionValueCents: row.conversionValueCents });
      continue;
    }
    summary.rows.push(entry);
    if (from < summary.from) summary.from = from;
    if (row.date > summary.to) summary.to = row.date;
    if (row.updatedAt > summary.dataAsOf) summary.dataAsOf = row.updatedAt;
    if (!summary.sources.includes(row.source)) summary.sources.push(row.source);
    // Reichweite verschiedener Zeiträume lässt sich nicht addieren (dieselben Personen zählen
    // mehrfach) – sie bleibt nur bei genau einem Zeitraum bekannt.
    for (const field of RESULT_FIELDS) summary[field] = field === "reach" ? null : known(summary[field], row[field]);
  }
  return map;
}

/**
 * Ergebnis eines Motivs für einen Zeitraum von Hand festhalten oder berichtigen. Leere Felder
 * bleiben unbekannt. Zeiträume eines Motivs dürfen sich nicht überschneiden – sonst zählte
 * dieselbe Auslieferung doppelt.
 */
export async function saveCreativeResult(input: { orderId: string; creativeId: string; metricId?: string | null; from: Date; to: Date; values: ResultValues; today: Date }, actor: CreativeActor) {
  if (input.to < input.from) throw new ActionError("Das Ende liegt vor dem Beginn.", { to: "Bitte prüfen." });
  if (input.to > input.today) throw new ActionError("Für Tage in der Zukunft gibt es noch keine Ergebnisse.", { to: "Liegt in der Zukunft." });
  for (const field of RESULT_FIELDS) {
    const value = input.values[field];
    if (value !== null && (!Number.isInteger(value) || value < 0)) throw new ActionError("Ergebnisse sind ganze, nicht negative Zahlen.", { [field]: "Bitte prüfen." });
  }
  if (RESULT_FIELDS.every((f) => input.values[f] === null)) throw new ActionError("Bitte mindestens einen Wert angeben. Ein Zeitraum ohne bekannte Werte braucht keinen Eintrag.");
  const { clicks, impressions, reach } = input.values;
  if (clicks !== null && impressions !== null && clicks > impressions) throw new ActionError("Es kann nicht mehr Klicks als Impressionen geben.", { clicks: "Mehr als Impressionen." });
  if (reach !== null && impressions !== null && reach > impressions) throw new ActionError("Die Reichweite kann nicht über den Impressionen liegen.", { reach: "Mehr als Impressionen." });
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Creative" WHERE id = ${input.creativeId} FOR UPDATE`;
    const row = await creativeOf(tx, input.orderId, input.creativeId);
    const scopeKey = scopeOf(row.id);
    const existing = await tx.metricDaily.findMany({ where: { platform: "META_ADS", scopeKey } });
    const edited = input.metricId ? existing.find((e) => e.id === input.metricId) : null;
    if (input.metricId && !edited) throw new ActionError("Der Eintrag wurde nicht gefunden. Bitte laden Sie die Seite neu.");
    const same = existing.find((e) => isoDay(e.date) === isoDay(input.to) && e.entityKey === isoDay(input.from));
    const target = edited ?? same ?? null;
    const clash = existing.find((e) => e.id !== target?.id && periodsOverlap({ from: input.from, to: input.to }, { from: parseDay(e.entityKey) ?? e.date, to: e.date }));
    if (clash) throw new ActionError(`Für ${formatPeriod(parseDay(clash.entityKey) ?? clash.date, clash.date)} gibt es bereits ein Ergebnis. Zeiträume dürfen sich nicht überschneiden – berichtigen Sie den vorhandenen Eintrag.`, { from: "Überschneidet sich." });
    const data = { date: input.to, entityKey: isoDay(input.from), ...input.values, source: "MANUAL", importBatchId: null };
    const saved = target ? await tx.metricDaily.update({ where: { id: target.id }, data }) : await tx.metricDaily.create({ data: { platform: "META_ADS", scopeKey, creativeId: row.id, entityLabel: `Motiv ${row.code}`, ...data } });
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: target ? "creative.result_corrected" : "creative.result_added", entityType: "MetricDaily", entityId: saved.id, summary: `Ergebnis zu Motiv ${row.code} für ${formatPeriod(input.from, input.to)} ${target ? "berichtigt" : "eingetragen"}`, before: target ? Object.fromEntries(RESULT_FIELDS.map((f) => [f, target[f]])) : undefined, after: input.values, companyId: row.orderItem.order.companyId, orderId: input.orderId }, tx);
    return { id: saved.id, created: !target };
  });
}

export async function deleteCreativeResult(input: { orderId: string; creativeId: string; metricId: string }, actor: CreativeActor) {
  const row = await creativeOf(db, input.orderId, input.creativeId);
  const metric = await db.metricDaily.findFirst({ where: { id: input.metricId, creativeId: row.id, scopeKey: scopeOf(row.id) } });
  if (!metric) return { removed: false };
  await db.metricDaily.delete({ where: { id: metric.id } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "creative.result_removed", entityType: "MetricDaily", entityId: metric.id, summary: `Ergebnis zu Motiv ${row.code} für ${formatPeriod(parseDay(metric.entityKey) ?? metric.date, metric.date)} entfernt`, before: Object.fromEntries(RESULT_FIELDS.map((f) => [f, metric[f]])), companyId: row.orderItem.order.companyId, orderId: input.orderId });
  return { removed: true };
}

// ── Aufgabenpaket ───────────────────────────────────────────────────────────

/** Die sechs Abschnitte der Arbeit an einer Kampagne und die Aufgaben der Vorlage, die dazugehören. */
export const PACKAGE_PHASES = [
  { key: "material", label: "Materialprüfung", templateKeys: [] as string[], title: "Rohmaterial sichten und prüfen", estimateMinutes: 30 },
  { key: "production", label: "Produktion", templateKeys: ["concept", "produce"], title: "Motive produzieren", estimateMinutes: 360 },
  { key: "tracking", label: "Tracking", templateKeys: ["request_access", "pixel_check"], title: "Pixel und Ereignisse prüfen", estimateMinutes: 90 },
  { key: "approval", label: "Freigabe", templateKeys: ["creative_approval"], title: "Motive zur Freigabe vorlegen", estimateMinutes: 30 },
  { key: "start", label: "Start", templateKeys: ["launch"], title: "Freigegebene Kampagne im Werbekonto anlegen", estimateMinutes: 120 },
  { key: "evaluation", label: "Auswertung", templateKeys: ["creative_check", "audience_check", "report"], title: "Ergebnisse der Motive auswerten", estimateMinutes: 60 },
] as const;
export type PackagePhaseKey = (typeof PACKAGE_PHASES)[number]["key"];

const PACKAGE_SOURCE = "META_PACKAGE";

export interface PackagePhase {
  key: PackagePhaseKey;
  label: string;
  tasks: { id: string; title: string; status: string; assignee: string | null; dueDate: Date | null }[];
  done: number;
  total: number;
  /** Zusatz aus dem Zustand des Auftrags, zum Beispiel „Rohmaterial geprüft“. */
  fact: { text: string; tone: "ok" | "warn" | "bad" | "open" } | null;
  state: "done" | "open" | "empty";
}

/** Stand des Aufgabenpakets: je Abschnitt die Aufgaben und was der Auftrag dazu bereits zeigt. */
export async function taskPackage(orderId: string, client: Db = db): Promise<PackagePhase[]> {
  const keys = PACKAGE_PHASES.flatMap((p) => p.templateKeys);
  const [tasks, materials, grants, openApprovals] = await Promise.all([
    client.task.findMany({
      where: { orderId, status: { not: "CANCELLED" }, OR: [{ sourceType: PACKAGE_SOURCE }, { templateKey: { in: keys }, orderItem: { is: { domain: "META_ADS" } } }] },
      orderBy: [{ dueDate: { sort: "asc", nulls: "last" } }, { sortOrder: "asc" }],
      select: { id: true, title: true, status: true, dueDate: true, templateKey: true, sourceType: true, sourceId: true, assignee: { select: { name: true } } },
    }),
    client.materialRequest.findMany({ where: { orderId, orderItem: { is: { domain: "META_ADS" } } }, select: { status: true, required: true } }),
    client.accessGrant.findMany({ where: { orderId, kind: "META_BUSINESS" }, select: { status: true } }),
    client.approvalRequest.count({ where: { orderId, status: "OPEN", items: { some: { proofVersion: { proof: { creativeId: { not: null } } } } } } }),
  ]);
  return PACKAGE_PHASES.map((phase) => {
    const own = tasks.filter((t) => (t.sourceType === PACKAGE_SOURCE ? t.sourceId === phase.key : !!t.templateKey && (phase.templateKeys as readonly string[]).includes(t.templateKey)));
    const done = own.filter((t) => t.status === "DONE").length;
    let fact: PackagePhase["fact"] = null;
    if (phase.key === "material" && materials.length) {
      const open = materials.filter((m) => m.required && m.status !== "CHECKED" && m.status !== "NOT_AVAILABLE").length;
      fact = open ? { text: `${plural(open, "Anforderung", "Anforderungen")} offen`, tone: "warn" } : { text: "Rohmaterial geprüft", tone: "ok" };
    }
    if (phase.key === "tracking" && grants.length) {
      const active = grants.every((g) => g.status === "ACTIVE");
      fact = active ? { text: "Kontozugang besteht", tone: "ok" } : { text: "Kontozugang fehlt", tone: "bad" };
    }
    if (phase.key === "approval" && openApprovals) fact = { text: `${plural(openApprovals, "Freigabe", "Freigaben")} beim Kunden`, tone: "warn" };
    const state: PackagePhase["state"] = own.length === 0 ? (fact?.tone === "ok" ? "done" : "empty") : done === own.length ? "done" : "open";
    return { key: phase.key, label: phase.label, tasks: own.map((t) => ({ id: t.id, title: t.title, status: t.status, assignee: t.assignee?.name ?? null, dueDate: t.dueDate })), done, total: own.length, fact, state };
  });
}

/**
 * Ergänzt für Abschnitte ohne Aufgabe je eine Aufgabe. Wiederholtes Aufrufen legt nichts doppelt
 * an: Jede ergänzte Aufgabe trägt ihren Abschnitt als Herkunft.
 */
export async function ensureTaskPackage(input: { orderId: string; phases?: PackagePhaseKey[]; assigneeId?: string | null; dueDate?: Date | null }, actor: CreativeActor) {
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${input.orderId} FOR UPDATE`;
    const home = await requireHome(input.orderId, tx);
    const current = await taskPackage(input.orderId, tx);
    const wanted = current.filter((p) => p.total === 0 && p.state !== "done" && (!input.phases || input.phases.includes(p.key)));
    if (input.assigneeId && wanted.length) await assertTeamMember(tx, input.orderId, input.assigneeId);
    const created: string[] = [];
    for (const phase of wanted) {
      const def = PACKAGE_PHASES.find((p) => p.key === phase.key)!;
      await createTask({ orderId: input.orderId, orderItemId: home.creativeItem.id, title: def.title, estimateMinutes: def.estimateMinutes, assigneeId: input.assigneeId ?? null, dueDate: input.dueDate ?? null, sourceType: PACKAGE_SOURCE, sourceId: def.key }, actor, tx);
      created.push(def.label);
    }
    if (created.length) await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "creative.package_completed", entityType: "Order", entityId: input.orderId, summary: `Aufgabenpaket Meta Ads ergänzt: ${created.join(", ")}`, companyId: home.creativeItem.order.companyId, orderId: input.orderId }, tx);
    return { created };
  });
}
