"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Icon } from "@/components/ui/icons";
import { Mark, Sheet, type SheetSize } from "./sheet";
import { formatTime, hasPosition, type AnchorView, type CommentView, type MediaView } from "./state";

type Zoom = "fit" | "width" | number;

const STEPS = [0.25, 0.5, 0.75, 1, 1.5, 2, 3];

export interface StageProps {
  media: MediaView;
  /** Kommentare der gezeigten Version. */
  comments: CommentView[];
  activeId?: string | null;
  onSelect?: (id: string) => void;
  /** Kommentar, dessen Stelle in den sichtbaren Bereich geholt werden soll. */
  focus?: { id: string; nonce: number } | null;
  /** An diesem Entwurf dürfen Stellen markiert werden. */
  canMark?: boolean;
  armed?: boolean;
  onArmedChange?: (armed: boolean) => void;
  /** Noch nicht gespeicherte Ortsangabe des Kommentars, der gerade geschrieben wird. */
  draft?: AnchorView | null;
  onMark?: (anchor: AnchorView) => void;
  /** Füllt den vorgegebenen Rahmen und rollt selbst; sonst wächst die Bühne mit dem Entwurf. */
  fill?: boolean;
  /** PDF: gezeigte Seite. */
  page?: number;
  onPage?: (page: number) => void;
  /** Video: Sprung zu einem Zeitpunkt. */
  seek?: { time: number; nonce: number } | null;
  /** Nur ohne `fill`: öffnet die große Ansicht. */
  onExpand?: () => void;
  /** Zusätzliche Bedienelemente rechts in der Werkzeugzeile. */
  tools?: ReactNode;
  /** Werkzeugzeile auch ohne Inhalt zeigen – hält zwei Bühnen nebeneinander auf gleicher Höhe. */
  bar?: boolean;
}

/**
 * Die Bühne des Prüftischs: zeigt eine Version je nach Art – Bild mit Markierungen, PDF
 * seitenweise, Video mit Zeitpunkten, Anzeigentext oder Vorschau-Adresse. In der
 * Agenturoberfläche und im Kundenportal derselbe Baustein.
 */
export function ProofStage(props: StageProps) {
  const { media } = props;
  // Ein Bild hat keine Seiten – die Seitenzahl des Prüftischs gilt nur für PDF.
  if (media.kind === "IMAGE" && media.src) return <PaperStage {...props} page={undefined} src={media.src} pager={null} />;
  if (media.kind === "PDF") return <PdfStage {...props} />;
  if (media.kind === "VIDEO" && media.src) return <VideoStage {...props} src={media.src} />;
  if (media.kind === "TEXT" && media.text) return <Plain fill={props.fill}>{<AdText media={media} />}</Plain>;
  if (media.url) return <Plain fill={props.fill}>{<UrlCard media={media} />}</Plain>;
  return (
    <Plain fill={props.fill}>
      <div className="mx-auto flex max-w-md flex-col items-center gap-2 py-10 text-center text-sm text-ink-mute">
        <Icon name="file" size={20} />
        <p>Zu dieser Version liegt keine Datei vor.</p>
      </div>
    </Plain>
  );
}

function Plain({ fill, children }: { fill?: boolean; children: ReactNode }) {
  return <div className={`bg-well ${fill ? "scrollbar-thin h-full overflow-auto p-6" : "px-4 py-6"}`}>{children}</div>;
}

// ── Bild und PDF-Seite ──────────────────────────────────────────────────────

function PaperStage({ media, src, comments, activeId, onSelect, focus, canMark, armed, onArmedChange, draft, onMark, fill, onExpand, tools, bar, pager, page }: StageProps & { src: string; pager: ReactNode }) {
  const boxRef = useRef<HTMLDivElement>(null);
  const [natural, setNatural] = useState<SheetSize | null>(null);
  const [box, setBox] = useState<SheetSize | null>(null);
  const [zoom, setZoom] = useState<Zoom | null>(null);
  const [pins, setPins] = useState(true);

  const onSize = useCallback((size: SheetSize) => setNatural((prev) => (prev && prev.w === size.w && prev.h === size.h ? prev : size)), []);

  useEffect(() => {
    const el = boxRef.current;
    if (!el || !fill) return;
    const observer = new ResizeObserver(() => {
      const next = { w: el.clientWidth, h: el.clientHeight };
      if (next.w > 0 && next.h > 0) setBox((prev) => (prev && prev.w === next.w && prev.h === next.h ? prev : next));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [fill]);

  // Hohe Entwürfe (ganze Seiten) füllen die Breite und rollen; Motive passen ganz ins Feld.
  const mode: Zoom = zoom ?? (natural && natural.h / natural.w > 1.35 ? "width" : "fit");
  let width: number | null = null;
  if (fill && natural && box) {
    const pad = box.w < 640 ? 12 : 24;
    const availW = Math.max(120, box.w - 2 * pad);
    const availH = Math.max(120, box.h - 2 * pad);
    width = mode === "width" ? Math.min(natural.w, availW) : mode === "fit" ? Math.min(natural.w, availW, (availH * natural.w) / natural.h) : natural.w * mode;
  }
  const percent = width && natural ? Math.round((width / natural.w) * 100) : null;
  const step = (direction: 1 | -1) => {
    if (!width || !natural) return;
    const current = width / natural.w;
    const next = direction === 1 ? STEPS.find((s) => s > current + 0.01) : [...STEPS].reverse().find((s) => s < current - 0.01);
    if (next) setZoom(next);
  };

  const position = hasPosition(draft) && (draft.page ?? null) === (page ?? null) ? { x: draft.x, y: draft.y } : null;
  const mark = (pos: { x: number; y: number }) => onMark?.(page ? { ...pos, page } : pos);
  const shown = page ? comments.filter((c) => c.anchor?.page === page) : comments;
  const sheet = (style: { width: number | string; maxWidth?: number | string }) => (
    <Sheet
      src={src}
      alt={page ? `${media.title}, Version ${media.versionNo}, Seite ${page}` : `${media.title}, Version ${media.versionNo}`}
      comments={shown}
      activeId={activeId}
      onSelect={onSelect}
      draft={position}
      canMark={canMark}
      armed={armed}
      onArmedChange={onArmedChange}
      onMark={mark}
      onSize={onSize}
      showPins={pins}
      focus={focus}
      className="m-auto flex-none shadow-raise"
      style={style}
    />
  );
  const hint = armed && (
    <p className="pointer-events-none sticky left-0 top-2 z-40 mx-auto mb-2 w-fit max-w-[calc(100%-1rem)] rounded-sm bg-ink px-3 py-1.5 text-center text-sm text-paper" role="status">
      Tippen oder klicken Sie auf die Stelle, die Sie meinen.
    </p>
  );
  const pinCount = shown.filter((c) => hasPosition(c.anchor)).length;
  const pinToggle = pinCount > 0 && (
    <button type="button" className="btn btn-quiet btn-sm" onClick={() => setPins((v) => !v)} aria-pressed={pins}>
      <Icon name={pins ? "eye" : "eye-off"} size={13} />
      <span>Markierungen</span>
    </button>
  );

  if (!fill) {
    // Motive bleiben ganz im Blick (höchstens etwa Bildschirmhöhe); hohe Entwürfe wie ganze Seiten nutzen die volle Breite und rollen mit der Seite.
    const ratio = natural ? natural.h / natural.w : null;
    const cap = natural && ratio !== null ? (ratio <= 1.35 ? `min(${natural.w}px, calc(78dvh / ${ratio.toFixed(4)}))` : natural.w) : undefined;
    return (
      <div className="bg-well">
        {(bar || pager || pinToggle || onExpand) && (
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-line bg-sheet px-3 py-1.5 text-sm">
            {pager}
            <span className="ml-auto flex min-h-7 items-center gap-1">
              {pinToggle || (bar && <span className="px-2 text-ink-mute">Keine Markierungen</span>)}
              {onExpand && (
                <button type="button" className="btn btn-secondary btn-sm" onClick={onExpand}>
                  <Icon name="search" size={12} />
                  Vergrößern
                </button>
              )}
            </span>
          </div>
        )}
        <div className="relative flex">
          {hint && <div className="absolute inset-x-0 top-0 z-40">{hint}</div>}
          {sheet({ width: "100%", maxWidth: cap })}
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex flex-none flex-wrap items-center gap-x-3 gap-y-1 border-b border-line bg-sheet px-3 py-1.5 text-sm">
        <div className="flex items-center gap-0.5" role="group" aria-label="Größe der Ansicht">
          <button type="button" className={`btn btn-sm ${mode === "fit" ? "bg-well text-ink" : "btn-quiet"}`} aria-pressed={mode === "fit"} onClick={() => setZoom("fit")}>
            Einpassen
          </button>
          <button type="button" className={`btn btn-sm ${mode === "width" ? "bg-well text-ink" : "btn-quiet"}`} aria-pressed={mode === "width"} onClick={() => setZoom("width")}>
            Breite
          </button>
          <button type="button" className={`btn btn-sm ${mode === 1 ? "bg-well text-ink" : "btn-quiet"}`} aria-pressed={mode === 1} onClick={() => setZoom(1)}>
            100 %
          </button>
          <button type="button" className="btn btn-quiet btn-icon btn-sm ml-1 text-md" onClick={() => step(-1)} aria-label="Verkleinern">
            −
          </button>
          <span className="num w-11 text-center text-xs text-ink-mute" aria-live="off">
            {percent !== null ? `${percent} %` : "–"}
          </span>
          <button type="button" className="btn btn-quiet btn-icon btn-sm text-md" onClick={() => step(1)} aria-label="Vergrößern">
            +
          </button>
        </div>
        {pager}
        <div className="ml-auto flex items-center gap-1">
          {pinToggle}
          {tools}
        </div>
      </div>
      <div ref={boxRef} className="scrollbar-thin relative min-h-0 flex-1 overflow-auto overscroll-contain bg-well">
        {hint}
        <div className="flex min-h-full w-max min-w-full p-3 sm:p-6">{sheet({ width: width ?? "100%" })}</div>
      </div>
    </div>
  );
}

function PdfStage(props: StageProps) {
  const { media, page = 1, onPage, comments, fill } = props;
  if (!media.pages) {
    // Ohne Seitenbilder bleibt das PDF ehrlich eine Datei zum Herunterladen; Kommentare beziehen sich auf eine Seitenzahl.
    return (
      <Plain fill={fill}>
        <div className="mx-auto max-w-md rounded-md border border-line bg-sheet p-5 text-center">
          <Icon name="file" size={22} className="mx-auto text-ink-mute" />
          <p className="mt-2 font-medium text-ink [overflow-wrap:anywhere]">{media.fileName ?? "PDF-Datei"}</p>
          <p className="mt-1 text-sm text-ink-mute">
            Für dieses PDF kann hier keine Seitenvorschau erzeugt werden. Bitte öffnen Sie die Datei und nennen Sie im Kommentar die Seite.
            {media.pageCount ? ` Die Datei hat ${media.pageCount} Seiten.` : ""}
          </p>
          {media.download && (
            <a href={media.download} className="btn btn-secondary mt-3">
              <Icon name="download" size={14} />
              PDF herunterladen{media.sizeLabel ? ` (${media.sizeLabel})` : ""}
            </a>
          )}
        </div>
      </Plain>
    );
  }
  const count = media.pages.count;
  const current = Math.min(Math.max(1, page), count);
  const perPage = new Map<number, number>();
  for (const c of comments) if (c.anchor?.page) perPage.set(c.anchor.page, (perPage.get(c.anchor.page) ?? 0) + 1);
  const pager = (
    <div className="flex items-center gap-1" role="group" aria-label="Seiten des PDF">
      <button type="button" className="btn btn-quiet btn-icon btn-sm" onClick={() => onPage?.(current - 1)} disabled={current <= 1} aria-label="Vorherige Seite">
        <Icon name="chevron-left" size={12} />
      </button>
      <label className="flex items-center gap-1.5">
        <span className="sr-only">Seite</span>
        <select className="input input-sm num w-auto" value={current} onChange={(event) => onPage?.(Number(event.target.value))}>
          {Array.from({ length: count }, (_, i) => i + 1).map((n) => (
            <option key={n} value={n}>
              Seite {n} von {count}
              {perPage.get(n) ? ` · ${perPage.get(n)} ${perPage.get(n) === 1 ? "Kommentar" : "Kommentare"}` : ""}
            </option>
          ))}
        </select>
      </label>
      <button type="button" className="btn btn-quiet btn-icon btn-sm" onClick={() => onPage?.(current + 1)} disabled={current >= count} aria-label="Nächste Seite">
        <Icon name="chevron-right" size={12} />
      </button>
    </div>
  );
  return <PaperStage {...props} src={`${media.pages.base}${current}`} page={current} pager={pager} />;
}

// ── Video ───────────────────────────────────────────────────────────────────

function VideoStage({ media, src, comments, activeId, onSelect, canMark, onMark, draft, seek, fill, tools }: StageProps & { src: string }) {
  const ref = useRef<HTMLVideoElement>(null);
  const [duration, setDuration] = useState<number | null>(null);
  const [time, setTime] = useState(0);
  const [failed, setFailed] = useState(false);

  // Das Video lädt oft schon, bevor React zuhört – Dauer und Ladefehler deshalb nach dem Einhängen einmal lesen.
  useEffect(() => {
    const video = ref.current;
    if (!video) return;
    const frame = window.requestAnimationFrame(() => {
      if (video.error) setFailed(true);
      else if (video.readyState >= 1 && Number.isFinite(video.duration)) setDuration(video.duration);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [src]);

  useEffect(() => {
    const video = ref.current;
    if (!seek || !video) return;
    video.pause();
    video.currentTime = seek.time;
  }, [seek]);

  const timed = comments.filter((c) => c.anchor?.time !== undefined);
  const jump = (id: string, seconds: number) => {
    const video = ref.current;
    if (video) {
      video.pause();
      video.currentTime = seconds;
    }
    onSelect?.(id);
  };
  const pick = () => {
    const video = ref.current;
    if (!video) return;
    video.pause();
    onMark?.({ time: Math.round(video.currentTime * 10) / 10 });
  };

  return (
    <div className={`flex flex-col bg-well ${fill ? "h-full min-h-0" : ""}`}>
      <div className={`flex min-h-0 items-center justify-center ${fill ? "flex-1 p-3 sm:p-6" : "p-0"}`}>
        {failed ? (
          <div className="mx-auto my-8 max-w-md rounded-md border border-line bg-sheet p-5 text-center">
            <Icon name="video" size={22} className="mx-auto text-ink-mute" />
            <p className="mt-2 font-medium text-ink">Dieses Video lässt sich hier nicht abspielen.</p>
            <p className="mt-1 text-sm text-ink-mute">Ihr Browser unterstützt das Format nicht. Laden Sie die Datei herunter und nennen Sie im Kommentar den Zeitpunkt.</p>
            {media.download && (
              <a href={media.download} className="btn btn-secondary mt-3">
                <Icon name="download" size={14} />
                Video herunterladen{media.sizeLabel ? ` (${media.sizeLabel})` : ""}
              </a>
            )}
          </div>
        ) : (
          <video
            ref={ref}
            src={src}
            controls
            playsInline
            preload="metadata"
            className={`bg-black ${fill ? "max-h-full max-w-full" : "max-h-[72dvh] w-full"}`}
            onLoadedMetadata={(event) => setDuration(Number.isFinite(event.currentTarget.duration) ? event.currentTarget.duration : null)}
            onDurationChange={(event) => setDuration(Number.isFinite(event.currentTarget.duration) ? event.currentTarget.duration : null)}
            onTimeUpdate={(event) => setTime(event.currentTarget.currentTime)}
            onError={() => setFailed(true)}
            aria-label={`${media.title}, Version ${media.versionNo}`}
          />
        )}
      </div>
      {!failed && (
        <div className="flex-none border-t border-line bg-sheet px-3 py-2">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <span className="num text-sm text-ink-soft">
              {formatTime(time)}
              {duration !== null ? <span className="text-ink-mute"> / {formatTime(duration)}</span> : null}
            </span>
            {canMark && (
              <button type="button" className="btn btn-secondary btn-sm" onClick={pick}>
                <Icon name="message" size={12} />
                Kommentar bei {formatTime(time)}
              </button>
            )}
            {draft?.time !== undefined && <span className="text-sm text-cobalt">Kommentar wird bei {formatTime(draft.time)} verankert.</span>}
            {tools && <span className="ml-auto flex items-center gap-1">{tools}</span>}
          </div>
          {duration !== null && duration > 0 && timed.length > 0 && (
            <div className="relative mx-3 mt-2 h-8" aria-label="Kommentare auf der Zeitachse" role="group">
              <div className="absolute inset-x-0 top-1/2 h-px bg-line-strong" />
              <div className="absolute top-1/2 h-3 w-px -translate-y-1/2 bg-cobalt" style={{ left: `${Math.min(100, (time / duration) * 100)}%` }} aria-hidden="true" />
              {timed.map((comment) => (
                <button
                  key={comment.id}
                  type="button"
                  className="absolute top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full p-0.5"
                  style={{ left: `${Math.min(100, (comment.anchor!.time! / duration) * 100)}%` }}
                  onClick={() => jump(comment.id, comment.anchor!.time!)}
                  aria-pressed={comment.id === activeId}
                  aria-label={`Kommentar ${comment.mark} bei ${formatTime(comment.anchor!.time!)} von ${comment.author}: ${comment.body.slice(0, 120)}`}
                  title={`${formatTime(comment.anchor!.time!)} · ${comment.author}: ${comment.body.slice(0, 140)}`}
                >
                  <Mark comment={comment} active={comment.id === activeId} />
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ── Anzeigentext und Vorschau-Adresse ───────────────────────────────────────

function displayUrl(text: NonNullable<MediaView["text"]>): string {
  let host = text.finalUrl;
  try {
    host = new URL(text.finalUrl).host;
  } catch {
    /* keine vollständige Adresse */
  }
  return [host, text.path1, text.path2].filter(Boolean).join(" › ");
}

function AdText({ media }: { media: MediaView }) {
  const text = media.text!;
  return (
    <div className="mx-auto w-full max-w-xl">
      <div className="rounded-md border border-line bg-white px-4 py-3.5">
        <p className="label">Vorschau der Anzeige</p>
        {(text.finalUrl || text.path1) && <p className="mt-2 text-sm text-ink-mute [overflow-wrap:anywhere]">{displayUrl(text)}</p>}
        <p className="mt-0.5 text-lg text-cobalt [overflow-wrap:anywhere]">{text.headlines.slice(0, 3).join(" | ")}</p>
        <p className="mt-1 text-base text-ink-soft [overflow-wrap:anywhere]">{text.descriptions.slice(0, 2).join(" ")}</p>
      </div>
      <dl className="mt-5 grid gap-5 sm:grid-cols-2">
        <div className="min-w-0">
          <dt className="label">Anzeigentitel</dt>
          <dd className="mt-1.5">
            <ol className="divide-y divide-line border-y border-line">
              {text.headlines.map((line, index) => (
                <li key={index} className="flex items-baseline justify-between gap-3 py-1.5 text-base">
                  <span className="min-w-0 [overflow-wrap:anywhere]">{line}</span>
                  <span className="num flex-none text-xs text-ink-mute">{line.length} Zeichen</span>
                </li>
              ))}
            </ol>
          </dd>
        </div>
        <div className="min-w-0">
          <dt className="label">Beschreibungen</dt>
          <dd className="mt-1.5">
            <ol className="divide-y divide-line border-y border-line">
              {text.descriptions.map((line, index) => (
                <li key={index} className="flex items-baseline justify-between gap-3 py-1.5 text-base">
                  <span className="min-w-0 [overflow-wrap:anywhere]">{line}</span>
                  <span className="num flex-none text-xs text-ink-mute">{line.length} Zeichen</span>
                </li>
              ))}
            </ol>
          </dd>
        </div>
        {text.finalUrl && (
          <div className="min-w-0 sm:col-span-2">
            <dt className="label">Zielseite</dt>
            <dd className="mt-1 text-base text-ink [overflow-wrap:anywhere]">{text.finalUrl}</dd>
          </div>
        )}
      </dl>
    </div>
  );
}

function UrlCard({ media }: { media: MediaView }) {
  return (
    <div className="mx-auto max-w-lg rounded-md border border-line bg-sheet p-5">
      <p className="label">Vorschau-Adresse{media.viewport ? ` · ${media.viewport}` : ""}</p>
      <p className="mt-1.5 text-md font-medium text-ink [overflow-wrap:anywhere]">{media.url}</p>
      <p className="mt-2 text-sm text-ink-mute">Die Vorschau öffnet sich in einem neuen Fenster. Kommentare schreiben Sie hier – am besten mit Ansichtsgröße und, wenn möglich, einem Screenshot der Stelle.</p>
      <a href={media.url ?? "#"} target="_blank" rel="noopener noreferrer" className="btn btn-secondary mt-3">
        <Icon name="arrow-up-right" size={13} />
        Vorschau öffnen
      </a>
    </div>
  );
}
