"use server";

import { headers } from "next/headers";
import { z } from "zod";
import { portalActor } from "@/lib/access";
import { ActionError, formAction } from "@/lib/action";
import { auth } from "@/lib/auth";
import { zBool, zOptionalText, zText } from "@/lib/validation";
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from "@/server/invitations";
import { portalPasswordChanged, portalSaveMailPrefs, portalUpdateProfile } from "@/server/portal";

// Aktionen des eigenen Kontos im Kundenportal. Geändert wird immer der Kontakt aus der Sitzung –
// das Formular trägt keine Kennung, die sich austauschen ließe.

export const updateProfileAction = formAction(
  z.object({ firstName: zText(80, "Bitte Ihren Vornamen angeben."), lastName: zText(80, "Bitte Ihren Nachnamen angeben."), position: zOptionalText(120), phone: zOptionalText(40), mobile: zOptionalText(40) }),
  async (data) => {
    const viewer = await portalActor();
    const result = await portalUpdateProfile(viewer, data);
    return { message: result.changed ? "Ihre Angaben sind gespeichert." : "Es hat sich nichts geändert." };
  },
);

export const saveNotificationsAction = formAction(z.object({ reminders: zBool, feedback: zBool }), async (data) => {
  const viewer = await portalActor();
  await portalSaveMailPrefs(viewer, data);
  return { message: "Benachrichtigungen gespeichert." };
});

/**
 * Ändert das Passwort des angemeldeten Kontakts. Das bisherige Passwort wird geprüft; danach
 * enden alle anderen Sitzungen. Passwörter erscheinen in keiner Meldung und in keinem Protokoll.
 */
export const changePasswordAction = formAction(
  // Passwörter werden unverändert übernommen – kein Kürzen, kein Entfernen von Leerzeichen.
  z.object({ currentPassword: z.string({ error: "Bitte das bisherige Passwort eingeben." }), newPassword: z.string({ error: "Bitte ein neues Passwort festlegen." }), newPasswordRepeat: z.string({ error: "Bitte das neue Passwort wiederholen." }) }),
  async (data) => {
    const viewer = await portalActor();
    if (!data.currentPassword) throw new ActionError("Bitte geben Sie Ihr bisheriges Passwort ein.", { currentPassword: "Bitte ausfüllen." });
    if (data.newPassword.length < MIN_PASSWORD_LENGTH) {
      throw new ActionError(`Das neue Passwort braucht mindestens ${MIN_PASSWORD_LENGTH} Zeichen.`, { newPassword: data.newPassword ? `Noch zu kurz – mindestens ${MIN_PASSWORD_LENGTH} Zeichen.` : "Bitte ein neues Passwort festlegen." });
    }
    if (data.newPassword.length > MAX_PASSWORD_LENGTH) throw new ActionError(`Das Passwort darf höchstens ${MAX_PASSWORD_LENGTH} Zeichen lang sein.`, { newPassword: `Höchstens ${MAX_PASSWORD_LENGTH} Zeichen.` });
    if (data.newPassword !== data.newPasswordRepeat) throw new ActionError("Die beiden Eingaben stimmen nicht überein.", { newPasswordRepeat: data.newPasswordRepeat ? "Stimmt nicht mit dem neuen Passwort überein." : "Bitte das neue Passwort wiederholen." });
    if (data.newPassword === data.currentPassword) throw new ActionError("Das neue Passwort entspricht dem bisherigen.", { newPassword: "Bitte ein anderes Passwort wählen." });
    try {
      await auth.api.changePassword({ body: { currentPassword: data.currentPassword, newPassword: data.newPassword, revokeOtherSessions: true }, headers: await headers() });
    } catch (error) {
      const code = (error as { body?: { code?: string } } | null)?.body?.code;
      if (code === "INVALID_PASSWORD") throw new ActionError("Das bisherige Passwort stimmt nicht.", { currentPassword: "Stimmt nicht." });
      if (code === "UNAUTHORIZED") throw new ActionError("Ihre Sitzung ist abgelaufen. Bitte melden Sie sich erneut an.");
      console.error("[Passwortänderung fehlgeschlagen]", code ?? (error instanceof Error ? error.name : "unbekannt"));
      throw new ActionError("Das Passwort konnte nicht geändert werden. Bitte versuchen Sie es erneut.");
    }
    await portalPasswordChanged(viewer);
    return { message: "Passwort geändert. Auf anderen Geräten wurden Sie abgemeldet." };
  },
);
