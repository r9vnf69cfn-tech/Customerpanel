import "server-only";
import { ActionError } from "@/lib/errors";
import { cache } from "react";
import { headers } from "next/headers";
import { forbidden, redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { hasPermission, isInternal, type Permission, type RoleKey } from "@/lib/permissions";

export interface SessionUser {
  id: string;
  name: string;
  email: string;
  role: RoleKey;
  title: string | null;
  extraPermissions: string[];
  deniedPermissions: string[];
  twoFactorEnabled: boolean;
  contactId: string | null;
  companyId: string | null;
  uiPrefs: Record<string, unknown>;
  /** Gesetzt, wenn ein interner Nutzer das Portal in der Sicht eines Kontakts betrachtet. */
  previewBy?: { id: string; name: string };
}

/** Aktuell angemeldeter Benutzer oder null. Wird je Anfrage nur einmal geladen. */
export const getSessionUser = cache(async (): Promise<SessionUser | null> => {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) return null;
  const user = await db.user.findUnique({
    where: { id: session.user.id },
    include: { contact: { select: { id: true, companyId: true, archivedAt: true } } },
  });
  if (!user || !user.active) return null;
  if (user.role === "CLIENT" && (!user.contact || user.contact.archivedAt)) return null;
  touchLastSeen(user.id, user.lastSeenAt);
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role as RoleKey,
    title: user.title,
    extraPermissions: user.extraPermissions,
    deniedPermissions: user.deniedPermissions,
    twoFactorEnabled: !!user.twoFactorEnabled,
    contactId: user.contactId,
    companyId: user.contact?.companyId ?? null,
    uiPrefs: (user.uiPrefs as Record<string, unknown> | null) ?? {},
  };
});

const LAST_SEEN_STEP_MS = 10 * 60 * 1000;

/** Merkt sich, wann jemand zuletzt angemeldet gearbeitet hat – höchstens alle zehn Minuten ein Schreibzugriff. */
function touchLastSeen(userId: string, lastSeenAt: Date | null) {
  const now = new Date();
  if (lastSeenAt && now.getTime() - lastSeenAt.getTime() < LAST_SEEN_STEP_MS) return;
  const before = new Date(now.getTime() - LAST_SEEN_STEP_MS);
  // Nebenbei und ohne die Anfrage aufzuhalten; ein Fehler hier darf keine Seite verhindern.
  void db.user
    .updateMany({ where: { id: userId, OR: [{ lastSeenAt: null }, { lastSeenAt: { lt: before } }] }, data: { lastSeenAt: now } })
    .catch(() => undefined);
}

/** Angemeldeter Benutzer; leitet sonst zur Anmeldung um. */
export async function requireUser(): Promise<SessionUser> {
  const user = await getSessionUser();
  if (!user) redirect("/anmelden");
  return user;
}

/** Interner Benutzer (alle Rollen außer Kundenkontakt). */
export async function requireStaff(): Promise<SessionUser> {
  const user = await requireUser();
  if (!isInternal(user)) redirect("/portal");
  return user;
}

/** Interner Benutzer mit einem bestimmten Recht; sonst 403. */
export async function requirePermission(...permissions: Permission[]): Promise<SessionUser> {
  const user = await requireStaff();
  if (!permissions.some((p) => hasPermission(user, p))) forbidden();
  return user;
}

export function can(user: SessionUser | null, permission: Permission): boolean {
  return hasPermission(user, permission);
}

export { ActionError };

/** Für Serveraktionen: wirft eine verständliche Meldung statt umzuleiten. */
export async function actionUser(...permissions: Permission[]): Promise<SessionUser> {
  const user = await getSessionUser();
  if (!user) throw new ActionError("Ihre Sitzung ist abgelaufen. Bitte melden Sie sich erneut an.");
  if (!isInternal(user)) throw new ActionError("Für diese Aktion fehlt die Berechtigung.");
  if (permissions.length > 0 && !permissions.some((p) => hasPermission(user, p))) {
    throw new ActionError("Für diese Aktion fehlt die Berechtigung.");
  }
  return user;
}
