"use server";

import { z } from "zod";
import { assertOrderAccess } from "@/lib/access";
import { ActionError, assertVersion, formAction } from "@/lib/action";
import { isoDay, today } from "@/lib/dates";
import { db } from "@/lib/db";
import { plural } from "@/lib/format";
import { actionUser, type SessionUser } from "@/lib/session";
import { loadAgency } from "@/lib/settings";
import { zBool, zId, zNullableText, zOptionalDay, zOptionalId, zOptionalText, zStringList, zText, zVersion } from "@/lib/validation";
import { reevaluateBlockers } from "@/server/blockers";
import {
  addMaterialRequest,
  answerQuery,
  askQuery,
  checkMaterial,
  closeQuery,
  markMaterialUnavailable,
  receiveMaterial,
  remindOpenMaterial,
  reopenBriefing,
  reviewBriefing,
  sendBriefing,
  updateAccess,
  updateMaterialRequest,
} from "@/server/onboarding";

// Aktionen des Reiters „Material“: Material, Zugänge, Briefing und Rückfragen eines Auftrags.
// Jede Aktion prüft Recht und Zugriff auf genau diesen Auftrag und danach, dass der
// angesprochene Datensatz zu diesem Auftrag gehört – erst dann ruft sie die Fachfunktion.

const actor = (user: SessionUser) => ({ userId: user.id, label: user.name });

/** Bearbeiten dürfen Projektleitung und Mitarbeit; freie Mitarbeitende lesen nur. */
async function editor(orderId: string): Promise<SessionUser> {
  const user = await actionUser("orders.manage", "tasks.manage");
  await assertOrderAccess(user, orderId);
  return user;
}

async function materialOf(orderId: string, id: string) {
  const material = await db.materialRequest.findFirst({ where: { id, orderId }, select: { id: true, title: true, status: true, responsibleContactId: true } });
  if (!material) throw new ActionError("Die Materialanforderung gehört nicht zu diesem Auftrag.");
  return material;
}

/**
 * Zuständig sein kann nur ein Kontakt, der diesem Auftrag zugeordnet ist. Wer bereits eingetragen
 * ist (`current`), bleibt es beim Speichern – auch wenn er dem Auftrag inzwischen nicht mehr
 * zugeordnet ist; die Fachfunktion prüft weiterhin, dass er zum Kunden gehört.
 */
async function orderContactOf(orderId: string, contactId: string | undefined, current: string | null = null, field = "responsibleContactId"): Promise<string | null> {
  if (!contactId) return null;
  if (contactId === current) return contactId;
  const link = await db.orderContact.findFirst({ where: { orderId, contactId, contact: { archivedAt: null } }, select: { contactId: true } });
  if (!link) throw new ActionError("Dieser Kontakt ist dem Auftrag nicht zugeordnet.", { [field]: "Bitte einen Kontakt des Auftrags wählen." });
  return link.contactId;
}

async function testMode(): Promise<boolean> {
  return (await loadAgency()).testMode;
}

// ── Material ───────────────────────────────────────────────────────────────

export const addMaterialAction = formAction(
  z.object({
    orderId: zId,
    title: zText(160, "Bitte benennen, was gebraucht wird."),
    description: zOptionalText(1000),
    required: zBool,
    neededBy: zOptionalDay,
    responsibleContactId: zOptionalId,
    /** Wofür es gebraucht wird: `m:<Meilenstein>` oder `t:<Aufgabe>`. */
    purpose: zOptionalText(80),
  }),
  async (data) => {
    const user = await editor(data.orderId);
    const responsibleContactId = await orderContactOf(data.orderId, data.responsibleContactId);
    let milestoneId: string | null = null;
    let orderItemId: string | null = null;
    const blocksTaskIds: string[] = [];
    if (data.purpose.startsWith("m:")) {
      const milestone = await db.milestone.findFirst({ where: { id: data.purpose.slice(2), orderId: data.orderId }, select: { id: true, orderItemId: true } });
      if (!milestone) throw new ActionError("Dieser Meilenstein gehört nicht zum Auftrag.", { purpose: "Bitte neu wählen." });
      milestoneId = milestone.id;
      orderItemId = milestone.orderItemId;
    } else if (data.purpose.startsWith("t:")) {
      const task = await db.task.findFirst({ where: { id: data.purpose.slice(2), orderId: data.orderId }, select: { id: true, orderItemId: true } });
      if (!task) throw new ActionError("Diese Aufgabe gehört nicht zum Auftrag.", { purpose: "Bitte neu wählen." });
      blocksTaskIds.push(task.id);
      orderItemId = task.orderItemId;
    } else if (data.purpose) {
      throw new ActionError("Bitte wählen Sie, wofür das Material gebraucht wird.", { purpose: "Bitte neu wählen." });
    }
    const material = await addMaterialRequest(
      { orderId: data.orderId, title: data.title, description: data.description, required: data.required, neededBy: data.neededBy, responsibleContactId, milestoneId, orderItemId, blocksTaskIds },
      actor(user),
    );
    return { message: "Angefordert. Der Kunde sieht den Punkt im Portal – eine E-Mail geht erst mit „An offene Punkte erinnern“ hinaus.", data: { id: material.id } };
  },
);

export const updateMaterialAction = formAction(
  z.object({ orderId: zId, materialRequestId: zId, title: zText(160, "Bitte benennen, was gebraucht wird."), description: zOptionalText(1000), neededBy: zOptionalDay, responsibleContactId: zOptionalId }),
  async (data) => {
    const user = await editor(data.orderId);
    const material = await materialOf(data.orderId, data.materialRequestId);
    const responsibleContactId = await orderContactOf(data.orderId, data.responsibleContactId, material.responsibleContactId);
    await updateMaterialRequest({ materialRequestId: data.materialRequestId, title: data.title, description: data.description, neededBy: data.neededBy, responsibleContactId }, actor(user));
    return { message: "Anforderung gespeichert." };
  },
);

/** Dateien, die der Kunde auf anderem Weg geschickt hat, legt die Agentur selbst zur Anforderung. */
export const uploadMaterialAction = formAction(
  z.object({ orderId: zId, materialRequestId: zId, fileIds: zStringList, note: zNullableText(500) }),
  async (data, formData) => {
    const user = await editor(data.orderId);
    if (formData.get("__uploading")) throw new ActionError("Die Datei wird noch übertragen. Bitte warten Sie einen Moment und speichern Sie dann erneut.");
    const material = await materialOf(data.orderId, data.materialRequestId);
    if (data.fileIds.length === 0) throw new ActionError("Bitte laden Sie mindestens eine Datei hoch.", { fileIds: "Datei fehlt." });
    await receiveMaterial({ materialRequestId: material.id, fileIds: data.fileIds, note: data.note }, actor(user));
    return { message: `${plural(data.fileIds.length, "Datei", "Dateien")} zu „${material.title}“ gelegt. Jetzt prüfen.` };
  },
);

export const checkMaterialAction = formAction(
  z.object({ orderId: zId, materialRequestId: zId, result: z.enum(["CHECKED", "REPLACEMENT_REQUESTED"]), note: zNullableText(1000) }),
  async (data) => {
    const user = await editor(data.orderId);
    const material = await materialOf(data.orderId, data.materialRequestId);
    const result = await checkMaterial({ materialRequestId: material.id, result: data.result, note: data.note }, actor(user));
    if (data.result === "CHECKED") {
      return { message: result.resolvedBlockers > 0 ? `„${material.title}“ ist geprüft – ${plural(result.resolvedBlockers, "Blockierung", "Blockierungen")} aufgehoben.` : `„${material.title}“ ist geprüft.` };
    }
    return { message: (await testMode()) ? "Ersatz angefordert. Die Nachricht an den Kunden liegt im Testpostfach." : "Ersatz angefordert. Der Kunde ist per E-Mail informiert." };
  },
);

export const materialUnavailableAction = formAction(
  z.object({ orderId: zId, materialRequestId: zId, note: zText(500, "Bitte kurz festhalten, warum es das Material nicht gibt.") }),
  async (data) => {
    const user = await editor(data.orderId);
    const material = await materialOf(data.orderId, data.materialRequestId);
    if (material.status === "CHECKED") throw new ActionError("Dieses Material ist bereits geprüft.");
    await markMaterialUnavailable({ materialRequestId: material.id, note: data.note }, actor(user));
    return { message: `„${material.title}“ liegt nicht vor – die Arbeit wird dadurch nicht mehr aufgehalten.` };
  },
);

/** Eine gesammelte Erinnerung über alles, was noch offen ist. Höchstens eine je Kontakt und Tag. */
export const remindMaterialAction = formAction(z.object({ orderId: zId }), async (data) => {
  const user = await editor(data.orderId);
  const result = await remindOpenMaterial(data.orderId, actor(user), { dedupe: `hand:${isoDay(today())}` });
  if (result.open === 0) return { message: "Es ist kein Material mehr offen." };
  if (result.sent === 0 && result.already > 0) return { message: "Heute wurde bereits erinnert – eine zweite Nachricht geht nicht hinaus." };
  if (result.sent === 0 && result.optedOut > 0) throw new ActionError("Alle Kontakte, die Material liefern dürfen, haben Erinnerungen abbestellt. Bitte fassen Sie persönlich nach.");
  if (result.sent === 0) throw new ActionError("Für diesen Auftrag ist kein Kontakt mit Portalzugang und E-Mail-Adresse hinterlegt, der Material liefern darf.");
  const points = result.open === 1 ? "einen offenen Punkt" : `${result.open} offene Punkte`;
  return { message: (await testMode()) ? `Erinnerung an ${points} im Testpostfach abgelegt (${plural(result.sent, "Nachricht", "Nachrichten")}).` : `Erinnerung an ${points} gesendet (${plural(result.sent, "Nachricht", "Nachrichten")}).` };
});

// ── Zugänge ────────────────────────────────────────────────────────────────

const ACCESS_STATES = ["NOT_REQUESTED", "REQUESTED", "INVITED", "ACTIVE", "PROBLEM", "REVOKED"] as const;

async function grantOf(orderId: string, id: string) {
  const grant = await db.accessGrant.findFirst({ where: { id, orderId }, select: { id: true, label: true, status: true, responsibleContactId: true } });
  if (!grant) throw new ActionError("Der Zugang gehört nicht zu diesem Auftrag.");
  return grant;
}

/** Stand, Inhaber, zuständiger Kontakt und Kennung eines Zugangs. Passwörter werden nie erfasst. */
export const updateAccessAction = formAction(
  z.object({
    orderId: zId,
    accessGrantId: zId,
    status: z.enum(ACCESS_STATES),
    ownerLabel: zNullableText(160),
    responsibleContactId: zOptionalId,
    externalId: zNullableText(120),
    notes: zNullableText(2000),
    checked: zBool,
  }),
  async (data) => {
    const user = await editor(data.orderId);
    const grant = await grantOf(data.orderId, data.accessGrantId);
    const responsibleContactId = await orderContactOf(data.orderId, data.responsibleContactId, grant.responsibleContactId);
    await updateAccess({ accessGrantId: grant.id, status: data.status, ownerLabel: data.ownerLabel, responsibleContactId, externalId: data.externalId, notes: data.notes, checked: data.checked }, actor(user));
    return { message: `Zugang „${grant.label}“ gespeichert.` };
  },
);

/** Ein Schritt weiter (angefragt, Einladung erhalten, Zugriff geprüft) – ohne die übrigen Angaben anzufassen. */
export const stepAccessAction = formAction(z.object({ orderId: zId, accessGrantId: zId, status: z.enum(ACCESS_STATES), checked: zBool }), async (data) => {
  const user = await editor(data.orderId);
  const grant = await grantOf(data.orderId, data.accessGrantId);
  await updateAccess({ accessGrantId: grant.id, status: data.status, checked: data.checked }, actor(user));
  const text: Record<(typeof ACCESS_STATES)[number], string> = {
    NOT_REQUESTED: "ist noch nicht angefragt",
    REQUESTED: "ist angefragt – der Kunde sieht die Anleitung im Portal",
    INVITED: "Einladung erhalten – bitte den Zugriff prüfen",
    ACTIVE: "Zugriff besteht und ist geprüft",
    PROBLEM: "Zugriff ist gestört",
    REVOKED: "ist beendet",
  };
  return { message: `„${grant.label}“: ${text[data.status]}.` };
});

// ── Briefing ───────────────────────────────────────────────────────────────

async function briefingOf(orderId: string, id: string) {
  const briefing = await db.briefing.findFirst({ where: { id, orderId }, select: { id: true, status: true, lockVersion: true } });
  if (!briefing) throw new ActionError("Das Briefing gehört nicht zu diesem Auftrag.");
  return briefing;
}

export const sendBriefingAction = formAction(z.object({ orderId: zId, briefingId: zId }), async (data) => {
  const user = await editor(data.orderId);
  const briefing = await briefingOf(data.orderId, data.briefingId);
  const again = briefing.status !== "DRAFT";
  const dedupe = `hand:${isoDay(today())}`;
  if (again) {
    // Erneutes Senden höchstens einmal am Tag – die Nachricht trägt dafür den Tag im Schlüssel.
    const earlier = await db.outboxMessage.findFirst({ where: { templateKey: "briefing.sent", relatedId: briefing.id, dedupeKey: { endsWith: `:${dedupe}` } }, select: { id: true } });
    if (earlier) throw new ActionError("Das Briefing wurde heute bereits erneut gesendet. Eine weitere Nachricht geht heute nicht hinaus.");
  }
  const result = await sendBriefing(briefing.id, actor(user), again ? { dedupe } : {});
  const to = plural(result.recipients, "Kontakt", "Kontakte");
  return { message: (await testMode()) ? `Briefing an ${to} – die Nachricht liegt im Testpostfach.` : `Briefing an ${to} gesendet.` };
});

export const reviewBriefingAction = formAction(z.object({ orderId: zId, briefingId: zId, version: zVersion }), async (data) => {
  const user = await editor(data.orderId);
  const briefing = await briefingOf(data.orderId, data.briefingId);
  assertVersion(briefing.lockVersion, data.version);
  await reviewBriefing(briefing.id, actor(user));
  return { message: "Briefing als geprüft markiert." };
});

export const reopenBriefingAction = formAction(z.object({ orderId: zId, briefingId: zId, version: zVersion }), async (data) => {
  const user = await editor(data.orderId);
  const briefing = await briefingOf(data.orderId, data.briefingId);
  assertVersion(briefing.lockVersion, data.version);
  if (briefing.status !== "SUBMITTED" && briefing.status !== "REVIEWED") throw new ActionError("Das Briefing ist nicht abgesendet – der Kunde kann es bereits bearbeiten.");
  await reopenBriefing(briefing.id, actor(user));
  return { message: "Briefing wieder geöffnet. Der Kunde kann seine Angaben ändern und erneut absenden." };
});

// ── Rückfragen ─────────────────────────────────────────────────────────────

export const askQueryAction = formAction(
  z.object({
    orderId: zId,
    /** Empfänger: `k:<Kontakt>` oder `u:<Kollegin>`. */
    to: zText(80, "Bitte wählen Sie, an wen die Rückfrage geht."),
    subject: zText(160, "Bitte einen kurzen Betreff angeben."),
    body: zText(4000, "Bitte die Frage ausformulieren."),
    dueDate: zOptionalDay,
    /** Bezug: `m:<Material>`, `t:<Aufgabe>` oder `i:<Leistung>`. */
    ref: zOptionalText(80),
    briefingId: zOptionalId,
    questionKey: zOptionalText(200),
    blocksTaskId: zOptionalId,
  }),
  async (data) => {
    const user = await editor(data.orderId);
    let toContactId: string | null = null;
    let toUserId: string | null = null;
    let toName = "";
    if (data.to.startsWith("k:")) {
      const link = await db.orderContact.findFirst({ where: { orderId: data.orderId, contactId: data.to.slice(2), contact: { archivedAt: null } }, include: { contact: { select: { id: true, firstName: true, lastName: true, email: true } } } });
      if (!link) throw new ActionError("Dieser Kontakt ist dem Auftrag nicht zugeordnet.", { to: "Bitte neu wählen." });
      toName = `${link.contact.firstName} ${link.contact.lastName}`;
      if (!link.portalAccess || !link.contact.email) throw new ActionError(`${toName} hat keinen Portalzugang und kann dort nicht antworten. Klären Sie die Frage persönlich und halten Sie die Antwort im Verlauf fest.`, { to: "Kein Portalzugang." });
      toContactId = link.contact.id;
    } else if (data.to.startsWith("u:")) {
      const id = data.to.slice(2);
      const colleague = await db.user.findFirst({ where: { id, active: true, role: { not: "CLIENT" }, OR: [{ role: { in: ["OWNER", "PROJECT_LEAD", "STAFF", "ACCOUNTING"] } }, { memberships: { some: { orderId: data.orderId } } }, { ledOrders: { some: { id: data.orderId } } }] }, select: { id: true, name: true } });
      if (!colleague) throw new ActionError("Diese Person arbeitet nicht an diesem Auftrag.", { to: "Bitte neu wählen." });
      toUserId = colleague.id;
      toName = colleague.name;
    } else {
      throw new ActionError("Bitte wählen Sie, an wen die Rückfrage geht.", { to: "Bitte wählen." });
    }
    const briefingId = data.briefingId && data.questionKey ? (await briefingOf(data.orderId, data.briefingId)).id : null;
    const [kind, refId] = data.ref ? [data.ref.slice(0, 1), data.ref.slice(2)] : ["", ""];
    if (data.ref && (!["m", "t", "i"].includes(kind) || data.ref.charAt(1) !== ":" || !refId)) throw new ActionError("Dieser Bezug ist nicht bekannt.", { ref: "Bitte neu wählen." });
    if (data.blocksTaskId && !(await db.task.findFirst({ where: { id: data.blocksTaskId, orderId: data.orderId }, select: { id: true } }))) throw new ActionError("Diese Aufgabe gehört nicht zum Auftrag.", { blocksTaskId: "Bitte neu wählen." });
    const query = await askQuery(
      {
        orderId: data.orderId,
        subject: data.subject,
        body: data.body,
        toContactId,
        toUserId,
        dueDate: data.dueDate,
        briefingId,
        questionKey: briefingId ? data.questionKey : null,
        materialRequestId: !briefingId && kind === "m" ? refId : null,
        taskId: !briefingId && kind === "t" ? refId : null,
        orderItemId: !briefingId && kind === "i" ? refId : null,
        blocksTaskId: data.blocksTaskId ?? null,
      },
      actor(user),
    );
    const message = toUserId ? `Rückfrage an ${toName} gestellt.` : (await testMode()) ? `Rückfrage an ${toName} – die Nachricht liegt im Testpostfach.` : `Rückfrage an ${toName} gesendet.`;
    return { message, data: { id: query.id } };
  },
);

async function queryOf(orderId: string, id: string) {
  const query = await db.query.findFirst({ where: { id, orderId }, select: { id: true, subject: true, status: true } });
  if (!query) throw new ActionError("Die Rückfrage gehört nicht zu diesem Auftrag.");
  return query;
}

/** Hält die Antwort fest – die eigene auf eine Frage des Kunden oder eine, die mündlich kam. */
export const answerQueryAction = formAction(z.object({ orderId: zId, queryId: zId, answer: zText(4000, "Bitte die Antwort eintragen.") }), async (data) => {
  const user = await editor(data.orderId);
  const query = await queryOf(data.orderId, data.queryId);
  await answerQuery({ queryId: query.id, answer: data.answer }, actor(user));
  // Unabhängig vom Regelwerk: Was auf diese Antwort gewartet hat, kann weitergehen.
  await reevaluateBlockers(db, data.orderId);
  return { message: "Antwort festgehalten." };
});

export const closeQueryAction = formAction(z.object({ orderId: zId, queryId: zId }), async (data) => {
  const user = await editor(data.orderId);
  const query = await queryOf(data.orderId, data.queryId);
  if (query.status === "CLOSED") return { message: "Die Rückfrage ist bereits geschlossen." };
  await closeQuery(query.id, actor(user));
  return { message: `Rückfrage geschlossen: ${query.subject}` };
});
