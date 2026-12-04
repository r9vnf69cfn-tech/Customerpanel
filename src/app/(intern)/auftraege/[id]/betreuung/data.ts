import "server-only";
import { notFound } from "next/navigation";
import { addMonths, endOfMonth, formatMonth, isoDay, startOfMonth } from "@/lib/dates";
import { db } from "@/lib/db";
import { contractEndReview, contractPriceAt, contractReminders, contractTerm, extraBudgetRequests, nextPeriodStart, periodUsage, priceChangePreview } from "@/server/contracts";
import { parseTemplate } from "@/server/template-types";
import { loadOrderFile } from "../data";

// Betreuung eines Auftrags: Vertrag, laufender Zeitraum, Kontingent, Preisänderungen, Pausen,
// Laufzeit. `loadOrderFile` prüft den Zugriff auf den Auftrag; Beträge verlassen diese Datei nur
// mit dem Recht „Finanzen ansehen“.

export async function loadCare(orderId: string, wanted?: string) {
  const file = await loadOrderFile(orderId);
  const contracts = await db.contract.findMany({ where: { orderId }, orderBy: { number: "asc" }, select: { id: true, number: true, title: true, status: true } });
  if (contracts.length === 0) notFound();
  const chosen = contracts.find((c) => c.id === wanted) ?? contracts[0];
  const now = file.today;
  const finance = file.perms.finance;

  const contract = await db.contract.findUniqueOrThrow({
    where: { id: chosen.id },
    include: {
      priceChanges: { orderBy: { createdAt: "desc" } },
      pauses: { orderBy: { fromDate: "asc" } },
      orderItem: { select: { templateVersion: { select: { definition: true } } } },
      periods: {
        orderBy: { periodStart: "desc" },
        include: {
          billableItem: { select: { status: true, netCents: true, invoiceLines: { select: { invoice: { select: { id: true, number: true, status: true } } } } } },
          report: { select: { id: true, title: true, status: true } },
          tasks: { orderBy: [{ dueDate: "asc" }, { sortOrder: "asc" }], select: { id: true, orderId: true, title: true, status: true, dueDate: true, estimateMinutes: true, assignee: { select: { name: true } } } },
          timeEntries: { where: { kind: "BILLABLE", running: false }, select: { minutes: true } },
        },
      },
    },
  });

  const current = contract.periods.find((p) => p.periodStart <= now && p.periodEnd >= now) ?? null;
  const pausedNow = contract.pauses.find((p) => p.fromDate <= now && p.toDate >= now) ?? null;
  const running = contract.status === "ACTIVE" || contract.status === "PAUSED";
  const periodIds = contract.periods.map((p) => p.id);

  const [usage, responsible, staff, setupOpen, requests, approvals, budgetContacts, endReview] = await Promise.all([
    current ? periodUsage(db, current.id, now) : null,
    contract.responsibleUserId ? db.user.findUnique({ where: { id: contract.responsibleUserId }, select: { id: true, name: true } }) : null,
    file.perms.manage ? db.user.findMany({ where: { active: true, role: { not: "CLIENT" } }, orderBy: { name: "asc" }, select: { id: true, name: true } }) : [],
    contract.orderItemId ? db.milestone.count({ where: { orderItemId: contract.orderItemId, key: { not: null }, status: { notIn: ["DONE", "CANCELLED"] } } }) : 0,
    extraBudgetRequests(db, { orderId }),
    periodIds.length ? db.auditLog.findMany({ where: { action: "contract.extra_budget", entityType: "ContractPeriod", entityId: { in: periodIds } }, orderBy: { at: "desc" }, select: { id: true, at: true, entityId: true, after: true, actorLabel: true } }) : [],
    db.orderContact.findMany({ where: { orderId, portalAccess: true, canApproveBudget: true, contact: { archivedAt: null } }, select: { contact: { select: { firstName: true, lastName: true } } } }),
    contract.endDate && running ? contractEndReview(db, contract.id, now) : null,
  ]);

  // Warum es für den laufenden Monat (noch) keinen Zeitraum gibt – und ob er sich anlegen lässt.
  let missing: { creatable: boolean; reason: string } | null = null;
  if (!current) {
    if (!running) missing = { creatable: false, reason: "Der Vertrag ist beendet." };
    else if (contract.status === "PAUSED") missing = { creatable: false, reason: "Der Vertrag ruht." };
    else if (contract.startDate > endOfMonth(now)) missing = { creatable: false, reason: `Der Vertrag beginnt am ${isoDay(contract.startDate).split("-").reverse().join(".")}.` };
    else if (contract.endDate && contract.endDate < startOfMonth(now)) missing = { creatable: false, reason: "Das Vertragsende ist erreicht." };
    else if (pausedNow) missing = { creatable: false, reason: `Der Vertrag ist in diesem Monat pausiert: ${pausedNow.reason}` };
    else missing = { creatable: true, reason: "Für diesen Monat sind Aufgaben, Kontingent, Bericht und Abrechnung noch nicht angelegt." };
  }

  const recurring = parseTemplate(contract.orderItem?.templateVersion?.definition).recurringTasks.length;
  const periodLabel = new Map(contract.periods.map((p) => [p.id, p.periodStart]));
  const earliestEffective = nextPeriodStart(contract, now);
  const openChange = contract.priceChanges.find((c) => c.status === "PROPOSED") ?? null;

  return {
    file,
    now,
    finance,
    manage: file.perms.manage && running,
    manageTasks: file.perms.tasks && running,
    contracts,
    contract,
    running,
    current,
    usage,
    pausedNow,
    missing,
    /** Aufgaben des Monats fehlen noch, obwohl die Vorlage welche vorsieht. */
    tasksPending: !!current && recurring > 0 && current.tasks.length === 0,
    setupOpen,
    responsible,
    staff,
    term: contractTerm(contract, now),
    reminders: contractReminders(contract, now),
    requests: requests.filter((r) => r.contractId === contract.id),
    approvals: approvals.map((a) => {
      const after = (a.after ?? {}) as Record<string, unknown>;
      return { id: a.id, at: a.at, periodStart: periodLabel.get(a.entityId) ?? null, minutes: Number(after.minutes) || 0, approvedByName: typeof after.approvedByName === "string" ? after.approvedByName : null, method: typeof after.method === "string" ? after.method : null, documentedBy: a.actorLabel };
    }),
    budgetContacts: budgetContacts.map((c) => `${c.contact.firstName} ${c.contact.lastName}`),
    endReview,
    rows: contract.periods.map((p) => ({
      id: p.id,
      periodStart: p.periodStart,
      status: p.status,
      usedMinutes: p.timeEntries.reduce((acc, e) => acc + e.minutes, 0),
      availableMinutes: p.includedMinutes === null ? null : p.includedMinutes + p.carriedOverMinutes + p.extraApprovedMinutes,
      carriedOverMinutes: p.carriedOverMinutes,
      extraApprovedMinutes: p.extraApprovedMinutes,
      tasksDone: p.tasks.filter((t) => t.status === "DONE").length,
      tasksTotal: p.tasks.filter((t) => t.status !== "CANCELLED").length,
      report: p.report,
      billableStatus: p.billableItem?.status ?? null,
      priceCents: finance ? p.priceCents : null,
      invoices: finance ? [...new Map((p.billableItem?.invoiceLines ?? []).filter((l) => l.invoice.number && l.invoice.status !== "DRAFT").map((l) => [l.invoice.id, { id: l.invoice.id, number: l.invoice.number as string }])).values()] : [],
    })),
    price: finance
      ? {
          currentCents: contractPriceAt(contract, now),
          overageRateCents: contract.overageRateCents,
          changes: contract.priceChanges,
          open: openChange,
          openPreview: openChange ? await priceChangePreview(db, { contractId: contract.id, newPriceCents: openChange.newPriceCents, effectiveFrom: openChange.effectiveFrom, oldPriceCents: openChange.oldPriceCents }) : null,
          upcoming: contract.priceChanges.filter((c) => c.status === "CONFIRMED" && c.effectiveFrom > now).sort((a, b) => a.effectiveFrom.getTime() - b.effectiveFrom.getTime())[0] ?? null,
          earliestEffective,
          months: Array.from({ length: 12 }, (_, i) => addMonths(earliestEffective, i)).map((d) => ({ value: isoDay(d), label: formatMonth(d), priceCents: contractPriceAt(contract, d) })),
          periods: [...contract.periods].reverse().map((p) => ({
            start: isoDay(p.periodStart),
            label: formatMonth(p.periodStart),
            priceCents: p.priceCents,
            invoiced: p.billableItem?.status === "INVOICED",
            invoiceNumbers: [...new Set((p.billableItem?.invoiceLines ?? []).filter((l) => l.invoice.number && l.invoice.status !== "DRAFT").map((l) => l.invoice.number as string))],
          })),
        }
      : null,
  };
}

export type Care = Awaited<ReturnType<typeof loadCare>>;
