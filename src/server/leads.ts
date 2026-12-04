import { createHmac, timingSafeEqual } from "node:crypto";
import "server-only";
import { audit } from "@/lib/audit";
import { formatDay, toDay } from "@/lib/dates";
import { db, type Db, type Tx } from "@/lib/db";
import { ActionError } from "@/lib/errors";
import { hasPermission, type RoleKey } from "@/lib/permissions";
import { quoteTotals } from "@/lib/quote-calc";
import { logActivity } from "@/server/activity";
import { createCompany, emailDomain, findCompanyDuplicates, knownFacts, nameMatch, websiteDomain, type DuplicateHit } from "@/server/customers";
import { notify, notifyMany } from "@/server/notify";
import type { LeadStatus, Prisma, StageKind } from "@/generated/prisma/client";

// Vertrieb: Anfragen, Pipeline, Gesprächsleitfäden.
//
// Eine Anfrage (Lead) entsteht über das öffentliche Formular oder wird intern erfasst. Sie
// durchläuft frei benennbare Phasen, bekommt einen Kunden zugeordnet und führt zum Angebot.
// Antworten aus dem Erstgespräch gehen über fachliche Kennungen in die Kundenakte – dort holt
// sie später das Briefing ab, statt dieselbe Frage noch einmal zu stellen.

export interface LeadActor {
  userId: string | null;
  label: string;
}

const text = (value: string | null | undefined, max = 500) => (value ?? "").trim().slice(0, max);
const orNull = (value: string | null | undefined, max = 500) => text(value, max) || null;

// ── Anfrageformular ────────────────────────────────────────────────────────

export interface InquiryQuestion {
  key: string;
  label: string;
  type: "select" | "text";
  options?: string[];
}

export interface InquiryService {
  key: string;
  /** Bezeichnung, wie sie an der Anfrage gespeichert und intern gefiltert wird. */
  label: string;
  hint: string;
  questions: InquiryQuestion[];
}

/** Leistungen des Anfrageformulars mit ihren Folgefragen. Die Kennungen bleiben stabil. */
export const INQUIRY_SERVICES: InquiryService[] = [
  {
    key: "website",
    label: "Website",
    hint: "Neue Website oder Überarbeitung",
    questions: [
      { key: "website.bestand", label: "Gibt es bereits eine Website?", type: "select", options: ["Nein, noch keine", "Ja, sie soll überarbeitet werden", "Ja, sie soll ersetzt werden"] },
      { key: "website.umfang", label: "Wie viele Seiten ungefähr?", type: "select", options: ["bis 5", "5 bis 8", "9 bis 15", "mehr als 15", "noch offen"] },
      { key: "website.inhalte", label: "Wer liefert Texte und Bilder?", type: "select", options: ["Wir liefern alles", "Teils wir, teils die Agentur", "Die Agentur soll beides erstellen"] },
    ],
  },
  {
    key: "google-ads",
    label: "Google Ads",
    hint: "Anzeigen in der Google-Suche",
    questions: [
      { key: "google-ads.konto", label: "Gibt es bereits ein Google-Ads-Konto?", type: "select", options: ["Ja, es läuft", "Ja, aber es ruht", "Nein"] },
      { key: "google-ads.budget", label: "Welches monatliche Werbebudget ist vorgesehen?", type: "select", options: ["unter 500 €", "500 bis 1.500 €", "1.500 bis 5.000 €", "über 5.000 €", "noch offen"] },
      { key: "google-ads.ziel", label: "Was sollen die Anzeigen erreichen?", type: "text" },
    ],
  },
  {
    key: "meta-ads",
    label: "Meta Ads",
    hint: "Anzeigen auf Facebook und Instagram",
    questions: [
      { key: "meta-ads.konto", label: "Gibt es bereits ein Werbekonto bei Meta?", type: "select", options: ["Ja", "Nein", "Weiß ich nicht"] },
      { key: "meta-ads.material", label: "Gibt es Fotos oder Videos für Anzeigen?", type: "select", options: ["Ja, ausreichend", "Einiges, es fehlt noch etwas", "Nein, das soll die Agentur erstellen"] },
      { key: "meta-ads.ziel", label: "Was sollen die Anzeigen erreichen?", type: "text" },
    ],
  },
  {
    key: "betreuung",
    label: "Laufende Betreuung",
    hint: "Pflege, Wartung und Support",
    questions: [
      { key: "betreuung.gegenstand", label: "Was soll betreut werden?", type: "select", options: ["Website", "Werbekampagnen", "Beides"] },
      { key: "betreuung.bisher", label: "Wer kümmert sich bisher darum?", type: "text" },
    ],
  },
  {
    key: "beratung",
    label: "Beratung",
    hint: "Workshop oder Einschätzung",
    questions: [{ key: "beratung.thema", label: "Worum soll es gehen?", type: "text" }],
  },
];

export const INQUIRY_ORIGINS = ["Empfehlung", "Suchmaschine", "Soziale Medien", "Messe oder Veranstaltung", "Bestehender Kontakt", "Sonstiges"];
export const BUDGET_RANGES = ["unter 3.000 €", "3.000 bis 8.000 €", "8.000 bis 15.000 €", "über 15.000 €", "noch offen"];
export const START_OPTIONS = ["so bald wie möglich", "in ein bis drei Monaten", "in drei bis sechs Monaten", "noch offen"];
export const FORM_SOURCE = "Anfrageformular";

export interface InquiryInput {
  companyName: string;
  contactName: string;
  email: string;
  phone?: string | null;
  website?: string | null;
  /** Kennungen aus INQUIRY_SERVICES. */
  services: string[];
  /** Antworten auf Folgefragen: Kennung der Frage → Antwort. */
  answers?: Record<string, string>;
  budgetRange?: string | null;
  desiredStart?: string | null;
  origin?: string | null;
  message?: string | null;
}

const SENDER_WINDOW_MS = 10 * 60 * 1000;
const SENDER_LIMIT = 5;
const EMAIL_LIMIT_PER_DAY = 3;
const senderLog = new Map<string, number[]>();

/** Mengenbegrenzung je Absender (Netzadresse), im Arbeitsspeicher dieser Instanz. */
function senderAllowed(sender: string | null | undefined, now: number): boolean {
  if (!sender) return true;
  const recent = (senderLog.get(sender) ?? []).filter((at) => now - at < SENDER_WINDOW_MS);
  if (recent.length >= SENDER_LIMIT) {
    senderLog.set(sender, recent);
    return false;
  }
  recent.push(now);
  senderLog.set(sender, recent);
  if (senderLog.size > 5000) for (const [key, times] of senderLog) if (times.every((at) => now - at >= SENDER_WINDOW_MS)) senderLog.delete(key);
  return true;
}

const signFormStamp = (stamp: string) => createHmac("sha256", process.env.APP_SECRET ?? "dev").update(`anfrage:${stamp}`).digest("hex");

/**
 * Marke für das Anfrageformular: der Zeitpunkt der Auslieferung, signiert. Daran erkennt der
 * Server Einsendungen, die schneller kommen, als ein Mensch das Formular ausfüllen kann.
 */
export function inquiryFormToken(now: number = Date.now()): string {
  const stamp = String(Math.floor(now));
  return `${stamp}.${signFormStamp(stamp)}`;
}

/** Alter einer Formularmarke in Millisekunden – null, wenn sie fehlt oder nicht von uns stammt. */
export function inquiryFormAge(token: string | null | undefined, now: number = Date.now()): number | null {
  const [stamp, signature] = (token ?? "").split(".");
  if (!stamp || !signature || !/^\d{10,16}$/.test(stamp)) return null;
  const expected = Buffer.from(signFormStamp(stamp));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  return now - Number(stamp);
}

/** Nur für Tests: vergisst die gezählten Absender. */
export function resetInquiryLimits() {
  senderLog.clear();
}

const TOO_MANY = "Wir haben von Ihnen gerade schon mehrere Anfragen erhalten. Bitte rufen Sie uns an, wenn es eilt.";

async function firstOpenStage(client: Db) {
  const stage = await client.pipelineStage.findFirst({ where: { kind: "OPEN" }, orderBy: { sortOrder: "asc" } });
  if (!stage) throw new ActionError("Es gibt keine offene Phase in der Pipeline. Bitte legen Sie unter Vertrieb eine Phase an.");
  return stage;
}

async function salesTeamIds(client: Db): Promise<string[]> {
  const users = await client.user.findMany({ where: { active: true, role: { not: "CLIENT" } }, select: { id: true, role: true, extraPermissions: true, deniedPermissions: true } });
  return users.filter((u) => hasPermission({ role: u.role as RoleKey, extraPermissions: u.extraPermissions, deniedPermissions: u.deniedPermissions }, "sales.manage")).map((u) => u.id);
}

/**
 * Nimmt eine Anfrage aus dem öffentlichen Formular an. Über bestehende Kunden verrät die
 * Antwort nichts: Dubletten werden nur intern angezeigt. Dieselbe Anfrage (gleiche Adresse,
 * gleicher Text) innerhalb weniger Minuten legt nichts doppelt an.
 */
export async function submitInquiry(input: InquiryInput, meta: { sender?: string | null } = {}): Promise<{ leadId: string; created: boolean }> {
  const companyName = text(input.companyName, 160);
  const contactName = text(input.contactName, 120);
  const email = text(input.email, 200).toLowerCase();
  if (!companyName) throw new ActionError("Bitte nennen Sie Ihre Firma oder Ihren Namen.", { companyName: "Angabe fehlt." });
  if (!contactName) throw new ActionError("Bitte nennen Sie Ihren Namen.", { contactName: "Name fehlt." });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new ActionError("Bitte geben Sie eine gültige E-Mail-Adresse an.", { email: "E-Mail-Adresse prüfen." });
  const chosen = INQUIRY_SERVICES.filter((s) => input.services.includes(s.key));
  const message = orNull(input.message, 4000);
  if (chosen.length === 0 && !message) throw new ActionError("Bitte wählen Sie mindestens eine Leistung oder beschreiben Sie Ihr Anliegen.", { services: "Bitte wählen." });

  // Nur Antworten auf Fragen der gewählten Leistungen, bei Auswahlfragen nur vorgesehene Werte.
  const answers: Record<string, string> = {};
  for (const service of chosen) {
    for (const question of service.questions) {
      const value = text(input.answers?.[question.key], 300);
      if (!value) continue;
      if (question.type === "select" && !question.options?.includes(value)) continue;
      answers[question.label] = value;
    }
  }
  const budgetRange = BUDGET_RANGES.includes(input.budgetRange ?? "") ? input.budgetRange! : null;
  const desiredStart = orNull(input.desiredStart, 120);
  const origin = INQUIRY_ORIGINS.includes(input.origin ?? "") ? input.origin! : null;

  const now = Date.now();
  const sameMail = await db.lead.findMany({ where: { dedupeKey: email, sourceDetail: { startsWith: FORM_SOURCE }, createdAt: { gte: new Date(now - 24 * 60 * 60 * 1000) } }, orderBy: { createdAt: "desc" }, select: { id: true, message: true, createdAt: true } });
  const repeat = sameMail.find((l) => (l.message ?? null) === message && now - l.createdAt.getTime() < SENDER_WINDOW_MS);
  if (repeat) return { leadId: repeat.id, created: false };
  if (sameMail.length >= EMAIL_LIMIT_PER_DAY || !senderAllowed(meta.sender, now)) throw new ActionError(TOO_MANY);

  const lead = await db.$transaction(async (tx) => {
    const stage = await firstOpenStage(tx);
    const created = await tx.lead.create({
      data: {
        source: origin ?? FORM_SOURCE,
        sourceDetail: FORM_SOURCE,
        companyName,
        contactName,
        email,
        phone: orNull(input.phone, 60),
        website: orNull(input.website, 200),
        services: chosen.map((s) => s.label),
        budgetRange,
        desiredStart,
        message,
        answers: Object.keys(answers).length > 0 ? answers : undefined,
        stageId: stage.id,
        dedupeKey: email,
      },
    });
    await logActivity({ type: "SYSTEM", title: "Anfrage über das Formular eingegangen", body: chosen.length > 0 ? `Gewünscht: ${chosen.map((s) => s.label).join(", ")}.` : "", leadId: created.id, authorLabel: contactName }, tx);
    await notifyMany(
      await salesTeamIds(tx),
      { type: "SYSTEM", title: `Neue Anfrage: ${companyName}`, body: [chosen.map((s) => s.label).join(", "), budgetRange].filter(Boolean).join(" · "), link: `/vertrieb/anfragen/${created.id}`, groupKey: "lead.new", groupTitle: "{n} neue Anfragen" },
      tx,
    );
    return created;
  });
  return { leadId: lead.id, created: true };
}

export interface NewLeadInput {
  companyName: string;
  contactName?: string | null;
  email?: string | null;
  phone?: string | null;
  website?: string | null;
  services?: string[];
  source: string;
  sourceDetail?: string | null;
  budgetRange?: string | null;
  desiredStart?: string | null;
  message?: string | null;
  ownerId?: string | null;
  nextStep?: string | null;
  followUpAt?: Date | null;
  valueCents?: number | null;
}

/** Erfasst eine Anfrage von Hand, etwa nach einem Anruf. */
export async function createLead(input: NewLeadInput, actor: LeadActor) {
  const companyName = text(input.companyName, 160);
  if (!companyName) throw new ActionError("Bitte die Firma oder den Namen angeben.", { companyName: "Angabe fehlt." });
  const source = text(input.source, 80);
  if (!source) throw new ActionError("Bitte die Herkunft angeben.", { source: "Herkunft fehlt." });
  const email = orNull(input.email, 200)?.toLowerCase() ?? null;
  await assertOwner(db, input.ownerId);
  return db.$transaction(async (tx) => {
    const stage = await firstOpenStage(tx);
    const lead = await tx.lead.create({
      data: {
        source,
        sourceDetail: orNull(input.sourceDetail, 200),
        companyName,
        contactName: text(input.contactName, 120),
        email,
        phone: orNull(input.phone, 60),
        website: orNull(input.website, 200),
        services: cleanServices(input.services),
        budgetRange: orNull(input.budgetRange, 80),
        desiredStart: orNull(input.desiredStart, 120),
        message: orNull(input.message, 4000),
        stageId: stage.id,
        ownerId: input.ownerId ?? null,
        nextStep: orNull(input.nextStep, 200),
        followUpAt: input.followUpAt ?? null,
        valueCents: input.valueCents ?? null,
        dedupeKey: email,
      },
    });
    await logActivity({ type: "SYSTEM", title: "Anfrage erfasst", body: `Herkunft: ${source}.`, leadId: lead.id, authorUserId: actor.userId, authorLabel: actor.label }, tx);
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "lead.created", entityType: "Lead", entityId: lead.id, summary: `Anfrage von ${companyName} erfasst`, after: { source, services: lead.services } }, tx);
    return lead;
  });
}

function cleanServices(services: string[] | undefined | null): string[] {
  return [...new Set((services ?? []).map((s) => s.trim()).filter(Boolean))].slice(0, 12);
}

async function assertOwner(client: Db, ownerId: string | null | undefined) {
  if (!ownerId) return;
  const user = await client.user.findFirst({ where: { id: ownerId, active: true, role: { not: "CLIENT" } }, select: { id: true } });
  if (!user) throw new ActionError("Verantwortlich kann nur eine aktive Person aus der Agentur sein.", { ownerId: "Bitte eine Person wählen." });
}

async function lockLead(tx: Tx, leadId: string) {
  await tx.$queryRaw`SELECT id FROM "Lead" WHERE id = ${leadId} FOR UPDATE`;
  const lead = await tx.lead.findUnique({ where: { id: leadId }, include: { stage: true } });
  if (!lead) throw new ActionError("Die Anfrage wurde nicht gefunden.");
  return lead;
}

function assertWorkable(lead: { status: LeadStatus }) {
  if (lead.status === "MERGED") throw new ActionError("Diese Anfrage wurde mit einer anderen zusammengeführt und lässt sich nicht mehr ändern.");
}

// ── Angaben, Zuständigkeit, nächster Schritt ───────────────────────────────

export interface LeadPatch {
  companyName?: string;
  contactName?: string | null;
  email?: string | null;
  phone?: string | null;
  website?: string | null;
  services?: string[];
  source?: string;
  sourceDetail?: string | null;
  budgetRange?: string | null;
  desiredStart?: string | null;
  message?: string | null;
  ownerId?: string | null;
  nextStep?: string | null;
  followUpAt?: Date | null;
  valueCents?: number | null;
}

/** Ändert Angaben einer Anfrage. Nur genannte Felder werden angefasst. */
export async function updateLead(input: { leadId: string; patch: LeadPatch }, actor: LeadActor) {
  const { patch } = input;
  if (patch.ownerId) await assertOwner(db, patch.ownerId);
  const result = await db.$transaction(async (tx) => {
    const lead = await lockLead(tx, input.leadId);
    assertWorkable(lead);
    const data: Prisma.LeadUncheckedUpdateInput = {};
    if (patch.companyName !== undefined) {
      const name = text(patch.companyName, 160);
      if (!name) throw new ActionError("Bitte die Firma oder den Namen angeben.", { companyName: "Angabe fehlt." });
      data.companyName = name;
    }
    if (patch.contactName !== undefined) data.contactName = text(patch.contactName, 120);
    if (patch.email !== undefined) {
      const email = orNull(patch.email, 200)?.toLowerCase() ?? null;
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new ActionError("Bitte eine gültige E-Mail-Adresse angeben.", { email: "E-Mail-Adresse prüfen." });
      data.email = email;
      data.dedupeKey = email;
    }
    if (patch.phone !== undefined) data.phone = orNull(patch.phone, 60);
    if (patch.website !== undefined) data.website = orNull(patch.website, 200);
    if (patch.services !== undefined) data.services = cleanServices(patch.services);
    if (patch.source !== undefined) {
      const source = text(patch.source, 80);
      if (!source) throw new ActionError("Bitte die Herkunft angeben.", { source: "Herkunft fehlt." });
      data.source = source;
    }
    if (patch.sourceDetail !== undefined) data.sourceDetail = orNull(patch.sourceDetail, 200);
    if (patch.budgetRange !== undefined) data.budgetRange = orNull(patch.budgetRange, 80);
    if (patch.desiredStart !== undefined) data.desiredStart = orNull(patch.desiredStart, 120);
    if (patch.message !== undefined) data.message = orNull(patch.message, 4000);
    if (patch.ownerId !== undefined) data.ownerId = patch.ownerId ?? null;
    if (patch.nextStep !== undefined) data.nextStep = orNull(patch.nextStep, 200);
    if (patch.followUpAt !== undefined) data.followUpAt = patch.followUpAt;
    if (patch.valueCents !== undefined) data.valueCents = patch.valueCents;
    const updated = await tx.lead.update({ where: { id: lead.id }, data });
    const ownerChanged = patch.ownerId !== undefined && (patch.ownerId ?? null) !== lead.ownerId;
    const stepChanged = (patch.nextStep !== undefined && updated.nextStep !== lead.nextStep) || (patch.followUpAt !== undefined && updated.followUpAt?.getTime() !== lead.followUpAt?.getTime());
    if (stepChanged && updated.nextStep) {
      await logActivity({ type: "STATUS", title: `Nächster Schritt: ${updated.nextStep}`, body: updated.followUpAt ? `Wiedervorlage am ${formatDay(updated.followUpAt)}.` : "", leadId: lead.id, companyId: lead.companyId, authorUserId: actor.userId, authorLabel: actor.label }, tx);
    }
    await audit(
      {
        actorUserId: actor.userId,
        actorLabel: actor.label,
        action: "lead.updated",
        entityType: "Lead",
        entityId: lead.id,
        summary: `Anfrage von ${updated.companyName} geändert`,
        before: { ownerId: lead.ownerId, nextStep: lead.nextStep, followUpAt: lead.followUpAt, valueCents: lead.valueCents },
        after: { ownerId: updated.ownerId, nextStep: updated.nextStep, followUpAt: updated.followUpAt, valueCents: updated.valueCents },
        companyId: lead.companyId,
      },
      tx,
    );
    return { updated, ownerChanged };
  });
  if (result.ownerChanged && result.updated.ownerId && result.updated.ownerId !== actor.userId) {
    await notify({ userId: result.updated.ownerId, type: "ASSIGNMENT", title: `Anfrage übernommen: ${result.updated.companyName}`, body: result.updated.nextStep ?? "", link: `/vertrieb/anfragen/${result.updated.id}` });
  }
  return result.updated;
}

/** Hält einen Anruf, eine E-Mail oder eine Notiz im Verlauf der Anfrage fest. */
export async function addLeadEntry(input: { leadId: string; type: "NOTE" | "CALL" | "EMAIL_IN" | "EMAIL_OUT"; title?: string | null; body: string }, actor: LeadActor) {
  const lead = await db.lead.findUnique({ where: { id: input.leadId }, select: { id: true, companyId: true, status: true } });
  if (!lead) throw new ActionError("Die Anfrage wurde nicht gefunden.");
  assertWorkable(lead);
  const body = text(input.body, 5000);
  if (!body) throw new ActionError("Bitte den Inhalt festhalten.", { body: "Text fehlt." });
  const fallback = { NOTE: "Notiz", CALL: "Telefonat", EMAIL_IN: "E-Mail erhalten", EMAIL_OUT: "E-Mail gesendet" }[input.type];
  return logActivity({ type: input.type, title: text(input.title, 160) || fallback, body, leadId: lead.id, companyId: lead.companyId, authorUserId: actor.userId, authorLabel: actor.label });
}

// ── Phasen ─────────────────────────────────────────────────────────────────

const STATUS_OF_KIND: Record<StageKind, LeadStatus> = { OPEN: "OPEN", WON: "WON", LOST: "LOST" };

/**
 * Verschiebt eine Anfrage in eine Phase. Eine Verloren-Phase verlangt einen Verlustgrund.
 * Wiederholtes Verschieben in dieselbe Phase ändert nichts.
 */
export async function moveLead(input: { leadId: string; stageId: string; lostReasonId?: string | null; lostNote?: string | null }, actor: LeadActor): Promise<{ changed: boolean; status: LeadStatus }> {
  return db.$transaction(async (tx) => {
    const lead = await lockLead(tx, input.leadId);
    assertWorkable(lead);
    if (lead.status === "SPAM") throw new ActionError("Diese Anfrage ist als unerwünscht markiert. Öffnen Sie sie zuerst wieder.");
    const stage = await tx.pipelineStage.findUnique({ where: { id: input.stageId } });
    if (!stage) throw new ActionError("Die Phase gibt es nicht mehr. Bitte laden Sie die Seite neu.");
    const note = orNull(input.lostNote, 500);
    let reason: { id: string; label: string } | null = null;
    if (stage.kind === "LOST") {
      if (!input.lostReasonId) throw new ActionError("Bitte wählen Sie einen Verlustgrund.", { lostReasonId: "Verlustgrund fehlt." });
      reason = await tx.lostReason.findUnique({ where: { id: input.lostReasonId }, select: { id: true, label: true } });
      if (!reason) throw new ActionError("Der Verlustgrund ist nicht mehr vorhanden.", { lostReasonId: "Bitte neu wählen." });
    }
    const sameStage = lead.stageId === stage.id && lead.status === STATUS_OF_KIND[stage.kind];
    if (sameStage && (stage.kind !== "LOST" || (lead.lostReasonId === reason?.id && (lead.lostNote ?? null) === note))) return { changed: false, status: lead.status };
    const status = STATUS_OF_KIND[stage.kind];
    await tx.lead.update({
      where: { id: lead.id },
      data: {
        stageId: stage.id,
        status,
        closedAt: stage.kind === "OPEN" ? null : sameStage ? lead.closedAt : new Date(),
        lostReasonId: reason?.id ?? null,
        lostNote: stage.kind === "LOST" ? note : null,
      },
    });
    await logActivity(
      {
        type: "STATUS",
        title: sameStage ? `Verlustgrund geändert: ${reason?.label}` : `Phase: ${lead.stage.name} → ${stage.name}`,
        body: reason ? `Verlustgrund: ${reason.label}${note ? ` – ${note}` : ""}` : "",
        leadId: lead.id,
        companyId: lead.companyId,
        authorUserId: actor.userId,
        authorLabel: actor.label,
        meta: { kind: "lead.stage", fromStageId: lead.stageId, toStageId: stage.id },
      },
      tx,
    );
    await audit(
      { actorUserId: actor.userId, actorLabel: actor.label, action: "lead.stage_changed", entityType: "Lead", entityId: lead.id, summary: `Anfrage von ${lead.companyName}: ${lead.stage.name} → ${stage.name}`, before: { stage: lead.stage.name, status: lead.status }, after: { stage: stage.name, status, lostReason: reason?.label ?? null, lostNote: note }, companyId: lead.companyId },
      tx,
    );
    return { changed: true, status };
  });
}

/** Markiert eine Anfrage als unerwünscht (Werbung, Test) – sie verschwindet aus Pipeline und Auswertung. */
export async function markLeadSpam(leadId: string, actor: LeadActor) {
  return db.$transaction(async (tx) => {
    const lead = await lockLead(tx, leadId);
    assertWorkable(lead);
    if (lead.status === "SPAM") return lead;
    if (await tx.quote.count({ where: { leadId: lead.id } })) throw new ActionError("Zu dieser Anfrage gibt es ein Angebot. Sie kann nicht als unerwünscht markiert werden.");
    const updated = await tx.lead.update({ where: { id: lead.id }, data: { status: "SPAM", closedAt: new Date(), followUpAt: null } });
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "lead.spam", entityType: "Lead", entityId: lead.id, summary: `Anfrage von ${lead.companyName} als unerwünscht markiert` }, tx);
    return updated;
  });
}

/** Öffnet eine verlorene, gewonnene oder unerwünschte Anfrage wieder – in der ersten offenen Phase. */
export async function reopenLead(leadId: string, actor: LeadActor) {
  const lead = await db.lead.findUnique({ where: { id: leadId }, select: { id: true, status: true } });
  if (!lead) throw new ActionError("Die Anfrage wurde nicht gefunden.");
  assertWorkable(lead);
  if (lead.status === "OPEN") return { changed: false };
  const stage = await firstOpenStage(db);
  if (lead.status === "SPAM") await db.lead.update({ where: { id: lead.id }, data: { status: "OPEN", closedAt: null, stageId: stage.id } });
  const moved = await moveLead({ leadId, stageId: stage.id }, actor);
  return { changed: moved.changed || lead.status === "SPAM" };
}

/**
 * Gewonnene Anfragen nachziehen: Ist ein Angebot zu einer offenen Anfrage angenommen, wandert
 * sie in die erste Gewonnen-Phase. Idempotent; wird nach der Annahme und beim Öffnen der
 * Pipeline aufgerufen.
 */
export async function reconcileWonLeads(filter: { quoteId?: string } = {}): Promise<number> {
  const leads = await db.lead.findMany({ where: { status: "OPEN", quotes: { some: { status: "ACCEPTED", ...(filter.quoteId ? { id: filter.quoteId } : {}) } } }, select: { id: true, quotes: { where: { status: "ACCEPTED" }, select: { number: true }, take: 1 } } });
  if (leads.length === 0) return 0;
  const stage = await db.pipelineStage.findFirst({ where: { kind: "WON" }, orderBy: { sortOrder: "asc" } });
  if (!stage) return 0;
  let moved = 0;
  for (const lead of leads) {
    const result = await moveLead({ leadId: lead.id, stageId: stage.id }, { userId: null, label: `Angebot ${lead.quotes[0]?.number ?? ""} angenommen`.trim() });
    if (result.changed) moved += 1;
  }
  return moved;
}

export async function saveStage(input: { stageId?: string | null; name: string; kind?: StageKind; probabilityPct?: number | null }, actor: LeadActor) {
  const name = text(input.name, 60);
  if (!name) throw new ActionError("Bitte einen Namen für die Phase angeben.", { name: "Name fehlt." });
  const probabilityPct = input.probabilityPct === undefined || input.probabilityPct === null ? undefined : Math.min(100, Math.max(0, Math.round(input.probabilityPct)));
  return db.$transaction(async (tx) => {
    const clash = await tx.pipelineStage.findFirst({ where: { name: { equals: name, mode: "insensitive" }, ...(input.stageId ? { id: { not: input.stageId } } : {}) }, select: { id: true } });
    if (clash) throw new ActionError(`Eine Phase „${name}“ gibt es bereits.`, { name: "Name ist vergeben." });
    if (input.stageId) {
      const before = await tx.pipelineStage.findUnique({ where: { id: input.stageId } });
      if (!before) throw new ActionError("Die Phase gibt es nicht mehr.");
      const stage = await tx.pipelineStage.update({ where: { id: before.id }, data: { name, ...(probabilityPct === undefined ? {} : { probabilityPct }) } });
      if (before.name !== stage.name || before.probabilityPct !== stage.probabilityPct) {
        await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "pipeline.stage_updated", entityType: "PipelineStage", entityId: stage.id, summary: `Phase „${before.name}“ geändert`, before: { name: before.name, probabilityPct: before.probabilityPct }, after: { name: stage.name, probabilityPct: stage.probabilityPct } }, tx);
      }
      return stage;
    }
    const kind = input.kind ?? "OPEN";
    // Neue offene Phasen stehen hinter den offenen, Abschlussphasen am Ende.
    const all = await tx.pipelineStage.findMany({ orderBy: { sortOrder: "asc" } });
    const lastOpen = all.filter((s) => s.kind === "OPEN").at(-1);
    const position = kind === "OPEN" && lastOpen ? lastOpen.sortOrder + 1 : (all.at(-1)?.sortOrder ?? -1) + 1;
    await tx.pipelineStage.updateMany({ where: { sortOrder: { gte: position } }, data: { sortOrder: { increment: 1 } } });
    const stage = await tx.pipelineStage.create({ data: { name, kind, sortOrder: position, probabilityPct: probabilityPct ?? (kind === "WON" ? 100 : 0) } });
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "pipeline.stage_created", entityType: "PipelineStage", entityId: stage.id, summary: `Phase „${name}“ angelegt`, after: { name, kind } }, tx);
    return stage;
  });
}

export async function moveStage(stageId: string, direction: "up" | "down", actor: LeadActor) {
  return db.$transaction(async (tx) => {
    const all = await tx.pipelineStage.findMany({ orderBy: [{ sortOrder: "asc" }, { id: "asc" }] });
    const index = all.findIndex((s) => s.id === stageId);
    if (index < 0) throw new ActionError("Die Phase gibt es nicht mehr.");
    const target = direction === "up" ? index - 1 : index + 1;
    if (target < 0 || target >= all.length) return { changed: false };
    const order = all.map((s) => s.id);
    [order[index], order[target]] = [order[target], order[index]];
    for (const [position, id] of order.entries()) await tx.pipelineStage.update({ where: { id }, data: { sortOrder: position } });
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "pipeline.stage_moved", entityType: "PipelineStage", entityId: stageId, summary: `Phase „${all[index].name}“ verschoben`, after: { position: target + 1 } }, tx);
    return { changed: true };
  });
}

export async function deleteStage(stageId: string, actor: LeadActor) {
  return db.$transaction(async (tx) => {
    const stage = await tx.pipelineStage.findUnique({ where: { id: stageId }, include: { _count: { select: { leads: true } } } });
    if (!stage) return { deleted: false };
    if (stage._count.leads > 0) throw new ActionError(`In „${stage.name}“ ${stage._count.leads === 1 ? "liegt noch eine Anfrage" : `liegen noch ${stage._count.leads} Anfragen`} (auch abgeschlossene). Verschieben Sie sie zuerst in eine andere Phase.`);
    if ((await tx.pipelineStage.count({ where: { kind: stage.kind } })) <= 1) {
      throw new ActionError(stage.kind === "OPEN" ? "Die Pipeline braucht mindestens eine offene Phase." : stage.kind === "WON" ? "Die Pipeline braucht eine Phase für gewonnene Anfragen." : "Die Pipeline braucht eine Phase für verlorene Anfragen.");
    }
    await tx.pipelineStage.delete({ where: { id: stage.id } });
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "pipeline.stage_deleted", entityType: "PipelineStage", entityId: stage.id, summary: `Phase „${stage.name}“ gelöscht`, before: { name: stage.name, kind: stage.kind } }, tx);
    return { deleted: true };
  });
}

export async function saveLostReason(input: { reasonId?: string | null; label: string; active?: boolean }, actor: LeadActor) {
  const label = text(input.label, 80);
  if (!label) throw new ActionError("Bitte den Verlustgrund benennen.", { label: "Bezeichnung fehlt." });
  const clash = await db.lostReason.findFirst({ where: { label: { equals: label, mode: "insensitive" }, ...(input.reasonId ? { id: { not: input.reasonId } } : {}) }, select: { id: true } });
  if (clash) throw new ActionError(`Den Verlustgrund „${label}“ gibt es bereits.`, { label: "Bezeichnung ist vergeben." });
  const reason = input.reasonId
    ? await db.lostReason.update({ where: { id: input.reasonId }, data: { label, ...(input.active === undefined ? {} : { active: input.active }) } })
    : await db.lostReason.create({ data: { label } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: input.reasonId ? "pipeline.lost_reason_updated" : "pipeline.lost_reason_created", entityType: "LostReason", entityId: reason.id, summary: `Verlustgrund „${label}“ ${input.reasonId ? "geändert" : "angelegt"}`, after: { label, active: reason.active } });
  return reason;
}

// ── Dubletten ──────────────────────────────────────────────────────────────

interface Matchable {
  companyName: string;
  email: string | null;
  phone: string | null;
  website: string | null;
}

const digits = (phone: string | null) => (phone ?? "").replace(/\D/g, "").replace(/^(49|0)+/, "");

/** Gründe, aus denen zwei Anfragen dieselbe sein könnten – leer, wenn nichts dafür spricht. */
export function leadMatchReasons(a: Matchable, b: Matchable): string[] {
  const reasons: string[] = [];
  const mailA = a.email?.trim().toLowerCase() || null;
  const mailB = b.email?.trim().toLowerCase() || null;
  if (mailA && mailA === mailB) reasons.push("gleiche E-Mail-Adresse");
  const domainsA = new Set([emailDomain(mailA), websiteDomain(a.website)].filter((d): d is string => !!d));
  const shared = [emailDomain(mailB), websiteDomain(b.website)].filter((d): d is string => !!d && domainsA.has(d));
  if (shared.length > 0 && !(mailA && mailA === mailB)) reasons.push(`gleiche Domain (${shared[0]})`);
  const match = nameMatch(a.companyName, b.companyName);
  if (match === "gleich") reasons.push("gleicher Firmenname");
  else if (match === "aehnlich") reasons.push("ähnlicher Firmenname");
  const phoneA = digits(a.phone);
  if (phoneA.length >= 6 && phoneA === digits(b.phone)) reasons.push("gleiche Telefonnummer");
  return reasons;
}

export interface LeadDuplicate {
  id: string;
  companyName: string;
  contactName: string;
  status: LeadStatus;
  stageName: string;
  createdAt: Date;
  reasons: string[];
}

const NOT_MERGED: Prisma.LeadWhereInput = { status: { notIn: ["MERGED", "SPAM"] } };

/** Andere Anfragen und bestehende Kunden, die zu dieser Anfrage gehören könnten. Nur intern. */
export async function findLeadDuplicates(leadId: string, client: Db = db): Promise<{ leads: LeadDuplicate[]; companies: DuplicateHit[] }> {
  const lead = await client.lead.findUnique({ where: { id: leadId } });
  if (!lead) return { leads: [], companies: [] };
  const others = await client.lead.findMany({ where: { ...NOT_MERGED, id: { not: lead.id } }, orderBy: { createdAt: "desc" }, take: 3000, select: { id: true, companyName: true, contactName: true, email: true, phone: true, website: true, status: true, createdAt: true, stage: { select: { name: true } } } });
  const leads: LeadDuplicate[] = [];
  for (const other of others) {
    const reasons = leadMatchReasons(lead, other);
    if (reasons.length > 0) leads.push({ id: other.id, companyName: other.companyName, contactName: other.contactName, status: other.status, stageName: other.stage.name, createdAt: other.createdAt, reasons });
  }
  const companies = lead.companyId ? [] : await findCompanyDuplicates({ name: lead.companyName, website: lead.website, email: lead.email }, client);
  return { leads: leads.slice(0, 10), companies };
}

/** Für Listen: Anzahl möglicher Dubletten je Anfrage (nur für die genannten Anfragen berechnet). */
export async function duplicateCounts(leadIds: string[], client: Db = db): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  if (leadIds.length === 0) return counts;
  const all = await client.lead.findMany({ where: NOT_MERGED, orderBy: { createdAt: "desc" }, take: 3000, select: { id: true, companyName: true, email: true, phone: true, website: true } });
  const wanted = new Set(leadIds);
  for (const lead of all) {
    if (!wanted.has(lead.id)) continue;
    const hits = all.filter((other) => other.id !== lead.id && leadMatchReasons(lead, other).length > 0).length;
    if (hits > 0) counts.set(lead.id, hits);
  }
  return counts;
}

/**
 * Führt zwei Anfragen zusammen: Verlauf, Gespräche und Angebote der Quelle wandern zur
 * Zielanfrage, fehlende Angaben werden ergänzt, nichts wird überschrieben. Die Quelle bleibt
 * als „zusammengeführt“ erhalten und verweist auf das Ziel.
 */
export async function mergeLeads(input: { sourceId: string; targetId: string }, actor: LeadActor): Promise<{ targetId: string; merged: boolean }> {
  if (input.sourceId === input.targetId) throw new ActionError("Eine Anfrage lässt sich nicht mit sich selbst zusammenführen.");
  return db.$transaction(async (tx) => {
    // Feste Reihenfolge der Sperren, damit zwei gegenläufige Zusammenführungen sich nicht blockieren.
    const [firstId, secondId] = [input.sourceId, input.targetId].sort();
    await tx.$queryRaw`SELECT id FROM "Lead" WHERE id IN (${firstId}, ${secondId}) ORDER BY id FOR UPDATE`;
    const [source, target] = await Promise.all([tx.lead.findUnique({ where: { id: input.sourceId } }), tx.lead.findUnique({ where: { id: input.targetId } })]);
    if (!source || !target) throw new ActionError("Eine der beiden Anfragen wurde nicht gefunden.");
    if (source.status === "MERGED") {
      if (source.mergedIntoId === target.id) return { targetId: target.id, merged: false };
      throw new ActionError("Diese Anfrage wurde bereits mit einer anderen zusammengeführt.");
    }
    if (target.status === "MERGED" || target.status === "SPAM") throw new ActionError("In diese Anfrage lässt sich nichts zusammenführen. Bitte wählen Sie eine andere als Ziel.");
    if (source.companyId && target.companyId && source.companyId !== target.companyId) throw new ActionError("Die beiden Anfragen sind unterschiedlichen Kunden zugeordnet. Lösen Sie zuerst eine der Zuordnungen.");

    const [activities, quotes, sessions] = await Promise.all([
      tx.activity.updateMany({ where: { leadId: source.id }, data: { leadId: target.id } }),
      tx.quote.updateMany({ where: { leadId: source.id }, data: { leadId: target.id } }),
      tx.callSession.updateMany({ where: { leadId: source.id }, data: { leadId: target.id } }),
    ]);
    const answers = { ...((source.answers as Record<string, unknown> | null) ?? {}), ...((target.answers as Record<string, unknown> | null) ?? {}) };
    await tx.lead.update({
      where: { id: target.id },
      data: {
        contactName: target.contactName || source.contactName,
        email: target.email ?? source.email,
        dedupeKey: target.dedupeKey ?? source.dedupeKey,
        phone: target.phone ?? source.phone,
        website: target.website ?? source.website,
        services: [...new Set([...target.services, ...source.services])],
        budgetRange: target.budgetRange ?? source.budgetRange,
        desiredStart: target.desiredStart ?? source.desiredStart,
        message: target.message ?? source.message,
        answers: Object.keys(answers).length > 0 ? (answers as Prisma.InputJsonObject) : undefined,
        companyId: target.companyId ?? source.companyId,
        contactId: target.contactId ?? source.contactId,
        ownerId: target.ownerId ?? source.ownerId,
        valueCents: target.valueCents ?? source.valueCents,
        nextStep: target.nextStep ?? source.nextStep,
        followUpAt: target.followUpAt ?? source.followUpAt,
      },
    });
    await tx.lead.update({ where: { id: source.id }, data: { status: "MERGED", mergedIntoId: target.id, closedAt: source.closedAt ?? new Date(), followUpAt: null } });
    const carried = [activities.count ? `${activities.count} ${activities.count === 1 ? "Verlaufseintrag" : "Verlaufseinträge"}` : null, quotes.count ? `${quotes.count} ${quotes.count === 1 ? "Angebot" : "Angebote"}` : null, sessions.count ? `${sessions.count} ${sessions.count === 1 ? "Gespräch" : "Gespräche"}` : null].filter(Boolean);
    await logActivity(
      {
        type: "SYSTEM",
        title: `Anfrage vom ${formatDay(toDay(source.createdAt))} zusammengeführt`,
        body: [`Herkunft: ${source.source}.`, carried.length > 0 ? `Übernommen: ${carried.join(", ")}.` : null, source.message && source.message !== target.message ? `Nachricht der zusammengeführten Anfrage: ${source.message}` : null].filter(Boolean).join("\n"),
        leadId: target.id,
        companyId: target.companyId ?? source.companyId,
        authorUserId: actor.userId,
        authorLabel: actor.label,
        meta: { kind: "lead.merged", sourceLeadId: source.id },
      },
      tx,
    );
    await audit(
      { actorUserId: actor.userId, actorLabel: actor.label, action: "lead.merged", entityType: "Lead", entityId: target.id, summary: `Anfrage von ${source.companyName} (${formatDay(toDay(source.createdAt))}) in die Anfrage von ${target.companyName} zusammengeführt`, before: { sourceId: source.id, companyName: source.companyName, email: source.email, message: source.message, stageId: source.stageId, status: source.status }, after: { activities: activities.count, quotes: quotes.count, callSessions: sessions.count }, companyId: target.companyId ?? source.companyId },
      tx,
    );
    return { targetId: target.id, merged: true };
  });
}

// ── Kunde zuordnen ─────────────────────────────────────────────────────────

/** Ordnet der Anfrage einen bestehenden Kunden zu (und auf Wunsch einen seiner Kontakte). */
export async function assignLeadCompany(input: { leadId: string; companyId: string | null; contactId?: string | null }, actor: LeadActor) {
  return db.$transaction(async (tx) => {
    const lead = await lockLead(tx, input.leadId);
    assertWorkable(lead);
    if (!input.companyId) {
      if (!lead.companyId) return lead;
      if (await tx.quote.count({ where: { leadId: lead.id } })) throw new ActionError("Zu dieser Anfrage gibt es bereits ein Angebot für den Kunden. Die Zuordnung bleibt bestehen.");
      const cleared = await tx.lead.update({ where: { id: lead.id }, data: { companyId: null, contactId: null } });
      await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "lead.company_cleared", entityType: "Lead", entityId: lead.id, summary: `Kundenzuordnung der Anfrage von ${lead.companyName} gelöst`, before: { companyId: lead.companyId }, companyId: lead.companyId }, tx);
      return cleared;
    }
    const company = await tx.company.findUnique({ where: { id: input.companyId }, include: { contacts: { where: { archivedAt: null }, orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }] } } });
    if (!company || company.archivedAt) throw new ActionError("Der Kunde ist nicht vorhanden oder archiviert.", { companyId: "Bitte einen Kunden wählen." });
    if (input.contactId && !company.contacts.some((c) => c.id === input.contactId)) throw new ActionError("Der Kontakt gehört nicht zu diesem Kunden.", { contactId: "Bitte einen Kontakt dieses Kunden wählen." });
    const byMail = lead.email ? company.contacts.find((c) => c.email?.toLowerCase() === lead.email?.toLowerCase()) : undefined;
    const contactId = input.contactId ?? byMail?.id ?? null;
    if (lead.companyId === company.id && lead.contactId === contactId) return lead;
    const updated = await tx.lead.update({ where: { id: lead.id }, data: { companyId: company.id, contactId } });
    // Der bisherige Verlauf der Anfrage gehört jetzt auch zur Kundenakte.
    await tx.activity.updateMany({ where: { leadId: lead.id, companyId: null }, data: { companyId: company.id } });
    await logActivity({ type: "SYSTEM", title: `Anfrage dem Kunden ${company.name} zugeordnet`, leadId: lead.id, companyId: company.id, authorUserId: actor.userId, authorLabel: actor.label }, tx);
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "lead.company_assigned", entityType: "Lead", entityId: lead.id, summary: `Anfrage von ${lead.companyName} dem Kunden ${company.number} ${company.name} zugeordnet`, before: { companyId: lead.companyId }, after: { companyId: company.id, contactId }, companyId: company.id }, tx);
    return updated;
  });
}

/** Teilt „Vorname Nachname“ für den ersten Ansprechpartner. */
export function splitName(name: string): { firstName: string; lastName: string } {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length <= 1) return { firstName: "", lastName: parts[0] ?? "" };
  return { firstName: parts.slice(0, -1).join(" "), lastName: parts.at(-1)! };
}

/**
 * Legt aus der Anfrage einen Kunden mit erstem Ansprechpartner an (über dieselbe Funktion wie
 * die Kundenakte, samt Dublettenprüfung) und ordnet ihn zu.
 */
export async function createCompanyForLead(
  input: { leadId: string; name?: string | null; street?: string | null; zip?: string | null; city?: string | null; industry?: string | null; acceptDuplicates?: boolean },
  actor: LeadActor,
) {
  const lead = await db.lead.findUnique({ where: { id: input.leadId } });
  if (!lead) throw new ActionError("Die Anfrage wurde nicht gefunden.");
  assertWorkable(lead);
  if (lead.companyId) throw new ActionError("Dieser Anfrage ist bereits ein Kunde zugeordnet.");
  const person = splitName(lead.contactName);
  const company = await createCompany(
    {
      name: text(input.name, 160) || lead.companyName,
      website: lead.website,
      origin: lead.source,
      industry: input.industry ?? null,
      accountManagerId: lead.ownerId,
      street: input.street,
      zip: input.zip,
      city: input.city,
      contact: person.lastName ? { ...person, email: lead.email, phone: lead.phone } : null,
      acceptDuplicates: input.acceptDuplicates,
    },
    actor,
  );
  await assignLeadCompany({ leadId: lead.id, companyId: company.id }, actor);
  return company;
}

// ── Gesprächsleitfäden ─────────────────────────────────────────────────────

export interface GuideQuestion {
  /** Stabile Kennung der Frage innerhalb des Leitfadens. */
  key: string;
  label: string;
  type: "text" | "textarea" | "select";
  options?: string[];
  /** Fachliche Kennung: Die Antwort geht als gemeinsame Angabe in die Kundenakte und von dort ins Briefing. */
  factKey?: string | null;
}

export function parseGuideQuestions(raw: unknown): GuideQuestion[] {
  if (!Array.isArray(raw)) return [];
  const out: GuideQuestion[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const q = entry as Record<string, unknown>;
    if (typeof q.key !== "string" || typeof q.label !== "string") continue;
    const type = q.type === "select" || q.type === "textarea" ? q.type : "text";
    out.push({ key: q.key, label: q.label, type, options: Array.isArray(q.options) ? q.options.filter((o): o is string => typeof o === "string") : undefined, factKey: typeof q.factKey === "string" && q.factKey ? q.factKey : null });
  }
  return out;
}

function slug(label: string): string {
  return (
    label
      .toLowerCase()
      .replace(/ä/g, "ae")
      .replace(/ö/g, "oe")
      .replace(/ü/g, "ue")
      .replace(/ß/g, "ss")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "frage"
  );
}

export interface GuideQuestionInput {
  key?: string | null;
  label: string;
  type: "text" | "textarea" | "select";
  options?: string[];
  factKey?: string | null;
}

/**
 * Legt einen Leitfaden an oder ändert ihn. Bestehende Fragen behalten ihre Kennung – auch wenn
 * sich der Wortlaut ändert –, neue bekommen eine aus ihrem Wortlaut. Bereits geführte
 * Gespräche behalten den Stand, mit dem sie geführt wurden.
 */
export async function saveCallGuide(input: { guideId?: string | null; name: string; description?: string | null; questions: GuideQuestionInput[] }, actor: LeadActor) {
  const name = text(input.name, 100);
  if (!name) throw new ActionError("Bitte einen Namen für den Leitfaden angeben.", { name: "Name fehlt." });
  if (input.questions.length === 0) throw new ActionError("Ein Leitfaden braucht mindestens eine Frage.");
  if (input.questions.length > 40) throw new ActionError("Ein Leitfaden kann höchstens 40 Fragen enthalten.");
  const existing = input.guideId ? await db.callGuide.findUnique({ where: { id: input.guideId } }) : null;
  if (input.guideId && !existing) throw new ActionError("Der Leitfaden wurde nicht gefunden.");
  const clash = await db.callGuide.findFirst({ where: { name: { equals: name, mode: "insensitive" }, ...(existing ? { id: { not: existing.id } } : {}) }, select: { id: true } });
  if (clash) throw new ActionError(`Einen Leitfaden „${name}“ gibt es bereits.`, { name: "Name ist vergeben." });
  const before = parseGuideQuestions(existing?.questions);
  const known = new Map((await knownFacts()).map((f) => [f.key, f]));
  const keptFacts = new Set(before.map((q) => q.factKey).filter(Boolean));
  const keys = new Set<string>();
  const facts = new Set<string>();
  const questions: GuideQuestion[] = input.questions.map((q, index) => {
    const label = text(q.label, 200);
    if (!label) throw new ActionError(`Frage ${index + 1} hat keinen Wortlaut.`);
    const options = q.type === "select" ? [...new Set((q.options ?? []).map((o) => o.trim()).filter(Boolean))].slice(0, 20) : undefined;
    if (q.type === "select" && (options?.length ?? 0) < 2) throw new ActionError(`Frage ${index + 1} („${label}“) braucht mindestens zwei Antwortmöglichkeiten.`);
    let key = q.key && before.some((b) => b.key === q.key) ? q.key : slug(label);
    for (let n = 2; keys.has(key); n += 1) key = `${slug(label)}-${n}`;
    keys.add(key);
    const factKey = q.factKey?.trim() || null;
    if (factKey) {
      if (!known.has(factKey) && !keptFacts.has(factKey)) throw new ActionError(`Frage ${index + 1}: Die gewählte Angabe der Kundenakte kommt in keiner veröffentlichten Briefingvorlage vor.`);
      if (facts.has(factKey)) throw new ActionError(`Frage ${index + 1}: Diese Angabe der Kundenakte ist bereits einer anderen Frage zugeordnet.`);
      facts.add(factKey);
    }
    return { key, label, type: q.type, ...(options ? { options } : {}), ...(factKey ? { factKey } : {}) };
  });
  const data = { name, description: orNull(input.description, 500), questions: questions as unknown as Prisma.InputJsonValue };
  const guide = existing ? await db.callGuide.update({ where: { id: existing.id }, data }) : await db.callGuide.create({ data });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: existing ? "call_guide.updated" : "call_guide.created", entityType: "CallGuide", entityId: guide.id, summary: `Gesprächsleitfaden „${name}“ ${existing ? "geändert" : "angelegt"}`, before: existing ? { name: existing.name, questions: before.map((q) => q.label) } : undefined, after: { name, questions: questions.map((q) => q.label) } });
  return guide;
}

export async function setCallGuideActive(guideId: string, active: boolean, actor: LeadActor) {
  const guide = await db.callGuide.findUnique({ where: { id: guideId } });
  if (!guide) throw new ActionError("Der Leitfaden wurde nicht gefunden.");
  if (guide.active === active) return guide;
  const updated = await db.callGuide.update({ where: { id: guide.id }, data: { active } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: active ? "call_guide.restored" : "call_guide.archived", entityType: "CallGuide", entityId: guide.id, summary: `Gesprächsleitfaden „${guide.name}“ ${active ? "wieder aktiviert" : "archiviert"}` });
  return updated;
}

// ── Gespräche ──────────────────────────────────────────────────────────────

/** Beginnt ein Gespräch nach Leitfaden. Ein noch nicht übernommenes Gespräch derselben Anfrage wird fortgesetzt. */
export async function startCallSession(input: { leadId: string; guideId: string }, actor: LeadActor & { userId: string }) {
  const [lead, guide] = await Promise.all([db.lead.findUnique({ where: { id: input.leadId } }), db.callGuide.findUnique({ where: { id: input.guideId } })]);
  if (!lead) throw new ActionError("Die Anfrage wurde nicht gefunden.");
  assertWorkable(lead);
  if (!guide || !guide.active) throw new ActionError("Der Leitfaden ist nicht vorhanden oder archiviert.", { guideId: "Bitte einen Leitfaden wählen." });
  const open = await db.callSession.findFirst({ where: { leadId: lead.id, guideId: guide.id, appliedAt: null }, orderBy: { conductedAt: "desc" } });
  if (open) return { session: open, created: false };
  const session = await db.callSession.create({ data: { leadId: lead.id, companyId: lead.companyId, guideId: guide.id, guideSnapshot: guide.questions as Prisma.InputJsonValue, answers: {}, conductedById: actor.userId } });
  await logActivity({ type: "CALL", title: `Gespräch nach Leitfaden „${guide.name}“`, leadId: lead.id, companyId: lead.companyId, authorUserId: actor.userId, authorLabel: actor.label, linkUrl: `/vertrieb/anfragen/${lead.id}/gespraech/${session.id}`, linkLabel: "Antworten ansehen", meta: { kind: "lead.call", callSessionId: session.id } });
  return { session, created: true };
}

/** Speichert Antworten und Notizen eines Gesprächs. Nach der Übernahme in die Kundenakte ist es abgeschlossen. */
export async function saveCallSession(input: { sessionId: string; answers: Record<string, string>; notes?: string | null }) {
  const session = await db.callSession.findUnique({ where: { id: input.sessionId } });
  if (!session) throw new ActionError("Das Gespräch wurde nicht gefunden.");
  if (session.appliedAt) throw new ActionError("Die Antworten wurden bereits in die Kundenakte übernommen. Änderungen nehmen Sie dort vor.");
  const answers: Record<string, string> = {};
  for (const question of parseGuideQuestions(session.guideSnapshot)) {
    const value = text(input.answers[question.key], 4000);
    if (!value) continue;
    if (question.type === "select" && question.options && !question.options.includes(value)) throw new ActionError(`„${value}“ ist keine vorgesehene Antwort auf „${question.label}“.`, { [`a:${question.key}`]: "Bitte eine der Antworten wählen." });
    answers[question.key] = value;
  }
  return db.callSession.update({ where: { id: session.id }, data: { answers, notes: orNull(input.notes, 5000) } });
}

export interface CallTakeover {
  key: string;
  label: string;
  value: string;
  /** Wohin die Antwort geht – oder warum sie bleibt, wo sie ist. */
  target: "FACT" | "KEPT" | "NONE";
  note: string;
}

const FACT_SOURCE: Record<string, string> = { BRIEFING: "aus einem Briefing", MATERIAL: "aus geprüftem Material", MANUAL: "von der Agentur eingetragen", CALL: "aus einem früheren Gespräch" };

/** Vorschau: Welche Antworten gehen als gemeinsame Angabe in die Kundenakte, welche bleiben nur im Gespräch? */
export async function callTakeover(sessionId: string, client: Db = db): Promise<CallTakeover[]> {
  const session = await client.callSession.findUnique({ where: { id: sessionId }, include: { lead: { select: { companyId: true } } } });
  if (!session) return [];
  const companyId = session.companyId ?? session.lead?.companyId ?? null;
  const facts = companyId ? await client.companyFact.findMany({ where: { companyId } }) : [];
  const answers = (session.answers as Record<string, string> | null) ?? {};
  const out: CallTakeover[] = [];
  for (const question of parseGuideQuestions(session.guideSnapshot)) {
    const value = (answers[question.key] ?? "").trim();
    if (!value) continue;
    if (!question.factKey) {
      out.push({ key: question.key, label: question.label, value, target: "NONE", note: "bleibt im Gesprächsprotokoll" });
      continue;
    }
    const existing = facts.find((f) => f.key === question.factKey);
    if (existing && existing.sourceType !== "CALL" && !(session.appliedAt && existing.sourceId === session.id)) {
      out.push({ key: question.key, label: question.label, value, target: "KEPT", note: `in der Kundenakte steht bereits eine Angabe ${FACT_SOURCE[existing.sourceType] ?? ""} – sie bleibt unverändert`.replace("  ", " ") });
    } else {
      out.push({ key: question.key, label: question.label, value, target: "FACT", note: "geht als gemeinsame Angabe in die Kundenakte und wird im Briefing zur Bestätigung angeboten" });
    }
  }
  return out;
}

/**
 * Übernimmt die Antworten eines Gesprächs in die Kundenakte. Angaben, die der Kunde selbst im
 * Briefing gemacht oder die Agentur eingetragen hat, werden nicht überschrieben. Genau einmal.
 */
export async function applyCallSession(sessionId: string, actor: LeadActor): Promise<{ applied: number; kept: number; already: boolean; companyId: string }> {
  const known = new Map((await knownFacts()).map((f) => [f.key, f]));
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "CallSession" WHERE id = ${sessionId} FOR UPDATE`;
    const session = await tx.callSession.findUnique({ where: { id: sessionId }, include: { lead: true, guide: { select: { name: true } } } });
    if (!session) throw new ActionError("Das Gespräch wurde nicht gefunden.");
    const companyId = session.lead?.companyId ?? session.companyId;
    if (!companyId) throw new ActionError("Ordnen Sie der Anfrage zuerst einen Kunden zu. Danach lassen sich die Antworten in die Kundenakte übernehmen.");
    if (session.appliedAt) return { applied: 0, kept: 0, already: true, companyId };
    const answers = (session.answers as Record<string, string> | null) ?? {};
    let applied = 0;
    let kept = 0;
    for (const question of parseGuideQuestions(session.guideSnapshot)) {
      const value = (answers[question.key] ?? "").trim();
      if (!value || !question.factKey) continue;
      const existing = await tx.companyFact.findUnique({ where: { companyId_key: { companyId, key: question.factKey } } });
      if (existing && existing.sourceType !== "CALL") {
        kept += 1;
        continue;
      }
      const label = known.get(question.factKey)?.label ?? existing?.label ?? question.label;
      await tx.companyFact.upsert({
        where: { companyId_key: { companyId, key: question.factKey } },
        create: { companyId, key: question.factKey, label, value, sourceType: "CALL", sourceId: session.id, updatedBy: actor.label },
        update: { value, sourceType: "CALL", sourceId: session.id, updatedBy: actor.label, confirmedAt: null },
      });
      applied += 1;
    }
    await tx.callSession.update({ where: { id: session.id }, data: { appliedAt: new Date(), companyId } });
    await logActivity(
      {
        type: "SYSTEM",
        title: `Antworten aus dem Gespräch „${session.guide.name}“ in die Kundenakte übernommen`,
        body: applied === 0 ? "Keine Antwort betraf eine gemeinsame Angabe." : `${applied} ${applied === 1 ? "Angabe" : "Angaben"} übernommen${kept > 0 ? `, ${kept} bereits vorhandene unverändert gelassen` : ""}. Das Briefing bietet sie zur Bestätigung an.`,
        leadId: session.leadId,
        companyId,
        authorUserId: actor.userId,
        authorLabel: actor.label,
        linkUrl: `/kunden/${companyId}/wissen`,
        linkLabel: "Gemeinsame Angaben",
      },
      tx,
    );
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "call_session.applied", entityType: "CallSession", entityId: session.id, summary: `Gespräch „${session.guide.name}“ in die Kundenakte übernommen (${applied} Angaben)`, after: { applied, kept }, companyId }, tx);
    return { applied, kept, already: false, companyId };
  });
}

// ── Werte und Alter für Listen ─────────────────────────────────────────────

export interface LeadValue {
  /** Aus dem maßgeblichen Angebot (netto, ohne direkt gezahltes Werbebudget) – sonst null. */
  oneTimeNetCents: number | null;
  monthlyNetCents: number | null;
  quote: { id: string; number: string; status: string; confirmed: boolean } | null;
  /** Schätzung an der Anfrage, solange es kein Angebot gibt. */
  estimateCents: number | null;
}

/** Wert je Anfrage: bestätigter bzw. angebotener Betrag des maßgeblichen Angebots, sonst die Schätzung. */
export async function leadValues(leads: { id: string; valueCents: number | null }[], client: Db = db): Promise<Map<string, LeadValue>> {
  const out = new Map<string, LeadValue>();
  const quotes = leads.length
    ? await client.quote.findMany({
        where: { leadId: { in: leads.map((l) => l.id) }, status: { not: "WITHDRAWN" } },
        orderBy: { createdAt: "desc" },
        select: { id: true, number: true, status: true, leadId: true, versions: { orderBy: { versionNo: "desc" }, select: { status: true, confirmedNetCents: true, confirmedMonthlyNetCents: true, items: true } } },
      })
    : [];
  for (const lead of leads) {
    const own = quotes.filter((q) => q.leadId === lead.id);
    const quote = own.find((q) => q.status === "ACCEPTED") ?? own.find((q) => q.status === "SENT") ?? own[0] ?? null;
    const version = quote ? (quote.versions.find((v) => v.status === "ACCEPTED") ?? quote.versions.find((v) => v.status === "SENT") ?? quote.versions[0] ?? null) : null;
    if (!quote || !version) {
      out.set(lead.id, { oneTimeNetCents: null, monthlyNetCents: null, quote: null, estimateCents: lead.valueCents });
      continue;
    }
    const confirmed = version.status === "ACCEPTED" && version.confirmedNetCents !== null;
    const totals = confirmed ? null : quoteTotals(version.items);
    out.set(lead.id, {
      oneTimeNetCents: confirmed ? version.confirmedNetCents : totals!.oneTime.netCents,
      monthlyNetCents: confirmed ? (version.confirmedMonthlyNetCents ?? 0) : totals!.monthly.netCents,
      quote: { id: quote.id, number: quote.number, status: quote.status, confirmed },
      estimateCents: lead.valueCents,
    });
  }
  return out;
}

/** Seit wann eine Anfrage in ihrer Phase liegt: letzter Phasenwechsel, sonst der Eingang. */
export async function stageSince(leads: { id: string; createdAt: Date }[], client: Db = db): Promise<Map<string, Date>> {
  const out = new Map<string, Date>(leads.map((l) => [l.id, l.createdAt]));
  if (leads.length === 0) return out;
  const moves = await client.activity.findMany({ where: { leadId: { in: leads.map((l) => l.id) }, type: "STATUS", meta: { path: ["kind"], equals: "lead.stage" } }, orderBy: { occurredAt: "desc" }, select: { leadId: true, occurredAt: true } });
  const seen = new Set<string>();
  for (const move of moves) {
    if (!move.leadId || seen.has(move.leadId)) continue;
    seen.add(move.leadId);
    out.set(move.leadId, move.occurredAt);
  }
  return out;
}
