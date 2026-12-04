import "server-only";
import nodemailer from "nodemailer";
import { decryptSecrets } from "@/lib/crypto";
import { addDays, clock, isWeekend, isoDay, toDay, zonedInstant } from "@/lib/dates";
import { db, type Db } from "@/lib/db";
import { loadAgency, type Agency } from "@/lib/settings";
import { isWorkingDay, weekdayKey, workWeek } from "@/lib/work-week";

// E-Mail-Ausgang.
//
// Jede Nachricht wird zuerst in den Ausgang geschrieben (OutboxMessage). Im Testbetrieb
// bleibt sie dort und ist im Testpostfach einsehbar – es verlässt nichts das System.
// Im Produktivbetrieb versendet `deliverPending` über den hinterlegten SMTP-Anbieter.
// Der Versand ist vom Geschäftsvorgang getrennt: Ein erneuter Zustellversuch sendet nur
// die gespeicherte Nachricht noch einmal und löst nichts Fachliches aus.

export interface MailInput {
  to: string;
  toName?: string | null;
  /** Schlüssel einer E-Mail-Vorlage; alternativ subject/body direkt angeben. */
  templateKey?: string;
  vars?: Record<string, string | number | null | undefined>;
  subject?: string;
  body?: string;
  /** Gleicher Schlüssel = gleiche Nachricht: wird nur einmal angelegt. */
  dedupeKey?: string;
  relatedType?: string;
  relatedId?: string;
  companyId?: string | null;
  orderId?: string | null;
  createdById?: string | null;
  /** Automatische Nachrichten respektieren Ruhezeiten, Wochenenden und Feiertage. */
  respectQuietHours?: boolean;
}

export function renderPlaceholders(text: string, vars: Record<string, string | number | null | undefined>): string {
  return text.replace(/\{\{\s*([\w.]+)\s*\}\}|\{([\w.]+)\}/g, (match, a: string | undefined, b: string | undefined) => {
    const key = a ?? b ?? "";
    const value = vars[key];
    return value === undefined || value === null ? match : String(value);
  });
}

/** Liefert den frühesten erlaubten Versandzeitpunkt für automatische Nachrichten. */
export function nextAllowedSendTime(now: Date, agency: Pick<Agency, "quietHours" | "timezone"> & { workingHours?: Agency["workingHours"] }, holidays: Set<string>): Date | null {
  const { quietHours, timezone, workingHours } = agency;
  // Arbeitsfreie Tage folgen den Arbeitszeiten der Agentur; ohne Angabe gelten Samstag und Sonntag.
  const week = workingHours ? workWeek(workingHours.days) : null;
  const freeDay = (d: Date) => (week ? !isWorkingDay(week, d) : isWeekend(d));
  const isHoliday = (d: Date) => quietHours.holidays && holidays.has(isoDay(d));
  const blockedDay = (d: Date) => (quietHours.weekends && freeDay(d)) || isHoliday(d);
  const day = toDay(now, timezone);
  const time = clock(now, timezone);
  if (quietHours.mode === "WORKING_HOURS" && week && workingHours) {
    // Versand nur während der Arbeitszeit des jeweiligen Tages.
    const windowOf = (d: Date) => (freeDay(d) || isHoliday(d) ? null : workingHours.days[weekdayKey(d)]);
    const current = windowOf(day);
    if (current && time >= current.from && time < current.to) return null;
    if (current && time < current.from) return zonedInstant(day, current.from, timezone);
    let next = addDays(day, 1);
    let tries = 0;
    while (!windowOf(next) && tries++ < 21) next = addDays(next, 1);
    const opening = windowOf(next);
    return opening ? zonedInstant(next, opening.from, timezone) : null;
  }
  const overnight = quietHours.from > quietHours.to;
  const inQuiet = overnight ? time >= quietHours.from || time < quietHours.to : time >= quietHours.from && time < quietHours.to;
  if (!inQuiet && !blockedDay(day)) return null;
  // Nächster zulässiger Tag ab Ende der Ruhezeit
  let candidate = day;
  if (!blockedDay(day) && inQuiet && (!overnight || time >= quietHours.from)) candidate = addDays(day, overnight ? 1 : 0);
  if (!overnight && inQuiet) candidate = day;
  let guard = 0;
  while (blockedDay(candidate) && guard++ < 14) candidate = addDays(candidate, 1);
  const instant = zonedInstant(candidate, quietHours.to, timezone);
  return instant.getTime() > now.getTime() ? instant : zonedInstant(addDays(candidate, 1), quietHours.to, timezone);
}

/**
 * Betreff und Text einer Nachricht, wie sie in den Ausgang geschrieben würde (Vorlage, Platzhalter,
 * Signatur). `queueMail` und jede Vorschau vor einem Versand benutzen dieselbe Zusammenstellung.
 */
export async function composeMail(input: Pick<MailInput, "templateKey" | "vars" | "subject" | "body">, client: Db = db, agency?: Agency): Promise<{ subject: string; body: string }> {
  const settings = agency ?? (await loadAgency(client));
  let subject = input.subject ?? "";
  let body = input.body ?? "";
  if (input.templateKey) {
    const template = await client.emailTemplate.findUnique({ where: { key: input.templateKey } });
    if (template) {
      subject = template.subject;
      body = template.body;
    }
  }
  const vars = { agentur: settings.name, ...(input.vars ?? {}) };
  subject = renderPlaceholders(subject, vars);
  body = renderPlaceholders(body, vars);
  if (settings.emailSignature) body = `${body.trimEnd()}\n\n--\n${settings.emailSignature}`;
  return { subject, body };
}

/** Schreibt eine Nachricht in den Ausgang. Liefert die Nachricht oder die bereits vorhandene mit gleichem Schlüssel. */
export async function queueMail(input: MailInput, client: Db = db) {
  if (input.dedupeKey) {
    const existing = await client.outboxMessage.findUnique({ where: { dedupeKey: input.dedupeKey } });
    if (existing) return existing;
  }
  const agency = await loadAgency(client);
  const { subject, body } = await composeMail(input, client, agency);

  let scheduledFor: Date | null = null;
  if (input.respectQuietHours) {
    const holidays = new Set((await client.holiday.findMany({ select: { date: true } })).map((h) => isoDay(h.date)));
    scheduledFor = nextAllowedSendTime(new Date(), agency, holidays);
  }

  const test = agency.testMode;
  return client.outboxMessage.create({
    data: {
      dedupeKey: input.dedupeKey ?? null,
      toEmail: input.to.trim().toLowerCase(),
      toName: input.toName ?? null,
      subject: subject || "(ohne Betreff)",
      bodyText: body,
      templateKey: input.templateKey ?? null,
      relatedType: input.relatedType ?? null,
      relatedId: input.relatedId ?? null,
      companyId: input.companyId ?? null,
      orderId: input.orderId ?? null,
      createdById: input.createdById ?? null,
      mode: test ? "TEST" : "LIVE",
      // Im Testbetrieb gilt die Nachricht als „im Testpostfach abgelegt“.
      status: test ? "TEST_CAPTURED" : "QUEUED",
      scheduledFor,
    },
  });
}

async function smtpTransport(client: Db) {
  const integration = await client.integration.findUnique({ where: { key: "SMTP" } });
  const config = (integration?.config ?? {}) as { host?: string; port?: number; secure?: boolean; user?: string };
  const secrets = decryptSecrets(integration?.secretsEnc);
  if (!config.host) throw new Error("Kein SMTP-Server hinterlegt (Einstellungen → Integrationen → E-Mail-Versand).");
  return nodemailer.createTransport({
    host: config.host,
    port: config.port ?? 587,
    secure: config.secure ?? (config.port ?? 587) === 465,
    auth: config.user ? { user: config.user, pass: secrets.password ?? "" } : undefined,
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 15000,
  });
}

const MAX_ATTEMPTS = 5;

/** Versendet fällige Nachrichten. Fehlgeschlagene werden mit wachsendem Abstand erneut versucht. */
export async function deliverPending(limit = 20, client: Db = db): Promise<{ sent: number; failed: number }> {
  const now = new Date();
  const pending = await client.outboxMessage.findMany({
    where: {
      mode: "LIVE",
      status: { in: ["QUEUED", "FAILED"] },
      attempts: { lt: MAX_ATTEMPTS },
      OR: [{ scheduledFor: null }, { scheduledFor: { lte: now } }],
    },
    orderBy: { createdAt: "asc" },
    take: limit,
  });
  if (pending.length === 0) return { sent: 0, failed: 0 };
  const agency = await loadAgency(client);
  let sent = 0;
  let failed = 0;
  let transport: Awaited<ReturnType<typeof smtpTransport>> | null = null;
  for (const message of pending) {
    // Zeile für diesen Lauf reservieren; ein paralleler Lauf überspringt sie.
    const claimed = await client.outboxMessage.updateMany({
      where: { id: message.id, status: message.status, attempts: message.attempts },
      data: { status: "SENDING", attempts: { increment: 1 } },
    });
    if (claimed.count === 0) continue;
    try {
      transport ??= await smtpTransport(client);
      await transport.sendMail({
        from: agency.emailFromName ? `"${agency.emailFromName.replace(/"/g, "")}" <${agency.emailFromAddress}>` : agency.emailFromAddress,
        replyTo: agency.emailReplyTo || undefined,
        to: message.toName ? `"${message.toName.replace(/"/g, "")}" <${message.toEmail}>` : message.toEmail,
        subject: message.subject,
        text: message.bodyText,
      });
      await client.outboxMessage.update({ where: { id: message.id }, data: { status: "SENT", sentAt: new Date(), lastError: null } });
      sent++;
    } catch (error) {
      const attempts = message.attempts + 1;
      const reason = error instanceof Error ? error.message : String(error);
      await client.outboxMessage.update({
        where: { id: message.id },
        data: {
          status: "FAILED",
          lastError: reason.slice(0, 500),
          scheduledFor: attempts < MAX_ATTEMPTS ? new Date(Date.now() + attempts * attempts * 5 * 60 * 1000) : null,
        },
      });
      failed++;
    }
  }
  const integration = await client.integration.findUnique({ where: { key: "SMTP" } });
  if (integration) {
    await client.integration.update({
      where: { key: "SMTP" },
      data: failed > 0 && sent === 0
        ? { lastErrorAt: new Date(), lastRunAt: new Date(), status: "ERROR", lastError: "Versand fehlgeschlagen. Details im E-Mail-Ausgang." }
        : { lastSuccessAt: new Date(), lastRunAt: new Date(), status: "CONNECTED", lastError: null },
    });
  }
  return { sent, failed };
}

/** Setzt eine endgültig fehlgeschlagene Nachricht für einen neuen Versuch zurück. */
export async function retryMessage(id: string, client: Db = db): Promise<void> {
  await client.outboxMessage.updateMany({
    where: { id, status: "FAILED" },
    data: { status: "QUEUED", attempts: 0, scheduledFor: null, lastError: null },
  });
}

/** Prüft die SMTP-Verbindung, ohne eine Nachricht zu senden. */
export async function verifySmtp(client: Db = db): Promise<{ ok: boolean; error?: string }> {
  try {
    const transport = await smtpTransport(client);
    await transport.verify();
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Sendet eine Testnachricht unmittelbar über den hinterlegten SMTP-Server – unabhängig von der
 * Betriebsart. Nur für „Test-E-Mail senden“ unter Integrationen; löst keinen Geschäftsvorgang aus.
 */
export async function sendSmtpTest(to: string, client: Db = db): Promise<{ ok: boolean; error?: string; code?: string }> {
  try {
    const agency = await loadAgency(client);
    const transport = await smtpTransport(client);
    await transport.sendMail({
      from: agency.emailFromName ? `"${agency.emailFromName.replace(/"/g, "")}" <${agency.emailFromAddress}>` : agency.emailFromAddress,
      to,
      subject: `Test-E-Mail von ${agency.name}`,
      text: `Diese Nachricht bestätigt, dass der E-Mail-Versand von ${agency.name} über den hinterlegten SMTP-Server funktioniert.\n\nSie wurde von Hand unter Einstellungen → Integrationen ausgelöst.`,
    });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error), code: (error as { code?: string } | null)?.code };
  }
}
