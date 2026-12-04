import "server-only";
import { randomUUID } from "node:crypto";
import type { Prisma } from "@/generated/prisma/client";
import { portalOrderScope, type PortalViewer } from "@/lib/access";
import { checkGoogleCopy, formatKeyword, isHttpUrl, parseKeywordLine, type CopyDraft, type Keyword } from "@/lib/ad-limits";
import { audit, changedFields } from "@/lib/audit";
import { addDays, daysBetween, endOfMonth, formatDay, isoDay, parseDay, startOfMonth } from "@/lib/dates";
import { db, type Db } from "@/lib/db";
import { ActionError } from "@/lib/errors";
import { formatMoney } from "@/lib/money";
import { logActivity } from "@/server/activity";
import type { AdsActor, DayTotal, PeriodTotals } from "@/server/ads-data";
import { addProofVersion, createProof, requestApproval } from "@/server/approvals";
import { createTask } from "@/server/tasks";

// Arbeitsbereich für Werbung: Kampagnenplan, Anzeigentexte, Prüfprotokolle, Budgetplan,
// Optimierungsjournal und Anfragequalität. Alles hier ist Planung und Dokumentation in der
// eigenen Datenbank. Nichts wird an ein Werbekonto übertragen, nichts veröffentlicht und kein
// Werbebudget ausgegeben – dafür gibt es in dieser Anwendung keinen Schreibweg.

const who = (actor: AdsActor) => ({ actorUserId: actor.userId, actorLabel: actor.label });

async function feeItem(client: Db, orderId: string, orderItemId: string) {
  const item = await client.orderItem.findFirst({
    where: { id: orderItemId, orderId, domain: { in: ["GOOGLE_ADS", "META_ADS"] }, costKind: "FEE" },
    select: { id: true, title: true, domain: true, status: true, order: { select: { id: true, companyId: true, number: true } } },
  });
  if (!item) throw new ActionError("Die Leistung gehört nicht zu diesem Auftrag.");
  if (item.status === "CANCELLED") throw new ActionError("Die Leistung ist storniert.");
  return item;
}

function reorder<T extends { id: string }>(list: T[], id: string, direction: "up" | "down"): T[] | null {
  const index = list.findIndex((x) => x.id === id);
  const target = direction === "up" ? index - 1 : index + 1;
  if (index < 0 || target < 0 || target >= list.length) return null;
  const next = [...list];
  [next[index], next[target]] = [next[target], next[index]];
  return next;
}

function keywordList(lines: string[], field: string, what: string): Keyword[] {
  const out: Keyword[] = [];
  const seen = new Set<string>();
  lines.forEach((raw, index) => {
    const parsed = parseKeywordLine(raw);
    if (!parsed) return;
    if ("error" in parsed) throw new ActionError(`${what}, Zeile ${index + 1}: ${parsed.error}`, { [field]: `Zeile ${index + 1}: ${parsed.error}` });
    const key = `${parsed.match}|${parsed.text}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(parsed);
  });
  if (out.length > 300) throw new ActionError(`${what}: höchstens 300 Einträge je Liste.`, { [field]: "Zu viele Einträge." });
  return out;
}

// ── Kampagnenplan ───────────────────────────────────────────────────────────

export const CAMPAIGN_STATUSES = ["PLANNED", "LIVE", "PAUSED", "ENDED", "ARCHIVED"] as const;
export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];

export interface CampaignInput {
  orderId: string;
  orderItemId: string;
  campaignId?: string | null;
  name: string;
  channel?: string;
  goal?: string;
  regions?: string;
  /** Geplantes Tagesbudget. Ein Planwert – im Werbekonto wird nichts gesetzt. */
  dailyBudgetCents: number | null;
  notes?: string;
  negativeLines?: string[];
}

export async function saveCampaign(input: CampaignInput, actor: AdsActor) {
  const name = input.name.trim();
  if (!name) throw new ActionError("Bitte der Kampagne einen Namen geben.", { name: "Name fehlt." });
  if (input.dailyBudgetCents !== null && (!Number.isInteger(input.dailyBudgetCents) || input.dailyBudgetCents < 0)) throw new ActionError("Das Tagesbudget ist kein gültiger Betrag.", { dailyBudget: "Bitte prüfen." });
  const negatives = keywordList(input.negativeLines ?? [], "negatives", "Ausschließende Keywords").map(formatKeyword);
  return db.$transaction(async (tx) => {
    const item = await feeItem(tx, input.orderId, input.orderItemId);
    const twin = await tx.campaign.findFirst({ where: { orderItemId: item.id, name: { equals: name, mode: "insensitive" }, status: { not: "ARCHIVED" }, ...(input.campaignId ? { id: { not: input.campaignId } } : {}) } });
    if (twin) throw new ActionError(`Eine Kampagne „${twin.name}“ gibt es in diesem Plan bereits.`, { name: "Dieser Name ist schon vergeben." });
    const data = { name, channel: input.channel?.trim() || "Suche", goal: input.goal?.trim() ?? "", regions: input.regions?.trim() ?? "", dailyBudgetCents: input.dailyBudgetCents, notes: input.notes?.trim() ?? "", negatives };
    if (input.campaignId) {
      const before = await tx.campaign.findFirst({ where: { id: input.campaignId, orderItemId: item.id } });
      if (!before) throw new ActionError("Die Kampagne wurde nicht gefunden.");
      const campaign = await tx.campaign.update({ where: { id: before.id }, data });
      const diff = changedFields(before as unknown as Record<string, unknown>, data);
      if (diff) await audit({ ...who(actor), action: "ads.campaign_changed", entityType: "Campaign", entityId: campaign.id, summary: `Kampagne „${campaign.name}“ im Plan geändert`, before: diff.before, after: diff.after, companyId: item.order.companyId, orderId: item.order.id }, tx);
      return { campaign, created: false };
    }
    const sortOrder = await tx.campaign.count({ where: { orderItemId: item.id } });
    const campaign = await tx.campaign.create({ data: { ...data, orderItemId: item.id, sortOrder, status: "PLANNED" } });
    await audit({ ...who(actor), action: "ads.campaign_planned", entityType: "Campaign", entityId: campaign.id, summary: `Kampagne „${campaign.name}“ in den Plan aufgenommen`, after: data, companyId: item.order.companyId, orderId: item.order.id }, tx);
    return { campaign, created: true };
  });
}

/**
 * Stand einer Kampagne im Plan. „LIVE“ ist ein Vermerk von Hand: Die Kampagne wurde im Werbekonto
 * angelegt und gestartet – das Panel selbst startet nichts.
 */
export async function setCampaignStatus(input: { orderId: string; campaignId: string; status: CampaignStatus }, actor: AdsActor) {
  return db.$transaction(async (tx) => {
    const campaign = await tx.campaign.findFirst({
      where: { id: input.campaignId, orderItem: { orderId: input.orderId } },
      include: { orderItem: { select: { order: { select: { companyId: true } } } }, adGroups: { include: { adCopies: { include: { proof: { select: { status: true } } } } } } },
    });
    if (!campaign) throw new ActionError("Die Kampagne wurde nicht gefunden.");
    if (campaign.status === input.status) return { campaign, changed: false };
    const copies = campaign.adGroups.flatMap((g) => g.adCopies);
    if (input.status === "LIVE" && !copies.some((c) => copyState(c) === "APPROVED")) throw new ActionError("Für diese Kampagne ist noch kein Anzeigentext vom Kunden freigegeben. Vermerken Sie den Start erst nach der Freigabe.");
    if (input.status === "ARCHIVED" && copies.some((c) => copyState(c) === "IN_REVIEW")) throw new ActionError("Ein Anzeigentext dieser Kampagne liegt dem Kunden gerade zur Freigabe vor. Ziehen Sie die Freigabe zuerst zurück.");
    const updated = await tx.campaign.update({ where: { id: campaign.id }, data: { status: input.status } });
    await audit({ ...who(actor), action: "ads.campaign_status", entityType: "Campaign", entityId: campaign.id, summary: `Kampagne „${campaign.name}“: Stand im Plan von ${campaign.status} auf ${input.status} gesetzt`, before: { status: campaign.status }, after: { status: input.status }, companyId: campaign.orderItem.order.companyId, orderId: input.orderId }, tx);
    if (input.status === "LIVE") await logActivity({ type: "STATUS", title: `Kampagne „${campaign.name}“ als gestartet vermerkt`, body: "Die Kampagne wurde von Hand im Werbekonto angelegt und gestartet. Hier ist nur der Stand festgehalten.", orderId: input.orderId, authorUserId: actor.userId, authorLabel: actor.label }, tx);
    return { campaign: updated, changed: true };
  });
}

export async function moveCampaign(input: { orderId: string; campaignId: string; direction: "up" | "down" }) {
  return db.$transaction(async (tx) => {
    const campaign = await tx.campaign.findFirst({ where: { id: input.campaignId, orderItem: { orderId: input.orderId } }, select: { orderItemId: true } });
    if (!campaign) throw new ActionError("Die Kampagne wurde nicht gefunden.");
    const list = await tx.campaign.findMany({ where: { orderItemId: campaign.orderItemId }, orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }], select: { id: true, status: true } });
    // Verschoben wird innerhalb der sichtbaren (nicht archivierten) Kampagnen.
    const visible = list.filter((c) => c.status !== "ARCHIVED");
    const next = reorder(visible, input.campaignId, input.direction);
    if (!next) return { moved: false };
    const order = [...next, ...list.filter((c) => c.status === "ARCHIVED")];
    for (const [index, entry] of order.entries()) await tx.campaign.update({ where: { id: entry.id }, data: { sortOrder: index } });
    return { moved: true };
  });
}

export interface AdGroupInput {
  orderId: string;
  campaignId: string;
  adGroupId?: string | null;
  name: string;
  /** Suchintention: Was will jemand, der so sucht? */
  intent?: string;
  landingUrl?: string;
  keywordLines: string[];
  negativeLines?: string[];
}

export async function saveAdGroup(input: AdGroupInput, actor: AdsActor) {
  const name = input.name.trim();
  if (!name) throw new ActionError("Bitte der Anzeigengruppe einen Namen geben.", { name: "Name fehlt." });
  const landingUrl = input.landingUrl?.trim() ?? "";
  if (landingUrl && !isHttpUrl(landingUrl)) throw new ActionError("Die Zielseite braucht eine vollständige Adresse, zum Beispiel https://www.beispiel.example/leistung.", { landingUrl: "Bitte mit https:// angeben." });
  const keywords = keywordList(input.keywordLines, "keywords", "Keywords");
  const negatives = keywordList(input.negativeLines ?? [], "negatives", "Ausschließende Keywords");
  const clash = keywords.find((k) => negatives.some((n) => n.text === k.text));
  if (clash) throw new ActionError(`„${clash.text}“ steht zugleich bei den Keywords und bei den ausschließenden Keywords.`, { negatives: `„${clash.text}“ ist auch ein Keyword dieser Gruppe.` });
  return db.$transaction(async (tx) => {
    const campaign = await tx.campaign.findFirst({ where: { id: input.campaignId, orderItem: { orderId: input.orderId } }, include: { orderItem: { select: { order: { select: { companyId: true } } } } } });
    if (!campaign) throw new ActionError("Die Kampagne wurde nicht gefunden.");
    if (campaign.status === "ARCHIVED") throw new ActionError("Die Kampagne ist archiviert. Holen Sie sie zuerst in den Plan zurück.");
    const twin = await tx.adGroup.findFirst({ where: { campaignId: campaign.id, name: { equals: name, mode: "insensitive" }, ...(input.adGroupId ? { id: { not: input.adGroupId } } : {}) } });
    if (twin) throw new ActionError(`Eine Anzeigengruppe „${twin.name}“ gibt es in dieser Kampagne bereits.`, { name: "Dieser Name ist schon vergeben." });
    const data = { name, intent: input.intent?.trim() ?? "", landingUrl, keywords: keywords as unknown as Prisma.InputJsonValue, negatives: negatives.map(formatKeyword) };
    const base = { ...who(actor), entityType: "AdGroup", companyId: campaign.orderItem.order.companyId, orderId: input.orderId };
    if (input.adGroupId) {
      const before = await tx.adGroup.findFirst({ where: { id: input.adGroupId, campaignId: campaign.id } });
      if (!before) throw new ActionError("Die Anzeigengruppe wurde nicht gefunden.");
      const group = await tx.adGroup.update({ where: { id: before.id }, data });
      const diff = changedFields(before as unknown as Record<string, unknown>, data as unknown as Record<string, unknown>);
      if (diff) await audit({ ...base, action: "ads.group_changed", entityId: group.id, summary: `Anzeigengruppe „${group.name}“ (${campaign.name}) im Plan geändert`, before: diff.before, after: diff.after }, tx);
      return { group, created: false };
    }
    const sortOrder = await tx.adGroup.count({ where: { campaignId: campaign.id } });
    const group = await tx.adGroup.create({ data: { ...data, campaignId: campaign.id, sortOrder } });
    await audit({ ...base, action: "ads.group_planned", entityId: group.id, summary: `Anzeigengruppe „${group.name}“ in „${campaign.name}“ angelegt`, after: data }, tx);
    return { group, created: true };
  });
}

export async function moveAdGroup(input: { orderId: string; adGroupId: string; direction: "up" | "down" }) {
  return db.$transaction(async (tx) => {
    const group = await tx.adGroup.findFirst({ where: { id: input.adGroupId, campaign: { orderItem: { orderId: input.orderId } } }, select: { campaignId: true } });
    if (!group) throw new ActionError("Die Anzeigengruppe wurde nicht gefunden.");
    const list = await tx.adGroup.findMany({ where: { campaignId: group.campaignId }, orderBy: [{ sortOrder: "asc" }, { id: "asc" }], select: { id: true } });
    const next = reorder(list, input.adGroupId, input.direction);
    if (!next) return { moved: false };
    for (const [index, entry] of next.entries()) await tx.adGroup.update({ where: { id: entry.id }, data: { sortOrder: index } });
    return { moved: true };
  });
}

/** Entfernt eine Anzeigengruppe samt ihren Textentwürfen aus dem Plan. Bereits erteilte Freigaben bleiben im Freigabecenter erhalten. */
export async function removeAdGroup(input: { orderId: string; adGroupId: string }, actor: AdsActor) {
  return db.$transaction(async (tx) => {
    const group = await tx.adGroup.findFirst({
      where: { id: input.adGroupId, campaign: { orderItem: { orderId: input.orderId } } },
      include: { campaign: { select: { name: true, orderItem: { select: { order: { select: { companyId: true } } } } } }, adCopies: { include: { proof: { select: { status: true } } } } },
    });
    if (!group) return { removed: false };
    if (group.adCopies.some((c) => copyState(c) === "IN_REVIEW")) throw new ActionError("Ein Anzeigentext dieser Gruppe liegt dem Kunden gerade zur Freigabe vor. Ziehen Sie die Freigabe zuerst zurück.");
    await tx.adGroup.delete({ where: { id: group.id } });
    await audit({ ...who(actor), action: "ads.group_removed", entityType: "AdGroup", entityId: group.id, summary: `Anzeigengruppe „${group.name}“ (${group.campaign.name}) mit ${group.adCopies.length} ${group.adCopies.length === 1 ? "Text" : "Texten"} aus dem Plan entfernt`, before: { name: group.name, intent: group.intent, landingUrl: group.landingUrl, keywords: group.keywords, negatives: group.negatives }, companyId: group.campaign.orderItem.order.companyId, orderId: input.orderId }, tx);
    return { removed: true };
  });
}

// ── Anzeigentexte ───────────────────────────────────────────────────────────

export type CopyState = "DRAFT" | "IN_REVIEW" | "APPROVED" | "CHANGES_REQUESTED";

/**
 * Stand eines Anzeigentexts. Maßgeblich ist das Freigabecenter: Wird eine Freigabe dort
 * zurückgezogen, ist der Text wieder ein Entwurf – auch wenn am Text noch „liegt beim Kunden“ steht.
 */
export function copyState(copy: { status: string; proof?: { status: string } | null }): CopyState {
  if (copy.proof?.status === "IN_REVIEW") return "IN_REVIEW";
  if (copy.status === "APPROVED" || copy.status === "CHANGES_REQUESTED") return copy.status;
  return "DRAFT";
}

export function copyContent(copy: CopyDraft): CopyDraft {
  return {
    headlines: copy.headlines.map((t) => t.trim()).filter(Boolean),
    descriptions: copy.descriptions.map((t) => t.trim()).filter(Boolean),
    path1: copy.path1.trim(),
    path2: copy.path2.trim(),
    finalUrl: copy.finalUrl.trim(),
  };
}

/** Fassung, wie sie als Version im Freigabecenter liegt – unabhängig von der Reihenfolge der gespeicherten Felder. */
function storedContent(raw: unknown): string | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const list = (value: unknown) => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  return JSON.stringify(copyContent({ headlines: list(r.headlines), descriptions: list(r.descriptions), path1: text(r.path1), path2: text(r.path2), finalUrl: text(r.finalUrl) }));
}

export interface CopyComment {
  id: string;
  authorId: string | null;
  authorLabel: string;
  at: string;
  body: string;
}

export function parseCopyComments(raw: unknown): CopyComment[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const e = entry as Record<string, unknown>;
    if (typeof e.body !== "string" || !e.body.trim()) return [];
    return [{ id: typeof e.id === "string" ? e.id : randomUUID(), authorId: typeof e.authorId === "string" ? e.authorId : null, authorLabel: typeof e.authorLabel === "string" ? e.authorLabel : "Unbekannt", at: typeof e.at === "string" ? e.at : "", body: e.body }];
  });
}

export interface AdCopyInput extends CopyDraft {
  orderId: string;
  adGroupId: string;
  copyId?: string | null;
  label?: string;
  /** Stand, den der Bearbeiter gesehen hat (`updatedAt` als ISO-Text). */
  expectedUpdatedAt?: string | null;
}

/** Speichert einen Textentwurf. Ein freigegebener Text wird durch eine inhaltliche Änderung wieder zum Entwurf. */
export async function saveAdCopy(input: AdCopyInput, actor: AdsActor) {
  const draft = copyContent(input);
  const problems = checkGoogleCopy(draft);
  if (problems.length) throw new ActionError(problems[0].message, Object.fromEntries([...problems].reverse().map((p) => [p.field, p.message])));
  if (!draft.headlines.length) throw new ActionError("Bitte mindestens einen Anzeigentitel schreiben.", { headlines: "Mindestens ein Titel ist nötig." });
  return db.$transaction(async (tx) => {
    const group = await tx.adGroup.findFirst({
      where: { id: input.adGroupId, campaign: { orderItem: { orderId: input.orderId } } },
      include: { campaign: { select: { name: true, status: true, orderItem: { select: { order: { select: { companyId: true } } } } } }, adCopies: { select: { id: true } } },
    });
    if (!group) throw new ActionError("Die Anzeigengruppe wurde nicht gefunden.");
    if (group.campaign.status === "ARCHIVED") throw new ActionError("Die Kampagne ist archiviert. Holen Sie sie zuerst in den Plan zurück.");
    const base = { ...who(actor), entityType: "AdCopy", companyId: group.campaign.orderItem.order.companyId, orderId: input.orderId };
    if (input.copyId) {
      const before = await tx.adCopy.findFirst({ where: { id: input.copyId, adGroupId: group.id }, include: { proof: { select: { status: true } } } });
      if (!before) throw new ActionError("Der Anzeigentext wurde nicht gefunden.");
      if (input.expectedUpdatedAt && before.updatedAt.toISOString() !== input.expectedUpdatedAt) throw new ActionError("Der Text wurde inzwischen von jemand anderem geändert. Bitte laden Sie die Seite neu und tragen Sie Ihre Änderung noch einmal ein.");
      const state = copyState(before);
      if (state === "IN_REVIEW") throw new ActionError("Dieser Text liegt dem Kunden gerade zur Freigabe vor. Ziehen Sie die Freigabe im Freigabecenter zurück, bevor Sie ihn ändern.");
      const previous = copyContent(before);
      const changed = JSON.stringify(previous) !== JSON.stringify(draft);
      const label = input.label?.trim() || before.label;
      if (!changed && label === before.label) return { copy: before, created: false, changed: false, reopened: false };
      const copy = await tx.adCopy.update({ where: { id: before.id }, data: { ...draft, label, status: changed ? "DRAFT" : state } });
      await audit({ ...base, action: "ads.copy_changed", entityId: copy.id, summary: `Anzeigentext „${label}“ (${group.name}) geändert${changed && state === "APPROVED" ? " – die Freigabe gilt für die neue Fassung nicht mehr" : ""}`, before: { label: before.label, ...previous }, after: { label, ...draft } }, tx);
      return { copy, created: false, changed: true, reopened: changed && state === "APPROVED" };
    }
    const label = input.label?.trim() || `Variante ${String.fromCharCode(65 + Math.min(group.adCopies.length, 25))}`;
    const copy = await tx.adCopy.create({ data: { adGroupId: group.id, label, ...draft, status: "DRAFT" } });
    await audit({ ...base, action: "ads.copy_drafted", entityId: copy.id, summary: `Anzeigentext „${label}“ für „${group.name}“ entworfen`, after: { label, ...draft } }, tx);
    return { copy, created: true, changed: true, reopened: false };
  });
}

async function copyOf(client: Db, orderId: string, copyId: string) {
  const copy = await client.adCopy.findFirst({
    where: { id: copyId, adGroup: { campaign: { orderItem: { orderId } } } },
    include: { proof: { select: { id: true, status: true } }, adGroup: { select: { name: true, campaign: { select: { name: true, orderItemId: true, orderItem: { select: { order: { select: { companyId: true } } } } } } } } },
  });
  if (!copy) throw new ActionError("Der Anzeigentext wurde nicht gefunden.");
  return copy;
}

export async function removeAdCopy(input: { orderId: string; copyId: string }, actor: AdsActor) {
  return db.$transaction(async (tx) => {
    const copy = await copyOf(tx, input.orderId, input.copyId);
    if (copyState(copy) === "IN_REVIEW") throw new ActionError("Dieser Text liegt dem Kunden gerade zur Freigabe vor. Ziehen Sie die Freigabe zuerst zurück.");
    await tx.adCopy.delete({ where: { id: copy.id } });
    await audit({ ...who(actor), action: "ads.copy_removed", entityType: "AdCopy", entityId: copy.id, summary: `Anzeigentext „${copy.label}“ (${copy.adGroup.name}) entfernt`, before: { label: copy.label, ...copyContent(copy), status: copy.status }, companyId: copy.adGroup.campaign.orderItem.order.companyId, orderId: input.orderId }, tx);
    return { removed: true };
  });
}

/** Interner Kommentar am Text. Kommentare sind nie für den Kunden sichtbar. */
export async function addCopyComment(input: { orderId: string; copyId: string; body: string }, actor: AdsActor) {
  const body = input.body.trim();
  if (!body) throw new ActionError("Bitte einen Kommentar schreiben.", { body: "Der Kommentar ist leer." });
  if (body.length > 1000) throw new ActionError("Der Kommentar ist zu lang (höchstens 1.000 Zeichen).", { body: "Zu lang." });
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "AdCopy" WHERE id = ${input.copyId} FOR UPDATE`;
    const copy = await copyOf(tx, input.orderId, input.copyId);
    const comments = parseCopyComments(copy.internalComments);
    const comment: CopyComment = { id: randomUUID(), authorId: actor.userId, authorLabel: actor.label, at: new Date().toISOString(), body };
    // `updatedAt` bleibt stehen: Ein Kommentar ist keine Änderung am Text.
    await tx.adCopy.update({ where: { id: copy.id }, data: { internalComments: [...comments, comment] as unknown as Prisma.InputJsonValue, updatedAt: copy.updatedAt } });
    return comment;
  });
}

export async function removeCopyComment(input: { orderId: string; copyId: string; commentId: string; allowForeign: boolean }, actor: AdsActor) {
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "AdCopy" WHERE id = ${input.copyId} FOR UPDATE`;
    const copy = await copyOf(tx, input.orderId, input.copyId);
    const comments = parseCopyComments(copy.internalComments);
    const target = comments.find((c) => c.id === input.commentId);
    if (!target) return { removed: false };
    if (target.authorId !== actor.userId && !input.allowForeign) throw new ActionError("Sie können nur eigene Kommentare entfernen.");
    await tx.adCopy.update({ where: { id: copy.id }, data: { internalComments: comments.filter((c) => c.id !== target.id) as unknown as Prisma.InputJsonValue, updatedAt: copy.updatedAt } });
    return { removed: true };
  });
}

/**
 * Legt Anzeigentexte dem Kunden zur Freigabe vor – über das Freigabecenter. Je Text entsteht dort
 * ein Entwurf mit der aktuellen Fassung als Version; entschieden wird im Portal je Text.
 */
export async function submitCopiesForApproval(input: { orderId: string; orderItemId: string; copyIds: string[]; title?: string; message?: string; dueDate?: Date | null }, actor: AdsActor) {
  const ids = [...new Set(input.copyIds)];
  if (!ids.length) throw new ActionError("Bitte wählen Sie mindestens einen Anzeigentext.");
  const item = await feeItem(db, input.orderId, input.orderItemId);
  const copies = await db.adCopy.findMany({
    where: { id: { in: ids }, adGroup: { campaign: { orderItemId: item.id } } },
    include: { adGroup: { select: { name: true, sortOrder: true, campaign: { select: { name: true, status: true, sortOrder: true } } } }, proof: { include: { versions: { orderBy: { versionNo: "desc" }, take: 1, include: { approvalItems: { select: { decision: true } } } } } } },
  });
  if (copies.length !== ids.length) throw new ActionError("Mindestens ein Anzeigentext wurde nicht gefunden.");
  copies.sort((a, b) => a.adGroup.campaign.sortOrder - b.adGroup.campaign.sortOrder || a.adGroup.sortOrder - b.adGroup.sortOrder || a.label.localeCompare(b.label, "de"));
  // Erst alles prüfen, dann vorlegen – sonst läge nur ein Teil beim Kunden.
  for (const copy of copies) {
    const name = `„${copy.label}“ (${copy.adGroup.name})`;
    if (copy.adGroup.campaign.status === "ARCHIVED") throw new ActionError(`${name} gehört zu einer archivierten Kampagne.`);
    const state = copyState(copy);
    if (state === "IN_REVIEW") throw new ActionError(`${name} liegt dem Kunden bereits zur Freigabe vor.`);
    const content = copyContent(copy);
    const problems = checkGoogleCopy(content, { complete: true });
    if (problems.length) throw new ActionError(`${name} ist noch nicht vollständig: ${problems[0].message}`);
    const latest = copy.proof?.versions[0];
    const unchanged = latest ? storedContent(latest.textContent) === JSON.stringify(content) : false;
    if (unchanged && latest!.approvalItems.some((i) => i.decision === "APPROVED")) throw new ActionError(`${name} ist in dieser Fassung bereits freigegeben.`);
    if (unchanged && latest!.approvalItems.some((i) => i.decision === "CHANGES_REQUESTED")) throw new ActionError(`${name} wurde seit dem Änderungswunsch des Kunden nicht geändert.`);
  }
  const versionIds: string[] = [];
  for (const copy of copies) {
    const content = copyContent(copy);
    const proof = copy.proof ?? (await createProof({ orderId: input.orderId, orderItemId: item.id, adCopyId: copy.id, title: `Anzeigentext: ${copy.adGroup.name} – ${copy.label}`, kind: "TEXT", placement: `Google Suche · ${copy.adGroup.campaign.name}` }, actor));
    const latest = copy.proof?.versions[0];
    if (latest && storedContent(latest.textContent) === JSON.stringify(content)) versionIds.push(latest.id);
    else versionIds.push((await addProofVersion({ proofId: proof.id, textContent: content }, actor)).id);
  }
  const title = input.title?.trim() || (copies.length === 1 ? `Anzeigentext ${copies[0].adGroup.name} – ${copies[0].label}` : `${copies.length} Anzeigentexte für Google Ads`);
  const request = await requestApproval({ orderId: input.orderId, title, message: input.message?.trim() ?? "", proofVersionIds: versionIds, dueDate: input.dueDate ?? null }, actor);
  await db.adCopy.updateMany({ where: { id: { in: ids } }, data: { status: "IN_REVIEW" } });
  await audit({ ...who(actor), action: "ads.copies_submitted", entityType: "ApprovalRequest", entityId: request.id, summary: `${copies.length} ${copies.length === 1 ? "Anzeigentext" : "Anzeigentexte"} dem Kunden zur Freigabe vorgelegt`, after: { copyIds: ids, title }, companyId: item.order.companyId, orderId: input.orderId });
  return { request, count: copies.length };
}

// ── Prüfprotokolle der Conversion-Messung ───────────────────────────────────

export const CHECK_KINDS = ["Anruf", "Formular", "Kauf", "Terminbuchung", "Einwilligung", "Sonstiges"] as const;
export const CHECK_RESULTS = ["OPEN", "OK", "FAILED"] as const;
export type CheckResult = (typeof CHECK_RESULTS)[number];

export async function saveConversionCheck(input: { orderId: string; orderItemId: string; checkId?: string | null; kind: string; name: string; notes?: string }, actor: AdsActor) {
  const name = input.name.trim();
  if (!name) throw new ActionError("Bitte beschreiben, was geprüft wird.", { name: "Bezeichnung fehlt." });
  if (!(CHECK_KINDS as readonly string[]).includes(input.kind)) throw new ActionError("Bitte die Art der Conversion wählen.", { kind: "Bitte wählen." });
  return db.$transaction(async (tx) => {
    const item = await feeItem(tx, input.orderId, input.orderItemId);
    const twin = await tx.conversionCheck.findFirst({ where: { orderItemId: item.id, kind: input.kind, name: { equals: name, mode: "insensitive" }, ...(input.checkId ? { id: { not: input.checkId } } : {}) } });
    if (twin) throw new ActionError(`Die Prüfung „${twin.name}“ gibt es bereits.`, { name: "Schon vorhanden." });
    if (input.checkId) {
      const before = await tx.conversionCheck.findFirst({ where: { id: input.checkId, orderItemId: item.id } });
      if (!before) throw new ActionError("Die Prüfung wurde nicht gefunden.");
      const check = await tx.conversionCheck.update({ where: { id: before.id }, data: { kind: input.kind, name, ...(input.notes === undefined ? {} : { notes: input.notes.trim() }) } });
      return { check, created: false };
    }
    const check = await tx.conversionCheck.create({ data: { orderItemId: item.id, kind: input.kind, name, notes: input.notes?.trim() ?? "" } });
    await audit({ ...who(actor), action: "ads.check_added", entityType: "ConversionCheck", entityId: check.id, summary: `Prüfung „${name}“ (${input.kind}) ins Prüfprotokoll aufgenommen`, companyId: item.order.companyId, orderId: input.orderId }, tx);
    return { check, created: true };
  });
}

export interface FollowUpInput {
  title: string;
  assigneeId?: string | null;
  dueDate?: Date | null;
}

/**
 * Hält das Ergebnis einer Prüfung fest: wer, wann, mit welchem Ergebnis. Eine Folgeaufgabe
 * entsteht je Prüfung höchstens einmal, solange sie offen ist.
 */
export async function recordCheckResult(input: { orderId: string; checkId: string; result: CheckResult; notes?: string; checkedAt: Date; today: Date; followUp?: FollowUpInput | null }, actor: AdsActor) {
  const notes = input.notes?.trim() ?? "";
  if (input.result === "FAILED" && !notes) throw new ActionError("Bitte festhalten, was nicht funktioniert hat.", { notes: "Bei einer fehlgeschlagenen Prüfung nötig." });
  if (input.checkedAt.getTime() > input.today.getTime()) throw new ActionError("Das Prüfdatum liegt in der Zukunft.", { checkedAt: "Liegt in der Zukunft." });
  const followTitle = input.followUp?.title.trim() ?? "";
  if (input.followUp && !followTitle) throw new ActionError("Bitte die Folgeaufgabe benennen.", { followTitle: "Titel fehlt." });
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "ConversionCheck" WHERE id = ${input.checkId} FOR UPDATE`;
    const check = await tx.conversionCheck.findFirst({ where: { id: input.checkId, orderItem: { orderId: input.orderId } }, include: { orderItem: { select: { id: true, order: { select: { companyId: true, leadUserId: true, members: { select: { userId: true } } } } } } } });
    if (!check) throw new ActionError("Die Prüfung wurde nicht gefunden.");
    const tested = input.result !== "OPEN";
    let followUpTaskId = check.followUpTaskId;
    let taskCreated = false;
    if (input.followUp) {
      const open = followUpTaskId ? await tx.task.findFirst({ where: { id: followUpTaskId, status: { in: ["TODO", "DOING", "REVIEW"] } }, select: { id: true } }) : null;
      if (!open) {
        const assigneeId = input.followUp.assigneeId ?? null;
        const team = new Set([check.orderItem.order.leadUserId, ...check.orderItem.order.members.map((m) => m.userId), actor.userId]);
        if (assigneeId && !team.has(assigneeId)) throw new ActionError("Die Folgeaufgabe kann nur jemand aus dem Team des Auftrags übernehmen.", { followAssignee: "Bitte eine Person aus dem Team wählen." });
        const task = await createTask({ orderId: input.orderId, orderItemId: check.orderItem.id, title: followTitle, description: `Folgeaufgabe aus dem Prüfprotokoll: ${check.kind} – ${check.name}.${notes ? `\n\n${notes}` : ""}`, assigneeId, dueDate: input.followUp.dueDate ?? null, sourceType: "CONVERSION_CHECK", sourceId: check.id }, actor, tx);
        followUpTaskId = task.id;
        taskCreated = true;
      }
    }
    const data = { result: input.result, notes, checkedById: tested ? actor.userId : null, checkedByLabel: tested ? actor.label : null, checkedAt: tested ? input.checkedAt : null, followUpTaskId };
    const updated = await tx.conversionCheck.update({ where: { id: check.id }, data });
    await audit({ ...who(actor), action: "ads.check_recorded", entityType: "ConversionCheck", entityId: check.id, summary: `Prüfung „${check.name}“ (${check.kind}): ${input.result === "OK" ? "funktioniert" : input.result === "FAILED" ? "fehlgeschlagen" : "noch nicht prüfbar"}${tested ? `, geprüft am ${formatDay(input.checkedAt)}` : ""}`, before: { result: check.result, notes: check.notes, checkedByLabel: check.checkedByLabel, checkedAt: check.checkedAt }, after: { result: input.result, notes, checkedByLabel: data.checkedByLabel, checkedAt: data.checkedAt }, companyId: check.orderItem.order.companyId, orderId: input.orderId }, tx);
    return { check: updated, taskCreated, followUpTaskId };
  });
}

export async function removeConversionCheck(input: { orderId: string; checkId: string }, actor: AdsActor) {
  const check = await db.conversionCheck.findFirst({ where: { id: input.checkId, orderItem: { orderId: input.orderId } }, include: { orderItem: { select: { order: { select: { companyId: true } } } } } });
  if (!check) return { removed: false };
  if (check.checkedAt) throw new ActionError("Eine bereits durchgeführte Prüfung bleibt im Protokoll. Halten Sie stattdessen ein neues Ergebnis fest.");
  await db.conversionCheck.delete({ where: { id: check.id } });
  await audit({ ...who(actor), action: "ads.check_removed", entityType: "ConversionCheck", entityId: check.id, summary: `Prüfung „${check.name}“ (${check.kind}) aus dem Prüfprotokoll entfernt`, companyId: check.orderItem.order.companyId, orderId: input.orderId });
  return { removed: true };
}

// ── Budgetplan ──────────────────────────────────────────────────────────────

export interface BudgetChangeRow {
  id: string;
  effectiveFrom: Date;
  oldMonthlyCents: number | null;
  newMonthlyCents: number;
  reason: string;
  approvedBy: string | null;
  createdByLabel: string | null;
  createdAt: Date;
}

type PlanPoint = Pick<BudgetChangeRow, "effectiveFrom" | "newMonthlyCents" | "createdAt">;

/** Geplantes Monatsbudget an einem Tag – oder null, solange keines vereinbart ist. */
export function budgetPlanAt(changes: PlanPoint[], date: Date): number | null {
  let current: PlanPoint | null = null;
  for (const change of changes) {
    if (change.effectiveFrom.getTime() > date.getTime()) continue;
    if (!current || change.effectiveFrom.getTime() > current.effectiveFrom.getTime() || (change.effectiveFrom.getTime() === current.effectiveFrom.getTime() && change.createdAt.getTime() >= current.createdAt.getTime())) current = change;
  }
  return current?.newMonthlyCents ?? null;
}

export interface MonthPlan {
  /** Plan für den Monat; bei einer Änderung im Monat anteilig nach Tagen. */
  cents: number | null;
  prorated: boolean;
  segments: { from: string; to: string; days: number; monthlyCents: number | null }[];
}

export function budgetPlanForMonth(changes: PlanPoint[], anyDayOfMonth: Date): MonthPlan {
  const first = startOfMonth(anyDayOfMonth);
  const last = endOfMonth(anyDayOfMonth);
  const total = daysBetween(first, last) + 1;
  const segments: MonthPlan["segments"] = [];
  for (let d = first; d.getTime() <= last.getTime(); d = addDays(d, 1)) {
    const plan = budgetPlanAt(changes, d);
    const open = segments[segments.length - 1];
    if (open && open.monthlyCents === plan) {
      open.to = isoDay(d);
      open.days++;
    } else segments.push({ from: isoDay(d), to: isoDay(d), days: 1, monthlyCents: plan });
  }
  const known = segments.filter((s) => s.monthlyCents !== null);
  if (!known.length) return { cents: null, prorated: false, segments };
  if (segments.length === 1) return { cents: segments[0].monthlyCents, prorated: false, segments };
  return { cents: Math.round(known.reduce((sum, s) => sum + (s.monthlyCents! * s.days) / total, 0)), prorated: true, segments };
}

/**
 * Ändert das geplante Werbebudget ab einem Stichtag. Bewusste Handlung mit Begründung; der Verlauf
 * hält fest, wer wann von welchem auf welchen Betrag geändert hat. Geändert wird ausschließlich der
 * Plan im Panel – das Budget im Werbekonto stellt ein Mensch dort selbst ein.
 */
export async function changeBudget(input: { orderId: string; orderItemId: string; newMonthlyCents: number; effectiveFrom: Date; reason: string; approvedBy?: string | null; today: Date }, actor: AdsActor) {
  if (!Number.isInteger(input.newMonthlyCents) || input.newMonthlyCents < 0) throw new ActionError("Bitte einen gültigen Betrag angeben.", { newMonthly: "Kein gültiger Betrag." });
  const reason = input.reason.trim();
  if (reason.length < 3) throw new ActionError("Bitte begründen Sie die Änderung – sie steht später im Verlauf.", { reason: "Begründung fehlt." });
  const approvedBy = input.approvedBy?.trim() || null;
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "OrderItem" WHERE id = ${input.orderItemId} FOR UPDATE`;
    const item = await feeItem(tx, input.orderId, input.orderItemId);
    const changes = await tx.budgetChange.findMany({ where: { orderItemId: item.id }, orderBy: [{ effectiveFrom: "asc" }, { createdAt: "asc" }] });
    const sameDay = changes.find((c) => isoDay(c.effectiveFrom) === isoDay(input.effectiveFrom));
    if (sameDay) {
      // Wiederholtes Absenden derselben Änderung legt nichts doppelt an.
      if (sameDay.newMonthlyCents === input.newMonthlyCents) return { change: sameDay, created: false };
      throw new ActionError(`Zum ${formatDay(input.effectiveFrom)} ist bereits eine Änderung auf ${formatMoney(sameDay.newMonthlyCents)} eingetragen.`, { effectiveFrom: "Für diesen Tag gibt es schon eine Änderung." });
    }
    const later = changes.find((c) => c.effectiveFrom.getTime() > input.effectiveFrom.getTime());
    if (later) throw new ActionError(`Ab dem ${formatDay(later.effectiveFrom)} gilt bereits eine spätere Änderung. Eine Änderung davor würde den Verlauf verfälschen – ziehen Sie die spätere zuerst zurück.`, { effectiveFrom: "Liegt vor einer bereits eingetragenen Änderung." });
    if (changes.length && input.effectiveFrom.getTime() < startOfMonth(input.today).getTime()) throw new ActionError("Rückwirkend lässt sich das Budget nur innerhalb des laufenden Monats ändern.", { effectiveFrom: "Liegt vor dem laufenden Monat." });
    const old = budgetPlanAt(changes, input.effectiveFrom);
    if (old === input.newMonthlyCents) throw new ActionError(`Das Werbebudget beträgt zu diesem Tag bereits ${formatMoney(old)} im Monat.`, { newMonthly: "Unverändert." });
    const change = await tx.budgetChange.create({ data: { orderItemId: item.id, effectiveFrom: input.effectiveFrom, oldMonthlyCents: old, newMonthlyCents: input.newMonthlyCents, reason, approvedBy, createdById: actor.userId, createdByLabel: actor.label } });
    const platform = item.domain === "META_ADS" ? "Meta Ads" : "Google Ads";
    await audit({ ...who(actor), action: "ads.budget_changed", entityType: "BudgetChange", entityId: change.id, summary: `Geplantes Werbebudget ${platform} ab ${formatDay(input.effectiveFrom)}: ${formatMoney(input.newMonthlyCents)} im Monat${old === null ? "" : ` (bisher ${formatMoney(old)})`}`, before: { monthlyCents: old }, after: { monthlyCents: input.newMonthlyCents, effectiveFrom: isoDay(input.effectiveFrom), reason, approvedBy }, companyId: item.order.companyId, orderId: input.orderId }, tx);
    await logActivity(
      {
        type: "DECISION",
        title: `Werbebudget ${platform} ab ${formatDay(input.effectiveFrom)}: ${formatMoney(input.newMonthlyCents)} im Monat${old === null ? "" : ` (bisher ${formatMoney(old)})`}`,
        body: `${reason}${approvedBy ? `\nBestätigt durch: ${approvedBy}` : ""}\nGeändert ist der Plan im Panel. Im Werbekonto wird das Budget von Hand angepasst.`,
        orderId: input.orderId,
        authorUserId: actor.userId,
        authorLabel: actor.label,
        linkUrl: `/auftraege/${input.orderId}/${item.domain === "META_ADS" ? "meta-ads" : "google-ads"}?bereich=budget`,
        linkLabel: "Budgetplan öffnen",
      },
      tx,
    );
    return { change, created: true };
  });
}

/** Zieht eine noch nicht wirksame Budgetänderung zurück. Wirksame Änderungen bleiben im Verlauf. */
export async function withdrawBudgetChange(input: { orderId: string; changeId: string; today: Date }, actor: AdsActor) {
  return db.$transaction(async (tx) => {
    const change = await tx.budgetChange.findFirst({ where: { id: input.changeId, orderItem: { orderId: input.orderId } }, include: { orderItem: { select: { id: true, order: { select: { companyId: true } } } } } });
    if (!change) return { removed: false };
    await tx.$queryRaw`SELECT id FROM "OrderItem" WHERE id = ${change.orderItem.id} FOR UPDATE`;
    if (change.effectiveFrom.getTime() <= input.today.getTime()) throw new ActionError("Diese Änderung gilt bereits und bleibt im Verlauf. Tragen Sie stattdessen eine neue Änderung ein.");
    const later = await tx.budgetChange.findFirst({ where: { orderItemId: change.orderItem.id, effectiveFrom: { gt: change.effectiveFrom } } });
    if (later) throw new ActionError("Es gibt eine spätere Änderung, die auf dieser aufbaut. Ziehen Sie zuerst die spätere zurück.");
    await tx.budgetChange.delete({ where: { id: change.id } });
    await audit({ ...who(actor), action: "ads.budget_change_withdrawn", entityType: "BudgetChange", entityId: change.id, summary: `Geplante Budgetänderung zum ${formatDay(change.effectiveFrom)} auf ${formatMoney(change.newMonthlyCents)} zurückgezogen`, before: { effectiveFrom: isoDay(change.effectiveFrom), oldMonthlyCents: change.oldMonthlyCents, newMonthlyCents: change.newMonthlyCents, reason: change.reason }, companyId: change.orderItem.order.companyId, orderId: input.orderId }, tx);
    await logActivity({ type: "DECISION", title: `Geplante Budgetänderung zum ${formatDay(change.effectiveFrom)} zurückgezogen`, body: `Es bleibt bei ${change.oldMonthlyCents === null ? "keinem vereinbarten Budget" : `${formatMoney(change.oldMonthlyCents)} im Monat`}.`, orderId: input.orderId, authorUserId: actor.userId, authorLabel: actor.label }, tx);
    return { removed: true };
  });
}

export interface MonthForecast {
  monthStart: string;
  monthEnd: string;
  daysInMonth: number;
  plan: MonthPlan;
  /** Bekannte Ausgaben im Monat; null, wenn für den Monat noch kein Wert vorliegt. */
  spentCents: number | null;
  daysWithData: number;
  /** Tage des Monats bis zum letzten Datenstand, für die keine Kosten vorliegen. */
  gapDays: string[];
  lastDataDay: string | null;
  /** Grundlage des Tagesdurchschnitts: die letzten Tage mit bekannten Kosten. */
  basis: { from: string; to: string; days: number; sumCents: number; avgCents: number } | null;
  /** Tage nach dem letzten Datenstand bis zum Monatsende. */
  remainingDays: number;
  forecastCents: number | null;
  /** Warum es keine Prognose gibt. */
  reason: string | null;
  /** Prognose abzüglich Plan. */
  deviationCents: number | null;
}

export const FORECAST_BASIS_DAYS = 7;
export const FORECAST_MIN_DAYS = 3;
export const FORECAST_MAX_AGE = 10;

/**
 * Monatsprognose der Ausgaben: bekannte Ausgaben des Monats plus Tagesdurchschnitt der letzten
 * Tage mit Daten für alle Tage, zu denen noch kein Wert vorliegt. Alle Rechenschritte stehen im
 * Ergebnis, damit die Oberfläche sie zeigen kann. Ohne tragfähige Grundlage gibt es keine Zahl.
 */
export function forecastMonth(days: DayTotal[], changes: PlanPoint[], today: Date): MonthForecast {
  const first = startOfMonth(today);
  const last = endOfMonth(today);
  const known = days.filter((d) => d.costCents !== null && d.date <= isoDay(today)).sort((a, b) => (a.date < b.date ? -1 : 1));
  const inMonth = known.filter((d) => d.date >= isoDay(first));
  const lastKnown = known[known.length - 1] ?? null;
  const lastDataDay = lastKnown ? parseDay(lastKnown.date)! : null;
  const gapDays: string[] = [];
  if (lastDataDay && lastDataDay.getTime() >= first.getTime()) {
    const have = new Set(inMonth.map((d) => d.date));
    for (let d = first; d.getTime() <= lastDataDay.getTime(); d = addDays(d, 1)) if (!have.has(isoDay(d))) gapDays.push(isoDay(d));
  }
  const remainingFrom = lastDataDay && lastDataDay.getTime() >= first.getTime() ? addDays(lastDataDay, 1) : first;
  const remainingDays = remainingFrom.getTime() > last.getTime() ? 0 : daysBetween(remainingFrom, last) + 1;
  const basisDays = lastDataDay ? known.filter((d) => d.date >= isoDay(addDays(lastDataDay, -13))).slice(-FORECAST_BASIS_DAYS) : [];
  const basisSum = basisDays.reduce((sum, d) => sum + d.costCents!, 0);
  const basis = basisDays.length ? { from: basisDays[0].date, to: basisDays[basisDays.length - 1].date, days: basisDays.length, sumCents: basisSum, avgCents: Math.round(basisSum / basisDays.length) } : null;
  const spentCents = inMonth.length ? inMonth.reduce((sum, d) => sum + d.costCents!, 0) : null;
  const plan = budgetPlanForMonth(changes, today);
  let reason: string | null = null;
  if (!lastDataDay) reason = "Es liegen noch keine Ausgaben vor.";
  else if (daysBetween(lastDataDay, today) > FORECAST_MAX_AGE) reason = `Der letzte Datenstand ist vom ${formatDay(lastDataDay)} – zu alt für eine Hochrechnung.`;
  else if (basisDays.length < FORECAST_MIN_DAYS) reason = `Eine Hochrechnung braucht mindestens ${FORECAST_MIN_DAYS} Tage mit Ausgaben; bisher ${basisDays.length === 1 ? "gibt es einen" : `gibt es ${basisDays.length}`}.`;
  const forecastCents = reason || !basis ? null : (spentCents ?? 0) + Math.round((basisSum * (gapDays.length + remainingDays)) / basisDays.length);
  return {
    monthStart: isoDay(first),
    monthEnd: isoDay(last),
    daysInMonth: daysBetween(first, last) + 1,
    plan,
    spentCents,
    daysWithData: inMonth.length,
    gapDays,
    lastDataDay: lastDataDay ? isoDay(lastDataDay) : null,
    basis,
    remainingDays,
    forecastCents,
    reason,
    deviationCents: forecastCents !== null && plan.cents !== null ? forecastCents - plan.cents : null,
  };
}

// ── Optimierungsjournal ─────────────────────────────────────────────────────

export async function saveOptimization(input: { orderId: string; orderItemId: string; entryId?: string | null; date: Date; change: string; hypothesis?: string; evaluateOn?: Date | null; today: Date }, actor: AdsActor) {
  const change = input.change.trim();
  if (!change) throw new ActionError("Bitte festhalten, was geändert wurde.", { change: "Die Änderung fehlt." });
  if (input.date.getTime() > input.today.getTime()) throw new ActionError("Das Journal hält fest, was bereits geändert wurde. Das Datum liegt in der Zukunft.", { date: "Liegt in der Zukunft." });
  if (input.evaluateOn && input.evaluateOn.getTime() <= input.date.getTime()) throw new ActionError("Der Auswertungstermin liegt nach der Änderung.", { evaluateOn: "Muss nach dem Datum der Änderung liegen." });
  const hypothesis = input.hypothesis?.trim() ?? "";
  return db.$transaction(async (tx) => {
    const item = await feeItem(tx, input.orderId, input.orderItemId);
    const base = { ...who(actor), entityType: "OptimizationEntry", companyId: item.order.companyId, orderId: input.orderId };
    if (input.entryId) {
      const before = await tx.optimizationEntry.findFirst({ where: { id: input.entryId, orderItemId: item.id } });
      if (!before) throw new ActionError("Der Eintrag wurde nicht gefunden.");
      if (before.evaluatedAt) throw new ActionError("Der Eintrag ist bereits ausgewertet und bleibt, wie er ist. Halten Sie eine neue Änderung als neuen Eintrag fest.");
      const entry = await tx.optimizationEntry.update({ where: { id: before.id }, data: { date: input.date, change, hypothesis, evaluateOn: input.evaluateOn ?? null } });
      await audit({ ...base, action: "ads.journal_changed", entityId: entry.id, summary: `Journaleintrag vom ${formatDay(entry.date)} geändert`, before: { date: isoDay(before.date), change: before.change, hypothesis: before.hypothesis, evaluateOn: before.evaluateOn ? isoDay(before.evaluateOn) : null }, after: { date: isoDay(input.date), change, hypothesis, evaluateOn: input.evaluateOn ? isoDay(input.evaluateOn) : null } }, tx);
      return { entry, created: false };
    }
    const twin = await tx.optimizationEntry.findFirst({ where: { orderItemId: item.id, date: input.date, change } });
    if (twin) return { entry: twin, created: false };
    const entry = await tx.optimizationEntry.create({ data: { orderItemId: item.id, date: input.date, change, hypothesis, evaluateOn: input.evaluateOn ?? null, authorId: actor.userId, authorLabel: actor.label } });
    await audit({ ...base, action: "ads.journal_added", entityId: entry.id, summary: `Optimierung vom ${formatDay(input.date)} im Journal festgehalten`, after: { change, hypothesis, evaluateOn: input.evaluateOn ? isoDay(input.evaluateOn) : null } }, tx);
    return { entry, created: true };
  });
}

export async function evaluateOptimization(input: { orderId: string; entryId: string; result: string }, actor: AdsActor) {
  const result = input.result.trim();
  if (!result) throw new ActionError("Bitte das Ergebnis der Auswertung festhalten.", { result: "Das Ergebnis fehlt." });
  return db.$transaction(async (tx) => {
    const entry = await tx.optimizationEntry.findFirst({ where: { id: input.entryId, orderItem: { orderId: input.orderId } }, include: { orderItem: { select: { order: { select: { companyId: true } } } } } });
    if (!entry) throw new ActionError("Der Eintrag wurde nicht gefunden.");
    if (entry.result === result) return { entry, changed: false };
    const updated = await tx.optimizationEntry.update({ where: { id: entry.id }, data: { result, evaluatedAt: entry.evaluatedAt ?? new Date() } });
    await audit({ ...who(actor), action: entry.result ? "ads.journal_result_corrected" : "ads.journal_evaluated", entityType: "OptimizationEntry", entityId: entry.id, summary: `Optimierung vom ${formatDay(entry.date)} ${entry.result ? "– Ergebnis berichtigt" : "ausgewertet"}`, before: { result: entry.result }, after: { result }, companyId: entry.orderItem.order.companyId, orderId: input.orderId }, tx);
    return { entry: updated, changed: true };
  });
}

// ── Anfragequalität ─────────────────────────────────────────────────────────

export const LEAD_QUALITIES = ["OPEN", "BAD", "GOOD", "QUOTED", "WON"] as const;
export type LeadQuality = (typeof LEAD_QUALITIES)[number];
/** Qualifiziert ist eine Anfrage auch dann, wenn daraus ein Angebot oder ein Auftrag wurde. */
export const QUALIFIED_QUALITIES: readonly string[] = ["GOOD", "QUOTED", "WON"];
export const LEAD_CHANNELS = ["Formular", "Anruf", "E-Mail", "Terminbuchung", "Kauf", "Sonstiges"] as const;

export interface LeadReporter {
  userId?: string | null;
  contactId?: string | null;
  label: string;
}

function assertLeadValues(input: { quality?: string; valueCents?: number | null; note?: string | null }) {
  if (input.quality !== undefined && !(LEAD_QUALITIES as readonly string[]).includes(input.quality)) throw new ActionError("Bitte eine Bewertung wählen.", { quality: "Bitte wählen." });
  if (input.valueCents != null && (!Number.isInteger(input.valueCents) || input.valueCents < 0)) throw new ActionError("Der Auftragswert ist kein gültiger Betrag.", { value: "Bitte prüfen." });
  if ((input.note?.length ?? 0) > 500) throw new ActionError("Die Anmerkung ist zu lang (höchstens 500 Zeichen).", { note: "Zu lang." });
}

/** Hält eine Anfrage fest. Dieselbe Anfrage (Tag, Bezeichnung, Weg) entsteht nicht doppelt. */
export async function addLead(input: { orderId: string; orderItemId: string; date: Date; label: string; channel: string; quality?: LeadQuality; valueCents?: number | null; note?: string | null; today: Date }, by: LeadReporter, scope: Prisma.OrderWhereInput = {}) {
  const label = input.label.trim();
  if (!label) throw new ActionError("Bitte die Anfrage kurz bezeichnen, zum Beispiel „Anfrage Terrasse, Bonn“.", { label: "Bezeichnung fehlt." });
  if (label.length > 160) throw new ActionError("Die Bezeichnung ist zu lang (höchstens 160 Zeichen).", { label: "Zu lang." });
  if (input.date.getTime() > input.today.getTime()) throw new ActionError("Das Datum der Anfrage liegt in der Zukunft.", { date: "Liegt in der Zukunft." });
  if (!(LEAD_CHANNELS as readonly string[]).includes(input.channel)) throw new ActionError("Bitte wählen, auf welchem Weg die Anfrage kam.", { channel: "Bitte wählen." });
  assertLeadValues(input);
  const quality = input.quality ?? "OPEN";
  return db.$transaction(async (tx) => {
    const item = await tx.orderItem.findFirst({ where: { id: input.orderItemId, domain: { in: ["GOOGLE_ADS", "META_ADS"] }, costKind: "FEE", status: { not: "CANCELLED" }, order: { is: { id: input.orderId, ...scope } } }, select: { id: true, order: { select: { companyId: true } } } });
    if (!item) throw new ActionError("Die Leistung gehört nicht zu diesem Auftrag.");
    const twin = await tx.leadFeedback.findFirst({ where: { orderItemId: item.id, date: input.date, channel: input.channel, label: { equals: label, mode: "insensitive" } } });
    if (twin) return { lead: twin, created: false };
    const rated = quality !== "OPEN";
    const lead = await tx.leadFeedback.create({ data: { orderItemId: item.id, date: input.date, label, channel: input.channel, quality, valueCents: input.valueCents ?? null, note: input.note?.trim() || null, reportedByContactId: rated ? (by.contactId ?? null) : null, reportedAt: rated ? new Date() : null } });
    await audit({ actorUserId: by.contactId ? null : (by.userId ?? null), actorContactId: by.contactId ?? null, actorLabel: by.label, action: "ads.lead_added", entityType: "LeadFeedback", entityId: lead.id, summary: `Anfrage „${label}“ vom ${formatDay(input.date)} erfasst`, after: { channel: input.channel, quality }, companyId: item.order.companyId, orderId: input.orderId }, tx);
    return { lead, created: true };
  });
}

/** Bewertet eine Anfrage. `scope` grenzt im Portal auf die Aufträge des Kontakts ein. */
export async function rateLead(input: { orderId: string; leadId: string; quality: LeadQuality; valueCents?: number | null; note?: string | null }, by: LeadReporter, scope: Prisma.OrderWhereInput = {}) {
  assertLeadValues(input);
  return db.$transaction(async (tx) => {
    const lead = await tx.leadFeedback.findFirst({ where: { id: input.leadId, orderItem: { order: { is: { id: input.orderId, ...scope } } } }, include: { orderItem: { select: { order: { select: { companyId: true } } } } } });
    if (!lead) throw new ActionError("Die Anfrage wurde nicht gefunden.");
    const note = input.note === undefined ? lead.note : input.note?.trim() || null;
    const valueCents = input.valueCents === undefined ? lead.valueCents : input.valueCents;
    if (lead.quality === input.quality && lead.note === note && lead.valueCents === valueCents) return { lead, changed: false };
    const rated = input.quality !== "OPEN";
    const updated = await tx.leadFeedback.update({ where: { id: lead.id }, data: { quality: input.quality, note, valueCents, reportedByContactId: rated ? (by.contactId ?? null) : null, reportedAt: rated ? new Date() : null } });
    await audit({ actorUserId: by.contactId ? null : (by.userId ?? null), actorContactId: by.contactId ?? null, actorLabel: by.label, action: "ads.lead_rated", entityType: "LeadFeedback", entityId: lead.id, summary: `Anfrage „${lead.label}“ vom ${formatDay(lead.date)} bewertet: ${input.quality}${by.contactId ? " (Rückmeldung des Kunden)" : " (intern erfasst)"}`, before: { quality: lead.quality, valueCents: lead.valueCents, note: lead.note }, after: { quality: input.quality, valueCents, note }, companyId: lead.orderItem.order.companyId, orderId: input.orderId }, tx);
    return { lead: updated, changed: true };
  });
}

/** Anfragen eines Auftrags, wie der Kunde sie im Portal sieht – nur innerhalb seiner Aufträge. */
export async function portalLeadItems(viewer: PortalViewer, orderId: string) {
  return db.orderItem.findMany({
    where: { domain: { in: ["GOOGLE_ADS", "META_ADS"] }, costKind: "FEE", status: { not: "CANCELLED" }, order: { is: { id: orderId, ...portalOrderScope(viewer) } } },
    orderBy: { sortOrder: "asc" },
    select: { id: true, title: true, domain: true, leadFeedback: { orderBy: [{ date: "desc" }, { createdAt: "desc" }], select: { id: true, date: true, label: true, channel: true, quality: true, valueCents: true, note: true, reportedAt: true, reportedByContactId: true } } },
  });
}

function assertNoPreview(viewer: PortalViewer) {
  if (viewer.preview) throw new ActionError("In der Vorschau können keine Änderungen vorgenommen werden.");
}

export async function portalRateLead(viewer: PortalViewer, input: { orderId: string; leadId: string; quality: LeadQuality; valueCents?: number | null; note?: string | null }) {
  assertNoPreview(viewer);
  return rateLead(input, { contactId: viewer.contactId, label: viewer.name }, portalOrderScope(viewer));
}

export async function portalAddLead(viewer: PortalViewer, input: { orderId: string; orderItemId: string; date: Date; label: string; channel: string; quality?: LeadQuality; valueCents?: number | null; note?: string | null; today: Date }) {
  assertNoPreview(viewer);
  return addLead(input, { contactId: viewer.contactId, label: viewer.name }, portalOrderScope(viewer));
}

export const LEAD_MIN_RATED_SHARE = 0.8;
export const LEAD_MIN_QUALIFIED = 3;

export interface LeadSummary {
  from: string;
  to: string;
  total: number;
  open: number;
  bad: number;
  qualified: number;
  quoted: number;
  won: number;
  wonValueCents: number | null;
  costCents: number | null;
  /** Nur gesetzt, wenn die Datengrundlage trägt – sonst stehen die Gründe in `reasons`. */
  costPerQualifiedCents: number | null;
  reasons: string[];
}

/**
 * Anfragequalität eines Zeitraums. Kosten je qualifizierter Anfrage gibt es nur, wenn für jeden
 * Tag Kosten vorliegen, die Anfragen weitgehend bewertet sind und genug qualifizierte Anfragen
 * zusammenkommen. Sonst bleibt der Wert leer, mit Begründung.
 */
export function leadQualitySummary(leads: { date: Date; quality: string; valueCents: number | null }[], period: PeriodTotals): LeadSummary {
  const inRange = leads.filter((l) => isoDay(l.date) >= period.from && isoDay(l.date) <= period.to);
  const count = (...qualities: string[]) => inRange.filter((l) => qualities.includes(l.quality)).length;
  const total = inRange.length;
  const open = count("OPEN");
  const qualified = inRange.filter((l) => QUALIFIED_QUALITIES.includes(l.quality)).length;
  const wonValues = inRange.filter((l) => l.quality === "WON" && l.valueCents !== null).map((l) => l.valueCents!);
  const reasons: string[] = [];
  if (total === 0) reasons.push("Im Zeitraum ist keine Anfrage erfasst.");
  if (period.daysWithData === 0 || period.costCents === null) reasons.push("Für den Zeitraum liegen keine Kosten vor.");
  else {
    if (period.missingDays.length) reasons.push(`Für ${period.missingDays.length} ${period.missingDays.length === 1 ? "Tag" : "Tage"} des Zeitraums fehlen die Werbedaten.`);
    if (period.costMissingDays) reasons.push(`An ${period.costMissingDays} ${period.costMissingDays === 1 ? "Tag sind" : "Tagen sind"} die Kosten nicht bekannt.`);
  }
  if (total > 0 && (total - open) / total < LEAD_MIN_RATED_SHARE) reasons.push(`Erst ${total - open} von ${total} Anfragen sind bewertet.`);
  if (total > 0 && qualified < LEAD_MIN_QUALIFIED) reasons.push(qualified === 0 ? "Bisher ist keine Anfrage als qualifiziert bewertet." : `Erst ${qualified} qualifizierte ${qualified === 1 ? "Anfrage" : "Anfragen"} – für einen belastbaren Wert braucht es mindestens ${LEAD_MIN_QUALIFIED}.`);
  return {
    from: period.from,
    to: period.to,
    total,
    open,
    bad: count("BAD"),
    qualified,
    quoted: count("QUOTED"),
    won: count("WON"),
    wonValueCents: wonValues.length ? wonValues.reduce((a, b) => a + b, 0) : null,
    costCents: period.costCents,
    costPerQualifiedCents: reasons.length === 0 && qualified > 0 ? Math.round(period.costCents! / qualified) : null,
    reasons,
  };
}
