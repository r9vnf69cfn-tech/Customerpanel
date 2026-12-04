"use server";

import { z } from "zod";
import { ActionError, formAction } from "@/lib/action";
import { actionUser, type SessionUser } from "@/lib/session";
import { zBool, zEmail, zId, zInt } from "@/lib/validation";
import { ADS_CREDENTIALS, checkAdsConnection, checkSmtp, removeAdsCredentials, saveAdsCredentials, saveSmtp, sendTestMail, setMailMode, syncAdsAccount } from "@/server/integrations";
import { runTick } from "@/server/jobs";

// Integrationen – nur mit dem Recht „Integrationen verwalten“. Keine Aktion gibt ein Geheimnis zurück.

const actor = (user: SessionUser) => ({ userId: user.id, label: user.name });
const zAdsKey = z.enum(["google_ads", "meta_ads"]);
const zSecret = z.preprocess((v) => (typeof v === "string" ? v : ""), z.string().max(2000, "Höchstens 2000 Zeichen."));

export const saveSmtpAction = formAction(
  z.object({ host: z.string().trim().max(200).default(""), port: zInt(1, 65535), user: z.string().trim().max(200).default(""), password: zSecret, secure: zBool, removePassword: zBool }),
  async (data) => {
    const user = await actionUser("settings.integrations");
    await saveSmtp({ host: data.host, port: data.port, secure: data.secure, user: data.user, password: data.password, removePassword: data.removePassword }, actor(user));
    return { message: "Zugangsdaten gespeichert. Prüfen Sie jetzt die Verbindung." };
  },
);

export const checkSmtpAction = formAction(z.object({}), async () => {
  const user = await actionUser("settings.integrations");
  const result = await checkSmtp(actor(user));
  if (!result.ok) throw new ActionError(result.message);
  return { message: result.message };
});

export const sendTestMailAction = formAction(z.object({ to: zEmail }), async (data) => {
  const user = await actionUser("settings.integrations");
  const result = await sendTestMail({ to: data.to }, actor(user));
  if (!result.ok) throw new ActionError(result.message, { to: "Nicht zugestellt." });
  return { message: result.message };
});

export const setMailModeAction = formAction(z.object({ live: zBool }), async (data) => {
  const user = await actionUser("settings.integrations");
  const result = await setMailMode({ live: data.live }, actor(user));
  if (!result.changed) return { message: "Keine Änderung." };
  return { message: data.live ? "Echter Versand ist eingeschaltet." : "Neue E-Mails bleiben wieder im Testpostfach." };
});

export const saveAdsCredentialsAction = formAction(z.looseObject({ key: zAdsKey }), async (data) => {
  const user = await actionUser("settings.integrations");
  const raw = data as Record<string, unknown>;
  const values: Record<string, string> = {};
  for (const field of ADS_CREDENTIALS[data.key]) values[field.key] = zSecret.parse(raw[field.key]);
  const result = await saveAdsCredentials({ key: data.key, values }, actor(user));
  return { message: result.changed.length ? `Gespeichert: ${result.changed.join(", ")}. Prüfen Sie jetzt die Verbindung.` : "Keine Änderung – leere Felder lassen das Hinterlegte stehen." };
});

export const checkAdsAction = formAction(z.object({ key: zAdsKey }), async (data) => {
  const user = await actionUser("settings.integrations");
  const result = await checkAdsConnection({ key: data.key }, actor(user));
  if (!result.ok) throw new ActionError(result.message);
  return { message: result.message };
});

export const removeAdsCredentialsAction = formAction(z.object({ key: zAdsKey }), async (data) => {
  const user = await actionUser("settings.integrations");
  await removeAdsCredentials({ key: data.key }, actor(user));
  return { message: "Zugangsdaten entfernt. Die Konten stehen wieder auf „nicht verbunden“; vorhandene Werte bleiben erhalten." };
});

export const syncAdsAccountAction = formAction(z.object({ accountId: zId }), async (data) => {
  await actionUser("settings.integrations");
  const outcome = await syncAdsAccount(data.accountId);
  if (outcome.status !== "OK") throw new ActionError(outcome.message);
  return { message: outcome.message };
});

export const runTickAction = formAction(z.object({}), async () => {
  await actionUser("settings.integrations");
  const result = await runTick();
  if (!result.ran) throw new ActionError("Ein anderer Lauf ist gerade aktiv. Bitte in einer Minute erneut versuchen.");
  const failed = result.steps.filter((s) => !s.ok);
  if (failed.length) throw new ActionError(`Der Lauf ist durch, aber fehlgeschlagen: ${failed.map((s) => s.label).join(", ")}. Einzelheiten stehen unten.`);
  return { message: "Der Zeitgeber ist einmal durchgelaufen." };
});
