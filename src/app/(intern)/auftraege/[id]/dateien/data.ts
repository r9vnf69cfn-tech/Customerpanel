import "server-only";
import { db } from "@/lib/db";
import { FINANCE_FILE_CATEGORIES, grantState, versionKey, type GrantState } from "@/server/files";

// Daten des Reiters „Dateien“. Der Zugriff auf den Auftrag ist vorher über `loadOrderFile`
// geprüft; jede Abfrage hier ist auf genau diesen Auftrag begrenzt. Belege (Rechnungen,
// Angebote, Exporte) werden gar nicht erst geladen.

export const FILES_PAGE_SIZE = 30;

const fileSelect = {
  id: true,
  originalName: true,
  mimeType: true,
  sizeBytes: true,
  category: true,
  visibility: true,
  publishedAt: true,
  publishedById: true,
  materialRequestId: true,
  uploadedByUserId: true,
  uploadedByContactId: true,
  uploaderLabel: true,
  note: true,
  createdAt: true,
  deletedAt: true,
  materialRequest: { select: { id: true, title: true, status: true } },
  proofVersions: { select: { versionNo: true, proof: { select: { id: true, title: true } } }, orderBy: { versionNo: "desc" as const }, take: 1 },
} as const;

async function loadRows(orderId: string, withConfirmation: boolean) {
  return db.fileAsset.findMany({
    where: { orderId, category: { notIn: [...FINANCE_FILE_CATEGORIES, ...(withConfirmation ? [] : ["ORDER_CONFIRMATION"])] } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: fileSelect,
  });
}

export type FileRow = Awaited<ReturnType<typeof loadRows>>[number];

/** Eine Zeile der Ablage: eine Datei mit all ihren Fassungen. */
export interface FileDoc {
  /** Aktuelle Fassung – sie steht in der Liste. */
  current: FileRow;
  /** Vorhandene Fassungen mit ihrer Nummer, neueste zuerst. */
  versions: { no: number; file: FileRow }[];
  versionNo: number;
  /** Die Fassung, die der Kunde im Portal sieht. */
  published: { no: number; file: FileRow } | null;
  /** Arbeitsdatei, Material einer Anforderung, Datei eines Entwurfs oder Beleg des Auftrags. */
  kind: "work" | "material" | "proof" | "record";
}

export const isPublished = (file: Pick<FileRow, "visibility" | "publishedAt">) => file.visibility === "CLIENT" && !!file.publishedAt;

function kindOf(file: FileRow): FileDoc["kind"] {
  if (file.category === "ORDER_CONFIRMATION") return "record";
  if (file.category === "PROOF" || file.proofVersions.length > 0) return "proof";
  if (file.materialRequestId || file.category === "MATERIAL" || file.category === "BRIEFING") return "material";
  return "work";
}

function matches(doc: FileDoc, q: string): boolean {
  const needle = q.toLowerCase();
  const file = doc.current;
  return [file.originalName, file.note, file.uploaderLabel, file.materialRequest?.title, file.proofVersions[0]?.proof.title, ...doc.versions.map((v) => v.file.note)].some((text) => text?.toLowerCase().includes(needle));
}

export interface FileFilters {
  q: string;
  category: string;
  clientOnly: boolean;
  page: number;
  selectedId: string | null;
}

export async function loadFilesPage(orderId: string, filters: FileFilters, opts: { withConfirmation: boolean }) {
  const rows = await loadRows(orderId, opts.withConfirmation);

  // Fassungen einer Datei zusammenführen: gleiche Ablage, gleicher Name. Gelöschte Fassungen
  // zählen bei der Nummer mit, erscheinen aber nicht.
  const chains = new Map<string, FileRow[]>();
  for (const row of rows) {
    const key = versionKey(row) ?? `id:${row.id}`;
    chains.set(key, [...(chains.get(key) ?? []), row]);
  }
  const docs: FileDoc[] = [];
  for (const chain of chains.values()) {
    const versions = chain.map((file, index) => ({ no: index + 1, file })).filter((v) => !v.file.deletedAt);
    if (versions.length === 0) continue;
    const latest = versions[versions.length - 1];
    docs.push({ current: latest.file, versionNo: latest.no, versions: [...versions].reverse(), published: versions.findLast((v) => isPublished(v.file)) ?? null, kind: kindOf(latest.file) });
  }
  docs.sort((a, b) => b.current.createdAt.getTime() - a.current.createdAt.getTime());

  const categoryCounts = new Map<string, number>();
  for (const doc of docs) categoryCounts.set(doc.current.category, (categoryCounts.get(doc.current.category) ?? 0) + 1);

  const filtered = docs.filter((doc) => (!filters.category || doc.current.category === filters.category) && (!filters.clientOnly || !!doc.published) && (!filters.q || matches(doc, filters.q)));
  const pages = Math.max(1, Math.ceil(filtered.length / FILES_PAGE_SIZE));
  const page = Math.min(Math.max(1, filters.page), pages);
  const selected = filters.selectedId ? (docs.find((doc) => doc.versions.some((v) => v.file.id === filters.selectedId)) ?? null) : null;

  return {
    docs: filtered.slice((page - 1) * FILES_PAGE_SIZE, page * FILES_PAGE_SIZE),
    total: filtered.length,
    all: docs.length,
    publishedCount: docs.filter((doc) => doc.published).length,
    page,
    categoryCounts,
    selected,
    /** Die gewählte Datei gibt es nicht (mehr) oder sie gehört nicht zu diesem Auftrag. */
    missing: !!filters.selectedId && !selected,
  };
}

export type FilesPage = Awaited<ReturnType<typeof loadFilesPage>>;

export interface GrantRow {
  id: string;
  fileId: string;
  versionNo: number;
  state: GrantState;
  createdAt: Date;
  createdBy: string | null;
  expiresAt: Date;
  revokedAt: Date | null;
  usedCount: number;
  maxDownloads: number;
}

/** Was nur die geöffnete Datei braucht: Protokoll der Veröffentlichung und Downloadlinks. */
export async function loadFileDetail(orderId: string, doc: FileDoc) {
  const ids = doc.versions.map((v) => v.file.id);
  const versionNoOf = new Map(doc.versions.map((v) => [v.file.id, v.no]));
  const [log, grants] = await Promise.all([
    db.auditLog.findMany({
      where: { orderId, entityType: "FileAsset", entityId: { in: ids }, action: { in: ["file.published", "file.unpublished", "file.version.added", "file.updated", "file.grant.created", "file.grant.revoked"] } },
      orderBy: { at: "desc" },
      take: 30,
      select: { id: true, at: true, action: true, summary: true, actorLabel: true, entityId: true },
    }),
    db.downloadGrant.findMany({ where: { fileId: { in: ids }, file: { orderId } }, orderBy: { createdAt: "desc" }, take: 30 }),
  ]);
  const userIds = [...new Set([...grants.map((g) => g.createdById), ...doc.versions.map((v) => v.file.publishedById).filter((id): id is string => !!id)])];
  const users = userIds.length ? await db.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } }) : [];
  const userName = new Map(users.map((u) => [u.id, u.name]));
  const now = new Date();
  const grantRows: GrantRow[] = grants.map((g) => ({
    id: g.id,
    fileId: g.fileId,
    versionNo: versionNoOf.get(g.fileId) ?? 1,
    state: grantState(g, now),
    createdAt: g.createdAt,
    createdBy: userName.get(g.createdById) ?? null,
    expiresAt: g.expiresAt,
    revokedAt: g.revokedAt,
    usedCount: g.usedCount,
    maxDownloads: g.maxDownloads,
  }));
  return { log, grants: grantRows, userName };
}

export type FileDetail = Awaited<ReturnType<typeof loadFileDetail>>;
