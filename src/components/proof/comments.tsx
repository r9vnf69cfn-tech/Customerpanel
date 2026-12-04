"use client";

import type { ReactNode } from "react";
import { Icon } from "@/components/ui/icons";
import { Mark } from "./sheet";
import { anchorText, type CommentView } from "./state";

interface CommentListProps {
  comments: CommentView[];
  activeId?: string | null;
  /** Zeigt die Stelle des Kommentars im Entwurf. */
  onShow?: (comment: CommentView) => void;
  /** Für wen die Liste formuliert ist. */
  audience: "agency" | "client";
  /** Schaltflächen unter einem Kommentar (erledigen, in Aufgabe umwandeln …). */
  actions?: (comment: CommentView) => ReactNode;
  /** Auswahl einzelner Kommentare, z. B. zum Bündeln in eine Korrekturrunde. */
  selection?: { ids: string[]; toggle: (id: string) => void; eligible: (comment: CommentView) => boolean };
  className?: string;
}

function roleOf(comment: CommentView, audience: "agency" | "client"): string | null {
  if (audience === "client") return comment.fromClient ? null : "Agentur";
  return comment.fromClient ? "Kunde" : null;
}

/**
 * Kommentare einer Version. Jeder Kommentar trägt dasselbe Kennzeichen wie seine Markierung im
 * Entwurf; ein Klick darauf zeigt die Stelle.
 */
export function CommentList({ comments, activeId, onShow, audience, actions, selection, className }: CommentListProps) {
  return (
    <ol className={`divide-y divide-line ${className ?? ""}`}>
      {comments.map((comment) => {
        const active = comment.id === activeId;
        const place = anchorText(comment.anchor);
        const role = roleOf(comment, audience);
        const author = audience === "client" && comment.own ? "Sie" : comment.author;
        const selectable = selection?.eligible(comment) ?? false;
        return (
          <li key={comment.id} id={`kommentar-${comment.id}`} className={`scroll-mt-4 px-4 py-3 ${active ? "bg-cobalt-wash/60" : ""}`}>
            <div className="flex items-start gap-2.5">
              {selection && (
                <span className="mt-1 flex w-4 flex-none justify-center">
                  {selectable && <input type="checkbox" className="check" checked={selection.ids.includes(comment.id)} onChange={() => selection.toggle(comment.id)} aria-label={`Kommentar ${comment.mark} für die Korrekturrunde auswählen`} />}
                </span>
              )}
              {onShow ? (
                <button type="button" className="mt-px flex-none rounded-full" onClick={() => onShow(comment)} aria-label={`Kommentar ${comment.mark}${place ? ` ${place}` : ""} im Entwurf zeigen`} aria-pressed={active}>
                  <Mark comment={comment} active={active} />
                </button>
              ) : (
                <span className="mt-px flex-none">
                  <Mark comment={comment} />
                </span>
              )}
              <div className="min-w-0 flex-1">
                <p className="flex flex-wrap items-baseline gap-x-2 text-sm">
                  <span className="font-semibold text-ink [overflow-wrap:anywhere]">{author}</span>
                  {role && <span className="text-ink-mute">{role}</span>}
                  <span className="num text-ink-mute">{comment.at}</span>
                </p>
                {(place || comment.anchor?.url) && (
                  <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-ink-mute">
                    {place && (
                      <span className="inline-flex items-center gap-1">
                        <Icon name="pin" size={11} />
                        {place}
                      </span>
                    )}
                    {comment.anchor?.url && (
                      <a href={comment.anchor.url} target="_blank" rel="noopener noreferrer" className="link min-w-0 [overflow-wrap:anywhere]">
                        {comment.anchor.url}
                      </a>
                    )}
                  </p>
                )}
                <p className={`prose-plain mt-1 text-base ${comment.resolved ? "text-ink-mute" : "text-ink"}`}>{comment.body}</p>
                {comment.screenshot && (
                  <a href={comment.screenshot.href} target="_blank" rel="noopener" className="mt-1.5 inline-flex max-w-full items-center gap-1.5 text-sm text-ink-soft hover:text-ink">
                    <Icon name="image" size={13} className="flex-none text-ink-mute" />
                    <span className="min-w-0 truncate underline decoration-line-strong underline-offset-2">Screenshot: {comment.screenshot.name}</span>
                  </a>
                )}
                {(comment.internal || comment.resolved || comment.round !== null || comment.task) && (
                  <p className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-ink-mute">
                    {comment.internal && (
                      <span className="inline-flex items-center gap-1">
                        <Icon name="lock" size={11} />
                        Nur intern
                      </span>
                    )}
                    {comment.resolved && (
                      <span className="inline-flex items-center gap-1 text-green">
                        <Icon name="check" size={11} />
                        Erledigt
                      </span>
                    )}
                    {comment.round !== null && <span>Korrekturrunde {comment.round}</span>}
                    {comment.task && (
                      <a href={comment.task.href} className="link">
                        {comment.task.done ? "Aufgabe erledigt" : "Aufgabe angelegt"}
                      </a>
                    )}
                  </p>
                )}
                {actions?.(comment)}
              </div>
            </div>
          </li>
        );
      })}
    </ol>
  );
}
