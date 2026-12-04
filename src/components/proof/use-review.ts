"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { AnchorView, CommentView } from "./state";

export interface Review {
  /** Hervorgehobener Kommentar – in der Liste und im Entwurf. */
  activeId: string | null;
  focus: { id: string; nonce: number } | null;
  seek: { time: number; nonce: number } | null;
  /** Ortsangabe des Kommentars, der gerade geschrieben wird. */
  draft: AnchorView | null;
  armed: boolean;
  /** PDF: gezeigte Seite. */
  page: number;
  /** Auswahl in der Kommentarliste: zeigt die Stelle im Entwurf (Seite, Zeitpunkt, Markierung). */
  show: (comment: CommentView) => void;
  /** Auswahl am Entwurf: hebt den Kommentar in der Liste hervor. */
  pick: (id: string) => void;
  /** Eine Stelle wurde markiert. */
  mark: (anchor: AnchorView) => void;
  setDraft: (anchor: AnchorView | null) => void;
  setArmed: (armed: boolean) => void;
  setPage: (page: number) => void;
}

/**
 * Zustand einer Prüfung: welcher Kommentar gewählt ist, welche Stelle gerade markiert wird und
 * was die Bühne zeigt. Bühne, Kommentarliste und Formular teilen ihn.
 */
export function useReview(comments: CommentView[]): Review {
  const [activeId, setActiveId] = useState<string | null>(null);
  const [focus, setFocus] = useState<Review["focus"]>(null);
  const [seek, setSeek] = useState<Review["seek"]>(null);
  const [draft, setDraft] = useState<AnchorView | null>(null);
  const [armed, setArmed] = useState(false);
  const [page, setPage] = useState(1);
  const counter = useRef(0);

  const show = useCallback((comment: CommentView) => {
    counter.current += 1;
    setActiveId(comment.id);
    if (comment.anchor?.page) setPage(comment.anchor.page);
    if (comment.anchor?.time !== undefined) setSeek({ time: comment.anchor.time, nonce: counter.current });
    setFocus({ id: comment.id, nonce: counter.current });
  }, []);

  const pick = useCallback((id: string) => {
    setActiveId(id);
    document.getElementById(`kommentar-${id}`)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, []);

  const mark = useCallback((anchor: AnchorView) => {
    setDraft(anchor);
    setArmed(false);
  }, []);

  // Verweis aus einer Benachrichtigung: …#kommentar-<id> öffnet den Kommentar und seine Stelle.
  const first = useRef(comments);
  useEffect(() => {
    const id = /^#kommentar-(.+)$/.exec(window.location.hash)?.[1];
    const comment = id ? first.current.find((c) => c.id === id) : undefined;
    if (!comment) return;
    const frame = window.requestAnimationFrame(() => {
      show(comment);
      document.getElementById(`kommentar-${comment.id}`)?.scrollIntoView({ block: "center" });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [show]);

  return { activeId, focus, seek, draft, armed, page, show, pick, mark, setDraft, setArmed, setPage };
}
