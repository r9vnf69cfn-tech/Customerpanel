import "server-only";
import { audit } from "@/lib/audit";
import { auth } from "@/lib/auth";
import { db, type Db, type Tx } from "@/lib/db";
import { ActionError, ConflictError } from "@/lib/errors";
import { hasPermission, PERMISSIONS, ROLE_LABELS, ROLE_PERMISSIONS, type Permission, type RoleKey } from "@/lib/permissions";
import { notify, parseInboxPrefs, type InboxPrefs } from "@/server/notify";

export interface NewUserInput {
  name: string;
  email: string;
  password: string;
  role: RoleKey;
  title?: string | null;
  contactId?: string | null;
  weeklyMinutes?: number;
  costRateCents?: number | null;
  extraPermissions?: string[];
}

/** Legt ein Benutzerkonto mit Passwort an (Einladung, Benutzerverwaltung, Demodaten). */
export async function createUserWithPassword(input: NewUserInput, client: Db = db) {
  const ctx = await auth.$context;
  const email = input.email.trim().toLowerCase();
  if (input.password.length < 10) throw new Error("Das Passwort braucht mindestens 10 Zeichen.");
  const hash = await ctx.password.hash(input.password);
  const user = await client.user.create({
    data: {
      name: input.name.trim(),
      email,
      emailVerified: true,
      role: input.role,
      title: input.title ?? null,
      contactId: input.contactId ?? null,
      weeklyMinutes: input.weeklyMinutes ?? 2400,
      costRateCents: input.costRateCents ?? null,
      extraPermissions: input.extraPermissions ?? [],
    },
  });
  await client.account.create({
    data: { userId: user.id, providerId: "credential", accountId: user.id, password: hash },
  });
  return user;
}

/** Setzt ein neues Passwort und beendet alle bestehenden Sitzungen des Benutzers. */
export async function setUserPassword(userId: string, password: string, client: Db = db): Promise<void> {
  const ctx = await auth.$context;
  if (password.length < 10) throw new Error("Das Passwort braucht mindestens 10 Zeichen.");
  const hash = await ctx.password.hash(password);
  const account = await client.account.findFirst({ where: { userId, providerId: "credential" } });
  if (account) await client.account.update({ where: { id: account.id }, data: { password: hash } });
  else await client.account.create({ data: { userId, providerId: "credential", accountId: userId, password: hash } });
  await client.session.deleteMany({ where: { userId } });
}

// ───────────────────────── Benutzerverwaltung ─────────────────────────
//
// Rollen, gezielte Zusatz- und Entzugsrechte, Sperren und die Freischaltung von Freelancern.
// Jede Änderung steht mit Person, Zeitpunkt und vorherigem Wert im Protokoll (entityType "User").

export interface UserActor {
  userId: string;
  label: string;
}

/** Rollen interner Konten. Kundenkontakte entstehen über die Kundenakte, nicht hier. */
export const INTERNAL_ROLES: RoleKey[] = ["OWNER", "PROJECT_LEAD", "STAFF", "ACCOUNTING", "FREELANCER"];

/** Rechte, die einem Freelancer zusätzlich gegeben werden können – nichts, was über seine Aufträge hinausreicht. */
export const FREELANCER_EXTRAS: Permission[] = ["tasks.manage", "approvals.manage", "support.manage"];

const OPEN_TASKS = ["TODO", "DOING", "REVIEW"] as const;

interface ManagedUser {
  id: string;
  name: string;
  email: string;
  role: string;
  active: boolean;
  extraPermissions: string[];
  deniedPermissions: string[];
  twoFactorEnabled: boolean | null;
}

/** Sperrt alle internen Konten für die Dauer der Transaktion, damit die Schutzregeln verlässlich zählen. */
async function lockInternalUsers(tx: Tx): Promise<ManagedUser[]> {
  await tx.$queryRaw`SELECT "id" FROM "User" WHERE "role" <> 'CLIENT' FOR UPDATE`;
  return tx.user.findMany({
    where: { role: { not: "CLIENT" } },
    select: { id: true, name: true, email: true, role: true, active: true, extraPermissions: true, deniedPermissions: true, twoFactorEnabled: true },
  });
}

function managed(users: ManagedUser[], userId: string): ManagedUser {
  const user = users.find((u) => u.id === userId);
  if (!user) throw new ActionError("Das Benutzerkonto wurde nicht gefunden.");
  return user;
}

/** Nach jeder Änderung muss die Agentur verwaltbar bleiben: ein aktiver Inhaber und jemand, der Benutzer verwalten darf. */
function assertAgencyStaysManageable(users: ManagedUser[]): void {
  const active = users.filter((u) => u.active);
  if (!active.some((u) => u.role === "OWNER")) {
    throw new ActionError("Das ist die letzte aktive Person mit der Rolle Inhaber. Geben Sie die Rolle zuerst einer weiteren Person.");
  }
  if (!active.some((u) => hasPermission({ role: u.role as RoleKey, extraPermissions: u.extraPermissions, deniedPermissions: u.deniedPermissions }, "settings.users"))) {
    throw new ActionError("Danach könnte niemand mehr Benutzer und Rollen verwalten. Mindestens eine aktive Person braucht dieses Recht.");
  }
}

const sameList = (a: string[], b: string[]) => a.length === b.length && [...a].sort().join("|") === [...b].sort().join("|");

/** Ändert die Rolle. Zusatz- und Entzugsrechte, die zur neuen Rolle nicht mehr passen, entfallen. */
export async function changeUserRole(input: { userId: string; role: RoleKey; expectedRole?: RoleKey | null }, actor: UserActor): Promise<{ changed: boolean }> {
  if (!INTERNAL_ROLES.includes(input.role)) throw new ActionError("Diese Rolle kann hier nicht vergeben werden.");
  return db.$transaction(async (tx) => {
    const users = await lockInternalUsers(tx);
    const user = managed(users, input.userId);
    if (input.expectedRole && user.role !== input.expectedRole) throw new ConflictError("Die Rolle wurde inzwischen von jemand anderem geändert. Bitte laden Sie die Seite neu.");
    if (user.role === input.role) return { changed: false };
    const byRole = ROLE_PERMISSIONS[input.role] as readonly string[];
    const grantable = input.role === "FREELANCER" ? (FREELANCER_EXTRAS as string[]) : Object.keys(PERMISSIONS);
    const extra = user.extraPermissions.filter((p) => !byRole.includes(p) && grantable.includes(p));
    const denied = user.deniedPermissions.filter((p) => byRole.includes(p));
    assertAgencyStaysManageable(users.map((u) => (u.id === user.id ? { ...u, role: input.role, extraPermissions: extra, deniedPermissions: denied } : u)));
    await tx.user.update({ where: { id: user.id }, data: { role: input.role, extraPermissions: extra, deniedPermissions: denied } });
    const before: Record<string, unknown> = { role: user.role };
    const after: Record<string, unknown> = { role: input.role };
    if (!sameList(extra, user.extraPermissions)) {
      before.extraPermissions = user.extraPermissions;
      after.extraPermissions = extra;
    }
    if (!sameList(denied, user.deniedPermissions)) {
      before.deniedPermissions = user.deniedPermissions;
      after.deniedPermissions = denied;
    }
    await audit(
      { actorUserId: actor.userId, actorLabel: actor.label, action: "user.role_changed", entityType: "User", entityId: user.id, summary: `Rolle von ${user.name} geändert: ${ROLE_LABELS[user.role as RoleKey]} → ${ROLE_LABELS[input.role]}`, before, after },
      tx,
    );
    if (user.id !== actor.userId) {
      await notify({ userId: user.id, type: "SYSTEM", title: `Ihre Rolle wurde geändert: ${ROLE_LABELS[input.role]}`, body: `Geändert von ${actor.label}.`, link: "/einstellungen/konto" }, tx);
    }
    return { changed: true };
  });
}

/**
 * Setzt gezielte Zusatzrechte (über die Rolle hinaus) und Entzugsrechte (trotz Rolle nicht erlaubt).
 * Angaben, die zur Rolle nichts ändern würden, werden nicht gespeichert.
 */
export async function setUserPermissions(input: { userId: string; extra: string[]; denied: string[]; note?: string | null }, actor: UserActor): Promise<{ changed: boolean }> {
  const known = Object.keys(PERMISSIONS);
  if ([...input.extra, ...input.denied].some((key) => !known.includes(key))) throw new ActionError("Mindestens eines der Rechte ist nicht bekannt. Bitte laden Sie die Seite neu.");
  return db.$transaction(async (tx) => {
    const users = await lockInternalUsers(tx);
    const user = managed(users, input.userId);
    const role = user.role as RoleKey;
    const byRole = ROLE_PERMISSIONS[role] as readonly string[];
    const extra = known.filter((p) => input.extra.includes(p) && !byRole.includes(p));
    const denied = known.filter((p) => input.denied.includes(p) && byRole.includes(p));
    if (role === "FREELANCER") {
      const blocked = extra.find((p) => !(FREELANCER_EXTRAS as string[]).includes(p));
      if (blocked) throw new ActionError(`„${PERMISSIONS[blocked as Permission].label}“ kann einem Freelancer nicht gegeben werden. Freelancer sehen nur freigeschaltete Aufträge und keine Finanzzahlen.`);
    }
    if (sameList(extra, user.extraPermissions) && sameList(denied, user.deniedPermissions)) return { changed: false };
    assertAgencyStaysManageable(users.map((u) => (u.id === user.id ? { ...u, extraPermissions: extra, deniedPermissions: denied } : u)));
    await tx.user.update({ where: { id: user.id }, data: { extraPermissions: extra, deniedPermissions: denied } });
    const note = input.note?.trim() || null;
    await audit(
      {
        actorUserId: actor.userId,
        actorLabel: actor.label,
        action: "user.permissions_changed",
        entityType: "User",
        entityId: user.id,
        summary: `Rechte von ${user.name} angepasst`,
        before: { extraPermissions: user.extraPermissions, deniedPermissions: user.deniedPermissions },
        after: { extraPermissions: extra, deniedPermissions: denied, ...(note ? { note } : {}) },
      },
      tx,
    );
    if (user.id !== actor.userId) await notify({ userId: user.id, type: "SYSTEM", title: "Ihre Rechte wurden angepasst", body: `Geändert von ${actor.label}.`, link: "/einstellungen/konto" }, tx);
    return { changed: true };
  });
}

export interface UserProfileInput {
  userId: string;
  name: string;
  title: string | null;
  phone: string | null;
  weeklyMinutes: number;
  /** Interner Kostensatz je Stunde; undefined = unverändert (ohne Recht auf die Kalkulation). */
  costRateCents?: number | null;
}

/** Stammdaten eines internen Kontos: Name, Funktion, Telefon, Wochenstunden (Grundlage der Auslastung). */
export async function updateUserProfile(input: UserProfileInput, actor: UserActor): Promise<{ changed: boolean }> {
  const name = input.name.trim();
  if (!name) throw new ActionError("Bitte einen Namen angeben.", { name: "Bitte einen Namen angeben." });
  if (!Number.isInteger(input.weeklyMinutes) || input.weeklyMinutes < 0 || input.weeklyMinutes > 60 * 60) {
    throw new ActionError("Die Wochenstunden liegen zwischen 0 und 60.", { weeklyHours: "Bitte einen Wert zwischen 0 und 60 Stunden angeben." });
  }
  return db.$transaction(async (tx) => {
    const user = await tx.user.findUnique({ where: { id: input.userId } });
    if (!user || user.role === "CLIENT") throw new ActionError("Das Benutzerkonto wurde nicht gefunden.");
    const next: Record<string, unknown> = { name, title: input.title?.trim() || null, phone: input.phone?.trim() || null, weeklyMinutes: input.weeklyMinutes };
    if (input.costRateCents !== undefined) next.costRateCents = input.costRateCents;
    const before: Record<string, unknown> = {};
    const after: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(next)) {
      const old = (user as unknown as Record<string, unknown>)[key] ?? null;
      if (old !== value) {
        before[key] = old;
        after[key] = value;
      }
    }
    if (Object.keys(after).length === 0) return { changed: false };
    await tx.user.update({ where: { id: user.id }, data: after });
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "user.profile_updated", entityType: "User", entityId: user.id, summary: `Angaben zu ${name} geändert`, before, after }, tx);
    return { changed: true };
  });
}

/** Sperrt ein Konto: Die Person kann sich nicht mehr anmelden, laufende Sitzungen enden sofort. */
export async function deactivateUser(input: { userId: string }, actor: UserActor): Promise<{ changed: boolean }> {
  if (input.userId === actor.userId) throw new ActionError("Das eigene Konto lässt sich nicht deaktivieren. Bitten Sie eine andere Person mit diesem Recht darum.");
  return db.$transaction(async (tx) => {
    const users = await lockInternalUsers(tx);
    const user = managed(users, input.userId);
    if (!user.active) return { changed: false };
    assertAgencyStaysManageable(users.map((u) => (u.id === user.id ? { ...u, active: false } : u)));
    await tx.user.update({ where: { id: user.id }, data: { active: false } });
    await tx.session.deleteMany({ where: { userId: user.id } });
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "user.deactivated", entityType: "User", entityId: user.id, summary: `Konto von ${user.name} deaktiviert`, before: { active: true }, after: { active: false } }, tx);
    return { changed: true };
  });
}

export async function reactivateUser(input: { userId: string }, actor: UserActor): Promise<{ changed: boolean }> {
  return db.$transaction(async (tx) => {
    const users = await lockInternalUsers(tx);
    const user = managed(users, input.userId);
    if (user.active) return { changed: false };
    await tx.user.update({ where: { id: user.id }, data: { active: true } });
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "user.reactivated", entityType: "User", entityId: user.id, summary: `Konto von ${user.name} wieder aktiviert`, before: { active: false }, after: { active: true } }, tx);
    return { changed: true };
  });
}

/**
 * Setzt die Anmeldung in zwei Schritten eines anderen Kontos zurück (verlorenes Gerät, keine
 * Wiederherstellungscodes). Alle Sitzungen enden; die Person richtet den zweiten Schritt neu ein.
 */
export async function resetUserTwoFactor(input: { userId: string }, actor: UserActor): Promise<{ changed: boolean }> {
  if (input.userId === actor.userId) throw new ActionError("Für das eigene Konto schalten Sie den zweiten Schritt unter „Mein Konto“ mit Ihrem Passwort ab.");
  return db.$transaction(async (tx) => {
    const users = await lockInternalUsers(tx);
    const user = managed(users, input.userId);
    const rows = await tx.twoFactor.deleteMany({ where: { userId: user.id } });
    if (!user.twoFactorEnabled && rows.count === 0) return { changed: false };
    await tx.user.update({ where: { id: user.id }, data: { twoFactorEnabled: false } });
    await tx.session.deleteMany({ where: { userId: user.id } });
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "user.two_factor_reset", entityType: "User", entityId: user.id, summary: `Anmeldung in zwei Schritten für ${user.name} zurückgesetzt`, before: { twoFactorEnabled: true }, after: { twoFactorEnabled: false } }, tx);
    return { changed: true };
  });
}

/**
 * Schaltet einen Freelancer für einen Auftrag frei. Mit `exclusive` gilt die Freischaltung für
 * genau diesen einen Auftrag: Alle anderen Freischaltungen enden.
 */
export async function grantFreelancerOrder(input: { userId: string; orderId: string; exclusive: boolean }, actor: UserActor): Promise<{ removed: number }> {
  return db.$transaction(async (tx) => {
    const user = await tx.user.findUnique({ where: { id: input.userId } });
    if (!user || user.role !== "FREELANCER") throw new ActionError("Nur Freelancer werden für einzelne Aufträge freigeschaltet. Alle anderen Rollen arbeiten über das Team eines Auftrags.");
    const order = await tx.order.findUnique({ where: { id: input.orderId }, select: { id: true, number: true, title: true, companyId: true } });
    if (!order) throw new ActionError("Der Auftrag wurde nicht gefunden.", { orderId: "Bitte einen Auftrag wählen." });
    const others = await tx.orderMember.findMany({ where: { userId: user.id, orderId: { not: order.id } }, select: { orderId: true, order: { select: { number: true } } } });
    let removed = 0;
    if (input.exclusive && others.length) {
      const open = await tx.task.count({ where: { assigneeId: user.id, orderId: { in: others.map((o) => o.orderId) }, status: { in: [...OPEN_TASKS] } } });
      if (open > 0) {
        throw new ActionError(
          `${user.name} hat in ${others.length === 1 ? `Auftrag ${others[0].order.number}` : "den bisherigen Aufträgen"} noch ${open} offene ${open === 1 ? "Aufgabe" : "Aufgaben"}. Ordnen Sie diese zuerst neu zu oder lassen Sie die bisherige Freischaltung bestehen.`,
        );
      }
      removed = (await tx.orderMember.deleteMany({ where: { userId: user.id, orderId: { not: order.id } } })).count;
    }
    const existing = await tx.orderMember.findUnique({ where: { orderId_userId: { orderId: order.id, userId: user.id } } });
    if (!existing) await tx.orderMember.create({ data: { orderId: order.id, userId: user.id, role: "Freelancer" } });
    if (existing && removed === 0) return { removed };
    await audit(
      {
        actorUserId: actor.userId,
        actorLabel: actor.label,
        action: "user.order_access_granted",
        entityType: "User",
        entityId: user.id,
        summary: `${user.name} für Auftrag ${order.number} freigeschaltet${removed ? ` – ${removed} andere ${removed === 1 ? "Freischaltung" : "Freischaltungen"} beendet` : ""}`,
        orderId: order.id,
        companyId: order.companyId,
        before: removed ? { orders: others.map((o) => o.order.number) } : undefined,
        after: { order: order.number },
      },
      tx,
    );
    return { removed };
  });
}

/** Beendet die Freischaltung eines Freelancers für einen Auftrag. */
export async function revokeFreelancerOrder(input: { userId: string; orderId: string }, actor: UserActor): Promise<{ changed: boolean }> {
  return db.$transaction(async (tx) => {
    const member = await tx.orderMember.findUnique({
      where: { orderId_userId: { orderId: input.orderId, userId: input.userId } },
      include: { user: { select: { name: true, role: true } }, order: { select: { number: true, companyId: true, leadUserId: true } } },
    });
    if (!member) return { changed: false };
    if (member.user.role !== "FREELANCER") throw new ActionError("Mitglieder anderer Rollen verwalten Sie im Reiter „Team“ des Auftrags.");
    const open = await tx.task.count({ where: { assigneeId: input.userId, orderId: input.orderId, status: { in: [...OPEN_TASKS] } } });
    if (open > 0) throw new ActionError(`${member.user.name} hat in Auftrag ${member.order.number} noch ${open} offene ${open === 1 ? "Aufgabe" : "Aufgaben"}. Bitte zuerst neu zuordnen.`);
    await tx.orderMember.delete({ where: { id: member.id } });
    await audit(
      { actorUserId: actor.userId, actorLabel: actor.label, action: "user.order_access_revoked", entityType: "User", entityId: input.userId, summary: `Freischaltung von ${member.user.name} für Auftrag ${member.order.number} beendet`, orderId: input.orderId, companyId: member.order.companyId, before: { order: member.order.number } },
      tx,
    );
    return { changed: true };
  });
}

// ───────────────────────── Eigenes Konto ─────────────────────────

/** Name und Telefonnummer des eigenen Kontos. Rolle, Funktion und Wochenstunden vergibt die Benutzerverwaltung. */
export async function updateOwnProfile(input: { userId: string; name: string; phone: string | null }): Promise<{ changed: boolean }> {
  const name = input.name.trim();
  if (!name) throw new ActionError("Bitte einen Namen angeben.", { name: "Bitte einen Namen angeben." });
  if (name.length > 80) throw new ActionError("Der Name ist zu lang.", { name: "Höchstens 80 Zeichen." });
  const phone = input.phone?.trim() || null;
  return db.$transaction(async (tx) => {
    const user = await tx.user.findUnique({ where: { id: input.userId } });
    if (!user) throw new ActionError("Das Benutzerkonto wurde nicht gefunden.");
    if (user.name === name && (user.phone ?? null) === phone) return { changed: false };
    await tx.user.update({ where: { id: user.id }, data: { name, phone } });
    await audit(
      { actorUserId: user.id, actorLabel: name, action: "user.profile_updated", entityType: "User", entityId: user.id, summary: `${name} hat die eigenen Angaben geändert`, before: { name: user.name, phone: user.phone ?? null }, after: { name, phone } },
      tx,
    );
    return { changed: true };
  });
}

/** Persönliche Einstellungen für den Eingang. Andere Einstellungen im selben Feld bleiben erhalten. */
export async function saveInboxPrefs(userId: string, prefs: InboxPrefs, client: Db = db): Promise<void> {
  const user = await client.user.findUnique({ where: { id: userId }, select: { notificationPrefs: true } });
  if (!user) throw new ActionError("Das Benutzerkonto wurde nicht gefunden.");
  const current = user.notificationPrefs && typeof user.notificationPrefs === "object" && !Array.isArray(user.notificationPrefs) ? (user.notificationPrefs as Record<string, unknown>) : {};
  await client.user.update({ where: { id: userId }, data: { notificationPrefs: { ...current, inbox: { ...prefs } } } });
}

export { parseInboxPrefs, type InboxPrefs };

// ───────────────────────── Sicherheit des eigenen Kontos ─────────────────────────

export type AccountEvent = "password_changed" | "two_factor_enabled" | "two_factor_disabled" | "backup_codes_renewed";

const ACCOUNT_EVENT_TEXT: Record<AccountEvent, string> = {
  password_changed: "hat das eigene Passwort geändert",
  two_factor_enabled: "hat die Anmeldung in zwei Schritten eingerichtet",
  two_factor_disabled: "hat die Anmeldung in zwei Schritten abgeschaltet",
  backup_codes_renewed: "hat neue Wiederherstellungscodes erzeugt",
};

/** Hält eine Änderung an der Anmeldung des eigenen Kontos im Protokoll fest – ohne Passwort, Geheimnis oder Codes. */
export async function recordAccountEvent(user: { id: string; name: string }, event: AccountEvent, client: Db = db): Promise<void> {
  const twoFactor = event === "two_factor_enabled" ? { before: { twoFactorEnabled: false }, after: { twoFactorEnabled: true } } : event === "two_factor_disabled" ? { before: { twoFactorEnabled: true }, after: { twoFactorEnabled: false } } : {};
  await audit({ actorUserId: user.id, actorLabel: user.name, action: `user.${event}`, entityType: "User", entityId: user.id, summary: `${user.name} ${ACCOUNT_EVENT_TEXT[event]}`, ...twoFactor }, client);
}

export interface DeviceSession {
  id: string;
  createdAt: Date;
  lastUsedAt: Date;
  expiresAt: Date;
  ipAddress: string | null;
  /** Lesbare Bezeichnung aus der Browserkennung, z. B. „Chrome unter Windows“. */
  device: string;
}

/** Macht aus der Browserkennung eine kurze Bezeichnung. Unbekanntes bleibt „Unbekanntes Gerät“. */
export function describeDevice(userAgent: string | null | undefined): string {
  const ua = userAgent ?? "";
  if (!ua) return "Unbekanntes Gerät";
  const browser = /Edg\//.test(ua) ? "Edge" : /OPR\//.test(ua) ? "Opera" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : null;
  const system = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android" : /Windows/.test(ua) ? "Windows" : /Mac OS X|Macintosh/.test(ua) ? "macOS" : /Linux/.test(ua) ? "Linux" : null;
  if (browser && system) return `${browser} unter ${system}`;
  return browser ?? system ?? "Unbekanntes Gerät";
}

/** Laufende Anmeldungen eines Kontos, die zuletzt benutzte zuerst. Das Sitzungskennzeichen wird nie herausgegeben. */
export async function listDeviceSessions(userId: string, now: Date = new Date(), client: Db = db): Promise<DeviceSession[]> {
  const rows = await client.session.findMany({ where: { userId, expiresAt: { gt: now } }, orderBy: { updatedAt: "desc" }, take: 50, select: { id: true, createdAt: true, updatedAt: true, expiresAt: true, ipAddress: true, userAgent: true } });
  return rows.map((row) => ({ id: row.id, createdAt: row.createdAt, lastUsedAt: row.updatedAt, expiresAt: row.expiresAt, ipAddress: row.ipAddress || null, device: describeDevice(row.userAgent) }));
}

/** Meldet ein Gerät ab. Es zählt nur eine Sitzung des eigenen Kontos; die gerade benutzte endet über „Abmelden“. */
export async function revokeDeviceSession(input: { userId: string; sessionId: string; currentSessionId: string | null }): Promise<{ changed: boolean }> {
  if (input.currentSessionId && input.sessionId === input.currentSessionId) throw new ActionError("Das ist das Gerät, an dem Sie gerade arbeiten. Melden Sie sich hier über das Menü oben rechts ab.");
  const removed = await db.session.deleteMany({ where: { id: input.sessionId, userId: input.userId } });
  return { changed: removed.count > 0 };
}

/** Meldet alle anderen Geräte ab; die gerade benutzte Sitzung bleibt. */
export async function revokeOtherDeviceSessions(input: { userId: string; currentSessionId: string }): Promise<{ removed: number }> {
  const removed = await db.session.deleteMany({ where: { userId: input.userId, id: { not: input.currentSessionId } } });
  return { removed: removed.count };
}
