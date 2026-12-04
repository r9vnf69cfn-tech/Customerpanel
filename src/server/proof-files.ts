import "server-only";
import { execFile } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileHeaders } from "@/lib/files";
import { readStoredFile } from "@/lib/storage";

// Auslieferung von Entwurfsdateien für den Betrachter des Freigabecenters.
//
// Die Berechtigung prüft immer die aufrufende Route (Auftragszugriff intern, vorgelegte Version
// im Portal). Hier liegt nur, was beide Wege teilen: Teilabrufe für Videos und Seitenbilder aus
// PDF-Dateien. Seitenbilder erzeugt das Werkzeug `pdftoppm` (Poppler) auf dem Server; fehlt es,
// meldet `pdfPages` das ehrlich und der Betrachter bietet das PDF nur zum Herunterladen an.

export interface StoredProofFile {
  storageKey: string;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
}

const PAGE_WIDTH = 1600;
const MAX_PAGES = 400;
const TOOL_TIMEOUT_MS = 20_000;

function cacheDir(sha256: string): string {
  // Abgeleitete Daten liegen im privaten Speicher neben den Originalen – nie im Webroot.
  return path.join(path.resolve(process.env.STORAGE_DIR ?? "./storage"), "_seiten", sha256.replace(/[^a-f0-9]/gi, "").slice(0, 64) || "unbekannt");
}

function run(tool: string, args: string[], input: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile(tool, args, { encoding: "buffer", maxBuffer: 64 * 1024 * 1024, timeout: TOOL_TIMEOUT_MS }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(input);
  });
}

async function writeAtomic(file: string, data: Buffer | string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, data, { mode: 0o600 });
  await rename(tmp, file);
}

/** Zählt Seiten ohne Hilfswerkzeug – grob, genügt als Rückfall für einfache Dateien. */
function countPagesRoughly(buffer: Buffer): number | null {
  const text = buffer.toString("latin1");
  const matches = text.match(/\/Type\s*\/Page(?![a-zA-Z])/g);
  return matches && matches.length > 0 ? matches.length : null;
}

export interface PdfPages {
  /** Anzahl der Seiten; null, wenn sie sich nicht ermitteln lässt. */
  count: number | null;
  /** Der Server kann Seitenbilder erzeugen. */
  renderable: boolean;
}

/** Seitenzahl eines PDF und ob Seitenbilder möglich sind. Das Ergebnis wird je Datei gemerkt. */
export async function pdfPages(file: StoredProofFile): Promise<PdfPages> {
  const meta = path.join(cacheDir(file.sha256), "info.json");
  try {
    const cached = JSON.parse(await readFile(meta, "utf8")) as PdfPages;
    if (cached.renderable && typeof cached.count === "number") return cached;
  } catch {
    /* noch nicht ermittelt */
  }
  let buffer: Buffer;
  try {
    buffer = await readStoredFile(file.storageKey);
  } catch {
    return { count: null, renderable: false };
  }
  let count: number | null = null;
  try {
    const info = (await run("pdfinfo", ["-"], buffer)).toString("utf8");
    const match = /^Pages:\s+(\d+)/m.exec(info);
    if (match) count = Number(match[1]);
  } catch {
    count = countPagesRoughly(buffer);
  }
  if (count !== null) count = Math.min(count, MAX_PAGES);
  // Ob Seitenbilder möglich sind, zeigt die erste Seite.
  const first = count && count > 0 ? await renderPage(file, 1, buffer) : null;
  const result: PdfPages = { count, renderable: !!first };
  if (result.renderable) await writeAtomic(meta, JSON.stringify(result)).catch(() => undefined);
  return result;
}

async function renderPage(file: StoredProofFile, page: number, source?: Buffer): Promise<Buffer | null> {
  const target = path.join(cacheDir(file.sha256), `seite-${page}.png`);
  try {
    return await readFile(target);
  } catch {
    /* noch nicht erzeugt */
  }
  try {
    const buffer = source ?? (await readStoredFile(file.storageKey));
    const png = await run("pdftoppm", ["-png", "-f", String(page), "-l", String(page), "-singlefile", "-scale-to-x", String(PAGE_WIDTH), "-scale-to-y", "-1", "-"], buffer);
    if (png.length < 8 || png[0] !== 0x89 || png[1] !== 0x50) return null;
    await writeAtomic(target, png).catch(() => undefined);
    return png;
  } catch {
    return null;
  }
}

/** Bild einer PDF-Seite (PNG) – null, wenn die Seite fehlt oder der Server keine Seitenbilder erzeugen kann. */
export async function pdfPageImage(file: StoredProofFile, page: number): Promise<Buffer | null> {
  if (file.mimeType !== "application/pdf" || !Number.isInteger(page) || page < 1 || page > MAX_PAGES) return null;
  return renderPage(file, page);
}

/** Antwort mit dem Bild einer PDF-Seite. */
export async function proofPageResponse(file: StoredProofFile, page: number): Promise<Response> {
  const png = await pdfPageImage(file, page);
  if (!png) return new Response("Diese Seite kann nicht angezeigt werden.", { status: 404 });
  return new Response(new Uint8Array(png), {
    status: 200,
    headers: { "Content-Type": "image/png", "Content-Length": String(png.length), "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" },
  });
}

/** Antwort mit der Datei selbst – mit Teilabrufen (Range), damit Videos spulen können. */
export async function proofFileResponse(request: Request, file: StoredProofFile, opts: { download?: boolean } = {}): Promise<Response> {
  let buffer: Buffer;
  try {
    buffer = await readStoredFile(file.storageKey);
  } catch {
    return new Response("Die Datei ist im Speicher nicht mehr vorhanden.", { status: 410 });
  }
  const headers = fileHeaders(file, !!opts.download);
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
