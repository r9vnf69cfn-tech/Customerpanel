import "server-only";
import { audit } from "@/lib/audit";
import { companyScope, orderScope } from "@/lib/access";
import { db } from "@/lib/db";
import { ActionError } from "@/lib/errors";
import { hasPermission } from "@/lib/permissions";
import type { SessionUser } from "@/lib/session";
import { logActivity } from "@/server/activity";
import { notifyMany } from "@/server/notify";
import type { InboundEmail, Prisma } from "@/generated/prisma/client";

// Eingehende E-Mails.
//
// Ein Postfach-Anbieter stellt Nachrichten per Webhook zu. Jede Nachricht hat eine eindeutige
// Kennung (Message-ID) – eine zweite Zustellung derselben Nachricht legt nichts an. Zugeordnet
// wird nur, was eindeutig ist: bekannter Absender und genau ein passender Auftrag. Alles andere
// bleibt „zu prüfen“ und bekommt Vorschläge; entschieden wird von Hand.

export type InboundStatus = "NEEDS_REVIEW" | "ASSIGNED" | "DISCARDED";

export interface InboundInput {
  messageId: string;
  from: string;
  fromName?: string | null;
  to?: string | null;
  subject?: string | null;
  text?: string | null;
  html?: string | null;
  receivedAt?: Date | null;
}

export interface InboundCandidate {
  orderId: string;
  number: string;
  title: string;
  company: string;
  /** Warum dieser Auftrag vorgeschlagen wird. */
  why: string;
}

const MAX_BODY = 20000;
const ACTIVE = ["PREPARING", "ACTIVE", "PAUSED"] as const;

/** Macht aus einer HTML-Nachricht lesbaren Text. Skripte, Stile und Markup entfallen. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Auftragsnummern im Betreff, z. B. „AW: AU-2026-0002 Logo“. */
export function orderNumbersIn(text: string): string[] {
  return [...new Set((text.match(/\b[A-Z]{2,4}-\d{4}-\d{3,6}\b/g) ?? []).map((n) => n.toUpperCase()))];
}

interface Match {
  status: InboundStatus;
  reason: string;
  orderId: string | null;
  companyId: string | null;
  contactId: string | null;
  candidates: InboundCandidate[];
}

async function matchEmail(fromEmail: string, subject: string): Promise<Match> {
  const contacts = await db.contact.findMany({ where: { email: { equals: fromEmail, mode: "insensitive" }, archivedAt: null }, select: { id: true, companyId: true, firstName: true, lastName: true }, orderBy: { createdAt: "asc" } });
  const numbers = orderNumbersIn(subject);
  const named = numbers.length ? await db.order.findMany({ where: { number: { in: numbers } }, select: { id: true, number: true, title: true, companyId: true, company: { select: { name: true } } } }) : [];
  const candidate = (o: { id: string; number: string; title: string; company: { name: string } }, why: string): InboundCandidate => ({ orderId: o.id, number: o.number, title: o.title, company: o.company.name, why });

  if (contacts.length === 0) {
    return {
      status: "NEEDS_REVIEW",
      reason: named.length ? "Der Absender ist kein hinterlegter Kontakt. Der Betreff nennt eine Auftragsnummer – bitte prüfen, ob die Nachricht dazugehört." : "Der Absender ist kein hinterlegter Kontakt.",
      orderId: null,
      companyId: null,
      contactId: null,
      candidates: named.map((o) => candidate(o, "Auftragsnummer im Betreff")),
    };
  }
  const companyIds = [...new Set(contacts.map((c) => c.companyId))];
  // Auftragsnummer im Betreff und der Absender gehört zu diesem Kunden: eindeutig.
  const namedOwn = named.filter((o) => companyIds.includes(o.companyId));
  if (namedOwn.length === 1) {
    const contact = contacts.find((c) => c.companyId === namedOwn[0].companyId)!;
    return { status: "ASSIGNED", reason: "Absender ist Kontakt des Kunden, der Betreff nennt die Auftragsnummer.", orderId: namedOwn[0].id, companyId: namedOwn[0].companyId, contactId: contact.id, candidates: [] };
  }
  const orders = await db.order.findMany({
    where: { companyId: { in: companyIds }, status: { in: [...ACTIVE] } },
    select: { id: true, number: true, title: true, companyId: true, company: { select: { name: true } }, contacts: { where: { contactId: { in: contacts.map((c) => c.id) } }, select: { contactId: true } } },
    orderBy: { createdAt: "desc" },
  });
  const contact = contacts[0];
  const companyId = companyIds.length === 1 ? companyIds[0] : null;
  const own = orders.filter((o) => o.contacts.length > 0);
  if (companyIds.length === 1 && own.length === 1 && named.length === 0) {
    return { status: "ASSIGNED", reason: "Absender ist Ansprechpartner in genau einem laufenden Auftrag.", orderId: own[0].id, companyId, contactId: contact.id, candidates: [] };
  }
  if (companyIds.length === 1 && orders.length === 1 && named.length === 0) {
    return { status: "ASSIGNED", reason: "Der Kunde hat genau einen laufenden Auftrag.", orderId: orders[0].id, companyId, contactId: contact.id, candidates: [] };
  }
  const candidates = [...namedOwn.map((o) => candidate(o, "Auftragsnummer im Betreff")), ...own.map((o) => candidate(o, "Absender ist Ansprechpartner")), ...orders.filter((o) => o.contacts.length === 0).map((o) => candidate(o, "Laufender Auftrag des Kunden"))];
  const unique = candidates.filter((c, i) => candidates.findIndex((x) => x.orderId === c.orderId) === i).slice(0, 8);
  return {
    status: "NEEDS_REVIEW",
    reason: companyIds.length > 1 ? "Die Absenderadresse gehört zu Kontakten mehrerer Kunden." : orders.length === 0 ? "Der Kunde hat keinen laufenden Auftrag." : "Der Kunde hat mehrere laufende Aufträge.",
    orderId: null,
    companyId,
    contactId: companyIds.length === 1 ? contact.id : null,
    candidates: unique,
  };
}

function activityData(email: Pick<InboundEmail, "id" | "subject" | "bodyText" | "fromEmail" | "fromName" | "receivedAt" | "contactId">, orderId: string, companyId: string | null) {
  return {
    type: "EMAIL_IN" as const,
    title: `E-Mail: ${email.subject}`.slice(0, 200),
    body: email.bodyText.slice(0, 5000),
    orderId,
    companyId,
    authorContactId: email.contactId,
    authorLabel: email.fromName ? `${email.fromName} <${email.fromEmail}>` : email.fromEmail,
    occurredAt: email.receivedAt,
    linkUrl: `/eingang/e-mails?mail=${email.id}`,
    linkLabel: "E-Mail öffnen",
    meta: { inboundEmailId: email.id },
  };
}

/**
 * Nimmt eine zugestellte E-Mail an. Dieselbe Message-ID ein zweites Mal ändert nichts und
 * liefert den vorhandenen Eintrag (`duplicate: true`).
 */
export async function receiveInboundEmail(input: InboundInput): Promise<{ email: InboundEmail; duplicate: boolean }> {
  const messageId = input.messageId.trim().slice(0, 500);
  const fromEmail = input.from.trim().toLowerCase();
  if (!messageId) throw new ActionError("Die Nachricht hat keine Message-ID.");
  if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(fromEmail)) throw new ActionError("Die Absenderadresse ist ungültig.");
  const existing = await db.inboundEmail.findUnique({ where: { messageId } });
  if (existing) return { email: existing, duplicate: true };
  const subject = (input.subject ?? "").trim().slice(0, 300) || "(ohne Betreff)";
  const bodyText = ((input.text ?? "").trim() || htmlToText(input.html ?? "")).slice(0, MAX_BODY);
  const match = await matchEmail(fromEmail, subject);
  try {
    const email = await db.$transaction(async (tx) => {
      const created = await tx.inboundEmail.create({
        data: {
          messageId,
          fromEmail,
          fromName: input.fromName?.trim().slice(0, 200) || null,
          toEmail: input.to?.trim().toLowerCase().slice(0, 200) || null,
          subject,
          bodyText,
          receivedAt: input.receivedAt ?? new Date(),
          status: match.status,
          reason: match.reason,
          candidates: match.candidates as unknown as Prisma.InputJsonValue,
          orderId: match.orderId,
          companyId: match.companyId,
          contactId: match.contactId,
          assignedAt: match.status === "ASSIGNED" ? new Date() : null,
        },
      });
      if (match.status !== "ASSIGNED" || !match.orderId) return created;
      const activity = await logActivity(activityData(created, match.orderId, match.companyId), tx);
      return tx.inboundEmail.update({ where: { id: created.id }, data: { activityId: activity.id } });
    });
    await notifyAbout(email);
    return { email, duplicate: false };
  } catch (error) {
    // Zwei Zustellungen im selben Augenblick: Die zweite findet den Eintrag der ersten.
    if ((error as { code?: string }).code === "P2002") {
      const first = await db.inboundEmail.findUnique({ where: { messageId } });
      if (first) return { email: first, duplicate: true };
    }
    throw error;
  }
}

async function notifyAbout(email: InboundEmail): Promise<void> {
  if (email.status === "ASSIGNED" && email.orderId) {
    const order = await db.order.findUnique({ where: { id: email.orderId }, select: { leadUserId: true, number: true } });
    await notifyMany([order?.leadUserId], { type: "SYSTEM", title: `E-Mail von ${email.fromName ?? email.fromEmail}`, body: email.subject, link: `/auftraege/${email.orderId}/verlauf#eintrag-${email.activityId}`, groupKey: `inbound:${email.orderId}`, groupTitle: `{n} neue E-Mails zu ${order?.number ?? "einem Auftrag"}` });
    return;
  }
  // Zu prüfen: an alle, die jeden Auftrag sehen und führen dürfen.
  const users = await db.user.findMany({ where: { active: true, role: { in: ["OWNER", "PROJECT_LEAD"] } }, select: { id: true } });
  await notifyMany(users.map((u) => u.id), { type: "SYSTEM", title: "Eine E-Mail ist zuzuordnen", body: `${email.fromName ?? email.fromEmail}: ${email.subject}`, link: "/eingang/e-mails", groupKey: "inbound:review", groupTitle: "{n} E-Mails sind zuzuordnen" });
}

/**
 * Welche eingegangenen E-Mails jemand sehen darf: zugeordnete nur mit Zugriff auf den Auftrag,
 * einem Kunden zugeordnete nur mit Zugriff auf die Kundenakte, alles ohne Zuordnung nur, wer
 * ohnehin jeden Auftrag sieht.
 */
export async function inboundScopeFor(user: SessionUser): Promise<Prisma.InboundEmailWhereInput> {
  const allowed: Prisma.InboundEmailWhereInput[] = [{ orderId: { not: null }, order: { is: orderScope(user) } }];
  if (hasPermission(user, "orders.view_all")) {
    allowed.push({ orderId: null, companyId: null });
    if (hasPermission(user, "customers.view")) allowed.push({ orderId: null, companyId: { not: null } });
  } else if (hasPermission(user, "customers.view")) {
    const companies = await db.company.findMany({ where: companyScope(user), select: { id: true } });
    allowed.push({ orderId: null, companyId: { in: companies.map((c) => c.id) } });
  }
  return { OR: allowed };
}

export function parseCandidates(raw: unknown): InboundCandidate[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((c): c is InboundCandidate => !!c && typeof c === "object" && typeof (c as InboundCandidate).orderId === "string");
}

/**
 * Ordnet eine E-Mail einem Auftrag zu. Sie wird zum internen Verlaufseintrag „E-Mail erhalten“.
 * Der Aufrufer hat den Zugriff auf den Auftrag geprüft; die Sicht auf die E-Mail prüft `scope`.
 * Ein zweiter Aufruf mit demselben Auftrag ändert nichts.
 */
export async function assignInboundEmail(input: { id: string; orderId: string }, user: SessionUser, scope: Prisma.InboundEmailWhereInput): Promise<{ email: InboundEmail; changed: boolean }> {
  return db.$transaction(async (tx) => {
    const email = await tx.inboundEmail.findFirst({ where: { AND: [scope, { id: input.id }] } });
    if (!email) throw new ActionError("Die E-Mail wurde nicht gefunden.");
    if (email.status === "ASSIGNED" && email.orderId === input.orderId) return { email, changed: false };
    const order = await tx.order.findUnique({ where: { id: input.orderId }, select: { id: true, number: true, companyId: true } });
    if (!order) throw new ActionError("Der Auftrag wurde nicht gefunden.");
    // Die Zeile für diese Zuordnung reservieren – ein paralleler Klick findet sie verändert vor.
    const claimed = await tx.inboundEmail.updateMany({ where: { id: email.id, status: email.status, orderId: email.orderId }, data: { status: "ASSIGNED", orderId: order.id, companyId: order.companyId, assignedById: user.id, assignedAt: new Date() } });
    if (claimed.count === 0) throw new ActionError("Die E-Mail wurde gerade von jemand anderem bearbeitet. Bitte laden Sie die Seite neu.");
    // Bei einer Umordnung wandert der vorhandene Verlaufseintrag mit, statt doppelt zu entstehen.
    const data = activityData(email, order.id, order.companyId);
    let activityId = email.activityId;
    const previous = activityId ? await tx.activity.findUnique({ where: { id: activityId }, select: { id: true } }) : null;
    if (previous) await tx.activity.update({ where: { id: previous.id }, data: { orderId: order.id, companyId: order.companyId } });
    else activityId = (await logActivity(data, tx)).id;
    const updated = await tx.inboundEmail.update({ where: { id: email.id }, data: { activityId } });
    await audit({ actorUserId: user.id, actorLabel: user.name, action: "inbound.assigned", entityType: "InboundEmail", entityId: email.id, summary: `E-Mail „${email.subject}“ von ${email.fromEmail} dem Auftrag ${order.number} zugeordnet`, orderId: order.id, companyId: order.companyId }, tx);
    return { email: updated, changed: true };
  });
}

/** Verwirft eine noch nicht zugeordnete E-Mail (z. B. Werbung). Sie bleibt als verworfen einsehbar. */
export async function discardInboundEmail(input: { id: string }, user: SessionUser, scope: Prisma.InboundEmailWhereInput): Promise<void> {
  const email = await db.inboundEmail.findFirst({ where: { AND: [scope, { id: input.id }] } });
  if (!email) throw new ActionError("Die E-Mail wurde nicht gefunden.");
  if (email.status === "DISCARDED") return;
  if (email.status === "ASSIGNED") throw new ActionError("Diese E-Mail ist bereits einem Auftrag zugeordnet und steht in dessen Verlauf.");
  await db.$transaction(async (tx) => {
    const claimed = await tx.inboundEmail.updateMany({ where: { id: email.id, status: "NEEDS_REVIEW" }, data: { status: "DISCARDED", assignedById: user.id, assignedAt: new Date() } });
    if (claimed.count === 0) return;
    await audit({ actorUserId: user.id, actorLabel: user.name, action: "inbound.discarded", entityType: "InboundEmail", entityId: email.id, summary: `E-Mail „${email.subject}“ von ${email.fromEmail} verworfen`, companyId: email.companyId }, tx);
  });
}

/** Holt eine verworfene E-Mail zurück in die Prüfung. */
export async function restoreInboundEmail(input: { id: string }, user: SessionUser, scope: Prisma.InboundEmailWhereInput): Promise<void> {
  const email = await db.inboundEmail.findFirst({ where: { AND: [scope, { id: input.id }] } });
  if (!email) throw new ActionError("Die E-Mail wurde nicht gefunden.");
  if (email.status !== "DISCARDED") return;
  await db.$transaction(async (tx) => {
    const claimed = await tx.inboundEmail.updateMany({ where: { id: email.id, status: "DISCARDED" }, data: { status: "NEEDS_REVIEW", assignedById: null, assignedAt: null } });
    if (claimed.count === 0) return;
    await audit({ actorUserId: user.id, actorLabel: user.name, action: "inbound.restored", entityType: "InboundEmail", entityId: email.id, summary: `E-Mail „${email.subject}“ zurück in die Prüfung geholt`, companyId: email.companyId }, tx);
  });
}
