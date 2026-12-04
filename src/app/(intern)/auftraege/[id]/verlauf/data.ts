import "server-only";
import { redactEntry, redactText } from "@/lib/activity-view";
import { db } from "@/lib/db";
import type { PermissionSubject } from "@/lib/permissions";
import type { ActivityType, Prisma } from "@/generated/prisma/client";

// Daten des Reiters „Verlauf“: Aktivitäten, ausgehende Nachrichten (Postausgang) und zugeordnete
// eingehende E-Mails eines Auftrags in einer Zeitleiste. Der Zugriff auf den Auftrag ist vorher
// über `loadOrderFile` geprüft; jede Abfrage hier ist auf genau diesen Auftrag begrenzt.
//
// Beträge: Ohne Finanzrecht bleibt der Vorgang sichtbar, Beträge nicht – dieselbe Regel wie in
// Übersicht, Kundenakte und Suche (`@/lib/activity-view`). Nachrichten, die Preise nennen
// (Angebot, Rechnung, Mahnung), erscheinen ohne das passende Recht gar nicht.

export const HISTORY_PAGE_SIZE = 40;

/** Filter „Art“ – „E-Mail“ fasst Verlaufseinträge und Nachrichten in beide Richtungen zusammen. */
export const HISTORY_KINDS = ["NOTE", "CALL", "EMAIL", "MEETING", "DECISION", "COMMITMENT", "CUSTOMER_REQUEST", "FILE", "STATUS"] as const;
export type HistoryKind = (typeof HISTORY_KINDS)[number];

const ACTIVITY_TYPES_OF: Record<HistoryKind, ActivityType[]> = {
  NOTE: ["NOTE"],
  CALL: ["CALL"],
  EMAIL: ["EMAIL_IN", "EMAIL_OUT"],
  MEETING: ["MEETING"],
  DECISION: ["DECISION"],
  COMMITMENT: ["COMMITMENT"],
  CUSTOMER_REQUEST: ["CUSTOMER_REQUEST"],
  FILE: ["FILE"],
  STATUS: ["STATUS", "SYSTEM"],
};

/** Nachrichten zu diesen Vorgängen nennen keine Preise. Alles andere braucht ein Finanzrecht. */
const MAIL_WITHOUT_PRICES = ["Briefing", "Order", "MaterialRequest", "Query", "ApprovalRequest"];
const MAIL_SALES = ["QuoteVersion", "QuoteQuestion", "Quote"];

export interface HistoryRights {
  finance: boolean;
  sales: boolean;
  /** Wer liest: bestimmt, welche Beträge und Links in den Einträgen stehen bleiben. */
  viewer: PermissionSubject & { id: string };
}

export interface HistoryFilters {
  kind: HistoryKind | null;
  /** `u:<Benutzer>` oder `k:<Kontakt>`. */
  person: string | null;
  clientOnly: boolean;
  page: number | null;
  /** Kennung eines Verlaufseintrags, dessen Seite geladen werden soll. */
  entryId: string | null;
}

export interface MailRecipient {
  id: string;
  name: string | null;
  email: string;
  status: string;
  sentAt: Date | null;
}

export interface MailGroup {
  id: string;
  at: Date;
  subject: string;
  templateKey: string | null;
  /** Der Vorgang, zu dem die Nachricht gehört (Freigabe, Nachtrag, Rechnung …). */
  relatedId: string | null;
  createdById: string | null;
  recipients: MailRecipient[];
  /** Text der Nachricht; `null`, wenn er Beträge nennt und das Finanzrecht fehlt. */
  body: string | null;
  bodyHidden: boolean;
}

type ActivityRow = Prisma.ActivityGetPayload<object>;
type InboundRow = Prisma.InboundEmailGetPayload<object>;

export type HistoryItem =
  | { kind: "activity"; key: string; at: Date; activity: ActivityRow; bodyHidden: boolean; /** Titel oder Text sind für diese Person gekürzt. */ masked: boolean; mail: MailGroup | null }
  | { kind: "mail"; key: string; at: Date; mail: MailGroup }
  | { kind: "inbound"; key: string; at: Date; mail: InboundRow };


export async function loadHistory(orderId: string, companyId: string, filters: HistoryFilters, rights: HistoryRights) {
  const wantsMail = !filters.clientOnly && (!filters.kind || filters.kind === "EMAIL");
  const personUser = filters.person?.startsWith("u:") ? filters.person.slice(2) : null;
  const personContact = filters.person?.startsWith("k:") ? filters.person.slice(2) : null;
  const contact = personContact ? await db.contact.findFirst({ where: { id: personContact, companyId }, select: { id: true, email: true } }) : null;

  const activityWhere: Prisma.ActivityWhereInput = {
    orderId,
    ...(filters.kind ? { type: { in: ACTIVITY_TYPES_OF[filters.kind] } } : {}),
    ...(filters.clientOnly ? { visibility: "CLIENT" } : {}),
    ...(personUser ? { authorUserId: personUser } : {}),
    ...(personContact ? { authorContactId: personContact } : {}),
  };
  const mailTypes = rights.finance ? null : [...MAIL_WITHOUT_PRICES, ...(rights.sales ? MAIL_SALES : [])];
  const mailWhere: Prisma.OutboxMessageWhereInput = {
    orderId,
    ...(mailTypes ? { relatedType: { in: mailTypes } } : {}),
    ...(personUser ? { createdById: personUser } : {}),
    // Empfängeradressen sind im Postausgang kleingeschrieben gespeichert. Ohne Adresse passt nichts.
    ...(personContact ? { toEmail: contact?.email?.trim().toLowerCase() || "\u0000" } : {}),
  };
  const inboundWhere: Prisma.InboundEmailWhereInput = { orderId, activityId: null, ...(personContact ? { contactId: personContact } : {}) };

  // Erst die Zeitleiste in leichter Form, dann die Einzelheiten nur für die gezeigte Seite.
  const [activities, mails, inbound] = await Promise.all([
    db.activity.findMany({ where: activityWhere, orderBy: [{ occurredAt: "desc" }, { id: "desc" }], select: { id: true, occurredAt: true, type: true, linkUrl: true } }),
    wantsMail
      ? db.outboxMessage.findMany({
          where: mailWhere,
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          select: { id: true, createdAt: true, subject: true, templateKey: true, relatedType: true, relatedId: true, toName: true, toEmail: true, status: true, sentAt: true, createdById: true },
        })
      : [],
    wantsMail && !personUser ? db.inboundEmail.findMany({ where: inboundWhere, orderBy: { receivedAt: "desc" }, select: { id: true, receivedAt: true } }) : [],
  ]);

  // Eine Nachricht an mehrere Empfänger ist ein Vorgang: gleicher Anlass, gleicher Betreff, gleiche Minute.
  const groups = new Map<string, Omit<MailGroup, "body" | "bodyHidden">>();
  for (const mail of mails) {
    const key = [mail.templateKey ?? "", mail.relatedType ?? "", mail.relatedId ?? "", mail.subject, Math.floor(mail.createdAt.getTime() / 60_000)].join("|");
    const group = groups.get(key) ?? { id: mail.id, at: mail.createdAt, subject: mail.subject, templateKey: mail.templateKey, relatedId: mail.relatedId, createdById: mail.createdById, recipients: [] };
    group.recipients.push({ id: mail.id, name: mail.toName, email: mail.toEmail, status: mail.status, sentAt: mail.sentAt });
    groups.set(key, group);
  }

  // Ein Verlaufseintrag und die Nachricht, die dabei hinausging, sind derselbe Vorgang: Die
  // Nachricht hängt dann am Eintrag, statt ein zweites Mal in der Zeitleiste zu stehen. Als
  // zusammengehörig gilt, was im selben Augenblick entstand und denselben Vorgang betrifft –
  // oder ein Eintrag der Art „E-Mail“.
  const loose = [...groups.values()];
  const attached = new Map<string, Omit<MailGroup, "body" | "bodyHidden">>();
  const near = (a: Date, b: Date) => Math.abs(a.getTime() - b.getTime()) <= 90_000;
  for (const activity of activities) {
    if (activity.type === "EMAIL_IN") continue;
    // Nachrichten zum Auftrag als Ganzem (z. B. die Materialerinnerung) stehen für sich: Die
    // Auftragskennung steckt in jedem Verweis dieser Akte und belegt keinen gemeinsamen Vorgang.
    let index = loose.findIndex((group) => near(group.at, activity.occurredAt) && !!group.relatedId && group.relatedId !== orderId && !!activity.linkUrl?.includes(group.relatedId));
    if (index < 0 && activity.type === "EMAIL_OUT") index = loose.findIndex((group) => near(group.at, activity.occurredAt));
    if (index >= 0) attached.set(activity.id, loose.splice(index, 1)[0]);
  }

  type Light = { kind: HistoryItem["kind"]; key: string; id: string; at: Date };
  const timeline: Light[] = [
    ...activities.map((a): Light => ({ kind: "activity", key: `eintrag-${a.id}`, id: a.id, at: a.occurredAt })),
    ...loose.map((g): Light => ({ kind: "mail", key: `nachricht-${g.id}`, id: g.id, at: g.at })),
    ...inbound.map((m): Light => ({ kind: "inbound", key: `eingang-${m.id}`, id: m.id, at: m.receivedAt })),
  ].sort((a, b) => b.at.getTime() - a.at.getTime() || (a.key < b.key ? 1 : -1));

  const total = timeline.length;
  const pages = Math.max(1, Math.ceil(total / HISTORY_PAGE_SIZE));
  const entryIndex = filters.entryId ? timeline.findIndex((item) => item.kind === "activity" && item.id === filters.entryId) : -1;
  const page = Math.min(pages, Math.max(1, filters.page ?? (entryIndex >= 0 ? Math.floor(entryIndex / HISTORY_PAGE_SIZE) + 1 : 1)));
  const slice = timeline.slice((page - 1) * HISTORY_PAGE_SIZE, page * HISTORY_PAGE_SIZE);

  const activityIds = slice.filter((item) => item.kind === "activity").map((item) => item.id);
  const shownGroups = [...slice.filter((item) => item.kind === "mail").map((item) => loose.find((g) => g.id === item.id)!), ...activityIds.map((id) => attached.get(id)).filter((g): g is NonNullable<typeof g> => !!g)];
  const inboundIds = slice.filter((item) => item.kind === "inbound").map((item) => item.id);
  const [activityRows, bodies, inboundRows] = await Promise.all([
    activityIds.length ? db.activity.findMany({ where: { id: { in: activityIds }, orderId } }) : [],
    shownGroups.length ? db.outboxMessage.findMany({ where: { id: { in: shownGroups.map((g) => g.id) }, orderId }, select: { id: true, bodyText: true } }) : [],
    inboundIds.length ? db.inboundEmail.findMany({ where: { id: { in: inboundIds }, orderId } }) : [],
  ]);
  const activityOf = new Map(activityRows.map((a) => [a.id, a]));
  const bodyOf = new Map(bodies.map((b) => [b.id, b.bodyText]));
  const inboundOf = new Map(inboundRows.map((m) => [m.id, m]));
  const withBody = (group: Omit<MailGroup, "body" | "bodyHidden">): MailGroup => {
    const body = bodyOf.get(group.id) ?? null;
    // Eine Nachricht wird nicht stückweise gezeigt: Nennt sie Beträge, bleibt ihr Text verborgen.
    const hidden = !!body && redactText(rights.viewer, body) !== body;
    return { ...group, body: hidden ? null : body, bodyHidden: hidden };
  };

  const items: HistoryItem[] = [];
  for (const light of slice) {
    if (light.kind === "activity") {
      const activity = activityOf.get(light.id);
      if (!activity) continue;
      const shown = redactEntry(rights.viewer, activity);
      const group = attached.get(activity.id);
      items.push({ kind: "activity", key: light.key, at: light.at, activity: shown, bodyHidden: !!activity.body && !shown.body, masked: shown.title !== activity.title || shown.body !== activity.body, mail: group ? withBody(group) : null });
    } else if (light.kind === "mail") {
      const group = loose.find((g) => g.id === light.id);
      if (group) items.push({ kind: "mail", key: light.key, at: light.at, mail: withBody(group) });
    } else {
      const mail = inboundOf.get(light.id);
      if (mail) items.push({ kind: "inbound", key: light.key, at: light.at, mail });
    }
  }

  // Namen zu den gespeicherten Kennungen (Zuständige von Zusagen, Absender von Nachrichten).
  const userIds = new Set<string>();
  for (const item of items) {
    if (item.kind === "activity") {
      if (item.activity.ownerUserId) userIds.add(item.activity.ownerUserId);
      if (item.activity.publishedById) userIds.add(item.activity.publishedById);
      if (item.mail?.createdById) userIds.add(item.mail.createdById);
    } else if (item.kind === "mail" && item.mail.createdById) userIds.add(item.mail.createdById);
  }
  const users = userIds.size ? await db.user.findMany({ where: { id: { in: [...userIds] } }, select: { id: true, name: true } }) : [];

  return {
    items,
    total,
    page,
    /** Der gesuchte Eintrag steht nicht in der gefilterten Zeitleiste. */
    entryMissing: !!filters.entryId && entryIndex < 0,
    userName: new Map(users.map((u) => [u.id, u.name])),
  };
}

export type HistoryPage = Awaited<ReturnType<typeof loadHistory>>;

/** Personen für den Filter: wer im Verlauf dieses Auftrags vorkommt, dazu Team und Kontakte. */
export async function loadHistoryPeople(orderId: string, companyId: string, team: { id: string; name: string }[], contacts: { id: string; name: string }[]) {
  const [authors, contactAuthors] = await Promise.all([
    db.activity.findMany({ where: { orderId, authorUserId: { not: null } }, distinct: ["authorUserId"], select: { authorUserId: true } }),
    db.activity.findMany({ where: { orderId, authorContactId: { not: null } }, distinct: ["authorContactId"], select: { authorContactId: true } }),
  ]);
  const missingUsers = authors.map((a) => a.authorUserId!).filter((id) => !team.some((u) => u.id === id));
  const missingContacts = contactAuthors.map((a) => a.authorContactId!).filter((id) => !contacts.some((c) => c.id === id));
  const [users, others] = await Promise.all([
    missingUsers.length ? db.user.findMany({ where: { id: { in: missingUsers } }, select: { id: true, name: true } }) : [],
    missingContacts.length ? db.contact.findMany({ where: { id: { in: missingContacts }, companyId }, select: { id: true, firstName: true, lastName: true } }) : [],
  ]);
  const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, "de");
  return {
    users: [...team, ...users].sort(byName),
    contacts: [...contacts, ...others.map((c) => ({ id: c.id, name: `${c.firstName} ${c.lastName}` }))].sort(byName),
  };
}
