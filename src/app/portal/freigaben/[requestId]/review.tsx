"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useId, useState, useTransition, type CSSProperties } from "react";
import { CommentList } from "@/components/proof/comments";
import { ProofCompare } from "@/components/proof/compare";
import { CommentComposer } from "@/components/proof/composer";
import { ProofFullscreen } from "@/components/proof/fullscreen";
import { ProofStage } from "@/components/proof/stage";
import { hasPosition, type AnchorView, type CommentView, type MediaView } from "@/components/proof/state";
import { useReview } from "@/components/proof/use-review";
import { useWide } from "@/components/proof/use-wide";
import { Dialog } from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icons";
import { State, type Tone } from "@/components/ui/page";
import { toast } from "@/components/ui/toast";
import { addPortalCommentAction, decideApprovalAction } from "../actions";

type Decision = "APPROVED" | "CHANGES_REQUESTED";

interface Choice {
  decision: Decision;
  comment: string;
}

export interface ReviewItemView {
  /** Position der Freigabe. */
  id: string;
  /** Fassung der Position, die der Kontakt sieht – geht mit der Entscheidung zurück an den Server. */
  lockVersion: number;
  title: string;
  /** „Bild · Feed 1:1“ */
  subtitle: string;
  media: MediaView;
  comments: CommentView[];
  decision: "PENDING" | Decision;
  /** „Freigegeben von Ihnen am 04.12.2026, 10:12. Gilt für Version 1.“ */
  decisionLine: string | null;
  decisionComment: string | null;
  /** Der Kontakt kann dieses Ergebnis jetzt entscheiden und Anmerkungen schreiben. */
  canDecide: boolean;
  /** Was ein Änderungswunsch für die vereinbarten Korrekturrunden bedeutet; `extra`: geht über das Vereinbarte hinaus. */
  rounds: { extra: boolean; text: string } | null;
  /** Warum hier nicht (mehr) entschieden wird. */
  closedNote: string | null;
  /** Frühere Versionen, die dem Kunden vorgelegt wurden – die jüngste zuerst. */
  earlier: { versionNo: number; label: string; tone: Tone; date: string | null; href: string; compareHref: string }[];
  newer: { text: string; href: string | null; linkLabel: string | null } | null;
  /** Frühere Version, die neben dieser gezeigt wird. */
  compare: { versionNo: number; media: MediaView; comments: CommentView[]; line: string | null; label: string; tone: Tone } | null;
}

const CHOICE_LABEL: Record<Decision, string> = { APPROVED: "Freigeben", CHANGES_REQUESTED: "Änderung verlangen" };

const OFFLINE = "Keine Verbindung. Ihre Auswahl bleibt erhalten – bitte senden Sie erneut, sobald die Verbindung wieder steht.";

/**
 * Die Ergebnisse einer Freigabe zum Prüfen und Entscheiden. Jedes Ergebnis wird einzeln gewählt
 * (freigeben oder Änderung verlangen); abgesendet wird alles zusammen nach einer Zusammenfassung.
 * Die Auswahl lebt nur im Browser – verbindlich wird sie erst mit dem Absenden.
 */
export function ApprovalReview({ requestId, orderId, items, preview, base }: { requestId: string; orderId: string; items: ReviewItemView[]; preview: boolean; base: string }) {
  const router = useRouter();
  const [choices, setChoices] = useState<Record<string, Choice>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [summary, setSummary] = useState(false);
  const [sending, startSending] = useTransition();

  const openItems = items.filter((i) => i.canDecide);
  const chosen = openItems.filter((i) => choices[i.id]);

  const choose = (id: string, next: Choice | null) => {
    setChoices((current) => {
      const copy = { ...current };
      if (next) copy[id] = next;
      else delete copy[id];
      return copy;
    });
    setErrors((current) => {
      if (!current[id]) return current;
      const copy = { ...current };
      delete copy[id];
      return copy;
    });
  };

  const showMissing = (missing: Record<string, string>) => {
    setErrors(missing);
    const first = openItems.find((i) => missing[i.id]);
    if (!first) return;
    window.requestAnimationFrame(() => {
      const field = document.getElementById(`aenderung-${first.id}`);
      field?.scrollIntoView({ block: "center", behavior: "smooth" });
      field?.focus({ preventScroll: true });
    });
  };

  const check = () => {
    // Eine Änderung braucht einen Kommentar – das prüft der Server ebenfalls.
    const missing = Object.fromEntries(chosen.filter((i) => choices[i.id].decision === "CHANGES_REQUESTED" && !choices[i.id].comment.trim()).map((i) => [i.id, "Bitte beschreiben Sie, was wir ändern sollen."]));
    if (Object.keys(missing).length > 0) {
      showMissing(missing);
      return;
    }
    setErrors({});
    setSummary(true);
  };

  const send = () => {
    if (sending || chosen.length === 0) return;
    startSending(async () => {
      let result: Awaited<ReturnType<typeof decideApprovalAction>> | null;
      try {
        result = await decideApprovalAction({
          requestId,
          decisions: chosen.map((i) => ({ itemId: i.id, decision: choices[i.id].decision, comment: choices[i.id].decision === "CHANGES_REQUESTED" ? choices[i.id].comment.trim() : undefined, expectedVersion: i.lockVersion })),
        });
      } catch {
        result = null;
      }
      if (!result) {
        toast.error(typeof navigator !== "undefined" && !navigator.onLine ? OFFLINE : "Die Entscheidung konnte nicht übertragen werden. Ihre Auswahl bleibt erhalten – bitte versuchen Sie es erneut.");
        return;
      }
      setSummary(false);
      if (result.ok) {
        setChoices({});
        toast.ok(result.message ?? "Ihre Entscheidung ist festgehalten.");
        window.scrollTo({ top: 0, behavior: "smooth" });
        return;
      }
      toast.error(result.error);
      const missing = Object.fromEntries(
        Object.entries(result.fieldErrors ?? {})
          .filter(([key]) => key.startsWith("comment-"))
          .map(([key, message]) => [key.slice("comment-".length), message]),
      );
      if (Object.keys(missing).length > 0) showMissing(missing);
      // Veralteter Stand (anderes Gerät, andere Person): den aktuellen Stand zeigen.
      if (result.conflict) router.refresh();
    });
  };

  return (
    <div data-pruefbreite>
      {items.map((item, index) => (
        <ItemBlock key={item.id} item={item} index={index} total={items.length} requestId={requestId} orderId={orderId} preview={preview} base={base} choice={item.canDecide ? choices[item.id] : undefined} error={errors[item.id]} onChoose={(next) => choose(item.id, next)} />
      ))}

      {openItems.length > 0 && (
        <div className="sticky bottom-0 z-30 -mx-4 mt-8 border-t border-line-strong bg-paper px-4 pt-3 sm:-mx-6 sm:px-6" style={{ paddingBottom: "calc(0.75rem + env(safe-area-inset-bottom, 0px))" }}>
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
            <p className="min-w-0 text-base text-ink-soft" aria-live="polite">
              {chosen.length === 0 ? (
                openItems.length === 1 ? (
                  "Wählen Sie „Freigeben“ oder „Änderung verlangen“."
                ) : (
                  <>
                    <span className="num font-semibold text-ink">0 von {openItems.length}</span> gewählt
                  </>
                )
              ) : (
                <>
                  <span className="num font-semibold text-ink">{openItems.length === 1 ? CHOICE_LABEL[choices[chosen[0].id].decision] : `${chosen.length} von ${openItems.length}`}</span> gewählt · noch nicht abgesendet
                </>
              )}
            </p>
            <button type="button" className="btn btn-primary btn-lg ml-auto flex-none" onClick={check} disabled={chosen.length === 0}>
              Prüfen und absenden
            </button>
          </div>
        </div>
      )}

      <Dialog open={summary} onOpenChange={setSummary} title="Entscheidung prüfen" description="Nach dem Absenden lässt sich die Entscheidung nicht mehr ändern.">
        <ul className="divide-y divide-line border-y border-line">
          {openItems.map((item) => {
            const choice = choices[item.id];
            return (
              <li key={item.id} className="py-2.5">
                <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5">
                  <p className="min-w-0 font-medium text-ink [overflow-wrap:anywhere]">
                    {item.title} <span className="num font-normal text-ink-mute">· Version {item.media.versionNo}</span>
                  </p>
                  {choice ? <State tone={choice.decision === "APPROVED" ? "ok" : "bad"}>{CHOICE_LABEL[choice.decision]}</State> : <State tone="open">Noch offen</State>}
                </div>
                {choice?.decision === "CHANGES_REQUESTED" && <p className="prose-plain mt-1.5 border-l-2 border-line-strong pl-2.5 text-base text-ink">{choice.comment.trim()}</p>}
                {choice?.decision === "CHANGES_REQUESTED" && item.rounds?.extra && <p className="mt-1.5 text-sm font-medium text-amber">Zusätzliche Korrekturrunde – nicht mehr im Auftrag enthalten.</p>}
                {!choice && <p className="mt-0.5 text-sm text-ink-mute">Bleibt offen – Sie können später entscheiden.</p>}
              </li>
            );
          })}
        </ul>
        <p className="mt-3 text-sm text-ink-mute">Freigegebenes setzen wir um. Änderungswünsche arbeiten wir ein und legen Ihnen eine neue Version zur Freigabe vor.</p>
        <div className="mt-5 flex flex-wrap-reverse items-center justify-end gap-2 border-t border-line pt-4">
          <button type="button" className="btn btn-quiet btn-lg max-[420px]:w-full" onClick={() => setSummary(false)} disabled={sending}>
            Zurück
          </button>
          <button type="button" className="btn btn-primary btn-lg max-[420px]:w-full" onClick={send} disabled={sending} aria-busy={sending}>
            {sending ? "Wird gesendet …" : "Verbindlich absenden"}
          </button>
        </div>
      </Dialog>
    </div>
  );
}

interface ItemProps {
  item: ReviewItemView;
  index: number;
  total: number;
  requestId: string;
  orderId: string;
  preview: boolean;
  base: string;
  choice: Choice | undefined;
  error: string | undefined;
  onChoose: (next: Choice | null) => void;
}

function ItemBlock({ item, index, total, requestId, orderId, preview, base, choice, error, onChoose }: ItemProps) {
  const { media, comments } = item;
  const review = useReview(comments);
  const wide = useWide(false);
  const [full, setFull] = useState(false);
  const [writing, setWriting] = useState(false);
  const headingId = useId();
  const decisionId = useId();

  const canPlace = item.canDecide && ((media.kind === "IMAGE" && !!media.src) || (media.kind === "PDF" && !!media.pages));
  const pinned = comments.filter((c) => hasPosition(c.anchor)).length;

  const mark = (anchor: AnchorView) => {
    review.mark(anchor);
    setWriting(true);
    setFull(false);
  };
  const stopWriting = () => {
    setWriting(false);
    review.setDraft(null);
    review.setArmed(false);
  };
  // Am Bildschirm mit Maus genügt der Klick in den Entwurf; auf dem Smartphone öffnet sich die große Ansicht.
  const place = () => {
    setWriting(true);
    if (wide) review.setArmed(!review.armed);
    else {
      review.setArmed(true);
      setFull(true);
    }
  };
  const closeFull = () => {
    setFull(false);
    review.setArmed(false);
  };

  const stage = (fill: boolean) => (
    <ProofStage
      media={media}
      comments={comments}
      activeId={review.activeId}
      onSelect={review.pick}
      focus={review.focus}
      canMark={item.canDecide}
      armed={review.armed}
      onArmedChange={review.setArmed}
      draft={review.draft}
      onMark={mark}
      fill={fill}
      page={review.page}
      onPage={review.setPage}
      seek={review.seek}
      onExpand={fill ? undefined : () => setFull(true)}
    />
  );

  const decided = item.decision !== "PENDING";
  const sticky = { "--oben": preview ? "4.5rem" : "1rem" } as CSSProperties;

  return (
    <section id={`ergebnis-${item.id}`} aria-labelledby={headingId} className="mt-8 scroll-mt-4 border-t border-line pt-6">
      <header className="mb-3">
        {total > 1 && (
          <p className="label">
            Ergebnis <span className="num">{index + 1}</span> von <span className="num">{total}</span>
          </p>
        )}
        <div className="mt-0.5 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
          <h2 id={headingId} className="min-w-0 text-xl [overflow-wrap:anywhere]">
            {item.title}
          </h2>
          {decided && <State tone={item.decision === "APPROVED" ? "ok" : "bad"}>{item.decision === "APPROVED" ? "Freigegeben" : "Änderung verlangt"}</State>}
        </div>
        <p className="mt-0.5 text-sm text-ink-mute">
          <span className="num">Version {media.versionNo}</span>
          {item.subtitle ? ` · ${item.subtitle}` : ""}
          {media.viewport && !item.subtitle.includes(media.viewport) ? ` · ${media.viewport}` : ""}
        </p>
      </header>

      <div className="lg:grid lg:grid-cols-[minmax(0,1fr)_21rem] lg:items-start lg:gap-x-8 xl:grid-cols-[minmax(0,1fr)_23rem]">
        <div className="min-w-0">
          {item.compare ? (
            <>
              <div className="mb-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
                <p className="text-sm text-ink-soft">
                  Version {item.compare.versionNo} und Version {media.versionNo} nebeneinander – jede mit ihren Anmerkungen.
                </p>
                <Link href={`${base}#ergebnis-${item.id}`} className="btn btn-secondary btn-sm" scroll={false}>
                  Vergleich beenden
                </Link>
              </div>
              <ProofCompare
                key={`${item.compare.media.versionId}-${media.versionId}`}
                audience="client"
                a={{ media: item.compare.media, comments: item.compare.comments, heading: <State tone={item.compare.tone}>{item.compare.label}</State> }}
                b={{ media, comments, heading: decided ? <State tone={item.decision === "APPROVED" ? "ok" : "bad"}>{item.decision === "APPROVED" ? "Freigegeben" : "Änderung verlangt"}</State> : <span>Aktuelle Version</span> }}
              />
            </>
          ) : (
            <div className="-mx-4 overflow-hidden border-y border-line sm:mx-0 sm:rounded-md sm:border">
              {full ? <div className="bg-well px-4 py-10 text-center text-sm text-ink-mute">Der Entwurf ist in der großen Ansicht geöffnet.</div> : stage(false)}
            </div>
          )}
        </div>

        <div className="scrollbar-thin mt-4 min-w-0 lg:sticky lg:top-[var(--oben)] lg:-m-1 lg:mt-0 lg:max-h-[calc(100dvh-var(--oben)-5.5rem)] lg:overflow-y-auto lg:p-1" style={sticky}>
          {media.note && (
            <div className="mb-4">
              <p className="label">Hinweis zu dieser Version</p>
              <p className="prose-plain mt-0.5 text-base text-ink">{media.note}</p>
            </div>
          )}
          {media.download && (media.kind === "PDF" || media.kind === "VIDEO") && (
            <a href={media.download} className="mb-4 inline-flex max-w-full items-center gap-1.5 text-sm text-ink-soft hover:text-ink">
              <Icon name="download" size={13} className="flex-none text-ink-mute" />
              <span className="min-w-0 truncate underline decoration-line-strong underline-offset-2">{media.fileName ?? "Datei herunterladen"}</span>
              {media.sizeLabel && <span className="num flex-none text-xs text-ink-mute">{media.sizeLabel}</span>}
            </a>
          )}

          {!item.compare && (
            <div>
              <h3 className="text-md">
                Anmerkungen <span className="num font-normal text-ink-mute">{comments.length}</span>
              </h3>
              {comments.length === 0 ? (
                <p className="mt-1 text-sm text-ink-mute">{item.canDecide ? (canPlace ? "Noch keine. Markieren Sie eine Stelle im Entwurf oder schreiben Sie uns, was Ihnen auffällt." : "Noch keine. Schreiben Sie uns, was Ihnen auffällt.") : "Zu dieser Version gibt es keine Anmerkungen."}</p>
              ) : (
                <CommentList comments={comments} activeId={review.activeId} onShow={review.show} audience="client" className="mt-2 border-y border-line [&>li]:px-0" />
              )}
              {item.canDecide &&
                (writing ? (
                  <CommentComposer
                    className="mt-3 rounded-md border border-line bg-sheet p-3"
                    action={addPortalCommentAction}
                    fields={{ requestId, versionId: media.versionId }}
                    media={media}
                    review={review}
                    audience="client"
                    orderId={orderId}
                    onPlace={place}
                    onCancel={stopWriting}
                    onDone={() => setWriting(false)}
                    autoFocus={!hasPosition(review.draft) && !review.armed}
                  />
                ) : (
                  <div className="mt-3 flex flex-wrap gap-2">
                    {canPlace && (
                      <button type="button" className="btn btn-secondary" onClick={place}>
                        <Icon name="pin" size={13} />
                        Stelle markieren
                      </button>
                    )}
                    <button type="button" className="btn btn-secondary" onClick={() => setWriting(true)}>
                      <Icon name="message" size={13} />
                      Anmerkung schreiben
                    </button>
                  </div>
                ))}
            </div>
          )}

          <div className={`${item.compare ? "" : "mt-6 border-t border-line pt-4"}`}>
            {decided ? (
              <div className={`border-l-2 pl-3 ${item.decision === "APPROVED" ? "border-green" : "border-red"}`}>
                <p className="label">Entscheidung</p>
                <p className="mt-0.5 text-base text-ink">{item.decisionLine}</p>
                {item.decisionComment && <p className="prose-plain mt-1.5 text-base text-ink-soft">„{item.decisionComment}“</p>}
              </div>
            ) : item.canDecide ? (
              <div>
                <p id={decisionId} className="text-md font-semibold text-ink">
                  Ihre Entscheidung zu Version {media.versionNo}
                </p>
                <div role="radiogroup" aria-labelledby={decisionId} className="mt-2 grid gap-2 min-[420px]:grid-cols-2 lg:grid-cols-1">
                  {(["APPROVED", "CHANGES_REQUESTED"] as const).map((value) => {
                    const checked = choice?.decision === value;
                    const on = value === "APPROVED" ? "border-green bg-green-wash" : "border-red bg-red-wash";
                    return (
                      <label key={value} className={`flex min-h-12 cursor-pointer items-center gap-2.5 rounded-md border px-3 py-2 ${checked ? on : "border-line-strong bg-white hover:border-ink-mute"}`}>
                        <input type="radio" className="check flex-none" name={`entscheidung-${item.id}`} value={value} checked={checked} onChange={() => onChoose({ decision: value, comment: choice?.comment ?? "" })} />
                        <span className="font-medium text-ink">{CHOICE_LABEL[value]}</span>
                      </label>
                    );
                  })}
                </div>
                {choice?.decision === "CHANGES_REQUESTED" && (
                  <div className="mt-3">
                    <label htmlFor={`aenderung-${item.id}`} className="mb-1 block text-sm font-medium text-ink-soft">
                      Was sollen wir ändern?
                    </label>
                    <textarea
                      id={`aenderung-${item.id}`}
                      className="input"
                      rows={4}
                      maxLength={4000}
                      required
                      aria-required
                      value={choice.comment}
                      onChange={(event) => onChoose({ decision: "CHANGES_REQUESTED", comment: event.target.value })}
                      aria-invalid={error ? true : undefined}
                      aria-describedby={`aenderung-${item.id}-hinweis`}
                    />
                    <p id={`aenderung-${item.id}-hinweis`} className={`mt-1 text-xs ${error ? "font-medium text-red" : "text-ink-mute"}`}>
                      {error ?? (pinned > 0 ? "Ihre markierten Anmerkungen gehören dazu – hier genügt eine kurze Zusammenfassung." : "Ohne Beschreibung können wir nichts ändern. Einzelne Stellen können Sie zusätzlich im Entwurf markieren.")}
                    </p>
                    {item.rounds &&
                      (item.rounds.extra ? (
                        <p className="notice notice-warn mt-2">
                          <Icon name="alert" className="mt-0.5 flex-none" />
                          <span>{item.rounds.text}</span>
                        </p>
                      ) : (
                        <p className="mt-1.5 text-xs text-ink-mute">{item.rounds.text}</p>
                      ))}
                  </div>
                )}
                {choice?.decision === "APPROVED" && <p className="mt-2 text-sm text-ink-mute">Die Freigabe gilt für Version {media.versionNo}, so wie sie hier zu sehen ist.</p>}
                {choice && (
                  <button type="button" className="btn btn-quiet btn-sm -ml-2 mt-1.5" onClick={() => onChoose(null)}>
                    Auswahl zurücknehmen
                  </button>
                )}
              </div>
            ) : (
              <div>
                <p className="label">Entscheidung</p>
                <p className="mt-0.5 text-base text-ink-soft">{item.closedNote ?? "Die Entscheidung steht noch aus."}</p>
              </div>
            )}

            {item.newer && (
              <p className="mt-3 text-sm text-ink-soft">
                {item.newer.text}{" "}
                {item.newer.href && (
                  <Link href={item.newer.href} className="link">
                    {item.newer.linkLabel}
                  </Link>
                )}
              </p>
            )}
          </div>

          {item.earlier.length > 0 && (
            <div className="mt-5 border-t border-line pt-3">
              <p className="label">Frühere Versionen</p>
              <ul className="mt-1 divide-y divide-line">
                {item.earlier.map((version) => (
                  <li key={version.versionNo} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2 text-sm">
                    <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                      <span className="num font-medium text-ink">Version {version.versionNo}</span>
                      <State tone={version.tone}>{version.label}</State>
                      {version.date && <span className="num text-ink-mute">{version.date}</span>}
                    </span>
                    <span className="-mx-2 flex flex-wrap items-center">
                      <Link href={version.href} className="btn btn-quiet btn-sm">
                        Ansehen
                      </Link>
                      <Link href={version.compareHref} className="btn btn-quiet btn-sm" scroll={false} aria-current={item.compare?.versionNo === version.versionNo ? "true" : undefined}>
                        Vergleichen
                      </Link>
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </div>

      <ProofFullscreen open={full} onClose={closeFull} title={item.title} meta={`Version ${media.versionNo}${review.armed ? " · Stelle wählen" : ""}`}>
        {full && stage(true)}
      </ProofFullscreen>
    </section>
  );
}
