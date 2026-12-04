import "server-only";
import { audit } from "@/lib/audit";
import { formatDay, today, zonedInstant } from "@/lib/dates";
import { db, type Db } from "@/lib/db";
import { ActionError } from "@/lib/errors";
import { logActivity } from "@/server/activity";
import { reevaluateBlockers } from "@/server/blockers";
import { contactsWanting } from "@/server/contact-prefs";
import { emitEvent } from "@/server/events";
import { queueMail } from "@/server/mail";
import { notifyMany, orderTeamIds } from "@/server/notify";
import type { MergedQuestion, MergedSection } from "@/server/orders";
import type { Prisma } from "@/generated/prisma/client";

// Onboarding: Briefing, Material, Rückfragen.
//
// Das Briefing eines Auftrags fasst die Fragen aller verkauften Leistungen zusammen; Angaben
// mit gleicher fachlicher Kennung werden nur einmal gestellt und für spätere Aufträge als
// Kundenangabe (CompanyFact) aufbewahrt. Antworten werden einzeln gespeichert – ein halb
// ausgefülltes Briefing bleibt erhalten und kann später am anderen Gerät fortgesetzt werden.

export interface OnboardingActor {
  userId: string | null;
  contactId?: string | null;
  label: string;
}

const APP_URL = () => (process.env.APP_URL ?? "http://localhost:3000").replace(/\/$/, "");

export function briefingSections(definition: unknown): MergedSection[] {
  const sections = (definition as { sections?: MergedSection[] } | null)?.sections;
  return Array.isArray(sections) ? sections : [];
}

export function isAnswered(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

/** Ist eine Frage bei den aktuellen Antworten sichtbar (Abhängigkeiten)? */
export function isVisible(question: MergedQuestion, answers: Map<string, unknown>): boolean {
  if (!question.dependsOn) return true;
  const other = answers.get(question.dependsOn.key);
  const values = Array.isArray(other) ? other.map(String) : other === true ? ["ja"] : other === false ? ["nein"] : other === null || other === undefined ? [] : [String(other)];
  return question.dependsOn.equals.some((expected) => values.some((v) => v.toLowerCase() === expected.toLowerCase()));
}

export interface BriefingProgress {
  total: number;
  answered: number;
  requiredOpen: { key: string; label: string; section: string }[];
  toConfirm: number;
}

export function briefingProgress(sections: MergedSection[], answers: { questionKey: string; value: unknown; prefilled: boolean; confirmed: boolean }[]): BriefingProgress {
  const byKey = new Map(answers.map((a) => [a.questionKey, a]));
  const values = new Map(answers.map((a) => [a.questionKey, a.value]));
  let total = 0;
  let answered = 0;
  let toConfirm = 0;
  const requiredOpen: BriefingProgress["requiredOpen"] = [];
  for (const section of sections) {
    for (const q of section.questions) {
      if (!isVisible(q, values)) continue;
      total++;
      const a = byKey.get(q.key);
      const has = a ? isAnswered(a.value) : false;
      // Vorbelegte Angaben aus früheren Aufträgen zählen erst nach Bestätigung.
      const counts = has && (!a!.prefilled || a!.confirmed);
      if (counts) answered++;
      if (has && a!.prefilled && !a!.confirmed) toConfirm++;
      if (q.required && !counts) requiredOpen.push({ key: q.key, label: q.label, section: section.title });
    }
  }
  return { total, answered, requiredOpen, toConfirm };
}

async function materialContacts(client: Db, orderId: string) {
  const rows = await client.orderContact.findMany({ where: { orderId, portalAccess: true, canProvideMaterial: true, contact: { archivedAt: null, email: { not: null } } }, include: { contact: true } });
  return rows.map((r) => r.contact);
}

function salutationOf(contact: { salutation: string | null; firstName: string; lastName: string }) {
  return contact.salutation === "Frau" || contact.salutation === "Herr" ? `Guten Tag ${contact.salutation} ${contact.lastName},` : `Guten Tag ${contact.firstName} ${contact.lastName},`;
}

/** Sendet das Briefing an die Kontakte, die Material liefern dürfen. */
export async function sendBriefing(briefingId: string, actor: OnboardingActor, opts: { dedupe?: string } = {}) {
  const briefing = await db.briefing.findUnique({ where: { id: briefingId }, include: { order: true } });
  if (!briefing) throw new ActionError("Das Briefing wurde nicht gefunden.");
  if (briefing.status === "SUBMITTED" || briefing.status === "REVIEWED") throw new ActionError("Das Briefing ist bereits abgesendet.");
  const contacts = await materialContacts(db, briefing.orderId);
  if (contacts.length === 0) throw new ActionError("Für diesen Auftrag ist kein Kontakt mit Portalzugang und E-Mail-Adresse hinterlegt, der das Briefing ausfüllen darf.");
  if (briefing.status === "DRAFT") await db.briefing.update({ where: { id: briefing.id }, data: { status: "SENT", sentAt: new Date() } });
  const count = briefingSections(briefing.definition).reduce((n, s) => n + s.questions.length, 0);
  for (const contact of contacts) {
    await queueMail({
      to: contact.email!,
      toName: `${contact.firstName} ${contact.lastName}`,
      templateKey: "briefing.sent",
      subject: "Ihr Briefing für „{auftrag}“",
      body: "{anrede}\n\ndamit wir starten können, brauchen wir einige Angaben von Ihnen ({anzahl} Fragen). Sie können jederzeit unterbrechen – Ihre Antworten werden gespeichert.\n\n{link}",
      vars: { anrede: salutationOf(contact), auftrag: briefing.order.title, anzahl: count, link: `${APP_URL()}/portal/auftraege/${briefing.orderId}/briefing` },
      dedupeKey: `briefing.sent:${briefing.id}:${contact.id}:${opts.dedupe ?? briefing.sentAt?.toISOString() ?? "1"}`,
      relatedType: "Briefing",
      relatedId: briefing.id,
      companyId: briefing.order.companyId,
      orderId: briefing.orderId,
      createdById: actor.userId,
    });
  }
  await logActivity({ type: "EMAIL_OUT", title: "Briefing an den Kunden gesendet", body: `${count} Fragen an ${contacts.map((c) => `${c.firstName} ${c.lastName}`).join(", ")}.`, orderId: briefing.orderId, authorUserId: actor.userId, authorLabel: actor.label, clientVisible: true });
  return { recipients: contacts.length };
}

/** Speichert eine einzelne Antwort (automatisches Zwischenspeichern). */
export async function saveAnswer(input: { briefingId: string; questionKey: string; value: unknown; confirm?: boolean }, actor: OnboardingActor) {
  const briefing = await db.briefing.findUnique({ where: { id: input.briefingId } });
  if (!briefing) throw new ActionError("Das Briefing wurde nicht gefunden.");
  if (actor.contactId && (briefing.status === "SUBMITTED" || briefing.status === "REVIEWED")) {
    throw new ActionError("Das Briefing ist bereits abgesendet. Für Änderungen nutzen Sie bitte eine Rückfrage an uns.");
  }
  const question = briefingSections(briefing.definition).flatMap((s) => s.questions).find((q) => q.key === input.questionKey);
  if (!question) throw new ActionError("Diese Frage gehört nicht zum Briefing.");
  let value = input.value;
  if (question.type === "number" && typeof value === "string" && value.trim() !== "") {
    const n = Number(value.replace(/\./g, "").replace(",", "."));
    if (!Number.isFinite(n)) throw new ActionError("Bitte eine Zahl angeben.", { [input.questionKey]: "Bitte eine Zahl angeben." });
    value = n;
  }
  if (question.type === "url" && typeof value === "string" && value.trim() && !/^https?:\/\/\S+\.\S+/.test(value.trim())) {
    throw new ActionError("Bitte eine vollständige Internetadresse angeben, z. B. https://www.beispiel.de", { [input.questionKey]: "Adresse mit https:// angeben." });
  }
  if ((question.type === "select" || question.type === "multiselect") && question.options) {
    const chosen = Array.isArray(value) ? value : value ? [value] : [];
    if (chosen.some((c) => !question.options!.includes(String(c)))) throw new ActionError("Diese Auswahl steht nicht zur Verfügung.");
  }
  const json = (value ?? null) as Prisma.InputJsonValue;
  const answer = await db.briefingAnswer.upsert({
    where: { briefingId_questionKey: { briefingId: briefing.id, questionKey: input.questionKey } },
    create: { briefingId: briefing.id, questionKey: input.questionKey, value: json, updatedBy: actor.label, confirmed: true },
    update: { value: json, updatedBy: actor.label, confirmed: true },
  });
  if (briefing.status === "SENT" || (briefing.status === "DRAFT" && actor.contactId)) await db.briefing.update({ where: { id: briefing.id }, data: { status: "IN_PROGRESS" } });
  return answer;
}

/** Bestätigt eine aus einem früheren Auftrag übernommene Angabe unverändert. */
export async function confirmAnswer(input: { briefingId: string; questionKey: string }, actor: OnboardingActor) {
  const answer = await db.briefingAnswer.findUnique({ where: { briefingId_questionKey: { briefingId: input.briefingId, questionKey: input.questionKey } } });
  if (!answer) throw new ActionError("Zu dieser Frage liegt keine übernommene Angabe vor.");
  await db.briefingAnswer.update({ where: { id: answer.id }, data: { confirmed: true, updatedBy: actor.label } });
}

/**
 * Sendet das Briefing ab: prüft Pflichtfragen, übernimmt gemeinsame Angaben in die Kundenakte
 * und verbucht hochgeladene Dateien bei der passenden Materialanforderung.
 */
export async function submitBriefing(briefingId: string, actor: OnboardingActor) {
  const result = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Briefing" WHERE id = ${briefingId} FOR UPDATE`;
    const briefing = await tx.briefing.findUnique({ where: { id: briefingId }, include: { answers: true, order: true } });
    if (!briefing) throw new ActionError("Das Briefing wurde nicht gefunden.");
    if (briefing.status === "SUBMITTED" || briefing.status === "REVIEWED") return { orderId: briefing.orderId, already: true };
    const sections = briefingSections(briefing.definition);
    const progress = briefingProgress(sections, briefing.answers);
    if (progress.requiredOpen.length) {
      const first = progress.requiredOpen[0];
      throw new ActionError(
        `Es fehlen noch ${progress.requiredOpen.length} Pflichtangabe${progress.requiredOpen.length === 1 ? "" : "n"}, zuerst: „${first.label}“.`,
        Object.fromEntries(progress.requiredOpen.map((q) => [q.key, "Diese Angabe wird benötigt."])),
      );
    }
    const answers = new Map(briefing.answers.map((a) => [a.questionKey, a]));
    for (const question of sections.flatMap((s) => s.questions)) {
      const answer = answers.get(question.key);
      if (!answer || !isAnswered(answer.value) || !question.factKey) continue;
      if (question.type === "file") {
        // Datei aus dem Briefing erfüllt die Materialanforderung mit gleicher Kennung.
        const material = await tx.materialRequest.findFirst({ where: { orderId: briefing.orderId, factKey: question.factKey } });
        const fileIds = (Array.isArray(answer.value) ? answer.value : [answer.value]).map(String);
        if (material) {
          await tx.fileAsset.updateMany({ where: { id: { in: fileIds }, orderId: briefing.orderId }, data: { materialRequestId: material.id, category: "MATERIAL" } });
          if (material.status === "REQUESTED" || material.status === "REPLACEMENT_REQUESTED") {
            await tx.materialRequest.update({ where: { id: material.id }, data: { status: "RECEIVED", receivedAt: new Date() } });
          }
        }
        continue;
      }
      await tx.companyFact.upsert({
        where: { companyId_key: { companyId: briefing.order.companyId, key: question.factKey } },
        create: { companyId: briefing.order.companyId, key: question.factKey, label: question.label, value: answer.value as Prisma.InputJsonValue, sourceType: "BRIEFING", sourceId: briefing.id, confirmedAt: new Date(), updatedBy: actor.label },
        update: { label: question.label, value: answer.value as Prisma.InputJsonValue, sourceType: "BRIEFING", sourceId: briefing.id, confirmedAt: new Date(), updatedBy: actor.label },
      });
    }
    await tx.briefingAnswer.updateMany({ where: { briefingId: briefing.id }, data: { confirmed: true } });
    await tx.briefing.update({ where: { id: briefing.id }, data: { status: "SUBMITTED", submittedAt: new Date(), submittedByContactId: actor.contactId ?? null, lockVersion: { increment: 1 } } });
    await logActivity({ type: "STATUS", title: "Briefing abgesendet", body: `${progress.answered} von ${progress.total} Fragen beantwortet.`, orderId: briefing.orderId, authorUserId: actor.contactId ? null : actor.userId, authorContactId: actor.contactId ?? null, authorLabel: actor.label, clientVisible: true, linkUrl: `/auftraege/${briefing.orderId}/material#briefing`, linkLabel: "Briefing ansehen" }, tx);
    await reevaluateBlockers(tx, briefing.orderId);
    return { orderId: briefing.orderId, already: false };
  });
  if (!result.already) {
    const order = await db.order.findUnique({ where: { id: result.orderId }, select: { title: true, number: true } });
    await notifyMany(await orderTeamIds(result.orderId), { type: "REPLY", title: `Briefing eingegangen: ${order?.title ?? ""}`, body: `${actor.label} hat das Briefing abgesendet.`, link: `/auftraege/${result.orderId}/material#briefing` });
  }
  return result;
}

export async function reviewBriefing(briefingId: string, actor: OnboardingActor) {
  const briefing = await db.briefing.findUnique({ where: { id: briefingId } });
  if (!briefing) throw new ActionError("Das Briefing wurde nicht gefunden.");
  if (briefing.status !== "SUBMITTED") throw new ActionError("Geprüft werden kann nur ein abgesendetes Briefing.");
  await db.briefing.update({ where: { id: briefingId }, data: { status: "REVIEWED", reviewedAt: new Date(), reviewedById: actor.userId } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "briefing.reviewed", entityType: "Briefing", entityId: briefingId, summary: "Briefing geprüft", before: { status: "SUBMITTED" }, after: { status: "REVIEWED" }, orderId: briefing.orderId });
}

/** Öffnet ein abgesendetes Briefing wieder zur Bearbeitung durch den Kunden. */
export async function reopenBriefing(briefingId: string, actor: OnboardingActor) {
  const briefing = await db.briefing.findUnique({ where: { id: briefingId } });
  if (!briefing) throw new ActionError("Das Briefing wurde nicht gefunden.");
  await db.briefing.update({ where: { id: briefingId }, data: { status: "IN_PROGRESS", submittedAt: null, lockVersion: { increment: 1 } } });
  await reevaluateBlockers(db, briefing.orderId);
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "briefing.reopened", entityType: "Briefing", entityId: briefingId, summary: "Briefing wieder zur Bearbeitung geöffnet", orderId: briefing.orderId });
}

// ── Rückfragen ─────────────────────────────────────────────────────────────

export interface QueryInput {
  orderId: string;
  subject: string;
  body: string;
  toContactId?: string | null;
  toUserId?: string | null;
  dueDate?: Date | null;
  briefingId?: string | null;
  questionKey?: string | null;
  materialRequestId?: string | null;
  taskId?: string | null;
  /** Leistung, auf die sich die Rückfrage bezieht (erscheint als Bezug). */
  orderItemId?: string | null;
  /** Aufgabe, die bis zur Antwort wartet. */
  blocksTaskId?: string | null;
}

/** Stellt eine strukturierte Rückfrage – optional zu genau einer Briefingantwort oder einem Material. */
export async function askQuery(input: QueryInput, actor: OnboardingActor) {
  const order = await db.order.findUnique({ where: { id: input.orderId } });
  if (!order) throw new ActionError("Der Auftrag wurde nicht gefunden.");
  const fromContact = !!actor.contactId;
  // Intern gestellte Rückfragen gehen an einen Kontakt des Kunden – oder an eine Kollegin.
  const toColleague = !fromContact && !input.toContactId && input.toUserId ? input.toUserId : null;
  let contextLabel: string | null = null;
  let contextUrl: string | null = null;
  if (input.briefingId && input.questionKey) {
    const briefing = await db.briefing.findFirst({ where: { id: input.briefingId, orderId: order.id } });
    const question = briefing ? briefingSections(briefing.definition).flatMap((s) => s.questions).find((q) => q.key === input.questionKey) : null;
    if (!question) throw new ActionError("Die Briefingfrage wurde nicht gefunden.");
    contextLabel = `Briefing: ${question.label}`;
    contextUrl = `/portal/auftraege/${order.id}/briefing?frage=${encodeURIComponent(question.key)}#frage-${encodeURIComponent(question.key)}`;
  } else if (input.materialRequestId) {
    const material = await db.materialRequest.findFirst({ where: { id: input.materialRequestId, orderId: order.id } });
    if (!material) throw new ActionError("Das Material wurde nicht gefunden.");
    contextLabel = `Material: ${material.title}`;
    contextUrl = `/portal/auftraege/${order.id}/material#material-${material.id}`;
  } else if (input.taskId) {
    const task = await db.task.findFirst({ where: { id: input.taskId, orderId: order.id }, select: { title: true } });
    if (!task) throw new ActionError("Die Aufgabe wurde nicht gefunden.");
    // Aufgaben sind intern: Dem Kunden wird ihr Titel nicht als Bezug genannt.
    if (toColleague) contextLabel = `Aufgabe: ${task.title}`;
  } else if (input.orderItemId) {
    const item = await db.orderItem.findFirst({ where: { id: input.orderItemId, orderId: order.id }, select: { title: true } });
    if (!item) throw new ActionError("Die Leistung wurde nicht gefunden.");
    contextLabel = `Leistung: ${item.title}`;
  }
  if (toColleague) {
    const colleague = await db.user.findFirst({ where: { id: toColleague, active: true, role: { not: "CLIENT" } }, select: { id: true } });
    if (!colleague) throw new ActionError("Diese Person gehört nicht zur Agentur.", { to: "Bitte eine Person aus dem Team wählen." });
  }
  const query = await db.query.create({
    data: {
      orderId: order.id,
      subject: input.subject,
      body: input.body,
      fromUserId: fromContact ? null : actor.userId,
      fromContactId: actor.contactId ?? null,
      toContactId: fromContact ? null : (input.toContactId ?? null),
      toUserId: fromContact ? (input.toUserId ?? order.leadUserId) : toColleague,
      dueDate: input.dueDate ?? null,
      briefingId: input.briefingId ?? null,
      questionKey: input.questionKey ?? null,
      materialRequestId: input.materialRequestId ?? null,
      taskId: input.taskId ?? null,
      contextLabel,
      contextUrl,
    },
  });
  if (input.blocksTaskId && !fromContact) await db.blocker.create({ data: { orderId: order.id, taskId: input.blocksTaskId, queryId: query.id } });
  if (fromContact) {
    await notifyMany(await orderTeamIds(order.id), { type: "REPLY", title: `Rückfrage von ${actor.label}: ${input.subject}`, body: input.body.slice(0, 200), link: `/auftraege/${order.id}/material#rueckfrage-${query.id}`, groupKey: `query:${order.id}`, groupTitle: `{n} Rückfragen zu ${order.title}` });
  } else if (toColleague) {
    // Interne Rückfrage: Sie erscheint im Eingang der Kollegin, der Kunde erfährt davon nichts.
    if (toColleague !== actor.userId) await notifyMany([toColleague], { type: "ASSIGNMENT", title: `Rückfrage von ${actor.label}: ${input.subject}`, body: input.body.slice(0, 200), link: `/auftraege/${order.id}/material#rueckfrage-${query.id}` });
  } else {
    const contacts = input.toContactId ? await db.contact.findMany({ where: { id: input.toContactId, companyId: order.companyId } }) : await materialContacts(db, order.id);
    for (const contact of contacts) {
      if (!contact.email) continue;
      await queueMail({
        to: contact.email,
        toName: `${contact.firstName} ${contact.lastName}`,
        templateKey: "query.asked",
        subject: "Rückfrage zu „{auftrag}“: {betreff}",
        body: "{anrede}\n\nwir haben eine Rückfrage{kontext}:\n\n{frage}\n\n{frist}Antworten können Sie direkt hier:\n{link}",
        vars: {
          anrede: salutationOf(contact),
          auftrag: order.title,
          betreff: input.subject,
          kontext: contextLabel ? ` (${contextLabel})` : "",
          frage: input.body,
          frist: input.dueDate ? `Bitte antworten Sie bis ${formatDay(input.dueDate)}.\n\n` : "",
          link: `${APP_URL()}${contextUrl ?? `/portal/auftraege/${order.id}`}`,
        },
        dedupeKey: `query.asked:${query.id}:${contact.id}`,
        relatedType: "Query",
        relatedId: query.id,
        companyId: order.companyId,
        orderId: order.id,
        createdById: actor.userId,
      });
    }
  }
  return query;
}

/** Beantwortet eine Rückfrage. Bei Bezug zu einer Briefingfrage kann die Antwort dort gleich korrigiert werden. */
export async function answerQuery(input: { queryId: string; answer: string; newValue?: unknown }, actor: OnboardingActor) {
  const query = await db.query.findUnique({ where: { id: input.queryId } });
  if (!query) throw new ActionError("Die Rückfrage wurde nicht gefunden.");
  if (query.status !== "OPEN") throw new ActionError("Diese Rückfrage ist bereits beantwortet.");
  await db.query.update({ where: { id: query.id }, data: { status: "ANSWERED", answer: input.answer, answeredAt: new Date(), answeredByLabel: actor.label } });
  if (input.newValue !== undefined && query.briefingId && query.questionKey) {
    const json = (input.newValue ?? null) as Prisma.InputJsonValue;
    await db.briefingAnswer.upsert({
      where: { briefingId_questionKey: { briefingId: query.briefingId, questionKey: query.questionKey } },
      create: { briefingId: query.briefingId, questionKey: query.questionKey, value: json, confirmed: true, updatedBy: actor.label },
      update: { value: json, confirmed: true, updatedBy: actor.label },
    });
  }
  // Rückfragen unter Kolleginnen bleiben intern; nur was den Kunden einbezieht, erscheint im Portal.
  const withClient = !!(query.toContactId || query.fromContactId || actor.contactId || !query.toUserId);
  await logActivity({ type: "NOTE", title: `Rückfrage beantwortet: ${query.subject}`, body: input.answer, orderId: query.orderId, authorUserId: actor.contactId ? null : actor.userId, authorContactId: actor.contactId ?? null, authorLabel: actor.label, clientVisible: withClient, linkUrl: `/auftraege/${query.orderId}/material#rueckfrage-${query.id}`, linkLabel: "Rückfrage ansehen" });
  // Mit der Antwort entfällt der Grund: Was auf die Rückfrage gewartet hat, läuft weiter –
  // gleich, von wo geantwortet wurde (Akte, Portal, Regel).
  await reevaluateBlockers(db, query.orderId);
  await emitEvent("query.answered", { entityType: "Query", entityId: query.id, orderId: query.orderId, actorUserId: actor.contactId ? null : actor.userId, actorLabel: actor.label });
  return query;
}

export async function closeQuery(queryId: string, actor: OnboardingActor) {
  const query = await db.query.update({ where: { id: queryId }, data: { status: "CLOSED" } });
  await reevaluateBlockers(db, query.orderId);
  void actor;
}

// ── Material ───────────────────────────────────────────────────────────────

export async function addMaterialRequest(
  input: { orderId: string; title: string; description?: string; required: boolean; neededBy?: Date | null; milestoneId?: string | null; orderItemId?: string | null; blocksTaskIds?: string[]; responsibleContactId?: string | null },
  actor: OnboardingActor,
) {
  const count = await db.materialRequest.count({ where: { orderId: input.orderId } });
  const material = await db.materialRequest.create({
    data: { orderId: input.orderId, orderItemId: input.orderItemId ?? null, milestoneId: input.milestoneId ?? null, title: input.title, description: input.description ?? "", required: input.required, neededBy: input.neededBy ?? null, responsibleContactId: input.responsibleContactId ?? null, sortOrder: count },
  });
  if (input.required && input.milestoneId) await db.blocker.create({ data: { orderId: input.orderId, milestoneId: input.milestoneId, materialRequestId: material.id } });
  for (const taskId of input.blocksTaskIds ?? []) await db.blocker.create({ data: { orderId: input.orderId, taskId, materialRequestId: material.id } });
  await logActivity({ type: "STATUS", title: `Material angefordert: ${material.title}`, body: `${material.description}${material.neededBy ? `${material.description ? " – " : ""}benötigt bis ${formatDay(material.neededBy)}` : ""}`, orderId: input.orderId, authorUserId: actor.userId, authorLabel: actor.label, clientVisible: true, linkUrl: `/auftraege/${input.orderId}/material#material-${material.id}`, linkLabel: "Anforderung ansehen" });
  return material;
}

/** Ändert Bezeichnung, Hinweis, Frist und zuständigen Kontakt einer Anforderung. Der Zustand bleibt unberührt. */
export async function updateMaterialRequest(
  input: { materialRequestId: string; title: string; description?: string; neededBy?: Date | null; responsibleContactId?: string | null },
  actor: OnboardingActor,
) {
  const material = await db.materialRequest.findUnique({ where: { id: input.materialRequestId }, include: { order: { select: { companyId: true } } } });
  if (!material) throw new ActionError("Die Materialanforderung wurde nicht gefunden.");
  if (input.responsibleContactId) {
    const contact = await db.contact.findFirst({ where: { id: input.responsibleContactId, companyId: material.order.companyId }, select: { id: true } });
    if (!contact) throw new ActionError("Dieser Kontakt gehört nicht zum Kunden.", { responsibleContactId: "Bitte einen Kontakt des Kunden wählen." });
  }
  const data = { title: input.title, description: input.description ?? "", neededBy: input.neededBy ?? null, responsibleContactId: input.responsibleContactId ?? null };
  const updated = await db.materialRequest.update({ where: { id: material.id }, data });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "material.updated", entityType: "MaterialRequest", entityId: material.id, summary: `Materialanforderung geändert: ${input.title}`, before: { title: material.title, description: material.description, neededBy: material.neededBy, responsibleContactId: material.responsibleContactId }, after: data, companyId: material.order.companyId, orderId: material.orderId });
  return updated;
}

/** Kunde oder Team laden Dateien zu einer Materialanforderung hoch. */
export async function receiveMaterial(input: { materialRequestId: string; fileIds: string[]; note?: string | null }, actor: OnboardingActor) {
  const material = await db.materialRequest.findUnique({ where: { id: input.materialRequestId }, include: { order: true } });
  if (!material) throw new ActionError("Die Materialanforderung wurde nicht gefunden.");
  if (input.fileIds.length === 0) throw new ActionError("Bitte laden Sie mindestens eine Datei hoch.");
  if (material.status === "CHECKED") throw new ActionError("Dieses Material ist bereits geprüft. Für eine neue Fassung fordern Sie bitte Ersatz an.");
  const linked = await db.fileAsset.updateMany({
    where: { id: { in: input.fileIds }, deletedAt: null, OR: [{ orderId: material.orderId }, { orderId: null, uploadedByContactId: actor.contactId ?? "-" }, { orderId: null, uploadedByUserId: actor.userId ?? "-" }] },
    data: { materialRequestId: material.id, orderId: material.orderId, companyId: material.order.companyId, category: "MATERIAL" },
  });
  if (linked.count === 0) throw new ActionError("Die hochgeladene Datei wurde nicht gefunden. Bitte laden Sie sie erneut hoch.");
  await db.materialRequest.update({ where: { id: material.id }, data: { status: "RECEIVED", receivedAt: new Date(), statusNote: input.note ?? null } });
  await logActivity({ type: "FILE", title: `Material eingegangen: ${material.title}`, body: `${linked.count} Datei${linked.count === 1 ? "" : "en"}${input.note ? ` – ${input.note}` : ""}`, orderId: material.orderId, authorUserId: actor.contactId ? null : actor.userId, authorContactId: actor.contactId ?? null, authorLabel: actor.label, clientVisible: true, linkUrl: `/auftraege/${material.orderId}/material#material-${material.id}`, linkLabel: "Material prüfen" });
  if (actor.contactId) {
    await notifyMany(await orderTeamIds(material.orderId), { type: "REPLY", title: `Material eingegangen: ${material.title}`, body: `${actor.label} hat ${linked.count} Datei${linked.count === 1 ? "" : "en"} hochgeladen. Bitte prüfen.`, link: `/auftraege/${material.orderId}/material#material-${material.id}`, groupKey: `material:${material.orderId}`, groupTitle: `{n} Materialeingänge zu ${material.order.title}` });
  }
  await reevaluateBlockers(db, material.orderId);
  return material;
}

/** Prüft eingegangenes Material. Erst „geprüft“ löst die davon abhängigen Blockierungen. */
export async function checkMaterial(input: { materialRequestId: string; result: "CHECKED" | "UNSUITABLE" | "REPLACEMENT_REQUESTED"; note?: string | null }, actor: OnboardingActor) {
  const material = await db.materialRequest.findUnique({ where: { id: input.materialRequestId }, include: { order: true, files: { where: { deletedAt: null } } } });
  if (!material) throw new ActionError("Die Materialanforderung wurde nicht gefunden.");
  if (input.result === "CHECKED" && material.files.length === 0) throw new ActionError("Zu dieser Anforderung liegt noch keine Datei vor.");
  if (input.result !== "CHECKED" && !input.note?.trim()) throw new ActionError("Bitte beschreiben Sie kurz, was am Material nicht passt – der Kunde sieht diesen Hinweis.", { note: "Hinweis für den Kunden fehlt." });
  await db.materialRequest.update({
    where: { id: material.id },
    // Der Zeitpunkt der Prüfung gilt für jedes Ergebnis: Ab hier wartet die Agentur auf Ersatz.
    data: { status: input.result, statusNote: input.note ?? null, checkedAt: new Date(), checkedById: actor.userId },
  });
  const resolved = await reevaluateBlockers(db, material.orderId);
  if (input.result === "CHECKED") {
    if (material.factKey) {
      await db.companyFact.upsert({
        where: { companyId_key: { companyId: material.order.companyId, key: material.factKey } },
        create: { companyId: material.order.companyId, key: material.factKey, label: material.title, value: { fileIds: material.files.map((f) => f.id) }, sourceType: "MATERIAL", sourceId: material.id, confirmedAt: new Date(), updatedBy: actor.label },
        update: { value: { fileIds: material.files.map((f) => f.id) }, sourceType: "MATERIAL", sourceId: material.id, confirmedAt: new Date(), updatedBy: actor.label },
      });
    }
    await logActivity({ type: "STATUS", title: `Material geprüft: ${material.title}`, body: input.note ?? "", orderId: material.orderId, authorUserId: actor.userId, authorLabel: actor.label, clientVisible: true });
  } else {
    const contacts = await materialContacts(db, material.orderId);
    for (const contact of contacts) {
      await queueMail({
        to: contact.email!,
        toName: `${contact.firstName} ${contact.lastName}`,
        templateKey: "material.replacement",
        subject: "Bitte neu liefern: {material}",
        body: "{anrede}\n\ndas gelieferte Material „{material}“ können wir so leider nicht verwenden:\n\n{hinweis}\n\nBitte laden Sie eine neue Fassung hoch:\n{link}",
        vars: { anrede: salutationOf(contact), material: material.title, hinweis: input.note ?? "", link: `${APP_URL()}/portal/auftraege/${material.orderId}/material#material-${material.id}` },
        dedupeKey: `material.replacement:${material.id}:${contact.id}:${Date.now()}`,
        relatedType: "MaterialRequest",
        relatedId: material.id,
        companyId: material.order.companyId,
        orderId: material.orderId,
        createdById: actor.userId,
      });
    }
    await logActivity({ type: "STATUS", title: `Ersatz angefordert: ${material.title}`, body: input.note ?? "", orderId: material.orderId, authorUserId: actor.userId, authorLabel: actor.label, clientVisible: true });
  }
  return { resolvedBlockers: resolved.resolved };
}

/** Der Kunde teilt mit, dass es das Material nicht gibt. Die Arbeit wird damit nicht länger aufgehalten. */
export async function markMaterialUnavailable(input: { materialRequestId: string; note: string }, actor: OnboardingActor) {
  const material = await db.materialRequest.findUnique({ where: { id: input.materialRequestId }, include: { order: true } });
  if (!material) throw new ActionError("Die Materialanforderung wurde nicht gefunden.");
  await db.materialRequest.update({ where: { id: material.id }, data: { status: "NOT_AVAILABLE", statusNote: input.note } });
  await reevaluateBlockers(db, material.orderId);
  await logActivity({ type: "STATUS", title: `Liegt nicht vor: ${material.title}`, body: input.note, orderId: material.orderId, authorUserId: actor.contactId ? null : actor.userId, authorContactId: actor.contactId ?? null, authorLabel: actor.label, clientVisible: true });
  if (actor.contactId) await notifyMany(await orderTeamIds(material.orderId), { type: "REPLY", title: `Material liegt nicht vor: ${material.title}`, body: input.note, link: `/auftraege/${material.orderId}/material#material-${material.id}` });
}

/** Offene Materialpunkte eines Auftrags, je Kontakt gesammelt in einer Nachricht. */
export async function remindOpenMaterial(orderId: string, actor: OnboardingActor, opts: { dedupe: string; respectQuietHours?: boolean }) {
  const order = await db.order.findUnique({ where: { id: orderId } });
  if (!order) return { sent: 0, open: 0, optedOut: 0, already: 0 };
  const open = await db.materialRequest.findMany({ where: { orderId, status: { in: ["REQUESTED", "REPLACEMENT_REQUESTED", "UNSUITABLE"] } }, orderBy: [{ neededBy: "asc" }, { sortOrder: "asc" }] });
  if (open.length === 0) return { sent: 0, open: 0, optedOut: 0, already: 0 };
  const contacts = await materialContacts(db, orderId);
  // Kontakte, die Erinnerungen in ihrem Portalkonto abbestellt haben, bleiben außen vor.
  const wanted = await contactsWanting(contacts.map((c) => c.id), "reminders");
  const list = open
    .map((m) => `• ${m.title}${m.neededBy ? ` (benötigt bis ${formatDay(m.neededBy)})` : ""}${m.status !== "REQUESTED" && m.statusNote ? ` – ${m.statusNote}` : ""}`)
    .join("\n");
  let sent = 0;
  let already = 0;
  // Höchstens eine Erinnerung je Kontakt und Tag – gleich, ob von Hand oder durch eine Regel ausgelöst.
  const dayStart = zonedInstant(today(), "00:00");
  for (const contact of contacts) {
    if (!wanted.has(contact.id)) continue;
    const earlier = await db.outboxMessage.findFirst({ where: { templateKey: "material.reminder", orderId, toEmail: contact.email!.trim().toLowerCase(), createdAt: { gte: dayStart } }, select: { id: true } });
    if (earlier) {
      already++;
      continue;
    }
    const message = await queueMail({
      to: contact.email!,
      toName: `${contact.firstName} ${contact.lastName}`,
      templateKey: "material.reminder",
      subject: "Noch offen für „{auftrag}“: {anzahl}",
      body: "{anrede}\n\nfür „{auftrag}“ fehlt uns noch:\n\n{liste}\n\nHochladen können Sie alles an einer Stelle:\n{link}",
      vars: { anrede: salutationOf(contact), auftrag: order.title, anzahl: open.length === 1 ? "1 Punkt" : `${open.length} Punkte`, liste: list, link: `${APP_URL()}/portal/auftraege/${orderId}/material` },
      dedupeKey: `material.reminder:${orderId}:${contact.id}:${opts.dedupe}`,
      relatedType: "Order",
      relatedId: orderId,
      companyId: order.companyId,
      orderId,
      createdById: actor.userId,
      respectQuietHours: opts.respectQuietHours ?? true,
    });
    if (message) sent++;
  }
  await db.materialRequest.updateMany({ where: { id: { in: open.map((m) => m.id) } }, data: { lastRemindedAt: new Date() } });
  // `sent` zählt neu angelegte Nachrichten, `already` Kontakte, die heute schon erinnert wurden.
  return { sent, open: open.length, optedOut: contacts.length - wanted.size, already };
}

// ── Zugänge ────────────────────────────────────────────────────────────────

/** Sieht nach einem eingetragenen Passwort aus („Passwort: …“, „PW=…“). */
const SECRET_PATTERN = /(passwor[td]|kennwort|\bpwd\b|\bpw\b)\s*[:=]\s*\S+/i;

/** Aktualisiert den Status eines Zugangs. Passwörter werden nie erfasst – nur Einladungs- und Prüfstand. */
export async function updateAccess(
  input: { accessGrantId: string; status: "NOT_REQUESTED" | "REQUESTED" | "INVITED" | "ACTIVE" | "PROBLEM" | "REVOKED"; externalId?: string | null; ownerLabel?: string | null; responsibleContactId?: string | null; notes?: string | null; checked?: boolean },
  actor: OnboardingActor,
) {
  const grant = await db.accessGrant.findUnique({ where: { id: input.accessGrantId } });
  if (!grant) throw new ActionError("Der Zugang wurde nicht gefunden.");
  for (const [field, value] of [["notes", input.notes], ["externalId", input.externalId], ["ownerLabel", input.ownerLabel]] as const) {
    if (value && SECRET_PATTERN.test(value)) throw new ActionError("Passwörter werden hier nicht gespeichert. Der Zugang läuft über eine Einladung an die Agentur – bitte entfernen Sie das Passwort aus dem Text.", { [field]: "Bitte kein Passwort eintragen." });
  }
  if (input.responsibleContactId) {
    const contact = await db.contact.findFirst({ where: { id: input.responsibleContactId, companyId: grant.companyId }, select: { id: true } });
    if (!contact) throw new ActionError("Dieser Kontakt gehört nicht zum Kunden.", { responsibleContactId: "Bitte einen Kontakt des Kunden wählen." });
  }
  const updated = await db.accessGrant.update({
    where: { id: grant.id },
    data: {
      status: input.status,
      ...(input.externalId !== undefined ? { externalId: input.externalId } : {}),
      ...(input.ownerLabel !== undefined ? { ownerLabel: input.ownerLabel } : {}),
      ...(input.responsibleContactId !== undefined ? { responsibleContactId: input.responsibleContactId } : {}),
      ...(input.notes !== undefined ? { notes: input.notes } : {}),
      ...(input.status === "REQUESTED" && !grant.requestedAt ? { requestedAt: new Date() } : {}),
      ...(input.checked || input.status === "ACTIVE" || input.status === "PROBLEM" ? { lastCheckedAt: new Date(), lastCheckedById: actor.userId } : {}),
    },
  });
  if (grant.orderId) await reevaluateBlockers(db, grant.orderId);
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "access.updated", entityType: "AccessGrant", entityId: grant.id, summary: `Zugang „${grant.label}“: ${grant.status} → ${input.status}`, before: { status: grant.status }, after: { status: input.status }, companyId: grant.companyId, orderId: grant.orderId });
  return updated;
}
