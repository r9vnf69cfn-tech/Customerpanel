import { getPortalViewer } from "@/lib/access";
import { db } from "@/lib/db";
import { canUserViewFile, canViewerViewFile, fileHeaders } from "@/lib/files";
import { isInternal } from "@/lib/permissions";
import { getSessionUser } from "@/lib/session";
import { readStoredFile } from "@/lib/storage";

const notFound = () => new Response("Nicht gefunden", { status: 404 });

// Liefert eine Datei aus dem privaten Speicher – nur nach bestandener Berechtigungsprüfung.
// Fehlende Berechtigung und unbekannte Dateien sind von außen nicht unterscheidbar (404).
export async function GET(request: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const user = await getSessionUser();
  if (!user) return new Response("Nicht angemeldet", { status: 401 });

  const file = await db.fileAsset.findUnique({ where: { id } });
  if (!file) return notFound();

  let allowed = false;
  const viewer = await getPortalViewer();
  if (viewer && (!isInternal(user) || new URL(request.url).searchParams.get("als") === "kunde")) {
    allowed = await canViewerViewFile(viewer, file);
  } else if (isInternal(user)) {
    allowed = await canUserViewFile(user, file);
  }
  if (!allowed) return notFound();

  let buffer: Buffer;
  try {
    buffer = await readStoredFile(file.storageKey);
  } catch {
    return new Response("Die Datei ist im Speicher nicht mehr vorhanden.", { status: 410 });
  }

  const download = new URL(request.url).searchParams.get("download") === "1";
  const headers = fileHeaders(file, download);

  // Teilabrufe (Range) für Videos
  const range = request.headers.get("range");
  const match = range ? /^bytes=(\d*)-(\d*)$/.exec(range) : null;
  if (match && (match[1] || match[2])) {
    const size = buffer.length;
    let start = match[1] ? Number(match[1]) : size - Number(match[2]);
    let end = match[1] && match[2] ? Number(match[2]) : size - 1;
    start = Math.max(0, start);
    end = Math.min(size - 1, end);
    if (start > end) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
    headers.set("Content-Range", `bytes ${start}-${end}/${size}`);
    headers.set("Content-Length", String(end - start + 1));
    return new Response(new Uint8Array(buffer.subarray(start, end + 1)), { status: 206, headers });
  }
  headers.set("Content-Length", String(buffer.length));
  return new Response(new Uint8Array(buffer), { status: 200, headers });
}
