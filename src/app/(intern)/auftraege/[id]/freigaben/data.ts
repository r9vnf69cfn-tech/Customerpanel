import "server-only";
import { notFound } from "next/navigation";
import { cache } from "react";
import { versionState, type CommentView, type MediaView, type ProofKindKey, type VersionStateKey } from "@/components/proof/state";
import { commentViews, mediaView, versionKind } from "@/components/proof/view";
import { db } from "@/lib/db";
import { fileUrl } from "@/lib/files";
import { internalReviews, revisionStatus } from "@/server/approvals";
import { taskLink } from "@/server/tasks";
import { loadOrderFile } from "../data";

// Abfragen des Freigabecenters. Jede Abfrage beginnt mit `loadOrderFile` – das prüft Anmeldung
// und Zugriff auf genau diesen Auftrag (`orderScope`) – und fragt danach nur innerhalb dieses
// Auftrags. IDs aus der Adresse (Entwurf, Freigabe) gelten nur zusammen mit dem Auftrag.

const FILE = { select: { id: true, storageKey: true, originalName: true, mimeType: true, sizeBytes: true, sha256: true, deletedAt: true } } as const;

/** Geprüfte Adresse der Datei einer Version (Bild, Video, PDF-Seiten, Download). */
export const versionFileBase = (orderId: string, versionId: string) => `/auftraege/${orderId}/freigaben/datei/${versionId}`;

type ItemState = { decision: "PENDING" | "APPROVED" | "CHANGES_REQUESTED"; decidedAt: Date | null; approvalRequest: { status: "DRAFT" | "OPEN" | "COMPLETED" | "WITHDRAWN" } };

const stateOf = (isLatest: boolean, reviewed: boolean, items: ItemState[]): VersionStateKey =>
  versionState({ isLatest, reviewed, items: items.map((i) => ({ decision: i.decision, decidedAt: i.decidedAt, requestStatus: i.approvalRequest.status })) });

async function userNames(ids: (string | null)[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids.filter((id): id is string => !!id))];
  if (unique.length === 0) return new Map();
  const users = await db.user.findMany({ where: { id: { in: unique } }, select: { id: true, name: true } });
  return new Map(users.map((u) => [u.id, u.name]));
}

// ── Übersicht ───────────────────────────────────────────────────────────────

export interface VersionChip {
  id: string;
  versionNo: number;
  state: VersionStateKey;
}

export interface ProofRow {
  id: string;
  title: string;
  kind: ProofKindKey;
  placement: string | null;
  itemTitle: string | null;
  deliverableTitle: string | null;
  versions: VersionChip[];
  current: {
    id: string;
    versionNo: number;
    state: VersionStateKey;
    uploadedAt: Date;
    uploadedBy: string | null;
    /** Vorschaubild, wenn die Version ein Bild ist. */
    thumb: string | null;
    openComments: number;
    reviewedBy: string | null;
  } | null;
  /** Die aktuelle Version kann dem Kunden vorgelegt werden. */
  presentable: boolean;
  /** Offene Freigabe, in der die aktuelle Version liegt. */
  openRequest: { id: string; title: string } | null;
}

export interface RequestItemRow {
  id: string;
  proofId: string;
  proofTitle: string;
  versionNo: number;
  decision: "PENDING" | "APPROVED" | "CHANGES_REQUESTED";
  decidedAt: Date | null;
  decidedByName: string | null;
}

export interface RequestRow {
  id: string;
  title: string;
  status: "DRAFT" | "OPEN" | "COMPLETED" | "WITHDRAWN";
  requestedAt: Date | null;
  requestedBy: string | null;
  dueDate: Date | null;
  completedAt: Date | null;
  lastRemindedAt: Date | null;
  items: RequestItemRow[];
}

export interface RoundsRow {
  itemId: string;
  itemTitle: string;
  included: number;
  used: number;
  exceeded: boolean;
  rounds: { id: string; number: number; title: string; openedAt: Date; closedAt: Date | null; counts: boolean; comments: number }[];
}

export interface Approver {
  name: string;
  email: string | null;
  /** Der Kontakt hat einen Portalzugang und kann sich anmelden. */
  hasLogin: boolean;
}

export interface TargetGroup {
  itemId: string;
  itemTitle: string;
  deliverables: { id: string; title: string }[];
}

export const loadApprovalCenter = cache(async (orderId: string) => {
  const { order } = await loadOrderFile(orderId);
  const [proofs, requests, rounds, deliverables] = await Promise.all([
    db.proof.findMany({
      where: { orderId: order.id },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      include: {
        orderItem: { select: { id: true, title: true } },
        deliverable: { select: { title: true } },
        versions: {
          orderBy: { versionNo: "asc" },
          include: {
            file: FILE,
            approvalItems: { select: { decision: true, decidedAt: true, approvalRequest: { select: { id: true, title: true, status: true } } } },
            comments: { where: { resolvedAt: null }, select: { id: true } },
          },
        },
      },
    }),
    db.approvalRequest.findMany({
      where: { orderId: order.id },
      orderBy: [{ requestedAt: "desc" }, { createdAt: "desc" }],
      include: { items: { include: { proofVersion: { select: { versionNo: true, proof: { select: { id: true, title: true, createdAt: true } } } } } } },
    }),
    db.revisionRound.findMany({ where: { orderItem: { orderId: order.id } }, orderBy: { number: "asc" }, include: { _count: { select: { comments: true } } } }),
    db.deliverable.findMany({ where: { orderId: order.id }, orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }], select: { id: true, title: true, orderItemId: true } }),
  ]);

  const versionIds = proofs.flatMap((p) => p.versions.map((v) => v.id));
  const [reviews, names] = await Promise.all([internalReviews(versionIds), userNames([...proofs.flatMap((p) => p.versions.map((v) => v.createdById)), ...requests.map((r) => r.requestedById)])]);

  const proofRows: ProofRow[] = proofs.map((proof) => {
    const latest = proof.versions.at(-1) ?? null;
    const versions = proof.versions.map((v) => ({ id: v.id, versionNo: v.versionNo, state: stateOf(v.id === latest?.id, reviews.has(v.id), v.approvalItems) }));
    const state = versions.at(-1)?.state ?? "WORK";
    const kind = latest ? versionKind(proof.kind, latest) : proof.kind;
    const open = latest?.approvalItems.find((i) => i.decision === "PENDING" && i.approvalRequest.status === "OPEN")?.approvalRequest ?? null;
    return {
      id: proof.id,
      title: proof.title,
      kind,
      placement: proof.placement,
      itemTitle: proof.orderItem?.title ?? null,
      deliverableTitle: proof.deliverable?.title ?? null,
      versions,
      current: latest
        ? {
            id: latest.id,
            versionNo: latest.versionNo,
            state,
            uploadedAt: latest.createdAt,
            uploadedBy: latest.createdById ? (names.get(latest.createdById) ?? null) : null,
            thumb: kind === "IMAGE" && latest.file && !latest.file.deletedAt ? versionFileBase(order.id, latest.id) : null,
            openComments: latest.comments.length,
            reviewedBy: state === "REVIEWED" ? (reviews.get(latest.id)?.by ?? null) : null,
          }
        : null,
      presentable: !!latest && (state === "WORK" || state === "REVIEWED" || state === "CHANGES"),
      openRequest: open ? { id: open.id, title: open.title } : null,
    };
  });

  const requestRows: RequestRow[] = requests.map((r) => ({
    id: r.id,
    title: r.title,
    status: r.status,
    requestedAt: r.requestedAt,
    requestedBy: r.requestedById ? (names.get(r.requestedById) ?? null) : null,
    dueDate: r.dueDate,
    completedAt: r.completedAt,
    lastRemindedAt: r.lastRemindedAt,
    items: r.items
      .slice()
      .sort((a, b) => a.proofVersion.proof.createdAt.getTime() - b.proofVersion.proof.createdAt.getTime() || a.proofVersion.proof.title.localeCompare(b.proofVersion.proof.title, "de"))
      .map((i) => ({ id: i.id, proofId: i.proofVersion.proof.id, proofTitle: i.proofVersion.proof.title, versionNo: i.proofVersion.versionNo, decision: i.decision, decidedAt: i.decidedAt, decidedByName: i.decidedByName })),
  }));

  // Korrekturrunden je Leistung: alle Leistungen mit Entwürfen, vereinbarten oder gezählten Runden.
  const withProofs = new Set(proofs.map((p) => p.orderItemId).filter((id): id is string => !!id));
  const roundItems = order.items.filter((item) => withProofs.has(item.id) || rounds.some((r) => r.orderItemId === item.id));
  const statuses = await Promise.all(roundItems.map((item) => revisionStatus(item.id)));
  const roundRows: RoundsRow[] = roundItems.map((item, index) => ({
    itemId: item.id,
    itemTitle: item.title,
    included: statuses[index].included,
    used: statuses[index].used,
    exceeded: statuses[index].exceeded,
    rounds: rounds.filter((r) => r.orderItemId === item.id).map((r) => ({ id: r.id, number: r.number, title: r.title, openedAt: r.openedAt, closedAt: r.closedAt, counts: r.countsAgainstIncluded, comments: r._count.comments })),
  }));

  const approvers: Approver[] = order.contacts
    .filter((c) => c.canApprove && c.portalAccess && !c.contact.archivedAt)
    .map((c) => ({ name: `${c.contact.firstName} ${c.contact.lastName}`.trim(), email: c.contact.email, hasLogin: !!c.contact.user }));

  const targets: TargetGroup[] = order.items.map((item) => ({ itemId: item.id, itemTitle: item.title, deliverables: deliverables.filter((d) => d.orderItemId === item.id).map((d) => ({ id: d.id, title: d.title })) }));

  return { proofs: proofRows, requests: requestRows, rounds: roundRows, approvers, targets };
});

export type ApprovalCenter = Awaited<ReturnType<typeof loadApprovalCenter>>;

// ── Prüftisch: ein Entwurf mit seinen Versionen ─────────────────────────────

export interface DeskVersion {
  id: string;
  versionNo: number;
  state: VersionStateKey;
  uploadedAt: Date;
  uploadedBy: string | null;
  comments: number;
  reviewedBy: string | null;
}

export interface DeskDecision {
  itemId: string;
  lockVersion: number;
  requestId: string;
  requestTitle: string;
  requestStatus: "DRAFT" | "OPEN" | "COMPLETED" | "WITHDRAWN";
  dueDate: Date | null;
  requestedAt: Date | null;
  decision: "PENDING" | "APPROVED" | "CHANGES_REQUESTED";
  decidedAt: Date | null;
  decidedByName: string | null;
  comment: string | null;
}

export interface DeskSide {
  version: DeskVersion;
  media: MediaView;
  comments: CommentView[];
  decisions: DeskDecision[];
}

export async function loadDesk(orderId: string, proofId: string, want: { version: number | null; compare: number | null }) {
  const { order, user } = await loadOrderFile(orderId);
  const proof = await db.proof.findFirst({
    where: { id: proofId, orderId: order.id },
    include: {
      orderItem: { select: { id: true, title: true } },
      deliverable: { select: { title: true } },
      versions: {
        orderBy: { versionNo: "asc" },
        include: { file: FILE, approvalItems: { include: { approvalRequest: { select: { id: true, title: true, status: true, dueDate: true, requestedAt: true } } } }, _count: { select: { comments: true } } },
      },
    },
  });
  if (!proof) notFound();
  const latest = proof.versions.at(-1) ?? null;
  if (!latest) return { proof: { id: proof.id, title: proof.title, kind: proof.kind, placement: proof.placement, itemTitle: proof.orderItem?.title ?? null, deliverableTitle: proof.deliverable?.title ?? null, orderItemId: proof.orderItemId }, versions: [] as DeskVersion[], shown: null, compare: null, latestNo: 0, rounds: null };

  const selected = want.version === null ? latest : proof.versions.find((v) => v.versionNo === want.version);
  if (!selected) notFound();
  const other = want.compare === null ? null : (proof.versions.find((v) => v.versionNo === want.compare && v.id !== selected.id) ?? null);

  const sideIds = [selected.id, ...(other ? [other.id] : [])];
  const [reviews, names, commentRows, rounds] = await Promise.all([
    internalReviews(proof.versions.map((v) => v.id)),
    userNames(proof.versions.map((v) => v.createdById)),
    db.proofComment.findMany({ where: { proofVersionId: { in: sideIds } }, include: { round: { select: { number: true } } } }),
    proof.orderItemId ? revisionStatus(proof.orderItemId) : null,
  ]);

  const versions: DeskVersion[] = proof.versions.map((v) => {
    const state = stateOf(v.id === latest.id, reviews.has(v.id), v.approvalItems);
    return { id: v.id, versionNo: v.versionNo, state, uploadedAt: v.createdAt, uploadedBy: v.createdById ? (names.get(v.createdById) ?? null) : null, comments: v._count.comments, reviewedBy: state === "REVIEWED" ? (reviews.get(v.id)?.by ?? null) : null };
  });

  const side = async (v: (typeof proof.versions)[number]): Promise<DeskSide> => ({
    version: versions.find((x) => x.id === v.id)!,
    media: await mediaView(proof, v, versionFileBase(order.id, v.id)),
    comments: await commentViews(
      commentRows.filter((c) => c.proofVersionId === v.id),
      // Screenshots liegen als Datei am Auftrag; die Dateiroute prüft den Zugriff erneut.
      { viewer: { userId: user.id }, screenshotHref: (_comment, fileId) => fileUrl(fileId) },
    ),
    decisions: v.approvalItems
      .map((i) => ({ itemId: i.id, lockVersion: i.lockVersion, requestId: i.approvalRequest.id, requestTitle: i.approvalRequest.title, requestStatus: i.approvalRequest.status, dueDate: i.approvalRequest.dueDate, requestedAt: i.approvalRequest.requestedAt, decision: i.decision, decidedAt: i.decidedAt, decidedByName: i.decidedByName, comment: i.comment }))
      .sort((a, b) => (a.requestedAt?.getTime() ?? 0) - (b.requestedAt?.getTime() ?? 0)),
  });

  return {
    proof: { id: proof.id, title: proof.title, kind: proof.kind, placement: proof.placement, itemTitle: proof.orderItem?.title ?? null, deliverableTitle: proof.deliverable?.title ?? null, orderItemId: proof.orderItemId },
    versions,
    shown: await side(selected),
    compare: other ? await side(other) : null,
    latestNo: latest.versionNo,
    rounds,
  };
}

export type Desk = Awaited<ReturnType<typeof loadDesk>>;

// ── Stand einer Freigabe ────────────────────────────────────────────────────

export interface HistoryEntry {
  key: string;
  at: Date;
  /** Art des Eintrags – bestimmt Zeichen und Farbe. */
  kind: "REQUESTED" | "MAIL" | "REMINDER" | "APPROVED" | "CHANGES" | "COMPLETED" | "WITHDRAWN";
  title: string;
  detail: string | null;
  by: string | null;
}

export async function loadApprovalRequest(orderId: string, requestId: string) {
  const { order } = await loadOrderFile(orderId);
  const request = await db.approvalRequest.findFirst({
    where: { id: requestId, orderId: order.id },
    include: {
      milestone: { select: { title: true, plannedDate: true } },
      items: { include: { proofVersion: { include: { file: FILE, proof: { include: { versions: { orderBy: { versionNo: "desc" }, take: 1, select: { id: true, versionNo: true } } } } } } } },
      blockers: { where: { resolvedAt: null }, include: { task: { select: { id: true, title: true, orderId: true, status: true } }, milestone: { select: { title: true } } } },
    },
  });
  if (!request) notFound();

  const versionIds = request.items.map((i) => i.proofVersionId);
  const [names, audits, mails, tasks] = await Promise.all([
    userNames([request.requestedById]),
    db.auditLog.findMany({ where: { orderId: order.id, entityType: "ProofVersion", entityId: { in: versionIds }, action: { in: ["approval.approved", "approval.changes_requested"] } }, orderBy: [{ at: "asc" }, { id: "asc" }] }),
    db.outboxMessage.findMany({ where: { relatedType: "ApprovalRequest", relatedId: request.id }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { id: true, toEmail: true, toName: true, templateKey: true, mode: true, status: true, sentAt: true, createdAt: true } }),
    db.task.findMany({ where: { orderId: order.id, sourceType: "APPROVAL_ITEM", sourceId: { in: request.items.map((i) => i.id) } }, select: { id: true, title: true, status: true, orderId: true, sourceId: true } }),
  ]);

  const items = await Promise.all(
    request.items
      .slice()
      .sort((a, b) => a.proofVersion.proof.createdAt.getTime() - b.proofVersion.proof.createdAt.getTime() || a.proofVersion.proof.title.localeCompare(b.proofVersion.proof.title, "de"))
      .map(async (i) => {
        const proof = i.proofVersion.proof;
        const kind = versionKind(proof.kind, i.proofVersion);
        const task = tasks.find((t) => t.sourceId === i.id) ?? null;
        return {
          id: i.id,
          lockVersion: i.lockVersion,
          proofId: proof.id,
          proofTitle: proof.title,
          placement: proof.placement,
          kind,
          versionNo: i.proofVersion.versionNo,
          /** Inzwischen gibt es eine neuere Version – diese Entscheidung gilt nur für die genannte. */
          newerVersionNo: proof.versions[0] && proof.versions[0].id !== i.proofVersionId ? proof.versions[0].versionNo : null,
          thumb: kind === "IMAGE" && i.proofVersion.file && !i.proofVersion.file.deletedAt ? versionFileBase(order.id, i.proofVersionId) : null,
          decision: i.decision,
          decidedAt: i.decidedAt,
          decidedByName: i.decidedByName,
          byClient: !!i.decidedByContactId,
          comment: i.comment,
          task: task ? { href: taskLink(task), title: task.title, done: task.status === "DONE" } : null,
        };
      }),
  );

  // Verlauf: vorgelegt, benachrichtigt, erinnert, entschieden, abgeschlossen – aus den Quellen, die es wirklich gibt.
  const history: HistoryEntry[] = [];
  if (request.requestedAt) {
    history.push({ key: "requested", at: request.requestedAt, kind: "REQUESTED", title: items.length === 1 ? "Zur Freigabe vorgelegt" : `${items.length} Ergebnisse zur Freigabe vorgelegt`, detail: items.map((i) => `${i.proofTitle} (Version ${i.versionNo})`).join(", "), by: request.requestedById ? (names.get(request.requestedById) ?? null) : null });
  }
  for (const mail of mails) {
    const reminder = mail.templateKey === "approval.reminder";
    // Im Testbetrieb verlässt keine E-Mail das Haus – das steht so auch im Verlauf.
    const state = mail.mode !== "LIVE" || mail.status === "TEST_CAPTURED" ? "Testbetrieb – im Testpostfach abgelegt, nicht zugestellt" : mail.status === "SENT" ? "gesendet" : mail.status === "FAILED" ? "Versand fehlgeschlagen" : "wartet auf den Versand";
    history.push({ key: `mail-${mail.id}`, at: mail.sentAt ?? mail.createdAt, kind: reminder ? "REMINDER" : "MAIL", title: `${reminder ? "Erinnerung" : "Bitte um Freigabe"} an ${mail.toName ?? mail.toEmail}`, detail: `E-Mail an ${mail.toEmail}: ${state}`, by: null });
  }
  for (const log of audits) {
    const after = log.after as { approvalRequestId?: string; comment?: string | null; method?: string | null } | null;
    if (after?.approvalRequestId !== request.id) continue;
    const approved = log.action === "approval.approved";
    history.push({ key: `audit-${log.id}`, at: log.at, kind: approved ? "APPROVED" : "CHANGES", title: log.summary, detail: [after.comment ? `„${after.comment}“` : null, after.method ? `Weg: ${after.method}` : null].filter(Boolean).join(" · ") || null, by: log.actorLabel });
  }
  if (request.completedAt && request.status === "COMPLETED") history.push({ key: "completed", at: request.completedAt, kind: "COMPLETED", title: "Alle Ergebnisse entschieden – Freigabe abgeschlossen", detail: null, by: null });
  if (request.completedAt && request.status === "WITHDRAWN") history.push({ key: "withdrawn", at: request.completedAt, kind: "WITHDRAWN", title: "Freigabe zurückgezogen", detail: null, by: null });
  history.sort((a, b) => a.at.getTime() - b.at.getTime());

  const approvers: Approver[] = order.contacts
    .filter((c) => c.canApprove && c.portalAccess && !c.contact.archivedAt)
    .map((c) => ({ name: `${c.contact.firstName} ${c.contact.lastName}`.trim(), email: c.contact.email, hasLogin: !!c.contact.user }));

  return {
    request: {
      id: request.id,
      title: request.title,
      message: request.message,
      status: request.status,
      dueDate: request.dueDate,
      requestedAt: request.requestedAt,
      requestedBy: request.requestedById ? (names.get(request.requestedById) ?? null) : null,
      completedAt: request.completedAt,
      lastRemindedAt: request.lastRemindedAt,
      milestone: request.milestone,
    },
    items,
    history,
    approvers,
    waiting: request.blockers.map((b) => (b.task ? { key: b.id, label: `Aufgabe „${b.task.title}“`, href: taskLink(b.task) } : b.milestone ? { key: b.id, label: `Meilenstein „${b.milestone.title}“`, href: null } : null)).filter((w): w is { key: string; label: string; href: string | null } => !!w),
  };
}

export type ApprovalRequestView = Awaited<ReturnType<typeof loadApprovalRequest>>;
