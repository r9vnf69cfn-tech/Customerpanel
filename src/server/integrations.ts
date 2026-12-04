import "server-only";
import { audit } from "@/lib/audit";
import { decryptSecrets, encryptSecrets } from "@/lib/crypto";
import { addDays, isoDay, today } from "@/lib/dates";
import { db } from "@/lib/db";
import { ActionError } from "@/lib/errors";
import { loadAgency } from "@/lib/settings";
import { entityKeyOf } from "@/server/ads-data";
import { sendSmtpTest, verifySmtp } from "@/server/mail";
import type { AdPlatform, AdsAccount, Integration, Prisma } from "@/generated/prisma/client";

// Anbindungen an andere Systeme.
//
// Grundsatz: Eine Anbindung heißt nur „verbunden“, wenn eine echte Prüfung gegen den Anbieter
// zuletzt gelungen ist. Ohne Zugangsdaten steht „nicht eingerichtet“ – mit dem, was fehlt.
// Geheimnisse (Passwörter, Token) werden verschlüsselt gespeichert, nie zurückgegeben und nie
// protokolliert; nach außen gibt es nur „hinterlegt“ oder „fehlt“.

export interface IntegrationActor {
  userId: string | null;
  label: string;
}

/** Schlüssel der Anbindungen in der Tabelle `Integration`. */
export const INTEGRATION_KEYS = { smtp: "SMTP", inbound: "inbound_email", google: "google_ads", meta: "meta_ads", assistant: "assistant", scheduler: "scheduler" } as const;

const LABELS: Record<string, string> = {
  SMTP: "E-Mail-Versand (SMTP)",
  inbound_email: "Eingehende E-Mails",
  google_ads: "Google Ads (nur lesend)",
  meta_ads: "Meta Ads (nur lesend)",
  assistant: "Assistent (KI)",
  scheduler: "Zeitgeber",
};

/** NOT_CONFIGURED nichts hinterlegt · CONFIGURED hinterlegt, aber nicht geprüft · CONNECTED Prüfung gelungen · ERROR letzte Prüfung gescheitert */
export type IntegrationStatus = "NOT_CONFIGURED" | "CONFIGURED" | "CONNECTED" | "ERROR";

async function row(key: string): Promise<Integration> {
  return db.integration.upsert({ where: { key }, create: { key, label: LABELS[key] ?? key }, update: {} });
}

/** Entfernt alles aus einer Fehlermeldung, was ein Geheimnis oder eine Verbindungsangabe sein könnte. */
export function redact(message: string, secrets: (string | null | undefined)[] = []): string {
  let out = message;
  for (const secret of secrets) if (secret && secret.length >= 4) out = out.split(secret).join("[…]");
  return out
    .replace(/postgres(ql)?:\/\/\S+/gi, "[Datenbankadresse]")
    .replace(/(access_token|refresh_token|client_secret|developer-token|password|pass|token)=[^&\s"]+/gi, "$1=[…]")
    .replace(/Bearer\s+[\w.\-~+/]+=*/gi, "Bearer […]")
    .replace(/\s+/g, " ")
    .slice(0, 400);
}

// ───────────────────────── E-Mail-Versand (SMTP) ─────────────────────────

export interface SmtpView {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  passwordSet: boolean;
  status: IntegrationStatus;
  lastSuccessAt: Date | null;
  lastErrorAt: Date | null;
  lastError: string | null;
  lastRunAt: Date | null;
}

interface SmtpConfig {
  host?: string;
  port?: number;
  secure?: boolean;
  user?: string;
}

/** Stand der SMTP-Anbindung – ohne das Passwort. */
export async function smtpView(): Promise<SmtpView> {
  const integration = await db.integration.findUnique({ where: { key: INTEGRATION_KEYS.smtp } });
  const config = (integration?.config ?? {}) as SmtpConfig;
  const passwordSet = !!decryptSecrets(integration?.secretsEnc).password;
  const stored = (integration?.status ?? "NOT_CONFIGURED") as IntegrationStatus;
  return {
    host: config.host ?? "",
    port: config.port ?? 587,
    secure: config.secure ?? (config.port ?? 587) === 465,
    user: config.user ?? "",
    passwordSet,
    status: !config.host ? "NOT_CONFIGURED" : stored === "NOT_CONFIGURED" ? "CONFIGURED" : stored,
    lastSuccessAt: integration?.lastSuccessAt ?? null,
    lastErrorAt: integration?.lastErrorAt ?? null,
    lastError: integration?.lastError ?? null,
    lastRunAt: integration?.lastRunAt ?? null,
  };
}

/**
 * Speichert die SMTP-Angaben. Ein leeres Passwortfeld lässt das hinterlegte Passwort stehen;
 * `removePassword` löscht es. Jede Änderung setzt den Stand auf „hinterlegt, nicht geprüft“.
 */
export async function saveSmtp(input: { host: string; port: number; secure: boolean; user: string; password?: string | null; removePassword?: boolean }, actor: IntegrationActor): Promise<void> {
  const host = input.host.trim().toLowerCase();
  if (!host) throw new ActionError("Bitte den SMTP-Server angeben.", { host: "Fehlt." });
  if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(host)) throw new ActionError("Der Servername darf nur Buchstaben, Ziffern, Punkte und Bindestriche enthalten – ohne „smtp://“ und ohne Port.", { host: "Nur der Servername, z. B. smtp.anbieter.de." });
  if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535) throw new ActionError("Der Port liegt zwischen 1 und 65535.", { port: "Üblich sind 587 oder 465." });
  const before = await row(INTEGRATION_KEYS.smtp);
  const beforeConfig = (before.config ?? {}) as SmtpConfig;
  const secrets = decryptSecrets(before.secretsEnc);
  const password = input.password ?? "";
  let passwordChange: "unverändert" | "neu hinterlegt" | "entfernt" = "unverändert";
  if (password) {
    secrets.password = password;
    passwordChange = "neu hinterlegt";
  } else if (input.removePassword && secrets.password) {
    delete secrets.password;
    passwordChange = "entfernt";
  }
  const config: SmtpConfig = { host, port: input.port, secure: input.secure, user: input.user.trim() };
  const changed = passwordChange !== "unverändert" || JSON.stringify({ host: beforeConfig.host, port: beforeConfig.port, secure: beforeConfig.secure, user: beforeConfig.user }) !== JSON.stringify(config);
  if (!changed) return;
  await db.$transaction(async (tx) => {
    await tx.integration.update({
      where: { key: INTEGRATION_KEYS.smtp },
      data: { config: config as Prisma.InputJsonValue, secretsEnc: Object.keys(secrets).length ? encryptSecrets(secrets) : null, status: "CONFIGURED", lastError: null, updatedById: actor.userId },
    });
    await audit(
      {
        actorUserId: actor.userId,
        actorLabel: actor.label,
        action: "integration.smtp_saved",
        entityType: "Integration",
        entityId: INTEGRATION_KEYS.smtp,
        summary: `SMTP-Zugang geändert (Server ${host}, Port ${input.port}; Passwort ${passwordChange})`,
        before: { host: beforeConfig.host ?? null, port: beforeConfig.port ?? null, user: beforeConfig.user ?? null },
        after: { host, port: input.port, user: config.user, passwort: passwordChange },
      },
      tx,
    );
  });
}

/** Übersetzt eine technische SMTP-Meldung in einen Satz, der sagt, was zu tun ist. */
export function explainSmtpError(raw: string, code?: string): string {
  const text = `${code ?? ""} ${raw}`;
  if (/Kein SMTP-Server hinterlegt/.test(raw)) return "Es ist noch kein SMTP-Server hinterlegt.";
  if (/ECONNREFUSED/.test(text)) return "Der Server nimmt auf diesem Port keine Verbindung an. Bitte Servername und Port prüfen.";
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/.test(text)) return "Der Servername wurde nicht gefunden. Bitte die Schreibweise prüfen.";
  if (/ETIMEDOUT|ESOCKETTIMEDOUT|Timeout|timed out|Greeting never received/i.test(text)) return "Der Server antwortet nicht rechtzeitig. Bitte Port und Verschlüsselung prüfen (587 mit STARTTLS oder 465 mit TLS).";
  if (/EAUTH|Invalid login|authentication|535|534/i.test(text)) return "Der Server lehnt die Anmeldung ab. Bitte Benutzername und Passwort prüfen.";
  if (/certificate|self.signed|CERT_|ESOCKET|wrong version number|SSL|TLS/i.test(text)) return "Die verschlüsselte Verbindung kam nicht zustande. Bitte Port und Verschlüsselung prüfen (587 mit STARTTLS oder 465 mit TLS).";
  if (/EENVELOPE|550|553|Sender|sender/i.test(text)) return "Der Server lehnt Absender oder Empfänger ab. Bitte die Absenderadresse in den Stammdaten prüfen.";
  return "Die Verbindung ist fehlgeschlagen. Bitte die Angaben prüfen.";
}

async function recordSmtpResult(ok: boolean, message: string | null): Promise<void> {
  await row(INTEGRATION_KEYS.smtp);
  const now = new Date();
  await db.integration.update({
    where: { key: INTEGRATION_KEYS.smtp },
    data: ok ? { status: "CONNECTED", lastSuccessAt: now, lastRunAt: now, lastError: null } : { status: "ERROR", lastErrorAt: now, lastRunAt: now, lastError: message },
  });
}

/** Prüft die Verbindung zum SMTP-Server (Anmeldung, ohne Versand) und hält das Ergebnis fest. */
export async function checkSmtp(actor: IntegrationActor): Promise<{ ok: boolean; message: string }> {
  const view = await smtpView();
  if (!view.host) throw new ActionError("Es ist noch kein SMTP-Server hinterlegt. Bitte zuerst die Zugangsdaten speichern.");
  const result = await verifySmtp();
  const message = result.ok ? "Die Verbindung steht: Der Server hat die Anmeldung angenommen." : explainSmtpError(result.error ?? "");
  await recordSmtpResult(result.ok, result.ok ? null : message);
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "integration.smtp_checked", entityType: "Integration", entityId: INTEGRATION_KEYS.smtp, summary: `SMTP-Verbindung geprüft: ${result.ok ? "in Ordnung" : "fehlgeschlagen"}` });
  return { ok: result.ok, message };
}

/**
 * Sendet eine Test-E-Mail unmittelbar über den SMTP-Server – auch im Testbetrieb, denn sie ist die
 * einzige Nachricht, die den Server bewusst prüfen soll. Sie steht danach im Postausgang.
 */
export async function sendTestMail(input: { to: string }, actor: IntegrationActor): Promise<{ ok: boolean; message: string }> {
  const view = await smtpView();
  if (!view.host) throw new ActionError("Es ist noch kein SMTP-Server hinterlegt. Bitte zuerst die Zugangsdaten speichern.");
  const agency = await loadAgency();
  if (!agency.emailFromAddress) throw new ActionError("Es ist keine Absenderadresse hinterlegt (Stammdaten und Dokumente → E-Mail-Absender).");
  const to = input.to.trim().toLowerCase();
  const result = await sendSmtpTest(to);
  const message = result.ok ? `Die Test-E-Mail an ${to} wurde vom Server angenommen.` : explainSmtpError(result.error ?? "", result.code);
  await recordSmtpResult(result.ok, result.ok ? null : message);
  await db.outboxMessage.create({
    data: {
      toEmail: to,
      subject: `Test-E-Mail von ${agency.name}`,
      bodyText: "Von Hand unter Einstellungen → Integrationen ausgelöst, um den SMTP-Server zu prüfen.",
      templateKey: "system.smtp_test",
      mode: "LIVE",
      status: result.ok ? "SENT" : "FAILED",
      // Der Test wird nicht automatisch wiederholt: attempts steht am Limit.
      attempts: 5,
      sentAt: result.ok ? new Date() : null,
      lastError: result.ok ? null : message,
      createdById: actor.userId,
    },
  });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "integration.smtp_test_mail", entityType: "Integration", entityId: INTEGRATION_KEYS.smtp, summary: `Test-E-Mail an ${to}: ${result.ok ? "angenommen" : "fehlgeschlagen"}` });
  return { ok: result.ok, message };
}

/**
 * Schaltet den echten Versand ein oder aus. Einschalten ist eine bewusste Handlung und setzt
 * voraus, dass die SMTP-Prüfung zuletzt gelungen ist. Ob wirklich versendet wird, entscheidet
 * zusätzlich die Betriebsart der Installation (APP_MODE).
 */
export async function setMailMode(input: { live: boolean }, actor: IntegrationActor): Promise<{ changed: boolean }> {
  const agency = await loadAgency();
  const target = input.live ? "LIVE" : "TEST";
  if (agency.mailMode === target) return { changed: false };
  if (input.live) {
    const view = await smtpView();
    if (view.status !== "CONNECTED") throw new ActionError("Echter Versand lässt sich erst einschalten, wenn „Verbindung prüfen“ zuletzt gelungen ist.");
    if (!agency.emailFromAddress || agency.emailFromAddress.endsWith(".example")) throw new ActionError("Die Absenderadresse ist noch eine Beispieladresse. Bitte zuerst unter Stammdaten und Dokumente eine echte Adresse hinterlegen.");
  }
  await db.$transaction(async (tx) => {
    await tx.agencySettings.update({ where: { id: "agency" }, data: { mailMode: target } });
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "integration.mail_mode", entityType: "AgencySettings", entityId: "agency", summary: input.live ? "Echten E-Mail-Versand eingeschaltet" : "E-Mail-Versand auf Testpostfach zurückgestellt", before: { mailMode: agency.mailMode }, after: { mailMode: target } }, tx);
  });
  return { changed: true };
}

// ───────────────────────── Werbekonten (lesend) ─────────────────────────

export type AdsKey = "google_ads" | "meta_ads";

export const ADS_PLATFORM: Record<AdsKey, AdPlatform> = { google_ads: "GOOGLE_ADS", meta_ads: "META_ADS" };
const ADS_KEY_OF: Record<string, AdsKey> = { GOOGLE_ADS: "google_ads", META_ADS: "meta_ads" };

export interface CredentialField {
  key: string;
  label: string;
  secret: boolean;
  hint?: string;
}

/** Was eine lesende Verbindung braucht. Alles davon stammt aus dem Konto der Agentur beim Anbieter. */
export const ADS_CREDENTIALS: Record<AdsKey, CredentialField[]> = {
  google_ads: [
    { key: "developerToken", label: "Developer-Token", secret: true, hint: "Aus dem API-Center des Google-Ads-Verwaltungskontos." },
    { key: "clientId", label: "OAuth-Client-ID", secret: false, hint: "Aus der Google Cloud Console (OAuth-Client vom Typ „Web“ oder „Desktop“)." },
    { key: "clientSecret", label: "OAuth-Client-Secret", secret: true },
    { key: "refreshToken", label: "Refresh-Token", secret: true, hint: "Für einen Nutzer mit Lesezugriff auf die Kundenkonten (Bereich adwords)." },
    { key: "loginCustomerId", label: "Verwaltungskonto (MCC)", secret: false, hint: "Zehnstellige Kundennummer des Verwaltungskontos, falls die Konten darüber geführt werden." },
  ],
  meta_ads: [{ key: "accessToken", label: "Zugriffstoken eines Systemnutzers", secret: true, hint: "Aus dem Meta Business Manager, mit dem Recht ads_read auf die Werbekonten." }],
};

const REQUIRED: Record<AdsKey, string[]> = { google_ads: ["developerToken", "clientId", "clientSecret", "refreshToken"], meta_ads: ["accessToken"] };

interface AdsCredentials {
  config: Record<string, string>;
  secrets: Record<string, string>;
  complete: boolean;
  missing: string[];
}

function credentialsOf(key: AdsKey, integration: Integration | null): AdsCredentials {
  const config = (integration?.config && typeof integration.config === "object" ? integration.config : {}) as Record<string, string>;
  const secrets = decryptSecrets(integration?.secretsEnc);
  const value = (field: CredentialField) => (field.secret ? secrets[field.key] : config[field.key]);
  const missing = ADS_CREDENTIALS[key].filter((f) => REQUIRED[key].includes(f.key) && !value(f)).map((f) => f.label);
  return { config, secrets, complete: missing.length === 0, missing };
}

export interface AdsIntegrationView {
  key: AdsKey;
  platform: AdPlatform;
  label: string;
  status: IntegrationStatus;
  /** Je Feld: hinterlegt oder nicht. Nicht geheime Angaben (Client-ID, Verwaltungskonto) zusätzlich im Klartext. */
  fields: { key: string; label: string; secret: boolean; hint?: string; set: boolean; value: string | null }[];
  missing: string[];
  lastSuccessAt: Date | null;
  lastErrorAt: Date | null;
  lastError: string | null;
  lastRunAt: Date | null;
}

export async function adsIntegrationView(key: AdsKey): Promise<AdsIntegrationView> {
  const integration = await db.integration.findUnique({ where: { key } });
  const creds = credentialsOf(key, integration);
  const anySet = ADS_CREDENTIALS[key].some((f) => (f.secret ? creds.secrets[f.key] : creds.config[f.key]));
  const stored = (integration?.status ?? "NOT_CONFIGURED") as IntegrationStatus;
  return {
    key,
    platform: ADS_PLATFORM[key],
    label: key === "google_ads" ? "Google Ads" : "Meta Ads",
    status: !creds.complete ? "NOT_CONFIGURED" : stored === "NOT_CONFIGURED" ? "CONFIGURED" : stored,
    fields: ADS_CREDENTIALS[key].map((f) => ({ ...f, set: !!(f.secret ? creds.secrets[f.key] : creds.config[f.key]), value: f.secret ? null : (creds.config[f.key] ?? null) })),
    missing: anySet || creds.complete ? creds.missing : REQUIRED[key].map((k) => ADS_CREDENTIALS[key].find((f) => f.key === k)!.label),
    lastSuccessAt: integration?.lastSuccessAt ?? null,
    lastErrorAt: integration?.lastErrorAt ?? null,
    lastError: integration?.lastError ?? null,
    lastRunAt: integration?.lastRunAt ?? null,
  };
}

/** Speichert Zugangsdaten eines Werbeanbieters. Leere Felder lassen den hinterlegten Wert stehen. */
export async function saveAdsCredentials(input: { key: AdsKey; values: Record<string, string | null | undefined> }, actor: IntegrationActor): Promise<{ changed: string[] }> {
  const before = await row(input.key);
  const creds = credentialsOf(input.key, before);
  const config = { ...creds.config };
  const secrets = { ...creds.secrets };
  const changed: string[] = [];
  for (const field of ADS_CREDENTIALS[input.key]) {
    const value = (input.values[field.key] ?? "").trim();
    if (!value) continue;
    if (value.length > 2000) throw new ActionError(`„${field.label}“ ist zu lang.`, { [field.key]: "Zu lang." });
    if (field.key === "loginCustomerId" && !/^\d{3}-?\d{3}-?\d{4}$/.test(value)) throw new ActionError("Die Kundennummer des Verwaltungskontos hat zehn Ziffern.", { loginCustomerId: "Zehn Ziffern, z. B. 123-456-7890." });
    const target = field.secret ? secrets : config;
    const normalized = field.key === "loginCustomerId" ? value.replace(/-/g, "") : value;
    if (target[field.key] === normalized) continue;
    target[field.key] = normalized;
    changed.push(field.label);
  }
  if (changed.length === 0) return { changed };
  await db.$transaction(async (tx) => {
    await tx.integration.update({ where: { key: input.key }, data: { config: config as Prisma.InputJsonValue, secretsEnc: Object.keys(secrets).length ? encryptSecrets(secrets) : null, status: "CONFIGURED", lastError: null, updatedById: actor.userId } });
    // Protokolliert wird nur, welche Angaben sich geändert haben – nie ihr Wert.
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "integration.credentials_saved", entityType: "Integration", entityId: input.key, summary: `Zugangsdaten für ${LABELS[input.key]} geändert: ${changed.join(", ")}`, after: { geaendert: changed } }, tx);
  });
  return { changed };
}

/** Entfernt alle Zugangsdaten eines Werbeanbieters. Die Konten stehen danach wieder auf „nicht verbunden“; vorhandene Werte bleiben. */
export async function removeAdsCredentials(input: { key: AdsKey }, actor: IntegrationActor): Promise<void> {
  await row(input.key);
  await db.$transaction(async (tx) => {
    await tx.integration.update({ where: { key: input.key }, data: { config: {}, secretsEnc: null, status: "NOT_CONFIGURED", lastError: null, updatedById: actor.userId } });
    await tx.adsAccount.updateMany({ where: { platform: ADS_PLATFORM[input.key] }, data: { connection: "NOT_CONNECTED", lastSyncStatus: null, lastSyncError: null, syncAttempts: 0, nextRetryAt: null } });
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "integration.credentials_removed", entityType: "Integration", entityId: input.key, summary: `Zugangsdaten für ${LABELS[input.key]} entfernt` }, tx);
  });
}

/** Ein Tageswert, wie ihn der Anbieter liefert. Was der Anbieter nicht liefert, bleibt null. */
export interface FetchedMetric {
  date: string;
  campaign: string | null;
  impressions: number | null;
  clicks: number | null;
  costCents: number | null;
  conversions: number | null;
  conversionValueCents: number | null;
  reach: number | null;
}

export interface AdsClient {
  /** Prüft die Zugangsdaten gegen den Anbieter. Wirft bei Ablehnung. */
  check(creds: AdsCredentials): Promise<void>;
  /** Liest Tageswerte je Kampagne. Wirft bei Fehlern. */
  fetch(creds: AdsCredentials, externalId: string, from: string, to: string): Promise<FetchedMetric[]>;
}

const GOOGLE_ADS_VERSION = "v21";
const META_GRAPH_VERSION = "v21.0";

async function readJson(response: Response, what: string): Promise<unknown> {
  const text = await response.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!response.ok) {
    const first = Array.isArray(body) ? body[0] : body;
    const err = (first as { error?: { message?: string } | string; error_description?: string } | null) ?? null;
    const detail = typeof err?.error === "string" ? (err.error_description ?? err.error) : (err?.error?.message ?? "");
    throw new Error(`${what}: Der Anbieter antwortet mit HTTP ${response.status}${detail ? ` – ${detail}` : ""}`);
  }
  return body;
}

const toInt = (value: unknown): number | null => {
  if (value === undefined || value === null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n) : null;
};

async function googleAccessToken(creds: AdsCredentials): Promise<string> {
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: creds.config.clientId ?? "", client_secret: creds.secrets.clientSecret ?? "", refresh_token: creds.secrets.refreshToken ?? "", grant_type: "refresh_token" }),
    signal: AbortSignal.timeout(15000),
  });
  const body = (await readJson(response, "Anmeldung bei Google")) as { access_token?: string } | null;
  if (!body?.access_token) throw new Error("Anmeldung bei Google: Es kam kein Zugriffstoken zurück.");
  return body.access_token;
}

function googleHeaders(creds: AdsCredentials, token: string): Record<string, string> {
  return { authorization: `Bearer ${token}`, "developer-token": creds.secrets.developerToken ?? "", "content-type": "application/json", ...(creds.config.loginCustomerId ? { "login-customer-id": creds.config.loginCustomerId } : {}) };
}

/** Lesender Zugriff auf Google Ads (Berichtsabfrage je Kampagne und Tag). Ändert nichts im Konto. */
const googleClient: AdsClient = {
  async check(creds) {
    const token = await googleAccessToken(creds);
    const response = await fetch(`https://googleads.googleapis.com/${GOOGLE_ADS_VERSION}/customers:listAccessibleCustomers`, { headers: googleHeaders(creds, token), signal: AbortSignal.timeout(15000) });
    await readJson(response, "Google Ads");
  },
  async fetch(creds, externalId, from, to) {
    const token = await googleAccessToken(creds);
    const customer = externalId.replace(/\D/g, "");
    const query = `SELECT campaign.name, segments.date, metrics.impressions, metrics.clicks, metrics.cost_micros, metrics.conversions, metrics.conversions_value FROM campaign WHERE segments.date BETWEEN '${from}' AND '${to}'`;
    const response = await fetch(`https://googleads.googleapis.com/${GOOGLE_ADS_VERSION}/customers/${customer}/googleAds:searchStream`, { method: "POST", headers: googleHeaders(creds, token), body: JSON.stringify({ query }), signal: AbortSignal.timeout(30000) });
    const chunks = (await readJson(response, "Google Ads")) as { results?: { campaign?: { name?: string }; segments?: { date?: string }; metrics?: Record<string, unknown> }[] }[] | null;
    const rows: FetchedMetric[] = [];
    for (const chunk of chunks ?? []) {
      for (const r of chunk.results ?? []) {
        if (!r.segments?.date) continue;
        const micros = toInt(r.metrics?.costMicros);
        const value = r.metrics?.conversionsValue;
        rows.push({
          date: r.segments.date,
          campaign: r.campaign?.name ?? null,
          impressions: toInt(r.metrics?.impressions),
          clicks: toInt(r.metrics?.clicks),
          costCents: micros === null ? null : Math.round(micros / 10000),
          conversions: toInt(r.metrics?.conversions),
          conversionValueCents: value === undefined || value === null ? null : Math.round(Number(value) * 100),
          reach: null,
        });
      }
    }
    return rows;
  },
};

/** Lesender Zugriff auf Meta Ads (Insights je Kampagne und Tag). Conversions liefert Meta nur je Ereignis – sie bleiben hier leer. */
const metaClient: AdsClient = {
  async check(creds) {
    const response = await fetch(`https://graph.facebook.com/${META_GRAPH_VERSION}/me?fields=id`, { headers: { authorization: `Bearer ${creds.secrets.accessToken ?? ""}` }, signal: AbortSignal.timeout(15000) });
    await readJson(response, "Meta");
  },
  async fetch(creds, externalId, from, to) {
    const account = externalId.replace(/^act_/, "").replace(/\D/g, "");
    const params = new URLSearchParams({ level: "campaign", time_increment: "1", time_range: JSON.stringify({ since: from, until: to }), fields: "campaign_name,impressions,clicks,spend,reach", limit: "500" });
    let url: string | null = `https://graph.facebook.com/${META_GRAPH_VERSION}/act_${account}/insights?${params}`;
    const rows: FetchedMetric[] = [];
    let pages = 0;
    while (url && pages++ < 20) {
      const response: Response = await fetch(url, { headers: { authorization: `Bearer ${creds.secrets.accessToken ?? ""}` }, signal: AbortSignal.timeout(30000) });
      const body = (await readJson(response, "Meta Ads")) as { data?: Record<string, string>[]; paging?: { next?: string } } | null;
      for (const r of body?.data ?? []) {
        if (!r.date_start) continue;
        const spend = r.spend === undefined || r.spend === "" ? null : Math.round(Number(r.spend) * 100);
        rows.push({ date: r.date_start, campaign: r.campaign_name ?? null, impressions: toInt(r.impressions), clicks: toInt(r.clicks), costCents: spend, conversions: null, conversionValueCents: null, reach: toInt(r.reach) });
      }
      // Folgeseiten nur vom selben Anbieter laden; der Token steht im Kopf, nicht in der Adresse.
      const next: string | undefined = body?.paging?.next;
      url = next && next.startsWith("https://graph.facebook.com/") ? next.replace(/([?&])access_token=[^&]*&?/, "$1") : null;
    }
    return rows;
  },
};

const CLIENTS: Record<AdsKey, AdsClient> = { google_ads: googleClient, meta_ads: metaClient };

/** Prüft die hinterlegten Zugangsdaten gegen den Anbieter. Erst danach gilt die Anbindung als verbunden. */
export async function checkAdsConnection(input: { key: AdsKey }, actor: IntegrationActor, client: AdsClient = CLIENTS[input.key]): Promise<{ ok: boolean; message: string }> {
  const integration = await row(input.key);
  const creds = credentialsOf(input.key, integration);
  if (!creds.complete) throw new ActionError(`Es fehlen Zugangsdaten: ${creds.missing.join(", ")}.`);
  const now = new Date();
  let ok = true;
  let message = "Der Anbieter hat die Zugangsdaten angenommen.";
  try {
    await client.check(creds);
  } catch (error) {
    ok = false;
    message = redact(error instanceof Error ? error.message : String(error), Object.values(creds.secrets));
    if (/fetch failed|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|aborted|timeout/i.test(message)) message = "Der Anbieter ist von diesem Server aus nicht erreichbar. Bitte Netzwerk und Firewall prüfen.";
  }
  await db.integration.update({ where: { key: input.key }, data: ok ? { status: "CONNECTED", lastSuccessAt: now, lastRunAt: now, lastError: null } : { status: "ERROR", lastErrorAt: now, lastRunAt: now, lastError: message } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "integration.checked", entityType: "Integration", entityId: input.key, summary: `Verbindung zu ${LABELS[input.key]} geprüft: ${ok ? "in Ordnung" : "fehlgeschlagen"}` });
  return { ok, message };
}

const SYNC_DAYS = 14;
const SYNC_EVERY_MS = 6 * 60 * 60 * 1000;
const MAX_SYNC_ATTEMPTS = 6;

/** Wartezeit bis zum nächsten Versuch: 15 Minuten, dann jeweils doppelt so lang, höchstens ein Tag. */
export function retryDelayMs(attempts: number): number {
  return Math.min(15 * 60 * 1000 * 2 ** Math.max(0, attempts - 1), 24 * 60 * 60 * 1000);
}

export interface SyncOutcome {
  status: "NOT_CONFIGURED" | "NO_ACCOUNT_ID" | "OK" | "ERROR";
  rows: number;
  message: string;
}

/**
 * Liest die letzten 14 Tage eines Kontos vom Anbieter. Ohne vollständige Zugangsdaten geschieht
 * nichts – das Konto bleibt „nicht verbunden“ und es entsteht kein Wert. Von Hand berichtigte
 * Tage bleiben unberührt. Fehlversuche werden mit wachsendem Abstand wiederholt.
 */
export async function syncAdsAccount(accountId: string, now: Date = new Date(), client?: AdsClient): Promise<SyncOutcome> {
  const account = await db.adsAccount.findUnique({ where: { id: accountId }, include: { links: { select: { orderItemId: true } } } });
  if (!account) throw new ActionError("Das Werbekonto wurde nicht gefunden.");
  const key = ADS_KEY_OF[account.platform];
  if (!key) return { status: "NOT_CONFIGURED", rows: 0, message: "Für diese Plattform gibt es keine Kontoverbindung." };
  const integration = await db.integration.findUnique({ where: { key } });
  const creds = credentialsOf(key, integration);
  if (!creds.complete) return { status: "NOT_CONFIGURED", rows: 0, message: `Nicht eingerichtet: Es fehlen ${creds.missing.join(", ")}.` };
  if (!account.externalId) return { status: "NO_ACCOUNT_ID", rows: 0, message: "Für dieses Konto ist keine Kontonummer hinterlegt." };
  const day = today((await loadAgency()).timezone, now);
  const from = isoDay(addDays(day, -SYNC_DAYS));
  const to = isoDay(addDays(day, -1));
  try {
    const fetched = await (client ?? CLIENTS[key]).fetch(creds, account.externalId, from, to);
    const orderItemId = account.links.length === 1 ? account.links[0].orderItemId : null;
    let rows = 0;
    for (const metric of fetched) {
      const date = new Date(`${metric.date}T00:00:00.000Z`);
      if (Number.isNaN(date.getTime())) continue;
      const entityKey = entityKeyOf(metric.campaign);
      const where = { platform_scopeKey_date_entityKey: { platform: account.platform, scopeKey: account.id, date, entityKey } };
      const existing = await db.metricDaily.findUnique({ where, select: { source: true } });
      if (existing?.source === "MANUAL") continue;
      const values = { impressions: metric.impressions, clicks: metric.clicks, costCents: metric.costCents, conversions: metric.conversions, conversionValueCents: metric.conversionValueCents, reach: metric.reach };
      await db.metricDaily.upsert({
        where,
        create: { platform: account.platform, scopeKey: account.id, date, entityKey, entityLabel: metric.campaign, adsAccountId: account.id, orderItemId, ...values, source: "API" },
        update: { ...values, entityLabel: metric.campaign, source: "API", importBatchId: null },
      });
      rows++;
    }
    await db.adsAccount.update({ where: { id: account.id }, data: { connection: "CONNECTED", lastSyncAt: now, lastSyncStatus: "OK", lastSyncError: null, syncAttempts: 0, nextRetryAt: null } });
    await db.integration.update({ where: { key }, data: { status: "CONNECTED", lastSuccessAt: now, lastRunAt: now, lastError: null } });
    return { status: "OK", rows, message: rows ? `${rows} Tageswerte übernommen (${from} bis ${to}).` : "Der Anbieter meldet für die letzten 14 Tage keine Werte." };
  } catch (error) {
    let message = redact(error instanceof Error ? error.message : String(error), Object.values(creds.secrets));
    if (/fetch failed|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|aborted|timeout/i.test(message)) message = "Der Anbieter ist von diesem Server aus nicht erreichbar.";
    const attempts = account.syncAttempts + 1;
    await db.adsAccount.update({
      where: { id: account.id },
      data: { connection: "ERROR", lastSyncStatus: "ERROR", lastSyncError: message, syncAttempts: attempts, nextRetryAt: attempts >= MAX_SYNC_ATTEMPTS ? null : new Date(now.getTime() + retryDelayMs(attempts)) },
    });
    await db.integration.update({ where: { key }, data: { lastErrorAt: now, lastRunAt: now, lastError: message } });
    return { status: "ERROR", rows: 0, message };
  }
}

/**
 * Auftrag des Zeitgebers: fällige Konten abrufen. Ohne Zugangsdaten wird kein Konto angefasst.
 * Fällig ist ein Konto alle sechs Stunden; nach einem Fehler erst zum vorgemerkten Zeitpunkt,
 * nach sechs Fehlversuchen in Folge nur noch von Hand.
 */
export async function syncDueAdsAccounts(now: Date = new Date(), clients: Partial<Record<AdsKey, AdsClient>> = {}): Promise<{ configured: AdsKey[]; synced: number; failed: number; waiting: number }> {
  const configured: AdsKey[] = [];
  let synced = 0;
  let failed = 0;
  let waiting = 0;
  for (const key of ["google_ads", "meta_ads"] as AdsKey[]) {
    const integration = await db.integration.findUnique({ where: { key } });
    if (!credentialsOf(key, integration).complete) continue;
    configured.push(key);
    const accounts: AdsAccount[] = await db.adsAccount.findMany({ where: { platform: ADS_PLATFORM[key], externalId: { not: null } }, orderBy: { createdAt: "asc" } });
    for (const account of accounts) {
      const failedBefore = account.lastSyncStatus === "ERROR";
      const due = failedBefore ? account.syncAttempts < MAX_SYNC_ATTEMPTS && !!account.nextRetryAt && account.nextRetryAt <= now : !account.lastSyncAt || now.getTime() - account.lastSyncAt.getTime() >= SYNC_EVERY_MS;
      if (!due) {
        if (failedBefore) waiting++;
        continue;
      }
      const outcome = await syncAdsAccount(account.id, now, clients[key]);
      if (outcome.status === "OK") synced++;
      else if (outcome.status === "ERROR") failed++;
    }
  }
  return { configured, synced, failed, waiting };
}

// ───────────────────────── Übrige Anbindungen ─────────────────────────

export interface InboundView {
  secretSet: boolean;
  url: string;
  lastSuccessAt: Date | null;
  lastErrorAt: Date | null;
  lastError: string | null;
  received: number;
  needsReview: number;
}

export async function inboundView(): Promise<InboundView> {
  const [integration, received, needsReview] = await Promise.all([db.integration.findUnique({ where: { key: INTEGRATION_KEYS.inbound } }), db.inboundEmail.count(), db.inboundEmail.count({ where: { status: "NEEDS_REVIEW" } })]);
  return {
    secretSet: (process.env.INBOUND_EMAIL_SECRET ?? "").length >= 8,
    url: `${(process.env.APP_URL ?? "http://localhost:3000").replace(/\/$/, "")}/api/inbound/email`,
    lastSuccessAt: integration?.lastSuccessAt ?? null,
    lastErrorAt: integration?.lastErrorAt ?? null,
    lastError: integration?.lastError ?? null,
    received,
    needsReview,
  };
}

/** Hält fest, dass der Webhook etwas angenommen oder abgelehnt hat (ohne Inhalte). */
export async function recordInboundCall(ok: boolean, error?: string): Promise<void> {
  await row(INTEGRATION_KEYS.inbound);
  const now = new Date();
  await db.integration.update({ where: { key: INTEGRATION_KEYS.inbound }, data: ok ? { status: "CONNECTED", lastSuccessAt: now, lastRunAt: now, lastError: null } : { lastErrorAt: now, lastRunAt: now, lastError: error ?? "Zustellung abgelehnt." } });
}

/** KI-Anbieter: Es zählt allein, ob der Betreiber einen Schlüssel in der Umgebung hinterlegt hat. */
export function assistantKeySet(): boolean {
  return (process.env.ANTHROPIC_API_KEY ?? "").trim().length > 0;
}

export interface SchedulerStep {
  key: string;
  label: string;
  ok: boolean;
  detail: string;
}

export interface SchedulerView {
  secretSet: boolean;
  internal: boolean;
  url: string;
  lastRunAt: Date | null;
  lastSuccessAt: Date | null;
  lastErrorAt: Date | null;
  lastError: string | null;
  /** Länger als 26 Stunden kein Lauf (oder noch nie). */
  stale: boolean;
  steps: SchedulerStep[];
}

export async function schedulerView(): Promise<SchedulerView> {
  const integration = await db.integration.findUnique({ where: { key: INTEGRATION_KEYS.scheduler } });
  const config = (integration?.config ?? {}) as { steps?: SchedulerStep[] };
  return {
    secretSet: (process.env.CRON_SECRET ?? "").length >= 8,
    internal: process.env.INTERNAL_SCHEDULER === "1",
    url: `${(process.env.APP_URL ?? "http://localhost:3000").replace(/\/$/, "")}/api/cron/tick`,
    lastRunAt: integration?.lastRunAt ?? null,
    lastSuccessAt: integration?.lastSuccessAt ?? null,
    lastErrorAt: integration?.lastErrorAt ?? null,
    lastError: integration?.lastError ?? null,
    stale: !integration?.lastRunAt || Date.now() - integration.lastRunAt.getTime() > 26 * 3_600_000,
    steps: Array.isArray(config.steps) ? config.steps.filter((s) => s && typeof s.key === "string") : [],
  };
}

/** Werbekonten mit Kunde, verknüpften Aufträgen und Abrufstand – für die Zuordnung unter Integrationen. */
export async function adsAccountsOverview() {
  return db.adsAccount.findMany({
    orderBy: [{ platform: "asc" }, { createdAt: "asc" }],
    include: { company: { select: { id: true, name: true } }, links: { include: { orderItem: { select: { title: true, order: { select: { id: true, number: true, title: true } } } } } } },
  });
}
