import "server-only";
import { companyScope, orderScope } from "@/lib/access";
import { addDays, clock, daysBetween, formatDayShort, isWeekend, isoDay, isoWeek, relativeDay, startOfWeek, toDay, today as todayFn, zonedInstant } from "@/lib/dates";
import { db } from "@/lib/db";
import { formatMoney } from "@/lib/money";
import { hasPermission } from "@/lib/permissions";
import type { SessionUser } from "@/lib/session";
import { getHolidaySet } from "@/lib/settings";
import type { Prisma } from "@/generated/prisma/client";
import { dueReminders, openCents } from "@/server/billing";
import { openBlockers, type OpenBlocker } from "@/server/blockers";

// Tagesansicht.
//
// „Heute“ ist ein Arbeitsplan: zuerst die nächste Entscheidung, dann Aufgaben und Termine in
// zeitlicher Folge, daneben wer auf wen wartet. Diese Datei stellt dafür ausschließlich Daten
// zusammen, die der Benutzer nach seinen Rechten sehen darf – sie ändert nichts.

export type TodayScope = "ich" | "team";

export interface TodayDecision {
  key: string;
  /** Der Satz, der die Lage benennt, z. B. „Für den Launch fehlt das Logo.“ */
  sentence: string;
  /** Auftrag und Kunde. */
  context: { label: string; href: string } | null;
  /** Seit wann, wen oder was es aufhält. */
  detail: string | null;
  href: string;
  action: string;
  /** Tag, ab dem das Thema drängt; danach wird sortiert. */
  urgency: Date;
  side: "AGENCY" | "CLIENT" | "TASK" | "FINANCE" | "SALES";
  /** Auftrag, für den offene Materialpunkte gesammelt erinnert werden können. */
  remindOrderId: string | null;
}

export interface PlanItem {
  key: string;
  kind: "TASK" | "MEETING" | "COMMITMENT" | "FOLLOW_UP" | "MILESTONE" | "STEP";
  day: Date;
  /** Uhrzeit bei Terminen. */
  time: string | null;
  title: string;
  context: { label: string; href: string } | null;
  href: string;
  overdue: boolean;
  /** Bei Aufgaben und Zusagen: Kennung für „Erledigt“. */
  taskId: string | null;
  commitmentId: string | null;
  /** Aufgabe wartet auf etwas (Material, Freigabe, Vorgänger). */
  waitsFor: string | null;
  person: string | null;
  note: string | null;
}

export interface MilestoneRisk {
  id: string;
  title: string;
  date: Date | null;
  baselineDate: Date | null;
  order: { label: string; href: string };
  causes: { sentence: string; href: string; since: Date; waitingOn: "CLIENT" | "AGENCY" }[];
  overdueTasks: number;
}

export interface PreviewEntry {
  key: string;
  day: Date;
  kind: "START" | "MILESTONE" | "RENEWAL" | "CONTRACT_END" | "INVOICING" | "PAYMENT";
  title: string;
  context: string | null;
  href: string;
  amountCents: number | null;
}

export interface CapacityWeek {
  weekStart: Date;
  week: number;
  availableMinutes: number;
  plannedMinutes: number;
  /** Fällige Aufgaben ohne Aufwandsschätzung – sie fehlen in der Rechnung. */
  unestimated: number;
  /** Personen, deren Woche über 100 % verplant ist. */
  overbooked: string[];
}

export interface TodayWaiting extends OpenBlocker {
  order: { label: string; href: string };
  contact: string | null;
}

export interface TodayData {
  today: Date;
  scope: TodayScope;
  canTeam: boolean;
  days: number;
  decisions: TodayDecision[];
  overdue: PlanItem[];
  plan: { day: Date; items: PlanItem[] }[];
  waiting: TodayWaiting[];
  risks: MilestoneRisk[];
  preview: PreviewEntry[];
  capacity: CapacityWeek[] | null;
}

const OPEN_ORDER = ["PREPARING", "ACTIVE", "PAUSED"] as const;
const OPEN_TASK = ["TODO", "DOING", "REVIEW"] as const;

// ── Sätze ───────────────────────────────────────────────────────────────────

type Gender = "m" | "f" | "n" | "pl";
const NOMINATIVE: Record<Gender, string> = { m: "der", f: "die", n: "das", pl: "die" };
const ACCUSATIVE: Record<Gender, string> = { m: "den", f: "die", n: "das", pl: "die" };

/** Geschlecht häufiger Bezeichnungen. Unbekanntes wird nie geraten, sondern neutral formuliert. */
const NOUNS: Record<string, Gender> = {
  logo: "n", foto: "n", bild: "n", video: "n", briefing: "n", markenhandbuch: "n", impressum: "n", angebot: "n",
  text: "m", styleguide: "m", zugang: "m", launch: "m", relaunch: "m", kickoff: "m", kampagnenstart: "m", livegang: "m", start: "m", entwurf: "m",
  liste: "f", produktliste: "f", preisliste: "f", vollmacht: "f", freigabe: "f", übergabe: "f", abnahme: "f", domain: "f", datenschutzerklärung: "f",
  fotos: "pl", bilder: "pl", videos: "pl", texte: "pl", angaben: "pl", unterlagen: "pl", dokumente: "pl", inhalte: "pl", daten: "pl", farben: "pl", schriften: "pl", zugänge: "pl", referenzen: "pl", produktdaten: "pl",
};

function genderOf(title: string): Gender | null {
  const first = title.trim().split(/\s+/)[0]?.toLowerCase().replace(/[^a-zäöüß-]/g, "") ?? "";
  return NOUNS[first] ?? null;
}

/** „den Launch“, wenn der Meilenstein ein einzelnes bekanntes Hauptwort ist, sonst in Anführungszeichen. */
function milestonePhrase(title: string): string {
  const gender = /^\S+$/.test(title.trim()) ? genderOf(title) : null;
  return gender ? `${ACCUSATIVE[gender]} ${title.trim()}` : `„${title.trim()}“`;
}

/** Der Satz zu einer Blockierung, z. B. „Für den Launch fehlt das Logo.“ */
export function blockerSentence(b: Pick<OpenBlocker, "kind" | "reason" | "subject" | "waitingOn" | "milestoneTitle">): string {
  if (b.waitingOn === "AGENCY" || !b.milestoneTitle) return `${b.reason}.`;
  const target = milestonePhrase(b.milestoneTitle);
  if (b.kind === "MATERIAL") {
    const gender = genderOf(b.subject);
    return gender ? `Für ${target} ${gender === "pl" ? "fehlen" : "fehlt"} ${NOMINATIVE[gender]} ${b.subject}.` : `Für ${target} fehlt noch: ${b.subject}.`;
  }
  if (b.kind === "ACCESS") return /^zugang/i.test(b.subject) ? `Für ${target} fehlt der ${b.subject}.` : `Für ${target} fehlt der Zugang „${b.subject}“.`;
  if (b.kind === "APPROVAL") return `Für ${target} fehlt die Freigabe: ${b.subject}.`;
  if (b.kind === "QUERY") return `Für ${target} ist eine Rückfrage offen: ${b.subject}.`;
  return `Für ${target} fehlt das ausgefüllte Briefing.`;
}

const ACTION: Record<OpenBlocker["kind"], Record<OpenBlocker["waitingOn"], string>> = {
  MATERIAL: { CLIENT: "Materialanforderung öffnen", AGENCY: "Material prüfen" },
  ACCESS: { CLIENT: "Zugang ansehen", AGENCY: "Zugang klären" },
  QUERY: { CLIENT: "Rückfrage ansehen", AGENCY: "Rückfrage beantworten" },
  APPROVAL: { CLIENT: "Freigabe ansehen", AGENCY: "Änderung umsetzen" },
  BRIEFING: { CLIENT: "Briefing ansehen", AGENCY: "Briefing senden" },
};

function blockerDetail(b: OpenBlocker, today: Date): string {
  const parts: string[] = [];
  if (b.kind === "MATERIAL" && (b.causeStatus === "UNSUITABLE" || b.causeStatus === "REPLACEMENT_REQUESTED")) parts.push(`Geliefertes war ungeeignet, Ersatz ist ${relativeDay(b.since, today, "since")} angefordert`);
  else parts.push(`${b.waitingOn === "AGENCY" ? "Der Kunde wartet" : "Wir warten"} ${relativeDay(b.since, today, "since")}`);
  if (b.milestoneTitle && b.milestoneDate) parts.push(`${b.milestoneTitle} am ${formatDayShort(b.milestoneDate)} (${relativeDay(b.milestoneDate, today)})`);
  else if (b.taskTitle) parts.push(`hält auf: ${b.taskTitle}`);
  return parts.join(" · ");
}

// ── Laden ───────────────────────────────────────────────────────────────────

export async function loadToday(user: SessionUser, options: { scope?: TodayScope; days?: number } = {}): Promise<TodayData> {
  const today = todayFn();
  const canTeam = hasPermission(user, "orders.view_all");
  const scope: TodayScope = options.scope === "team" && canTeam ? "team" : "ich";
  const days = options.days && [7, 14, 30].includes(options.days) ? options.days : 7;
  const end = addDays(today, days - 1);
  const previewEnd = addDays(today, 30);
  const riskEnd = addDays(today, 45);
  const mine: Prisma.OrderWhereInput = { OR: [{ leadUserId: user.id }, { members: { some: { userId: user.id } } }] };
  const visibleOpen: Prisma.OrderWhereInput = { AND: [orderScope(user), { status: { in: [...OPEN_ORDER] } }] };

  const orders = await db.order.findMany({
    where: { AND: [visibleOpen, scope === "ich" ? mine : {}] },
    select: {
      id: true,
      number: true,
      title: true,
      status: true,
      nextStep: true,
      nextStepDue: true,
      nextStepOwnerId: true,
      leadUserId: true,
      startDate: true,
      company: { select: { id: true, name: true } },
      contacts: { select: { canProvideMaterial: true, canApprove: true, contact: { select: { firstName: true, lastName: true } } } },
    },
  });
  const orderIds = orders.map((o) => o.id);
  const orderById = new Map(orders.map((o) => [o.id, o]));
  const orderLabel = (id: string | null | undefined) => {
    const o = id ? orderById.get(id) : null;
    return o ? { label: `${o.number} · ${o.company.name}`, href: `/auftraege/${o.id}` } : null;
  };

  const startInstant = zonedInstant(today, "00:00");
  const endInstant = zonedInstant(addDays(end, 1), "00:00");
  const sales = hasPermission(user, "sales.view");
  const finance = hasPermission(user, "finance.view");

  const [blockers, tasks, meetings, commitments, followUps, milestones] = await Promise.all([
    orderIds.length ? openBlockers(db, { orderIds }) : Promise.resolve([] as OpenBlocker[]),
    db.task.findMany({
      where: {
        status: { in: [...OPEN_TASK] },
        dueDate: { not: null, lte: end },
        AND: [scope === "ich" ? { assigneeId: user.id } : {}, { OR: [{ orderId: null, ...(canTeam ? {} : { assigneeId: user.id }) }, { order: visibleOpen }] }],
      },
      orderBy: [{ dueDate: "asc" }, { sortOrder: "asc" }],
      take: 200,
      select: { id: true, title: true, dueDate: true, status: true, orderId: true, estimateMinutes: true, assignee: { select: { id: true, name: true } }, order: { select: { id: true, number: true, company: { select: { name: true } } } } },
    }),
    db.meeting.findMany({
      where: { status: "PLANNED", scheduledAt: { gte: startInstant, lt: endInstant }, OR: [{ ownerUserId: user.id }, ...(orderIds.length ? [{ orderId: { in: orderIds } }] : []), ...(scope === "team" ? [{ orderId: null }] : [])] },
      orderBy: { scheduledAt: "asc" },
      select: { id: true, title: true, scheduledAt: true, durationMinutes: true, location: true, orderId: true, company: { select: { id: true, name: true } } },
    }),
    db.activity.findMany({
      where: {
        type: "COMMITMENT",
        doneAt: null,
        dueDate: { not: null, lte: end },
        OR: [{ ownerUserId: user.id }, { ownerUserId: null, authorUserId: user.id }, ...(scope === "team" && orderIds.length ? [{ orderId: { in: orderIds } }] : [])],
      },
      orderBy: { dueDate: "asc" },
      take: 100,
      select: { id: true, title: true, dueDate: true, orderId: true, ownerUserId: true, company: { select: { id: true, name: true } } },
    }),
    sales
      ? db.lead.findMany({
          where: { status: "OPEN", followUpAt: { not: null, lte: end }, ...(scope === "ich" ? { ownerId: user.id } : {}) },
          orderBy: { followUpAt: "asc" },
          take: 100,
          select: { id: true, companyName: true, nextStep: true, followUpAt: true, owner: { select: { name: true } } },
        })
      : Promise.resolve([]),
    orderIds.length
      ? db.milestone.findMany({
          where: { orderId: { in: orderIds }, status: "PLANNED", plannedDate: { not: null, lte: riskEnd } },
          orderBy: { plannedDate: "asc" },
          select: { id: true, title: true, plannedDate: true, baselineDate: true, orderId: true },
        })
      : Promise.resolve([]),
  ]);

  // ── Wer wartet auf wen ────────────────────────────────────────────────────
  const waiting: TodayWaiting[] = blockers.map((b) => {
    const order = orderById.get(b.orderId)!;
    const responsible = order.contacts.find((c) => (b.kind === "APPROVAL" ? c.canApprove : c.canProvideMaterial)) ?? order.contacts[0];
    return { ...b, order: { label: `${order.number} · ${order.company.name}`, href: `/auftraege/${order.id}` }, contact: responsible ? `${responsible.contact.firstName} ${responsible.contact.lastName}` : null };
  });

  // ── Plan ──────────────────────────────────────────────────────────────────
  const blockedTasks = new Map<string, string>();
  for (const b of blockers) if (b.taskId && !blockedTasks.has(b.taskId)) blockedTasks.set(b.taskId, b.reason);

  const items: PlanItem[] = [];
  for (const t of tasks) {
    const day = t.dueDate!;
    items.push({
      key: `task-${t.id}`,
      kind: "TASK",
      day,
      time: null,
      title: t.title,
      context: t.order ? { label: `${t.order.number} · ${t.order.company.name}`, href: `/auftraege/${t.order.id}` } : null,
      href: t.orderId ? `/auftraege/${t.orderId}/aufgaben?aufgabe=${t.id}#aufgabe-${t.id}` : `/heute?aufgabe=${t.id}#aufgabe-${t.id}`,
      overdue: day < today,
      taskId: t.id,
      commitmentId: null,
      waitsFor: blockedTasks.get(t.id) ?? null,
      person: scope === "team" ? (t.assignee?.name ?? "nicht zugewiesen") : null,
      note: t.status === "DOING" ? "in Arbeit" : t.status === "REVIEW" ? "in Prüfung" : null,
    });
  }
  for (const m of meetings) {
    items.push({
      key: `meeting-${m.id}`,
      kind: "MEETING",
      day: toDay(m.scheduledAt),
      time: clock(m.scheduledAt),
      title: m.title,
      context: orderLabel(m.orderId) ?? (m.company ? { label: m.company.name, href: `/kunden/${m.company.id}` } : null),
      href: m.orderId ? `/auftraege/${m.orderId}` : m.company ? `/kunden/${m.company.id}` : "/kalender",
      overdue: false,
      taskId: null,
      commitmentId: null,
      waitsFor: null,
      person: null,
      note: [`${m.durationMinutes} Min.`, m.location].filter(Boolean).join(" · "),
    });
  }
  for (const c of commitments) {
    items.push({
      key: `commitment-${c.id}`,
      kind: "COMMITMENT",
      day: c.dueDate!,
      time: null,
      title: c.title,
      context: orderLabel(c.orderId) ?? (c.company ? { label: c.company.name, href: `/kunden/${c.company.id}` } : null),
      href: c.orderId ? `/auftraege/${c.orderId}/verlauf` : c.company ? `/kunden/${c.company.id}` : "/heute",
      overdue: c.dueDate! < today,
      taskId: null,
      commitmentId: c.id,
      waitsFor: null,
      person: null,
      note: null,
    });
  }
  for (const l of followUps) {
    items.push({
      key: `lead-${l.id}`,
      kind: "FOLLOW_UP",
      day: l.followUpAt!,
      time: null,
      title: l.nextStep ? `${l.companyName}: ${l.nextStep}` : `${l.companyName} nachfassen`,
      context: null,
      href: `/vertrieb/anfragen/${l.id}`,
      overdue: l.followUpAt! < today,
      taskId: null,
      commitmentId: null,
      waitsFor: null,
      person: scope === "team" ? (l.owner?.name ?? null) : null,
      note: null,
    });
  }
  for (const ms of milestones) {
    if (!ms.plannedDate || ms.plannedDate < today || ms.plannedDate > end) continue;
    items.push({ key: `milestone-${ms.id}`, kind: "MILESTONE", day: ms.plannedDate, time: null, title: ms.title, context: orderLabel(ms.orderId), href: `/auftraege/${ms.orderId}`, overdue: false, taskId: null, commitmentId: null, waitsFor: null, person: null, note: null });
  }
  for (const o of orders) {
    if (!o.nextStep || !o.nextStepDue || o.nextStepDue > end || o.status !== "ACTIVE") continue;
    if (scope === "ich" && (o.nextStepOwnerId ?? o.leadUserId) !== user.id) continue;
    items.push({ key: `step-${o.id}`, kind: "STEP", day: o.nextStepDue, time: null, title: o.nextStep, context: orderLabel(o.id), href: `/auftraege/${o.id}`, overdue: o.nextStepDue < today, taskId: null, commitmentId: null, waitsFor: null, person: null, note: null });
  }
  const KIND_ORDER: Record<PlanItem["kind"], number> = { MEETING: 0, STEP: 1, COMMITMENT: 2, TASK: 3, FOLLOW_UP: 4, MILESTONE: 5 };
  items.sort((a, b) => a.day.getTime() - b.day.getTime() || (a.time ?? "99").localeCompare(b.time ?? "99") || KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.title.localeCompare(b.title, "de"));
  const overdue = items.filter((i) => i.overdue);
  const planMap = new Map<string, PlanItem[]>();
  for (const item of items.filter((i) => !i.overdue)) {
    const key = isoDay(item.day);
    planMap.set(key, [...(planMap.get(key) ?? []), item]);
  }
  if (!planMap.has(isoDay(today))) planMap.set(isoDay(today), []);
  const plan = [...planMap.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, list]) => ({ day: list[0]?.day ?? today, items: list }));

  // ── Gefährdete Meilensteine ───────────────────────────────────────────────
  const lateByMilestone = milestones.length
    ? await db.task.groupBy({ by: ["milestoneId"], where: { milestoneId: { in: milestones.map((m) => m.id) }, status: { in: [...OPEN_TASK] }, dueDate: { lt: today } }, _count: { _all: true } })
    : [];
  const risks: MilestoneRisk[] = [];
  for (const ms of milestones) {
    const seen = new Set<string>();
    const causes = blockers
      .filter((b) => b.milestoneId === ms.id && (seen.has(b.targetId) ? false : (seen.add(b.targetId), true)))
      .map((b) => ({ sentence: blockerSentence(b), href: b.href, since: b.since, waitingOn: b.waitingOn }));
    const overdueTasks = lateByMilestone.find((g) => g.milestoneId === ms.id)?._count._all ?? 0;
    const passed = !!ms.plannedDate && ms.plannedDate < today;
    if (causes.length === 0 && overdueTasks === 0 && !passed) continue;
    risks.push({ id: ms.id, title: ms.title, date: ms.plannedDate, baselineDate: ms.baselineDate, order: orderLabel(ms.orderId)!, causes, overdueTasks });
  }

  // ── Entscheidungen ────────────────────────────────────────────────────────
  const decisions: TodayDecision[] = [];
  const byCause = new Map<string, OpenBlocker>();
  for (const b of blockers) {
    const known = byCause.get(b.targetId);
    // Je Ursache zählt der nächstliegende Meilenstein.
    if (!known || (b.milestoneDate && (!known.milestoneDate || b.milestoneDate < known.milestoneDate))) byCause.set(b.targetId, b);
  }
  for (const b of byCause.values()) {
    const waitedDays = daysBetween(b.since, today);
    const daysToMilestone = b.milestoneDate ? daysBetween(today, b.milestoneDate) : null;
    if (b.waitingOn === "CLIENT" && !(daysToMilestone !== null && daysToMilestone <= 45) && waitedDays < 7) continue;
    const urgency = b.waitingOn === "AGENCY" ? b.since : b.milestoneDate ? addDays(b.milestoneDate, -14) : addDays(b.since, 7);
    decisions.push({
      key: `blocker-${b.targetId}`,
      sentence: blockerSentence(b),
      context: orderLabel(b.orderId),
      detail: blockerDetail(b, today),
      href: b.href,
      action: ACTION[b.kind][b.waitingOn],
      urgency,
      side: b.waitingOn,
      remindOrderId: b.kind === "MATERIAL" && b.waitingOn === "CLIENT" ? b.orderId : null,
    });
  }
  for (const item of overdue) {
    if (item.kind !== "TASK" && item.kind !== "COMMITMENT" && item.kind !== "STEP") continue;
    const what = item.kind === "TASK" ? "Aufgabe" : item.kind === "COMMITMENT" ? "Zusage" : "Nächster Schritt";
    decisions.push({
      key: `late-${item.key}`,
      sentence: `${what} überfällig: ${item.title}.`,
      context: item.context,
      detail: [relativeDay(item.day, today), item.person, item.waitsFor ? `wartet: ${item.waitsFor}` : null].filter(Boolean).join(" · "),
      href: item.href,
      action: item.kind === "TASK" ? "Aufgabe öffnen" : item.kind === "COMMITMENT" ? "Zusage ansehen" : "Auftrag öffnen",
      urgency: item.day,
      side: "TASK",
      remindOrderId: null,
    });
  }
  for (const o of orders) {
    if (o.status !== "ACTIVE" || o.nextStep || o.leadUserId !== user.id) continue;
    decisions.push({ key: `nostep-${o.id}`, sentence: `Für „${o.title}“ ist kein nächster Schritt festgelegt.`, context: orderLabel(o.id), detail: null, href: `/auftraege/${o.id}`, action: "Nächsten Schritt festlegen", urgency: today, side: "TASK", remindOrderId: null });
  }

  if (hasPermission(user, "sales.manage")) {
    const questions = await db.quoteQuestion.findMany({
      where: { answeredAt: null, authorContactId: { not: null }, quoteVersion: { status: "SENT", quote: scope === "ich" ? { ownerId: user.id } : {} } },
      orderBy: { createdAt: "asc" },
      take: 10,
      select: { id: true, body: true, createdAt: true, authorName: true, quoteVersion: { select: { quote: { select: { id: true, number: true, company: { select: { name: true } } } } } } },
    });
    for (const q of questions) {
      const quote = q.quoteVersion.quote;
      decisions.push({
        key: `question-${q.id}`,
        sentence: `Rückfrage zum Angebot ${quote.number}: „${q.body.length > 110 ? `${q.body.slice(0, 107)}…` : q.body}“`,
        context: { label: `${quote.number} · ${quote.company.name}`, href: `/vertrieb/angebote/${quote.id}` },
        detail: `${q.authorName} wartet ${relativeDay(toDay(q.createdAt), today, "since")}`,
        href: `/vertrieb/angebote/${quote.id}#fragen`,
        action: "Rückfrage beantworten",
        urgency: toDay(q.createdAt),
        side: "SALES",
        remindOrderId: null,
      });
    }
  }

  if (finance && (hasPermission(user, "finance.prepare") || hasPermission(user, "finance.finalize"))) {
    const canFinalize = hasPermission(user, "finance.finalize");
    const [drafts, ready, reminders] = await Promise.all([
      canFinalize ? db.invoice.findMany({ where: { status: "DRAFT" }, select: { grossCents: true, createdAt: true } }) : Promise.resolve([]),
      db.billableItem.findMany({ where: { status: "READY", costKind: { not: "MEDIA_BUDGET" }, order: visibleOpen }, select: { netCents: true, readyAt: true } }),
      // Nur Rechnungen, bei denen wirklich eine Erinnerung ansteht – Zahlungszusagen und Pausen zählen nicht.
      canFinalize ? dueReminders(db, today) : Promise.resolve([]),
    ]);
    if (ready.length > 0) {
      const oldest = ready.map((r) => r.readyAt).filter((d): d is Date => !!d).sort((a, b) => a.getTime() - b.getTime())[0];
      decisions.push({
        key: "finance-ready",
        sentence: `${ready.length === 1 ? "Eine Leistung ist" : `${ready.length} Leistungen sind`} abrechenbar: ${formatMoney(ready.reduce((sum, r) => sum + r.netCents, 0))} netto.`,
        context: null,
        detail: oldest ? `älteste ${relativeDay(toDay(oldest), today, "since")} abrechenbar` : null,
        href: "/finanzen",
        action: "Rechnung vorbereiten",
        urgency: oldest ? toDay(oldest) : today,
        side: "FINANCE",
        remindOrderId: null,
      });
    }
    if (drafts.length > 0) {
      const oldest = drafts.map((d) => d.createdAt).sort((a, b) => a.getTime() - b.getTime())[0];
      decisions.push({
        key: "finance-drafts",
        sentence: `${drafts.length === 1 ? "Ein Rechnungsentwurf wartet" : `${drafts.length} Rechnungsentwürfe warten`} auf das Ausstellen: ${formatMoney(drafts.reduce((sum, d) => sum + d.grossCents, 0))} brutto.`,
        context: null,
        detail: `ältester ${relativeDay(toDay(oldest), today, "since")} vorbereitet`,
        href: "/finanzen/rechnungen?status=DRAFT",
        action: "Entwürfe prüfen",
        urgency: toDay(oldest),
        side: "FINANCE",
        remindOrderId: null,
      });
    }
    if (reminders.length > 0) {
      const oldest = Math.max(...reminders.map((r) => r.daysOverdue));
      decisions.push({
        key: "finance-overdue",
        sentence: `${reminders.length === 1 ? `${reminders[0].number} ist überfällig` : `${reminders.length} Rechnungen sind überfällig`}: ${formatMoney(reminders.reduce((sum, r) => sum + r.openCents, 0))} offen.`,
        context: reminders.length === 1 ? { label: reminders[0].company, href: `/finanzen/rechnungen/${reminders[0].invoiceId}` } : null,
        detail: `${reminders.length === 1 ? "" : "älteste "}seit ${oldest} ${oldest === 1 ? "Tag" : "Tagen"} überfällig · Erinnerung steht an`,
        href: reminders.length === 1 ? `/finanzen/rechnungen/${reminders[0].invoiceId}` : "/finanzen/mahnungen",
        action: reminders.length === 1 ? "Rechnung öffnen" : "Erinnerungen ansehen",
        urgency: addDays(today, -oldest),
        side: "FINANCE",
        remindOrderId: null,
      });
    }
  }
  const SIDE_ORDER: Record<TodayDecision["side"], number> = { AGENCY: 0, CLIENT: 1, TASK: 2, SALES: 3, FINANCE: 4 };
  decisions.sort((a, b) => a.urgency.getTime() - b.urgency.getTime() || SIDE_ORDER[a.side] - SIDE_ORDER[b.side]);

  // ── 30-Tage-Vorschau ──────────────────────────────────────────────────────
  const preview: PreviewEntry[] = [];
  for (const o of orders) {
    if (o.startDate && o.startDate > today && o.startDate <= previewEnd && o.status === "PREPARING") {
      preview.push({ key: `start-${o.id}`, day: o.startDate, kind: "START", title: o.title, context: `${o.number} · ${o.company.name}`, href: `/auftraege/${o.id}`, amountCents: null });
    }
  }
  for (const ms of milestones) {
    if (!ms.plannedDate || ms.plannedDate < today || ms.plannedDate > previewEnd) continue;
    const o = orderById.get(ms.orderId)!;
    preview.push({ key: `ms-${ms.id}`, day: ms.plannedDate, kind: "MILESTONE", title: ms.title, context: `${o.number} · ${o.company.name}`, href: `/auftraege/${o.id}`, amountCents: null });
  }
  const [contracts, renewals, billables, receivables, promises] = await Promise.all([
    orderIds.length
      ? db.contract.findMany({ where: { orderId: { in: orderIds }, status: { in: ["ACTIVE", "PAUSED", "TERMINATED"] }, endDate: { gte: today, lte: previewEnd } }, select: { id: true, title: true, endDate: true, orderId: true } })
      : Promise.resolve([]),
    hasPermission(user, "support.manage")
      ? db.renewal.findMany({
          where: { doneAt: null, renewsOn: { gte: today, lte: previewEnd }, managedSite: { company: companyScope(user) } },
          orderBy: { renewsOn: "asc" },
          take: 30,
          select: { id: true, name: true, kind: true, renewsOn: true, costCents: true, payer: true, managedSite: { select: { name: true, company: { select: { name: true } } } } },
        })
      : Promise.resolve([]),
    finance
      ? db.billableItem.findMany({
          where: { status: { in: ["PLANNED", "READY"] }, costKind: { not: "MEDIA_BUDGET" }, plannedDate: { gte: today, lte: previewEnd }, order: visibleOpen },
          orderBy: { plannedDate: "asc" },
          take: 40,
          select: { id: true, title: true, plannedDate: true, netCents: true, orderId: true, order: { select: { number: true, company: { select: { name: true } } } } },
        })
      : Promise.resolve([]),
    finance
      ? db.invoice.findMany({
          where: { status: { in: ["ISSUED", "PARTIALLY_PAID"] }, type: { not: "CANCELLATION" }, dueDate: { gte: today, lte: previewEnd } },
          orderBy: { dueDate: "asc" },
          take: 40,
          select: { id: true, number: true, dueDate: true, grossCents: true, paidCents: true, creditedCents: true, status: true, type: true, company: { select: { name: true } } },
        })
      : Promise.resolve([]),
    finance
      ? db.paymentPromise.findMany({ where: { status: "OPEN", promisedDate: { gte: today, lte: previewEnd } }, select: { id: true, promisedDate: true, amountCents: true, invoiceId: true } })
      : Promise.resolve([]),
  ]);
  for (const c of contracts) {
    const o = orderById.get(c.orderId);
    preview.push({ key: `contract-${c.id}`, day: c.endDate!, kind: "CONTRACT_END", title: `${c.title} endet`, context: o ? `${o.number} · ${o.company.name}` : null, href: `/auftraege/${c.orderId}/betreuung`, amountCents: null });
  }
  for (const r of renewals) {
    preview.push({ key: `renewal-${r.id}`, day: r.renewsOn, kind: "RENEWAL", title: `${r.name} verlängert sich`, context: `${r.managedSite.company.name} · zahlt: ${r.payer}`, href: "/support", amountCents: r.payer === "Agentur" ? r.costCents : null });
  }
  for (const b of billables) {
    preview.push({ key: `billable-${b.id}`, day: b.plannedDate!, kind: "INVOICING", title: b.title, context: `${b.order.number} · ${b.order.company.name}`, href: `/auftraege/${b.orderId}/finanzen`, amountCents: b.netCents });
  }
  for (const i of receivables) {
    const open = openCents(i);
    if (open <= 0) continue;
    const promise = promises.find((p) => p.invoiceId === i.id);
    preview.push({ key: `invoice-${i.id}`, day: promise?.promisedDate ?? i.dueDate!, kind: "PAYMENT", title: `${i.number} ${promise ? "zugesagt" : "fällig"}`, context: i.company.name, href: `/finanzen/rechnungen/${i.id}`, amountCents: promise?.amountCents ?? open });
  }
  preview.sort((a, b) => a.day.getTime() - b.day.getTime() || a.kind.localeCompare(b.kind));

  // ── Auslastung ────────────────────────────────────────────────────────────
  let capacity: CapacityWeek[] | null = null;
  if (scope === "ich" || hasPermission(user, "capacity.view")) {
    const people = await db.user.findMany({
      where: scope === "ich" ? { id: user.id } : { active: true, role: { in: ["OWNER", "PROJECT_LEAD", "STAFF"] } },
      select: { id: true, name: true, weeklyMinutes: true, absences: { where: { toDate: { gte: today }, fromDate: { lte: previewEnd } }, select: { fromDate: true, toDate: true } } },
    });
    const holidays = await getHolidaySet();
    const firstWeek = startOfWeek(today);
    const lastDay = addDays(firstWeek, 4 * 7 - 1);
    const [load, reservations] = await Promise.all([
      db.task.findMany({ where: { assigneeId: { in: people.map((p) => p.id) }, status: { in: [...OPEN_TASK] }, dueDate: { gte: firstWeek, lte: lastDay } }, select: { assigneeId: true, dueDate: true, estimateMinutes: true } }),
      db.capacityReservation.findMany({ where: { userId: { in: people.map((p) => p.id) }, weekStart: { gte: firstWeek, lte: lastDay } }, select: { userId: true, weekStart: true, minutes: true } }),
    ]);
    capacity = [];
    for (let w = 0; w < 4; w++) {
      const weekStart = addDays(firstWeek, w * 7);
      const weekEnd = addDays(weekStart, 6);
      let available = 0;
      let planned = 0;
      let unestimated = 0;
      const overbooked: string[] = [];
      for (const person of people) {
        let workDays = 0;
        for (let d = 0; d < 7; d++) {
          const date = addDays(weekStart, d);
          if (isWeekend(date) || holidays.has(isoDay(date))) continue;
          if (person.absences.some((a) => a.fromDate <= date && a.toDate >= date)) continue;
          workDays++;
        }
        const personAvailable = Math.round((person.weeklyMinutes * workDays) / 5);
        const personTasks = load.filter((t) => t.assigneeId === person.id && t.dueDate! >= weekStart && t.dueDate! <= weekEnd);
        const personPlanned = personTasks.reduce((sum, t) => sum + (t.estimateMinutes ?? 0), 0) + reservations.filter((r) => r.userId === person.id && isoDay(r.weekStart) === isoDay(weekStart)).reduce((sum, r) => sum + r.minutes, 0);
        unestimated += personTasks.filter((t) => t.estimateMinutes == null).length;
        available += personAvailable;
        planned += personPlanned;
        if (personPlanned > personAvailable && personPlanned > 0) overbooked.push(person.name);
      }
      capacity.push({ weekStart, week: isoWeek(weekStart), availableMinutes: available, plannedMinutes: planned, unestimated, overbooked });
    }
  }

  return { today, scope, canTeam, days, decisions, overdue, plan, waiting, risks, preview, capacity };
}
