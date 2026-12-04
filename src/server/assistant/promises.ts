import "server-only";
import { redactEntry, seesAmounts } from "@/lib/activity-view";
import { formatDay, toDay, today as currentDay } from "@/lib/dates";
import { db } from "@/lib/db";
import { BILLING_MODE, CHANGE_STATUS } from "@/lib/labels";
import { hasPermission } from "@/lib/permissions";
import type { SessionUser } from "@/lib/session";
import { changeNet } from "@/server/changes";
import { parseOutcomes } from "@/server/meetings";
import { activityScope, excerpt, meetingScope, orderLabel, verlaufHref, type AssistantContext, type Entry, type EntryGroup } from "./context";

// „Was habe ich diesem Kunden versprochen?“ – Zusagen, vereinbarter Umfang, Termine,
// Entscheidungen und Nachträge, jeweils mit der Stelle, an der es steht. Nichts wird ergänzt
// oder geschätzt: Wo kein Eintrag vorliegt, bleibt die Gruppe leer.

export interface PromiseDigest {
  kind: "versprechen";
  asOf: Date;
  groups: EntryGroup[];
}

export async function customerPromises(user: SessionUser, ctx: AssistantContext, asOf: Date = currentDay()): Promise<PromiseDigest> {
  const amounts = seesAmounts(user);
  const sales = hasPermission(user, "sales.view");
  const [activities, orders, changes, meetings] = await Promise.all([
    db.activity.findMany({
      where: { AND: [activityScope(ctx), { type: { in: ["COMMITMENT", "DECISION"] } }] },
      orderBy: { occurredAt: "desc" },
      take: 200,
      select: { id: true, type: true, title: true, body: true, occurredAt: true, orderId: true, dueDate: true, doneAt: true, ownerUserId: true, authorUserId: true, linkUrl: true, linkLabel: true },
    }),
    db.order.findMany({
      where: { id: { in: ctx.focusIds } },
      orderBy: { createdAt: "asc" },
      select: {
        id: true,
        number: true,
        title: true,
        promisedOutcome: true,
        targetDate: true,
        status: true,
        quote: { select: { id: true, number: true } },
        items: {
          where: { status: { not: "CANCELLED" } },
          orderBy: { sortOrder: "asc" },
          select: { id: true, title: true, billing: true, costKind: true, mediaPayer: true, netCents: true, includedRevisions: true, sourceChangeRequestId: true, deliverables: { orderBy: { sortOrder: "asc" }, select: { title: true } } },
        },
        milestones: { where: { status: { not: "CANCELLED" }, customerVisible: true, plannedDate: { not: null } }, orderBy: { plannedDate: "asc" }, select: { id: true, title: true, plannedDate: true, baselineDate: true, status: true, doneAt: true } },
      },
    }),
    db.changeRequest.findMany({
      where: { orderId: { in: ctx.focusIds }, status: { in: ["OFFERED", "CONFIRMED"] } },
      orderBy: { createdAt: "asc" },
      select: { id: true, orderId: true, number: true, title: true, addition: true, status: true, quantityMilli: true, unitPriceCents: true, confirmedAt: true, offeredAt: true, scheduleImpactDays: true },
    }),
    db.meeting.findMany({
      where: { AND: [meetingScope(ctx), { status: { in: ["PLANNED", "HELD"] } }] },
      orderBy: { scheduledAt: "asc" },
      take: 100,
      select: { id: true, title: true, status: true, scheduledAt: true, orderId: true, outcomes: true },
    }),
  ]);

  const ownerIds = [...new Set(activities.map((a) => a.ownerUserId).filter((id): id is string => !!id))];
  const owners = ownerIds.length ? await db.user.findMany({ where: { id: { in: ownerIds } }, select: { id: true, name: true } }) : [];
  const ownerName = (id: string | null) => owners.find((o) => o.id === id)?.name ?? null;

  const fromActivity = (a: (typeof activities)[number]): Entry => {
    const shown = redactEntry(user, a);
    const overdue = a.type === "COMMITMENT" && !a.doneAt && !!a.dueDate && a.dueDate < asOf;
    const owner = ownerName(a.ownerUserId);
    const note =
      a.type === "COMMITMENT"
        ? a.doneAt
          ? `erledigt am ${formatDay(toDay(a.doneAt))}`
          : [overdue ? "überfällig" : "offen", owner ? `zuständig: ${owner}` : null].filter(Boolean).join(" · ")
        : null;
    return {
      id: a.id,
      text: shown.title,
      detail: excerpt(user, shown.body),
      day: a.type === "COMMITMENT" ? a.dueDate : toDay(a.occurredAt),
      note,
      tone: a.type === "COMMITMENT" ? (a.doneAt ? "ok" : overdue ? "bad" : "warn") : "neutral",
      cents: null,
      source: { label: `Verlauf ${orderLabel(ctx, a.orderId)}`, href: verlaufHref(ctx, a) },
    };
  };

  const commitments = activities.filter((a) => a.type === "COMMITMENT");
  const open = commitments.filter((a) => !a.doneAt).sort((a, b) => (a.dueDate?.getTime() ?? Infinity) - (b.dueDate?.getTime() ?? Infinity));
  const done = commitments.filter((a) => a.doneAt).slice(0, 15);

  // Vereinbarter Umfang: Ergebnis und Leistungen, mit Angebot oder Nachtrag als Quelle.
  const scope: Entry[] = [];
  for (const order of orders) {
    const umfang = { label: `Umfang ${order.number}`, href: `/auftraege/${order.id}/umfang` };
    const quote = order.quote && sales ? { label: `Angebot ${order.quote.number}`, href: `/vertrieb/angebote/${order.quote.id}` } : umfang;
    if (order.promisedOutcome.trim()) {
      scope.push({ id: `ergebnis-${order.id}`, text: excerpt(user, order.promisedOutcome, 400)!, detail: null, day: null, note: "Vereinbartes Ergebnis", tone: "neutral", cents: null, source: { label: `Auftrag ${order.number}`, href: `/auftraege/${order.id}` } });
    }
    for (const item of order.items) {
      const parts: string[] = [];
      if (item.costKind === "MEDIA_BUDGET") parts.push(item.mediaPayer === "CLIENT_DIRECT" ? "Werbebudget, zahlt der Kunde direkt an die Plattform" : item.mediaPayer === "VIA_AGENCY" ? "Werbebudget, läuft über die Agentur" : "Werbebudget");
      else parts.push(BILLING_MODE[item.billing] ?? item.billing);
      const titles = item.deliverables.map((d) => d.title);
      if (titles.length) parts.push(titles.length > 8 ? `${titles.length} Liefergegenstände` : titles.join(", "));
      if (item.includedRevisions) parts.push(`${item.includedRevisions} Korrekturrunde${item.includedRevisions === 1 ? "" : "n"} enthalten`);
      const change = item.sourceChangeRequestId ? changes.find((c) => c.id === item.sourceChangeRequestId) : null;
      scope.push({
        id: `leistung-${item.id}`,
        text: excerpt(user, item.title)!,
        detail: excerpt(user, parts.join(" · "), 400),
        day: null,
        note: item.billing === "MONTHLY" ? "je Monat" : null,
        tone: "neutral",
        cents: amounts ? item.netCents : null,
        source: change ? { label: `Nachtrag ${change.number}`, href: `/auftraege/${order.id}/umfang#nachtrag-${change.id}` } : quote,
      });
    }
  }

  // Termine: Zieltermin, für den Kunden sichtbare Meilensteine, geplante Besprechungen.
  const dates: Entry[] = [];
  for (const order of orders) {
    if (order.targetDate) {
      dates.push({ id: `ziel-${order.id}`, text: `Zieltermin „${order.title}“`, detail: null, day: order.targetDate, note: order.status === "COMPLETED" ? "abgeschlossen" : order.targetDate < asOf ? "überschritten" : null, tone: order.status === "COMPLETED" ? "ok" : order.targetDate < asOf ? "bad" : "neutral", cents: null, source: { label: `Auftrag ${order.number}`, href: `/auftraege/${order.id}` } });
    }
    for (const m of order.milestones) {
      const isDone = m.status === "DONE" || !!m.doneAt;
      const late = !isDone && m.plannedDate! < asOf;
      const moved = m.baselineDate && m.baselineDate.getTime() !== m.plannedDate!.getTime() ? `zuerst zugesagt für ${formatDay(m.baselineDate)}` : null;
      dates.push({ id: `meilenstein-${m.id}`, text: m.title, detail: moved, day: m.plannedDate, note: isDone ? "erreicht" : late ? "überfällig" : null, tone: isDone ? "ok" : late ? "bad" : "neutral", cents: null, source: { label: `Meilensteine ${order.number}`, href: `/auftraege/${order.id}/aufgaben` } });
    }
  }
  for (const meeting of meetings.filter((m) => m.status === "PLANNED")) {
    dates.push({ id: `termin-${meeting.id}`, text: meeting.title, detail: null, day: toDay(meeting.scheduledAt), note: "Besprechung geplant", tone: "info", cents: null, source: { label: "Termin", href: `/kalender/termin/${meeting.id}` } });
  }
  dates.sort((a, b) => (a.day?.getTime() ?? 0) - (b.day?.getTime() ?? 0));

  // Entscheidungen: aus dem Verlauf; aus Besprechungen nur, was dort noch nicht als Eintrag steht.
  const decisions: Entry[] = activities.filter((a) => a.type === "DECISION").slice(0, 40).map(fromActivity);
  const known = new Set(activities.map((a) => a.id));
  for (const meeting of meetings.filter((m) => m.status === "HELD")) {
    for (const outcome of parseOutcomes(meeting.outcomes)) {
      if (outcome.kind !== "DECISION" || (outcome.activityId && known.has(outcome.activityId))) continue;
      decisions.push({ id: `besprechung-${meeting.id}-${outcome.id}`, text: excerpt(user, outcome.text, 400)!, detail: outcome.topic ? `Zu: ${outcome.topic}` : null, day: toDay(meeting.scheduledAt), note: null, tone: "neutral", cents: null, source: { label: `Besprechung „${meeting.title}“`, href: `/kalender/termin/${meeting.id}` } });
    }
  }
  decisions.sort((a, b) => (b.day?.getTime() ?? 0) - (a.day?.getTime() ?? 0));

  const changeEntries: Entry[] = changes.map((c) => ({
    id: `nachtrag-${c.id}`,
    text: `${c.number} ${excerpt(user, c.title) ?? ""}`.trim(),
    detail: excerpt(user, c.addition),
    day: c.confirmedAt ? toDay(c.confirmedAt) : c.offeredAt ? toDay(c.offeredAt) : null,
    note: c.status === "CONFIRMED" ? "bestätigt" : `${CHANGE_STATUS.OFFERED.label.toLowerCase()} – noch nicht verbindlich`,
    tone: c.status === "CONFIRMED" ? "ok" : "warn",
    cents: amounts ? changeNet(c) : null,
    source: { label: `Nachtrag ${c.number}`, href: `/auftraege/${c.orderId}/umfang#nachtrag-${c.id}` },
  }));

  return {
    kind: "versprechen",
    asOf,
    groups: [
      { key: "zusagen-offen", title: "Offene Zusagen", empty: "Im Verlauf steht keine offene Zusage.", entries: open.map(fromActivity) },
      { key: "umfang", title: "Vereinbarter Umfang", empty: "Für diesen Kunden ist kein Auftrag mit Leistungen sichtbar.", entries: scope },
      { key: "termine", title: "Zugesagte Termine", empty: "Es sind keine Termine festgelegt.", entries: dates },
      { key: "nachtraege", title: "Nachträge", empty: "Kein Nachtrag wurde angeboten oder bestätigt.", entries: changeEntries },
      { key: "entscheidungen", title: "Entscheidungen", empty: "Im Verlauf und in Besprechungen ist keine Entscheidung festgehalten.", entries: decisions },
      { key: "zusagen-erledigt", title: "Erledigte Zusagen", empty: "Noch keine Zusage wurde als erledigt vermerkt.", entries: done.map(fromActivity) },
    ],
  };
}
