import "server-only";
import { notFound } from "next/navigation";
import { cache } from "react";
import { manualTargets, moveBlocker, type PipelineStage } from "@/lib/creative-pipeline";
import { db } from "@/lib/db";
import { CREATIVE_STAGE } from "@/lib/labels";
import { accountStatus, adsContext } from "@/server/ads-data";
import { creativeHome, loadAdTests, loadCreatives, loadCreatorContracts, looseProofs, supplyOf, taskPackage, type CreativeView } from "@/server/creatives";
import { loadOrderFile } from "../data";

// Abfragen des Arbeitsbereichs Meta Ads. Der Auftrag ist über `loadOrderFile` geprüft
// (`orderScope`); alles Weitere wird ausschließlich über die ID dieses Auftrags gelesen.

/** Rechte im Arbeitsbereich – dieselben Regeln prüfen die Aktionen noch einmal. */
export function metaRights(perms: { tasks: boolean; manage: boolean; approvals: boolean; finance: boolean }) {
  return { work: perms.tasks, release: perms.manage, approve: perms.approvals, fees: perms.finance };
}

/** Kern jeder Seite des Bereichs: Auftrag, Meta-Leistungen und Motive. Ohne Meta-Leistung gibt es den Bereich nicht. */
export const loadMetaAds = cache(async (orderId: string) => {
  const file = await loadOrderFile(orderId);
  const [home, creatives] = await Promise.all([creativeHome(orderId), loadCreatives(orderId, file.today)]);
  if (home.items.length === 0) notFound();
  const team = [...new Map([...(file.order.leadUser ? [file.order.leadUser] : []), ...file.order.members.filter((m) => m.user.active && m.user.role !== "CLIENT").map((m) => m.user)].map((u) => [u.id, { id: u.id, name: u.name }])).values()];
  return { ...file, home, creatives, team, rights: metaRights(file.perms), supply: supplyOf(creatives, home.plan) };
});

/** Kopf des Arbeitsbereichs: Konto und Zugang, Budget und Honorar, Aufgabenpaket. */
export const loadMetaOverview = cache(async (orderId: string) => {
  const { today, order } = await loadOrderFile(orderId);
  const [context, phases, loose, contracts] = await Promise.all([
    adsContext(orderId, "META_ADS"),
    taskPackage(orderId),
    looseProofs(orderId),
    db.creatorContract.findMany({ where: { orderId, status: { not: "ABGESAGT" } }, select: { id: true, name: true, kind: true }, orderBy: { name: "asc" } }),
  ]);
  const accounts = await accountStatus(context.accounts.map((a) => a.id), today);
  return { context, accounts, phases, loose, contracts, companyId: order.companyId };
});

export const loadContracts = cache(async (orderId: string, withFees: boolean) => {
  const { today } = await loadOrderFile(orderId);
  return loadCreatorContracts(orderId, today, { withFees });
});

export const loadTests = cache(async (orderId: string) => {
  const { today } = await loadOrderFile(orderId);
  return loadAdTests(orderId, today);
});

/** Stationen, an die sich ein Motiv jetzt von Hand stellen lässt – ohne die, die ohnehin abgelehnt würden. */
export function moveOptions(creative: CreativeView, rights: { work: boolean; release: boolean }): { to: PipelineStage; label: string }[] {
  if (!rights.work) return [];
  const from = creative.stage;
  const releaseStages: PipelineStage[] = ["LIVE", "EVALUATION", "ARCHIVED"];
  const ctx = { hasVersion: creative.slots.some((s) => !!s.version), atClient: creative.atClient, hasApproved: creative.slots.some((s) => s.state === "APPROVED"), rightsExpired: creative.rightsExpired, hasEvaluation: !!creative.evaluation?.trim() };
  const candidates: PipelineStage[] = from === "ARCHIVED" ? [] : [...manualTargets(from), "ARCHIVED"];
  return candidates
    .filter((to) => rights.release || !(releaseStages.includes(to) || releaseStages.includes(from) || from === "APPROVED"))
    .filter((to) => moveBlocker(from, to, ctx) === null)
    .map((to) => ({ to, label: moveLabel(from, to) }));
}

function moveLabel(from: PipelineStage, to: PipelineStage): string {
  if (to === "LIVE") return "Einsatz vermerken";
  if (to === "APPROVED" && from === "LIVE") return "Aus dem Einsatz nehmen";
  if (to === "EVALUATION") return "In die Auswertung geben";
  if (to === "ARCHIVED") return "Archivieren";
  return `Nach „${CREATIVE_STAGE[to]?.label ?? to}“ stellen`;
}
