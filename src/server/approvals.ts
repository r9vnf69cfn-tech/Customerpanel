import "server-only";
import { audit } from "@/lib/audit";
import { formatDay } from "@/lib/dates";
import { db, type Tx } from "@/lib/db";
import { ActionError, ConflictError } from "@/lib/errors";
import { logActivity } from "@/server/activity";
import { reevaluateBlockers } from "@/server/blockers";
import { emitEvent } from "@/server/events";
import { queueMail } from "@/server/mail";
import { notifyMany, orderTeamIds } from "@/server/notify";
import { Prisma } from "@/generated/prisma/client";
import type { ProofKind } from "@/generated/prisma/client";

// Entwürfe, Versionen und Freigaben.
//
// Ein Entwurf (Proof) hat Versionen. Kommentare und Entscheidungen hängen immer an einer
// bestimmten Version. Eine Freigabe gilt nur für die Version, zu der sie gegeben wurde – jede
// neue Version braucht ihre eigene. In einer Sammelfreigabe wird jedes Ergebnis einzeln
// entschieden; ein Änderungswunsch braucht einen Kommentar.

export interface ApprovalActor {
  userId: string | null;
  contactId?: string | null;
  label: string;
}

const APP_URL = () => (process.env.APP_URL ?? "http://localhost:3000").replace(/\/$/, "");

export interface ProofAnchor {
  /** Bild/Screenshot: Position in Prozent der Breite und Höhe. */
  x?: number;
  y?: number;
  /** PDF: Seitenzahl. */
  page?: number;
  /** Video: Zeitpunkt in Sekunden. */
  time?: number;
  /** Website-Feedback: Adresse und Ansichtsgröße. */
  url?: string;
  viewport?: string;
  screenshotFileId?: string;
}

export function parseAnchor(raw: unknown): ProofAnchor | null {
  if (!raw || typeof raw !== "object") return null;
  const a = raw as Record<string, unknown>;
  const out: ProofAnchor = {};
  const pct = (v: unknown) => (typeof v === "number" && v >= 0 && v <= 100 ? Math.round(v * 100) / 100 : undefined);
  if (pct(a.x) !== undefined && pct(a.y) !== undefined) {
    out.x = pct(a.x);
    out.y = pct(a.y);
  }
  if (typeof a.page === "number" && a.page >= 1) out.page = Math.floor(a.page);
  if (typeof a.time === "number" && a.time >= 0) out.time = Math.round(a.time * 10) / 10;
  if (typeof a.url === "string" && a.url.length <= 500) out.url = a.url;
  if (typeof a.viewport === "string" && a.viewport.length <= 40) out.viewport = a.viewport;
  if (typeof a.screenshotFileId === "string") out.screenshotFileId = a.screenshotFileId;
  return Object.keys(out).length ? out : null;
}

export function anchorLabel(anchor: ProofAnchor | null): string | null {
  if (!anchor) return null;
  const parts: string[] = [];
  if (anchor.page) parts.push(`Seite ${anchor.page}`);
  if (anchor.time !== undefined) parts.push(`bei ${Math.floor(anchor.time / 60)}:${String(Math.floor(anchor.time % 60)).padStart(2, "0")}`);
  if (anchor.x !== undefined) parts.push("an markierter Stelle");
  if (anchor.viewport) parts.push(anchor.viewport);
  if (anchor.url) parts.push(anchor.url);
  return parts.join(" · ") || null;
}

export async function createProof(
  input: { orderId: string; orderItemId?: string | null; deliverableId?: string | null; sitePageId?: string | null; creativeId?: string | null; adCopyId?: string | null; title: string; kind: ProofKind; placement?: string | null },
  actor: ApprovalActor,
) {
  return db.proof.create({
    data: {
      orderId: input.orderId,
      orderItemId: input.orderItemId ?? null,
      deliverableId: input.deliverableId ?? null,
      sitePageId: input.sitePageId ?? null,
      creativeId: input.creativeId ?? null,
      adCopyId: input.adCopyId ?? null,
      title: input.title,
      kind: input.kind,
      placement: input.placement ?? null,
      createdById: actor.userId,
    },
  });
}

/** Neue Version eines Entwurfs. Der Entwurf ist damit wieder „in Arbeit“ – die neue Version braucht eine eigene Freigabe. */
export async function addProofVersion(input: { proofId: string; fileId?: string | null; url?: string | null; textContent?: unknown; note?: string | null; viewport?: string | null }, actor: ApprovalActor) {
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Proof" WHERE id = ${input.proofId} FOR UPDATE`;
    const proof = await tx.proof.findUnique({ where: { id: input.proofId }, include: { versions: { orderBy: { versionNo: "desc" }, take: 1 } } });
    if (!proof) throw new ActionError("Der Entwurf wurde nicht gefunden.");
    if (!input.fileId && !input.url && input.textContent === undefined) throw new ActionError("Bitte laden Sie eine Datei hoch oder geben Sie eine Adresse an.");
    if (input.fileId) {
      const file = await tx.fileAsset.findFirst({ where: { id: input.fileId, deletedAt: null } });
      if (!file) throw new ActionError("Die hochgeladene Datei wurde nicht gefunden.");
      await tx.fileAsset.update({ where: { id: file.id }, data: { orderId: proof.orderId, category: "PROOF" } });
    }
    const version = await tx.proofVersion.create({
      data: {
        proofId: proof.id,
        versionNo: (proof.versions[0]?.versionNo ?? 0) + 1,
        fileId: input.fileId ?? null,
        url: input.url ?? null,
        textContent: input.textContent === undefined ? undefined : (input.textContent as Prisma.InputJsonValue),
        note: input.note ?? null,
        viewport: input.viewport ?? null,
        createdById: actor.userId,
      },
    });
    await tx.proof.update({ where: { id: proof.id }, data: { status: "DRAFT" } });
    if (proof.deliverableId) await tx.deliverable.updateMany({ where: { id: proof.deliverableId, status: { in: ["PLANNED", "CHANGES_REQUESTED", "APPROVED"] } }, data: { status: "IN_PROGRESS", approvedAt: null } });
    if (proof.creativeId) await tx.creative.updateMany({ where: { id: proof.creativeId, stage: { in: ["IDEA", "BRIEFING", "PRODUCTION", "EDIT"] } }, data: { stage: "INTERNAL_REVIEW" } });
    // Mit der neuen Version sind die Aufgaben „Änderungen einarbeiten“ zu früheren Versionen erledigt.
    const reworked = await tx.approvalItem.findMany({ where: { proofVersion: { proofId: proof.id }, decision: "CHANGES_REQUESTED" }, select: { id: true } });
    if (reworked.length) {
      await tx.task.updateMany({
        where: { sourceType: "APPROVAL_ITEM", sourceId: { in: reworked.map((i) => i.id) }, status: { in: ["TODO", "DOING", "REVIEW"] } },
        data: { status: "DONE", completedAt: new Date(), completedById: actor.userId },
      });
    }
    return version;
  });
}

async function approvers(tx: Tx | typeof db, orderId: string) {
  const rows = await tx.orderContact.findMany({ where: { orderId, portalAccess: true, canApprove: true, contact: { archivedAt: null } }, include: { contact: true } });
  return rows.map((r) => r.contact);
}

/** Legt eine (Sammel-)Freigabe für konkrete Versionen an und bittet die berechtigten Kontakte um Entscheidung. */
export async function requestApproval(
  input: { orderId: string; title: string; message?: string; proofVersionIds: string[]; dueDate?: Date | null; milestoneId?: string | null; blocksTaskIds?: string[] },
  actor: ApprovalActor,
) {
  const ids = [...new Set(input.proofVersionIds)];
  if (ids.length === 0) throw new ActionError("Bitte wählen Sie mindestens einen Entwurf.");
  const request = await db.$transaction(async (tx) => {
    const versions = await tx.proofVersion.findMany({ where: { id: { in: ids } }, include: { proof: { include: { versions: { orderBy: { versionNo: "desc" }, take: 1 } } }, approvalItems: { include: { approvalRequest: true } } } });
    if (versions.length !== ids.length) throw new ActionError("Mindestens ein Entwurf wurde nicht gefunden.");
    for (const v of versions) {
      if (v.proof.orderId !== input.orderId) throw new ActionError("Ein Entwurf gehört nicht zu diesem Auftrag.");
      if (v.proof.versions[0].id !== v.id) throw new ActionError(`Zu „${v.proof.title}“ gibt es eine neuere Version. Bitte geben Sie die aktuelle Version zur Freigabe.`);
      if (v.approvalItems.some((i) => i.approvalRequest.status === "OPEN" && i.decision === "PENDING")) throw new ActionError(`„${v.proof.title}“ liegt dem Kunden bereits zur Freigabe vor.`);
      if (v.approvalItems.some((i) => i.decision === "APPROVED")) throw new ActionError(`„${v.proof.title}“ ist in dieser Version bereits freigegeben.`);
    }
    const contacts = await approvers(tx, input.orderId);
    if (contacts.length === 0) throw new ActionError("Für diesen Auftrag darf noch kein Kontakt freigeben. Bitte legen Sie in der Auftragsakte fest, wer Freigaben erteilt.");
    // Kommt ein Entwurf nach einem Änderungswunsch erneut zur Freigabe, wartet weiterhin dasselbe
    // darauf: Aufgaben und Meilenstein der früheren Freigabe gehen auf die neue über.
    const earlier = await tx.approvalItem.findMany({ where: { decision: "CHANGES_REQUESTED", proofVersion: { proofId: { in: versions.map((v) => v.proofId) } } }, select: { approvalRequestId: true } });
    const inherited = earlier.length
      ? await tx.blocker.findMany({ where: { approvalRequestId: { in: [...new Set(earlier.map((e) => e.approvalRequestId))] } }, include: { task: { select: { status: true } }, milestone: { select: { status: true } } } })
      : [];
    const blockedTaskIds = new Set<string>(input.blocksTaskIds ?? []);
    for (const b of inherited) if (b.taskId && b.task && b.task.status !== "DONE" && b.task.status !== "CANCELLED") blockedTaskIds.add(b.taskId);
    const milestoneId = input.milestoneId ?? inherited.find((b) => b.milestoneId && b.milestone?.status === "PLANNED")?.milestoneId ?? null;
    const created = await tx.approvalRequest.create({
      data: {
        orderId: input.orderId,
        milestoneId,
        title: input.title,
        message: input.message ?? "",
        status: "OPEN",
        dueDate: input.dueDate ?? null,
        requestedById: actor.userId,
        requestedAt: new Date(),
        items: { create: ids.map((proofVersionId) => ({ proofVersionId })) },
      },
    });
    const proofIds = versions.map((v) => v.proofId);
    await tx.proof.updateMany({ where: { id: { in: proofIds } }, data: { status: "IN_REVIEW" } });
    const deliverableIds = versions.map((v) => v.proof.deliverableId).filter((id): id is string => !!id);
    if (deliverableIds.length) await tx.deliverable.updateMany({ where: { id: { in: deliverableIds } }, data: { status: "AWAITING_APPROVAL" } });
    // Offene Korrekturschleifen der betroffenen Leistungen sind mit der neuen Vorlage abgeschlossen.
    const itemIds = [...new Set(versions.map((v) => v.proof.orderItemId).filter((id): id is string => !!id))];
    if (itemIds.length) await tx.revisionRound.updateMany({ where: { orderItemId: { in: itemIds }, closedAt: null }, data: { closedAt: new Date() } });
    for (const taskId of blockedTaskIds) await tx.blocker.create({ data: { orderId: input.orderId, taskId, approvalRequestId: created.id } });
    if (milestoneId) await tx.blocker.create({ data: { orderId: input.orderId, milestoneId, approvalRequestId: created.id } });
    const creativeIds = versions.map((v) => v.proof.creativeId).filter((id): id is string => !!id);
    if (creativeIds.length) await tx.creative.updateMany({ where: { id: { in: creativeIds } }, data: { stage: "CLIENT_APPROVAL" } });
    await logActivity({ type: "STATUS", title: `Zur Freigabe vorgelegt: ${input.title}`, body: versions.map((v) => `${v.proof.title} (Version ${v.versionNo})`).join(", "), orderId: input.orderId, authorUserId: actor.userId, authorLabel: actor.label, clientVisible: true, linkUrl: `/auftraege/${input.orderId}/freigaben/${created.id}`, linkLabel: "Freigabe öffnen" }, tx);
    return { created, contacts, count: versions.length };
  });
  const order = await db.order.findUnique({ where: { id: input.orderId }, select: { title: true, companyId: true } });
  for (const contact of request.contacts) {
    if (!contact.email) continue;
    await queueMail({
      to: contact.email,
      toName: `${contact.firstName} ${contact.lastName}`,
      templateKey: "approval.requested",
      subject: "Bitte um Freigabe: {titel}",
      body: "Guten Tag,\n\nfür „{auftrag}“ {anzahl} zur Freigabe bereit: {titel}.{frist}\n\n{nachricht}Ansehen, kommentieren und entscheiden können Sie hier:\n{link}",
      vars: {
        auftrag: order?.title ?? "",
        titel: input.title,
        anzahl: request.count === 1 ? "liegt ein Entwurf" : `liegen ${request.count} Entwürfe`,
        frist: input.dueDate ? ` Bitte entscheiden Sie bis ${formatDay(input.dueDate)}.` : "",
        nachricht: input.message?.trim() ? `${input.message.trim()}\n\n` : "",
        link: `${APP_URL()}/portal/freigaben/${request.created.id}`,
      },
      dedupeKey: `approval.requested:${request.created.id}:${contact.id}`,
      relatedType: "ApprovalRequest",
      relatedId: request.created.id,
      companyId: order?.companyId,
      orderId: input.orderId,
      createdById: actor.userId,
    });
  }
  return request.created;
}

export interface DecisionInput {
  itemId: string;
  decision: "APPROVED" | "CHANGES_REQUESTED";
  comment?: string | null;
  /** Fassung, die der Entscheidende gesehen hat. Schützt vor Entscheidungen auf veraltetem Stand. */
  expectedVersion?: number | null;
}

/**
 * Entscheidet ein oder mehrere Ergebnisse einer Freigabe – jedes einzeln. Alle Entscheidungen
 * eines Aufrufs gelten gemeinsam oder gar nicht.
 */
export async function decideItems(input: { decisions: DecisionInput[]; method?: string | null }, actor: ApprovalActor) {
  if (input.decisions.length === 0) throw new ActionError("Bitte treffen Sie mindestens eine Entscheidung.");
  const outcome = await db.$transaction(async (tx) => {
    const ids = input.decisions.map((d) => d.itemId);
    await tx.$queryRaw`SELECT id FROM "ApprovalItem" WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`;
    const items = await tx.approvalItem.findMany({
      where: { id: { in: ids } },
      include: { approvalRequest: true, proofVersion: { include: { proof: { include: { versions: { orderBy: { versionNo: "desc" }, take: 1 }, orderItem: true } } } } },
    });
    if (items.length !== ids.length) throw new ActionError("Mindestens ein Ergebnis wurde nicht gefunden.");
    const requestIds = new Set(items.map((i) => i.approvalRequestId));
    if (requestIds.size > 1) throw new ActionError("Die Entscheidungen gehören zu verschiedenen Freigaben.");
    const request = items[0].approvalRequest;
    if (request.status !== "OPEN") throw new ConflictError("Diese Freigabe ist bereits abgeschlossen oder wurde zurückgezogen.");
    const decided: { itemId: string; proofTitle: string; versionNo: number; decision: string; orderItemId: string | null }[] = [];
    for (const d of input.decisions) {
      const item = items.find((i) => i.id === d.itemId)!;
      const proof = item.proofVersion.proof;
      if (item.decision !== "PENDING") {
        throw new ConflictError(`„${proof.title}“ wurde bereits ${item.decision === "APPROVED" ? "freigegeben" : "mit Änderungswunsch zurückgegeben"}${item.decidedByName ? ` (von ${item.decidedByName})` : ""}. Bitte laden Sie die Seite neu.`);
      }
      if (d.expectedVersion !== undefined && d.expectedVersion !== null && d.expectedVersion !== item.lockVersion) throw new ConflictError();
      if (proof.versions[0].id !== item.proofVersionId) {
        throw new ConflictError(`Zu „${proof.title}“ gibt es inzwischen Version ${proof.versions[0].versionNo}. Die Freigabe von Version ${item.proofVersion.versionNo} ist nicht mehr möglich.`);
      }
      const comment = d.comment?.trim() ?? "";
      if (d.decision === "CHANGES_REQUESTED" && !comment) throw new ActionError(`Bitte beschreiben Sie, was an „${proof.title}“ geändert werden soll.`, { [`comment-${item.id}`]: "Für einen Änderungswunsch brauchen wir einen Kommentar." });
      await tx.approvalItem.update({
        where: { id: item.id },
        data: { decision: d.decision, comment: comment || null, decidedAt: new Date(), decidedByContactId: actor.contactId ?? null, decidedByUserId: actor.contactId ? null : actor.userId, decidedByName: input.method ? `${actor.label} (${input.method})` : actor.label, lockVersion: { increment: 1 } },
      });
      const approved = d.decision === "APPROVED";
      await tx.proof.update({ where: { id: proof.id }, data: { status: approved ? "APPROVED" : "CHANGES_REQUESTED" } });
      if (proof.deliverableId) await tx.deliverable.update({ where: { id: proof.deliverableId }, data: { status: approved ? "APPROVED" : "CHANGES_REQUESTED", approvedAt: approved ? new Date() : null } });
      if (proof.sitePageId) await tx.sitePage.update({ where: { id: proof.sitePageId }, data: { designStatus: approved ? "APPROVED" : "CHANGES_REQUESTED" } });
      if (proof.creativeId) await tx.creative.updateMany({ where: { id: proof.creativeId, stage: "CLIENT_APPROVAL" }, data: approved ? { stage: "APPROVED" } : { stage: "EDIT" } });
      if (proof.adCopyId) await tx.adCopy.update({ where: { id: proof.adCopyId }, data: { status: approved ? "APPROVED" : "CHANGES_REQUESTED" } });
      if (!approved) {
        // Änderungswunsch als Kommentar an genau dieser Version festhalten und der laufenden Korrekturschleife zuordnen
        let roundId: string | null = null;
        if (proof.orderItemId) {
          let round = await tx.revisionRound.findFirst({ where: { orderItemId: proof.orderItemId, closedAt: null }, orderBy: { number: "desc" } });
          if (!round) {
            const last = await tx.revisionRound.findFirst({ where: { orderItemId: proof.orderItemId }, orderBy: { number: "desc" } });
            round = await tx.revisionRound.create({ data: { orderItemId: proof.orderItemId, number: (last?.number ?? 0) + 1, title: request.title, createdById: actor.userId } });
          }
          roundId = round.id;
          await tx.proofComment.updateMany({ where: { proofVersionId: item.proofVersionId, roundId: null, resolvedAt: null, internal: false }, data: { roundId } });
        }
        await tx.proofComment.create({ data: { proofVersionId: item.proofVersionId, authorUserId: actor.contactId ? null : actor.userId, authorContactId: actor.contactId ?? null, authorName: actor.label, body: comment, roundId } });
      }
      decided.push({ itemId: item.id, proofTitle: proof.title, versionNo: item.proofVersion.versionNo, decision: d.decision, orderItemId: proof.orderItemId });
      await audit(
        { actorUserId: actor.contactId ? null : actor.userId, actorContactId: actor.contactId ?? null, actorLabel: actor.label, action: approved ? "approval.approved" : "approval.changes_requested", entityType: "ProofVersion", entityId: item.proofVersionId, summary: `„${proof.title}“ Version ${item.proofVersion.versionNo} ${approved ? "freigegeben" : "mit Änderungswunsch zurückgegeben"}`, after: { decision: d.decision, comment: comment || null, method: input.method ?? (actor.contactId ? "Kundenportal" : "intern erfasst"), approvalRequestId: request.id }, orderId: request.orderId },
        tx,
      );
    }
    const rest = await tx.approvalItem.count({ where: { approvalRequestId: request.id, decision: "PENDING" } });
    if (rest === 0) await tx.approvalRequest.update({ where: { id: request.id }, data: { status: "COMPLETED", completedAt: new Date() } });
    const approvedCount = decided.filter((d) => d.decision === "APPROVED").length;
    const changeCount = decided.length - approvedCount;
    await logActivity(
      {
        type: "DECISION",
        title: `${request.title}: ${[approvedCount ? `${approvedCount} freigegeben` : "", changeCount ? `${changeCount} mit Änderungswunsch` : ""].filter(Boolean).join(", ")}`,
        body: decided.map((d) => `${d.proofTitle} (Version ${d.versionNo}): ${d.decision === "APPROVED" ? "freigegeben" : "Änderung gewünscht"}`).join("\n"),
        orderId: request.orderId,
        authorUserId: actor.contactId ? null : actor.userId,
        authorContactId: actor.contactId ?? null,
        authorLabel: actor.label,
        clientVisible: true,
        linkUrl: `/auftraege/${request.orderId}/freigaben/${request.id}`,
        linkLabel: "Freigabe öffnen",
      },
      tx,
    );
    await reevaluateBlockers(tx, request.orderId);
    return { request, decided, completed: rest === 0, approvedCount, changeCount };
  });
  if (actor.contactId) {
    await notifyMany(await orderTeamIds(outcome.request.orderId), {
      type: "DECISION",
      title: `${actor.label}: ${outcome.request.title}`,
      body: [outcome.approvedCount ? `${outcome.approvedCount} freigegeben` : "", outcome.changeCount ? `${outcome.changeCount} mit Änderungswunsch` : ""].filter(Boolean).join(", "),
      link: `/auftraege/${outcome.request.orderId}/freigaben/${outcome.request.id}`,
      groupKey: `approval:${outcome.request.id}`,
    });
  }
  for (const d of outcome.decided) {
    await emitEvent("approval.decided", { entityType: "ApprovalItem", entityId: d.itemId, orderId: outcome.request.orderId, actorUserId: actor.contactId ? null : actor.userId, actorLabel: actor.label, data: { decision: d.decision, requestCompleted: outcome.completed } });
  }
  return outcome;
}

export async function withdrawApproval(requestId: string, actor: ApprovalActor) {
  return db.$transaction(async (tx) => {
    const request = await tx.approvalRequest.findUnique({ where: { id: requestId }, include: { items: { include: { proofVersion: true } } } });
    if (!request) throw new ActionError("Die Freigabe wurde nicht gefunden.");
    if (request.status !== "OPEN") throw new ActionError("Nur offene Freigaben können zurückgezogen werden.");
    await tx.approvalRequest.update({ where: { id: requestId }, data: { status: "WITHDRAWN", completedAt: new Date() } });
    const pending = request.items.filter((i) => i.decision === "PENDING").map((i) => i.proofVersion.proofId);
    if (pending.length) await tx.proof.updateMany({ where: { id: { in: pending }, status: "IN_REVIEW" }, data: { status: "DRAFT" } });
    await tx.blocker.deleteMany({ where: { approvalRequestId: requestId } });
    await logActivity({ type: "STATUS", title: `Freigabe zurückgezogen: ${request.title}`, orderId: request.orderId, authorUserId: actor.userId, authorLabel: actor.label, clientVisible: true }, tx);
  });
}

/** Kommentar an einer bestimmten Version – optional an einer Bildstelle, PDF-Seite oder einem Videozeitpunkt. */
export async function addComment(input: { proofVersionId: string; body: string; anchor?: unknown; internal?: boolean }, actor: ApprovalActor) {
  const version = await db.proofVersion.findUnique({ where: { id: input.proofVersionId }, include: { proof: { include: { order: { select: { title: true } } } } } });
  if (!version) throw new ActionError("Die Version wurde nicht gefunden.");
  const anchor = parseAnchor(input.anchor);
  const comment = await db.proofComment.create({
    data: {
      proofVersionId: version.id,
      authorUserId: actor.contactId ? null : actor.userId,
      authorContactId: actor.contactId ?? null,
      authorName: actor.label,
      body: input.body,
      anchor: anchor ? (anchor as Prisma.InputJsonValue) : undefined,
      // Kommentare von Kunden sind nie intern; interne Kommentare sieht der Kunde nicht.
      internal: actor.contactId ? false : !!input.internal,
    },
  });
  if (actor.contactId) {
    await notifyMany(await orderTeamIds(version.proof.orderId), { type: "REPLY", title: `Kommentar zu „${version.proof.title}“ (Version ${version.versionNo})`, body: input.body.slice(0, 200), link: `/auftraege/${version.proof.orderId}/freigaben/entwurf/${version.proofId}?version=${version.versionNo}#kommentar-${comment.id}`, groupKey: `comment:${version.proofId}`, groupTitle: `{n} Kommentare zu „${version.proof.title}“` });
  }
  return comment;
}

export async function resolveComment(input: { commentId: string; resolved: boolean }, actor: ApprovalActor) {
  void actor;
  return db.proofComment.update({ where: { id: input.commentId }, data: { resolvedAt: input.resolved ? new Date() : null } });
}

/** Macht aus einem Kommentar eine Aufgabe und merkt die Verbindung. */
export async function commentToTask(input: { commentId: string; assigneeId?: string | null; dueDate?: Date | null }, actor: ApprovalActor) {
  const comment = await db.proofComment.findUnique({ where: { id: input.commentId }, include: { proofVersion: { include: { proof: true } } } });
  if (!comment) throw new ActionError("Der Kommentar wurde nicht gefunden.");
  if (comment.taskId) throw new ActionError("Aus diesem Kommentar ist bereits eine Aufgabe entstanden.");
  const proof = comment.proofVersion.proof;
  const label = anchorLabel(parseAnchor(comment.anchor));
  const task = await db.task.create({
    data: {
      orderId: proof.orderId,
      orderItemId: proof.orderItemId,
      deliverableId: proof.deliverableId,
      title: `Änderung an „${proof.title}“: ${comment.body.slice(0, 80)}${comment.body.length > 80 ? "…" : ""}`,
      description: `${comment.body}\n\nKommentar von ${comment.authorName} zu Version ${comment.proofVersion.versionNo}${label ? ` (${label})` : ""}.`,
      assigneeId: input.assigneeId ?? null,
      dueDate: input.dueDate ?? null,
      sourceType: "COMMENT",
      sourceId: comment.id,
      createdById: actor.userId,
    },
  });
  await db.proofComment.update({ where: { id: comment.id }, data: { taskId: task.id } });
  return task;
}

export interface RevisionStatus {
  orderItemId: string;
  included: number;
  used: number;
  openRound: { id: string; number: number; comments: number } | null;
  exceeded: boolean;
}

/** Vereinbarte und verbrauchte Korrekturschleifen einer Leistung. */
export async function revisionStatus(orderItemId: string): Promise<RevisionStatus> {
  const item = await db.orderItem.findUnique({ where: { id: orderItemId }, include: { revisionRounds: { include: { _count: { select: { comments: true } } }, orderBy: { number: "asc" } } } });
  if (!item) throw new ActionError("Die Leistung wurde nicht gefunden.");
  const counted = item.revisionRounds.filter((r) => r.countsAgainstIncluded);
  const open = item.revisionRounds.find((r) => !r.closedAt) ?? null;
  return {
    orderItemId,
    included: item.includedRevisions,
    used: counted.length,
    openRound: open ? { id: open.id, number: open.number, comments: open._count.comments } : null,
    exceeded: counted.length > item.includedRevisions,
  };
}
