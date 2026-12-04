"use client";

import { useEffect, useId, useRef, useState, type ChangeEvent, type RefObject } from "react";
import type { FormActionFn } from "@/lib/action-types";
import { FileInput } from "@/components/ui/file-input";
import { ActionForm, SubmitButton, useFormState } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { VIEWPORTS, formatTime, hasPosition, parseTime, type AnchorView, type MediaView } from "./state";
import type { Review } from "./use-review";

interface ComposerProps {
  action: FormActionFn;
  /** Feste Angaben der Aktion: Auftrag, Entwurf oder Freigabe und die betrachtete Version. */
  fields: Record<string, string>;
  media: MediaView;
  review: Review;
  audience: "agency" | "client";
  /** Agentur: Der Kommentar darf für den Kunden sichtbar gemacht werden. */
  canPublish?: boolean;
  /** Auftrag, dem ein angehängter Screenshot zugeordnet wird. */
  orderId: string;
  /** „Stelle markieren“ – z. B. öffnet die große Ansicht. Ohne Angabe wird nur das Markieren eingeschaltet. */
  onPlace?: () => void;
  /** Zeigt „Abbrechen“ – für Formulare, die erst auf Wunsch aufklappen. */
  onCancel?: () => void;
  /** Nach dem Speichern. */
  onDone?: () => void;
  /** Setzt die Schreibmarke beim Aufklappen ins Textfeld. */
  autoFocus?: boolean;
  className?: string;
}

/**
 * Kommentar zur betrachteten Version schreiben. Die Ortsangabe kommt vom Prüftisch: eine
 * markierte Stelle, die Seite eines PDF oder ein Zeitpunkt im Video – dazu wahlweise
 * Ansichtsgröße, Adresse und ein Screenshot.
 */
export function CommentComposer({ action, fields, media, review, audience, canPublish, orderId, onPlace, onCancel, onDone, autoFocus, className }: ComposerProps) {
  const { draft, page, setDraft } = review;
  const textRef = useRef<HTMLTextAreaElement>(null);
  const [toPage, setToPage] = useState(true);
  const [typed, setTyped] = useState<{ text: string; time: number | undefined } | null>(null);
  const [round, setRound] = useState(0);
  const [more, setMore] = useState(media.kind === "URL");
  const client = audience === "client";
  const noun = client ? "Anmerkung" : "Kommentar";

  const position = hasPosition(draft) ? { x: draft.x, y: draft.y } : null;
  const pdfPages = media.kind === "PDF" && !!media.pages;
  const canPlace = (media.kind === "IMAGE" && !!media.src) || pdfPages;

  // Ortsangabe, die mit dem Kommentar gespeichert wird.
  const anchor: AnchorView = {};
  if (position) {
    anchor.x = position.x;
    anchor.y = position.y;
  }
  if (pdfPages && (position || toPage)) anchor.page = position ? (draft?.page ?? page) : page;
  const time = media.kind === "VIDEO" ? draft?.time : undefined;
  // Von Hand eingetippt gilt nur, solange der Prüftisch keinen anderen Zeitpunkt gesetzt hat.
  const typedNow = typed && typed.time === time ? typed : null;
  const timeText = typedNow ? typedNow.text : time !== undefined ? formatTime(time) : "";

  // Eine frisch gesetzte Markierung führt zum Textfeld.
  const marked = position ? `${position.x}:${position.y}` : time !== undefined && !typedNow ? `t${time}` : null;
  useEffect(() => {
    if (!marked) return;
    const frame = window.requestAnimationFrame(() => {
      textRef.current?.focus({ preventScroll: true });
      textRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [marked]);

  useEffect(() => {
    if (autoFocus) textRef.current?.focus({ preventScroll: true });
  }, [autoFocus]);

  const place = () => {
    if (onPlace) onPlace();
    else review.setArmed(!review.armed);
  };

  return (
    <ActionForm
      action={action}
      resetOnSuccess
      closeOnSuccess={false}
      onSuccess={() => {
        setDraft(null);
        setTyped(null);
        setRound((n) => n + 1);
        onDone?.();
      }}
      className={className}
    >
      {Object.entries(fields).map(([name, value]) => (
        <input key={name} type="hidden" name={name} value={value} />
      ))}
      {Object.keys(anchor).length > 0 && <input type="hidden" name="anchor" value={JSON.stringify(anchor)} />}
      <BodyField textRef={textRef} label={`${noun} zu Version ${media.versionNo}`} placeholder={client ? "Was sollen wir ändern oder beachten?" : "Was ist an dieser Version zu tun oder zu beachten?"} />

      <div className="mt-2 space-y-2 text-sm">
        {canPlace && (
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            {position ? (
              <>
                <span className="inline-flex items-center gap-1.5 text-cobalt">
                  <Icon name="pin" size={13} />
                  {pdfPages ? `Stelle auf Seite ${anchor.page} markiert` : "Stelle markiert"}
                </span>
                <button type="button" className="btn btn-quiet btn-sm" onClick={place}>
                  Neu setzen
                </button>
                <button type="button" className="btn btn-quiet btn-sm" onClick={() => setDraft(null)}>
                  Entfernen
                </button>
              </>
            ) : (
              <>
                <button type="button" className="btn btn-secondary btn-sm" onClick={place} aria-pressed={review.armed}>
                  <Icon name="pin" size={12} />
                  {review.armed ? "Markieren beenden" : "Stelle markieren"}
                </button>
                <span className="text-xs text-ink-mute pointer-coarse:hidden">oder direkt in den Entwurf klicken</span>
              </>
            )}
          </div>
        )}
        {pdfPages && !position && (
          <label className="flex items-center gap-2 text-ink-soft">
            <input type="checkbox" className="check" checked={toPage} onChange={(event) => setToPage(event.target.checked)} />
            <span>
              Bezieht sich auf Seite <span className="num">{page}</span>
            </span>
          </label>
        )}
        {media.kind === "PDF" && !media.pages && <SmallField name="page" label="Seite" inputMode="numeric" placeholder="z. B. 2" width="w-20" hint={media.pageCount ? `von ${media.pageCount}` : undefined} />}
        {media.kind === "VIDEO" && (
          <SmallField
            name="time"
            label="Zeitpunkt"
            placeholder="0:14"
            width="w-20"
            hint="Minuten:Sekunden"
            value={timeText}
            onChange={(value) => {
              const parsed = parseTime(value);
              const next = parsed === null ? undefined : parsed;
              setTyped({ text: value, time: next });
              setDraft(next === undefined ? null : { time: next });
            }}
          />
        )}

        <div>
          <button type="button" className="inline-flex items-center gap-1 text-ink-mute hover:text-ink" onClick={() => setMore((v) => !v)} aria-expanded={more}>
            <Icon name="chevron-right" size={12} className={`transition-transform ${more ? "rotate-90" : ""}`} />
            <span className="underline decoration-line-strong underline-offset-2">Ansichtsgröße, Adresse oder Screenshot angeben</span>
          </button>
          {/* Eingeklappt bleiben die Felder im Formular, damit Eingaben erhalten bleiben. */}
          <div className={`mt-2 grid gap-3 ${more ? "" : "hidden"}`}>
            <div className="grid gap-3 min-[420px]:grid-cols-[9rem_minmax(0,1fr)]">
              <SelectSmall name="viewport" label="Ansichtsgröße" defaultValue={media.kind === "URL" ? (media.viewport ?? "") : ""} />
              <SmallField name="url" label="Adresse der Seite" placeholder="https://…" inputMode="url" defaultValue={media.kind === "URL" ? (media.url ?? "") : ""} />
            </div>
            <FileInput key={round} name="screenshotFileId" label="Screenshot der Stelle" accept="image/png,image/jpeg,image/webp" orderId={orderId} category="SCREENSHOT" />
          </div>
        </div>

        {!client &&
          (canPublish ? (
            <label className="flex items-start gap-2 text-ink-soft">
              <input type="checkbox" name="visible" className="check mt-0.5" />
              <span>
                Für den Kunden sichtbar
                <span className="block text-xs text-ink-mute">Ohne Haken bleibt der Kommentar intern.</span>
              </span>
            </label>
          ) : (
            <p className="flex items-center gap-1.5 text-xs text-ink-mute">
              <Icon name="lock" size={12} />
              Ihr Kommentar bleibt intern.
            </p>
          ))}
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <SubmitButton className={client ? "btn btn-secondary" : "btn btn-primary"} pendingLabel="Wird gespeichert …">
          {client ? "Anmerkung senden" : "Kommentar speichern"}
        </SubmitButton>
        {onCancel && (
          <button type="button" className="btn btn-quiet" onClick={onCancel}>
            Abbrechen
          </button>
        )}
        {client && <span className="text-xs text-ink-mute">Die Agentur wird benachrichtigt.</span>}
      </div>
    </ActionForm>
  );
}

function BodyField({ textRef, label, placeholder }: { textRef: RefObject<HTMLTextAreaElement | null>; label: string; placeholder: string }) {
  const id = useId();
  const { fieldError } = useFormState();
  const error = fieldError("body");
  return (
    <div className="min-w-0">
      <label htmlFor={id} className="mb-1 block text-sm font-medium text-ink-soft">
        {label}
      </label>
      <textarea ref={textRef} id={id} name="body" rows={3} maxLength={4000} required aria-required className="input" placeholder={placeholder} aria-invalid={error ? true : undefined} aria-describedby={error ? `${id}-error` : undefined} />
      {error && (
        <p id={`${id}-error`} className="mt-1 text-xs font-medium text-red">
          {error}
        </p>
      )}
    </div>
  );
}

function SmallField({ name, label, hint, width, value, onChange, ...input }: { name: string; label: string; hint?: string; width?: string; value?: string; onChange?: (value: string) => void; placeholder?: string; inputMode?: "numeric" | "url" | "text"; defaultValue?: string }) {
  const id = useId();
  const { fieldError } = useFormState();
  const error = fieldError(name);
  const controlled = value !== undefined ? { value, onChange: (event: ChangeEvent<HTMLInputElement>) => onChange?.(event.target.value) } : {};
  return (
    <div className="min-w-0">
      <label htmlFor={id} className="mb-1 block text-xs font-medium text-ink-soft">
        {label}
      </label>
      <div className="flex items-center gap-2">
        <input id={id} name={name} {...input} {...controlled} className={`input input-sm ${width ?? ""} ${width ? "num" : ""}`} aria-invalid={error ? true : undefined} aria-describedby={error ? `${id}-error` : hint ? `${id}-hint` : undefined} autoComplete="off" />
        {hint && !error && (
          <span id={`${id}-hint`} className="text-xs text-ink-mute">
            {hint}
          </span>
        )}
      </div>
      {error && (
        <p id={`${id}-error`} className="mt-1 text-xs font-medium text-red">
          {error}
        </p>
      )}
    </div>
  );
}

function SelectSmall({ name, label, defaultValue }: { name: string; label: string; defaultValue: string }) {
  const id = useId();
  return (
    <div className="min-w-0">
      <label htmlFor={id} className="mb-1 block text-xs font-medium text-ink-soft">
        {label}
      </label>
      <select id={id} name={name} defaultValue={VIEWPORTS.includes(defaultValue as (typeof VIEWPORTS)[number]) ? defaultValue : ""} className="input input-sm">
        <option value="">Keine Angabe</option>
        {VIEWPORTS.map((v) => (
          <option key={v} value={v}>
            {v}
          </option>
        ))}
      </select>
    </div>
  );
}
