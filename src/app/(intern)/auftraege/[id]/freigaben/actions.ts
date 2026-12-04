"use server";

import { z } from "zod";
import { anchorFields, anchorFromForm } from "@/components/proof/anchor-input";
import { assertOrderAccess } from "@/lib/access";
import { formAction } from "@/lib/action";
import { today } from "@/lib/dates";
import { db } from "@/lib/db";
import { plural } from "@/lib/format";
import { hasPermission } from "@/lib/permissions";
import { actionUser, ActionError, type SessionUser } from "@/lib/session";
import { zBool, zId, zNullableText, zOptionalDay, zOptionalId, zOptionalText, zStringList, zText, zUrlOptional, zVersion } from "@/lib/validation";
import {
  addComment,
  addProofVersion,
  bundleComments,
  commentToTask,
  createProof,
  decideItems,
  remindApproval,
  requestApproval,
  resolveComment,
  setCommentVisibility,
  setInternalReview,
  setRoundCounting,
  withdrawApproval,
  type ApprovalActor,
} from "@/server/approvals";

// Aktionen des Freigabecenters. Jede Aktion prüft zuerst das Recht und den Zugriff auf genau
// diesen Auftrag, danach, ob Entwurf, Version, Kommentar oder Freigabe wirklich zu ihm gehören –
// IDs aus dem Browser sind kein Nachweis. Die Fachlogik liegt in `@/server/approvals`.

const actor = (user: SessionUser): ApprovalActor => ({ userId: user.id, label: user.name });

const UPLOADING = "Die Datei wird noch übertragen. Bitte warten Sie einen Moment und senden Sie dann erneut.";

async function proofInOrder(orderId: string, proofId: string) {
  const proof = await db.proof.findFirst({ where: { id: proofId, orderId }, select: { id: true, title: true } });
  if (!proof) throw new ActionError("Dieser Entwurf gehört nicht zu diesem Auftrag.");
  return proof;
}

async function versionInOrder(orderId: string, versionId: string) {
  const version = await db.proofVersion.findFirst({ where: { id: versionId, proof: { orderId } }, select: { id: true, versionNo: true, proofId: true } });
  if (!version) throw new ActionError("Diese Version gehört nicht zu diesem Auftrag.");
  return version;
}

async function commentInOrder(orderId: string, commentId: string) {
  const comment = await db.proofComment.findFirst({ where: { id: commentId, proofVersion: { proof: { orderId } } }, select: { id: true, internal: true } });
  if (!comment) throw new ActionError("Dieser Kommentar gehört nicht zu diesem Auftrag.");
  return comment;
}

async function requestInOrder(orderId: string, requestId: string) {
  const request = await db.approvalRequest.findFirst({ where: { id: requestId, orderId }, select: { id: true, title: true } });
  if (!request) throw new ActionError("Diese Freigabe gehört nicht zu diesem Auftrag.");
  return request;
}

/**
 * Eine Datei-ID aus dem Browser zählt nur, wenn der Benutzer die Datei selbst zu diesem Auftrag
 * hochgeladen hat. So lässt sich keine fremde oder vertrauliche Datei als Entwurf einhängen.
 */
async function ownUpload(user: SessionUser, orderId: string, fileId: string, categories: string[]) {
  const file = await db.fileAsset.findFirst({ where: { id: fileId, deletedAt: null, orderId, uploadedByUserId: user.id, category: { in: categories } }, select: { id: true, mimeType: true } });
  if (!file) throw new ActionError("Die hochgeladene Datei wurde nicht gefunden. Bitte laden Sie sie erneut hoch.", { fileId: "Bitte erneut hochladen." });
  return file;
}

const sourceFields = {
  source: z.enum(["file", "url"]),
  fileId: zOptionalId,
  url: zUrlOptional,
  note: zNullableText(1000),
  viewport: zNullableText(40),
};

type Source = { source: "file" | "url"; fileId?: string; url: string | null };

/** Datei oder Vorschau-Adresse einer neuen Version – geprüft und mit der Art, die sich daraus ergibt. */
async function resolveSource(user: SessionUser, orderId: string, data: Source, formData: FormData) {
  if (formData.get("__uploading")) throw new ActionError(UPLOADING);
  if (data.source === "url") {
    if (!data.url) throw new ActionError("Bitte geben Sie die Adresse der Vorschau an.", { url: "Bitte ausfüllen." });
    return { fileId: null, url: data.url, kind: "URL" as const };
  }
  if (!data.fileId) throw new ActionError("Bitte laden Sie die Datei des Entwurfs hoch.", { fileId: "Bitte eine Datei wählen." });
  const file = await ownUpload(user, orderId, data.fileId, ["DESIGN", "PROOF", "ATTACHMENT"]);
  const kind = file.mimeType.startsWith("image/") ? ("IMAGE" as const) : file.mimeType === "application/pdf" ? ("PDF" as const) : file.mimeType.startsWith("video/") ? ("VIDEO" as const) : null;
  if (!kind) throw new ActionError("Als Entwurf eignen sich Bilder, PDF-Dateien und Videos.", { fileId: "Dieses Format lässt sich nicht als Entwurf prüfen." });
  return { fileId: file.id, url: null, kind };
}

// ── Ergebnisse und Versionen ────────────────────────────────────────────────

export const createProofAction = formAction(
  z.object({ orderId: zId, title: zText(160, "Bitte geben Sie dem Ergebnis einen Titel."), target: zOptionalText(80), placement: zNullableText(120), ...sourceFields }),
  async (data, formData) => {
    const user = await actionUser("approvals.manage");
    await assertOrderAccess(user, data.orderId);
    const source = await resolveSource(user, data.orderId, data, formData);

    let orderItemId: string | null = null;
    let deliverableId: string | null = null;
    const [targetKind, targetId] = data.target.split(":");
    if (targetKind === "item" && targetId) {
      const item = await db.orderItem.findFirst({ where: { id: targetId, orderId: data.orderId }, select: { id: true } });
      if (!item) throw new ActionError("Die gewählte Leistung gehört nicht zu diesem Auftrag.", { target: "Bitte neu wählen." });
      orderItemId = item.id;
    } else if (targetKind === "deliverable" && targetId) {
      const deliverable = await db.deliverable.findFirst({ where: { id: targetId, orderId: data.orderId }, select: { id: true, orderItemId: true } });
      if (!deliverable) throw new ActionError("Das gewählte Ergebnis gehört nicht zu diesem Auftrag.", { target: "Bitte neu wählen." });
      deliverableId = deliverable.id;
      orderItemId = deliverable.orderItemId;
    }

    // Erneutes Absenden derselben Datei legt nichts doppelt an.
    if (source.fileId) {
      const existing = await db.proofVersion.findFirst({ where: { fileId: source.fileId }, select: { id: true } });
      if (existing) return { message: "Das Ergebnis ist bereits angelegt." };
    } else {
      const twin = await db.proof.findFirst({ where: { orderId: data.orderId, title: data.title, versions: { some: { url: source.url } } }, select: { id: true } });
      if (twin) throw new ActionError("Ein Ergebnis mit diesem Titel und dieser Adresse gibt es bereits.", { title: "Bitte einen anderen Titel wählen." });
    }

    const proof = await createProof({ orderId: data.orderId, orderItemId, deliverableId, title: data.title, kind: source.kind, placement: data.placement }, actor(user));
    try {
      await addProofVersion({ proofId: proof.id, fileId: source.fileId, url: source.url, note: data.note, viewport: data.viewport }, actor(user));
    } catch (error) {
      // Ohne erste Version bliebe ein leeres Ergebnis zurück.
      await db.proof.delete({ where: { id: proof.id } }).catch(() => undefined);
      throw error;
    }
    return { message: `„${data.title}“ angelegt – Version 1 ist in Arbeit.` };
  },
);

export const addVersionAction = formAction(z.object({ orderId: zId, proofId: zId, origin: zOptionalText(20), ...sourceFields }), async (data, formData) => {
  const user = await actionUser("approvals.manage");
  await assertOrderAccess(user, data.orderId);
  const proof = await proofInOrder(data.orderId, data.proofId);
  const source = await resolveSource(user, data.orderId, data, formData);
  const target = data.origin === "tisch" ? `/auftraege/${data.orderId}/freigaben/entwurf/${proof.id}` : undefined;
  if (source.fileId) {
    const existing = await db.proofVersion.findFirst({ where: { fileId: source.fileId, proofId: proof.id }, select: { versionNo: true } });
    if (existing) return { message: `Version ${existing.versionNo} ist bereits hochgeladen.`, redirectTo: target };
  }
  const version = await addProofVersion({ proofId: proof.id, fileId: source.fileId, url: source.url, note: data.note, viewport: data.viewport }, actor(user));
  return { message: `Version ${version.versionNo} hochgeladen. Sie braucht eine eigene Freigabe.`, redirectTo: target };
});

export const setReviewAction = formAction(z.object({ orderId: zId, versionId: zId, reviewed: zBool }), async (data) => {
  const user = await actionUser("approvals.manage");
  await assertOrderAccess(user, data.orderId);
  const version = await versionInOrder(data.orderId, data.versionId);
  await setInternalReview({ proofVersionId: version.id, reviewed: data.reviewed }, actor(user));
  return { message: data.reviewed ? `Version ${version.versionNo} ist intern geprüft.` : "Interne Prüfung zurückgenommen." };
});

// ── Freigaben ───────────────────────────────────────────────────────────────

export const requestApprovalAction = formAction(
  z.object({ orderId: zId, title: zText(160, "Bitte geben Sie der Freigabe einen Titel."), message: zOptionalText(2000), dueDate: zOptionalDay, milestoneId: zOptionalId, versionIds: zStringList }),
  async (data) => {
    const user = await actionUser("approvals.manage");
    await assertOrderAccess(user, data.orderId);
    if (data.versionIds.length === 0) throw new ActionError("Bitte wählen Sie mindestens ein Ergebnis.", { versionIds: "Bitte mindestens ein Ergebnis wählen." });
    if (data.dueDate && data.dueDate.getTime() < today().getTime()) throw new ActionError("Die Frist liegt in der Vergangenheit.", { dueDate: "Bitte ein Datum ab heute wählen." });
    if (data.milestoneId) {
      const milestone = await db.milestone.findFirst({ where: { id: data.milestoneId, orderId: data.orderId, status: "PLANNED" }, select: { id: true } });
      if (!milestone) throw new ActionError("Der gewählte Meilenstein gehört nicht zu diesem Auftrag oder ist nicht mehr offen.", { milestoneId: "Bitte neu wählen." });
    }
    // Ob die Versionen zum Auftrag gehören, aktuell und noch nicht vorgelegt sind, prüft die Fachfunktion.
    const request = await requestApproval({ orderId: data.orderId, title: data.title, message: data.message, proofVersionIds: data.versionIds, dueDate: data.dueDate, milestoneId: data.milestoneId ?? null }, actor(user));
    const mails = await db.outboxMessage.count({ where: { relatedType: "ApprovalRequest", relatedId: request.id } });
    return { message: `Zur Freigabe vorgelegt. ${mails === 0 ? "Es wurde keine E-Mail vorgemerkt – kein freigabeberechtigter Kontakt hat eine Adresse." : `${mails === 1 ? "Die Benachrichtigung steht" : "Die Benachrichtigungen stehen"} im E-Mail-Ausgang.`}` };
  },
);

export const withdrawApprovalAction = formAction(z.object({ orderId: zId, requestId: zId }), async (data) => {
  const user = await actionUser("approvals.manage");
  await assertOrderAccess(user, data.orderId);
  const request = await requestInOrder(data.orderId, data.requestId);
  await withdrawApproval(request.id, actor(user));
  return { message: `„${request.title}“ zurückgezogen. Bereits getroffene Entscheidungen bleiben erhalten.` };
});

export const remindApprovalAction = formAction(z.object({ orderId: zId, requestId: zId }), async (data) => {
  const user = await actionUser("approvals.manage");
  await assertOrderAccess(user, data.orderId);
  const request = await requestInOrder(data.orderId, data.requestId);
  const { sent } = await remindApproval(request.id, actor(user));
  return { message: `${sent === 1 ? "Eine Erinnerung steht" : `${sent} Erinnerungen stehen`} im E-Mail-Ausgang.` };
});

/** Eine Entscheidung festhalten, die der Kunde auf anderem Weg mitgeteilt hat – mit Angabe des Wegs. */
export const recordDecisionAction = formAction(
  z.object({ orderId: zId, itemId: zId, decision: z.enum(["APPROVED", "CHANGES_REQUESTED"], { error: "Bitte wählen Sie die Entscheidung." }), comment: zOptionalText(4000), method: z.enum(["Telefon", "E-Mail", "Besprechung"], { error: "Bitte wählen Sie, wie die Entscheidung mitgeteilt wurde." }), version: zVersion }),
  async (data) => {
    const user = await actionUser("approvals.manage");
    await assertOrderAccess(user, data.orderId);
    const item = await db.approvalItem.findFirst({ where: { id: data.itemId, approvalRequest: { orderId: data.orderId } }, select: { id: true } });
    if (!item) throw new ActionError("Dieses Ergebnis gehört nicht zu einer Freigabe dieses Auftrags.");
    if (data.decision === "CHANGES_REQUESTED" && !data.comment) throw new ActionError("Bitte halten Sie fest, was geändert werden soll.", { comment: "Für einen Änderungswunsch brauchen wir einen Kommentar." });
    await decideItems({ decisions: [{ itemId: item.id, decision: data.decision, comment: data.comment, expectedVersion: data.version }], method: data.method }, actor(user));
    return { message: data.decision === "APPROVED" ? "Freigabe festgehalten." : "Änderungswunsch festgehalten." };
  },
);

// ── Kommentare ──────────────────────────────────────────────────────────────

export const addCommentAction = formAction(z.object({ orderId: zId, versionId: zId, body: zText(4000, "Bitte schreiben Sie einen Kommentar."), visible: zBool, ...anchorFields }), async (data, formData) => {
  // Interne Kommentare schreibt, wer den Auftrag sieht; für den Kunden sichtbar nur, wer Freigaben einholt.
  const user = await actionUser();
  await assertOrderAccess(user, data.orderId);
  if (formData.get("__uploading")) throw new ActionError(UPLOADING);
  const version = await versionInOrder(data.orderId, data.versionId);
  if (data.visible && !hasPermission(user, "approvals.manage")) throw new ActionError("Kommentare für den Kunden schreibt, wer Freigaben einholt. Bitte speichern Sie Ihren Kommentar intern.");
  const anchor = anchorFromForm(data);
  if (anchor?.screenshotFileId) await ownUpload(user, data.orderId, anchor.screenshotFileId, ["SCREENSHOT", "ATTACHMENT"]);
  await addComment({ proofVersionId: version.id, body: data.body, anchor: anchor ?? undefined, internal: !data.visible }, actor(user));
  return { message: data.visible ? "Kommentar gespeichert – der Kunde sieht ihn." : "Interner Kommentar gespeichert." };
});

export const resolveCommentAction = formAction(z.object({ orderId: zId, commentId: zId, resolved: zBool }), async (data) => {
  const user = await actionUser("approvals.manage");
  await assertOrderAccess(user, data.orderId);
  const comment = await commentInOrder(data.orderId, data.commentId);
  await resolveComment({ commentId: comment.id, resolved: data.resolved }, actor(user));
  return { message: data.resolved ? "Kommentar erledigt." : "Kommentar wieder offen." };
});

export const setCommentVisibilityAction = formAction(z.object({ orderId: zId, commentId: zId, internal: zBool }), async (data) => {
  const user = await actionUser("approvals.manage");
  await assertOrderAccess(user, data.orderId);
  const comment = await commentInOrder(data.orderId, data.commentId);
  await setCommentVisibility({ commentId: comment.id, internal: data.internal }, actor(user));
  return { message: data.internal ? "Der Kommentar ist wieder nur intern sichtbar." : "Der Kunde sieht den Kommentar jetzt." };
});

export const commentToTaskAction = formAction(z.object({ orderId: zId, commentId: zId, assigneeId: zOptionalId, dueDate: zOptionalDay }), async (data) => {
  const user = await actionUser("approvals.manage", "tasks.manage");
  await assertOrderAccess(user, data.orderId);
  const comment = await commentInOrder(data.orderId, data.commentId);
  if (data.assigneeId) {
    // Zuständig kann nur sein, wer zum Team des Auftrags gehört.
    const order = await db.order.findFirst({ where: { id: data.orderId, OR: [{ leadUserId: data.assigneeId }, { members: { some: { userId: data.assigneeId } } }] }, select: { id: true } });
    const person = await db.user.findFirst({ where: { id: data.assigneeId, active: true, role: { not: "CLIENT" } }, select: { id: true } });
    if (!order || !person) throw new ActionError("Diese Person gehört nicht zum Team des Auftrags.", { assigneeId: "Bitte eine Person aus dem Team wählen." });
  }
  await commentToTask({ commentId: comment.id, assigneeId: data.assigneeId ?? null, dueDate: data.dueDate }, actor(user));
  return { message: "Aufgabe angelegt." };
});

// ── Korrekturrunden ─────────────────────────────────────────────────────────

export const bundleCommentsAction = formAction(z.object({ orderId: zId, commentIds: zStringList, title: zNullableText(160), goodwill: zBool }), async (data) => {
  const user = await actionUser("approvals.manage");
  await assertOrderAccess(user, data.orderId);
  // Dass alle Kommentare zu diesem Auftrag und zu einer Leistung gehören, prüft die Fachfunktion.
  const result = await bundleComments({ orderId: data.orderId, commentIds: data.commentIds, title: data.title, counts: !data.goodwill }, actor(user));
  if (result.added === 0 && !result.created) return { message: `Die Kommentare gehören bereits zu Korrekturrunde ${result.round.number}.` };
  return { message: `${plural(result.added, "Kommentar", "Kommentare")} in Korrekturrunde ${result.round.number} gebündelt.` };
});

export const setRoundCountingAction = formAction(z.object({ orderId: zId, roundId: zId, counts: zBool }), async (data) => {
  const user = await actionUser("approvals.manage");
  await assertOrderAccess(user, data.orderId);
  const round = await db.revisionRound.findFirst({ where: { id: data.roundId, orderItem: { orderId: data.orderId } }, select: { id: true, number: true } });
  if (!round) throw new ActionError("Diese Korrekturrunde gehört nicht zu diesem Auftrag.");
  await setRoundCounting({ roundId: round.id, counts: data.counts }, actor(user));
  return { message: data.counts ? `Korrekturrunde ${round.number} zählt als vereinbarte Runde.` : `Korrekturrunde ${round.number} zählt nicht mit (Kulanz).` };
});
