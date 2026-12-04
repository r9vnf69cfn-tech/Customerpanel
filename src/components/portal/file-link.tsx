import type { ReactNode } from "react";
import { Icon, type IconName } from "@/components/ui/icons";
import { fileKind, formatFileSize } from "@/lib/format";

export interface PortalFile {
  id: string;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
}

const KIND_ICON: Record<ReturnType<typeof fileKind>, IconName> = { image: "image", video: "video", pdf: "file", other: "file" };

/**
 * Adresse einer Datei im geprüften Dateiabruf. In der Vorschau eines internen Benutzers wird
 * ausdrücklich die Sicht des Kunden verlangt (`als=kunde`) – sonst würde die Datei mit den
 * weiter reichenden Rechten der Agentur geöffnet.
 */
export function portalFileUrl(id: string, preview: boolean, download = false): string {
  const query = [preview ? "als=kunde" : null, download ? "download=1" : null].filter(Boolean).join("&");
  return `/api/dateien/${id}${query ? `?${query}` : ""}`;
}

/** Datei als Zeile: Name bricht um, Größe steht in tabellarischen Ziffern. Der Abruf prüft die Berechtigung jedes Mal. */
export function FileLink({ file, preview, meta }: { file: PortalFile; preview: boolean; meta?: ReactNode }) {
  return (
    <a href={portalFileUrl(file.id, preview)} target="_blank" rel="noopener" className="group flex min-h-11 max-w-full items-start gap-2.5 rounded-md border border-line bg-white px-3 py-2.5 hover:border-ink-mute">
      <Icon name={KIND_ICON[fileKind(file.mimeType)]} size={15} className="mt-[3px] flex-none text-ink-mute" />
      <span className="min-w-0 flex-1">
        <span className="block font-medium text-ink [overflow-wrap:anywhere] group-hover:underline group-hover:decoration-line-strong group-hover:underline-offset-4">{file.originalName}</span>
        <span className="block text-sm text-ink-mute">
          <span className="num">{formatFileSize(file.sizeBytes)}</span>
          {meta ? <> · {meta}</> : null}
        </span>
      </span>
      <Icon name="arrow-up-right" size={13} className="mt-1 flex-none text-ink-faint group-hover:text-ink" />
    </a>
  );
}

export function FileList({ files, preview, label }: { files: (PortalFile & { meta?: ReactNode })[]; preview: boolean; label?: string }) {
  if (files.length === 0) return null;
  return (
    <ul aria-label={label} className="space-y-2">
      {files.map(({ meta, ...file }) => (
        <li key={file.id}>
          <FileLink file={file} preview={preview} meta={meta} />
        </li>
      ))}
    </ul>
  );
}
