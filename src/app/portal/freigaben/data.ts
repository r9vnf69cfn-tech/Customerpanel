import "server-only";
import { notFound } from "next/navigation";
import { cache } from "react";
import { PROOF_KIND, type CommentView, type MediaView } from "@/components/proof/state";
import { commentViews, mediaView, versionKind } from "@/components/proof/view";
import { portalOrderScope, type PortalViewer } from "@/lib/access";
import { db } from "@/lib/db";
import { parseAnchor, portalApprovalAccess, presentedToClient, PRESENTED_TO_CLIENT, revisionOutlook, type RevisionOutlook } from "@/server/approvals";
import type { StoredProofFile } from "@/server/proof-files";
import { getViewer } from "../data";

// Abfragen der Freigabe im Kundenportal. Jede Abfrage geht vom Betrachter aus: `portalApprovalAccess`
// prüft, ob die Freigabe zu einem Auftrag gehört, den dieser Kontakt im Portal sieht. Gezeigt wird
// nur, was dem Kunden vorgelegt wurde – interne Zwischenstände und interne Kommentare nie.

const FILE = { select: { id: true, storageKey: true, originalName: true, mimeType: true, sizeBytes: true, sha256: true, deletedAt: true } } as const;

/** Geprüfte Adresse der Datei einer vorgelegten Version (Bild, Video, PDF-Seiten, Download). */
export const portalFileBase = (requestId: string, versionId: string) => `/portal/freigaben/${requestId}/datei/${versionId}`;

export interface PortalDecision {
  decision: "PENDING" | "APPROVED" | "CHANGES_REQUESTED";
  decidedAt: Date | null;
  /** Wer entschieden hat – bei telefonisch oder per E-Mail mitgeteilten Entscheidungen mit dem Weg. */
  decidedByName: string | null;
  /** Vom Betrachter selbst entschieden. */
  own: boolean;
  /** Von der Agentur für den Kunden eingetragen. */
  recorded: boolean;
  comment: string | null;
}

export interface PortalEarlier {
  versionId: string;
  versionNo: number;
  decision: PortalDecision;
  /** Freigabe, in der diese Version vorgelegt wurde. */
  requestId: string;
  requestTitle: string;
}

export interface PortalItem {
  id: string;
  lockVersion: number;
  proofId: string;
  proofTitle: string;
  /** „Bild · Feed 1:1“ */
  subtitle: string;
  media: MediaView;
  comments: CommentView[];
  decision: PortalDecision;
  /** Der Betrachter kann dieses Ergebnis jetzt entscheiden und Anmerkungen schreiben. */
  canDecide: boolean;
  /** Frühere Versionen, die dem Kunden vorgelegt wurden – die jüngste zuerst. */
  earlier: PortalEarlier[];
  /** Neuere Version dieses Ergebnisses; `requestId`, wenn sie dem Kunden schon vorliegt. */
  newer: { versionNo: number; requestId: string | null; open: boolean } | null;
  /** Korrekturrunden der Leistung, zu der das Ergebnis gehört – nur wenn Runden vereinbart sind. */
  rounds: RevisionOutlook | null;
}

export interface PortalCompare {
  itemId: string;
  versionNo: number;
  media: MediaView;
  comments: CommentView[];
  decision: PortalDecision;
}

type DecisionRow = { decision: "PENDING" | "APPROVED" | "CHANGES_REQUESTED"; decidedAt: Date | null; decidedByName: string | null; decidedByContactId: string | null; comment: string | null };

const decisionOf = (row: DecisionRow, viewer: PortalViewer): PortalDecision => ({
  decision: row.decision,
  decidedAt: row.decidedAt,
  decidedByName: row.decidedByName,
  own: !!row.decidedByContactId && row.decidedByContactId === viewer.contactId,
  recorded: row.decision !== "PENDING" && !row.decidedByContactId,
  comment: row.comment,
});

/**
 * Eine Freigabe aus Sicht des Kunden: die vorgelegten Versionen mit ihren sichtbaren Kommentaren
 * und Entscheidungen. `compare` nennt ein Ergebnis, das neben einer früheren Version gezeigt wird.
 */
export const loadPortalApproval = cache(async (requestId: string, compareItemId: string | null, compareVersionNo: number | null) => {
  const viewer = await getViewer();
  const access = await portalApprovalAccess(viewer, requestId);
  if (!access) notFound();

  const request = await db.approvalRequest.findFirst({
    where: { id: access.id, order: portalOrderScope(viewer) },
    include: {
      order: { select: { id: true, number: true, title: true } },
      items: {
        include: {
          proofVersion: {
            include: {
              file: FILE,
              proof: {
                include: {
                  versions: {
                    orderBy: { versionNo: "asc" },
                    include: { file: FILE, approvalItems: { include: { approvalRequest: { select: { id: true, title: true, status: true, requestedAt: true } } } } },
                  },
                },
              },
            },
          },
        },
      },
    },
  });
  if (!request) notFound();

  const [requestedBy, approvers] = await Promise.all([
    request.requestedById ? db.user.findUnique({ where: { id: request.requestedById }, select: { name: true } }) : null,
    db.orderContact.findMany({ where: { orderId: request.orderId, canApprove: true, portalAccess: true, contact: { archivedAt: null, companyId: viewer.companyId } }, select: { contact: { select: { id: true, firstName: true, lastName: true } } } }),
  ]);

  const rows = request.items.slice().sort((a, b) => a.proofVersion.proof.createdAt.getTime() - b.proofVersion.proof.createdAt.getTime() || a.proofVersion.proof.title.localeCompare(b.proofVersion.proof.title, "de"));

  // Vergleich: nur mit einer früheren Version desselben Ergebnisses, die dem Kunden vorgelegt wurde.
  const compareRow = compareItemId ? rows.find((i) => i.id === compareItemId) : undefined;
  const compareCandidates = compareRow ? compareRow.proofVersion.proof.versions.filter((v) => v.versionNo < compareRow.proofVersion.versionNo && v.approvalItems.some(presentedToClient)) : [];
  const compareVersion = compareVersionNo !== null ? compareCandidates.find((v) => v.versionNo === compareVersionNo) : compareCandidates.at(-1);

  const shownIds = [...rows.map((i) => i.proofVersionId), ...(compareVersion ? [compareVersion.id] : [])];
  const commentRows = await db.proofComment.findMany({ where: { proofVersionId: { in: shownIds }, internal: false }, include: { round: { select: { number: true } } } });
  const commentsOf = (versionId: string) =>
    commentViews(
      commentRows.filter((c) => c.proofVersionId === versionId),
      // Screenshots liefert die Dateiroute dieser Freigabe aus – nur zu sichtbaren Kommentaren dieser Version.
      { viewer: { contactId: viewer.contactId }, client: true, screenshotHref: (comment) => `${portalFileBase(request.id, comment.proofVersionId)}?bild=${comment.id}` },
    );

  const mayAct = access.canApprove && !viewer.preview && request.status === "OPEN";
  // Vereinbarte und verbrauchte Korrekturrunden der Leistungen dieses Auftrags, zu denen die Ergebnisse gehören.
  const outlook = await revisionOutlook(
    request.orderId,
    rows.map((i) => i.proofVersion.proof.orderItemId),
  );

  const items: PortalItem[] = await Promise.all(
    rows.map(async (item) => {
      const version = item.proofVersion;
      const proof = version.proof;
      const latest = proof.versions.at(-1)!;
      const kind = versionKind(proof.kind, version);
      const earlier: PortalEarlier[] = proof.versions
        .filter((v) => v.versionNo < version.versionNo)
        .flatMap((v) => {
          // Die jüngste Vorlage dieser Version zählt – bevorzugt eine mit Entscheidung.
          const presented = v.approvalItems.filter(presentedToClient).sort((a, b) => (b.decidedAt?.getTime() ?? b.approvalRequest.requestedAt?.getTime() ?? 0) - (a.decidedAt?.getTime() ?? a.approvalRequest.requestedAt?.getTime() ?? 0));
          const row = presented.find((i) => i.decision !== "PENDING") ?? presented[0];
          return row ? [{ versionId: v.id, versionNo: v.versionNo, decision: decisionOf(row, viewer), requestId: row.approvalRequest.id, requestTitle: row.approvalRequest.title }] : [];
        })
        .reverse();
      let newer: PortalItem["newer"] = null;
      if (latest.id !== version.id) {
        const presented = proof.versions
          .filter((v) => v.versionNo > version.versionNo)
          .flatMap((v) => v.approvalItems.filter(presentedToClient).map((i) => ({ versionNo: v.versionNo, requestId: i.approvalRequest.id, open: i.approvalRequest.status === "OPEN" && i.decision === "PENDING" })))
          .at(-1);
        newer = presented ?? { versionNo: latest.versionNo, requestId: null, open: false };
      }
      return {
        id: item.id,
        lockVersion: item.lockVersion,
        proofId: proof.id,
        proofTitle: proof.title,
        subtitle: [PROOF_KIND[kind], proof.placement].filter(Boolean).join(" · "),
        media: await mediaView(proof, version, portalFileBase(request.id, version.id)),
        comments: await commentsOf(version.id),
        decision: decisionOf(item, viewer),
        canDecide: mayAct && item.decision === "PENDING" && latest.id === version.id,
        earlier,
        newer,
        rounds: (proof.orderItemId ? outlook.get(proof.orderItemId) : undefined) ?? null,
      };
    }),
  );

  let compare: PortalCompare | null = null;
  if (compareRow && compareVersion) {
    const row = compareVersion.approvalItems.filter(presentedToClient).find((i) => i.decision !== "PENDING") ?? compareVersion.approvalItems.filter(presentedToClient)[0];
    compare = {
      itemId: compareRow.id,
      versionNo: compareVersion.versionNo,
      media: await mediaView(compareRow.proofVersion.proof, compareVersion, portalFileBase(request.id, compareVersion.id)),
      comments: await commentsOf(compareVersion.id),
      decision: decisionOf(row, viewer),
    };
  }

  return {
    viewer: { canApprove: access.canApprove, preview: viewer.preview, contactId: viewer.contactId },
    request: {
      id: request.id,
      title: request.title,
      message: request.message?.trim() || null,
      status: access.status,
      dueDate: request.dueDate,
      requestedAt: request.requestedAt,
      requestedBy: requestedBy?.name ?? null,
      completedAt: request.completedAt,
    },
    order: request.order,
    items,
    compare,
    /** Korrekturrunden je Leistung, in der Reihenfolge der Ergebnisse. */
    rounds: [...outlook.values()],
    /** Wer bei diesem Kunden freigibt – für Kontakte, die nur mitlesen. */
    approvers: approvers.filter((a) => a.contact.id !== viewer.contactId).map((a) => `${a.contact.firstName} ${a.contact.lastName}`.trim()),
  };
});

export type PortalApproval = Awaited<ReturnType<typeof loadPortalApproval>>;

/** Freigaben eines Betrachters über alle seine Aufträge – offene zuerst. */
export const loadPortalApprovals = cache(async () => {
  const viewer = await getViewer();
  const [requests, links] = await Promise.all([
    db.approvalRequest.findMany({
      where: { status: { in: ["OPEN", "COMPLETED"] }, order: portalOrderScope(viewer) },
      orderBy: [{ requestedAt: "desc" }, { createdAt: "desc" }],
      take: 100,
      select: {
        id: true,
        title: true,
        status: true,
        dueDate: true,
        requestedAt: true,
        completedAt: true,
        orderId: true,
        order: { select: { number: true, title: true } },
        items: { select: { decision: true } },
      },
    }),
    db.orderContact.findMany({ where: { contactId: viewer.contactId, portalAccess: true, order: portalOrderScope(viewer) }, select: { orderId: true, canApprove: true } }),
  ]);
  const mayApprove = new Set(links.filter((l) => l.canApprove).map((l) => l.orderId));
  return requests.map((r) => ({
    id: r.id,
    title: r.title,
    status: r.status as "OPEN" | "COMPLETED",
    dueDate: r.dueDate,
    requestedAt: r.requestedAt,
    completedAt: r.completedAt,
    order: r.order,
    total: r.items.length,
    approved: r.items.filter((i) => i.decision === "APPROVED").length,
    changes: r.items.filter((i) => i.decision === "CHANGES_REQUESTED").length,
    pending: r.items.filter((i) => i.decision === "PENDING").length,
    canApprove: mayApprove.has(r.orderId),
  }));
});

/**
 * Datei für den Dateiabruf des Portals: die Datei einer Version, die dem Kunden vorgelegt wurde
 * und zu einem Ergebnis dieser Freigabe gehört – oder der Screenshot eines sichtbaren Kommentars
 * an einer solchen Version. Alles andere ist „nicht gefunden“.
 */
export async function portalProofFile(viewer: PortalViewer, requestId: string, versionId: string, screenshotOf: string | null): Promise<StoredProofFile | null> {
  const access = await portalApprovalAccess(viewer, requestId);
  if (!access) return null;
  const version = await db.proofVersion.findFirst({
    where: {
      id: versionId,
      approvalItems: { some: PRESENTED_TO_CLIENT },
      proof: { orderId: access.orderId, order: portalOrderScope(viewer), versions: { some: { approvalItems: { some: { approvalRequestId: access.id } } } } },
    },
    select: { id: true, file: FILE },
  });
  if (!version) return null;
  if (screenshotOf === null) return version.file && !version.file.deletedAt ? version.file : null;
  const comment = await db.proofComment.findFirst({ where: { id: screenshotOf, proofVersionId: version.id, internal: false }, select: { anchor: true } });
  const fileId = parseAnchor(comment?.anchor)?.screenshotFileId;
  if (!fileId) return null;
  // Der Screenshot muss an diesem Auftrag liegen – eine fremde Datei-ID im Kommentar öffnet nichts.
  return db.fileAsset.findFirst({ where: { id: fileId, deletedAt: null, orderId: access.orderId, category: { in: ["SCREENSHOT", "ATTACHMENT"] } }, ...FILE });
}
