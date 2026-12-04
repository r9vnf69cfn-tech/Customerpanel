import "server-only";
import { portalOrderScope, type PortalViewer } from "@/lib/access";
import { audit, changedFields } from "@/lib/audit";
import { addDays, addMonths, endOfMonth, formatDay, formatMonth, isWeekend, isoDay, startOfMonth, today } from "@/lib/dates";
import { db, type Db, type Tx } from "@/lib/db";
import { ActionError, assertVersion } from "@/lib/errors";
import { formatDuration, formatMoney } from "@/lib/money";
import { loadAgency } from "@/lib/settings";
import { logActivity } from "@/server/activity";
import { emitEvent } from "@/server/events";
import { notify, notifyMany } from "@/server/notify";
import { parseTemplate } from "@/server/template-types";
import type { Prisma } from "@/generated/prisma/client";

// Betreuungsverträge.
//
// Ein Vertrag hat einen Grundpreis und – als eigene, bestätigte Vertragsänderungen –
// Preisänderungen mit Wirksamkeitsdatum. Je Abrechnungsmonat entsteht genau ein Zeitraum
// mit Aufgaben, Kontingent, Berichtsentwurf und abrechenbarer Position. Eindeutige Schlüssel
// in der Datenbank sorgen dafür, dass wiederholte oder parallele Läufe nichts verdoppeln.

export interface ContractActor {
  userId: string | null;
  contactId?: string | null;
  label: string;
}

/** Preis, der in einem Zeitraum gilt: Grundpreis bzw. jüngste bestätigte Änderung mit Wirksamkeit ≤ Zeitraumbeginn. */
export function contractPriceAt(contract: { basePriceCents: number; priceChanges: { status: string; effectiveFrom: Date; newPriceCents: number }[] }, date: Date): number {
  const effective = contract.priceChanges
    .filter((c) => c.status === "CONFIRMED" && c.effectiveFrom <= date)
    .sort((a, b) => a.effectiveFrom.getTime() - b.effectiveFrom.getTime())
    .pop();
  return effective ? effective.newPriceCents : contract.basePriceCents;
}

/** Erster Tag des nächsten noch nicht begonnenen Abrechnungsmonats. */
export function nextPeriodStart(contract: { startDate: Date }, now: Date): Date {
  const next = startOfMonth(addMonths(now, 1));
  return contract.startDate > next ? startOfMonth(contract.startDate.getUTCDate() === 1 ? contract.startDate : addMonths(contract.startDate, 1)) : next;
}

/**
 * Schlägt eine Preisänderung für genau einen laufenden Vertrag vor. Sie wirkt frühestens ab
 * dem nächsten vereinbarten Monat und erst nach dokumentierter Bestätigung.
 */
export async function proposePriceChange(input: { contractId: string; newPriceCents: number; effectiveFrom: Date; reason: string }, actor: ContractActor) {
  return db.$transaction(async (tx) => {
    const contract = await tx.contract.findUnique({ where: { id: input.contractId }, include: { priceChanges: true, periods: { include: { billableItem: true } }, company: true } });
    if (!contract) throw new ActionError("Der Vertrag wurde nicht gefunden.");
    if (contract.status !== "ACTIVE" && contract.status !== "PAUSED") throw new ActionError("Nur laufende Verträge können geändert werden.");
    const agency = await loadAgency(tx);
    const now = today(agency.timezone);
    if (input.effectiveFrom.getUTCDate() !== 1) throw new ActionError("Die Änderung gilt ab einem Monatsersten.", { effectiveFrom: "Bitte den ersten Tag eines Monats wählen." });
    const earliest = nextPeriodStart(contract, now);
    if (input.effectiveFrom < earliest) {
      throw new ActionError(`Die Änderung kann frühestens ab ${formatDay(earliest)} gelten – dem nächsten vereinbarten Monat.`, { effectiveFrom: `Frühestens ${formatDay(earliest)}.` });
    }
    if (input.newPriceCents < 0) throw new ActionError("Der neue Preis darf nicht negativ sein.");
    const invoiced = contract.periods.find((p) => p.periodStart >= input.effectiveFrom && p.billableItem?.status === "INVOICED");
    if (invoiced) throw new ActionError(`Der Zeitraum ${formatMonth(invoiced.periodStart)} ist bereits abgerechnet. Bitte ein späteres Wirksamkeitsdatum wählen.`);
    if (contract.priceChanges.some((c) => c.status === "PROPOSED")) throw new ActionError("Für diesen Vertrag liegt bereits eine offene Preisänderung vor. Bestätigen oder verwerfen Sie diese zuerst.");
    const oldPriceCents = contractPriceAt(contract, input.effectiveFrom);
    if (oldPriceCents === input.newPriceCents) throw new ActionError("Der neue Preis entspricht dem bisherigen.");
    const change = await tx.contractPriceChange.create({
      data: { contractId: contract.id, oldPriceCents, newPriceCents: input.newPriceCents, effectiveFrom: input.effectiveFrom, reason: input.reason, createdById: actor.userId },
    });
    await audit(
      { actorUserId: actor.userId, actorLabel: actor.label, action: "contract.price_proposed", entityType: "Contract", entityId: contract.id, summary: `Preisänderung für ${contract.number} vorgeschlagen: ${formatMoney(oldPriceCents)} → ${formatMoney(input.newPriceCents)} ab ${formatDay(input.effectiveFrom)}`, before: { priceCents: oldPriceCents }, after: { priceCents: input.newPriceCents, effectiveFrom: isoDay(input.effectiveFrom), reason: input.reason }, companyId: contract.companyId, orderId: contract.orderId },
      tx,
    );
    return change;
  });
}

/**
 * Bestätigt eine Preisänderung mit Beleg (wer, wie, wann). Erst danach gilt der neue Preis –
 * für Zeiträume ab dem Wirksamkeitsdatum. Frühere Monate und ausgestellte Belege bleiben
 * unverändert.
 */
export async function confirmPriceChange(input: { changeId: string; confirmedByName: string; method: string; note?: string | null }, actor: ContractActor) {
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "ContractPriceChange" WHERE id = ${input.changeId} FOR UPDATE`;
    const change = await tx.contractPriceChange.findUnique({ where: { id: input.changeId }, include: { contract: { include: { periods: { include: { billableItem: true } } } } } });
    if (!change) throw new ActionError("Die Preisänderung wurde nicht gefunden.");
    if (change.status === "CONFIRMED") return change;
    if (change.status !== "PROPOSED") throw new ActionError("Diese Preisänderung ist nicht mehr offen.");
    const contract = change.contract;
    const updated = await tx.contractPriceChange.update({
      where: { id: change.id },
      data: { status: "CONFIRMED", confirmedAt: new Date(), confirmedByName: input.confirmedByName, confirmationMethod: input.method, confirmationNote: input.note ?? null },
    });
    // Bereits angelegte, noch nicht abgerechnete Zeiträume ab Wirksamkeit übernehmen den neuen Preis.
    for (const period of contract.periods) {
      if (period.periodStart < change.effectiveFrom) continue;
      if (period.billableItem?.status === "INVOICED") continue;
      await tx.contractPeriod.update({ where: { id: period.id }, data: { priceCents: change.newPriceCents } });
      if (period.billableItemId) await tx.billableItem.update({ where: { id: period.billableItemId }, data: { unitPriceCents: change.newPriceCents, netCents: change.newPriceCents } });
    }
    await logActivity(
      {
        type: "DECISION",
        title: `Preisänderung für ${contract.title} bestätigt`,
        body: `Das neue Honorar gilt ab ${formatDay(change.effectiveFrom)}. Bestätigt von ${input.confirmedByName} (${input.method}). Frühere Monate und ausgestellte Belege bleiben unverändert.`,
        companyId: contract.companyId,
        orderId: contract.orderId,
        authorUserId: actor.contactId ? null : actor.userId,
        authorContactId: actor.contactId ?? null,
        authorLabel: actor.label,
        clientVisible: true,
      },
      tx,
    );
    await audit(
      { actorUserId: actor.contactId ? null : actor.userId, actorContactId: actor.contactId ?? null, actorLabel: actor.label, action: "contract.price_confirmed", entityType: "Contract", entityId: contract.id, summary: `Preisänderung für ${contract.number} bestätigt: ${formatMoney(change.newPriceCents)} ab ${formatDay(change.effectiveFrom)}`, before: { priceCents: change.oldPriceCents }, after: { priceCents: change.newPriceCents, effectiveFrom: isoDay(change.effectiveFrom), confirmedByName: input.confirmedByName, method: input.method, note: input.note ?? null }, companyId: contract.companyId, orderId: contract.orderId },
      tx,
    );
    return updated;
  });
}

export async function rejectPriceChange(input: { changeId: string; note?: string | null }, actor: ContractActor) {
  const change = await db.contractPriceChange.findUnique({ where: { id: input.changeId }, include: { contract: true } });
  if (!change) throw new ActionError("Die Preisänderung wurde nicht gefunden.");
  if (change.status !== "PROPOSED") throw new ActionError("Diese Preisänderung ist nicht mehr offen.");
  await db.contractPriceChange.update({ where: { id: change.id }, data: { status: "REJECTED", confirmationNote: input.note ?? null } });
  await audit({ actorUserId: actor.contactId ? null : actor.userId, actorContactId: actor.contactId ?? null, actorLabel: actor.label, action: "contract.price_rejected", entityType: "Contract", entityId: change.contractId, summary: `Preisänderung für ${change.contract.number} verworfen`, after: { note: input.note ?? null }, companyId: change.contract.companyId, orderId: change.contract.orderId });
}

export interface PeriodUsage {
  includedMinutes: number | null;
  carriedOverMinutes: number;
  extraApprovedMinutes: number;
  /** Verfügbare Zeit im Zeitraum (enthalten + Übertrag + freigegebenes Zusatzbudget). */
  availableMinutes: number | null;
  usedMinutes: number;
  goodwillMinutes: number;
  internalMinutes: number;
  remainingMinutes: number | null;
  /** Hochrechnung zum Monatsende bei gleichbleibendem Verbrauch. */
  forecastMinutes: number | null;
  usedPct: number | null;
  /** Geschätzter Aufwand der noch offenen Aufgaben des Zeitraums. */
  openTaskMinutes: number;
  overrunExpected: boolean;
}

/** Verbrauch eines Zeitraums. Nur abrechenbare Zeit zählt gegen das Kontingent; Kulanz und internes zählen nicht. */
export async function periodUsage(client: Db, periodId: string, now: Date): Promise<PeriodUsage> {
  const period = await client.contractPeriod.findUnique({ where: { id: periodId }, include: { timeEntries: true, tasks: true } });
  if (!period) throw new ActionError("Der Zeitraum wurde nicht gefunden.");
  const sum = (kind: string) => period.timeEntries.filter((e) => e.kind === kind).reduce((acc, e) => acc + e.minutes, 0);
  const usedMinutes = sum("BILLABLE");
  const availableMinutes = period.includedMinutes === null ? null : period.includedMinutes + period.carriedOverMinutes + period.extraApprovedMinutes;
  const totalDays = Math.round((period.periodEnd.getTime() - period.periodStart.getTime()) / 86400000) + 1;
  const elapsedDays = Math.min(totalDays, Math.max(0, Math.round((now.getTime() - period.periodStart.getTime()) / 86400000) + 1));
  // Offene Aufgaben zählen mit dem Rest ihrer Schätzung: Was auf eine Aufgabe schon gebucht ist, steckt bereits im Verbrauch.
  const bookedOn = (taskId: string) => period.timeEntries.filter((e) => e.taskId === taskId && e.kind === "BILLABLE").reduce((acc, e) => acc + e.minutes, 0);
  const openTaskMinutes = period.tasks.filter((t) => t.status !== "DONE" && t.status !== "CANCELLED").reduce((acc, t) => acc + Math.max(0, (t.estimateMinutes ?? 0) - bookedOn(t.id)), 0);
  // Erwarteter Stand zum Monatsende: Verbrauch plus geplante, noch offene Aufgaben. Eine lineare
  // Fortschreibung des bisherigen Verbrauchs zählt erst ab der Monatsmitte – vorher würde ein
  // einzelner Eintrag am Monatsanfang den ganzen Monat hochrechnen.
  const linear = elapsedDays * 2 >= totalDays && elapsedDays < totalDays ? Math.round((usedMinutes * totalDays) / elapsedDays) : 0;
  const forecastMinutes = elapsedDays >= totalDays ? usedMinutes : Math.max(usedMinutes + openTaskMinutes, linear);
  return {
    includedMinutes: period.includedMinutes,
    carriedOverMinutes: period.carriedOverMinutes,
    extraApprovedMinutes: period.extraApprovedMinutes,
    availableMinutes,
    usedMinutes,
    goodwillMinutes: sum("GOODWILL"),
    internalMinutes: sum("INTERNAL"),
    remainingMinutes: availableMinutes === null ? null : availableMinutes - usedMinutes,
    forecastMinutes,
    usedPct: availableMinutes ? Math.round((usedMinutes * 100) / availableMinutes) : null,
    openTaskMinutes,
    overrunExpected: availableMinutes !== null && forecastMinutes > availableMinutes,
  };
}

/**
 * Legt eine abrechenbare Position höchstens einmal an. Treffen zwei Läufe gleichzeitig ein,
 * gewinnt der erste; der zweite erhält dieselbe Position zurück.
 */
async function billableOnce(client: Db, data: Prisma.BillableItemUncheckedCreateInput) {
  const existing = await client.billableItem.findUnique({ where: { uniqueKey: data.uniqueKey } });
  if (existing) return existing;
  try {
    return await client.billableItem.create({ data });
  } catch (error) {
    if ((error as { code?: string }).code !== "P2002") throw error;
    return client.billableItem.findUniqueOrThrow({ where: { uniqueKey: data.uniqueKey } });
  }
}

function periodKey(contractId: string, periodStart: Date) {
  return `period:${contractId}:${isoDay(periodStart)}`;
}

/**
 * Legt den Zeitraum eines Vertragsmonats an – oder ergänzt, was noch fehlt. Mehrfaches und
 * paralleles Ausführen ist gefahrlos: Zeitraum, Aufgaben, Berichtsentwurf und abrechenbare
 * Position sind jeweils über eindeutige Schlüssel abgesichert.
 */
export async function ensurePeriod(contractId: string, periodStartInput: Date, client: typeof db = db) {
  const periodStart = startOfMonth(periodStartInput);
  const periodEnd = endOfMonth(periodStart);
  const contract = await client.contract.findUnique({
    where: { id: contractId },
    include: { priceChanges: true, pauses: true, orderItem: { include: { templateVersion: true } }, order: true },
  });
  if (!contract) throw new ActionError("Der Vertrag wurde nicht gefunden.");
  if (contract.status !== "ACTIVE") return { period: null, created: false, skipped: "Der Vertrag läuft nicht." };
  if (contract.startDate > periodEnd) return { period: null, created: false, skipped: "Der Zeitraum liegt vor Vertragsbeginn." };
  if (contract.endDate && contract.endDate < periodStart) return { period: null, created: false, skipped: "Der Vertrag ist beendet." };
  if (contract.pauses.some((p) => p.fromDate <= periodStart && p.toDate >= periodEnd)) return { period: null, created: false, skipped: "Der Vertrag ist in diesem Monat pausiert." };

  const priceCents = contractPriceAt(contract, periodStart);
  let created = false;
  let period = await client.contractPeriod.findUnique({ where: { contractId_periodStart: { contractId, periodStart } } });
  if (!period) {
    // Übertrag aus dem Vormonat, wenn vereinbart
    let carriedOverMinutes = 0;
    if (contract.rolloverPolicy === "CARRY_OVER" && contract.includedMinutes) {
      const previous = await client.contractPeriod.findUnique({ where: { contractId_periodStart: { contractId, periodStart: startOfMonth(addMonths(periodStart, -1)) } }, include: { timeEntries: true } });
      if (previous && previous.includedMinutes !== null) {
        const used = previous.timeEntries.filter((e) => e.kind === "BILLABLE").reduce((acc, e) => acc + e.minutes, 0);
        carriedOverMinutes = Math.max(0, previous.includedMinutes + previous.carriedOverMinutes + previous.extraApprovedMinutes - used);
        if (contract.rolloverMaxMinutes !== null) carriedOverMinutes = Math.min(carriedOverMinutes, contract.rolloverMaxMinutes);
      }
    }
    try {
      period = await client.contractPeriod.create({ data: { contractId, periodStart, periodEnd, priceCents, includedMinutes: contract.includedMinutes, carriedOverMinutes } });
      created = true;
    } catch (error) {
      if ((error as { code?: string }).code !== "P2002") throw error;
      period = await client.contractPeriod.findUnique({ where: { contractId_periodStart: { contractId, periodStart } } });
    }
  }
  if (!period) throw new Error("Zeitraum konnte nicht angelegt werden.");

  // Abrechenbare Position des Monats (genau eine je Vertrag und Monat)
  if (!period.billableItemId) {
    const uniqueKey = periodKey(contractId, periodStart);
    const billable = await billableOnce(client, {
      orderId: contract.orderId,
      orderItemId: contract.orderItemId,
      uniqueKey,
      kind: "PERIOD",
      sourceType: "CONTRACT_PERIOD",
      sourceId: period.id,
      sourceLabel: `Vertrag ${contract.number}, ${formatMonth(periodStart)}`,
      title: `${contract.title} – ${formatMonth(periodStart)}`,
      description: contract.includedServices,
      quantityMilli: 1000,
      unit: "Monat",
      unitPriceCents: period.priceCents,
      taxRateBp: contract.taxRateBp,
      netCents: period.priceCents,
      costKind: contract.orderItem?.costKind ?? "FEE",
      trigger: contract.billInAdvance ? "ORDER_START" : "PERIOD_END",
      plannedDate: contract.billInAdvance ? periodStart : addDays(periodEnd, 1),
      servicePeriodStart: periodStart,
      servicePeriodEnd: periodEnd,
      status: contract.billInAdvance ? "READY" : "PLANNED",
      readyAt: contract.billInAdvance ? new Date() : null,
    });
    await client.contractPeriod.updateMany({ where: { id: period.id, billableItemId: null }, data: { billableItemId: billable.id } });
  }

  // Wiederkehrende Aufgaben aus der Vorlagenfassung des Auftrags. Solange die Einrichtung der
  // Leistung läuft (offene Meilensteine aus der Vorlage), gibt es noch nichts zu betreuen: Die
  // Aufgaben entstehen mit dem Abschluss der Einrichtung – und dann nur die, deren Termin noch
  // nicht verstrichen ist.
  const definition = parseTemplate(contract.orderItem?.templateVersion?.definition);
  if (definition.recurringTasks.length) {
    const setup = contract.orderItemId ? await client.milestone.findMany({ where: { orderItemId: contract.orderItemId, key: { not: null }, status: { not: "CANCELLED" } }, select: { status: true, doneAt: true } }) : [];
    if (setup.every((m) => m.status === "DONE")) {
      const agency = await loadAgency();
      const liveSince = setup.reduce<Date | null>((max, m) => (m.doneAt && (!max || m.doneAt > max) ? m.doneAt : max), null);
      const liveDay = liveSince ? today(agency.timezone, liveSince) : null;
      const holidays = new Set((await client.holiday.findMany({ where: { date: { gte: periodStart, lte: periodEnd } }, select: { date: true } })).map((h) => isoDay(h.date)));
      const free = (d: Date) => isWeekend(d) || holidays.has(isoDay(d));
      // Fällig am genannten Tag des Monats – fällt er auf ein Wochenende oder einen Feiertag, am nächsten Werktag.
      const dueOn = (dayOfPeriod: number) => {
        const planned = addDays(periodStart, Math.min(Math.max(dayOfPeriod, 1), 28) - 1);
        let next = planned;
        while (free(next) && next < periodEnd) next = addDays(next, 1);
        if (!free(next)) return next;
        let previous = planned;
        while (free(previous) && previous > periodStart) previous = addDays(previous, -1);
        return previous;
      };
      const rows = definition.recurringTasks
        .map((t, index) => ({
          orderId: contract.orderId,
          orderItemId: contract.orderItemId,
          contractPeriodId: period.id,
          templateKey: t.key,
          title: `${t.title} – ${formatMonth(periodStart)}`,
          assigneeId: contract.responsibleUserId,
          dueDate: dueOn(t.dayOfPeriod),
          estimateMinutes: t.estimateMinutes ?? null,
          checklist: (t.checklist ?? []).map((text, i) => ({ id: `c${i + 1}`, text, done: false })) as unknown as Prisma.InputJsonValue,
          sourceType: "CONTRACT_PERIOD",
          sourceId: period.id,
          sortOrder: index,
        }))
        .filter((t) => !liveDay || t.dueDate >= liveDay);
      if (rows.length) await client.task.createMany({ skipDuplicates: true, data: rows });
    }
  }

  // Berichtsentwurf des Zeitraums (genau einer)
  if (!period.reportId) {
    const fresh = await client.contractPeriod.findUnique({ where: { id: period.id }, select: { reportId: true } });
    if (!fresh?.reportId) {
      const report = await client.report.create({
        data: {
          companyId: contract.companyId,
          orderId: contract.orderId,
          title: `${contract.title} – Bericht ${formatMonth(periodStart)}`,
          periodStart,
          periodEnd,
          content: { goal: "", workDone: "", insights: "", nextSteps: "", decisions: "", kpis: [] } as Prisma.InputJsonValue,
        },
      });
      const linked = await client.contractPeriod.updateMany({ where: { id: period.id, reportId: null }, data: { reportId: report.id } });
      if (linked.count === 0) await client.report.delete({ where: { id: report.id } }); // paralleler Lauf war schneller
    }
  }
  return { period: await client.contractPeriod.findUnique({ where: { id: period.id } }), created, skipped: null as string | null };
}

/** Monatslauf: legt für alle laufenden Verträge den Zeitraum des Monats an und schließt abgelaufene Zeiträume. */
export async function runMonthly(now: Date): Promise<{ created: number; existing: number; skipped: number; closed: number }> {
  const periodStart = startOfMonth(now);
  const contracts = await db.contract.findMany({ where: { status: "ACTIVE", startDate: { lte: endOfMonth(now) } }, select: { id: true } });
  let created = 0;
  let existing = 0;
  let skipped = 0;
  for (const contract of contracts) {
    const result = await ensurePeriod(contract.id, periodStart);
    if (result.skipped) skipped++;
    else if (result.created) created++;
    else existing++;
  }
  const closed = await closeEndedPeriods(now);
  return { created, existing, skipped, closed };
}

/** Schließt abgelaufene Zeiträume ab und stellt nachträglich abzurechnende Monate abrechenbar. */
export async function closeEndedPeriods(now: Date): Promise<number> {
  const day = today((await loadAgency()).timezone, now);
  const ended = await db.contractPeriod.findMany({
    where: { status: "OPEN", periodEnd: { lt: day } },
    include: { contract: true, timeEntries: { where: { kind: "BILLABLE" }, select: { minutes: true } } },
  });
  for (const period of ended) {
    await db.contractPeriod.update({ where: { id: period.id }, data: { status: "CLOSED", closedAt: new Date() } });
    if (period.billableItemId) await db.billableItem.updateMany({ where: { id: period.billableItemId, status: "PLANNED" }, data: { status: "READY", readyAt: new Date() } });
    await billOverage(period, period.contract, period.timeEntries.reduce((acc, e) => acc + e.minutes, 0));
  }
  return ended.length;
}

/**
 * Mehrarbeit über das verfügbare Kontingent hinaus wird nur berechnet, wenn der Vertrag das so
 * vorsieht („wird nach Aufwand berechnet“). Je Zeitraum entsteht dafür genau eine Position.
 */
async function billOverage(
  period: { id: string; periodStart: Date; periodEnd: Date; includedMinutes: number | null; carriedOverMinutes: number; extraApprovedMinutes: number },
  contract: { number: string; title: string; orderId: string; orderItemId: string | null; overagePolicy: string; overageRateCents: number | null; taxRateBp: number },
  usedMinutes: number,
) {
  if (contract.overagePolicy !== "BILL" || !contract.overageRateCents || period.includedMinutes === null) return;
  const overMinutes = usedMinutes - (period.includedMinutes + period.carriedOverMinutes + period.extraApprovedMinutes);
  if (overMinutes <= 0) return;
  const uniqueKey = `overage:${period.id}`;
  await billableOnce(db, {
    orderId: contract.orderId,
    orderItemId: contract.orderItemId,
    uniqueKey,
    kind: "OVERAGE",
    sourceType: "CONTRACT_OVERAGE",
    sourceId: period.id,
    sourceLabel: `Vertrag ${contract.number}, Mehrarbeit ${formatMonth(period.periodStart)}`,
    title: `Mehrarbeit ${contract.title} – ${formatMonth(period.periodStart)}`,
    description: `${formatDuration(overMinutes)} über dem vereinbarten Kontingent`,
    quantityMilli: Math.round((overMinutes * 1000) / 60),
    unit: "Std.",
    unitPriceCents: contract.overageRateCents,
    taxRateBp: contract.taxRateBp,
    netCents: Math.round((overMinutes * contract.overageRateCents) / 60),
    trigger: "PERIOD_END",
    plannedDate: addDays(period.periodEnd, 1),
    servicePeriodStart: period.periodStart,
    servicePeriodEnd: period.periodEnd,
    status: "READY",
    readyAt: new Date(),
  });
}

/** Meldet einmal je Zeitraum, wenn das Kontingent die Warnschwelle erreicht. */
export async function checkContingent(periodId: string, now: Date) {
  const agency = await loadAgency();
  const usage = await periodUsage(db, periodId, now);
  if (usage.usedPct === null) return usage;
  // Die Warnschwelle steht in der Regel „Kontingent fast erschöpft“; ohne Regel gilt die Agentureinstellung.
  const rule = await db.automationRule.findUnique({ where: { key: "contingent_low" }, select: { conditions: true } });
  const stored = rule?.conditions && typeof rule.conditions === "object" ? Number((rule.conditions as Record<string, unknown>).thresholdPct) : NaN;
  const threshold = Number.isFinite(stored) && stored > 0 ? stored : agency.reminderRules.contingentWarnPct;
  if (usage.usedPct >= threshold || usage.overrunExpected) {
    const period = await db.contractPeriod.findUnique({ where: { id: periodId }, include: { contract: true } });
    if (period) {
      // Je Zeitraum höchstens eine Warnung und eine Meldung „erschöpft“.
      await emitEvent("contingent.threshold", { entityType: "ContractPeriod", entityId: periodId, orderId: period.contract.orderId, companyId: period.contract.companyId, data: { usedPct: usage.usedPct, dedupe: usage.usedPct >= 100 ? "erschoepft" : "warnung" } });
    }
  }
  return usage;
}

/** Bucht freigegebenes Zusatzbudget auf den Zeitraum – innerhalb einer laufenden Transaktion. */
async function applyExtraBudget(tx: Tx, input: { periodId: string; minutes: number; approvedByName: string; method: string }, actor: ContractActor) {
  if (!Number.isInteger(input.minutes) || input.minutes <= 0) throw new ActionError("Bitte ein Zusatzbudget über 0 angeben.", { minutes: "Dauer fehlt." });
  const period = await tx.contractPeriod.findUnique({ where: { id: input.periodId }, include: { contract: true } });
  if (!period) throw new ActionError("Der Zeitraum wurde nicht gefunden.");
  const updated = await tx.contractPeriod.update({ where: { id: period.id }, data: { extraApprovedMinutes: { increment: input.minutes } } });
  const contract = period.contract;
  if (contract.overageRateCents && contract.overagePolicy !== "GOODWILL") {
    const uniqueKey = `extra:${period.id}:${updated.extraApprovedMinutes}`;
    const netCents = Math.round((input.minutes * contract.overageRateCents) / 60);
    await tx.billableItem.upsert({
      where: { uniqueKey },
      update: {},
      create: {
        orderId: contract.orderId,
        orderItemId: contract.orderItemId,
        uniqueKey,
        kind: "OVERAGE",
        sourceType: "EXTRA_BUDGET",
        sourceId: period.id,
        sourceLabel: `Zusatzbudget ${formatMonth(period.periodStart)}, freigegeben von ${input.approvedByName} (${input.method})`,
        title: `Zusatzbudget ${contract.title} – ${formatMonth(period.periodStart)}`,
        description: `${formatDuration(input.minutes)} zusätzlich zum vereinbarten Kontingent`,
        quantityMilli: Math.round((input.minutes * 1000) / 60),
        unit: "Std.",
        unitPriceCents: contract.overageRateCents,
        taxRateBp: contract.taxRateBp,
        netCents,
        trigger: "PERIOD_END",
        plannedDate: addDays(period.periodEnd, 1),
        servicePeriodStart: period.periodStart,
        servicePeriodEnd: period.periodEnd,
        status: "PLANNED",
      },
    });
  }
  await logActivity({ type: "DECISION", title: `Zusatzbudget für ${formatMonth(period.periodStart)} freigegeben`, body: `${formatDuration(input.minutes)} zusätzlich. Freigegeben von ${input.approvedByName} (${input.method}).`, companyId: contract.companyId, orderId: contract.orderId, authorUserId: actor.contactId ? null : actor.userId, authorContactId: actor.contactId ?? null, authorLabel: actor.label, clientVisible: true }, tx);
  await audit({ actorUserId: actor.contactId ? null : actor.userId, actorContactId: actor.contactId ?? null, actorLabel: actor.label, action: "contract.extra_budget", entityType: "ContractPeriod", entityId: period.id, summary: `Zusatzbudget ${formatDuration(input.minutes)} für ${contract.number} (${formatMonth(period.periodStart)})`, after: { minutes: input.minutes, approvedByName: input.approvedByName, method: input.method }, companyId: contract.companyId, orderId: contract.orderId }, tx);
  return updated;
}

/** Gibt zusätzliches Zeitbudget für einen Zeitraum frei (dokumentiert, wer zugestimmt hat). */
export async function approveExtraBudget(input: { periodId: string; minutes: number; approvedByName: string; method: string }, actor: ContractActor) {
  return db.$transaction((tx) => applyExtraBudget(tx, input, actor));
}

// ── Zusatzbudget beim Kunden anfragen ───────────────────────────────────────
//
// Eine Anfrage steht als für den Kunden sichtbarer Eintrag im Verlauf des Auftrags; ihr Stand
// liegt in `meta`. Die Entscheidung läuft unter einer Zeilensperre, damit eine doppelte
// Bestätigung (zwei Fenster, zwei Personen) das Budget nur einmal erhöht.

const EXTRA_REQUEST = "extra_budget_request";

export type ExtraBudgetStatus = "OPEN" | "APPROVED" | "DECLINED" | "WITHDRAWN";

export interface ExtraBudgetRequest {
  id: string;
  periodId: string;
  contractId: string;
  orderId: string | null;
  minutes: number;
  reason: string;
  status: ExtraBudgetStatus;
  requestedAt: Date;
  requestedBy: string | null;
  decidedAt: Date | null;
  decidedByName: string | null;
  method: string | null;
  note: string | null;
}

function toRequest(activity: { id: string; orderId: string | null; occurredAt: Date; authorLabel: string | null; meta: unknown }): ExtraBudgetRequest | null {
  const meta = activity.meta && typeof activity.meta === "object" && !Array.isArray(activity.meta) ? (activity.meta as Record<string, unknown>) : null;
  if (!meta || meta.kind !== EXTRA_REQUEST) return null;
  const text = (value: unknown) => (typeof value === "string" && value ? value : null);
  const status = text(meta.status);
  const decidedAt = text(meta.decidedAt);
  return {
    id: activity.id,
    periodId: text(meta.periodId) ?? "",
    contractId: text(meta.contractId) ?? "",
    orderId: activity.orderId,
    minutes: Number(meta.minutes) || 0,
    reason: text(meta.reason) ?? "",
    status: status === "APPROVED" || status === "DECLINED" || status === "WITHDRAWN" ? status : "OPEN",
    requestedAt: activity.occurredAt,
    requestedBy: activity.authorLabel,
    decidedAt: decidedAt ? new Date(decidedAt) : null,
    decidedByName: text(meta.decidedByName),
    method: text(meta.method),
    note: text(meta.note),
  };
}

/** Anfragen über Zusatzbudget eines Auftrags (neueste zuerst), wahlweise nur eines Zeitraums. */
export async function extraBudgetRequests(client: Db, where: { orderId: string; periodId?: string }): Promise<ExtraBudgetRequest[]> {
  const rows = await client.activity.findMany({
    where: { orderId: where.orderId, meta: { path: ["kind"], equals: EXTRA_REQUEST } },
    orderBy: { occurredAt: "desc" },
    select: { id: true, orderId: true, occurredAt: true, authorLabel: true, meta: true },
  });
  return rows.map(toRequest).filter((r): r is ExtraBudgetRequest => !!r && (!where.periodId || r.periodId === where.periodId));
}

/** Fragt beim Kunden zusätzliches Zeitbudget für einen Zeitraum an. Je Zeitraum ist höchstens eine Anfrage offen. */
export async function requestExtraBudget(input: { periodId: string; minutes: number; reason: string }, actor: ContractActor): Promise<ExtraBudgetRequest> {
  if (!Number.isInteger(input.minutes) || input.minutes <= 0) throw new ActionError("Bitte ein Zusatzbudget über 0 angeben.", { minutes: "Dauer fehlt." });
  const reason = input.reason.trim();
  if (!reason) throw new ActionError("Bitte begründen Sie kurz, wofür die zusätzliche Zeit gebraucht wird.", { reason: "Begründung fehlt." });
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "ContractPeriod" WHERE id = ${input.periodId} FOR UPDATE`;
    const period = await tx.contractPeriod.findUnique({ where: { id: input.periodId }, include: { contract: true } });
    if (!period) throw new ActionError("Der Zeitraum wurde nicht gefunden.");
    const contract = period.contract;
    if (contract.status !== "ACTIVE") throw new ActionError("Zusatzbudget lässt sich nur für laufende Verträge anfragen.");
    if (period.includedMinutes === null) throw new ActionError("Für diesen Vertrag ist kein Stundenkontingent vereinbart.");
    const open = (await extraBudgetRequests(tx, { orderId: contract.orderId, periodId: period.id })).find((r) => r.status === "OPEN");
    if (open) throw new ActionError(`Für ${formatMonth(period.periodStart)} wartet bereits eine Anfrage über ${formatDuration(open.minutes)} auf die Entscheidung des Kunden.`);
    const activity = await logActivity(
      {
        type: "STATUS",
        title: `Zusatzbudget für ${formatMonth(period.periodStart)} angefragt`,
        body: `${formatDuration(input.minutes)} zusätzlich zum vereinbarten Kontingent (${contract.title}). ${reason}`,
        companyId: contract.companyId,
        orderId: contract.orderId,
        authorUserId: actor.userId,
        authorLabel: actor.label,
        clientVisible: true,
        meta: { kind: EXTRA_REQUEST, periodId: period.id, contractId: contract.id, minutes: input.minutes, reason, status: "OPEN" },
      },
      tx,
    );
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "contract.extra_budget_requested", entityType: "ContractPeriod", entityId: period.id, summary: `Zusatzbudget ${formatDuration(input.minutes)} für ${contract.number} (${formatMonth(period.periodStart)}) beim Kunden angefragt`, after: { minutes: input.minutes, reason }, companyId: contract.companyId, orderId: contract.orderId }, tx);
    return toRequest(activity)!;
  });
}

/**
 * Entscheidet eine Anfrage über Zusatzbudget. Die Freigabe erhöht das Budget genau einmal:
 * Eine zweite Bestätigung derselben Anfrage ändert nichts mehr.
 */
export async function decideExtraBudget(input: { requestId: string; approve: boolean; decidedByName: string; method: string; note?: string | null }, actor: ContractActor): Promise<{ request: ExtraBudgetRequest; changed: boolean }> {
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Activity" WHERE id = ${input.requestId} FOR UPDATE`;
    const activity = await tx.activity.findUnique({ where: { id: input.requestId } });
    const request = activity ? toRequest(activity) : null;
    if (!activity || !request) throw new ActionError("Die Anfrage wurde nicht gefunden.");
    const wanted: ExtraBudgetStatus = input.approve ? "APPROVED" : "DECLINED";
    if (request.status === wanted) return { request, changed: false };
    if (request.status !== "OPEN") {
      throw new ActionError(request.status === "WITHDRAWN" ? "Die Anfrage wurde zurückgezogen." : request.status === "APPROVED" ? "Das Zusatzbudget ist bereits freigegeben." : "Die Anfrage wurde bereits abgelehnt.");
    }
    const period = await tx.contractPeriod.findUnique({ where: { id: request.periodId }, include: { contract: { include: { order: { select: { leadUserId: true } } } } } });
    if (!period) throw new ActionError("Der Zeitraum wurde nicht gefunden.");
    const contract = period.contract;
    if (input.approve) {
      await applyExtraBudget(tx, { periodId: period.id, minutes: request.minutes, approvedByName: input.decidedByName, method: input.method }, actor);
    } else {
      await logActivity({ type: "DECISION", title: `Zusatzbudget für ${formatMonth(period.periodStart)} abgelehnt`, body: `${formatDuration(request.minutes)} zusätzlich wurden nicht freigegeben. Entschieden von ${input.decidedByName} (${input.method}).${input.note ? ` ${input.note}` : ""}`, companyId: contract.companyId, orderId: contract.orderId, authorUserId: actor.contactId ? null : actor.userId, authorContactId: actor.contactId ?? null, authorLabel: actor.label, clientVisible: true }, tx);
      await audit({ actorUserId: actor.contactId ? null : actor.userId, actorContactId: actor.contactId ?? null, actorLabel: actor.label, action: "contract.extra_budget_declined", entityType: "ContractPeriod", entityId: period.id, summary: `Zusatzbudget ${formatDuration(request.minutes)} für ${contract.number} (${formatMonth(period.periodStart)}) abgelehnt`, after: { minutes: request.minutes, decidedByName: input.decidedByName, method: input.method, note: input.note ?? null }, companyId: contract.companyId, orderId: contract.orderId }, tx);
    }
    const meta = { ...(activity.meta as Record<string, unknown>), status: wanted, decidedAt: new Date().toISOString(), decidedByName: input.decidedByName, method: input.method, note: input.note ?? null };
    const updated = await tx.activity.update({ where: { id: activity.id }, data: { meta: meta as Prisma.InputJsonValue, doneAt: new Date() } });
    if (actor.contactId) {
      await notifyMany([contract.responsibleUserId, contract.order.leadUserId], { type: "DECISION", title: `Zusatzbudget für ${formatMonth(period.periodStart)} ${input.approve ? "freigegeben" : "abgelehnt"}`, body: `${contract.title}: ${formatDuration(request.minutes)} – entschieden von ${input.decidedByName}.`, link: `/auftraege/${contract.orderId}/betreuung?vertrag=${contract.id}` }, tx);
    }
    return { request: toRequest(updated)!, changed: true };
  });
}

/** Zieht eine noch offene Anfrage zurück. */
export async function withdrawExtraBudgetRequest(input: { requestId: string }, actor: ContractActor): Promise<ExtraBudgetRequest> {
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Activity" WHERE id = ${input.requestId} FOR UPDATE`;
    const activity = await tx.activity.findUnique({ where: { id: input.requestId } });
    const request = activity ? toRequest(activity) : null;
    if (!activity || !request) throw new ActionError("Die Anfrage wurde nicht gefunden.");
    if (request.status === "WITHDRAWN") return request;
    if (request.status !== "OPEN") throw new ActionError("Die Anfrage ist bereits entschieden.");
    const meta = { ...(activity.meta as Record<string, unknown>), status: "WITHDRAWN", decidedAt: new Date().toISOString(), decidedByName: actor.label, method: "zurückgezogen" };
    const updated = await tx.activity.update({ where: { id: activity.id }, data: { title: `${activity.title} – zurückgezogen`, meta: meta as Prisma.InputJsonValue, doneAt: new Date() } });
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "contract.extra_budget_withdrawn", entityType: "ContractPeriod", entityId: request.periodId, summary: `Anfrage über Zusatzbudget ${formatDuration(request.minutes)} zurückgezogen`, companyId: activity.companyId, orderId: activity.orderId }, tx);
    return toRequest(updated)!;
  });
}

// ── Pausen ──────────────────────────────────────────────────────────────────

function monthSpan(fromDate: Date, toDate: Date): string {
  return isoDay(startOfMonth(fromDate)) === isoDay(startOfMonth(toDate)) ? formatMonth(fromDate) : `${formatMonth(fromDate)} bis ${formatMonth(toDate)}`;
}

/**
 * Trägt eine Pause für ganze Monate ein. In pausierten Monaten entstehen weder Aufgaben noch
 * Kontingent, Bericht oder Abrechnung. Bereits angelegte Monate lassen sich nicht nachträglich
 * pausieren, und Pausen überschneiden sich nicht.
 */
export async function pauseContract(input: { contractId: string; fromDate: Date; toDate: Date; reason: string }, actor: ContractActor) {
  if (input.toDate < input.fromDate) throw new ActionError("Das Ende der Pause liegt vor dem Beginn.", { toDate: "Liegt vor dem Beginn." });
  const reason = input.reason.trim();
  if (!reason) throw new ActionError("Bitte den Grund der Pause angeben.", { reason: "Grund fehlt." });
  const fromDate = startOfMonth(input.fromDate);
  const toDate = endOfMonth(input.toDate);
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Contract" WHERE id = ${input.contractId} FOR UPDATE`;
    const contract = await tx.contract.findUnique({
      where: { id: input.contractId },
      include: { pauses: true, periods: { where: { periodStart: { gte: fromDate, lte: toDate } }, orderBy: { periodStart: "desc" }, take: 1 } },
    });
    if (!contract) throw new ActionError("Der Vertrag wurde nicht gefunden.");
    if (contract.status !== "ACTIVE" && contract.status !== "PAUSED") throw new ActionError("Nur laufende Verträge lassen sich pausieren.");
    if (toDate < contract.startDate) throw new ActionError("Die Pause liegt vor dem Vertragsbeginn.", { fromDate: "Vor Vertragsbeginn." });
    if (contract.endDate && fromDate > contract.endDate) throw new ActionError(`Der Vertrag endet am ${formatDay(contract.endDate)}. Die Pause liegt danach.`, { fromDate: "Nach Vertragsende." });
    const existing = contract.periods[0];
    if (existing) {
      const next = startOfMonth(addMonths(existing.periodStart, 1));
      throw new ActionError(`Für ${formatMonth(existing.periodStart)} sind Aufgaben, Kontingent und Abrechnung bereits angelegt. Die Pause kann frühestens im ${formatMonth(next)} beginnen.`, { fromDate: `Frühestens ${formatMonth(next)}.` });
    }
    const overlap = contract.pauses.find((p) => p.fromDate <= toDate && p.toDate >= fromDate);
    if (overlap) throw new ActionError(`Die Pause überschneidet sich mit der Pause ${monthSpan(overlap.fromDate, overlap.toDate)}.`, { fromDate: "Überschneidet eine bestehende Pause." });
    const pause = await tx.contractPause.create({ data: { contractId: contract.id, fromDate, toDate, reason, createdById: actor.userId } });
    await logActivity({ type: "DECISION", title: `${contract.title} pausiert: ${monthSpan(fromDate, toDate)}`, body: reason, companyId: contract.companyId, orderId: contract.orderId, authorUserId: actor.userId, authorLabel: actor.label }, tx);
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "contract.paused", entityType: "Contract", entityId: contract.id, summary: `Vertrag ${contract.number} pausiert von ${formatMonth(pause.fromDate)} bis ${formatMonth(pause.toDate)}`, after: { fromDate: isoDay(fromDate), toDate: isoDay(toDate), reason }, companyId: contract.companyId, orderId: contract.orderId }, tx);
    return pause;
  });
}

/** Nimmt eine laufende oder künftige Pause zurück. Abgelaufene Pausen bleiben als Nachweis stehen. */
export async function removePause(input: { pauseId: string }, actor: ContractActor) {
  return db.$transaction(async (tx) => {
    const pause = await tx.contractPause.findUnique({ where: { id: input.pauseId }, include: { contract: true } });
    if (!pause) throw new ActionError("Die Pause wurde nicht gefunden.");
    const now = today((await loadAgency(tx)).timezone);
    if (pause.toDate < now) throw new ActionError("Diese Pause ist bereits abgelaufen und bleibt als Nachweis stehen.");
    await tx.contractPause.delete({ where: { id: pause.id } });
    const contract = pause.contract;
    await logActivity({ type: "DECISION", title: `Pause von ${contract.title} aufgehoben: ${monthSpan(pause.fromDate, pause.toDate)}`, companyId: contract.companyId, orderId: contract.orderId, authorUserId: actor.userId, authorLabel: actor.label }, tx);
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "contract.pause_removed", entityType: "Contract", entityId: contract.id, summary: `Pause von Vertrag ${contract.number} aufgehoben (${monthSpan(pause.fromDate, pause.toDate)})`, before: { fromDate: isoDay(pause.fromDate), toDate: isoDay(pause.toDate), reason: pause.reason }, companyId: contract.companyId, orderId: contract.orderId }, tx);
    return pause;
  });
}

// ── Laufzeit, Kündigung, Verlängerung ───────────────────────────────────────

type TermFields = { startDate: Date; minTermMonths: number; noticeDays: number; renewalMonths?: number | null };

/** Ende der n-ten Vertragsperiode: zuerst die Mindestlaufzeit, danach Verlängerungen um `renewalMonths`. */
function termEndAt(contract: TermFields, index: number): Date {
  const renewal = Math.max(1, contract.renewalMonths ?? 1);
  const first = contract.minTermMonths > 0 ? contract.minTermMonths : renewal;
  return endOfMonth(addMonths(startOfMonth(contract.startDate), first + index * renewal - 1));
}

export interface ContractTerm {
  /** Letzter Tag der Mindestlaufzeit; null, wenn keine vereinbart ist. */
  minTermEnd: Date | null;
  minTermOver: boolean;
  /** Ende der laufenden Vertragsperiode. */
  termEnd: Date;
  /** Frühestes Vertragsende bei Kündigung heute. */
  earliestEnd: Date;
  /** Letzter Tag, an dem eine Kündigung zum frühesten Ende noch rechtzeitig eingeht. */
  noticeDeadline: Date;
  /** Tag, an dem die nächste Vertragsperiode beginnt; null, wenn das Ende feststeht. */
  nextRenewal: Date | null;
  /** Die Frist für die laufende Periode ist verstrichen – die nächste Verlängerung steht fest. */
  renewalFixed: boolean;
  renewalMonths: number;
  /** Der Vertrag läuft Monat für Monat weiter (keine gesonderte Erinnerung nötig). */
  monthly: boolean;
}

/** Laufzeit eines Vertrags zum Stichtag: Mindestlaufzeit, laufende Periode, frühestes Ende, Frist und Verlängerung. */
export function contractTerm(contract: TermFields & { endDate?: Date | null }, now: Date): ContractTerm {
  const renewalMonths = Math.max(1, contract.renewalMonths ?? 1);
  const first = contract.minTermMonths > 0 ? contract.minTermMonths : renewalMonths;
  let current = 0;
  while (termEndAt(contract, current) < now && current < 1200) current++;
  const threshold = addDays(now, contract.noticeDays);
  let exit = current;
  while (termEndAt(contract, exit) < threshold && exit < 1200) exit++;
  const termEnd = termEndAt(contract, current);
  const earliest = termEndAt(contract, exit);
  const minTermEnd = contract.minTermMonths > 0 ? termEndAt(contract, 0) : null;
  return {
    minTermEnd,
    minTermOver: !minTermEnd || minTermEnd < now,
    termEnd,
    earliestEnd: earliest,
    noticeDeadline: addDays(earliest, -contract.noticeDays),
    nextRenewal: contract.endDate ? null : addDays(termEnd, 1),
    renewalFixed: termEnd < earliest,
    renewalMonths,
    monthly: renewalMonths === 1 && (exit >= 1 || first === 1),
  };
}

/**
 * Frühestes Vertragsende bei Kündigung heute: Die Kündigung wirkt zum Ende einer Vertragsperiode
 * (Mindestlaufzeit, danach Verlängerungen) und muss die Kündigungsfrist einhalten.
 */
export function earliestEnd(contract: TermFields, now: Date): Date {
  return contractTerm(contract, now).earliestEnd;
}

export interface ContractReminder {
  kind: "NOTICE_DEADLINE" | "RENEWAL" | "END" | "PAUSE_START" | "PAUSE_END" | "PRICE_OPEN" | "PRICE_EFFECTIVE";
  date: Date;
  title: string;
  detail: string;
  /** Liegt im Erinnerungsfenster des Vertrags (Tage vor dem Termin). */
  due: boolean;
}

const monthsLabel = (n: number) => (n === 1 ? "einen Monat" : `${n} Monate`);

/**
 * Termine, an die ein Vertrag erinnert: Fristende und Verlängerung, Vertragsende, Beginn und
 * Ende einer Pause, offene und kommende Preisänderungen. Alles ergibt sich aus den Vertragsdaten.
 */
export function contractReminders(
  contract: TermFields & {
    status: string;
    endDate: Date | null;
    reminderDaysBeforeEnd: number;
    pauses: { fromDate: Date; toDate: Date; reason: string }[];
    priceChanges: { status: string; effectiveFrom: Date; confirmedByName?: string | null; confirmationMethod?: string | null }[];
  },
  now: Date,
): ContractReminder[] {
  if (contract.status !== "ACTIVE" && contract.status !== "PAUSED") return [];
  const out: Omit<ContractReminder, "due">[] = [];
  if (contract.endDate) {
    if (contract.endDate >= now) out.push({ kind: "END", date: contract.endDate, title: "Vertrag endet", detail: "Vorher offene Aufgaben, Guthaben, letzten Bericht und Schlussabrechnung gemeinsam prüfen." });
  } else {
    const term = contractTerm(contract, now);
    if (term.renewalFixed && term.renewalMonths > 1) {
      out.push({ kind: "RENEWAL", date: addDays(term.termEnd, 1), title: "Vertrag verlängert sich", detail: `Um ${monthsLabel(term.renewalMonths)}. Die Kündigungsfrist für diese Verlängerung ist abgelaufen.` });
    }
    if (!term.monthly) {
      out.push({ kind: "NOTICE_DEADLINE", date: term.noticeDeadline, title: "Kündigungsfrist endet", detail: `Letzter Tag für eine Kündigung zum ${formatDay(term.earliestEnd)}. Danach verlängert sich der Vertrag um ${monthsLabel(term.renewalMonths)}.` });
      out.push({ kind: "RENEWAL", date: addDays(term.earliestEnd, 1), title: "Vertrag verlängert sich", detail: `Um ${monthsLabel(term.renewalMonths)}, wenn bis ${formatDay(term.noticeDeadline)} keine Kündigung eingeht.` });
    }
  }
  for (const pause of contract.pauses) {
    if (pause.toDate < now) continue;
    if (pause.fromDate > now) out.push({ kind: "PAUSE_START", date: pause.fromDate, title: "Pause beginnt", detail: `Bis ${formatDay(pause.toDate)}. ${pause.reason}`.trim() });
    out.push({ kind: "PAUSE_END", date: pause.toDate, title: "Pause läuft aus", detail: `Ab ${formatDay(addDays(pause.toDate, 1))} entstehen wieder Aufgaben, Kontingent und Abrechnung.` });
  }
  for (const change of contract.priceChanges) {
    if (change.status === "PROPOSED") {
      out.push({ kind: "PRICE_OPEN", date: change.effectiveFrom, title: "Preisänderung wartet auf Bestätigung", detail: change.effectiveFrom <= now ? "Die vorgesehene Wirksamkeit ist erreicht. Ohne Bestätigung gilt weiter der bisherige Preis." : `Soll ab ${formatDay(change.effectiveFrom)} gelten. Ohne Bestätigung gilt weiter der bisherige Preis.` });
    } else if (change.status === "CONFIRMED" && change.effectiveFrom > now) {
      out.push({ kind: "PRICE_EFFECTIVE", date: change.effectiveFrom, title: "Neuer Preis gilt", detail: change.confirmedByName ? `Bestätigt von ${change.confirmedByName}${change.confirmationMethod ? ` (${change.confirmationMethod})` : ""}.` : "Bestätigt." });
    }
  }
  const horizon = addDays(now, contract.reminderDaysBeforeEnd);
  return out.sort((a, b) => a.date.getTime() - b.date.getTime()).map((r) => ({ ...r, due: r.date <= horizon }));
}

/**
 * Erfasst eine Kündigung. Der Vertrag endet zum Monatsende – frühestens zum Ende der laufenden
 * Vertragsperiode unter Einhaltung der Frist, es sei denn, beide Seiten beenden ihn einvernehmlich früher.
 */
export async function terminateContract(input: { contractId: string; endDate: Date; note: string; /** Einvernehmlich früher als Mindestlaufzeit und Frist. */ mutual?: boolean }, actor: ContractActor) {
  return db.$transaction(async (tx) => {
    const contract = await tx.contract.findUnique({ where: { id: input.contractId } });
    if (!contract) throw new ActionError("Der Vertrag wurde nicht gefunden.");
    if (contract.status === "ENDED" || contract.status === "TERMINATED") throw new ActionError("Der Vertrag ist bereits gekündigt oder beendet.");
    const now = today((await loadAgency(tx)).timezone);
    const endDate = endOfMonth(input.endDate);
    if (endDate < contract.startDate) throw new ActionError("Das Vertragsende liegt vor dem Vertragsbeginn.", { endDate: "Vor Vertragsbeginn." });
    if (endDate < startOfMonth(now)) throw new ActionError("Das Vertragsende liegt in einem bereits abgeschlossenen Monat.", { endDate: "Liegt in der Vergangenheit." });
    const earliest = earliestEnd(contract, now);
    if (endDate < earliest && !input.mutual) {
      throw new ActionError(`Mit Mindestlaufzeit und Kündigungsfrist endet der Vertrag frühestens am ${formatDay(earliest)}. Für ein früheres Ende wählen Sie „Einvernehmlich früher beenden“.`, { endDate: `Frühestens ${formatDay(earliest)}.` });
    }
    const updated = await tx.contract.update({ where: { id: contract.id }, data: { endDate, terminatedAt: new Date(), terminationNote: input.note, lockVersion: { increment: 1 } } });
    await logActivity({ type: "DECISION", title: `Vertrag ${contract.title} endet am ${formatDay(endDate)}`, body: input.note, companyId: contract.companyId, orderId: contract.orderId, authorUserId: actor.userId, authorLabel: actor.label }, tx);
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "contract.terminated", entityType: "Contract", entityId: contract.id, summary: `Vertrag ${contract.number} zum ${formatDay(endDate)} gekündigt`, after: { endDate: isoDay(endDate), note: input.note, mutual: !!input.mutual && endDate < earliest }, companyId: contract.companyId, orderId: contract.orderId }, tx);
    if (contract.responsibleUserId && contract.responsibleUserId !== actor.userId) {
      await notify({ userId: contract.responsibleUserId, type: "SYSTEM", title: `Vertrag ${contract.title} endet am ${formatDay(endDate)}`, body: "Bitte offene Aufgaben, Guthaben, letzten Bericht und Schlussabrechnung prüfen.", link: `/auftraege/${contract.orderId}/betreuung` }, tx);
    }
    return updated;
  });
}

/** Nimmt eine Kündigung zurück, solange der Vertrag noch läuft. Er verlängert sich dann wieder wie vereinbart. */
export async function withdrawTermination(input: { contractId: string; note?: string | null }, actor: ContractActor) {
  return db.$transaction(async (tx) => {
    const contract = await tx.contract.findUnique({ where: { id: input.contractId } });
    if (!contract) throw new ActionError("Der Vertrag wurde nicht gefunden.");
    if (contract.status !== "ACTIVE" && contract.status !== "PAUSED") throw new ActionError("Der Vertrag ist bereits beendet.");
    if (!contract.endDate) return contract;
    const updated = await tx.contract.update({ where: { id: contract.id }, data: { endDate: null, terminatedAt: null, terminationNote: null, lockVersion: { increment: 1 } } });
    await logActivity({ type: "DECISION", title: `Kündigung von ${contract.title} zurückgenommen`, body: input.note ?? "", companyId: contract.companyId, orderId: contract.orderId, authorUserId: actor.userId, authorLabel: actor.label }, tx);
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "contract.termination_withdrawn", entityType: "Contract", entityId: contract.id, summary: `Kündigung von Vertrag ${contract.number} zurückgenommen`, before: { endDate: isoDay(contract.endDate), note: contract.terminationNote }, after: { note: input.note ?? null }, companyId: contract.companyId, orderId: contract.orderId }, tx);
    return updated;
  });
}

// ── Vertragsbedingungen ─────────────────────────────────────────────────────

export interface ContractTermsPatch {
  includedServices?: string;
  includedMinutes?: number | null;
  rolloverPolicy?: string;
  rolloverMaxMinutes?: number | null;
  overagePolicy?: string;
  overageRateCents?: number | null;
  portalDisplay?: string;
  responsibleUserId?: string | null;
  minTermMonths?: number;
  noticeDays?: number;
  renewalMonths?: number;
  reminderDaysBeforeEnd?: number;
}

const TERM_LABELS: Record<keyof ContractTermsPatch, string> = {
  includedServices: "enthaltene Leistungen",
  includedMinutes: "Stundenkontingent",
  rolloverPolicy: "Umgang mit nicht genutzter Zeit",
  rolloverMaxMinutes: "Obergrenze des Übertrags",
  overagePolicy: "Umgang mit Mehrarbeit",
  overageRateCents: "Stundensatz für Mehrarbeit",
  portalDisplay: "Darstellung im Kundenportal",
  responsibleUserId: "Zuständigkeit",
  minTermMonths: "Mindestlaufzeit",
  noticeDays: "Kündigungsfrist",
  renewalMonths: "Verlängerung",
  reminderDaysBeforeEnd: "Erinnerung vor Terminen",
};

/**
 * Ändert die Bedingungen eines Vertrags – alles außer dem Preis, der nur über eine bestätigte
 * Preisänderung wechselt. Ein geändertes Kontingent gilt für Zeiträume, die danach angelegt werden.
 */
export async function updateContractTerms(input: { contractId: string; patch: ContractTermsPatch; expectedVersion?: number | null }, actor: ContractActor) {
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Contract" WHERE id = ${input.contractId} FOR UPDATE`;
    const contract = await tx.contract.findUnique({ where: { id: input.contractId } });
    if (!contract) throw new ActionError("Der Vertrag wurde nicht gefunden.");
    if (contract.status === "ENDED" || contract.status === "TERMINATED") throw new ActionError("Der Vertrag ist beendet und lässt sich nicht mehr ändern.");
    assertVersion(contract.lockVersion, input.expectedVersion);
    const before = {
      includedServices: contract.includedServices,
      includedMinutes: contract.includedMinutes,
      rolloverPolicy: contract.rolloverPolicy,
      rolloverMaxMinutes: contract.rolloverMaxMinutes,
      overagePolicy: contract.overagePolicy,
      overageRateCents: contract.overageRateCents,
      portalDisplay: contract.portalDisplay,
      responsibleUserId: contract.responsibleUserId,
      minTermMonths: contract.minTermMonths,
      noticeDays: contract.noticeDays,
      renewalMonths: contract.renewalMonths,
      reminderDaysBeforeEnd: contract.reminderDaysBeforeEnd,
    };
    const patch = Object.fromEntries(Object.entries(input.patch).filter(([, value]) => value !== undefined)) as Partial<typeof before>;
    if (typeof patch.includedServices === "string") patch.includedServices = patch.includedServices.trim();
    if (patch.includedMinutes === 0) patch.includedMinutes = null;
    const next = { ...before, ...patch };
    const whole = (value: number | null, min: number, max: number) => value === null || (Number.isInteger(value) && value >= min && value <= max);
    if (!whole(next.includedMinutes, 1, 60000)) throw new ActionError("Bitte ein Kontingent in Stunden angeben oder das Feld leer lassen.", { includedHours: "Ungültige Dauer." });
    if (!["EXPIRE", "CARRY_OVER"].includes(next.rolloverPolicy)) throw new ActionError("Bitte wählen Sie, was mit nicht genutzter Zeit geschieht.", { rolloverPolicy: "Auswahl fehlt." });
    if (!whole(next.rolloverMaxMinutes, 0, 60000)) throw new ActionError("Bitte eine Obergrenze ab 0 angeben oder das Feld leer lassen.", { rolloverMaxHours: "Ungültige Dauer." });
    if (!["APPROVAL", "BILL", "GOODWILL"].includes(next.overagePolicy)) throw new ActionError("Bitte wählen Sie, wie Mehrarbeit behandelt wird.", { overagePolicy: "Auswahl fehlt." });
    if (next.overageRateCents !== null && (!Number.isInteger(next.overageRateCents) || next.overageRateCents < 0)) throw new ActionError("Der Stundensatz für Mehrarbeit darf nicht negativ sein.", { overageRate: "Ungültiger Betrag." });
    if (next.overagePolicy === "BILL" && !next.overageRateCents && next.includedMinutes !== null) throw new ActionError("Damit Mehrarbeit berechnet werden kann, fehlt der Stundensatz. Er lässt sich mit dem Recht „Finanzen ansehen“ hinterlegen.", { overagePolicy: "Stundensatz für Mehrarbeit fehlt." });
    if (!["HOURS", "PERCENT", "HIDDEN"].includes(next.portalDisplay)) throw new ActionError("Bitte wählen Sie die Darstellung im Kundenportal.", { portalDisplay: "Auswahl fehlt." });
    if (!whole(next.minTermMonths, 0, 120)) throw new ActionError("Die Mindestlaufzeit liegt zwischen 0 und 120 Monaten.", { minTermMonths: "0 bis 120." });
    if (!whole(next.noticeDays, 0, 365)) throw new ActionError("Die Kündigungsfrist liegt zwischen 0 und 365 Tagen.", { noticeDays: "0 bis 365." });
    if (!whole(next.renewalMonths, 1, 60)) throw new ActionError("Der Vertrag verlängert sich um 1 bis 60 Monate.", { renewalMonths: "1 bis 60." });
    if (!whole(next.reminderDaysBeforeEnd, 0, 365)) throw new ActionError("Die Erinnerung liegt zwischen 0 und 365 Tagen vor dem Termin.", { reminderDaysBeforeEnd: "0 bis 365." });
    if (next.responsibleUserId && next.responsibleUserId !== before.responsibleUserId) {
      const person = await tx.user.findUnique({ where: { id: next.responsibleUserId }, select: { active: true, role: true } });
      if (!person?.active || person.role === "CLIENT") throw new ActionError("Die zuständige Person wurde nicht gefunden.", { responsibleUserId: "Nicht gefunden." });
    }
    const diff = changedFields(before, next);
    if (!diff) return contract;
    const updated = await tx.contract.update({ where: { id: contract.id }, data: { ...diff.after, lockVersion: { increment: 1 } } });
    const labels = (Object.keys(diff.after) as (keyof ContractTermsPatch)[]).map((key) => TERM_LABELS[key]);
    await logActivity({ type: "STATUS", title: `Vertrag ${contract.title} geändert`, body: `Geändert: ${labels.join(", ")}.`, companyId: contract.companyId, orderId: contract.orderId, authorUserId: actor.userId, authorLabel: actor.label }, tx);
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "contract.terms_changed", entityType: "Contract", entityId: contract.id, summary: `Vertrag ${contract.number} geändert: ${labels.join(", ")}`, before: diff.before, after: diff.after, companyId: contract.companyId, orderId: contract.orderId }, tx);
    if (diff.after.responsibleUserId && diff.after.responsibleUserId !== actor.userId) {
      await notify({ userId: diff.after.responsibleUserId, type: "ASSIGNMENT", title: `Sie betreuen jetzt ${contract.title}`, body: `Vertrag ${contract.number}`, link: `/auftraege/${contract.orderId}/betreuung?vertrag=${contract.id}` }, tx);
    }
    return updated;
  });
}

// ── Vorschau einer Preisänderung ────────────────────────────────────────────

export interface PriceChangePreview {
  oldPriceCents: number;
  newPriceCents: number;
  effectiveFrom: Date;
  /** Bereits angelegte, noch nicht abgerechnete Zeiträume ab Wirksamkeit: Sie übernehmen den neuen Preis. */
  adjusted: { periodStart: Date; priceCents: number }[];
  /** Zeiträume, die bleiben, wie sie sind: frühere Monate und bereits Abgerechnetes. */
  unchanged: { periodStart: Date; priceCents: number; invoiced: boolean; invoiceNumbers: string[] }[];
}

/** Was eine Preisänderung bewirkt: alter und neuer Preis, betroffene Monate und was unverändert bleibt. */
export async function priceChangePreview(client: Db, input: { contractId: string; newPriceCents: number; effectiveFrom: Date; oldPriceCents?: number }): Promise<PriceChangePreview> {
  const contract = await client.contract.findUnique({
    where: { id: input.contractId },
    include: {
      priceChanges: true,
      periods: { orderBy: { periodStart: "asc" }, include: { billableItem: { select: { status: true, invoiceLines: { select: { invoice: { select: { number: true, status: true } } } } } } } },
    },
  });
  if (!contract) throw new ActionError("Der Vertrag wurde nicht gefunden.");
  const preview: PriceChangePreview = { oldPriceCents: input.oldPriceCents ?? contractPriceAt(contract, input.effectiveFrom), newPriceCents: input.newPriceCents, effectiveFrom: input.effectiveFrom, adjusted: [], unchanged: [] };
  for (const period of contract.periods) {
    const invoiced = period.billableItem?.status === "INVOICED";
    const invoiceNumbers = [...new Set((period.billableItem?.invoiceLines ?? []).filter((l) => l.invoice.status !== "DRAFT" && l.invoice.number).map((l) => l.invoice.number as string))];
    if (period.periodStart >= input.effectiveFrom && !invoiced) preview.adjusted.push({ periodStart: period.periodStart, priceCents: period.priceCents });
    else preview.unchanged.push({ periodStart: period.periodStart, priceCents: period.priceCents, invoiced, invoiceNumbers });
  }
  return preview;
}

export interface ContractEndReview {
  openTasks: { id: string; title: string; dueDate: Date | null }[];
  remainingMinutes: number | null;
  lastReport: { id: string; title: string; status: string } | null;
  uninvoiced: { id: string; title: string; netCents: number; status: string }[];
}

/** Vor Vertragsende zu prüfen: offene Aufgaben, Guthaben, letzter Bericht, noch nicht Abgerechnetes. */
export async function contractEndReview(client: Db, contractId: string, now: Date): Promise<ContractEndReview> {
  const contract = await client.contract.findUnique({ where: { id: contractId }, include: { periods: { orderBy: { periodStart: "desc" }, include: { report: true, billableItem: true } } } });
  if (!contract) throw new ActionError("Der Vertrag wurde nicht gefunden.");
  const openTasks = await client.task.findMany({ where: { orderItemId: contract.orderItemId ?? "-", status: { in: ["TODO", "DOING", "REVIEW"] } }, select: { id: true, title: true, dueDate: true }, orderBy: { dueDate: "asc" } });
  const current = contract.periods.find((p) => p.periodStart <= now && p.periodEnd >= now) ?? contract.periods[0];
  const usage = current ? await periodUsage(client, current.id, now) : null;
  const lastReport = contract.periods.find((p) => p.report)?.report ?? null;
  return {
    openTasks,
    remainingMinutes: usage?.remainingMinutes ?? null,
    lastReport: lastReport ? { id: lastReport.id, title: lastReport.title, status: lastReport.status } : null,
    uninvoiced: contract.periods.filter((p) => p.billableItem && p.billableItem.status !== "INVOICED" && p.billableItem.status !== "CANCELLED").map((p) => ({ id: p.billableItem!.id, title: p.billableItem!.title, netCents: p.billableItem!.netCents, status: p.billableItem!.status })),
  };
}

/** Beendet Verträge, deren Enddatum erreicht ist. */
export async function endDueContracts(now: Date): Promise<number> {
  const due = await db.contract.findMany({ where: { status: { in: ["ACTIVE", "PAUSED"] }, endDate: { lt: now } } });
  for (const contract of due) {
    await db.contract.update({ where: { id: contract.id }, data: { status: contract.terminatedAt ? "TERMINATED" : "ENDED" } });
    if (contract.orderItemId) await db.orderItem.update({ where: { id: contract.orderItemId }, data: { endDate: contract.endDate } });
  }
  return due.length;
}

// ── Kundenportal ────────────────────────────────────────────────────────────
// Der Kunde sieht je Vertrag die vereinbarte Darstellung des Kontingents, den laufenden Zeitraum,
// eine angefragte Zusatzfreigabe und eine angebotene Preisänderung. Entscheiden darf nur ein
// Kontakt mit Budgetbefugnis in genau diesem Auftrag; nur er sieht auch das Honorar.

export interface PortalCareContract {
  id: string;
  title: string;
  status: string;
  includedServices: string;
  startDate: Date;
  endDate: Date | null;
  display: "HOURS" | "PERCENT" | "HIDDEN";
  /** Laufender Zeitraum; null, wenn für diesen Monat keiner besteht. */
  period: { periodStart: Date; periodEnd: Date; availableMinutes: number | null; usedMinutes: number; remainingMinutes: number | null; usedPct: number | null; extraApprovedMinutes: number; carriedOverMinutes: number; overrunExpected: boolean } | null;
  pause: { fromDate: Date; toDate: Date } | null;
  requests: ExtraBudgetRequest[];
  /** Angebotene Preisänderung; Beträge nur für Kontakte mit Budgetbefugnis. */
  priceChange: { id: string; effectiveFrom: Date; reason: string; oldPriceCents: number | null; newPriceCents: number | null } | null;
  /** Bestätigter Preis, der künftig gilt (nur mit Budgetbefugnis). */
  priceCents: number | null;
}

async function portalBudgetRight(viewer: PortalViewer, orderId: string): Promise<boolean | null> {
  const order = await db.order.findFirst({ where: { id: orderId, ...portalOrderScope(viewer) }, select: { contacts: { where: { contactId: viewer.contactId, portalAccess: true }, select: { canApproveBudget: true } } } });
  if (!order || !order.contacts[0]) return null;
  return order.contacts[0].canApproveBudget;
}

/** Betreuung eines Auftrags aus Sicht des Kundenkontakts; null, wenn er den Auftrag nicht sehen darf. */
export async function portalCare(viewer: PortalViewer, orderId: string, now: Date): Promise<{ mayDecide: boolean; contracts: PortalCareContract[] } | null> {
  const mayDecide = await portalBudgetRight(viewer, orderId);
  if (mayDecide === null) return null;
  const [contracts, requests] = await Promise.all([
    db.contract.findMany({ where: { orderId, companyId: viewer.companyId, status: { not: "DRAFT" } }, orderBy: { number: "asc" }, include: { priceChanges: true, pauses: true, periods: { where: { periodStart: { lte: now }, periodEnd: { gte: now } }, take: 1 } } }),
    extraBudgetRequests(db, { orderId }),
  ]);
  const out: PortalCareContract[] = [];
  for (const contract of contracts) {
    const display = contract.portalDisplay === "PERCENT" || contract.portalDisplay === "HIDDEN" ? contract.portalDisplay : "HOURS";
    const current = contract.periods[0] ?? null;
    const usage = current ? await periodUsage(db, current.id, now) : null;
    const pause = contract.pauses.find((p) => p.fromDate <= now && p.toDate >= now) ?? null;
    const change = contract.priceChanges.find((c) => c.status === "PROPOSED") ?? null;
    out.push({
      id: contract.id,
      title: contract.title,
      status: contract.status,
      includedServices: contract.includedServices,
      startDate: contract.startDate,
      endDate: contract.endDate,
      display,
      period: current && usage ? { periodStart: current.periodStart, periodEnd: current.periodEnd, availableMinutes: usage.availableMinutes, usedMinutes: usage.usedMinutes, remainingMinutes: usage.remainingMinutes, usedPct: usage.usedPct, extraApprovedMinutes: usage.extraApprovedMinutes, carriedOverMinutes: usage.carriedOverMinutes, overrunExpected: usage.overrunExpected } : null,
      pause: pause ? { fromDate: pause.fromDate, toDate: pause.toDate } : null,
      // Offene Anfragen immer; entschiedene nur des laufenden Zeitraums.
      requests: requests.filter((r) => r.contractId === contract.id && r.status !== "WITHDRAWN" && (r.status === "OPEN" || r.periodId === current?.id)),
      priceChange: change ? { id: change.id, effectiveFrom: change.effectiveFrom, reason: change.reason, oldPriceCents: mayDecide ? change.oldPriceCents : null, newPriceCents: mayDecide ? change.newPriceCents : null } : null,
      priceCents: mayDecide ? contractPriceAt(contract, now) : null,
    });
  }
  return { mayDecide, contracts: out };
}

async function portalBudgetDecider(viewer: PortalViewer, orderId: string): Promise<ContractActor> {
  const right = await portalBudgetRight(viewer, orderId);
  if (right === null) throw new ActionError("Der Auftrag wurde nicht gefunden.");
  if (!right) throw new ActionError("Über das Budget dieses Auftrags entscheidet eine andere Person in Ihrem Unternehmen.");
  return { userId: null, contactId: viewer.contactId, label: viewer.name };
}

/** Der Kunde gibt eine Anfrage über Zusatzbudget frei oder lehnt sie ab. Eine doppelte Freigabe wirkt einmal. */
export async function portalDecideExtraBudget(viewer: PortalViewer, input: { orderId: string; requestId: string; approve: boolean; note?: string | null }) {
  const actor = await portalBudgetDecider(viewer, input.orderId);
  const request = (await extraBudgetRequests(db, { orderId: input.orderId })).find((r) => r.id === input.requestId);
  if (!request) throw new ActionError("Die Anfrage wurde nicht gefunden.");
  return decideExtraBudget({ requestId: request.id, approve: input.approve, decidedByName: viewer.name, method: "Kundenportal", note: input.note ?? null }, actor);
}

/**
 * Der Kunde bestätigt eine angebotene Preisänderung oder lehnt sie ab. Bestätigt wird genau der
 * Preis, der ihm angezeigt wurde; eine zweite Bestätigung ändert nichts mehr.
 */
export async function portalDecidePriceChange(viewer: PortalViewer, input: { orderId: string; changeId: string; confirm: boolean; shownPriceCents?: number | null; note?: string | null }) {
  const actor = await portalBudgetDecider(viewer, input.orderId);
  const change = await db.contractPriceChange.findFirst({ where: { id: input.changeId, contract: { orderId: input.orderId, companyId: viewer.companyId } }, select: { id: true, status: true, newPriceCents: true } });
  if (!change) throw new ActionError("Die Preisänderung wurde nicht gefunden.");
  if (!input.confirm) {
    if (change.status === "REJECTED") return change;
    await rejectPriceChange({ changeId: change.id, note: input.note?.trim() ? `Vom Kunden im Portal abgelehnt: ${input.note.trim()}` : "Vom Kunden im Portal abgelehnt." }, actor);
    return change;
  }
  if (change.status === "PROPOSED" && input.shownPriceCents !== change.newPriceCents) throw new ActionError("Der angebotene Preis hat sich inzwischen geändert. Bitte laden Sie die Seite neu und prüfen Sie ihn erneut.");
  return confirmPriceChange({ changeId: change.id, confirmedByName: viewer.name, method: "Kundenportal", note: input.note ?? null }, actor);
}

export type { Tx };
