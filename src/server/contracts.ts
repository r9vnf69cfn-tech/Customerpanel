import "server-only";
import { audit } from "@/lib/audit";
import { addDays, addMonths, endOfMonth, formatDay, formatMonth, isWeekend, isoDay, startOfMonth, today } from "@/lib/dates";
import { db, type Db, type Tx } from "@/lib/db";
import { ActionError } from "@/lib/errors";
import { formatDuration, formatMoney } from "@/lib/money";
import { loadAgency } from "@/lib/settings";
import { logActivity } from "@/server/activity";
import { emitEvent } from "@/server/events";
import { notify } from "@/server/notify";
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
        body: `${formatMoney(change.oldPriceCents)} → ${formatMoney(change.newPriceCents)} je Monat ab ${formatDay(change.effectiveFrom)}. Bestätigt von ${input.confirmedByName} (${input.method}).`,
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
    const billable = await client.billableItem.upsert({
      where: { uniqueKey },
      update: {},
      create: {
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
      },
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
  const ended = await db.contractPeriod.findMany({ where: { status: "OPEN", periodEnd: { lt: day } }, select: { id: true, billableItemId: true } });
  for (const period of ended) {
    await db.contractPeriod.update({ where: { id: period.id }, data: { status: "CLOSED", closedAt: new Date() } });
    if (period.billableItemId) await db.billableItem.updateMany({ where: { id: period.billableItemId, status: "PLANNED" }, data: { status: "READY", readyAt: new Date() } });
  }
  return ended.length;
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

/** Gibt zusätzliches Zeitbudget für einen Zeitraum frei (dokumentiert, wer zugestimmt hat). */
export async function approveExtraBudget(input: { periodId: string; minutes: number; approvedByName: string; method: string }, actor: ContractActor) {
  if (input.minutes <= 0) throw new ActionError("Bitte ein Zusatzbudget über 0 angeben.");
  return db.$transaction(async (tx) => {
    const period = await tx.contractPeriod.findUnique({ where: { id: input.periodId }, include: { contract: true } });
    if (!period) throw new ActionError("Der Zeitraum wurde nicht gefunden.");
    const updated = await tx.contractPeriod.update({ where: { id: period.id }, data: { extraApprovedMinutes: { increment: input.minutes } } });
    const contract = period.contract;
    if (contract.overageRateCents) {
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
  });
}

export async function pauseContract(input: { contractId: string; fromDate: Date; toDate: Date; reason: string }, actor: ContractActor) {
  if (input.toDate < input.fromDate) throw new ActionError("Das Ende der Pause liegt vor dem Beginn.");
  const contract = await db.contract.findUnique({ where: { id: input.contractId } });
  if (!contract) throw new ActionError("Der Vertrag wurde nicht gefunden.");
  const pause = await db.contractPause.create({ data: { contractId: contract.id, fromDate: startOfMonth(input.fromDate), toDate: endOfMonth(input.toDate), reason: input.reason, createdById: actor.userId } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "contract.paused", entityType: "Contract", entityId: contract.id, summary: `Vertrag ${contract.number} pausiert von ${formatMonth(pause.fromDate)} bis ${formatMonth(pause.toDate)}`, after: { reason: input.reason }, companyId: contract.companyId, orderId: contract.orderId });
  return pause;
}

/** Frühestes Vertragsende bei Kündigung heute: Mindestlaufzeit und Kündigungsfrist zum Monatsende. */
export function earliestEnd(contract: { startDate: Date; minTermMonths: number; noticeDays: number }, now: Date): Date {
  const byNotice = endOfMonth(addDays(now, contract.noticeDays));
  const byTerm = contract.minTermMonths > 0 ? endOfMonth(addMonths(contract.startDate, contract.minTermMonths - 1)) : byNotice;
  return byNotice > byTerm ? byNotice : byTerm;
}

export async function terminateContract(input: { contractId: string; endDate: Date; note: string }, actor: ContractActor) {
  return db.$transaction(async (tx) => {
    const contract = await tx.contract.findUnique({ where: { id: input.contractId } });
    if (!contract) throw new ActionError("Der Vertrag wurde nicht gefunden.");
    if (contract.status === "ENDED" || contract.status === "TERMINATED") throw new ActionError("Der Vertrag ist bereits gekündigt oder beendet.");
    const endDate = endOfMonth(input.endDate);
    const updated = await tx.contract.update({ where: { id: contract.id }, data: { endDate, terminatedAt: new Date(), terminationNote: input.note, lockVersion: { increment: 1 } } });
    await logActivity({ type: "DECISION", title: `Vertrag ${contract.title} endet am ${formatDay(endDate)}`, body: input.note, companyId: contract.companyId, orderId: contract.orderId, authorUserId: actor.userId, authorLabel: actor.label }, tx);
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "contract.terminated", entityType: "Contract", entityId: contract.id, summary: `Vertrag ${contract.number} zum ${formatDay(endDate)} gekündigt`, after: { endDate: isoDay(endDate), note: input.note }, companyId: contract.companyId, orderId: contract.orderId }, tx);
    if (contract.responsibleUserId && contract.responsibleUserId !== actor.userId) {
      await notify({ userId: contract.responsibleUserId, type: "SYSTEM", title: `Vertrag ${contract.title} endet am ${formatDay(endDate)}`, body: "Bitte offene Aufgaben, Guthaben, letzten Bericht und Schlussabrechnung prüfen.", link: `/auftraege/${contract.orderId}/betreuung` }, tx);
    }
    return updated;
  });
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

export type { Tx };
