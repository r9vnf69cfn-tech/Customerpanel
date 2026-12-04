import "server-only";
import { cache } from "react";
import { parseKeywords } from "@/lib/ad-limits";
import { addDays, addMonths, endOfMonth, startOfMonth } from "@/lib/dates";
import { db } from "@/lib/db";
import { budgetPlanForMonth, copyContent, copyState, forecastMonth, leadQualitySummary, parseCopyComments, QUALIFIED_QUALITIES, type CopyState } from "@/server/ads";
import { accountDays, accountStatus, adsAlerts, adsContext, sumPeriod, type AdsContext } from "@/server/ads-data";

// Abfragen des Arbeitsbereichs Google Ads. Der Auftrag ist über `loadOrderFile` geprüft; alles
// Weitere hängt an den Leistungen genau dieses Auftrags.

export const AREAS = ["stand", "plan", "texte", "messung", "budget", "journal", "anfragen"] as const;
export type Area = (typeof AREAS)[number];
export const AREA_LABEL: Record<Area, string> = { stand: "Stand", plan: "Kampagnenplan", texte: "Textwerkstatt", messung: "Messung", budget: "Budget", journal: "Journal", anfragen: "Anfragen" };

export const loadContext = cache(async (orderId: string) => adsContext(orderId, "GOOGLE_ADS"));

/** Zähler an den Bereichen: was gerade Aufmerksamkeit braucht. */
export async function loadAreaCounts(itemId: string, today: Date) {
  const [changes, failedChecks, dueJournal, openLeads] = await Promise.all([
    db.adCopy.count({ where: { status: "CHANGES_REQUESTED", adGroup: { campaign: { orderItemId: itemId, status: { not: "ARCHIVED" } } } } }),
    db.conversionCheck.count({ where: { orderItemId: itemId, result: "FAILED" } }),
    db.optimizationEntry.count({ where: { orderItemId: itemId, result: null, evaluateOn: { lte: today } } }),
    db.leadFeedback.count({ where: { orderItemId: itemId, quality: "OPEN" } }),
  ]);
  return { texte: changes, messung: failedChecks, journal: dueJournal, anfragen: openLeads };
}

// ── Kampagnenplan und Texte ─────────────────────────────────────────────────

export async function loadPlan(itemId: string) {
  const campaigns = await db.campaign.findMany({
    where: { orderItemId: itemId },
    orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
    include: { adGroups: { orderBy: [{ sortOrder: "asc" }, { id: "asc" }], include: { adCopies: { orderBy: { label: "asc" }, include: { proof: { select: { status: true } } } } } } },
  });
  return campaigns.map((campaign) => ({
    ...campaign,
    adGroups: campaign.adGroups.map((group) => ({ ...group, keywords: parseKeywords(group.keywords), adCopies: group.adCopies.map((copy) => ({ id: copy.id, label: copy.label, state: copyState(copy) })) })),
  }));
}

export type PlanCampaign = Awaited<ReturnType<typeof loadPlan>>[number];

export interface CopyView {
  id: string;
  label: string;
  state: CopyState;
  updatedAt: string;
  headlines: string[];
  descriptions: string[];
  path1: string;
  path2: string;
  finalUrl: string;
  comments: ReturnType<typeof parseCopyComments>;
  /** Stand im Freigabecenter. */
  proofId: string | null;
  versionNo: number | null;
  pendingRequestId: string | null;
  /** Letzter Änderungswunsch des Kunden, solange der Text danach nicht freigegeben wurde. */
  changeRequest: { comment: string | null; by: string | null; at: Date | null } | null;
  approved: { by: string | null; at: Date | null; versionNo: number } | null;
}

export async function loadGroupCopies(groupId: string): Promise<CopyView[]> {
  const copies = await db.adCopy.findMany({
    where: { adGroupId: groupId },
    orderBy: { label: "asc" },
    include: { proof: { include: { versions: { orderBy: { versionNo: "desc" }, include: { approvalItems: { include: { approvalRequest: { select: { id: true, status: true } } } } } } } } },
  });
  return copies.map((copy) => {
    const state = copyState(copy);
    const versions = copy.proof?.versions ?? [];
    const items = versions.flatMap((v) => v.approvalItems.map((item) => ({ ...item, versionNo: v.versionNo })));
    const pending = items.find((i) => i.decision === "PENDING" && i.approvalRequest.status === "OPEN");
    const lastChange = items.filter((i) => i.decision === "CHANGES_REQUESTED").sort((a, b) => (b.decidedAt?.getTime() ?? 0) - (a.decidedAt?.getTime() ?? 0))[0];
    const lastApproval = items.filter((i) => i.decision === "APPROVED").sort((a, b) => (b.decidedAt?.getTime() ?? 0) - (a.decidedAt?.getTime() ?? 0))[0];
    return {
      id: copy.id,
      label: copy.label,
      state,
      updatedAt: copy.updatedAt.toISOString(),
      ...copyContent(copy),
      comments: parseCopyComments(copy.internalComments),
      proofId: copy.proof?.id ?? null,
      versionNo: versions[0]?.versionNo ?? null,
      pendingRequestId: pending?.approvalRequest.id ?? null,
      changeRequest: lastChange && state !== "APPROVED" && state !== "IN_REVIEW" ? { comment: lastChange.comment, by: lastChange.decidedByName, at: lastChange.decidedAt } : null,
      approved: lastApproval ? { by: lastApproval.decidedByName, at: lastApproval.decidedAt, versionNo: lastApproval.versionNo } : null,
    };
  });
}

// ── Prüfprotokoll ───────────────────────────────────────────────────────────

export async function loadChecks(orderId: string, itemId: string) {
  const checks = await db.conversionCheck.findMany({ where: { orderItemId: itemId }, orderBy: [{ kind: "asc" }, { createdAt: "asc" }] });
  const taskIds = checks.map((c) => c.followUpTaskId).filter((id): id is string => !!id);
  const [tasks, history] = await Promise.all([
    taskIds.length ? db.task.findMany({ where: { id: { in: taskIds }, orderId }, select: { id: true, title: true, status: true, dueDate: true, assignee: { select: { name: true } } } }) : [],
    checks.length ? db.auditLog.findMany({ where: { entityType: "ConversionCheck", action: "ads.check_recorded", entityId: { in: checks.map((c) => c.id) } }, orderBy: { createdAt: "desc" }, take: 200, select: { id: true, entityId: true, summary: true, actorLabel: true, createdAt: true } }) : [],
  ]);
  return checks.map((check) => ({ ...check, followUpTask: tasks.find((t) => t.id === check.followUpTaskId) ?? null, history: history.filter((h) => h.entityId === check.id).slice(0, 6) }));
}

// ── Budget ──────────────────────────────────────────────────────────────────

export async function loadBudget(context: AdsContext, today: Date) {
  const item = context.workItem!;
  const ids = context.accounts.map((a) => a.id);
  const changes = item.budgetChanges;
  const firstMonth = addMonths(startOfMonth(today), -5);
  const days = await accountDays(ids, addDays(firstMonth, -14), today);
  const forecast = forecastMonth(days, changes, today);
  const months = Array.from({ length: 6 }, (_, index) => {
    const start = addMonths(startOfMonth(today), -index);
    const end = index === 0 ? today : endOfMonth(start);
    const actual = sumPeriod(days, start, end);
    return { start, end, plan: budgetPlanForMonth(changes, start), actual, current: index === 0 };
  });
  // Monate vor dem ersten Datenstand und vor dem ersten Plan gehören nicht in die Übersicht.
  const shown = months.filter((m) => m.current || m.actual.daysWithData > 0 || m.plan.cents !== null);
  return { changes, forecast, months: shown, hasData: days.length > 0 };
}

// ── Anfragen ────────────────────────────────────────────────────────────────

export const LEAD_RANGES = ["30", "monat", "vormonat", "alles"] as const;
export type LeadRange = (typeof LEAD_RANGES)[number];
export const LEAD_RANGE_LABEL: Record<LeadRange, string> = { "30": "Letzte 30 Tage", monat: "Laufender Monat", vormonat: "Vormonat", alles: "Seit Beginn" };

export async function loadLeads(context: AdsContext, range: LeadRange, today: Date) {
  const item = context.workItem!;
  const ids = context.accounts.map((a) => a.id);
  const [leads, status] = await Promise.all([db.leadFeedback.findMany({ where: { orderItemId: item.id }, orderBy: [{ date: "desc" }, { createdAt: "desc" }] }), accountStatus(ids, today)]);
  const firstData = status.map((s) => s.firstDate).filter((d): d is Date => !!d).sort((a, b) => a.getTime() - b.getTime())[0] ?? null;
  const lastData = status.map((s) => s.lastDate).filter((d): d is Date => !!d).sort((a, b) => b.getTime() - a.getTime())[0] ?? null;
  let from = addDays(today, -29);
  let to = today;
  if (range === "monat") from = startOfMonth(today);
  else if (range === "vormonat") {
    from = addMonths(startOfMonth(today), -1);
    to = endOfMonth(from);
  } else if (range === "alles") {
    const firstLead = leads.length ? leads[leads.length - 1].date : null;
    from = [firstData, firstLead].filter((d): d is Date => !!d).sort((a, b) => a.getTime() - b.getTime())[0] ?? from;
  }
  const days = await accountDays(ids, from, to);
  const period = sumPeriod(days, from, to);
  const summary = leadQualitySummary(leads, period);
  const contactIds = [...new Set(leads.map((l) => l.reportedByContactId).filter((id): id is string => !!id))];
  const contacts = contactIds.length ? await db.contact.findMany({ where: { id: { in: contactIds } }, select: { id: true, firstName: true, lastName: true } }) : [];
  const inRange = leads.filter((l) => l.date.getTime() >= from.getTime() && l.date.getTime() <= to.getTime());
  return {
    from,
    to,
    period,
    summary,
    lastData,
    leads: inRange.map((lead) => ({ ...lead, reportedBy: contacts.find((c) => c.id === lead.reportedByContactId) ?? null, qualified: QUALIFIED_QUALITIES.includes(lead.quality) })),
    outside: leads.length - inRange.length,
  };
}

// ── Stand des Aufgabenpakets ────────────────────────────────────────────────

export interface PackageStep {
  key: string;
  title: string;
  state: "done" | "current" | "open";
  /** Was die Daten dazu sagen. */
  evidence: string;
  href: string | null;
  linkLabel: string | null;
  tasks: { id: string; title: string; status: string; dueDate: Date | null }[];
}

export async function loadStand(orderId: string, context: AdsContext, today: Date) {
  const item = context.workItem!;
  const ids = context.accounts.map((a) => a.id);
  const base = `/auftraege/${orderId}`;
  const [briefing, tasks, checks, campaigns, journal, alerts, status, days, openApprovals] = await Promise.all([
    db.briefing.findFirst({ where: { orderId }, orderBy: { createdAt: "desc" }, select: { status: true, sentAt: true, submittedAt: true, reviewedAt: true } }),
    db.task.findMany({ where: { orderId, orderItemId: item.id, templateKey: { not: null }, status: { not: "CANCELLED" } }, orderBy: [{ dueDate: "asc" }, { createdAt: "asc" }], select: { id: true, title: true, status: true, templateKey: true, dueDate: true, completedAt: true } }),
    db.conversionCheck.findMany({ where: { orderItemId: item.id }, select: { result: true } }),
    loadPlan(item.id),
    db.optimizationEntry.findMany({ where: { orderItemId: item.id }, orderBy: { date: "desc" }, select: { id: true, date: true, change: true, evaluateOn: true, result: true, evaluatedAt: true } }),
    adsAlerts(context, today),
    accountStatus(ids, today),
    accountDays(ids, addDays(startOfMonth(today), -14), today),
    db.approvalRequest.findMany({ where: { orderId, status: "OPEN", items: { some: { decision: "PENDING", proofVersion: { proof: { adCopy: { adGroup: { campaign: { orderItemId: item.id } } } } } } } }, select: { id: true, title: true, dueDate: true, requestedAt: true } }),
  ]);
  const active = campaigns.filter((c) => c.status !== "ARCHIVED");
  const groups = active.flatMap((c) => c.adGroups);
  const copies = groups.flatMap((g) => g.adCopies);
  const countState = (state: CopyState) => copies.filter((c) => c.state === state).length;
  const live = active.filter((c) => c.status === "LIVE");
  const grant = context.grants.find((g) => g.required) ?? context.grants[0] ?? null;
  const tasksOf = (...keys: string[]) => tasks.filter((t) => t.templateKey && keys.includes(t.templateKey));
  const firstReport = tasksOf("report").find((t) => t.status === "DONE") ?? null;
  const evaluated = journal.filter((j) => j.result);
  const okChecks = checks.filter((c) => c.result === "OK").length;
  const failedChecks = checks.filter((c) => c.result === "FAILED").length;
  const n = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

  const raw: Omit<PackageStep, "state">[] & { done?: boolean }[] = [];
  const add = (step: Omit<PackageStep, "state"> & { done: boolean }) => raw.push(step);
  add({
    key: "briefing",
    title: "Briefing",
    done: briefing?.status === "SUBMITTED" || briefing?.status === "REVIEWED",
    evidence: !briefing ? "Für diesen Auftrag gibt es kein Briefing." : briefing.status === "REVIEWED" ? "Vom Kunden ausgefüllt und geprüft." : briefing.status === "SUBMITTED" ? "Vom Kunden abgesendet, noch zu prüfen." : briefing.status === "DRAFT" ? "Noch nicht an den Kunden gesendet." : "Liegt beim Kunden.",
    href: `${base}/material`,
    linkLabel: "Briefing und Material",
    tasks: [],
  });
  add({
    key: "access",
    title: "Kontozugriff",
    done: grant?.status === "ACTIVE",
    evidence: !grant ? "In der Zugangsübersicht ist kein Zugang zum Werbekonto hinterlegt." : grant.status === "ACTIVE" ? `Zugriff besteht${grant.externalId ? ` (Konto ${grant.externalId})` : ""}.` : grant.status === "NOT_REQUESTED" ? "Zugang noch nicht angefragt." : grant.status === "REQUESTED" ? "Zugang angefragt, noch nicht eingerichtet." : grant.status === "INVITED" ? "Einladung liegt vor, noch nicht bestätigt." : grant.status === "PROBLEM" ? "Der Zugriff ist gestört." : "Der Zugriff wurde entzogen.",
    href: `${base}/werbedaten?plattform=google`,
    linkLabel: "Konto und Zugang",
    tasks: tasksOf("request_access"),
  });
  add({
    key: "tracking",
    title: "Conversion-Messung geprüft",
    done: okChecks > 0 && failedChecks === 0,
    evidence: checks.length === 0 ? "Noch keine Prüfung im Protokoll." : `${okChecks} von ${n(checks.length, "Prüfung", "Prüfungen")} bestanden${failedChecks ? `, ${failedChecks} fehlgeschlagen` : ""}${checks.length - okChecks - failedChecks ? `, ${checks.length - okChecks - failedChecks} offen` : ""}.`,
    href: `${base}/google-ads?bereich=messung`,
    linkLabel: "Prüfprotokoll",
    tasks: tasksOf("tracking_check"),
  });
  add({
    key: "plan",
    title: "Kampagnenplan und Anzeigentexte",
    done: active.length > 0 && groups.length > 0 && copies.length > 0,
    evidence: active.length === 0 ? "Noch keine Kampagne geplant." : `${n(active.length, "Kampagne", "Kampagnen")}, ${n(groups.length, "Anzeigengruppe", "Anzeigengruppen")}, ${n(copies.length, "Anzeigentext", "Anzeigentexte")}.`,
    href: `${base}/google-ads?bereich=plan`,
    linkLabel: "Kampagnenplan",
    tasks: tasksOf("structure", "ad_copy"),
  });
  add({
    key: "approval",
    title: "Kampagnenfreigabe durch den Kunden",
    done: copies.length > 0 && countState("APPROVED") === copies.length,
    evidence:
      copies.length === 0
        ? "Es gibt noch keine Texte, die freigegeben werden könnten."
        : [`${countState("APPROVED")} von ${n(copies.length, "Text", "Texten")} freigegeben`, countState("IN_REVIEW") ? `${countState("IN_REVIEW")} beim Kunden` : null, countState("CHANGES_REQUESTED") ? `${countState("CHANGES_REQUESTED")} mit Änderungswunsch` : null, countState("DRAFT") ? `${countState("DRAFT")} im Entwurf` : null].filter(Boolean).join(", ") + ".",
    href: openApprovals[0] ? `${base}/freigaben/${openApprovals[0].id}` : `${base}/google-ads?bereich=texte`,
    linkLabel: openApprovals[0] ? "Offene Freigabe" : "Textwerkstatt",
    tasks: tasksOf("plan_approval"),
  });
  add({
    key: "start",
    title: "Start im Werbekonto",
    done: live.length > 0,
    evidence: live.length > 0 ? `${n(live.length, "Kampagne läuft", "Kampagnen laufen")} im Konto – von Hand vermerkt, nicht aus dem Konto gelesen.` : "Noch für keine Kampagne ist der Start vermerkt. Angelegt und gestartet wird von Hand im Werbekonto.",
    href: `${base}/google-ads?bereich=plan`,
    linkLabel: "Kampagnenplan",
    tasks: tasksOf("account_setup"),
  });
  add({
    key: "review",
    title: "Erste Auswertung",
    done: !!firstReport || evaluated.length > 0,
    evidence: firstReport ? `„${firstReport.title}“ ist erledigt.` : evaluated.length > 0 ? `${n(evaluated.length, "Optimierung", "Optimierungen")} im Journal ausgewertet.` : "Noch keine Auswertung festgehalten.",
    href: `${base}/google-ads?bereich=journal`,
    linkLabel: "Journal",
    tasks: tasksOf("report").slice(0, 1),
  });
  let currentFound = false;
  const steps: PackageStep[] = (raw as (Omit<PackageStep, "state"> & { done: boolean })[]).map(({ done, ...step }) => {
    if (done) return { ...step, state: "done" };
    if (!currentFound) {
      currentFound = true;
      return { ...step, state: "current" };
    }
    return { ...step, state: "open" };
  });

  const forecast = forecastMonth(days, item.budgetChanges, today);
  const dueJournal = journal.filter((j) => !j.result && j.evaluateOn && j.evaluateOn.getTime() <= today.getTime());
  // Laufende Aufgaben der Betreuung (wiederkehrend), die als Nächstes anstehen.
  const upcoming = tasks.filter((t) => t.status !== "DONE").slice(0, 5);
  return { steps, alerts, status, forecast, dueJournal, upcoming, openApprovals, copyCounts: { changes: countState("CHANGES_REQUESTED"), drafts: countState("DRAFT") } };
}
