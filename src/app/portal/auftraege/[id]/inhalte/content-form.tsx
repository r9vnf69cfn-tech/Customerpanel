"use client";

import { useEffect, useRef, useState } from "react";
import { portalFileUrl } from "@/components/portal/file-link";
import { Uploader } from "@/components/portal/uploader";
import { Spinner } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { State } from "@/components/ui/page";
import { toast } from "@/components/ui/toast";
import type { Tone } from "@/lib/labels";
import { saveContentAction } from "./actions";

export interface ContentFieldView {
  key: string;
  label: string;
  type: "text" | "longtext" | "image";
  example: string | null;
  required: boolean;
  value: string;
  /** EMPTY, DRAFT, SUBMITTED, ACCEPTED oder REVISE. */
  status: string;
  feedback: string | null;
  file: { id: string; name: string } | null;
}

const PAGE_STATE: Record<string, { label: string; tone: Tone }> = {
  REQUESTED: { label: "Noch offen", tone: "warn" },
  PARTIAL: { label: "Begonnen", tone: "warn" },
  DELIVERED: { label: "Gesendet, wird geprüft", tone: "info" },
  REVISION: { label: "Bitte überarbeiten", tone: "warn" },
  COMPLETE: { label: "Vollständig", tone: "ok" },
};

const FIELD_NOTE: Record<string, string> = {
  DRAFT: "Zwischenstand – noch nicht gesendet",
  SUBMITTED: "Gesendet, wird geprüft",
  ACCEPTED: "Angenommen",
};

/**
 * Eine Unterseite zum Ausfüllen. Eingaben werden beim Verlassen eines Feldes als Zwischenstand
 * gespeichert; „Senden“ übergibt die Seite an die Agentur. Angenommene Felder sind nur lesbar.
 */
export function PageContentForm({ orderId, page, fields, points, mayAct, preview, agencyName, defaultOpen }: {
  orderId: string;
  page: { id: string; title: string; path: string; goal: string; depth: number; status: string };
  fields: ContentFieldView[];
  points: { missing: number; drafts: number; revise: number };
  mayAct: boolean;
  preview: boolean;
  agencyName: string;
  defaultOpen: boolean;
}) {
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const [values, setValues] = useState<Record<string, string>>(() => Object.fromEntries(fields.map((f) => [f.key, f.value])));
  const saved = useRef<Record<string, string>>(Object.fromEntries(fields.map((f) => [f.key, f.value])));
  const [savedAt, setSavedAt] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"auto" | "draft" | "submit" | null>(null);
  const [uploading, setUploading] = useState(false);
  // Speichervorgänge laufen nacheinander: Ein Tipp auf „Senden“ wartet auf das stille Speichern
  // des gerade verlassenen Feldes, statt verloren zu gehen.
  const chain = useRef<Promise<void>>(Promise.resolve());

  // Ein Verweis aus einer E-Mail („#seite-…“) öffnet die gemeinte Unterseite.
  useEffect(() => {
    if (window.location.hash === `#seite-${page.id}` && detailsRef.current) detailsRef.current.open = true;
  }, [page.id]);

  const val = (key: string) => values[key] ?? "";
  const editable = (f: ContentFieldView) => mayAct && f.status !== "ACCEPTED";
  const dirty = () => Object.fromEntries(fields.filter((f) => f.type !== "image" && editable(f) && val(f.key) !== saved.current[f.key]).map((f) => [f.key, val(f.key)]));

  const run = async (kind: "auto" | "draft" | "submit", files: Record<string, string> = {}) => {
    const changed = dirty();
    if (kind === "auto" && Object.keys(changed).length === 0) return;
    setError(null);
    setBusy(kind);
    try {
      const result = await saveContentAction({ orderId, pageId: page.id, values: changed, files, submit: kind === "submit" });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      for (const [key, value] of Object.entries(changed)) saved.current[key] = value;
      setSavedAt(new Date().toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" }));
      if (kind !== "auto" && result.message) toast.ok(result.message);
    } catch {
      setError("Keine Verbindung – Ihre Eingaben stehen noch im Formular. Bitte versuchen Sie es erneut.");
    } finally {
      setBusy(null);
    }
  };
  const send = (kind: "auto" | "draft" | "submit", files?: Record<string, string>) => {
    chain.current = chain.current.then(() => run(kind, files));
  };
  const autosave = () => send("auto");
  const pending = busy === "draft" || busy === "submit";

  const state = PAGE_STATE[page.status] ?? PAGE_STATE.REQUESTED;
  const filled = fields.filter((f) => f.status !== "EMPTY").length;
  const canSubmit = fields.some((f) => f.status === "DRAFT" || (editable(f) && f.type !== "image" && val(f.key).trim() !== "" && val(f.key) !== f.value));

  return (
    <details ref={detailsRef} id={`seite-${page.id}`} open={defaultOpen || undefined} className="group scroll-mt-4 border-b border-line data-[hash-target]:bg-cobalt-wash">
      <summary className="flex min-h-14 cursor-pointer list-none items-center gap-3 py-3 [&::-webkit-details-marker]:hidden">
        <Icon name="chevron-right" size={14} className="flex-none text-ink-mute transition-transform group-open:rotate-90" />
        <span className="min-w-0 flex-1" style={{ paddingLeft: `${Math.min(page.depth, 3) * 0.75}rem` }}>
          <span className="block text-md font-semibold [overflow-wrap:anywhere]">{page.title}</span>
          <span className="block text-sm text-ink-mute">
            {filled} von {fields.length} {fields.length === 1 ? "Feld" : "Feldern"}
            {points.revise > 0 ? ` · ${points.revise === 1 ? "eine Rückmeldung" : `${points.revise} Rückmeldungen`}` : ""}
          </span>
        </span>
        <State tone={state.tone} className="flex-none">{state.label}</State>
      </summary>

      <div className="pb-7 pl-[1.625rem]">
        {page.goal && <p className="mb-4 text-base text-ink-soft [overflow-wrap:anywhere]">Wozu die Seite dient: {page.goal}</p>}
        {fields.length === 0 && <p className="text-base text-ink-mute">Für diese Seite brauchen wir im Moment nichts von Ihnen.</p>}
        <div className="space-y-6">
          {fields.map((f) => {
            const id = `feld-${page.id}-${f.key}`;
            const hintId = `${id}-hinweis`;
            return (
              <div key={f.key} className="min-w-0">
                <label htmlFor={id} className="flex flex-wrap items-baseline gap-x-2 text-base font-medium text-ink">
                  <span className="[overflow-wrap:anywhere]">{f.label}</span>
                  <span className="text-sm font-normal text-ink-mute">{f.required ? "Pflicht" : "freiwillig"}</span>
                </label>
                {f.example && (
                  <p id={hintId} className="mt-0.5 text-sm text-ink-mute [overflow-wrap:anywhere]">
                    Beispiel: {f.example}
                  </p>
                )}
                {f.feedback && (
                  <p className="notice notice-warn mt-2 text-base [overflow-wrap:anywhere]">
                    <span className="font-medium">Rückmeldung von {agencyName}:</span> {f.feedback}
                  </p>
                )}
                <div className="mt-2">
                  {f.type === "image" ? (
                    <>
                      {f.file && (
                        <a href={portalFileUrl(f.file.id, preview)} target="_blank" rel="noopener" className="mb-2 flex min-h-11 items-center gap-2.5 rounded-md border border-line bg-white px-3 py-2 hover:border-ink-mute">
                          <Icon name="image" size={15} className="flex-none text-ink-mute" />
                          <span className="min-w-0 font-medium [overflow-wrap:anywhere]">{f.file.name}</span>
                        </a>
                      )}
                      {editable(f) && (
                        <Uploader
                          orderId={orderId}
                          category="MATERIAL"
                          inputId={id}
                          label={f.file ? "Anderes Bild hochladen" : "Bild hochladen"}
                          hint="JPG, PNG, WebP oder SVG."
                          multiple={false}
                          hideDone
                          describedBy={f.example ? hintId : undefined}
                          onChange={(s) => setUploading(s.busy)}
                          onUploaded={(file) => send("draft", { [f.key]: file.id })}
                        />
                      )}
                      {!f.file && !editable(f) && <p className="text-base text-ink-mute">Noch kein Bild.</p>}
                    </>
                  ) : !editable(f) ? (
                    <p id={id} className="whitespace-pre-wrap rounded-md border border-line bg-well px-3 py-2.5 text-base text-ink [overflow-wrap:anywhere]">{f.value || "–"}</p>
                  ) : f.type === "longtext" ? (
                    <textarea id={id} rows={6} maxLength={12000} className="input input-lg" value={val(f.key)} aria-describedby={f.example ? hintId : undefined} onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.value }))} onBlur={autosave} />
                  ) : (
                    <input id={id} type="text" maxLength={300} className="input input-lg" value={val(f.key)} aria-describedby={f.example ? hintId : undefined} onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.value }))} onBlur={autosave} />
                  )}
                </div>
                {FIELD_NOTE[f.status] && (
                  <p className={`mt-1 flex items-center gap-1.5 text-sm ${f.status === "ACCEPTED" ? "text-green" : "text-ink-mute"}`}>
                    {f.status === "ACCEPTED" && <Icon name="check" size={12} />}
                    {FIELD_NOTE[f.status]}
                  </p>
                )}
              </div>
            );
          })}
        </div>

        {mayAct && fields.some(editable) && (
          <div className="mt-7">
            {error && (
              <p role="alert" className="notice notice-bad mb-3 text-base">
                {error}
              </p>
            )}
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <button type="button" className="btn btn-primary btn-lg" disabled={pending || uploading || !canSubmit} onClick={() => send("submit")}>
                {busy === "submit" && <Spinner />}
                <span>Inhalte dieser Seite senden</span>
              </button>
              <button type="button" className="btn btn-secondary btn-lg" disabled={pending || uploading} onClick={() => send("draft")}>
                {busy === "draft" && <Spinner />}
                <span>Zwischenstand speichern</span>
              </button>
            </div>
            <p className="mt-2 text-sm text-ink-mute" aria-live="polite">
              {busy ? "Wird gespeichert …" : savedAt ? `Zuletzt gespeichert um ${savedAt} Uhr.` : "Ihre Eingaben werden beim Verlassen eines Feldes gespeichert. Erst mit „Senden“ erhalten wir sie."}
            </p>
          </div>
        )}
      </div>
    </details>
  );
}
