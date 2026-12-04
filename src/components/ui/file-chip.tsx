import type { ReactNode } from "react";
import { Icon, type IconName } from "@/components/ui/icons";
import { fileKind, formatFileSize } from "@/lib/format";

export interface FileRef {
  id: string;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
}

const KIND_ICON: Record<ReturnType<typeof fileKind>, IconName> = { image: "image", video: "video", pdf: "file", other: "file" };

function url(id: string, download?: boolean) {
  return `/api/dateien/${id}${download ? "?download=1" : ""}`;
}

/**
 * Verweis auf eine gespeicherte Datei. Die Auslieferung prüft die Berechtigung bei jedem
 * Abruf – der Verweis selbst gewährt nichts.
 */
export function FileChip({ file, download, meta, className }: { file: FileRef; download?: boolean; meta?: ReactNode; className?: string }) {
  return (
    <a
      href={url(file.id, download)}
      target={download ? undefined : "_blank"}
      rel="noopener"
      className={`group inline-flex max-w-full items-center gap-2 rounded-sm border border-line bg-white px-2 py-1 text-sm hover:border-ink-mute ${className ?? ""}`}
    >
      <Icon name={download ? "download" : KIND_ICON[fileKind(file.mimeType)]} size={14} className="flex-none text-ink-mute" />
      <span className="min-w-0 truncate text-ink group-hover:underline">{file.originalName}</span>
      <span className="num flex-none text-xs text-ink-mute">{formatFileSize(file.sizeBytes)}</span>
      {meta}
    </a>
  );
}

/** Kleine Vorschau: Bilder als Bild, alles andere als ruhige Fläche mit Dateityp. */
export function FileThumb({ file, size = 44, className }: { file: FileRef; size?: number; className?: string }) {
  const kind = fileKind(file.mimeType);
  const ext = file.originalName.includes(".") ? file.originalName.split(".").pop()!.slice(0, 4).toUpperCase() : "";
  return (
    <a
      href={url(file.id)}
      target="_blank"
      rel="noopener"
      title={file.originalName}
      className={`relative flex flex-none items-center justify-center overflow-hidden rounded-sm border border-line bg-well ${className ?? ""}`}
      style={{ width: size, height: size }}
    >
      {kind === "image" ? (
        // Private Datei aus der geprüften Route – bewusst ohne Bildoptimierung.
        // eslint-disable-next-line @next/next/no-img-element
        <img src={url(file.id)} alt="" loading="lazy" className="h-full w-full object-cover" />
      ) : (
        <span className="flex flex-col items-center gap-0.5 text-ink-mute">
          <Icon name={KIND_ICON[kind]} size={14} />
          {ext && <span className="text-[9px] font-semibold leading-none tracking-wide">{ext}</span>}
        </span>
      )}
      <span className="sr-only">{file.originalName} öffnen</span>
    </a>
  );
}
