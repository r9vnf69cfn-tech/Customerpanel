"use client";

import { useId, useState } from "react";
import { DialogActions } from "@/components/ui/dialog";
import { ActionForm, SubmitButton, useFormState } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import type { FormActionFn } from "@/lib/action-types";
import { AD_LIMITS_CHECKED, charCount, GOOGLE_SEARCH_LIMITS, type CopyDraft } from "@/lib/ad-limits";
import { AdPreview } from "./ad-preview";

// Textwerkstatt: ein Anzeigentext mit Zeichenzähler an jedem Feld und Vorschau, die mitschreibt.
// Die Grenzen kommen ausschließlich aus `@/lib/ad-limits`; der Server prüft dieselben Grenzen.

const L = GOOGLE_SEARCH_LIMITS;

function pad(list: string[], min: number): string[] {
  return list.length >= min ? list : [...list, ...Array<string>(min - list.length).fill("")];
}

function Counter({ value, max }: { value: string; max: number }) {
  const count = charCount(value);
  const over = count > max;
  return (
    <span className={`num shrink-0 text-xs ${over ? "font-semibold text-red" : "text-ink-mute"}`} aria-live={over ? "polite" : undefined}>
      {count}/{max}
      {over && <span className="sr-only"> – zu lang</span>}
    </span>
  );
}

interface LineProps {
  label: string;
  name: string;
  value: string;
  max: number;
  onChange: (value: string) => void;
  error?: string;
  autoFocus?: boolean;
  multiline?: boolean;
  placeholder?: string;
  type?: string;
}

function Line({ label, name, value, max, onChange, error, autoFocus, multiline, placeholder, type }: LineProps) {
  const id = useId();
  const over = charCount(value) > max;
  const shared = {
    id,
    name,
    value,
    placeholder,
    "aria-invalid": over || error ? (true as const) : undefined,
    "aria-describedby": error ? `${id}-error` : undefined,
    ...(autoFocus ? { "data-autofocus": true } : {}),
  };
  return (
    <div className="min-w-0">
      <div className="mb-1 flex items-baseline justify-between gap-2">
        <label htmlFor={id} className="text-sm font-medium text-ink-soft">
          {label}
        </label>
        <Counter value={value} max={max} />
      </div>
      {multiline ? <textarea {...shared} rows={2} className="input" onChange={(e) => onChange(e.target.value)} /> : <input {...shared} type={type ?? "text"} className="input" autoComplete="off" onChange={(e) => onChange(e.target.value)} />}
      {error && (
        <p id={`${id}-error`} className="mt-1 text-xs font-medium text-red">
          {error}
        </p>
      )}
    </div>
  );
}

interface EditorProps {
  orderId: string;
  adGroupId: string;
  /** Vorhandener Text; fehlt er, entsteht eine neue Variante. */
  copy?: (CopyDraft & { id: string; label: string; updatedAt: string }) | null;
  /** Zielseite der Anzeigengruppe als Vorschlag für neue Varianten. */
  defaultUrl?: string;
  approved?: boolean;
}

function Fields({ orderId, adGroupId, copy, defaultUrl, approved }: EditorProps) {
  const { fieldError } = useFormState();
  const [headlines, setHeadlines] = useState(() => pad(copy?.headlines ?? [], L.headline.min));
  const [descriptions, setDescriptions] = useState(() => pad(copy?.descriptions ?? [], L.description.min));
  const [path1, setPath1] = useState(copy?.path1 ?? "");
  const [path2, setPath2] = useState(copy?.path2 ?? "");
  const [finalUrl, setFinalUrl] = useState(copy?.finalUrl ?? defaultUrl ?? "");
  const setAt = (list: string[], set: (next: string[]) => void, index: number) => (value: string) => set(list.map((entry, i) => (i === index ? value : entry)));
  // Der Server zählt nur gefüllte Zeilen; Fehler dort beziehen sich auf diese Zählung.
  const errorAt = (list: string[], key: string, index: number) => (list[index].trim() ? fieldError(`${key}.${list.slice(0, index).filter((entry) => entry.trim()).length}`) : undefined);
  const filledHeadlines = headlines.filter((h) => h.trim()).length;
  const filledDescriptions = descriptions.filter((d) => d.trim()).length;

  return (
    <div className="grid gap-x-8 gap-y-5 lg:grid-cols-[minmax(0,1fr)_18rem]">
      <div className="min-w-0 space-y-5">
        <input type="hidden" name="orderId" value={orderId} />
        <input type="hidden" name="adGroupId" value={adGroupId} />
        {copy && <input type="hidden" name="copyId" value={copy.id} />}
        {copy && <input type="hidden" name="expectedUpdatedAt" value={copy.updatedAt} />}
        {approved && <p className="notice">Dieser Text ist vom Kunden freigegeben. Eine inhaltliche Änderung macht ihn wieder zum Entwurf; die Freigabe gilt dann nicht mehr.</p>}

        <fieldset className="min-w-0 space-y-3">
          <legend className="label mb-2">
            {L.headline.label} · {filledHeadlines} von {L.headline.min}–{L.headline.max}
          </legend>
          {headlines.map((value, index) => (
            <Line key={index} label={`Titel ${index + 1}`} name="headlines[]" value={value} max={L.headline.maxChars} onChange={setAt(headlines, setHeadlines, index)} error={errorAt(headlines, "headlines", index)} autoFocus={index === 0} />
          ))}
          {fieldError("headlines") && <p className="text-xs font-medium text-red">{fieldError("headlines")}</p>}
          {headlines.length < L.headline.max && (
            <button type="button" className="btn btn-quiet btn-sm -ml-2" onClick={() => setHeadlines([...headlines, ""])}>
              <Icon name="plus" size={12} /> Weiteren Titel schreiben
            </button>
          )}
        </fieldset>

        <fieldset className="min-w-0 space-y-3">
          <legend className="label mb-2">
            Beschreibungen · {filledDescriptions} von {L.description.min}–{L.description.max}
          </legend>
          {descriptions.map((value, index) => (
            <Line key={index} label={`Beschreibung ${index + 1}`} name="descriptions[]" value={value} max={L.description.maxChars} onChange={setAt(descriptions, setDescriptions, index)} error={errorAt(descriptions, "descriptions", index)} multiline />
          ))}
          {fieldError("descriptions") && <p className="text-xs font-medium text-red">{fieldError("descriptions")}</p>}
          {descriptions.length < L.description.max && (
            <button type="button" className="btn btn-quiet btn-sm -ml-2" onClick={() => setDescriptions([...descriptions, ""])}>
              <Icon name="plus" size={12} /> Weitere Beschreibung schreiben
            </button>
          )}
        </fieldset>

        <div className="grid gap-3 sm:grid-cols-2">
          <Line label="Pfad 1" name="path1" value={path1} max={L.path.maxChars} onChange={setPath1} error={fieldError("path1")} placeholder="gartenbau" />
          <Line label="Pfad 2" name="path2" value={path2} max={L.path.maxChars} onChange={setPath2} error={fieldError("path2")} placeholder="angebot" />
        </div>
        <Line label="Zielseite" name="finalUrl" type="url" value={finalUrl} max={L.finalUrl.maxChars} onChange={setFinalUrl} error={fieldError("finalUrl")} placeholder="https://www.beispiel.example/leistung" />
        <div className="min-w-0">
          <label className="mb-1 block text-sm font-medium text-ink-soft" htmlFor="copy-label">
            Bezeichnung der Variante
          </label>
          <input id="copy-label" name="label" className="input" maxLength={60} defaultValue={copy?.label ?? ""} placeholder="wird sonst fortlaufend vergeben (Variante A, B …)" autoComplete="off" />
        </div>
      </div>

      <div className="min-w-0 lg:sticky lg:top-0 lg:self-start">
        <p className="label mb-2">Vorschau</p>
        <AdPreview copy={{ headlines, descriptions, path1, path2, finalUrl }} />
        <p className="mt-3 text-xs text-ink-mute">
          Grenzen von Google Ads: Titel {L.headline.maxChars}, Beschreibung {L.description.maxChars}, Pfad {L.path.maxChars} Zeichen. Zuletzt geprüft: {AD_LIMITS_CHECKED}.
        </p>
      </div>
    </div>
  );
}

export function CopyEditor({ action, ...props }: EditorProps & { action: FormActionFn }) {
  return (
    <ActionForm action={action} className="space-y-5">
      <Fields {...props} />
      <DialogActions>
        <SubmitButton>{props.copy ? "Text speichern" : "Variante anlegen"}</SubmitButton>
      </DialogActions>
    </ActionForm>
  );
}
