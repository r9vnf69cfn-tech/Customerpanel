"use server";

import { headers } from "next/headers";
import QRCode from "qrcode";
import { z } from "zod";
import { ActionError, dataAction, formAction } from "@/lib/action";
import { auth } from "@/lib/auth";
import { actionUser } from "@/lib/session";
import { zBool, zId, zNullableText, zText } from "@/lib/validation";
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from "@/server/invitations";
import { recordAccountEvent, revokeDeviceSession, revokeOtherDeviceSessions, saveInboxPrefs, updateOwnProfile } from "@/server/users";

// Aktionen des eigenen Kontos. Geändert wird immer das Konto aus der Sitzung – kein Formular
// trägt eine Benutzerkennung. Passwörter, das Geheimnis des zweiten Schritts und die
// Wiederherstellungscodes erscheinen in keiner Meldung und in keinem Protokoll.

// Passwörter werden unverändert übernommen – kein Kürzen, kein Entfernen von Leerzeichen.
const zPassword = z.string({ error: "Bitte Ihr Passwort eingeben." }).min(1, "Bitte Ihr Passwort eingeben.").max(MAX_PASSWORD_LENGTH, "Das Passwort ist zu lang.");

const errorCode = (error: unknown) => (error as { body?: { code?: string } } | null)?.body?.code;

/** Übersetzt Fehler der Anmeldeschicht in verständliche Meldungen; alles andere wird ohne Inhalt protokolliert. */
function authFailure(error: unknown, what: string, passwordField = "password"): never {
  const code = errorCode(error);
  if (code === "INVALID_PASSWORD") throw new ActionError("Das Passwort stimmt nicht.", { [passwordField]: "Stimmt nicht." });
  if (code === "UNAUTHORIZED") throw new ActionError("Ihre Sitzung ist abgelaufen. Bitte melden Sie sich erneut an.");
  if (code === "INVALID_CODE" || code === "INVALID_TWO_FACTOR_AUTHENTICATION") throw new ActionError("Der Code ist nicht korrekt oder abgelaufen. Bitte den aktuellen Code aus der App eingeben.", { code: "Stimmt nicht." });
  if (code === "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE") throw new ActionError("Zu viele Fehlversuche. Bitte warten Sie einen Moment.");
  console.error(`[${what} fehlgeschlagen]`, code ?? (error instanceof Error ? error.name : "unbekannt"));
  throw new ActionError(`${what} ist fehlgeschlagen. Bitte versuchen Sie es erneut.`);
}

async function currentSessionId(): Promise<string | null> {
  const session = await auth.api.getSession({ headers: await headers() });
  return session?.session.id ?? null;
}

export const updateProfileAction = formAction(z.object({ name: zText(80, "Bitte einen Namen angeben."), phone: zNullableText(40) }), async (data) => {
  const user = await actionUser();
  const result = await updateOwnProfile({ userId: user.id, name: data.name, phone: data.phone });
  return { message: result.changed ? "Ihre Angaben sind gespeichert." : "Keine Änderung." };
});

/** Ändert das eigene Passwort. Das bisherige wird geprüft; danach enden alle anderen Anmeldungen. */
export const changePasswordAction = formAction(
  z.object({ currentPassword: z.string({ error: "Bitte das bisherige Passwort eingeben." }), newPassword: z.string({ error: "Bitte ein neues Passwort festlegen." }), newPasswordRepeat: z.string({ error: "Bitte das neue Passwort wiederholen." }) }),
  async (data) => {
    const user = await actionUser();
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
      if (errorCode(error) === "INVALID_PASSWORD") throw new ActionError("Das bisherige Passwort stimmt nicht.", { currentPassword: "Stimmt nicht." });
      authFailure(error, "Die Passwortänderung", "currentPassword");
    }
    await recordAccountEvent(user, "password_changed");
    // Die Anmeldeschicht hat die Sitzung erneuert: Die Seite wird deshalb mit der neuen Sitzung frisch geladen.
    return { redirectTo: "/einstellungen/konto?stand=passwort#passwort" };
  },
);

export interface TwoFactorSetup {
  /** Geheimnis zum Eintippen, falls der QR-Code nicht gelesen werden kann. Nur während der Einrichtung sichtbar. */
  secret: string;
  /** QR-Code als Bild (SVG, eingebettet). */
  qr: string;
  backupCodes: string[];
}

/**
 * Beginnt die Einrichtung des zweiten Schritts: prüft das Passwort und liefert Geheimnis, QR-Code
 * und Wiederherstellungscodes genau einmal an den Browser der angemeldeten Person. Eingeschaltet
 * ist der zweite Schritt erst nach der Bestätigung mit einem Code aus der App.
 */
export const startTwoFactorAction = dataAction(z.object({ password: zPassword }), async (data): Promise<{ data: TwoFactorSetup }> => {
  const user = await actionUser();
  if (user.twoFactorEnabled) throw new ActionError("Die Anmeldung in zwei Schritten ist bereits eingerichtet.");
  let result: { totpURI?: string; backupCodes?: string[] };
  try {
    result = (await auth.api.enableTwoFactor({ body: { password: data.password }, headers: await headers() })) as { totpURI?: string; backupCodes?: string[] };
  } catch (error) {
    authFailure(error, "Die Einrichtung");
  }
  const uri = result.totpURI;
  const secret = uri ? new URL(uri).searchParams.get("secret") : null;
  if (!uri || !secret) throw new ActionError("Die Einrichtung ist fehlgeschlagen. Bitte versuchen Sie es erneut.");
  const svg = await QRCode.toString(uri, { type: "svg", margin: 1, errorCorrectionLevel: "M" });
  return { data: { secret, qr: `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`, backupCodes: result.backupCodes ?? [] } };
});

/** Bestätigt die Einrichtung mit einem Code aus der App. Erst jetzt ist der zweite Schritt eingeschaltet. */
export const confirmTwoFactorAction = formAction(z.object({ code: z.string({ error: "Bitte den Code eingeben." }).transform((v) => v.replace(/\s/g, "")).pipe(z.string().regex(/^\d{6}$/, "Der Code hat sechs Ziffern.")) }), async (data) => {
  const user = await actionUser();
  if (user.twoFactorEnabled) return { message: "Die Anmeldung in zwei Schritten ist bereits eingeschaltet." };
  try {
    await auth.api.verifyTOTP({ body: { code: data.code }, headers: await headers() });
  } catch (error) {
    if (errorCode(error) === "TOTP_NOT_ENABLED") throw new ActionError("Die Einrichtung wurde nicht begonnen oder ist abgelaufen. Bitte beginnen Sie erneut.");
    authFailure(error, "Die Bestätigung");
  }
  await recordAccountEvent(user, "two_factor_enabled");
  // Die Anmeldeschicht hat die Sitzung erneuert: Die Seite wird deshalb mit der neuen Sitzung frisch geladen.
  return { redirectTo: "/einstellungen/konto?stand=eingeschaltet#zwei-schritte" };
});

/** Schaltet den zweiten Schritt ab – nur mit dem Passwort. */
export const disableTwoFactorAction = formAction(z.object({ password: zPassword }), async (data) => {
  const user = await actionUser();
  if (!user.twoFactorEnabled) return { message: "Die Anmeldung in zwei Schritten ist nicht eingeschaltet." };
  try {
    await auth.api.disableTwoFactor({ body: { password: data.password }, headers: await headers() });
  } catch (error) {
    authFailure(error, "Das Abschalten");
  }
  await recordAccountEvent(user, "two_factor_disabled");
  return { redirectTo: "/einstellungen/konto?stand=abgeschaltet#zwei-schritte" };
});

/** Erzeugt neue Wiederherstellungscodes; die bisherigen gelten nicht mehr. */
export const renewBackupCodesAction = dataAction(z.object({ password: zPassword }), async (data): Promise<{ data: { backupCodes: string[] } }> => {
  const user = await actionUser();
  if (!user.twoFactorEnabled) throw new ActionError("Die Anmeldung in zwei Schritten ist nicht eingeschaltet.");
  let result: { backupCodes?: string[] };
  try {
    result = await auth.api.generateBackupCodes({ body: { password: data.password }, headers: await headers() });
  } catch (error) {
    authFailure(error, "Das Erzeugen der Codes");
  }
  await recordAccountEvent(user, "backup_codes_renewed");
  return { data: { backupCodes: result.backupCodes ?? [] } };
});

export const revokeSessionAction = formAction(z.object({ sessionId: zId }), async (data) => {
  const user = await actionUser();
  const result = await revokeDeviceSession({ userId: user.id, sessionId: data.sessionId, currentSessionId: await currentSessionId() });
  return { message: result.changed ? "Gerät abgemeldet." : "Dieses Gerät war bereits abgemeldet." };
});

export const revokeOtherSessionsAction = formAction(z.object({}), async () => {
  const user = await actionUser();
  const current = await currentSessionId();
  if (!current) throw new ActionError("Ihre Sitzung ist abgelaufen. Bitte melden Sie sich erneut an.");
  const result = await revokeOtherDeviceSessions({ userId: user.id, currentSessionId: current });
  return { message: result.removed ? `${result.removed} ${result.removed === 1 ? "anderes Gerät" : "andere Geräte"} abgemeldet.` : "Es war kein anderes Gerät angemeldet." };
});

export const saveNotificationsAction = formAction(z.object({ ASSIGNMENT: zBool, REPLY: zBool, MENTION: zBool, DECISION: zBool }), async (data) => {
  const user = await actionUser();
  await saveInboxPrefs(user.id, data);
  return { message: "Benachrichtigungen gespeichert." };
});
