import "server-only";
import { audit } from "@/lib/audit";
import { addDays, addMonths, day as makeDay, formatDay, today } from "@/lib/dates";
import { db, type Db, type Tx } from "@/lib/db";
import { ActionError } from "@/lib/errors";
import { DEFAULT_RETENTION, type Retention } from "@/lib/settings";
import { deleteStoredFile } from "@/lib/storage";
import { logActivity } from "@/server/activity";
import { openCents } from "@/server/billing";
import { archiveCompany, restoreCompany } from "@/server/customers";
import { deactivateUser } from "@/server/users";
import { Prisma } from "@/generated/prisma/client";

// Archivierung, Aufbewahrung und Offboarding.
//
// Grundsätze:
// – Archivieren blendet aus und löscht nichts; alles lässt sich wiederherstellen.
// – Fristen sind einstellbar. Nach Ablauf geschieht nichts von selbst: Die Vorschau zeigt, was
//   betroffen wäre, erst ein bestätigter Lauf (`runRetention`) löscht oder anonymisiert – und
//   steht mit Anzahl je Regel im Protokoll.
// – Ausgestellte Belege (Rechnungen, Stornos, Gutschriften mit PDF und E-Rechnung) und versandte
//   Angebote unterliegen der gesetzlichen Aufbewahrung. Kein Lauf und kein Offboarding löscht sie.
// – Offboarding ist eine Prüfliste mit einzelnen, bewussten Schritten.

export interface DataActor {
  userId: string;
  label: string;
}

// ── Fristen ─────────────────────────────────────────────────────────────────

export interface RetentionConfig extends Retention {
  /** Exportdateien (ZIP) im Dateispeicher: Tage bis zum Löschen der Datei. */
  exportDays: number;
}

export const DEFAULT_RETENTION_CONFIG: RetentionConfig = { ...DEFAULT_RETENTION, exportDays: 30 };

/** Zulässige Spannen. Belege: mindestens 8 Jahre (§ 147 AO für Buchungsbelege), Vorgabe 10. */
export const RETENTION_LIMITS: Record<keyof RetentionConfig, { min: number; max: number }> = {
  documentYears: { min: 8, max: 30 },
  projectFileYears: { min: 1, max: 30 },
  leadMonths: { min: 3, max: 120 },
  outboxDays: { min: 30, max: 3650 },
  exportDays: { min: 1, max: 365 },
};

const CONFIG_KEYS = Object.keys(RETENTION_LIMITS) as (keyof RetentionConfig)[];

function configFrom(raw: unknown): RetentionConfig {
  const stored = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const config = { ...DEFAULT_RETENTION_CONFIG };
  for (const key of CONFIG_KEYS) {
    const value = stored[key];
    if (typeof value === "number" && Number.isInteger(value) && value >= RETENTION_LIMITS[key].min && value <= RETENTION_LIMITS[key].max) config[key] = value;
  }
  return config;
}

export async function loadRetention(client: Db = db): Promise<RetentionConfig> {
  const row = await client.agencySettings.findUnique({ where: { id: "agency" }, select: { retention: true } });
  return configFrom(row?.retention);
}

/** Speichert die Fristen. Andere Angaben im selben Feld (z. B. Sicherheit) bleiben unberührt. */
export async function saveRetention(input: RetentionConfig, actor: DataActor): Promise<{ changed: boolean }> {
  const fieldErrors: Record<string, string> = {};
  for (const key of CONFIG_KEYS) {
    const { min, max } = RETENTION_LIMITS[key];
    if (!Number.isInteger(input[key]) || input[key] < min || input[key] > max) fieldErrors[key] = `Zwischen ${min} und ${max}.`;
  }
  if (Object.keys(fieldErrors).length) throw new ActionError("Bitte prüfen Sie die markierten Fristen.", fieldErrors);
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "AgencySettings" WHERE "id" = 'agency' FOR UPDATE`;
    const row = await tx.agencySettings.findUniqueOrThrow({ where: { id: "agency" }, select: { retention: true } });
    const stored = row.retention && typeof row.retention === "object" && !Array.isArray(row.retention) ? (row.retention as Record<string, unknown>) : {};
    const before = configFrom(stored);
    const changedKeys = CONFIG_KEYS.filter((key) => before[key] !== input[key]);
    if (changedKeys.length === 0) return { changed: false };
    const next = { ...stored };
    for (const key of CONFIG_KEYS) next[key] = input[key];
    await tx.agencySettings.update({ where: { id: "agency" }, data: { retention: next as Prisma.InputJsonValue } });
    await audit(
      {
        actorUserId: actor.userId,
        actorLabel: actor.label,
        action: "retention.updated",
        entityType: "AgencySettings",
        entityId: "agency",
        summary: "Aufbewahrungsfristen geändert",
        before: Object.fromEntries(changedKeys.map((key) => [key, before[key]])),
        after: Object.fromEntries(changedKeys.map((key) => [key, input[key]])),
      },
      tx,
    );
    return { changed: true };
  });
}

// ── Vorschau und Lauf ───────────────────────────────────────────────────────

export const RETENTION_RULES = ["files", "leads", "outbox", "exports", "customers"] as const;
export type RetentionRule = (typeof RETENTION_RULES)[number];

/** Dateiarten, deren Inhalt nach Ablauf gelöscht werden darf. Belege, Freigabenachweise und Markenmaterial gehören nicht dazu. */
export const DELETABLE_FILE_CATEGORIES = ["MATERIAL", "BRIEFING", "DESIGN", "CONTENT", "DOCUMENT", "SCREENSHOT", "ATTACHMENT"];

const ANONYMOUS_LEAD = "Anonymisierte Anfrage";
const ANONYMOUS_CONTACT = "Ehemaliger Kontakt";

export interface RetentionRuleInfo {
  key: RetentionRule;
  label: string;
  /** Frist in Worten, z. B. „3 Jahre nach Abschluss des Auftrags“. */
  period: string;
  /** Was ein bestätigter Lauf tut. */
  effect: string;
  cutoff: Date;
  count: number;
  /** Bis zu acht Beispiele, damit die Vorschau prüfbar ist. */
  samples: string[];
}

export interface RetentionPreview {
  config: RetentionConfig;
  rules: RetentionRuleInfo[];
  /** Belege werden nie gelöscht – nur zur Einordnung. */
  documents: { issued: number; pastPeriod: number; oldest: Date | null; cutoff: Date };
}

function fileWhere(cutoff: Date): Prisma.FileAssetWhereInput {
  return {
    deletedAt: null,
    category: { in: DELETABLE_FILE_CATEGORIES },
    proofVersions: { none: {} },
    brandAssets: { none: {} },
    order: { is: { OR: [{ status: "COMPLETED", completedAt: { lt: cutoff } }, { status: "CANCELLED", updatedAt: { lt: cutoff } }] } },
  };
}

function leadWhere(cutoff: Date): Prisma.LeadWhereInput {
  return { status: { in: ["LOST", "SPAM"] }, companyId: null, companyName: { not: ANONYMOUS_LEAD }, OR: [{ closedAt: { lt: cutoff } }, { closedAt: null, updatedAt: { lt: cutoff } }] };
}

const outboxWhere = (cutoff: Date): Prisma.OutboxMessageWhereInput => ({ status: { not: "QUEUED" }, createdAt: { lt: cutoff } });
const exportWhere = (cutoff: Date): Prisma.FileAssetWhereInput => ({ deletedAt: null, category: "EXPORT", createdAt: { lt: cutoff } });
const customerWhere = (now: Date): Prisma.CompanyWhereInput => ({ archivedAt: { not: null }, deleteAfter: { lte: today(undefined, now) } });

const yearsAgo = (now: Date, years: number) => addMonths(now, -12 * years);

function cutoffs(config: RetentionConfig, now: Date) {
  return { files: yearsAgo(now, config.projectFileYears), leads: addMonths(now, -config.leadMonths), outbox: addDays(now, -config.outboxDays), exports: addDays(now, -config.exportDays), documents: yearsAgo(now, config.documentYears) };
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Was ein Lauf jetzt träfe – ohne etwas zu ändern. */
export async function retentionPreview(client: Db = db, now: Date = new Date()): Promise<RetentionPreview> {
  const config = await loadRetention(client);
  const cut = cutoffs(config, now);
  const [files, fileCount, leads, leadCount, outboxCount, outboxOldest, exports, exportCount, customers, customerCount, issued, pastPeriod, oldest] = await Promise.all([
    client.fileAsset.findMany({ where: fileWhere(cut.files), take: 8, orderBy: { createdAt: "asc" }, select: { originalName: true, order: { select: { number: true } } } }),
    client.fileAsset.count({ where: fileWhere(cut.files) }),
    client.lead.findMany({ where: leadWhere(cut.leads), take: 8, orderBy: { createdAt: "asc" }, select: { companyName: true, closedAt: true, updatedAt: true } }),
    client.lead.count({ where: leadWhere(cut.leads) }),
    client.outboxMessage.count({ where: outboxWhere(cut.outbox) }),
    client.outboxMessage.findFirst({ where: outboxWhere(cut.outbox), orderBy: { createdAt: "asc" }, select: { createdAt: true } }),
    client.fileAsset.findMany({ where: exportWhere(cut.exports), take: 8, orderBy: { createdAt: "asc" }, select: { originalName: true, createdAt: true } }),
    client.fileAsset.count({ where: exportWhere(cut.exports) }),
    client.company.findMany({ where: customerWhere(now), take: 8, orderBy: { deleteAfter: "asc" }, select: { number: true, name: true, deleteAfter: true } }),
    client.company.count({ where: customerWhere(now) }),
    client.invoice.count({ where: { status: { not: "DRAFT" } } }),
    client.invoice.count({ where: { status: { not: "DRAFT" }, issueDate: { lt: cut.documents } } }),
    client.invoice.findFirst({ where: { status: { not: "DRAFT" }, issueDate: { not: null } }, orderBy: { issueDate: "asc" }, select: { issueDate: true } }),
  ]);
  return {
    config,
    documents: { issued, pastPeriod, oldest: oldest?.issueDate ?? null, cutoff: cut.documents },
    rules: [
      {
        key: "files",
        label: "Projektdateien abgeschlossener Aufträge",
        period: `${plural(config.projectFileYears, "Jahr", "Jahre")} nach Abschluss oder Storno des Auftrags`,
        effect: "Der Inhalt der Datei wird aus dem Speicher gelöscht. Name, Größe und Prüfsumme bleiben in der Akte. Belege, zur Freigabe vorgelegte Fassungen und Markenmaterial bleiben erhalten.",
        cutoff: cut.files,
        count: fileCount,
        samples: files.map((f) => `${f.order?.number ?? "–"} · ${f.originalName}`),
      },
      {
        key: "leads",
        label: "Anfragen ohne Auftrag",
        period: `${plural(config.leadMonths, "Monat", "Monate")} nach Absage`,
        effect: "Name, E-Mail-Adresse, Telefonnummer und Nachricht werden entfernt. Die Anfrage bleibt ohne Personenbezug für die Auswertung bestehen.",
        cutoff: cut.leads,
        count: leadCount,
        samples: leads.map((l) => `${l.companyName} · abgesagt ${formatDay(l.closedAt ?? l.updatedAt)}`),
      },
      {
        key: "outbox",
        label: "Versandte und zurückgehaltene E-Mails",
        period: `${plural(config.outboxDays, "Tag", "Tage")} nach dem Versand`,
        effect: "Die Kopien im Postausgang und im Testpostfach werden gelöscht. Der Verlauf in den Akten bleibt.",
        cutoff: cut.outbox,
        count: outboxCount,
        samples: outboxOldest ? [`älteste vom ${formatDay(outboxOldest.createdAt)}`] : [],
      },
      {
        key: "exports",
        label: "Exportdateien",
        period: `${plural(config.exportDays, "Tag", "Tage")} nach dem Export`,
        effect: "Die ZIP-Datei wird aus dem Speicher gelöscht. Der Protokolleintrag zum Export bleibt.",
        cutoff: cut.exports,
        count: exportCount,
        samples: exports.map((f) => `${f.originalName} · ${formatDay(f.createdAt)}`),
      },
      {
        key: "customers",
        label: "Archivierte Kunden nach Ablauf der Aufbewahrung",
        period: `${plural(config.documentYears, "Jahr", "Jahre")} nach dem Jahr des Offboardings`,
        effect: "Ansprechpartner werden anonymisiert, Portalzugänge und Einladungen gelöscht, Notizen und hinterlegte Angaben entfernt. Aufträge und ausgestellte Belege bleiben unverändert.",
        cutoff: today(undefined, now),
        count: customerCount,
        samples: customers.map((c) => `${c.number} · ${c.name} · fällig seit ${formatDay(c.deleteAfter)}`),
      },
    ],
  };
}

/** Entfernt den Personenbezug eines Kunden. Aufträge und Belege bleiben, wie sie sind. */
async function anonymizeCompany(tx: Tx, companyId: string): Promise<void> {
  const contacts = await tx.contact.findMany({ where: { companyId }, select: { id: true, archivedAt: true, user: { select: { id: true } } } });
  const contactIds = contacts.map((c) => c.id);
  const userIds = contacts.map((c) => c.user?.id).filter((id): id is string => !!id);
  for (const userId of userIds) {
    await tx.session.deleteMany({ where: { userId } });
    await tx.account.deleteMany({ where: { userId } });
    await tx.twoFactor.deleteMany({ where: { userId } });
    await tx.notification.deleteMany({ where: { userId } });
    await tx.user.update({ where: { id: userId }, data: { name: ANONYMOUS_CONTACT, email: `geloescht-${userId}@anonym.invalid`, active: false, phone: null, image: null } });
  }
  await tx.invitation.deleteMany({ where: { contactId: { in: contactIds } } });
  const now = new Date();
  await tx.contact.updateMany({ where: { companyId }, data: { salutation: null, firstName: "", lastName: ANONYMOUS_CONTACT, email: null, phone: null, mobile: null, position: null, notes: null, responsibilities: [], isPrimary: false } });
  await tx.contact.updateMany({ where: { companyId, archivedAt: null }, data: { archivedAt: now } });
  await tx.activity.updateMany({ where: { authorContactId: { in: contactIds } }, data: { authorLabel: ANONYMOUS_CONTACT } });
  await tx.ticket.updateMany({ where: { companyId, reporterContactId: { in: contactIds } }, data: { reporterLabel: ANONYMOUS_CONTACT } });
  await tx.lead.updateMany({ where: { companyId }, data: { contactName: "", email: null, phone: null, message: null, answers: Prisma.DbNull } });
  await tx.outboxMessage.deleteMany({ where: { companyId } });
  await tx.companyFact.deleteMany({ where: { companyId } });
  await tx.company.update({ where: { id: companyId }, data: { notes: null, deleteAfter: null } });
}

export interface RetentionRunResult {
  counts: Record<RetentionRule, number>;
  total: number;
}

/**
 * Führt die gewählten Regeln aus. `expected` sind die Anzahlen aus der Vorschau, die die Person
 * bestätigt hat – weichen sie ab, geschieht nichts. Ein zweiter Lauf findet nichts mehr.
 */
export async function runRetention(input: { rules: RetentionRule[]; expected: Partial<Record<RetentionRule, number>> }, actor: DataActor, now: Date = new Date()): Promise<RetentionRunResult> {
  const rules = RETENTION_RULES.filter((rule) => input.rules.includes(rule));
  if (rules.length === 0) throw new ActionError("Bitte wählen Sie mindestens eine Regel aus.");
  const storageKeys: string[] = [];
  const counts: Record<RetentionRule, number> = { files: 0, leads: 0, outbox: 0, exports: 0, customers: 0 };
  await db.$transaction(
    async (tx) => {
      const preview = await retentionPreview(tx, now);
      for (const rule of rules) {
        const info = preview.rules.find((r) => r.key === rule);
        if (!info || input.expected[rule] !== info.count) throw new ActionError("Die Vorschau ist nicht mehr aktuell. Bitte prüfen Sie die Zahlen erneut und bestätigen Sie dann.");
      }
      const cut = cutoffs(preview.config, now);
      if (rules.includes("files")) {
        const files = await tx.fileAsset.findMany({ where: fileWhere(cut.files), select: { id: true, storageKey: true } });
        await tx.fileAsset.updateMany({ where: { id: { in: files.map((f) => f.id) } }, data: { deletedAt: now } });
        storageKeys.push(...files.map((f) => f.storageKey));
        counts.files = files.length;
      }
      if (rules.includes("leads")) {
        const result = await tx.lead.updateMany({ where: leadWhere(cut.leads), data: { companyName: ANONYMOUS_LEAD, contactName: "", email: null, phone: null, website: null, message: null, answers: Prisma.DbNull, sourceDetail: null, lostNote: null, dedupeKey: null } });
        counts.leads = result.count;
      }
      if (rules.includes("outbox")) counts.outbox = (await tx.outboxMessage.deleteMany({ where: outboxWhere(cut.outbox) })).count;
      if (rules.includes("exports")) {
        const files = await tx.fileAsset.findMany({ where: exportWhere(cut.exports), select: { id: true, storageKey: true } });
        await tx.fileAsset.updateMany({ where: { id: { in: files.map((f) => f.id) } }, data: { deletedAt: now } });
        storageKeys.push(...files.map((f) => f.storageKey));
        counts.exports = files.length;
      }
      if (rules.includes("customers")) {
        const companies = await tx.company.findMany({ where: customerWhere(now), select: { id: true, name: true, number: true } });
        for (const company of companies) {
          await anonymizeCompany(tx, company.id);
          await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "company.anonymized", entityType: "Company", entityId: company.id, companyId: company.id, summary: `Personenbezogene Angaben zu ${company.name} (${company.number}) nach Ablauf der Aufbewahrung entfernt` }, tx);
        }
        counts.customers = companies.length;
      }
      await audit(
        {
          actorUserId: actor.userId,
          actorLabel: actor.label,
          action: "retention.run",
          entityType: "AgencySettings",
          entityId: "agency",
          summary: `Aufbewahrungslauf bestätigt: ${counts.files} Dateien, ${counts.leads} Anfragen, ${counts.outbox} E-Mails, ${counts.exports} Exportdateien, ${counts.customers} Kunden`,
          after: { rules, counts, config: preview.config },
        },
        tx,
      );
    },
    { timeout: 60000 },
  );
  // Dateiinhalte erst nach erfolgreicher Buchung entfernen.
  for (const key of storageKeys) await deleteStoredFile(key).catch(() => undefined);
  return { counts, total: Object.values(counts).reduce((sum, n) => sum + n, 0) };
}

// ── Archiv ──────────────────────────────────────────────────────────────────

/** Archiviert einen abgeschlossenen oder stornierten Auftrag: aus den Listen ausgeblendet, nichts gelöscht. */
export async function archiveOrder(orderId: string, actor: DataActor): Promise<{ changed: boolean }> {
  const order = await db.order.findUnique({ where: { id: orderId }, select: { id: true, number: true, status: true, archivedAt: true, companyId: true } });
  if (!order) throw new ActionError("Der Auftrag wurde nicht gefunden.");
  if (order.archivedAt) return { changed: false };
  if (order.status !== "COMPLETED" && order.status !== "CANCELLED") throw new ActionError(`${order.number} läuft noch. Archivieren lässt sich nur ein abgeschlossener oder stornierter Auftrag.`);
  await db.$transaction(async (tx) => {
    await tx.order.update({ where: { id: order.id }, data: { archivedAt: new Date() } });
    await logActivity({ type: "STATUS", title: "Auftrag archiviert", orderId: order.id, companyId: order.companyId, authorUserId: actor.userId, authorLabel: actor.label }, tx);
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "order.archived", entityType: "Order", entityId: order.id, orderId: order.id, companyId: order.companyId, summary: `Auftrag ${order.number} archiviert`, before: { archived: false }, after: { archived: true } }, tx);
  });
  return { changed: true };
}

export async function restoreOrder(orderId: string, actor: DataActor): Promise<{ changed: boolean }> {
  const order = await db.order.findUnique({ where: { id: orderId }, select: { id: true, number: true, archivedAt: true, companyId: true } });
  if (!order) throw new ActionError("Der Auftrag wurde nicht gefunden.");
  if (!order.archivedAt) return { changed: false };
  await db.$transaction(async (tx) => {
    await tx.order.update({ where: { id: order.id }, data: { archivedAt: null } });
    await logActivity({ type: "STATUS", title: "Auftrag aus dem Archiv geholt", orderId: order.id, companyId: order.companyId, authorUserId: actor.userId, authorLabel: actor.label }, tx);
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "order.restored", entityType: "Order", entityId: order.id, orderId: order.id, companyId: order.companyId, summary: `Auftrag ${order.number} aus dem Archiv geholt`, before: { archived: true }, after: { archived: false } }, tx);
  });
  return { changed: true };
}

/** Holt einen Kunden aus dem Archiv zurück; ein abgeschlossenes Offboarding und sein Löschdatum entfallen. */
export async function restoreArchivedCompany(companyId: string, actor: DataActor) {
  const company = await restoreCompany(companyId, actor);
  if (company.offboardingAt || company.deleteAfter) await db.company.update({ where: { id: companyId }, data: { offboardingAt: null, deleteAfter: null } });
  return company;
}

// ── Offboarding eines Kunden ────────────────────────────────────────────────

const OPEN_ORDER_STATES = ["PREPARING", "ACTIVE", "PAUSED"] as const;
const RUNNING_CONTRACT_STATES = ["DRAFT", "ACTIVE", "PAUSED"] as const;

export interface CustomerOffboardingCheck {
  company: { id: string; number: string; name: string; archivedAt: Date | null; offboardingAt: Date | null; deleteAfter: Date | null };
  openOrders: { id: string; number: string; title: string; status: string }[];
  runningContracts: { id: string; number: string; title: string; orderId: string; endDate: Date | null }[];
  openInvoices: { id: string; number: string | null; dueDate: Date | null; openCents: number }[];
  invoiceDrafts: number;
  /** Kontakte, die sich noch im Kundenportal anmelden können. */
  portalAccess: { contactId: string; name: string; email: string | null }[];
  pendingInvitations: number;
  /** Letzter Kundenexport seit Beginn des Offboardings (oder überhaupt, solange es nicht begonnen hat). */
  lastExport: { at: Date; by: string | null; internal: boolean } | null;
  /** Schritte, die das Abschließen verhindern. */
  blocking: string[];
  /** Wann die Aufbewahrung nach heutigem Stand endet. */
  retentionEnds: Date;
}

/** Aufbewahrung beginnt mit dem Schluss des Kalenderjahres. */
export function retentionEnd(from: Date, years: number): Date {
  return makeDay(from.getUTCFullYear() + years + 1, 1, 1);
}

export async function customerOffboardingCheck(client: Db, companyId: string, now: Date = new Date()): Promise<CustomerOffboardingCheck> {
  const company = await client.company.findUnique({ where: { id: companyId }, select: { id: true, number: true, name: true, archivedAt: true, offboardingAt: true, deleteAfter: true } });
  if (!company) throw new ActionError("Der Kunde wurde nicht gefunden.");
  const [config, openOrders, runningContracts, invoices, invoiceDrafts, contacts, pendingInvitations, lastExport] = await Promise.all([
    loadRetention(client),
    client.order.findMany({ where: { companyId, status: { in: [...OPEN_ORDER_STATES] } }, orderBy: { number: "asc" }, select: { id: true, number: true, title: true, status: true } }),
    client.contract.findMany({ where: { companyId, status: { in: [...RUNNING_CONTRACT_STATES] } }, orderBy: { number: "asc" }, select: { id: true, number: true, title: true, orderId: true, endDate: true } }),
    client.invoice.findMany({ where: { companyId, status: { in: ["ISSUED", "PARTIALLY_PAID"] } }, orderBy: { dueDate: "asc" }, select: { id: true, number: true, dueDate: true, grossCents: true, paidCents: true, creditedCents: true, status: true, type: true } }),
    client.invoice.count({ where: { companyId, status: "DRAFT" } }),
    client.contact.findMany({ where: { companyId, user: { is: { active: true } } }, orderBy: { lastName: "asc" }, select: { id: true, firstName: true, lastName: true, email: true } }),
    client.invitation.count({ where: { contactId: { in: (await client.contact.findMany({ where: { companyId }, select: { id: true } })).map((c) => c.id) }, acceptedAt: null, revokedAt: null, expiresAt: { gt: now } } }),
    client.auditLog.findFirst({ where: { action: "export.customer", companyId }, orderBy: { at: "desc" } }),
  ]);
  const openInvoices = invoices.map((i) => ({ id: i.id, number: i.number, dueDate: i.dueDate, openCents: openCents(i) })).filter((i) => i.openCents > 0);
  const exportCounts = lastExport && (!company.offboardingAt || lastExport.at >= company.offboardingAt) ? lastExport : null;
  const blocking: string[] = [];
  if (openOrders.length) blocking.push(`${plural(openOrders.length, "laufender Auftrag", "laufende Aufträge")}: zuerst abschließen oder stornieren`);
  if (runningContracts.length) blocking.push(`${plural(runningContracts.length, "laufender Vertrag", "laufende Verträge")}: zuerst kündigen oder beenden`);
  if (invoiceDrafts) blocking.push(`${plural(invoiceDrafts, "Rechnungsentwurf", "Rechnungsentwürfe")}: ausstellen oder verwerfen`);
  if (contacts.length || pendingInvitations) blocking.push("Portalzugänge sind noch aktiv");
  if (!exportCounts) blocking.push("Es gibt noch keinen Kundenexport aus diesem Offboarding");
  return {
    company,
    openOrders,
    runningContracts,
    openInvoices,
    invoiceDrafts,
    portalAccess: contacts.map((c) => ({ contactId: c.id, name: `${c.firstName} ${c.lastName}`.trim(), email: c.email })),
    pendingInvitations,
    lastExport: exportCounts ? { at: exportCounts.at, by: exportCounts.actorLabel, internal: (exportCounts.after as { internal?: boolean } | null)?.internal === true } : null,
    blocking,
    retentionEnds: retentionEnd(now, config.documentYears),
  };
}

/** Beginnt das Offboarding: Ab jetzt zählt die Prüfliste. Ändert sonst nichts. */
export async function startCustomerOffboarding(companyId: string, actor: DataActor): Promise<{ changed: boolean }> {
  const company = await db.company.findUnique({ where: { id: companyId }, select: { id: true, name: true, archivedAt: true, offboardingAt: true } });
  if (!company) throw new ActionError("Der Kunde wurde nicht gefunden.");
  if (company.archivedAt) throw new ActionError(`${company.name} ist bereits archiviert.`);
  if (company.offboardingAt) return { changed: false };
  await db.$transaction(async (tx) => {
    await tx.company.update({ where: { id: companyId }, data: { offboardingAt: new Date() } });
    await logActivity({ type: "STATUS", title: "Offboarding begonnen", companyId, authorUserId: actor.userId, authorLabel: actor.label }, tx);
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "company.offboarding_started", entityType: "Company", entityId: companyId, companyId, summary: `Offboarding von ${company.name} begonnen` }, tx);
  });
  return { changed: true };
}

export async function cancelCustomerOffboarding(companyId: string, actor: DataActor): Promise<{ changed: boolean }> {
  const company = await db.company.findUnique({ where: { id: companyId }, select: { id: true, name: true, archivedAt: true, offboardingAt: true } });
  if (!company) throw new ActionError("Der Kunde wurde nicht gefunden.");
  if (!company.offboardingAt || company.archivedAt) return { changed: false };
  await db.$transaction(async (tx) => {
    await tx.company.update({ where: { id: companyId }, data: { offboardingAt: null } });
    await logActivity({ type: "STATUS", title: "Offboarding abgebrochen", body: "Bereits gesperrte Portalzugänge bleiben gesperrt, bis sie in der Kundenakte wieder freigegeben werden.", companyId, authorUserId: actor.userId, authorLabel: actor.label }, tx);
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "company.offboarding_cancelled", entityType: "Company", entityId: companyId, companyId, summary: `Offboarding von ${company.name} abgebrochen` }, tx);
  });
  return { changed: true };
}

/** Sperrt alle Portalzugänge des Kunden, beendet Sitzungen und zieht offene Einladungen zurück. */
export async function revokeCustomerPortalAccess(companyId: string, actor: DataActor): Promise<{ locked: number; invitations: number }> {
  const company = await db.company.findUnique({ where: { id: companyId }, select: { id: true, name: true } });
  if (!company) throw new ActionError("Der Kunde wurde nicht gefunden.");
  return db.$transaction(async (tx) => {
    const contacts = await tx.contact.findMany({ where: { companyId }, select: { id: true, firstName: true, lastName: true, user: { select: { id: true, active: true } } } });
    const active = contacts.filter((c) => c.user?.active);
    const userIds = active.map((c) => c.user!.id);
    if (userIds.length) {
      await tx.user.updateMany({ where: { id: { in: userIds } }, data: { active: false } });
      await tx.session.deleteMany({ where: { userId: { in: userIds } } });
    }
    const invitations = await tx.invitation.updateMany({ where: { contactId: { in: contacts.map((c) => c.id) }, acceptedAt: null, revokedAt: null }, data: { revokedAt: new Date() } });
    if (userIds.length === 0 && invitations.count === 0) return { locked: 0, invitations: 0 };
    const names = active.map((c) => `${c.firstName} ${c.lastName}`.trim());
    await logActivity({ type: "SYSTEM", title: "Portalzugänge gesperrt", body: names.length ? `Gesperrt: ${names.join(", ")}` : "Offene Einladungen zurückgezogen", companyId, authorUserId: actor.userId, authorLabel: actor.label }, tx);
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "portal_access.locked_all", entityType: "Company", entityId: companyId, companyId, summary: `Portalzugänge von ${company.name} gesperrt (${names.length} Konten, ${invitations.count} Einladungen)`, after: { contacts: active.map((c) => c.id), invitations: invitations.count } }, tx);
    return { locked: userIds.length, invitations: invitations.count };
  });
}

/**
 * Schließt das Offboarding ab: Der Kunde wird archiviert und bekommt das Datum, ab dem seine
 * personenbezogenen Angaben entfernt werden dürfen. Offene Rechnungen müssen ausdrücklich
 * bestätigt werden – sie bleiben offen und in den Finanzen sichtbar.
 */
export async function completeCustomerOffboarding(input: { companyId: string; acceptOpenInvoices?: boolean }, actor: DataActor, now: Date = new Date()): Promise<{ changed: boolean; deleteAfter: Date | null }> {
  const check = await customerOffboardingCheck(db, input.companyId, now);
  if (check.company.archivedAt) return { changed: false, deleteAfter: check.company.deleteAfter };
  if (!check.company.offboardingAt) throw new ActionError("Beginnen Sie zuerst das Offboarding.");
  if (check.blocking.length) throw new ActionError(`Noch offen: ${check.blocking.join("; ")}.`);
  if (check.openInvoices.length && !input.acceptOpenInvoices) throw new ActionError(`Es gibt ${plural(check.openInvoices.length, "offene Rechnung", "offene Rechnungen")}. Bestätigen Sie, dass der Kunde trotzdem archiviert werden soll.`, { acceptOpenInvoices: "Bitte bestätigen." });
  await archiveCompany(input.companyId, actor);
  const deleteAfter = check.retentionEnds;
  await db.company.update({ where: { id: input.companyId }, data: { deleteAfter } });
  await audit({
    actorUserId: actor.userId,
    actorLabel: actor.label,
    action: "company.offboarded",
    entityType: "Company",
    entityId: input.companyId,
    companyId: input.companyId,
    summary: `Offboarding von ${check.company.name} abgeschlossen. Aufbewahrung bis ${formatDay(addDays(deleteAfter, -1))}`,
    after: { deleteAfter, openInvoices: check.openInvoices.length },
  });
  return { changed: true, deleteAfter };
}

// ── Offboarding eines Mitarbeitenden ────────────────────────────────────────

export interface StaffOffboardingCheck {
  user: { id: string; name: string; email: string; active: boolean; role: string };
  openTasks: number;
  ledOrders: { id: string; number: string; title: string }[];
  nextSteps: number;
  managedCompanies: number;
  openLeads: number;
  contracts: number;
  tickets: number;
  commitments: number;
  sessions: number;
  /** Summe aller Zuständigkeiten, die übergeben werden müssen. */
  total: number;
}

const OPEN_TASKS = ["TODO", "DOING", "REVIEW"] as const;

function staffWork(userId: string) {
  return {
    tasks: { assigneeId: userId, status: { in: [...OPEN_TASKS] } } satisfies Prisma.TaskWhereInput,
    orders: { leadUserId: userId, status: { in: [...OPEN_ORDER_STATES] } } satisfies Prisma.OrderWhereInput,
    nextSteps: { nextStepOwnerId: userId, status: { in: [...OPEN_ORDER_STATES] } } satisfies Prisma.OrderWhereInput,
    companies: { accountManagerId: userId, archivedAt: null } satisfies Prisma.CompanyWhereInput,
    leads: { ownerId: userId, status: "OPEN" } satisfies Prisma.LeadWhereInput,
    contracts: { responsibleUserId: userId, status: { in: [...RUNNING_CONTRACT_STATES] } } satisfies Prisma.ContractWhereInput,
    tickets: { assigneeId: userId, status: { notIn: ["RESOLVED", "CLOSED"] } } satisfies Prisma.TicketWhereInput,
    commitments: { ownerUserId: userId, doneAt: null, type: "COMMITMENT" } satisfies Prisma.ActivityWhereInput,
  };
}

export async function staffOffboardingCheck(client: Db, userId: string): Promise<StaffOffboardingCheck> {
  const user = await client.user.findFirst({ where: { id: userId, role: { not: "CLIENT" } }, select: { id: true, name: true, email: true, active: true, role: true } });
  if (!user) throw new ActionError("Das Benutzerkonto wurde nicht gefunden.");
  const w = staffWork(userId);
  const [openTasks, ledOrders, nextSteps, managedCompanies, openLeads, contracts, tickets, commitments, sessions] = await Promise.all([
    client.task.count({ where: w.tasks }),
    client.order.findMany({ where: w.orders, orderBy: { number: "asc" }, select: { id: true, number: true, title: true } }),
    client.order.count({ where: w.nextSteps }),
    client.company.count({ where: w.companies }),
    client.lead.count({ where: w.leads }),
    client.contract.count({ where: w.contracts }),
    client.ticket.count({ where: w.tickets }),
    client.activity.count({ where: w.commitments }),
    client.session.count({ where: { userId, expiresAt: { gt: new Date() } } }),
  ]);
  return { user, openTasks, ledOrders, nextSteps, managedCompanies, openLeads, contracts, tickets, commitments, sessions, total: openTasks + ledOrders.length + nextSteps + managedCompanies + openLeads + contracts + tickets + commitments };
}

export interface HandoverCounts {
  tasks: number;
  orders: number;
  nextSteps: number;
  companies: number;
  leads: number;
  contracts: number;
  tickets: number;
  commitments: number;
}

/** Übergibt alle offenen Zuständigkeiten einer Person an eine andere. Erledigtes bleibt, wie es war. */
export async function handOverWork(input: { fromUserId: string; toUserId: string }, actor: DataActor): Promise<HandoverCounts> {
  if (input.fromUserId === input.toUserId) throw new ActionError("Bitte wählen Sie eine andere Person für die Übergabe.", { toUserId: "Andere Person wählen." });
  const [from, to] = await Promise.all([
    db.user.findFirst({ where: { id: input.fromUserId, role: { not: "CLIENT" } }, select: { id: true, name: true } }),
    db.user.findFirst({ where: { id: input.toUserId, active: true, role: { notIn: ["CLIENT", "FREELANCER"] } }, select: { id: true, name: true } }),
  ]);
  if (!from) throw new ActionError("Das Benutzerkonto wurde nicht gefunden.");
  if (!to) throw new ActionError("Übernehmen kann nur eine aktive Person aus der Agentur.", { toUserId: "Bitte eine aktive Person wählen." });
  const w = staffWork(from.id);
  return db.$transaction(async (tx) => {
    const orders = await tx.order.findMany({ where: w.orders, select: { id: true } });
    const counts: HandoverCounts = {
      tasks: (await tx.task.updateMany({ where: w.tasks, data: { assigneeId: to.id } })).count,
      orders: orders.length,
      nextSteps: (await tx.order.updateMany({ where: w.nextSteps, data: { nextStepOwnerId: to.id } })).count,
      companies: (await tx.company.updateMany({ where: w.companies, data: { accountManagerId: to.id } })).count,
      leads: (await tx.lead.updateMany({ where: w.leads, data: { ownerId: to.id } })).count,
      contracts: (await tx.contract.updateMany({ where: w.contracts, data: { responsibleUserId: to.id } })).count,
      tickets: (await tx.ticket.updateMany({ where: w.tickets, data: { assigneeId: to.id } })).count,
      commitments: (await tx.activity.updateMany({ where: w.commitments, data: { ownerUserId: to.id } })).count,
    };
    for (const order of orders) {
      await tx.order.update({ where: { id: order.id }, data: { leadUserId: to.id } });
      await logActivity({ type: "SYSTEM", title: `Verantwortung übergeben: ${from.name} → ${to.name}`, orderId: order.id, authorUserId: actor.userId, authorLabel: actor.label }, tx);
    }
    const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
    if (total > 0) {
      await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "user.work_handed_over", entityType: "User", entityId: from.id, summary: `Zuständigkeiten von ${from.name} an ${to.name} übergeben (${counts.tasks} Aufgaben, ${counts.orders} Aufträge, ${counts.companies} Kunden)`, after: { toUserId: to.id, counts } }, tx);
    }
    return counts;
  });
}

/** Sperrt das Konto – erst, wenn nichts Offenes mehr an der Person hängt. */
export async function completeStaffOffboarding(input: { userId: string }, actor: DataActor): Promise<{ changed: boolean }> {
  const check = await staffOffboardingCheck(db, input.userId);
  if (check.total > 0) throw new ActionError(`An ${check.user.name} hängen noch ${plural(check.total, "offene Zuständigkeit", "offene Zuständigkeiten")}. Übergeben Sie diese zuerst.`);
  return deactivateUser({ userId: input.userId }, actor);
}
