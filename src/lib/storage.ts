import "server-only";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { db, type Db } from "@/lib/db";

// Privater Dateispeicher. Dateien liegen außerhalb des Webroots und werden ausschließlich
// über geprüfte Routen ausgeliefert (siehe /api/dateien/[id]).

export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

export const ALLOWED_TYPES: Record<string, { ext: string[]; label: string }> = {
  "image/png": { ext: ["png"], label: "PNG" },
  "image/jpeg": { ext: ["jpg", "jpeg"], label: "JPG" },
  "image/webp": { ext: ["webp"], label: "WebP" },
  "image/gif": { ext: ["gif"], label: "GIF" },
  "image/svg+xml": { ext: ["svg"], label: "SVG" },
  "application/pdf": { ext: ["pdf"], label: "PDF" },
  "video/mp4": { ext: ["mp4"], label: "MP4" },
  "video/quicktime": { ext: ["mov"], label: "MOV" },
  "video/webm": { ext: ["webm"], label: "WebM" },
  "text/plain": { ext: ["txt"], label: "Text" },
  "text/csv": { ext: ["csv"], label: "CSV" },
  "application/zip": { ext: ["zip"], label: "ZIP" },
  "application/xml": { ext: ["xml"], label: "XML" },
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": { ext: ["docx"], label: "Word" },
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": { ext: ["xlsx"], label: "Excel" },
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": { ext: ["pptx"], label: "PowerPoint" },
};

export const ALLOWED_EXTENSIONS = Object.values(ALLOWED_TYPES).flatMap((t) => t.ext);

export class UploadError extends Error {}

function storageRoot(): string {
  return path.resolve(process.env.STORAGE_DIR ?? "./storage");
}

function resolveKey(storageKey: string): string {
  const root = storageRoot();
  const full = path.resolve(root, storageKey);
  if (!full.startsWith(root + path.sep)) throw new Error("Ungültiger Speicherpfad");
  return full;
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/** Erkennt den Dateityp anhand der ersten Bytes; verhindert umbenannte Dateien. */
function sniff(buffer: Buffer): string | null {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "image/jpeg";
  if (buffer.length >= 12 && buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  if (buffer.length >= 6 && /^GIF8[79]a$/.test(buffer.toString("ascii", 0, 6))) return "image/gif";
  if (buffer.length >= 5 && buffer.toString("ascii", 0, 5) === "%PDF-") return "application/pdf";
  if (buffer.length >= 4 && buffer[0] === 0x50 && buffer[1] === 0x4b && (buffer[2] === 0x03 || buffer[2] === 0x05)) return "application/zip";
  if (buffer.length >= 12 && buffer.toString("ascii", 4, 8) === "ftyp") return buffer.toString("ascii", 8, 10) === "qt" ? "video/quicktime" : "video/mp4";
  if (buffer.length >= 4 && buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) return "video/webm";
  return null;
}

export interface ValidatedUpload {
  mimeType: string;
  extension: string;
}

/** Prüft Größe, Endung und Inhalt eines Uploads. */
export function validateUpload(name: string, declaredType: string, buffer: Buffer, opts: { maxBytes?: number; only?: string[] } = {}): ValidatedUpload {
  const maxBytes = opts.maxBytes ?? MAX_UPLOAD_BYTES;
  if (buffer.length === 0) throw new UploadError("Die Datei ist leer.");
  if (buffer.length > maxBytes) {
    throw new UploadError(`Die Datei ist zu groß (maximal ${Math.round(maxBytes / 1024 / 1024)} MB).`);
  }
  const extension = extensionOf(name);
  const byExtension = Object.entries(ALLOWED_TYPES).find(([, t]) => t.ext.includes(extension));
  if (!byExtension) {
    throw new UploadError(`Dateityp „.${extension || "?"}“ ist nicht erlaubt. Erlaubt sind: ${ALLOWED_EXTENSIONS.join(", ")}.`);
  }
  let mimeType = byExtension[0];
  const sniffed = sniff(buffer);
  const zipBased = ["docx", "xlsx", "pptx", "zip"].includes(extension);
  const textBased = ["txt", "csv", "svg", "xml"].includes(extension);
  if (zipBased) {
    if (sniffed !== "application/zip") throw new UploadError("Der Dateiinhalt passt nicht zur Dateiendung.");
  } else if (textBased) {
    if (sniffed) throw new UploadError("Der Dateiinhalt passt nicht zur Dateiendung.");
    if (extension === "svg" && !/<svg[\s>]/i.test(buffer.toString("utf8", 0, Math.min(buffer.length, 4096)))) {
      throw new UploadError("Die Datei ist kein gültiges SVG.");
    }
  } else if (sniffed !== mimeType) {
    throw new UploadError("Der Dateiinhalt passt nicht zur Dateiendung.");
  }
  if (opts.only && !opts.only.includes(mimeType)) {
    throw new UploadError(`Hier sind nur folgende Formate möglich: ${opts.only.map((t) => ALLOWED_TYPES[t]?.label ?? t).join(", ")}.`);
  }
  void declaredType;
  if (declaredType === "application/xml" || declaredType === "text/xml") mimeType = "application/xml";
  return { mimeType, extension };
}

export interface StoreFileInput {
  name: string;
  type: string;
  buffer: Buffer;
  category?: string;
  visibility?: "INTERNAL" | "CLIENT";
  companyId?: string | null;
  orderId?: string | null;
  materialRequestId?: string | null;
  uploadedByUserId?: string | null;
  uploadedByContactId?: string | null;
  uploaderLabel?: string | null;
  note?: string | null;
  only?: string[];
  maxBytes?: number;
  /** Systemerzeugte Dateien (PDF, XML) überspringen die Upload-Prüfung. */
  trusted?: boolean;
}

/** Speichert eine Datei im privaten Speicher und legt den Datensatz an. */
export async function storeFile(input: StoreFileInput, client: Db = db) {
  const validated = input.trusted
    ? { mimeType: input.type, extension: extensionOf(input.name) || "bin" }
    : validateUpload(input.name, input.type, input.buffer, { only: input.only, maxBytes: input.maxBytes });
  const now = new Date();
  const storageKey = path.posix.join(
    String(now.getUTCFullYear()),
    String(now.getUTCMonth() + 1).padStart(2, "0"),
    `${randomBytes(16).toString("hex")}.${validated.extension}`,
  );
  const full = resolveKey(storageKey);
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, input.buffer, { flag: "wx" });
  const sha256 = createHash("sha256").update(input.buffer).digest("hex");
  try {
    return await client.fileAsset.create({
      data: {
        storageKey,
        originalName: sanitizeFileName(input.name),
        mimeType: validated.mimeType,
        sizeBytes: input.buffer.length,
        sha256,
        category: input.category ?? "ATTACHMENT",
        visibility: input.visibility ?? "INTERNAL",
        publishedAt: input.visibility === "CLIENT" ? now : null,
        companyId: input.companyId ?? null,
        orderId: input.orderId ?? null,
        materialRequestId: input.materialRequestId ?? null,
        uploadedByUserId: input.uploadedByUserId ?? null,
        uploadedByContactId: input.uploadedByContactId ?? null,
        uploaderLabel: input.uploaderLabel ?? null,
        note: input.note ?? null,
      },
    });
  } catch (error) {
    await rm(full, { force: true });
    throw error;
  }
}

export async function readStoredFile(storageKey: string): Promise<Buffer> {
  return readFile(resolveKey(storageKey));
}

export async function storedFileExists(storageKey: string): Promise<boolean> {
  try {
    await stat(resolveKey(storageKey));
    return true;
  } catch {
    return false;
  }
}

export async function deleteStoredFile(storageKey: string): Promise<void> {
  await rm(resolveKey(storageKey), { force: true });
}

export function sanitizeFileName(name: string): string {
  const cleaned = name.replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, "_").trim();
  return cleaned.slice(0, 180) || "datei";
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${new Intl.NumberFormat("de-DE", { maximumFractionDigits: 0 }).format(bytes / 1024)} KB`;
  return `${new Intl.NumberFormat("de-DE", { maximumFractionDigits: 1 }).format(bytes / 1024 / 1024)} MB`;
}
