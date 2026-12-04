"use client";

import { useId, useRef, useState } from "react";
import { Icon } from "@/components/ui/icons";

interface Uploaded {
  id: string;
  name: string;
  sizeBytes: number;
}

interface Slot {
  key: number;
  file: File;
  progress: number;
  status: "uploading" | "done" | "failed";
  error?: string;
  uploaded?: Uploaded;
}

interface FileInputProps {
  /** Name des versteckten Feldes; enthält nach dem Upload die Datei-ID. Bei `multiple` als "name[]". */
  name: string;
  label: string;
  hint?: string;
  accept?: string;
  multiple?: boolean;
  required?: boolean;
  /** Kontext für Berechtigung und Ablage. */
  orderId?: string;
  companyId?: string;
  category?: string;
  size?: "md" | "lg";
  onChange?: (files: Uploaded[]) => void;
}

function formatSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / 1024 / 1024).toLocaleString("de-DE", { maximumFractionDigits: 1 })} MB`;
}

/**
 * Datei-Upload mit Fortschritt. Die Datei wird sofort übertragen; schlägt das fehl
 * (Verbindung, Größe, Typ), bleibt sie in der Liste und lässt sich gezielt erneut senden.
 */
export function FileInput({ name, label, hint, accept, multiple, required, orderId, companyId, category, size = "md", onChange }: FileInputProps) {
  const id = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [slots, setSlots] = useState<Slot[]>([]);
  const counter = useRef(0);

  const update = (key: number, patch: Partial<Slot>) => {
    setSlots((current) => {
      const next = current.map((s) => (s.key === key ? { ...s, ...patch } : s));
      if (patch.status === "done" || patch.status === "failed") {
        onChange?.(next.filter((s) => s.uploaded).map((s) => s.uploaded!));
      }
      return next;
    });
  };

  const upload = (slot: Slot) => {
    update(slot.key, { status: "uploading", progress: 0, error: undefined });
    const body = new FormData();
    body.set("file", slot.file);
    if (orderId) body.set("orderId", orderId);
    if (companyId) body.set("companyId", companyId);
    if (category) body.set("category", category);
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/dateien");
    xhr.responseType = "json";
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) update(slot.key, { progress: Math.round((event.loaded / event.total) * 100) });
    };
    xhr.onload = () => {
      const response = xhr.response as { ok: boolean; error?: string; file?: Uploaded } | null;
      if (xhr.status === 200 && response?.ok && response.file) {
        update(slot.key, { status: "done", progress: 100, uploaded: response.file });
      } else {
        update(slot.key, { status: "failed", error: response?.error ?? "Die Datei konnte nicht hochgeladen werden." });
      }
    };
    xhr.onerror = () => update(slot.key, { status: "failed", error: "Verbindung unterbrochen. Die Datei wurde nicht übertragen." });
    xhr.send(body);
  };

  const add = (files: FileList | null) => {
    if (!files || files.length === 0) return;
    const fresh: Slot[] = Array.from(files).map((file) => ({ key: counter.current++, file, progress: 0, status: "uploading" }));
    setSlots((current) => (multiple ? [...current, ...fresh] : fresh));
    fresh.forEach(upload);
    if (inputRef.current) inputRef.current.value = "";
  };

  const remove = (key: number) => {
    setSlots((current) => {
      const next = current.filter((s) => s.key !== key);
      onChange?.(next.filter((s) => s.uploaded).map((s) => s.uploaded!));
      return next;
    });
  };

  const busy = slots.some((s) => s.status === "uploading");
  const large = size === "lg";

  return (
    <div className="min-w-0">
      <label htmlFor={id} className="mb-1 flex items-baseline gap-1 text-sm font-medium text-ink-soft">
        {label}
        {required && <span className="text-ink-faint" aria-hidden="true">*</span>}
      </label>
      <input
        ref={inputRef}
        id={id}
        type="file"
        className="sr-only"
        accept={accept}
        multiple={multiple}
        onChange={(e) => add(e.target.files)}
        aria-describedby={hint ? `${id}-hint` : undefined}
      />
      <label
        htmlFor={id}
        className={`flex cursor-pointer items-center gap-2.5 rounded-sm border border-dashed border-line-input bg-white text-ink-soft transition-colors hover:border-cobalt hover:text-cobalt ${
          large ? "min-h-14 px-4 py-3 text-md" : "min-h-[2.125rem] px-3 py-1.5 text-base"
        }`}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          add(e.dataTransfer.files);
        }}
      >
        <Icon name="upload" size={large ? 18 : 16} />
        <span>{slots.length > 0 && !multiple ? "Andere Datei wählen" : multiple ? "Dateien wählen oder hierher ziehen" : "Datei wählen oder hierher ziehen"}</span>
      </label>
      {hint && (
        <p id={`${id}-hint`} className="mt-1 text-xs text-ink-mute">
          {hint}
        </p>
      )}
      {slots.length > 0 && (
        <ul className="mt-2 grid gap-1.5" aria-live="polite">
          {slots.map((slot) => (
            <li key={slot.key} className={`rounded-sm border px-2.5 py-1.5 text-sm ${slot.status === "failed" ? "border-red-line bg-red-wash" : "border-line bg-sheet"}`}>
              <div className="flex items-center gap-2">
                <Icon name={slot.status === "done" ? "check" : slot.status === "failed" ? "alert" : "file"} className={slot.status === "done" ? "text-green" : slot.status === "failed" ? "text-red" : "text-ink-mute"} />
                <span className="min-w-0 flex-1 truncate">{slot.file.name}</span>
                <span className="num flex-none text-xs text-ink-mute">{slot.status === "uploading" ? `${slot.progress} %` : formatSize(slot.file.size)}</span>
                <button type="button" className="btn btn-quiet btn-icon btn-sm flex-none" onClick={() => remove(slot.key)} aria-label={`${slot.file.name} entfernen`}>
                  <Icon name="close" size={12} />
                </button>
              </div>
              {slot.status === "uploading" && (
                <div className="mt-1.5 h-1 overflow-hidden rounded-xs bg-well-deep">
                  <div className="h-full bg-cobalt transition-[width]" style={{ width: `${slot.progress}%` }} />
                </div>
              )}
              {slot.status === "failed" && (
                <div className="mt-1 flex flex-wrap items-center justify-between gap-2 text-red">
                  <span>{slot.error}</span>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => upload(slot)}>
                    <Icon name="refresh" size={12} /> Erneut hochladen
                  </button>
                </div>
              )}
              {slot.uploaded && <input type="hidden" name={multiple ? `${name}[]` : name} value={slot.uploaded.id} />}
            </li>
          ))}
        </ul>
      )}
      {/* Verhindert das Absenden, solange Uploads laufen */}
      {busy && <input type="hidden" name="__uploading" value="1" />}
    </div>
  );
}
