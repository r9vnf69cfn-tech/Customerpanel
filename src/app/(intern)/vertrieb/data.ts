import { cache } from "react";
import { addDays, parseDay, zonedInstant } from "@/lib/dates";
import { db } from "@/lib/db";
import { param, type RawParams } from "@/lib/params";
import { duplicateCounts, leadValues, stageSince, type LeadValue } from "@/server/leads";
import { NO_SERVICE } from "@/server/sales-report";
import type { LeadStatus, Prisma, StageKind } from "@/generated/prisma/client";

// Abfragen der Pipeline. Anfragen sieht, wer `sales.view` hat – die Seite prüft das Recht.

export const STATUS_FILTERS = { offen: "Offene", gewonnen: "Gewonnene", verloren: "Verlorene", alle: "Offene und entschiedene", aussortiert: "Zusammengeführte und unseriöse" } as const;
export type StatusFilter = keyof typeof STATUS_FILTERS;

const STATUS_OF: Record<StatusFilter, LeadStatus[]> = { offen: ["OPEN"], gewonnen: ["WON"], verloren: ["LOST"], alle: ["OPEN", "WON", "LOST"], aussortiert: ["MERGED", "SPAM"] };

export interface LeadFilters {
  where: Prisma.LeadWhereInput;
  status: StatusFilter;
  /** Irgendein Filter außer der Darstellung ist gesetzt. */
  active: boolean;
}

/** Liest die Filter aus der Adresse. Dieselben Parameter nutzt die Auswertung für ihre Verweise. */
export function leadFilters(params: RawParams, userId: string, today: Date): LeadFilters {
  const q = param(params, "q");
  const raw = param(params, "status");
  const status: StatusFilter = raw && raw in STATUS_FILTERS ? (raw as StatusFilter) : "offen";
  const owner = param(params, "verantwortlich");
  const source = param(params, "herkunft");
  const service = param(params, "leistung");
  const stage = param(params, "phase");
  const reason = param(params, "grund");
  const from = parseDay(param(params, "von"));
  const to = parseDay(param(params, "bis"));
  const due = param(params, "faellig") === "1";
  const and: Prisma.LeadWhereInput[] = [{ status: { in: STATUS_OF[status] } }];
  if (q) and.push({ OR: [{ companyName: { contains: q, mode: "insensitive" } }, { contactName: { contains: q, mode: "insensitive" } }, { email: { contains: q, mode: "insensitive" } }] });
  if (owner === "ich") and.push({ ownerId: userId });
  else if (owner === "niemand") and.push({ ownerId: null });
  else if (owner) and.push({ ownerId: owner });
  if (source) and.push({ source });
  if (service === NO_SERVICE) and.push({ services: { isEmpty: true } });
  else if (service) and.push({ services: { has: service } });
  if (stage) and.push({ stageId: stage });
  if (reason === "ohne") and.push({ status: "LOST", lostReasonId: null });
  else if (reason) and.push({ lostReasonId: reason });
  if (from) and.push({ createdAt: { gte: zonedInstant(from, "00:00") } });
  if (to) and.push({ createdAt: { lt: zonedInstant(addDays(to, 1), "00:00") } });
  if (due) and.push({ followUpAt: { lte: today } });
  return { where: { AND: and }, status, active: !!(q || raw || owner || source || service || stage || reason || from || to || due) };
}

export interface LeadRow {
  id: string;
  companyName: string;
  contactName: string;
  services: string[];
  source: string;
  status: LeadStatus;
  stageId: string;
  stageName: string;
  ownerName: string | null;
  nextStep: string | null;
  followUpAt: Date | null;
  createdAt: Date;
  /** Seit wann die Anfrage in ihrer Phase liegt. */
  since: Date;
  value: LeadValue;
  duplicates: number;
  lostReason: string | null;
  companyId: string | null;
}

export async function loadLeads(where: Prisma.LeadWhereInput, opts: { skip?: number; take: number; order: "pipeline" | "recent" }): Promise<LeadRow[]> {
  const leads = await db.lead.findMany({
    where,
    orderBy: opts.order === "pipeline" ? [{ followUpAt: { sort: "asc", nulls: "last" } }, { createdAt: "desc" }] : [{ createdAt: "desc" }],
    skip: opts.skip,
    take: opts.take,
    include: { stage: { select: { name: true } }, owner: { select: { name: true } }, lostReason: { select: { label: true } } },
  });
  const [values, since, duplicates] = await Promise.all([leadValues(leads), stageSince(leads), duplicateCounts(leads.filter((l) => l.status !== "MERGED" && l.status !== "SPAM").map((l) => l.id))]);
  return leads.map((l) => ({
    id: l.id,
    companyName: l.companyName,
    contactName: l.contactName,
    services: l.services,
    source: l.source,
    status: l.status,
    stageId: l.stageId,
    stageName: l.stage.name,
    ownerName: l.owner?.name ?? null,
    nextStep: l.nextStep,
    followUpAt: l.followUpAt,
    createdAt: l.createdAt,
    since: since.get(l.id) ?? l.createdAt,
    value: values.get(l.id)!,
    duplicates: duplicates.get(l.id) ?? 0,
    lostReason: l.lostReason?.label ?? null,
    companyId: l.companyId,
  }));
}

export interface StageRow {
  id: string;
  name: string;
  kind: StageKind;
  probabilityPct: number;
  leads: number;
}

export const getStages = cache(async (): Promise<StageRow[]> => {
  const stages = await db.pipelineStage.findMany({ orderBy: [{ sortOrder: "asc" }, { id: "asc" }], include: { _count: { select: { leads: true } } } });
  return stages.map((s) => ({ id: s.id, name: s.name, kind: s.kind, probabilityPct: s.probabilityPct, leads: s._count.leads }));
});

export const getLostReasons = cache(async () => db.lostReason.findMany({ orderBy: [{ active: "desc" }, { label: "asc" }] }));

/** Personen, die Anfragen verantworten können. */
export const getSalesPeople = cache(async () => db.user.findMany({ where: { active: true, role: { in: ["OWNER", "PROJECT_LEAD"] } }, orderBy: { name: "asc" }, select: { id: true, name: true } }));

/** Herkünfte und Leistungen, die an Anfragen vorkommen – für Filter und Vorschläge. */
export const getLeadFacets = cache(async () => {
  const rows = await db.lead.findMany({ where: { status: { in: ["OPEN", "WON", "LOST"] } }, select: { source: true, services: true }, take: 5000 });
  return {
    sources: [...new Set(rows.map((r) => r.source))].sort((a, b) => a.localeCompare(b, "de")),
    services: [...new Set(rows.flatMap((r) => r.services))].sort((a, b) => a.localeCompare(b, "de")),
  };
});
