"use client";

import { useState, type ReactNode } from "react";
import { CommentList } from "./comments";
import { ProofStage } from "./stage";
import type { CommentView, MediaView } from "./state";
import { useReview, type Review } from "./use-review";

export interface CompareSide {
  media: MediaView;
  comments: CommentView[];
  /** Zeile über dem Entwurf: Zustand, Datum, wer hochgeladen hat. */
  heading: ReactNode;
}

/**
 * Zwei Versionen eines Entwurfs nebeneinander – jede mit ihren eigenen Kommentaren. Auf schmalen
 * Displays wird zwischen beiden umgeschaltet, damit jede die volle Breite behält. Ein PDF blättert
 * in beiden Versionen gemeinsam.
 */
export function ProofCompare({ a, b, audience }: { a: CompareSide; b: CompareSide; audience: "agency" | "client" }) {
  const reviewA = useReview(a.comments);
  const reviewB = useReview(b.comments);
  const [shown, setShown] = useState<"a" | "b">("b");

  const sides = [
    { key: "a" as const, side: a, review: reviewA, other: reviewB },
    { key: "b" as const, side: b, review: reviewB, other: reviewA },
  ];

  return (
    <div>
      <div className="mb-3 flex gap-1 lg:hidden" role="group" aria-label="Gezeigte Version">
        {sides.map(({ key, side }) => (
          <button key={key} type="button" className={`btn flex-1 ${shown === key ? "btn-primary" : "btn-secondary"}`} aria-pressed={shown === key} onClick={() => setShown(key)}>
            Version {side.media.versionNo}
          </button>
        ))}
      </div>
      <div className="grid gap-x-5 gap-y-8 lg:grid-cols-2">
        {sides.map(({ key, side, review, other }) => (
          <Column key={key} side={side} review={review} other={other} audience={audience} hidden={shown !== key} />
        ))}
      </div>
    </div>
  );
}

function Column({ side, review, other, audience, hidden }: { side: CompareSide; review: Review; other: Review; audience: "agency" | "client"; hidden: boolean }) {
  const { media, comments } = side;
  // Beide Seiten zeigen dieselbe Seite des PDF.
  const setPage = (page: number) => {
    review.setPage(page);
    other.setPage(page);
  };
  const show = (comment: CommentView) => {
    review.show(comment);
    if (comment.anchor?.page) other.setPage(comment.anchor.page);
  };
  return (
    <section className={`min-w-0 ${hidden ? "hidden lg:block" : ""}`} aria-label={`Version ${media.versionNo}`}>
      <header className="mb-2 flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
        <h3 className="text-md">Version {media.versionNo}</h3>
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-0.5 text-sm text-ink-mute">{side.heading}</div>
      </header>
      <div className="overflow-hidden rounded-md border border-line">
        <ProofStage media={media} comments={comments} activeId={review.activeId} onSelect={review.pick} focus={review.focus} page={review.page} onPage={setPage} seek={review.seek} bar />
      </div>
      {media.note && <p className="prose-plain mt-2 text-sm text-ink-soft">{media.note}</p>}
      {comments.length > 0 ? (
        <CommentList comments={comments} activeId={review.activeId} onShow={show} audience={audience} className="mt-3 border-y border-line [&>li]:px-0" />
      ) : (
        <p className="mt-3 text-sm text-ink-mute">Keine Kommentare zu dieser Version.</p>
      )}
    </section>
  );
}
