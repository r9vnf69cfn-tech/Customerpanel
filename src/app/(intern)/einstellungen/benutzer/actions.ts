"use server";

import { z } from "zod";
import { formAction } from "@/lib/action";
import { db } from "@/lib/db";
import { hasPermission, PERMISSIONS, type RoleKey } from "@/lib/permissions";
import { actionUser, ActionError, type SessionUser } from "@/lib/session";
import { zBool, zEmail, zHours, zId, zInt, zNullableText, zOptionalId, zOptionalMoney, zText } from "@/lib/validation";
import { inviteUser, resendInvitation, revokeInvitation } from "@/server/invitations";
import { saveInvitationDays } from "@/server/settings";
import {
  changeUserRole,
  deactivateUser,
  grantFreelancerOrder,
  INTERNAL_ROLES,
  reactivateUser,
  resetUserTwoFactor,
  revokeFreelancerOrder,
  setUserPermissions,
  updateUserProfile,
} from "@/server/users";

// Benutzerverwaltung. Jede Aktion verlangt das Recht „Benutzer und Rollen verwalten“ und ruft
// danach die Fachfunktion; die Schutzregeln (letzter Inhaber, eigenes Konto) stehen dort.

const actor = (user: SessionUser) => ({ userId: user.id, label: user.name });
const zRole = z.enum(INTERNAL_ROLES as [RoleKey, ...RoleKey[]], { error: "Bitte eine Rolle wählen." });

/** Einladungen von Kundenkontakten gehören in die Kundenakte – hier nur interne. */
async function internalInvitation(id: string) {
  const invitation = await db.invitation.findUnique({ where: { id }, select: { id: true, role: true, contactId: true, name: true, email: true } });
  if (!invitation || invitation.role === "CLIENT" || invitation.contactId) throw new ActionError("Die Einladung wurde nicht gefunden.");
  return invitation;
}

export const inviteAction = formAction(z.object({ name: zText(80, "Bitte den Namen angeben."), email: zEmail, role: zRole, orderId: zOptionalId }), async (data) => {
  const user = await actionUser("settings.users");
  if (data.role === "FREELANCER" && !data.orderId) throw new ActionError("Bitte wählen Sie den Auftrag, für den die Person freigeschaltet wird.", { orderId: "Bitte einen Auftrag wählen." });
  const result = await inviteUser({ email: data.email, name: data.name, role: data.role, orderId: data.role === "FREELANCER" ? data.orderId : null }, actor(user));
  return { message: result.testMode ? `Einladung an ${data.name} erstellt. Im Testbetrieb liegt die E-Mail im Testpostfach.` : `Einladung an ${data.name} gesendet.` };
});

export const resendInvitationAction = formAction(z.object({ id: zId }), async (data) => {
  const user = await actionUser("settings.users");
  const invitation = await internalInvitation(data.id);
  const result = await resendInvitation({ invitationId: invitation.id }, actor(user));
  return { message: result.testMode ? "Neue Einladung erstellt – der bisherige Link gilt nicht mehr. Die E-Mail liegt im Testpostfach." : "Neue Einladung gesendet. Der bisherige Link gilt nicht mehr." };
});

export const revokeInvitationAction = formAction(z.object({ id: zId }), async (data) => {
  const user = await actionUser("settings.users");
  const invitation = await internalInvitation(data.id);
  await revokeInvitation({ invitationId: invitation.id }, actor(user));
  return { message: "Einladung zurückgezogen. Der Link gilt nicht mehr." };
});

export const saveInvitationDaysAction = formAction(z.object({ days: zInt(1, 90) }), async (data) => {
  const user = await actionUser("settings.users");
  const result = await saveInvitationDays({ days: data.days }, actor(user));
  return { message: result.changed ? `Neue Einladungen gelten jetzt ${data.days} ${data.days === 1 ? "Tag" : "Tage"}.` : "Keine Änderung." };
});

export const saveProfileAction = formAction(
  z.object({ userId: zId, name: zText(80, "Bitte einen Namen angeben."), title: zNullableText(80), phone: zNullableText(40), weeklyHours: zHours, costRate: zOptionalMoney }),
  async (data) => {
    const user = await actionUser("settings.users");
    const result = await updateUserProfile(
      {
        userId: data.userId,
        name: data.name,
        title: data.title,
        phone: data.phone,
        weeklyMinutes: data.weeklyHours,
        // Der interne Kostensatz gehört zur Kalkulation und wird nur mit diesem Recht angenommen.
        costRateCents: hasPermission(user, "finance.margins") ? data.costRate : undefined,
      },
      actor(user),
    );
    return { message: result.changed ? "Angaben gespeichert." : "Keine Änderung." };
  },
);

export const changeRoleAction = formAction(z.object({ userId: zId, role: zRole, expectedRole: zRole }), async (data) => {
  const user = await actionUser("settings.users");
  const result = await changeUserRole({ userId: data.userId, role: data.role, expectedRole: data.expectedRole }, actor(user));
  return { message: result.changed ? "Rolle geändert. Die neuen Rechte gelten ab dem nächsten Seitenaufruf der Person." : "Die Person hat diese Rolle bereits." };
});

export const savePermissionsAction = formAction(z.looseObject({ userId: zId, note: zNullableText(300) }), async (data) => {
  const user = await actionUser("settings.users");
  const values = data as Record<string, unknown>;
  const extra: string[] = [];
  const denied: string[] = [];
  for (const key of Object.keys(PERMISSIONS)) {
    const choice = values[`p:${key}`];
    if (choice === "extra") extra.push(key);
    if (choice === "deny") denied.push(key);
  }
  const result = await setUserPermissions({ userId: data.userId, extra, denied, note: data.note }, actor(user));
  return { message: result.changed ? "Rechte gespeichert. Sie gelten ab dem nächsten Seitenaufruf der Person." : "Keine Änderung an den Rechten." };
});

export const deactivateAction = formAction(z.object({ userId: zId }), async (data) => {
  const user = await actionUser("settings.users");
  await deactivateUser({ userId: data.userId }, actor(user));
  return { message: "Konto deaktiviert. Die Person ist abgemeldet und kann sich nicht mehr anmelden." };
});

export const reactivateAction = formAction(z.object({ userId: zId }), async (data) => {
  const user = await actionUser("settings.users");
  await reactivateUser({ userId: data.userId }, actor(user));
  return { message: "Konto wieder aktiviert. Die Person kann sich mit ihrem bisherigen Passwort anmelden." };
});

export const resetTwoFactorAction = formAction(z.object({ userId: zId }), async (data) => {
  const user = await actionUser("settings.users");
  const result = await resetUserTwoFactor({ userId: data.userId }, actor(user));
  return { message: result.changed ? "Zweiter Schritt zurückgesetzt. Die Person meldet sich mit dem Passwort an und richtet ihn neu ein." : "Für dieses Konto ist kein zweiter Schritt eingerichtet." };
});

export const grantOrderAction = formAction(z.object({ userId: zId, orderId: zId, exclusive: zBool }), async (data) => {
  const user = await actionUser("settings.users");
  const result = await grantFreelancerOrder({ userId: data.userId, orderId: data.orderId, exclusive: data.exclusive }, actor(user));
  return { message: result.removed ? `Freigeschaltet. ${result.removed} bisherige ${result.removed === 1 ? "Freischaltung" : "Freischaltungen"} beendet.` : "Für den Auftrag freigeschaltet." };
});

export const revokeOrderAction = formAction(z.object({ userId: zId, orderId: zId }), async (data) => {
  const user = await actionUser("settings.users");
  await revokeFreelancerOrder({ userId: data.userId, orderId: data.orderId }, actor(user));
  return { message: "Freischaltung beendet." };
});
