import "server-only";
import { cache } from "react";
import { db } from "@/lib/db";
import { revisionStatus } from "@/server/approvals";
import { launchReadiness, pageTree, parseFields, websiteStages } from "@/server/website";
import { loadOrderFile } from "../data";

// Abfragen des Reiters „Website“. Jede Abfrage läuft erst, nachdem `loadOrderFile` den Zugriff
// auf den Auftrag geprüft hat, und ist auf dessen Website-Leistung begrenzt.

/** Die Website-Leistung des Auftrags – `null`, wenn es keine (mehr) gibt. */
export const loadWebsiteItem = cache(async (orderId: string) => {
  const file = await loadOrderFile(orderId);
  const item = file.order.items.find((i) => i.domain === "WEBSITE" && i.costKind === "FEE" && i.status !== "CANCELLED") ?? null;
  return { ...file, item };
});

export type HoldSide = "AGENCY" | "CLIENT" | "NONE";
export interface PageHold {
  text: string;
  side: HoldSide;
  tone: "ok" | "warn" | "info" | "open" | "neutral" | "bad";
}

/** Woran eine Seite gerade hängt – zuerst, was bei uns liegt, dann worauf wir warten. */
export function pageHold(page: { designStatus: string; contentStatus: string; acceptanceStatus: string }): PageHold {
  if (page.acceptanceStatus === "DROPPED") return { text: "Archiviert", side: "NONE", tone: "neutral" };
  if (page.acceptanceStatus === "ACCEPTED") return { text: "Abgenommen", side: "NONE", tone: "ok" };
  if (page.designStatus === "CHANGES_REQUESTED") return { text: "Designänderung umsetzen", side: "AGENCY", tone: "bad" };
  if (page.contentStatus === "DELIVERED") return { text: "Gelieferte Inhalte prüfen", side: "AGENCY", tone: "info" };
  if (page.designStatus === "OPEN") return { text: "Design offen", side: "AGENCY", tone: "open" };
  if (page.contentStatus === "REQUESTED" || page.contentStatus === "PARTIAL") return { text: page.contentStatus === "PARTIAL" ? "Inhalt unvollständig" : "Inhalt fehlt", side: "CLIENT", tone: "warn" };
  if (page.contentStatus === "REVISION") return { text: "Kunde überarbeitet Inhalte", side: "CLIENT", tone: "warn" };
  if (page.designStatus === "IN_REVIEW") return { text: "Design liegt beim Kunden", side: "CLIENT", tone: "warn" };
  return { text: "Bereit zur Abnahme", side: "AGENCY", tone: "info" };
}

export const loadWebsite = cache(async (orderId: string, withArchived = false) => {
  const { item } = await loadWebsiteItem(orderId);
  if (!item) return null;
  const [pages, readiness, stages, revisions, staff] = await Promise.all([
    db.sitePage.findMany({
      where: { orderItemId: item.id, orderItem: { orderId } },
      orderBy: { sortOrder: "asc" },
      include: {
        contents: { select: { fieldKey: true, value: true, fileId: true, status: true } },
        proofs: { select: { id: true, title: true, status: true, versions: { orderBy: { versionNo: "desc" }, take: 1, select: { versionNo: true } } } },
      },
    }),
    launchReadiness(item.id),
    websiteStages(item.id),
    revisionStatus(item.id),
    db.user.findMany({ where: { active: true, role: { not: "CLIENT" } }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
  ]);
  const active = pages.filter((p) => p.acceptanceStatus !== "DROPPED");
  const archived = pages.filter((p) => p.acceptanceStatus === "DROPPED");
  const rows = pageTree(active).map((row) => ({ ...row, fields: parseFields(row.page.contentFields), hold: pageHold(row.page) }));
  return { item, rows, active, archived: withArchived ? archived : [], archivedCount: archived.length, readiness, stages, revisions, staff };
});

/** Eine Unterseite mit Inhalten, Dateien der Bildfelder und ihren Entwürfen im Freigabecenter. */
export const loadSitePage = cache(async (orderId: string, pageId: string) => {
  const { item } = await loadWebsiteItem(orderId);
  if (!item) return null;
  const page = await db.sitePage.findFirst({
    where: { id: pageId, orderItemId: item.id, orderItem: { orderId } },
    include: {
      contents: true,
      proofs: {
        orderBy: { createdAt: "asc" },
        select: {
          id: true,
          title: true,
          status: true,
          versions: { orderBy: { versionNo: "desc" }, select: { id: true, versionNo: true, createdAt: true, approvalItems: { select: { decision: true, decidedAt: true, decidedByName: true, approvalRequest: { select: { id: true, status: true } } } } } },
        },
      },
    },
  });
  if (!page) return null;
  const fileIds = page.contents.map((c) => c.fileId).filter((id): id is string => !!id);
  const [files, siblings, staff, acceptance] = await Promise.all([
    fileIds.length ? db.fileAsset.findMany({ where: { id: { in: fileIds }, orderId, deletedAt: null }, select: { id: true, originalName: true, mimeType: true, sizeBytes: true } }) : [],
    db.sitePage.findMany({ where: { orderItemId: item.id, acceptanceStatus: { not: "DROPPED" } }, select: { id: true, title: true, path: true, sortOrder: true } }),
    db.user.findMany({ where: { active: true, role: { not: "CLIENT" } }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
    db.auditLog.findFirst({ where: { entityType: "SitePage", entityId: pageId, action: "website.page.accepted" }, orderBy: { at: "desc" }, select: { summary: true, at: true } }),
  ]);
  const tree = pageTree(siblings);
  const self = tree.find((r) => r.page.id === page.id) ?? null;
  return { item, page, fields: parseFields(page.contentFields), files: new Map(files.map((f) => [f.id, f])), tree, parentId: self?.parentId ?? null, staff, acceptance };
});

/** Launch-Prüfliste der Website-Leistung. */
export const loadLaunch = cache(async (orderId: string) => {
  const { item } = await loadWebsiteItem(orderId);
  if (!item) return null;
  const [points, readiness, staff] = await Promise.all([
    db.checklistItem.findMany({ where: { orderItemId: item.id, listKey: "launch", orderItem: { orderId } }, orderBy: { sortOrder: "asc" } }),
    launchReadiness(item.id),
    db.user.findMany({ where: { active: true, role: { not: "CLIENT" } }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
  ]);
  return { item, points, readiness, staff };
});
