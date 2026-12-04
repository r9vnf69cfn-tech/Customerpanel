import "server-only";
import type { Prisma } from "@/generated/prisma/client";
import { companyScope, orderScope, type PortalViewer } from "@/lib/access";
import { audit } from "@/lib/audit";
import { addDays, daysBetween, formatDay, formatDayShort, formatInstant, formatPeriod, isoDay, isoWeek, parseDay, startOfWeek } from "@/lib/dates";
import { db, type Db } from "@/lib/db";
import { ActionError, assertVersion } from "@/lib/errors";
import { formatDuration, formatMoney } from "@/lib/money";
import { loadAgency } from "@/lib/settings";
import type { SessionUser } from "@/lib/session";
import { logActivity } from "@/server/activity";
import { addressSnapshot, agencySnapshot, recipientLines } from "@/server/documents/build";
import type { DocTable, DocumentData } from "@/server/documents/types";
import { queueMail } from "@/server/mail";

// Kundenberichte: je Kunde/Auftrag und Zeitraum ein Bericht mit Geschäftsziel, Kennzahlen,
// geleisteter Arbeit, Erkenntnissen, nächsten Maßnahmen und erforderlichen Entscheidungen.
//
// Solange ein Bericht Entwurf ist, werden die Kennzahlen bei jedem Aufruf aus den Tageswerten
// (`MetricDaily`) gerechnet. Mit der bewussten Veröffentlichung wird der Stand festgehalten
// (`content.snapshot`, `dataAsOf`): Portal und PDF zeigen ausschließlich diesen Stand – spätere
// Importe oder Korrekturen ändern einen veröffentlichten Bericht nicht.
//
// Fehlende Werte bleiben fehlend: Ein Tag ohne Messwert zählt nicht als 0, sondern wird als
// fehlender Tag ausgewiesen; eine Summe ohne einen einzigen bekannten Tag ist leer.

export interface ReportActor {
  userId: string;
  label: string;
}

export const REPORT_STATUS: Record<string, string> = { DRAFT: "Entwurf", PUBLISHED: "Veröffentlicht" };

// ── Kennzahlen ──────────────────────────────────────────────────────────────

export type ReportPlatform = "WEBSITE" | "GOOGLE_ADS" | "META_ADS";
export const REPORT_PLATFORMS: ReportPlatform[] = ["WEBSITE", "GOOGLE_ADS", "META_ADS"];
export const REPORT_PLATFORM_LABEL: Record<ReportPlatform, string> = { WEBSITE: "Website", GOOGLE_ADS: "Google Ads", META_ADS: "Meta Ads" };

export const KPI_FIELDS = ["sessions", "impressions", "reach", "clicks", "costCents", "conversions", "conversionValueCents"] as const;
export type KpiField = (typeof KPI_FIELDS)[number];
export const KPI_LABEL: Record<KpiField, string> = {
  sessions: "Sitzungen",
  impressions: "Impressionen",
  reach: "Reichweite",
  clicks: "Klicks",
  costCents: "Werbekosten",
  conversions: "Conversions",
  conversionValueCents: "Conversion-Wert",
};
const SOURCE_LABEL: Record<string, string> = { MANUAL: "von Hand gepflegt", CSV: "CSV-Import", API: "Kontoverbindung" };

export const ATTRIBUTION_NOTE =
  "Jede Plattform schreibt sich Conversions nach eigenen Regeln zu. Dieselbe Anfrage kann deshalb bei Website, Google Ads und Meta Ads gleichzeitig gezählt sein – die Werte lassen sich nicht zu einer Gesamtzahl addieren.";

/** Summe eines Messwerts über einen Zeitraum. `value` ist `null`, wenn kein einziger Tag bekannt ist. */
export interface KpiValue {
  value: number | null;
  /** Tage des Zeitraums, für die der Wert fehlt (kein Tageswert oder Wert unbekannt). */
  missingDays: number;
}

export type KpiValues = Record<KpiField, KpiValue>;

export interface KpiBucket {
  from: string;
  to: string;
  label: string;
  values: KpiValues;
}

export interface MetricRow {
  date: Date;
  scopeKey: string;
  entityKey: string;
  source: string;
  sessions: number | null;
  impressions: number | null;
  reach: number | null;
  clicks: number | null;
  costCents: number | null;
  conversions: number | null;
  conversionValueCents: number | null;
}

export interface MetricSummary {
  days: number;
  daysWithData: number;
  firstDate: string | null;
  lastDate: string | null;
  sources: string[];
  totals: KpiValues;
  buckets: KpiBucket[];
  /** Messwerte, für die im Zeitraum mindestens ein Tageswert bekannt ist. */
  fields: KpiField[];
}

type DayValues = Record<KpiField, number | null>;

/**
 * Tageswerte je Tag. Je Konto zählen die Kampagnenzeilen eines Tages, sonst die Kontozeile (nie
 * beides). Fehlt ein Wert bei einer der Zeilen, ist die Tagessumme dieses Kontos unbekannt.
 */
function dayValues(rows: MetricRow[]): Map<string, DayValues> {
  const perScopeDay = new Map<string, MetricRow[]>();
  for (const row of rows) {
    const key = `${row.scopeKey}|${isoDay(row.date)}`;
    perScopeDay.set(key, [...(perScopeDay.get(key) ?? []), row]);
  }
  const days = new Map<string, DayValues>();
  for (const [key, list] of perScopeDay) {
    const date = key.slice(key.lastIndexOf("|") + 1);
    const detailed = list.filter((r) => r.entityKey !== "");
    const used = detailed.length ? detailed : list;
    const target = days.get(date) ?? ({ sessions: null, impressions: null, reach: null, clicks: null, costCents: null, conversions: null, conversionValueCents: null } as DayValues);
    for (const field of KPI_FIELDS) {
      if (used.some((r) => r[field] === null)) continue; // unvollständig = unbekannt
      const sum = used.reduce((total, r) => total + (r[field] ?? 0), 0);
      target[field] = (target[field] ?? 0) + sum;
    }
    days.set(date, target);
  }
  return days;
}

function sumRange(days: Map<string, DayValues>, from: Date, to: Date): KpiValues {
  const out = {} as KpiValues;
  for (const field of KPI_FIELDS) out[field] = { value: null, missingDays: 0 };
  for (let d = from; d.getTime() <= to.getTime(); d = addDays(d, 1)) {
    const values = days.get(isoDay(d));
    for (const field of KPI_FIELDS) {
      const v = values ? values[field] : null;
      if (v === null) out[field].missingDays++;
      else out[field].value = (out[field].value ?? 0) + v;
    }
  }
  return out;
}

/** Verdichtet Tageswerte einer Quelle für einen Zeitraum: Summen, Verlauf (Tage oder Wochen) und Datenstand. */
export function summarizeMetrics(rows: MetricRow[], from: Date, to: Date): MetricSummary {
  const inRange = rows.filter((r) => r.date.getTime() >= from.getTime() && r.date.getTime() <= to.getTime());
  const days = dayValues(inRange);
  const dates = [...days.keys()].sort();
  const length = daysBetween(from, to) + 1;
  const buckets: KpiBucket[] = [];
  if (length <= 14) {
    for (let d = from; d.getTime() <= to.getTime(); d = addDays(d, 1)) buckets.push({ from: isoDay(d), to: isoDay(d), label: formatDayShort(d), values: sumRange(days, d, d) });
  } else {
    for (let start = from; start.getTime() <= to.getTime(); ) {
      const weekEnd = addDays(startOfWeek(start), 6);
      const end = weekEnd.getTime() > to.getTime() ? to : weekEnd;
      buckets.push({ from: isoDay(start), to: isoDay(end), label: `KW ${isoWeek(start)}`, values: sumRange(days, start, end) });
      start = addDays(end, 1);
    }
  }
  const totals = sumRange(days, from, to);
  return {
    days: length,
    daysWithData: dates.length,
    firstDate: dates[0] ?? null,
    lastDate: dates[dates.length - 1] ?? null,
    sources: [...new Set(inRange.map((r) => r.source))].sort(),
    totals,
    buckets,
    fields: KPI_FIELDS.filter((f) => totals[f].value !== null),
  };
}

export interface PlatformKpis extends MetricSummary {
  platform: ReportPlatform;
  label: string;
  accounts: string[];
  sourceLabels: string[];
  /** Letzte Änderung an den Tageswerten des Zeitraums (ISO-Zeitpunkt). */
  updatedAt: string | null;
  /** Summen des gleich langen Zeitraums davor; `null`, wenn es dort keine Werte gibt. */
  previous: KpiValues | null;
}

export interface ReportEvent {
  id: string;
  date: string;
  kind: string;
  title: string;
  note: string | null;
}

export interface ReportMetrics {
  from: string;
  to: string;
  previousFrom: string;
  previousTo: string;
  platforms: PlatformKpis[];
  /** Quellen, die zum Auftrag gehören, für die im Zeitraum aber nichts vorliegt. */
  missing: { platform: ReportPlatform; label: string; reason: string }[];
  events: ReportEvent[];
  /** Zeitpunkt, zu dem die Zahlen gerechnet wurden (ISO). */
  computedAt: string;
}

export const EVENT_KINDS = ["Relaunch", "Tracking", "Budget", "Kampagne", "Störung", "Sonstiges"] as const;

/** Kennzahlen eines Berichts aus den Tageswerten, mit Vorzeitraum, Datenstand und Ereignissen. */
export async function loadReportMetrics(report: { companyId: string; orderId: string | null; periodStart: Date; periodEnd: Date }, client: Db = db): Promise<ReportMetrics> {
  const from = report.periodStart;
  const to = report.periodEnd;
  const length = daysBetween(from, to) + 1;
  const previousTo = addDays(from, -1);
  const previousFrom = addDays(from, -length);
  const owner: Prisma.MetricDailyWhereInput = report.orderId
    ? { OR: [{ orderItem: { is: { orderId: report.orderId } } }, { adsAccount: { is: { links: { some: { orderItem: { orderId: report.orderId } } } } } }] }
    : { OR: [{ orderItem: { is: { order: { companyId: report.companyId } } } }, { adsAccount: { is: { companyId: report.companyId } } }] };
  const [rows, items, links, events] = await Promise.all([
    client.metricDaily.findMany({
      where: { date: { gte: previousFrom, lte: to }, ...owner },
      select: { platform: true, date: true, scopeKey: true, entityKey: true, source: true, sessions: true, impressions: true, reach: true, clicks: true, costCents: true, conversions: true, conversionValueCents: true, updatedAt: true, adsAccount: { select: { name: true } } },
    }),
    client.orderItem.findMany({ where: { status: { not: "CANCELLED" }, order: report.orderId ? { id: report.orderId } : { companyId: report.companyId } }, select: { domain: true } }),
    client.adsAccountLink.findMany({ where: { orderItem: report.orderId ? { orderId: report.orderId } : { order: { companyId: report.companyId } } }, select: { adsAccount: { select: { platform: true } } } }),
    client.timelineEvent.findMany({
      where: { companyId: report.companyId, date: { gte: from, lte: to }, ...(report.orderId ? { OR: [{ orderId: report.orderId }, { orderId: null }] } : {}) },
      orderBy: [{ date: "asc" }, { createdAt: "asc" }],
    }),
  ]);
  const platforms: PlatformKpis[] = [];
  const missing: ReportMetrics["missing"] = [];
  for (const platform of REPORT_PLATFORMS) {
    const all = rows.filter((r) => r.platform === platform);
    const current = all.filter((r) => r.date.getTime() >= from.getTime());
    if (current.length === 0) {
      const sold = items.some((i) => i.domain === platform);
      const linked = links.some((l) => l.adsAccount.platform === platform);
      if (sold || linked) {
        missing.push({
          platform,
          label: REPORT_PLATFORM_LABEL[platform],
          reason: platform !== "WEBSITE" && !linked ? "Es ist kein Werbekonto verknüpft – für diesen Zeitraum liegen keine Messwerte vor." : "Für diesen Zeitraum liegen keine Messwerte vor.",
        });
      }
      continue;
    }
    const summary = summarizeMetrics(current, from, to);
    const before = summarizeMetrics(all, previousFrom, previousTo);
    const updated = current.reduce<Date | null>((max, r) => (!max || r.updatedAt > max ? r.updatedAt : max), null);
    platforms.push({
      ...summary,
      platform,
      label: REPORT_PLATFORM_LABEL[platform],
      accounts: [...new Set(current.map((r) => r.adsAccount?.name).filter((n): n is string => !!n))],
      sourceLabels: summary.sources.map((s) => SOURCE_LABEL[s] ?? s),
      updatedAt: updated ? updated.toISOString() : null,
      previous: before.daysWithData > 0 ? before.totals : null,
    });
  }
  return {
    from: isoDay(from),
    to: isoDay(to),
    previousFrom: isoDay(previousFrom),
    previousTo: isoDay(previousTo),
    platforms,
    missing,
    events: events.map((e) => ({ id: e.id, date: isoDay(e.date), kind: e.kind, title: e.title, note: e.note })),
    computedAt: new Date().toISOString(),
  };
}

/** Anzeige eines Messwerts; unbekannt bleibt „–“. */
export function formatKpi(field: KpiField, value: number | null): string {
  if (value === null) return "–";
  if (field === "costCents" || field === "conversionValueCents") return formatMoney(value);
  return new Intl.NumberFormat("de-DE").format(value);
}

/** Veränderung gegenüber dem Vorzeitraum in Prozent – nur, wenn beide Zeiträume vollständig bekannt sind. */
export function kpiChange(current: KpiValue, previous: KpiValue | undefined): string | null {
  if (!previous || current.value === null || previous.value === null || previous.value === 0) return null;
  if (current.missingDays > 0 || previous.missingDays > 0) return null;
  const pct = Math.round(((current.value - previous.value) * 1000) / previous.value) / 10;
  return `${pct > 0 ? "+" : pct < 0 ? "−" : "±"}${new Intl.NumberFormat("de-DE", { maximumFractionDigits: 1 }).format(Math.abs(pct))} %`;
}

// ── Inhalt ──────────────────────────────────────────────────────────────────

export const TEXT_SECTIONS = [
  { key: "goal", label: "Geschäftsziel", hint: "Wofür arbeiten wir – in den Worten des Kunden." },
  { key: "workDone", label: "Geleistete Arbeit", hint: "Was im Zeitraum erledigt wurde." },
  { key: "insights", label: "Erkenntnisse", hint: "Was die Zahlen und die Arbeit zeigen." },
  { key: "nextSteps", label: "Nächste Maßnahmen", hint: "Was wir als Nächstes tun." },
  { key: "decisions", label: "Erforderliche Entscheidungen", hint: "Was der Kunde entscheiden muss, damit es weitergeht." },
] as const;
export type TextKey = (typeof TEXT_SECTIONS)[number]["key"];
export type ReportTexts = Record<TextKey, string>;

export interface DecisionPoint {
  kind: "APPROVAL" | "CHANGE" | "QUERY";
  id: string;
  orderId: string;
  title: string;
}

export interface ReportSnapshot {
  metrics: ReportMetrics;
  decisionPoints: DecisionPoint[];
  company: string;
  order: { number: string; title: string } | null;
  agency: string;
}

export interface ReportContent extends ReportTexts {
  snapshot: ReportSnapshot | null;
}

export function parseContent(raw: unknown): ReportContent {
  const source = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const text = (key: string) => (typeof source[key] === "string" ? (source[key] as string) : "");
  const snapshot = source.snapshot && typeof source.snapshot === "object" ? (source.snapshot as ReportSnapshot) : null;
  return { goal: text("goal"), workDone: text("workDone"), insights: text("insights"), nextSteps: text("nextSteps"), decisions: text("decisions"), snapshot };
}

// ── Zugriff ─────────────────────────────────────────────────────────────────

/** Berichte, die ein interner Benutzer sehen darf (Kunde und – falls vorhanden – Auftrag). */
export function reportScope(user: SessionUser): Prisma.ReportWhereInput {
  return { company: companyScope(user), OR: [{ orderId: null }, { order: { is: orderScope(user) } }] };
}

/**
 * Berichte, die ein Kundenkontakt sehen darf: veröffentlicht, eigene Firma und nur für Aufträge,
 * in denen er Berichte sehen darf. Berichte ohne Auftrag sieht, wer in einem Auftrag der Firma
 * Berichte sehen darf.
 */
export function portalReportScope(viewer: PortalViewer): Prisma.ReportWhereInput {
  const reader = { contacts: { some: { contactId: viewer.contactId, portalAccess: true, seesReports: true } } };
  return {
    companyId: viewer.companyId,
    status: "PUBLISHED",
    OR: [{ order: { is: { companyId: viewer.companyId, status: { not: "CANCELLED" }, ...reader } } }, { orderId: null, company: { orders: { some: { status: { not: "CANCELLED" }, ...reader } } } }],
  };
}

/** Veröffentlichte Kundenupdates für Kontakte, die im Auftrag Berichte sehen dürfen. */
export function portalUpdateScope(viewer: PortalViewer): Prisma.ClientUpdateWhereInput {
  return { status: "PUBLISHED", order: { companyId: viewer.companyId, status: { not: "CANCELLED" }, contacts: { some: { contactId: viewer.contactId, portalAccess: true, seesReports: true } } } };
}

// ── Projektdaten für den Entwurf ────────────────────────────────────────────

export interface WorkFacts {
  doneTasks: string[];
  milestones: string[];
  approvals: string[];
  changes: string[];
  minutes: number;
  byActivity: { activity: string; minutes: number }[];
}

/** Was im Zeitraum am Auftrag geschah – ohne Kostensätze und ohne interne Zeiten. */
export async function workFacts(orderId: string, from: Date, to: Date, client: Db = db): Promise<WorkFacts> {
  const until = addDays(to, 1);
  const [tasks, milestones, approvals, changes, entries] = await Promise.all([
    client.task.findMany({ where: { orderId, status: "DONE", completedAt: { gte: from, lt: until } }, orderBy: { completedAt: "asc" }, select: { title: true }, take: 60 }),
    client.milestone.findMany({ where: { orderId, status: "DONE", customerVisible: true, doneAt: { gte: from, lt: until } }, orderBy: { doneAt: "asc" }, select: { title: true } }),
    client.approvalRequest.findMany({ where: { orderId, status: "COMPLETED", completedAt: { gte: from, lt: until } }, orderBy: { completedAt: "asc" }, select: { title: true, items: { select: { decision: true } } } }),
    client.changeRequest.findMany({ where: { orderId, status: "CONFIRMED", confirmedAt: { gte: from, lt: until } }, select: { number: true, title: true } }),
    client.timeEntry.groupBy({ by: ["activityType"], where: { orderId, kind: { not: "INTERNAL" }, running: false, date: { gte: from, lte: to } }, _sum: { minutes: true } }),
  ]);
  const byActivity = entries.map((e) => ({ activity: e.activityType, minutes: e._sum.minutes ?? 0 })).filter((e) => e.minutes > 0).sort((a, b) => b.minutes - a.minutes);
  return {
    doneTasks: [...new Set(tasks.map((t) => t.title))],
    milestones: milestones.map((m) => m.title),
    approvals: approvals.map((a) => {
      const approved = a.items.filter((i) => i.decision === "APPROVED").length;
      const returned = a.items.filter((i) => i.decision === "CHANGES_REQUESTED").length;
      return `${a.title}: ${approved} freigegeben${returned ? `, ${returned} zur Überarbeitung` : ""}`;
    }),
    changes: changes.map((c) => `${c.number} ${c.title}`),
    minutes: byActivity.reduce((sum, e) => sum + e.minutes, 0),
    byActivity,
  };
}

export function workText(facts: WorkFacts): string {
  const lines: string[] = [];
  if (facts.milestones.length) lines.push("Erreicht:", ...facts.milestones.map((m) => `– ${m}`), "");
  if (facts.doneTasks.length) lines.push("Erledigt:", ...facts.doneTasks.map((t) => `– ${t}`), "");
  if (facts.approvals.length) lines.push("Freigaben:", ...facts.approvals.map((a) => `– ${a}`), "");
  if (facts.changes.length) lines.push("Bestätigte Nachträge:", ...facts.changes.map((c) => `– ${c}`), "");
  if (facts.minutes > 0) lines.push(`Aufwand im Zeitraum: ${formatDuration(facts.minutes)} (${facts.byActivity.map((a) => `${a.activity} ${formatDuration(a.minutes)}`).join(", ")}).`);
  return lines.join("\n").trim();
}

/** Offene Entscheidungen des Kunden am Auftrag: Freigaben, angebotene Nachträge, Rückfragen. */
export async function openDecisions(orderId: string, client: Db = db): Promise<DecisionPoint[]> {
  const [approvals, changes, queries] = await Promise.all([
    client.approvalRequest.findMany({ where: { orderId, status: "OPEN" }, orderBy: { requestedAt: "asc" }, select: { id: true, title: true } }),
    client.changeRequest.findMany({ where: { orderId, status: "OFFERED" }, orderBy: { offeredAt: "asc" }, select: { id: true, number: true, title: true } }),
    client.query.findMany({ where: { orderId, status: "OPEN", fromUserId: { not: null } }, orderBy: { createdAt: "asc" }, select: { id: true, subject: true } }),
  ]);
  return [
    ...approvals.map((a) => ({ kind: "APPROVAL" as const, id: a.id, orderId, title: a.title })),
    ...changes.map((c) => ({ kind: "CHANGE" as const, id: c.id, orderId, title: `Nachtrag ${c.number}: ${c.title}` })),
    ...queries.map((q) => ({ kind: "QUERY" as const, id: q.id, orderId, title: q.subject })),
  ];
}

export const DECISION_KIND: Record<DecisionPoint["kind"], string> = { APPROVAL: "Freigabe", CHANGE: "Nachtrag", QUERY: "Rückfrage" };

// ── Anlegen, bearbeiten, veröffentlichen ────────────────────────────────────

export async function createReport(input: { orderId: string; title?: string | null; periodStart: Date; periodEnd: Date }, actor: ReportActor) {
  if (input.periodEnd.getTime() < input.periodStart.getTime()) throw new ActionError("Das Ende des Zeitraums liegt vor dem Beginn.", { periodEnd: "Liegt vor dem Beginn." });
  if (daysBetween(input.periodStart, input.periodEnd) > 366) throw new ActionError("Ein Bericht umfasst höchstens ein Jahr.", { periodEnd: "Höchstens ein Jahr." });
  const order = await db.order.findUnique({ where: { id: input.orderId }, select: { id: true, title: true, companyId: true } });
  if (!order) throw new ActionError("Der Auftrag wurde nicht gefunden.", { orderId: "Auftrag fehlt." });
  const title = input.title?.trim() || `${order.title} – Bericht ${formatPeriod(input.periodStart, input.periodEnd)}`;
  // Wiederholtes Anlegen desselben Entwurfs führt zum vorhandenen.
  const existing = await db.report.findFirst({ where: { orderId: order.id, periodStart: input.periodStart, periodEnd: input.periodEnd, title, status: "DRAFT" } });
  if (existing) return existing;
  const report = await db.report.create({
    data: { companyId: order.companyId, orderId: order.id, title, periodStart: input.periodStart, periodEnd: input.periodEnd, status: "DRAFT", content: { goal: "", kpis: [], workDone: "", insights: "", nextSteps: "", decisions: "" }, createdById: actor.userId },
  });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "report.created", entityType: "Report", entityId: report.id, companyId: report.companyId, orderId: report.orderId, summary: `Bericht angelegt: ${report.title}` });
  return report;
}

/** Speichert Titel und Abschnitte eines Entwurfs. Ein veröffentlichter Bericht bleibt, wie er ist. */
export async function saveReport(input: { reportId: string; title: string; texts: ReportTexts; expectedVersion?: number | null }, actor: ReportActor) {
  const report = await db.report.findUnique({ where: { id: input.reportId } });
  if (!report) throw new ActionError("Der Bericht wurde nicht gefunden.");
  if (report.status !== "DRAFT") throw new ActionError("Der Bericht ist veröffentlicht und lässt sich nicht mehr ändern.");
  assertVersion(report.lockVersion, input.expectedVersion);
  if (!input.title.trim()) throw new ActionError("Bitte einen Titel angeben.", { title: "Titel fehlt." });
  const before = parseContent(report.content);
  const content = { ...(report.content as Record<string, unknown>), ...Object.fromEntries(TEXT_SECTIONS.map((s) => [s.key, input.texts[s.key].trim()])), snapshot: null };
  const saved = await db.report.updateMany({ where: { id: report.id, status: "DRAFT", lockVersion: report.lockVersion }, data: { title: input.title.trim(), content: content as Prisma.InputJsonValue, lockVersion: { increment: 1 } } });
  if (saved.count === 0) throw new ActionError("Der Bericht wurde inzwischen geändert. Bitte laden Sie die Seite neu.");
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "report.edited", entityType: "Report", entityId: report.id, companyId: report.companyId, orderId: report.orderId, summary: `Bericht bearbeitet: ${input.title.trim()}`, before: { title: report.title, ...Object.fromEntries(TEXT_SECTIONS.map((s) => [s.key, before[s.key]])) }, after: { title: input.title.trim(), ...input.texts } });
}

/** Füllt leere Abschnitte aus den Projektdaten des Zeitraums. Bereits Geschriebenes bleibt stehen. */
export async function prefillReport(reportId: string, actor: ReportActor): Promise<{ filled: string[] }> {
  const report = await db.report.findUnique({ where: { id: reportId }, include: { order: { select: { id: true, promisedOutcome: true } } } });
  if (!report) throw new ActionError("Der Bericht wurde nicht gefunden.");
  if (report.status !== "DRAFT") throw new ActionError("Der Bericht ist veröffentlicht und lässt sich nicht mehr ändern.");
  if (!report.order) throw new ActionError("Der Bericht gehört zu keinem Auftrag – es gibt keine Projektdaten, aus denen er sich füllen ließe.");
  const texts = parseContent(report.content);
  const [facts, upcoming] = await Promise.all([
    workFacts(report.order.id, report.periodStart, report.periodEnd),
    db.milestone.findMany({ where: { orderId: report.order.id, status: "PLANNED", customerVisible: true, plannedDate: { gt: report.periodEnd } }, orderBy: { plannedDate: "asc" }, take: 6, select: { title: true, plannedDate: true } }),
  ]);
  const proposal: Partial<ReportTexts> = {
    goal: report.order.promisedOutcome.trim(),
    workDone: workText(facts),
    nextSteps: upcoming.map((m) => `– ${m.title}${m.plannedDate ? ` (geplant ${formatDay(m.plannedDate)})` : ""}`).join("\n"),
  };
  const filled: string[] = [];
  const next: Record<string, unknown> = { ...(report.content as Record<string, unknown>) };
  for (const section of TEXT_SECTIONS) {
    const value = proposal[section.key];
    if (!texts[section.key].trim() && value) {
      next[section.key] = value;
      filled.push(section.label);
    }
  }
  if (filled.length) {
    await db.report.update({ where: { id: report.id }, data: { content: next as Prisma.InputJsonValue, lockVersion: { increment: 1 } } });
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "report.prefilled", entityType: "Report", entityId: report.id, companyId: report.companyId, orderId: report.orderId, summary: `Bericht aus Projektdaten gefüllt: ${filled.join(", ")}` });
  }
  return { filled };
}

const APP_URL = () => (process.env.APP_URL ?? "http://localhost:3000").replace(/\/$/, "");

/**
 * Veröffentlicht einen Bericht bewusst: Kennzahlen, Ereignisse und offene Entscheidungen werden
 * in diesem Augenblick festgehalten; danach ist der Bericht unveränderlich. Wiederholtes
 * Veröffentlichen ändert nichts und benachrichtigt niemanden erneut.
 */
export async function publishReport(input: { reportId: string; expectedVersion?: number | null }, actor: ReportActor) {
  const result = await db.$transaction(
    async (tx) => {
      const locked = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "Report" WHERE id = ${input.reportId} FOR UPDATE`;
      if (locked.length === 0) throw new ActionError("Der Bericht wurde nicht gefunden.");
      const report = await tx.report.findUniqueOrThrow({ where: { id: input.reportId }, include: { company: { select: { name: true } }, order: { select: { id: true, number: true, title: true } } } });
      if (report.status === "PUBLISHED") return { report, fresh: false };
      assertVersion(report.lockVersion, input.expectedVersion);
      const texts = parseContent(report.content);
      const metrics = await loadReportMetrics(report, tx);
      if (!TEXT_SECTIONS.some((s) => texts[s.key].trim()) && metrics.platforms.length === 0) throw new ActionError("Der Bericht ist leer. Bitte füllen Sie mindestens einen Abschnitt aus, bevor Sie ihn veröffentlichen.");
      const agency = await loadAgency(tx);
      const snapshot: ReportSnapshot = {
        metrics,
        decisionPoints: report.order ? await openDecisions(report.order.id, tx) : [],
        company: report.company.name,
        order: report.order ? { number: report.order.number, title: report.order.title } : null,
        agency: agency.name,
      };
      const now = new Date();
      const content = { ...(report.content as Record<string, unknown>), snapshot };
      const published = await tx.report.update({ where: { id: report.id }, data: { status: "PUBLISHED", publishedAt: now, publishedById: actor.userId, dataAsOf: now, content: content as unknown as Prisma.InputJsonValue, lockVersion: { increment: 1 } } });
      await logActivity({ type: "STATUS", title: `Bericht veröffentlicht: ${report.title}`, body: `Zeitraum ${formatPeriod(report.periodStart, report.periodEnd)}.`, companyId: report.companyId, orderId: report.orderId, authorUserId: actor.userId, authorLabel: actor.label, clientVisible: true, linkUrl: `/portal/berichte/${report.id}`, linkLabel: "Bericht ansehen", meta: { reportId: report.id } }, tx);
      await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "report.published", entityType: "Report", entityId: report.id, companyId: report.companyId, orderId: report.orderId, summary: `Bericht veröffentlicht: ${report.title}` }, tx);
      return { report: { ...published, company: report.company, order: report.order }, fresh: true };
    },
    { timeout: 30000, maxWait: 10000 },
  );
  if (result.fresh && result.report.orderId) {
    const contacts = await db.orderContact.findMany({
      where: { orderId: result.report.orderId, portalAccess: true, seesReports: true, contact: { archivedAt: null, email: { not: null } } },
      select: { contact: { select: { id: true, firstName: true, lastName: true, email: true } } },
    });
    for (const { contact } of contacts) {
      if (!contact.email) continue;
      await queueMail({
        to: contact.email,
        toName: `${contact.firstName} ${contact.lastName}`,
        subject: "Neuer Bericht: {titel}",
        body: "Guten Tag,\n\nwir haben einen neuen Bericht für Sie bereitgestellt: {titel} ({zeitraum}).\n\nSie finden ihn im Kundenportal:\n{link}",
        vars: { titel: result.report.title, zeitraum: formatPeriod(result.report.periodStart, result.report.periodEnd), link: `${APP_URL()}/portal/berichte/${result.report.id}` },
        dedupeKey: `report.published:${result.report.id}:${contact.id}`,
        relatedType: "Report",
        relatedId: result.report.id,
        companyId: result.report.companyId,
        orderId: result.report.orderId,
        createdById: actor.userId,
      });
    }
  }
  return result;
}

/** Verwirft einen Entwurf. Der Bericht eines Betreuungsmonats bleibt bestehen (je Monat genau einer). */
export async function discardReport(reportId: string, actor: ReportActor) {
  const report = await db.report.findUnique({ where: { id: reportId }, include: { contractPeriod: { select: { id: true } } } });
  if (!report) return null;
  if (report.status !== "DRAFT") throw new ActionError("Ein veröffentlichter Bericht lässt sich nicht verwerfen.");
  if (report.contractPeriod) throw new ActionError("Dieser Bericht gehört zu einem Betreuungsmonat und bleibt als dessen Berichtszeitraum bestehen.");
  await db.$transaction(async (tx) => {
    await tx.report.delete({ where: { id: report.id } });
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "report.discarded", entityType: "Report", entityId: report.id, companyId: report.companyId, orderId: report.orderId, summary: `Berichtsentwurf verworfen: ${report.title}` }, tx);
  });
  return report;
}

// ── Ereignisse im Verlauf ───────────────────────────────────────────────────

export async function addTimelineEvent(input: { companyId: string; orderId: string | null; date: Date; kind: string; title: string; note?: string | null }, actor: ReportActor) {
  if (!(EVENT_KINDS as readonly string[]).includes(input.kind)) throw new ActionError("Bitte eine Art wählen.", { kind: "Art fehlt." });
  // Dasselbe Ereignis am selben Tag entsteht nur einmal.
  const existing = await db.timelineEvent.findFirst({ where: { companyId: input.companyId, orderId: input.orderId, date: input.date, kind: input.kind, title: input.title.trim() } });
  if (existing) return existing;
  const event = await db.timelineEvent.create({ data: { companyId: input.companyId, orderId: input.orderId, date: input.date, kind: input.kind, title: input.title.trim(), note: input.note?.trim() || null, createdById: actor.userId } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "timeline_event.created", entityType: "TimelineEvent", entityId: event.id, companyId: event.companyId, orderId: event.orderId, summary: `Ereignis eingetragen: ${event.kind} – ${event.title} (${formatDay(event.date)})` });
  return event;
}

export async function removeTimelineEvent(eventId: string, actor: ReportActor) {
  const event = await db.timelineEvent.findUnique({ where: { id: eventId } });
  if (!event) return null;
  await db.timelineEvent.delete({ where: { id: event.id } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "timeline_event.removed", entityType: "TimelineEvent", entityId: event.id, companyId: event.companyId, orderId: event.orderId, summary: `Ereignis entfernt: ${event.kind} – ${event.title} (${formatDay(event.date)})` });
  return event;
}

// ── Ansicht (Vorschau, Portal, PDF) ─────────────────────────────────────────

export interface ReportView {
  id: string;
  title: string;
  status: string;
  periodStart: Date;
  periodEnd: Date;
  publishedAt: Date | null;
  dataAsOf: Date | null;
  company: string;
  order: { id: string; number: string; title: string } | null;
  texts: ReportTexts;
  metrics: ReportMetrics;
  decisionPoints: DecisionPoint[];
  /** Wahr, wenn die Zahlen aus dem festgehaltenen Stand der Veröffentlichung stammen. */
  frozen: boolean;
}

type ReportRow = Prisma.ReportGetPayload<{ include: { company: { select: { name: true } }; order: { select: { id: true; number: true; title: true } } } }>;

export const REPORT_INCLUDE = { company: { select: { name: true } }, order: { select: { id: true, number: true, title: true } } } as const;

/** Sicht auf einen Bericht: veröffentlicht aus dem festgehaltenen Stand, als Entwurf aus den aktuellen Daten. */
export async function reportView(report: ReportRow, client: Db = db): Promise<ReportView> {
  const content = parseContent(report.content);
  const frozen = report.status === "PUBLISHED" && !!content.snapshot;
  const metrics = frozen ? content.snapshot!.metrics : await loadReportMetrics(report, client);
  const decisionPoints = frozen ? content.snapshot!.decisionPoints : report.order ? await openDecisions(report.order.id, client) : [];
  return {
    id: report.id,
    title: report.title,
    status: report.status,
    periodStart: report.periodStart,
    periodEnd: report.periodEnd,
    publishedAt: report.publishedAt,
    dataAsOf: report.dataAsOf,
    company: frozen ? content.snapshot!.company : report.company.name,
    order: report.order,
    texts: { goal: content.goal, workDone: content.workDone, insights: content.insights, nextSteps: content.nextSteps, decisions: content.decisions },
    metrics,
    decisionPoints,
    frozen,
  };
}

/** Datenstand einer Quelle in einem Satz: Quelle, Zeitraum der Werte, letzte Änderung, fehlende Tage. */
export function dataStatus(p: PlatformKpis): string {
  const parts = [
    `Quelle: ${p.label}${p.accounts.length ? ` (${p.accounts.join(", ")})` : ""}${p.sourceLabels.length ? `, ${p.sourceLabels.join(" und ")}` : ""}`,
    p.firstDate && p.lastDate ? `Werte vom ${formatDay(parseDay(p.firstDate))} bis ${formatDay(parseDay(p.lastDate))}` : null,
    p.daysWithData < p.days ? `für ${p.days - p.daysWithData} von ${p.days} Tagen liegt nichts vor` : null,
    p.updatedAt ? `Datenstand ${formatInstant(new Date(p.updatedAt))}` : null,
  ];
  return `${parts.filter(Boolean).join(" · ")}.`;
}

/** Bericht als Dokument für das PDF – aus derselben Sicht wie die Portalseite. */
export async function buildReportDocument(view: ReportView, companyId: string, client: Db = db): Promise<DocumentData> {
  const [agency, address] = await Promise.all([loadAgency(client), addressSnapshot(client, companyId)]);
  const tables: DocTable[] = [];
  for (const p of view.metrics.platforms) {
    tables.push({
      heading: `Kennzahlen ${p.label}`,
      hint: dataStatus(p),
      rows: p.fields.map((f) => {
        const total = p.totals[f];
        const change = kpiChange(total, p.previous?.[f]);
        const before = p.previous?.[f];
        return {
          label: KPI_LABEL[f],
          detail: [total.missingDays > 0 ? `an ${total.missingDays} von ${p.days} Tagen fehlt der Wert` : null, before && before.value !== null ? `Vorzeitraum ${formatKpi(f, before.value)}${change ? ` (${change})` : ""}` : null].filter(Boolean).join(" · ") || undefined,
          value: formatKpi(f, total.value),
        };
      }),
    });
  }
  if (view.metrics.events.length) tables.push({ heading: "Ereignisse im Zeitraum", rows: view.metrics.events.map((e) => ({ label: e.title, detail: [e.kind, e.note].filter(Boolean).join(" · "), value: formatDay(parseDay(e.date)) })) });
  const text = (key: TextKey, heading: string): DocTable[] => {
    const lines = view.texts[key].split("\n").map((l) => l.trim()).filter(Boolean);
    return lines.length ? [{ heading, rows: lines.map((l) => ({ label: l, value: "" })) }] : [];
  };
  const notes = [
    ...view.metrics.missing.map((m) => `${m.label}: ${m.reason}`),
    ...(view.metrics.platforms.some((p) => p.totals.conversions.value !== null) ? [ATTRIBUTION_NOTE] : []),
    "Fehlende Messwerte sind als „–“ ausgewiesen und nicht als 0 gerechnet.",
    view.frozen && view.dataAsOf ? `Stand der Zahlen: ${formatInstant(view.dataAsOf)} (bei Veröffentlichung festgehalten).` : `Stand der Zahlen: ${formatInstant(new Date(view.metrics.computedAt))} (Entwurf, noch nicht festgehalten).`,
  ];
  return {
    kind: "QUOTE",
    title: "Bericht",
    number: null,
    watermark: view.status === "PUBLISHED" ? null : "Entwurf",
    agency: agencySnapshot(agency),
    recipientLines: recipientLines(address),
    meta: [
      { label: "Zeitraum", value: formatPeriod(view.periodStart, view.periodEnd) },
      ...(view.order ? [{ label: "Auftrag", value: view.order.number }] : []),
      ...(view.publishedAt ? [{ label: "Veröffentlicht", value: formatDay(view.publishedAt) }] : []),
    ],
    subject: view.title,
    salutation: "",
    intro: view.texts.goal.trim() ? `Geschäftsziel: ${view.texts.goal.trim()}` : "",
    sections: [],
    totals: [],
    tables: [...tables, ...text("workDone", "Geleistete Arbeit"), ...text("insights", "Erkenntnisse"), ...text("nextSteps", "Nächste Maßnahmen"), ...text("decisions", "Erforderliche Entscheidungen")],
    notes,
    outro: "",
    closing: "",
  };
}

/** Welche der festgehaltenen Entscheidungen heute noch offen sind (Schlüssel `ART:ID`). */
export async function stillOpen(points: DecisionPoint[], client: Db = db): Promise<Set<string>> {
  const ids = (kind: DecisionPoint["kind"]) => points.filter((p) => p.kind === kind).map((p) => p.id);
  const [approvals, changes, queries] = await Promise.all([
    ids("APPROVAL").length ? client.approvalRequest.findMany({ where: { id: { in: ids("APPROVAL") }, status: "OPEN" }, select: { id: true } }) : [],
    ids("CHANGE").length ? client.changeRequest.findMany({ where: { id: { in: ids("CHANGE") }, status: "OFFERED" }, select: { id: true } }) : [],
    ids("QUERY").length ? client.query.findMany({ where: { id: { in: ids("QUERY") }, status: "OPEN" }, select: { id: true } }) : [],
  ]);
  return new Set([...approvals.map((a) => `APPROVAL:${a.id}`), ...changes.map((c) => `CHANGE:${c.id}`), ...queries.map((q) => `QUERY:${q.id}`)]);
}
