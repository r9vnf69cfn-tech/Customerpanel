"use client";

import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent } from "react";
import { Icon } from "@/components/ui/icons";
import { hasPosition, type CommentView } from "./state";

export interface SheetSize {
  w: number;
  h: number;
}

/**
 * Kennzeichen eines Kommentars – im Entwurf und in der Liste dasselbe Zeichen. Sichtbare
 * Kommentare sind rund und gezählt, interne eckig und mit Buchstaben; Erledigtes tritt zurück.
 */
export function Mark({ comment, active }: { comment: Pick<CommentView, "mark" | "internal" | "resolved">; active?: boolean }) {
  const shape = comment.internal ? "rounded-sm" : "rounded-full";
  const color = active ? "bg-cobalt text-white ring-cobalt-wash" : comment.resolved ? "bg-white text-ink-mute ring-line-strong" : "bg-ink text-white ring-white";
  return (
    <span className={`num inline-flex h-6 min-w-6 flex-none items-center justify-center px-1 text-xs font-semibold leading-none ring-2 ${shape} ${color}`} aria-hidden="true">
      {comment.mark}
    </span>
  );
}

interface SheetProps {
  src: string;
  alt: string;
  /** Kommentare der gezeigten Version (bei PDF: der gezeigten Seite). Nur solche mit Position werden markiert. */
  comments: CommentView[];
  activeId?: string | null;
  onSelect?: (id: string) => void;
  /** Noch nicht gespeicherte Markierung. */
  draft?: { x: number; y: number } | null;
  /** An diesem Entwurf dürfen Stellen markiert werden. */
  canMark?: boolean;
  /** Markieren ist ausdrücklich eingeschaltet (Touch und Tastatur). */
  armed?: boolean;
  onArmedChange?: (armed: boolean) => void;
  onMark?: (position: { x: number; y: number }) => void;
  /** Meldet die Originalgröße des Bildes, sobald sie bekannt ist. */
  onSize?: (size: SheetSize) => void;
  showPins?: boolean;
  /** Markierung, die in den sichtbaren Bereich geholt werden soll. */
  focus?: { id: string; nonce: number } | null;
  className?: string;
  style?: CSSProperties;
}

const clamp = (value: number) => Math.min(100, Math.max(0, Math.round(value * 100) / 100));

/**
 * Das Blatt auf dem Prüftisch: ein Bild (oder die Seite eines PDF) mit den Markierungen der
 * Kommentare. Positionen sind Prozentwerte – sie stimmen in jeder Größe.
 */
export function Sheet({ src, alt, comments, activeId, onSelect, draft, canMark, armed, onArmedChange, onMark, onSize, showPins = true, focus, className, style }: SheetProps) {
  const ref = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const [cursor, setCursor] = useState({ x: 50, y: 50 });
  const [failed, setFailed] = useState<string | null>(null);

  // Ein Bild aus dem Zwischenspeicher ist schon geladen, bevor React zuhört – die Größe dann nach dem Einhängen melden.
  useEffect(() => {
    const img = imgRef.current;
    if (img && img.complete && img.naturalWidth > 0) onSize?.({ w: img.naturalWidth, h: img.naturalHeight });
  }, [src, onSize]);

  useEffect(() => {
    if (armed) ref.current?.focus({ preventScroll: true });
  }, [armed]);

  useEffect(() => {
    if (!focus) return;
    const pin = ref.current?.querySelector<HTMLElement>(`[data-pin="${CSS.escape(focus.id)}"]`);
    pin?.scrollIntoView({ block: "center", inline: "center", behavior: "smooth" });
  }, [focus]);

  const place = (event: MouseEvent<HTMLDivElement>) => {
    if (!canMark || !onMark) return;
    // Mit der Maus genügt der Klick; auf dem Touchscreen erst nach „Stelle markieren“.
    if (!armed && !window.matchMedia("(hover: hover) and (pointer: fine)").matches) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;
    onMark({ x: clamp(((event.clientX - rect.left) / rect.width) * 100), y: clamp(((event.clientY - rect.top) / rect.height) * 100) });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!armed) return;
    const step = event.shiftKey ? 5 : 1;
    const moves: Record<string, [number, number]> = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
    const move = moves[event.key];
    if (move) {
      event.preventDefault();
      setCursor((c) => ({ x: clamp(c.x + move[0]), y: clamp(c.y + move[1]) }));
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      onMark?.(cursor);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onArmedChange?.(false);
    }
  };

  const pinned = showPins ? comments.filter((c) => hasPosition(c.anchor)) : [];

  return (
    <div
      ref={ref}
      className={`relative outline-none ${canMark ? (armed ? "cursor-crosshair" : "pointer-fine:cursor-crosshair") : ""} ${armed ? "ring-2 ring-cobalt ring-offset-2 ring-offset-well" : ""} ${className ?? ""}`}
      style={style}
      onClick={place}
      onKeyDown={onKeyDown}
      tabIndex={armed ? 0 : undefined}
      role={armed ? "group" : undefined}
      aria-label={armed ? "Stelle wählen: Pfeiltasten bewegen die Markierung, die Eingabetaste setzt sie, Escape bricht ab." : undefined}
    >
      {failed === src ? (
        <div className="flex min-h-40 flex-col items-center justify-center gap-2 border border-dashed border-line-strong bg-sheet px-4 py-8 text-center text-sm text-ink-mute">
          <Icon name="alert" size={18} />
          <p>Die Datei kann nicht angezeigt werden.</p>
        </div>
      ) : (
        // Private Datei aus einer geprüften Route – bewusst ohne Bildoptimierung.
        // eslint-disable-next-line @next/next/no-img-element
        <img
          ref={imgRef}
          src={src}
          alt={alt}
          draggable={false}
          className="block h-auto w-full select-none bg-white"
          onLoad={(event) => onSize?.({ w: event.currentTarget.naturalWidth, h: event.currentTarget.naturalHeight })}
          onError={() => setFailed(src)}
        />
      )}
      {pinned.map((comment) => {
        const active = comment.id === activeId;
        return (
          <button
            key={comment.id}
            type="button"
            data-pin={comment.id}
            className={`absolute -translate-x-1/2 -translate-y-1/2 rounded-full p-1 pointer-coarse:p-2 ${active ? "z-20" : "z-10"}`}
            style={{ left: `${comment.anchor!.x}%`, top: `${comment.anchor!.y}%` }}
            onClick={(event) => {
              event.stopPropagation();
              onSelect?.(comment.id);
            }}
            aria-pressed={active}
            aria-label={`Kommentar ${comment.mark} von ${comment.author}${comment.resolved ? " (erledigt)" : ""}: ${comment.body.slice(0, 120)}`}
            title={`${comment.author}: ${comment.body.slice(0, 160)}`}
          >
            <Mark comment={comment} active={active} />
          </button>
        );
      })}
      {draft && (
        <span className="pointer-events-none absolute z-30 -translate-x-1/2 -translate-y-1/2" style={{ left: `${draft.x}%`, top: `${draft.y}%` }} aria-hidden="true">
          <span className="flex h-7 w-7 items-center justify-center rounded-full border-2 border-cobalt bg-white text-cobalt ring-2 ring-white">
            <Icon name="plus" size={12} />
          </span>
        </span>
      )}
      {armed && (
        <span className="pointer-events-none absolute z-30 -translate-x-1/2 -translate-y-1/2" style={{ left: `${cursor.x}%`, top: `${cursor.y}%` }} aria-hidden="true">
          <span className="block h-7 w-7 rounded-full border-2 border-dashed border-cobalt bg-cobalt-wash/70" />
        </span>
      )}
    </div>
  );
}
