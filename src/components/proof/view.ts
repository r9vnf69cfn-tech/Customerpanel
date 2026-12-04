import "server-only";
import { formatInstant } from "@/lib/dates";
import { db } from "@/lib/db";
import { formatFileSize } from "@/lib/format";
import { parseAnchor } from "@/server/approvals";
import { pdfPages, type StoredProofFile } from "@/server/proof-files";
import { taskLink } from "@/server/tasks";
import { markComments, parseAdText, type AnchorView, type CommentView, type MediaView, type ProofKindKey } from "./state";

// Baut aus Datensätzen das Sichtmodell des Betrachters – für Agenturoberfläche und Kundenportal
// dieselbe Übersetzung. Die Adressen der Dateien gibt der Aufrufer vor; sie führen immer auf eine
// Route, die den Zugriff selbst prüft.

export interface VersionRow {
  id: string;
  versionNo: number;
  url: string | null;
  textContent: unknown;
  note: string | null;
  viewport: string | null;
  file: (StoredProofFile & { id: string; deletedAt: Date | null }) | null;
}

/** Art einer Version: Die Datei entscheidet, nicht die Angabe am Entwurf – eine neue Version darf ein anderes Format haben. */
export function versionKind(proofKind: ProofKindKey, version: Pick<VersionRow, "file" | "url" | "textContent">): ProofKindKey {
  const mime = version.file && !version.file.deletedAt ? version.file.mimeType : null;
  if (mime?.startsWith("image/")) return "IMAGE";
  if (mime === "application/pdf") return "PDF";
  if (mime?.startsWith("video/")) return "VIDEO";
  if (!mime && parseAdText(version.textContent)) return "TEXT";
  if (!mime && version.url) return "URL";
  return proofKind;
}

/** Sichtmodell einer Version. `base` ist die geprüfte Adresse der Datei dieser Version. */
export async function mediaView(proof: { title: string; kind: ProofKindKey }, version: VersionRow, base: string): Promise<MediaView> {
  const file = version.file && !version.file.deletedAt ? version.file : null;
  const kind = versionKind(proof.kind, version);
  let pages: MediaView["pages"] = null;
  let pageCount: number | null = null;
  if (kind === "PDF" && file) {
    const info = await pdfPages(file);
    pageCount = info.count;
    if (info.renderable && info.count) pages = { count: info.count, base: `${base}?seite=` };
  }
  return {
    versionId: version.id,
    versionNo: version.versionNo,
    kind,
    title: proof.title,
    src: file && (kind === "IMAGE" || kind === "VIDEO") ? base : null,
    download: file ? `${base}?download=1` : null,
    fileName: file?.originalName ?? null,
    sizeLabel: file ? formatFileSize(file.sizeBytes) : null,
    pages,
    pageCount,
    url: version.url,
    text: parseAdText(version.textContent),
    viewport: version.viewport,
    note: version.note?.trim() || null,
  };
}

export interface CommentRow {
  id: string;
  proofVersionId: string;
  body: string;
  authorName: string;
  authorUserId: string | null;
  authorContactId: string | null;
  createdAt: Date;
  anchor: unknown;
  internal: boolean;
  resolvedAt: Date | null;
  taskId: string | null;
  round: { number: number } | null;
}

export interface CommentViewOptions {
  /** Wer die Kommentare liest – für „von Ihnen“. */
  viewer: { userId?: string | null; contactId?: string | null };
  /** Kundensicht: interne Kommentare, Aufgaben und Korrekturrunden bleiben draußen. */
  client?: boolean;
  /** Geprüfte Adresse eines angehängten Screenshots; null, wenn er für den Betrachter nicht erreichbar ist. */
  screenshotHref: (comment: CommentRow, fileId: string) => string | null;
}

/**
 * Sichtmodell der Kommentare einer Version, in der Reihenfolge ihres Entstehens. Die Kennzeichen
 * sichtbarer Kommentare (1, 2, 3 …) zählen nur sichtbare – Agentur und Kunde sehen dieselben Zahlen.
 */
export async function commentViews(rows: CommentRow[], opts: CommentViewOptions): Promise<CommentView[]> {
  const ordered = [...rows].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
  const marked = markComments(ordered).filter((c) => !opts.client || !c.internal);
  const anchors = new Map(marked.map((c) => [c.id, parseAnchor(c.anchor)]));
  const shotIds = [...new Set([...anchors.values()].map((a) => a?.screenshotFileId).filter((id): id is string => !!id))];
  const taskIds = opts.client ? [] : [...new Set(marked.map((c) => c.taskId).filter((id): id is string => !!id))];
  const [shots, tasks] = await Promise.all([
    shotIds.length ? db.fileAsset.findMany({ where: { id: { in: shotIds }, deletedAt: null }, select: { id: true, originalName: true } }) : [],
    taskIds.length ? db.task.findMany({ where: { id: { in: taskIds } }, select: { id: true, orderId: true, status: true } }) : [],
  ]);
  const shotName = new Map(shots.map((f) => [f.id, f.originalName]));
  const taskById = new Map(tasks.map((t) => [t.id, t]));
  return marked.map((c) => {
    const parsed = anchors.get(c.id) ?? null;
    let anchor: AnchorView | null = null;
    let screenshot: CommentView["screenshot"] = null;
    if (parsed) {
      const { screenshotFileId, ...rest } = parsed;
      anchor = Object.keys(rest).length ? rest : null;
      const name = screenshotFileId ? shotName.get(screenshotFileId) : undefined;
      const href = screenshotFileId && name ? opts.screenshotHref(c, screenshotFileId) : null;
      if (href && name) screenshot = { href, name };
    }
    const task = c.taskId ? taskById.get(c.taskId) : undefined;
    return {
      id: c.id,
      mark: c.mark,
      body: c.body,
      author: c.authorName,
      fromClient: !!c.authorContactId,
      own: c.authorContactId ? c.authorContactId === opts.viewer.contactId : !!c.authorUserId && c.authorUserId === opts.viewer.userId,
      at: formatInstant(c.createdAt),
      anchor,
      screenshot,
      internal: c.internal,
      resolved: !!c.resolvedAt,
      task: task ? { href: taskLink(task), done: task.status === "DONE" } : null,
      round: opts.client ? null : (c.round?.number ?? null),
    };
  });
}
