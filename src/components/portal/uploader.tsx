"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Spinner } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { formatFileSize } from "@/lib/format";

export interface UploadedFile {
  id: string;
  name: string;
  sizeBytes: number;
  mimeType: string;
}

interface Slot {
  key: number;
  file: File;
  progress: number;
  status: "uploading" | "done" | "failed";
  error?: string;
  uploaded?: UploadedFile;
}

interface UploaderProps {
  orderId: string;
  category: "MATERIAL" | "BRIEFING";
  /** Zugänglicher Name der Schaltfläche, z. B. „Logo hochladen“. */
  label: string;
  hint?: string;
  /** Feldname für Formulare: je fertiger Datei ein verstecktes Feld `name[]`. */
  name?: string;
  multiple?: boolean;
  disabled?: boolean;
  invalid?: boolean;
  describedBy?: string;
  /** Wird aufgerufen, sobald eine Datei vollständig übertragen ist. */
  onUploaded?: (file: UploadedFile) => void;
  /** Meldet nach jeder Änderung, was fertig ist und ob noch etwas läuft. */
  onChange?: (state: { done: UploadedFile[]; busy: boolean; failed: number }) => void;
  /** Fertige Dateien nicht selbst auflisten – die umgebende Ansicht zeigt sie (Briefing). */
  hideDone?: boolean;
  /** Fertige Dateien, die die umgebende Ansicht inzwischen übernommen hat und die hier verschwinden. */
  consumed?: ReadonlySet<string>;
  inputId?: string;
}

export const UPLOAD_HINT = "Bis 50 MB je Datei: Bilder (auch SVG), PDF, Videos, Word, Excel, PowerPoint, Text oder ZIP.";

/**
 * Datei-Upload für das Kundenportal – auf dem Smartphone öffnet die Schaltfläche Kamera,
 * Fotos oder Dateien. Jede Datei wird sofort übertragen und zeigt ihren Fortschritt. Bricht
 * die Verbindung ab oder passt die Datei nicht, bleibt sie mit dem Grund in der Liste stehen
 * und lässt sich gezielt erneut senden.
 */
export function Uploader({ orderId, category, label, hint, name, multiple = true, disabled, invalid, describedBy, onUploaded, onChange, hideDone, consumed, inputId }: UploaderProps) {
  const autoId = useId();
  const id = inputId ?? autoId;
  const inputRef = useRef<HTMLInputElement>(null);
  const counter = useRef(0);
  const [allSlots, setSlots] = useState<Slot[]>([]);
  const slots = useMemo(() => (consumed && consumed.size > 0 ? allSlots.filter((s) => !s.uploaded || !consumed.has(s.uploaded.id)) : allSlots), [allSlots, consumed]);
  const [dragging, setDragging] = useState(false);
  const onUploadedRef = useRef(onUploaded);
  const onChangeRef = useRef(onChange);
  useEffect(() => {
    onUploadedRef.current = onUploaded;
    onChangeRef.current = onChange;
  });

  useEffect(() => {
    onChangeRef.current?.({
      done: slots.filter((s) => s.uploaded).map((s) => s.uploaded!),
      busy: slots.some((s) => s.status === "uploading"),
      failed: slots.filter((s) => s.status === "failed").length,
    });
  }, [slots]);

  const patch = (key: number, change: Partial<Slot>) => setSlots((current) => current.map((s) => (s.key === key ? { ...s, ...change } : s)));

  const upload = (slot: Slot) => {
    patch(slot.key, { status: "uploading", progress: 0, error: undefined });
    const body = new FormData();
    body.set("file", slot.file);
    body.set("orderId", orderId);
    body.set("category", category);
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/dateien");
    xhr.responseType = "json";
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) patch(slot.key, { progress: Math.round((event.loaded / event.total) * 100) });
    };
    xhr.onload = () => {
      const response = xhr.response as { ok: boolean; error?: string; file?: UploadedFile } | null;
      if (xhr.status === 200 && response?.ok && response.file) {
        const uploaded = response.file;
        if (hideDone) setSlots((current) => current.filter((s) => s.key !== slot.key));
        else patch(slot.key, { status: "done", progress: 100, uploaded });
        onUploadedRef.current?.(uploaded);
      } else {
        patch(slot.key, { status: "failed", error: response?.error ?? (xhr.status === 413 ? "Die Datei ist zu groß (maximal 50 MB)." : "Die Datei konnte nicht hochgeladen werden.") });
      }
    };
    xhr.onerror = () => patch(slot.key, { status: "failed", error: "Verbindung unterbrochen – die Datei wurde nicht übertragen." });
    xhr.send(body);
  };

  const add = (files: FileList | null) => {
    if (!files || files.length === 0 || disabled) return;
    const picked = multiple ? Array.from(files) : [files[0]];
    const fresh: Slot[] = picked.map((file) => ({ key: counter.current++, file, progress: 0, status: "uploading" }));
    setSlots((current) => (multiple ? [...current, ...fresh] : fresh));
    fresh.forEach(upload);
    if (inputRef.current) inputRef.current.value = "";
  };

  const remove = (key: number) => setSlots((current) => current.filter((s) => s.key !== key));

  return (
    <div className="min-w-0">
      <input ref={inputRef} id={id} type="file" className="sr-only" multiple={multiple} disabled={disabled} onChange={(e) => add(e.target.files)} aria-describedby={[hint ? `${id}-hint` : null, describedBy].filter(Boolean).join(" ") || undefined} aria-invalid={invalid || undefined} />
      <label
        htmlFor={id}
        className={`flex min-h-14 cursor-pointer items-center gap-3 rounded-md border border-dashed bg-white px-4 py-3 text-md transition-colors [input:focus-visible+&]:outline-2 [input:focus-visible+&]:outline-offset-2 [input:focus-visible+&]:outline-cobalt ${
          disabled ? "cursor-not-allowed border-line-strong text-ink-faint" : dragging ? "border-cobalt bg-cobalt-wash text-cobalt-deep" : invalid ? "border-red text-ink-soft" : "border-line-input text-ink-soft hover:border-cobalt hover:text-cobalt-deep"
        }`}
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          add(e.dataTransfer.files);
        }}
      >
        <Icon name="upload" size={18} className="flex-none" />
        <span className="min-w-0">
          <span className="block font-medium [overflow-wrap:anywhere]">{label}</span>
          <span className="block text-sm text-ink-mute">Foto aufnehmen oder Datei auswählen</span>
        </span>
      </label>
      {hint && (
        <p id={`${id}-hint`} className="mt-1.5 text-sm text-ink-mute">
          {hint}
        </p>
      )}
      {slots.length > 0 && (
        <ul className="mt-2.5 space-y-2" aria-live="polite">
          {slots.map((slot) => (
            <li key={slot.key} className={`rounded-md border px-3 py-2.5 ${slot.status === "failed" ? "border-red-line bg-red-wash" : "border-line bg-sheet"}`}>
              <div className="flex items-start gap-2.5">
                <span className="mt-0.5 flex-none">
                  {slot.status === "uploading" ? <Spinner size={15} /> : slot.status === "done" ? <Icon name="check" size={15} className="text-green" /> : <Icon name="alert" size={15} className="text-red" />}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="font-medium text-ink [overflow-wrap:anywhere]">{slot.file.name}</p>
                  <p className={`text-sm ${slot.status === "failed" ? "text-red" : "text-ink-mute"}`}>
                    {slot.status === "uploading" ? (
                      <span className="num">Wird übertragen … {slot.progress} %</span>
                    ) : slot.status === "done" ? (
                      <span className="num">{formatFileSize(slot.file.size)} · übertragen</span>
                    ) : (
                      (slot.error ?? "Nicht übertragen.")
                    )}
                  </p>
                  {slot.status === "uploading" && (
                    <div className="mt-1.5 h-1 overflow-hidden rounded-xs bg-well-deep" aria-hidden="true">
                      <div className="h-full bg-cobalt transition-[width]" style={{ width: `${slot.progress}%` }} />
                    </div>
                  )}
                  {slot.status === "failed" && (
                    <div className="mt-2 flex flex-wrap gap-2">
                      <button type="button" className="btn btn-secondary" onClick={() => upload(slot)}>
                        <Icon name="refresh" size={13} /> Erneut senden
                      </button>
                      <button type="button" className="btn btn-quiet" onClick={() => remove(slot.key)}>
                        Entfernen
                      </button>
                    </div>
                  )}
                </div>
                {slot.status === "done" && (
                  <button type="button" className="btn btn-quiet btn-icon -mr-1 -mt-1 flex-none" onClick={() => remove(slot.key)} aria-label={`${slot.file.name} entfernen`}>
                    <Icon name="close" size={14} />
                  </button>
                )}
              </div>
              {name && slot.uploaded && <input type="hidden" name={`${name}[]`} value={slot.uploaded.id} />}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
