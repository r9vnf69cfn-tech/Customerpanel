import "server-only";
import { audit } from "@/lib/audit";
import { hashToken, newToken } from "@/lib/crypto";
import { formatInstant } from "@/lib/dates";
import { db, type Tx } from "@/lib/db";
import { ActionError } from "@/lib/errors";
import { ROLE_LABELS, type RoleKey } from "@/lib/permissions";
import { loadAgency } from "@/lib/settings";
import { logActivity } from "@/server/activity";
import { queueMail } from "@/server/mail";
import { notify, notifyMany } from "@/server/notify";
import { createUserWithPassword, setUserPassword } from "@/server/users";

// Einladungen: der einzige Weg, auf dem ein Konto entsteht.
//
// Eine Einladung gilt für genau eine Person und läuft ab (Einstellungen → Sicherheit). Der
// Link trägt ein zufälliges Kennzeichen; gespeichert wird nur dessen Hash. Wer einlädt, legt
// nie ein Passwort fest und erfährt es nie – das setzt die eingeladene Person selbst.

export interface InvitationActor {
  userId: string | null;
  label: string;
}

export const MIN_PASSWORD_LENGTH = 10;
export const MAX_PASSWORD_LENGTH = 128;

const APP_URL = () => (process.env.APP_URL ?? "http://localhost:3000").replace(/\/$/, "");

export type InvitationState = "PENDING" | "ACCEPTED" | "EXPIRED" | "REVOKED";

export function invitationState(invitation: { acceptedAt: Date | null; revokedAt: Date | null; expiresAt: Date }, now: Date = new Date()): InvitationState {
  if (invitation.acceptedAt) return "ACCEPTED";
  if (invitation.revokedAt) return "REVOKED";
  if (invitation.expiresAt.getTime() <= now.getTime()) return "EXPIRED";
  return "PENDING";
}

export type PortalAccessState = "ACTIVE" | "LOCKED" | "INVITED" | "EXPIRED" | "NONE";

export interface PortalAccess {
  state: PortalAccessState;
  /** Letzte Einladung, die noch offen oder abgelaufen ist (nicht angenommen, nicht widerrufen). */
  invitationId: string | null;
  invitedAt: Date | null;
  expiresAt: Date | null;
  lastSeenAt: Date | null;
}

/** Stand des Portalzugangs eines Kontakts – aus Konto und Einladungen abgeleitet, nichts davon wird doppelt gespeichert. */
export function portalAccessOf(
  contact: {
    user: { active: boolean; lastSeenAt: Date | null } | null;
    invitations: { id: string; createdAt: Date; expiresAt: Date; acceptedAt: Date | null; revokedAt: Date | null }[];
  },
  now: Date = new Date(),
): PortalAccess {
  const open = contact.invitations
    .filter((i) => !i.acceptedAt && !i.revokedAt)
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
  const invitation = { invitationId: open?.id ?? null, invitedAt: open?.createdAt ?? null, expiresAt: open?.expiresAt ?? null };
  if (contact.user?.active) return { state: "ACTIVE", invitationId: null, invitedAt: null, expiresAt: null, lastSeenAt: contact.user.lastSeenAt };
  if (open && invitationState(open, now) === "PENDING") return { state: "INVITED", ...invitation, lastSeenAt: null };
  if (contact.user) return { state: "LOCKED", ...invitation, lastSeenAt: contact.user.lastSeenAt };
  if (open) return { state: "EXPIRED", ...invitation, lastSeenAt: null };
  return { state: "NONE", invitationId: null, invitedAt: null, expiresAt: null, lastSeenAt: null };
}

function salutationOf(contact: { salutation: string | null; firstName: string; lastName: string }) {
  return contact.salutation === "Frau" || contact.salutation === "Herr" ? `Guten Tag ${contact.salutation} ${contact.lastName},` : `Guten Tag ${contact.firstName} ${contact.lastName},`;
}

function requireInviter(actor: InvitationActor): string {
  if (!actor.userId) throw new ActionError("Einladungen spricht immer eine angemeldete Person aus.");
  return actor.userId;
}

async function expiry(client: Tx, now: Date) {
  const agency = await loadAgency(client);
  const days = Math.min(Math.max(Math.round(agency.security.invitationDays) || 7, 1), 90);
  return { agency, days, expiresAt: new Date(now.getTime() + days * 24 * 60 * 60 * 1000) };
}

const PORTAL_SUBJECT = "Ihr Zugang zum Kundenportal von {agentur}";
const PORTAL_BODY =
  "{anrede}\n\n{eingeladen_von} von {agentur} hat für Sie einen Zugang zum Kundenportal vorbereitet. Dort finden Sie Ihre Aufträge, offene Punkte, Freigaben und Unterlagen an einer Stelle.\n\nBitte legen Sie über diesen Link Ihr Passwort fest:\n{link}\n\nDer Link gilt bis {gueltig_bis} und lässt sich nur einmal verwenden. Sie melden sich danach mit Ihrer E-Mail-Adresse {email} an.\n\nFalls Sie diese Einladung nicht erwarten, brauchen Sie nichts zu tun – ohne Ihr Zutun entsteht kein Zugang.";

const STAFF_SUBJECT = "Einladung zu {agentur}";
const STAFF_BODY =
  "Guten Tag {name},\n\n{eingeladen_von} hat Sie zur Agentursoftware von {agentur} eingeladen ({rolle}).\n\nBitte legen Sie über diesen Link Ihr Passwort fest:\n{link}\n\nDer Link gilt bis {gueltig_bis} und lässt sich nur einmal verwenden. Sie melden sich danach mit Ihrer E-Mail-Adresse {email} an.";

/**
 * Lädt einen Ansprechpartner ins Kundenportal ein. Eine frühere offene Einladung verfällt,
 * damit immer nur ein Link gilt. Das Kennzeichen steht nur in der E-Mail und im Rückgabewert
 * (für den Versand und für Tests) – nie im Protokoll. `testMode` sagt, ob die E-Mail nur im
 * Testpostfach liegt.
 */
export async function inviteContact(input: { companyId: string; contactId: string }, actor: InvitationActor) {
  const invitedById = requireInviter(actor);
  const contact = await db.contact.findFirst({
    where: { id: input.contactId, companyId: input.companyId },
    include: { user: { select: { id: true, active: true } }, company: { select: { id: true, name: true, archivedAt: true } } },
  });
  if (!contact) throw new ActionError("Der Ansprechpartner wurde nicht gefunden.");
  const name = `${contact.firstName} ${contact.lastName}`.trim();
  if (contact.archivedAt) throw new ActionError(`${name} ist archiviert und kann nicht eingeladen werden.`);
  if (contact.company.archivedAt) throw new ActionError("Dieser Kunde ist archiviert. Stellen Sie ihn zuerst wieder her.");
  if (!contact.email) throw new ActionError(`Für ${name} ist keine E-Mail-Adresse hinterlegt. Tragen Sie sie beim Kontakt ein – sie wird die Anmeldung im Portal.`);
  if (contact.user?.active) throw new ActionError(`${name} hat bereits einen Zugang zum Kundenportal.`);
  const email = contact.email.toLowerCase();
  const taken = await db.user.findFirst({ where: { email: { equals: email, mode: "insensitive" }, ...(contact.user ? { id: { not: contact.user.id } } : {}) }, select: { id: true } });
  if (taken) throw new ActionError(`Mit der Adresse ${email} besteht bereits ein anderes Konto. Jede Person braucht eine eigene E-Mail-Adresse.`);

  const token = newToken();
  const now = new Date();
  const { invitation, testMode } = await db.$transaction(async (tx) => {
    const { expiresAt } = await expiry(tx, now);
    await tx.invitation.updateMany({ where: { contactId: contact.id, acceptedAt: null, revokedAt: null }, data: { revokedAt: now } });
    const created = await tx.invitation.create({
      data: { email, name, role: "CLIENT", contactId: contact.id, tokenHash: hashToken(token), expiresAt, invitedById },
    });
    const mail = await queueMail(
      {
        to: email,
        toName: name,
        templateKey: "invitation.portal",
        subject: PORTAL_SUBJECT,
        body: PORTAL_BODY,
        vars: { anrede: salutationOf(contact), eingeladen_von: actor.label, link: `${APP_URL()}/einladung/${token}`, gueltig_bis: formatInstant(expiresAt), email },
        relatedType: "Invitation",
        relatedId: created.id,
        companyId: contact.companyId,
        createdById: invitedById,
      },
      tx,
    );
    await logActivity({ type: "SYSTEM", title: `${name} ins Kundenportal eingeladen`, body: `Einladung an ${email}, gültig bis ${formatInstant(expiresAt)}.`, companyId: contact.companyId, authorUserId: invitedById, authorLabel: actor.label }, tx);
    await audit({ actorUserId: invitedById, actorLabel: actor.label, action: "invitation.sent", entityType: "Invitation", entityId: created.id, summary: `Einladung ins Kundenportal an ${name} (${email})`, after: { email, expiresAt }, companyId: contact.companyId }, tx);
    return { invitation: created, testMode: mail.mode !== "LIVE" };
  });
  return { invitation, token, testMode };
}

/**
 * Lädt eine Person in die Agentursoftware ein. Für Freelancer kann ein Auftrag mitgegeben
 * werden: Mit der Annahme wird die Person dort Mitglied und sieht genau diesen Auftrag.
 */
export async function inviteUser(input: { email: string; name: string; role: RoleKey; orderId?: string | null }, actor: InvitationActor) {
  const invitedById = requireInviter(actor);
  const email = input.email.trim().toLowerCase();
  const name = input.name.trim();
  if (!name) throw new ActionError("Bitte den Namen angeben.", { name: "Name fehlt." });
  if (input.role === "CLIENT") throw new ActionError("Kundenkontakte werden in der Kundenakte eingeladen.");
  const taken = await db.user.findFirst({ where: { email: { equals: email, mode: "insensitive" } }, select: { id: true } });
  if (taken) throw new ActionError(`Mit der Adresse ${email} besteht bereits ein Konto.`, { email: "Adresse ist schon vergeben." });
  if (input.orderId) {
    const order = await db.order.findUnique({ where: { id: input.orderId }, select: { id: true } });
    if (!order) throw new ActionError("Der Auftrag wurde nicht gefunden.", { orderId: "Bitte einen Auftrag wählen." });
  }

  const token = newToken();
  const now = new Date();
  const { invitation, testMode } = await db.$transaction(async (tx) => {
    const { expiresAt } = await expiry(tx, now);
    await tx.invitation.updateMany({ where: { email, contactId: null, acceptedAt: null, revokedAt: null }, data: { revokedAt: now } });
    const created = await tx.invitation.create({
      data: { email, name, role: input.role, orderId: input.orderId ?? null, tokenHash: hashToken(token), expiresAt, invitedById },
    });
    const mail = await queueMail(
      {
        to: email,
        toName: name,
        templateKey: "invitation.staff",
        subject: STAFF_SUBJECT,
        body: STAFF_BODY,
        vars: { name, rolle: ROLE_LABELS[input.role], eingeladen_von: actor.label, link: `${APP_URL()}/einladung/${token}`, gueltig_bis: formatInstant(expiresAt), email },
        relatedType: "Invitation",
        relatedId: created.id,
        orderId: input.orderId ?? null,
        createdById: invitedById,
      },
      tx,
    );
    await audit({ actorUserId: invitedById, actorLabel: actor.label, action: "invitation.sent", entityType: "Invitation", entityId: created.id, summary: `Einladung an ${name} (${email}) als ${ROLE_LABELS[input.role]}`, after: { email, role: input.role, expiresAt }, orderId: input.orderId ?? null }, tx);
    return { invitation: created, testMode: mail.mode !== "LIVE" };
  });
  return { invitation, token, testMode };
}

/** Sendet eine Einladung erneut: Es entsteht ein neuer Link mit neuer Frist, der alte gilt nicht mehr. */
export async function resendInvitation(input: { invitationId: string; companyId?: string | null }, actor: InvitationActor) {
  const invitation = await db.invitation.findUnique({ where: { id: input.invitationId } });
  if (!invitation) throw new ActionError("Die Einladung wurde nicht gefunden.");
  if (invitation.acceptedAt) throw new ActionError("Diese Einladung wurde bereits angenommen.");
  if (invitation.contactId) {
    const contact = await db.contact.findUnique({ where: { id: invitation.contactId }, select: { id: true, companyId: true } });
    if (!contact || (input.companyId && contact.companyId !== input.companyId)) throw new ActionError("Die Einladung gehört nicht zu diesem Kunden.");
    return inviteContact({ companyId: contact.companyId, contactId: contact.id }, actor);
  }
  if (input.companyId) throw new ActionError("Die Einladung gehört nicht zu diesem Kunden.");
  return inviteUser({ email: invitation.email, name: invitation.name ?? invitation.email, role: invitation.role as RoleKey, orderId: invitation.orderId }, actor);
}

/** Zieht eine offene Einladung zurück. Der Link ist danach wertlos. */
export async function revokeInvitation(input: { invitationId: string; companyId?: string | null }, actor: InvitationActor) {
  const invitation = await db.invitation.findUnique({ where: { id: input.invitationId } });
  if (!invitation) throw new ActionError("Die Einladung wurde nicht gefunden.");
  let companyId: string | null = null;
  if (invitation.contactId) {
    const contact = await db.contact.findUnique({ where: { id: invitation.contactId }, select: { companyId: true } });
    companyId = contact?.companyId ?? null;
  }
  if (input.companyId && companyId !== input.companyId) throw new ActionError("Die Einladung gehört nicht zu diesem Kunden.");
  if (invitation.acceptedAt) throw new ActionError("Diese Einladung wurde bereits angenommen. Sperren Sie stattdessen den Zugang.");
  if (invitation.revokedAt) return invitation;
  const now = new Date();
  const changed = await db.invitation.updateMany({ where: { id: invitation.id, acceptedAt: null, revokedAt: null }, data: { revokedAt: now } });
  if (changed.count === 0) throw new ActionError("Diese Einladung wurde gerade angenommen. Sperren Sie stattdessen den Zugang.");
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "invitation.revoked", entityType: "Invitation", entityId: invitation.id, summary: `Einladung an ${invitation.name ?? invitation.email} widerrufen`, companyId });
  if (companyId) await logActivity({ type: "SYSTEM", title: `Einladung an ${invitation.name ?? invitation.email} widerrufen`, companyId, authorUserId: actor.userId, authorLabel: actor.label });
  return { ...invitation, revokedAt: now };
}

export type InvitationLookup =
  | { state: "INVALID" }
  | {
      state: InvitationState;
      email: string;
      name: string | null;
      role: RoleKey;
      expiresAt: Date;
      companyName: string | null;
      /** Für dieselbe Person gibt es eine neuere, noch offene Einladung. */
      replaced: boolean;
      /** Die Person hat inzwischen ein nutzbares Konto (zum Beispiel über eine neuere Einladung). */
      accountActive: boolean;
      /** Zu dieser abgelaufenen Einladung wurde bereits um eine neue gebeten. */
      renewalRequested: boolean;
    };

const renewalKey = (invitationId: string) => `einladung-erneuern:${invitationId}`;

/** Schlägt eine Einladung über das Kennzeichen aus dem Link nach. */
export async function lookupInvitation(token: string, now: Date = new Date()): Promise<InvitationLookup> {
  if (!token || token.length < 20 || token.length > 200) return { state: "INVALID" };
  const invitation = await db.invitation.findUnique({ where: { tokenHash: hashToken(token) } });
  if (!invitation) return { state: "INVALID" };
  let companyName: string | null = null;
  let accountActive = false;
  let state = invitationState(invitation, now);
  if (invitation.contactId) {
    const contact = await db.contact.findUnique({
      where: { id: invitation.contactId },
      select: { archivedAt: true, user: { select: { active: true } }, company: { select: { name: true, archivedAt: true } } },
    });
    if (!contact) return { state: "INVALID" };
    companyName = contact.company.name;
    accountActive = !!contact.user?.active && !contact.archivedAt;
    // Ein archivierter Kontakt bekommt keinen Zugang mehr, auch wenn die Einladung noch liefe.
    if (contact.archivedAt && state === "PENDING") state = "REVOKED";
  } else {
    const user = await db.user.findFirst({ where: { email: { equals: invitation.email, mode: "insensitive" } }, select: { active: true } });
    accountActive = !!user?.active;
  }
  const open = state === "REVOKED" || state === "EXPIRED"
    ? await db.invitation.findFirst({
        where: {
          id: { not: invitation.id },
          acceptedAt: null,
          revokedAt: null,
          expiresAt: { gt: now },
          ...(invitation.contactId ? { contactId: invitation.contactId } : { contactId: null, email: invitation.email }),
        },
        select: { id: true },
      })
    : null;
  const requested = state === "EXPIRED" ? await db.notification.findFirst({ where: { groupKey: renewalKey(invitation.id) }, select: { id: true } }) : null;
  return {
    state,
    email: invitation.email,
    name: invitation.name,
    role: invitation.role as RoleKey,
    expiresAt: invitation.expiresAt,
    companyName,
    replaced: !!open,
    accountActive,
    renewalRequested: !!requested,
  };
}

/**
 * Bittet um eine neue Einladung, wenn die alte abgelaufen ist. Die Person, die eingeladen hat,
 * (und die Kundenbetreuung) erfährt es im Eingang; ein neuer Link entsteht erst, wenn dort
 * jemand bewusst neu einlädt. Je Einladung wirkt die Bitte genau einmal.
 */
export async function requestInvitationRenewal(token: string, now: Date = new Date()): Promise<{ requested: boolean }> {
  if (!token || token.length < 20 || token.length > 200) throw new ActionError("Diese Einladung ist nicht gültig.");
  const invitation = await db.invitation.findUnique({ where: { tokenHash: hashToken(token) } });
  if (!invitation) throw new ActionError("Diese Einladung ist nicht gültig.");
  const state = invitationState(invitation, now);
  if (state === "PENDING") throw new ActionError("Diese Einladung gilt noch. Sie können Ihr Passwort jetzt festlegen.");
  if (state === "ACCEPTED") throw new ActionError("Diese Einladung wurde bereits verwendet. Bitte melden Sie sich an.");
  if (state === "REVOKED") throw new ActionError("Diese Einladung wurde zurückgezogen. Bitte wenden Sie sich an Ihre Ansprechperson in der Agentur.");

  const name = invitation.name?.trim() || invitation.email;
  const groupKey = renewalKey(invitation.id);
  return db.$transaction(async (tx) => {
    // Sperre auf der Einladung: zwei gleichzeitige Bitten melden sich nur einmal.
    await tx.$queryRaw`SELECT id FROM "Invitation" WHERE id = ${invitation.id} FOR UPDATE`;
    const already = await tx.notification.findFirst({ where: { groupKey }, select: { id: true } });
    if (already) return { requested: false };

    let companyId: string | null = null;
    let link: string | undefined;
    const recipients: (string | null)[] = [invitation.invitedById];
    if (invitation.contactId) {
      const contact = await tx.contact.findUnique({
        where: { id: invitation.contactId },
        select: { id: true, archivedAt: true, user: { select: { active: true } }, company: { select: { id: true, name: true, archivedAt: true, accountManagerId: true } } },
      });
      if (!contact || contact.archivedAt || contact.company.archivedAt) throw new ActionError("Diese Einladung wurde zurückgezogen. Bitte wenden Sie sich an Ihre Ansprechperson in der Agentur.");
      if (contact.user?.active) throw new ActionError("Ihr Zugang besteht bereits. Bitte melden Sie sich an.");
      companyId = contact.company.id;
      link = `/kunden/${contact.company.id}/kontakte#kontakt-${contact.id}`;
      recipients.push(contact.company.accountManagerId);
    }
    const active = await tx.user.findMany({ where: { id: { in: recipients.filter((id): id is string => !!id) }, active: true }, select: { id: true } });
    await notifyMany(
      active.map((u) => u.id),
      { type: "SYSTEM", title: `${name} bittet um eine neue Einladung`, body: `Die Einladung an ${invitation.email} ist am ${formatInstant(invitation.expiresAt)} abgelaufen.`, link, groupKey },
      tx,
    );
    if (companyId) {
      await logActivity({ type: "SYSTEM", title: `${name} bittet um eine neue Einladung ins Kundenportal`, body: `Die Einladung an ${invitation.email} ist abgelaufen.`, companyId, authorContactId: invitation.contactId, authorLabel: name }, tx);
    }
    await audit({ actorContactId: invitation.contactId, actorLabel: name, action: "invitation.renewal_requested", entityType: "Invitation", entityId: invitation.id, summary: `${name} bittet um eine neue Einladung`, companyId }, tx);
    return { requested: active.length > 0 };
  });
}

/**
 * Nimmt eine Einladung an: Die eingeladene Person setzt ihr Passwort, das Konto entsteht
 * (oder ein gesperrtes wird mit neuem Passwort wieder geöffnet). Jede Einladung lässt sich
 * genau einmal annehmen – ein zweiter Versuch mit demselben Link schlägt fehl.
 */
export async function acceptInvitation(input: { token: string; password: string }, now: Date = new Date()) {
  const password = input.password;
  if (password.length < MIN_PASSWORD_LENGTH) throw new ActionError(`Das Passwort braucht mindestens ${MIN_PASSWORD_LENGTH} Zeichen.`, { password: `Mindestens ${MIN_PASSWORD_LENGTH} Zeichen.` });
  if (password.length > MAX_PASSWORD_LENGTH) throw new ActionError(`Das Passwort darf höchstens ${MAX_PASSWORD_LENGTH} Zeichen lang sein.`, { password: `Höchstens ${MAX_PASSWORD_LENGTH} Zeichen.` });

  return db.$transaction(
    async (tx) => {
      const invitation = await tx.invitation.findUnique({ where: { tokenHash: hashToken(input.token) } });
      if (!invitation) throw new ActionError("Diese Einladung ist nicht gültig. Bitte öffnen Sie den Link aus der E-Mail noch einmal vollständig.");
      const state = invitationState(invitation, now);
      if (state === "ACCEPTED") throw new ActionError("Diese Einladung wurde bereits verwendet. Bitte melden Sie sich mit Ihrer E-Mail-Adresse und Ihrem Passwort an.");
      if (state === "REVOKED") throw new ActionError("Diese Einladung wurde zurückgezogen. Bitte wenden Sie sich an Ihre Ansprechperson in der Agentur.");
      if (state === "EXPIRED") throw new ActionError("Diese Einladung ist abgelaufen. Bitte bitten Sie Ihre Ansprechperson in der Agentur um eine neue.");

      // Annahme beanspruchen: Nur wer die Einladung als Erster von „offen“ auf „angenommen“ setzt, fährt fort.
      const claimed = await tx.invitation.updateMany({ where: { id: invitation.id, acceptedAt: null, revokedAt: null, expiresAt: { gt: now } }, data: { acceptedAt: now } });
      if (claimed.count === 0) throw new ActionError("Diese Einladung wurde bereits verwendet. Bitte melden Sie sich mit Ihrer E-Mail-Adresse und Ihrem Passwort an.");

      const email = invitation.email.toLowerCase();
      if (invitation.contactId) {
        const contact = await tx.contact.findUnique({ where: { id: invitation.contactId }, include: { user: { select: { id: true } } } });
        if (!contact || contact.archivedAt) throw new ActionError("Diese Einladung wurde zurückgezogen. Bitte wenden Sie sich an Ihre Ansprechperson in der Agentur.");
        const name = `${contact.firstName} ${contact.lastName}`.trim();
        const other = await tx.user.findFirst({ where: { email: { equals: email, mode: "insensitive" }, ...(contact.user ? { id: { not: contact.user.id } } : {}) }, select: { id: true } });
        if (other) throw new ActionError("Mit dieser E-Mail-Adresse besteht bereits ein anderes Konto. Bitte wenden Sie sich an Ihre Ansprechperson in der Agentur.");
        let userId: string;
        if (contact.user) {
          await tx.user.update({ where: { id: contact.user.id }, data: { email, name, active: true, emailVerified: true } });
          await setUserPassword(contact.user.id, password, tx);
          userId = contact.user.id;
        } else {
          userId = (await createUserWithPassword({ name, email, password, role: "CLIENT", contactId: contact.id }, tx)).id;
        }
        await logActivity({ type: "SYSTEM", title: `${name} hat den Zugang zum Kundenportal eingerichtet`, companyId: contact.companyId, authorContactId: contact.id, authorLabel: name }, tx);
        await audit({ actorContactId: contact.id, actorLabel: name, action: "invitation.accepted", entityType: "Invitation", entityId: invitation.id, summary: `${name} hat die Einladung ins Kundenportal angenommen`, companyId: contact.companyId }, tx);
        await tellInviter(tx, invitation.invitedById, { title: `${name} hat den Zugang zum Kundenportal eingerichtet`, link: `/kunden/${contact.companyId}/kontakte#kontakt-${contact.id}` });
        return { userId, email, role: "CLIENT" as RoleKey, name };
      }

      const other = await tx.user.findFirst({ where: { email: { equals: email, mode: "insensitive" } }, select: { id: true } });
      if (other) throw new ActionError("Mit dieser E-Mail-Adresse besteht bereits ein Konto. Bitte melden Sie sich an.");
      const role = invitation.role as RoleKey;
      const name = invitation.name?.trim() || email;
      const user = await createUserWithPassword({ name, email, password, role }, tx);
      if (invitation.orderId) await addOrderMember(tx, invitation.orderId, user.id);
      await audit({ actorUserId: user.id, actorLabel: name, action: "invitation.accepted", entityType: "Invitation", entityId: invitation.id, summary: `${name} hat die Einladung als ${ROLE_LABELS[role]} angenommen`, orderId: invitation.orderId }, tx);
      await tellInviter(tx, invitation.invitedById, { title: `${name} hat die Einladung angenommen (${ROLE_LABELS[role]})` });
      return { userId: user.id, email, role, name };
    },
    { timeout: 15000 },
  );
}

/** Meldet der einladenden Person im Eingang, dass die Einladung angenommen wurde – sofern es sie noch gibt. */
async function tellInviter(tx: Tx, userId: string, input: { title: string; link?: string }) {
  const inviter = await tx.user.findFirst({ where: { id: userId, active: true }, select: { id: true } });
  if (inviter) await notify({ userId: inviter.id, type: "SYSTEM", ...input }, tx);
}

async function addOrderMember(tx: Tx, orderId: string, userId: string) {
  const order = await tx.order.findUnique({ where: { id: orderId }, select: { id: true } });
  if (!order) return;
  await tx.orderMember.upsert({ where: { orderId_userId: { orderId, userId } }, create: { orderId, userId }, update: {} });
}

/**
 * Sperrt den Portalzugang eines Kontakts oder gibt ihn wieder frei. Sperren beendet alle
 * laufenden Sitzungen sofort; Daten, Freigaben und Nachrichten des Kontakts bleiben erhalten.
 */
export async function setPortalAccess(input: { companyId: string; contactId: string; active: boolean }, actor: InvitationActor) {
  const contact = await db.contact.findFirst({ where: { id: input.contactId, companyId: input.companyId }, include: { user: { select: { id: true, active: true, email: true } } } });
  if (!contact) throw new ActionError("Der Ansprechpartner wurde nicht gefunden.");
  const name = `${contact.firstName} ${contact.lastName}`.trim();
  if (!contact.user) throw new ActionError(`${name} hat noch keinen Zugang zum Kundenportal.`);
  if (contact.user.active === input.active) return contact;
  if (input.active) {
    if (contact.archivedAt) throw new ActionError(`${name} ist archiviert. Stellen Sie den Kontakt zuerst wieder her.`);
    if (contact.user.email.toLowerCase() !== (contact.email ?? "").toLowerCase()) {
      throw new ActionError(`Die E-Mail-Adresse von ${name} wurde seit der Sperrung geändert. Laden Sie den Kontakt neu ein – die Anmeldung läuft dann über die neue Adresse.`);
    }
  }
  const userId = contact.user.id;
  await db.$transaction(async (tx) => {
    await tx.user.update({ where: { id: userId }, data: { active: input.active } });
    if (!input.active) {
      await tx.session.deleteMany({ where: { userId } });
      await tx.invitation.updateMany({ where: { contactId: contact.id, acceptedAt: null, revokedAt: null }, data: { revokedAt: new Date() } });
    }
    await logActivity({ type: "SYSTEM", title: input.active ? `Portalzugang von ${name} wieder freigegeben` : `Portalzugang von ${name} gesperrt`, companyId: contact.companyId, authorUserId: actor.userId, authorLabel: actor.label }, tx);
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: input.active ? "portal_access.unlocked" : "portal_access.locked", entityType: "Contact", entityId: contact.id, summary: input.active ? `Portalzugang von ${name} wieder freigegeben` : `Portalzugang von ${name} gesperrt`, before: { active: !input.active }, after: { active: input.active }, companyId: contact.companyId }, tx);
  });
  return contact;
}
