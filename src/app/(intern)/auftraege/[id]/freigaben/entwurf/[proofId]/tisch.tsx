"use client";

import Link from "next/link";
import { useState } from "react";
import { CommentList } from "@/components/proof/comments";
import { ProofCompare } from "@/components/proof/compare";
import { CommentComposer } from "@/components/proof/composer";
import { ProofFullscreen } from "@/components/proof/fullscreen";
import { ProofStage } from "@/components/proof/stage";
import { VERSION_STATE, type AnchorView, type CommentView, type MediaView, type VersionStateKey } from "@/components/proof/state";
import { useReview } from "@/components/proof/use-review";
import { useWide } from "@/components/proof/use-wide";
import { ActionButton, ActionForm, SubmitButton } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { State } from "@/components/ui/page";
import { addCommentAction, bundleCommentsAction, resolveCommentAction, setCommentVisibilityAction, setReviewAction } from "../../actions";
import type { Approver } from "../../data";
import { AddVersionDialog, CommentTaskDialog, PresentDialog } from "../../dialoge";

export interface DeskVersionView {
  id: string;
  versionNo: number;
  state: VersionStateKey;
  uploaded: string;
  uploadedBy: string | null;
  reviewedBy: string | null;
  comments: number;
}

export interface DeskDecisionView {
  itemId: string;
  requestId: string;
  requestTitle: string;
  /** „Vorgelegt am …“, „Zurückgezogen“ oder wer wann entschieden hat. */
  line: string;
  /** Die Entscheidung steht noch aus und die Freigabe läuft. */
  pending: boolean;
  label: string;
  tone: "neutral" | "info" | "ok" | "warn" | "bad" | "open";
  comment: string | null;
}

export interface DeskSideView {
  version: DeskVersionView;
  media: MediaView;
  comments: CommentView[];
  decisions: DeskDecisionView[];
}

export interface DeskProps {
  orderId: string;
  orderLabel: string;
  proof: { id: string; title: string; subtitle: string; hasItem: boolean; text: boolean };
  versions: DeskVersionView[];
  shown: DeskSideView;
  compare: DeskSideView | null;
  latestNo: number;
  perms: { manage: boolean; tasks: boolean };
  team: { id: string; name: string }[];
  rounds: { included: number; used: number; exceeded: boolean; openNumber: number | null } | null;
  approvers: Approver[];
  milestones: { id: string; title: string; date: string | null }[];
  minDate: string;
}

/**
 * Der Prüftisch: Der Entwurf bekommt die größte Fläche, Versionen, Kommentare und Entscheidung
 * liegen in einer schmalen Spalte daneben – auf kleinen Displays darunter.
 */
export function ProofDesk(props: DeskProps) {
  const { orderId, proof, versions, shown, compare, latestNo } = props;
  const base = `/auftraege/${orderId}/freigaben`;
  const deskHref = (version: number, other?: number | null) => `${base}/entwurf/${proof.id}?version=${version}${other ? `&vergleich=${other}` : ""}`;
  const state = VERSION_STATE[shown.version.state];
  const isLatest = shown.version.versionNo === latestNo;
  const openDecision = shown.decisions.find((d) => d.pending) ?? null;
  const fallbackOther = versions.filter((v) => v.versionNo !== shown.version.versionNo).at(-1)?.versionNo ?? null;
  const previous = versions.filter((v) => v.versionNo < shown.version.versionNo).at(-1)?.versionNo ?? fallbackOther;

  return (
    <section data-pruefstand aria-label={`Prüftisch: ${proof.title}`} className="flex flex-col bg-paper lg:h-full lg:min-h-0">
      <header className="flex flex-none flex-wrap items-center gap-x-4 gap-y-2 border-b border-line bg-sheet px-3 py-2 lg:px-4">
        <Link href={base} className="btn btn-quiet -ml-1.5 flex-none">
          <Icon name="arrow-left" size={14} />
          Freigaben
        </Link>
        <div className="min-w-0 flex-1 basis-48">
          <p className="label truncate">
            {props.orderLabel}
            {proof.subtitle ? ` · ${proof.subtitle}` : ""}
          </p>
          <h1 className="truncate text-md">{proof.title}</h1>
        </div>
        <nav aria-label="Versionen" className="order-last w-full min-w-0 lg:order-none lg:w-auto">
          <ul className="scrollbar-thin -mx-1 flex items-center gap-1 overflow-x-auto px-1 py-0.5">
            {versions.map((version) => {
              const current = version.id === shown.version.id;
              return (
                <li key={version.id} className="flex-none">
                  <Link
                    href={deskHref(version.versionNo, compare && compare.version.versionNo !== version.versionNo ? compare.version.versionNo : null)}
                    aria-current={current ? "page" : undefined}
                    className={`flex h-8 items-center gap-2 rounded-sm border px-2.5 text-sm ${current ? "border-ink bg-white text-ink" : "border-transparent text-ink-soft hover:bg-well"}`}
                    title={`Version ${version.versionNo} vom ${version.uploaded}${version.comments ? ` · ${version.comments} ${version.comments === 1 ? "Kommentar" : "Kommentare"}` : ""}`}
                  >
                    <span className="num font-semibold">V{version.versionNo}</span>
                    <State tone={VERSION_STATE[version.state].tone}>{VERSION_STATE[version.state].label}</State>
                  </Link>
                </li>
              );
            })}
            {versions.length > 1 && (
              <li className="flex-none">
                {compare ? (
                  <Link href={deskHref(shown.version.versionNo)} className="btn btn-quiet">
                    Vergleich beenden
                  </Link>
                ) : (
                  <Link href={deskHref(shown.version.versionNo, previous)} className="btn btn-quiet">
                    <Icon name="swap" size={13} />
                    Vergleichen
                  </Link>
                )}
              </li>
            )}
          </ul>
        </nav>
        {props.perms.manage && !compare && (
          <div className="flex flex-wrap items-center gap-2">
            {isLatest && (shown.version.state === "WORK" || shown.version.state === "REVIEWED") && (
              <ActionButton action={setReviewAction} fields={{ orderId, versionId: shown.version.id, reviewed: shown.version.state !== "REVIEWED" }} className="btn btn-quiet">
                {shown.version.state === "REVIEWED" ? "Prüfung zurücknehmen" : "Als intern geprüft markieren"}
              </ActionButton>
            )}
            {isLatest && !openDecision && !proof.text && <AddVersionDialog orderId={orderId} proofId={proof.id} proofTitle={proof.title} nextNo={latestNo + 1} origin="tisch" trigger={`Version ${latestNo + 1} hochladen`} triggerClassName="btn btn-secondary" />}
            {isLatest && (shown.version.state === "WORK" || shown.version.state === "REVIEWED" || shown.version.state === "CHANGES") && (
              <PresentDialog
                orderId={orderId}
                options={[{ versionId: shown.version.id, title: proof.title, versionNo: shown.version.versionNo, state: shown.version.state }]}
                preselected={[shown.version.id]}
                approvers={props.approvers}
                milestones={props.milestones}
                minDate={props.minDate}
              />
            )}
            {openDecision && (
              <Link href={`${base}/${openDecision.requestId}`} className="btn btn-secondary">
                Stand der Freigabe
              </Link>
            )}
          </div>
        )}
      </header>

      {compare ? (
        <div className="scrollbar-thin px-3 py-4 lg:min-h-0 lg:flex-1 lg:overflow-y-auto lg:px-6">
          <nav aria-label="Verglichene Versionen" className="mb-4 flex flex-wrap items-center gap-x-6 gap-y-2 text-sm">
            <VersionPicker label="Links" versions={versions} selected={compare.version.versionNo} exclude={shown.version.versionNo} hrefFor={(n) => deskHref(shown.version.versionNo, n)} />
            <VersionPicker label="Rechts" versions={versions} selected={shown.version.versionNo} exclude={compare.version.versionNo} hrefFor={(n) => deskHref(n, compare.version.versionNo)} />
          </nav>
          <ProofCompare
            key={`${compare.version.id}-${shown.version.id}`}
            audience="agency"
            a={{ media: compare.media, comments: compare.comments, heading: <SideHeading side={compare} /> }}
            b={{ media: shown.media, comments: shown.comments, heading: <SideHeading side={shown} /> }}
          />
        </div>
      ) : (
        <Review key={shown.version.id} {...props} base={base} isLatest={isLatest} stateLabel={state.label} stateTone={state.tone} />
      )}
    </section>
  );
}

function VersionPicker({ label, versions, selected, exclude, hrefFor }: { label: string; versions: DeskVersionView[]; selected: number; exclude: number; hrefFor: (versionNo: number) => string }) {
  return (
    <div className="flex items-center gap-1.5">
      <span className="label">{label}</span>
      {versions.map((version) =>
        version.versionNo === exclude ? null : (
          <Link key={version.id} href={hrefFor(version.versionNo)} aria-current={version.versionNo === selected ? "true" : undefined} className={`num flex h-7 items-center rounded-sm border px-2 ${version.versionNo === selected ? "border-ink bg-white font-semibold text-ink" : "border-line text-ink-soft hover:border-ink-mute"}`}>
            V{version.versionNo}
          </Link>
        ),
      )}
    </div>
  );
}

function SideHeading({ side }: { side: DeskSideView }) {
  const state = VERSION_STATE[side.version.state];
  return (
    <>
      <State tone={state.tone}>{state.label}</State>
      <span className="num">{side.version.uploaded}</span>
      {side.version.uploadedBy && <span>{side.version.uploadedBy}</span>}
    </>
  );
}

function Review({ orderId, proof, shown, latestNo, perms, team, rounds, minDate, base, isLatest, stateLabel, stateTone }: DeskProps & { base: string; isLatest: boolean; stateLabel: string; stateTone: DeskDecisionView["tone"] }) {
  const { media, comments, version, decisions } = shown;
  const review = useReview(comments);
  const wide = useWide(true);
  const [full, setFull] = useState(false);
  const [bundle, setBundle] = useState<string[] | null>(null);
  const [writing, setWriting] = useState(false);

  const eligible = (comment: CommentView) => !comment.internal && comment.round === null;
  const canBundle = perms.manage && proof.hasItem && comments.some(eligible);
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
  const place = () => {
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
      canMark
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

  return (
    <div className="flex flex-col lg:min-h-0 lg:flex-1 lg:flex-row">
      <div className="min-w-0 border-b border-line lg:min-h-0 lg:flex-1 lg:border-b-0 lg:border-r">{full ? <div className="bg-well px-4 py-10 text-center text-sm text-ink-mute">Der Entwurf ist in der großen Ansicht geöffnet.</div> : stage(wide)}</div>

      <aside className="flex w-full flex-none flex-col bg-sheet lg:min-h-0 lg:w-[24rem] xl:w-[26rem]" aria-label={`Version ${version.versionNo}: Angaben und Kommentare`}>
        <div className="scrollbar-thin lg:min-h-0 lg:flex-1 lg:overflow-y-auto">
          <div className="border-b border-line px-4 py-3">
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
              <h2 className="text-md">Version {version.versionNo}</h2>
              <State tone={stateTone}>{stateLabel}</State>
            </div>
            <p className="mt-0.5 text-sm text-ink-mute">
              Hochgeladen am <span className="num">{version.uploaded}</span>
              {version.uploadedBy ? ` von ${version.uploadedBy}` : ""}
              {version.reviewedBy ? ` · intern geprüft von ${version.reviewedBy}` : ""}
            </p>
            {!isLatest && (
              <p className="notice notice-info mt-2.5">
                <Icon name="history" className="mt-0.5 flex-none" />
                <span>
                  Sie sehen eine frühere Version mit ihren Kommentaren.{" "}
                  <Link href={`${base}/entwurf/${proof.id}`} className="link">
                    Zur aktuellen Version {latestNo}
                  </Link>
                </span>
              </p>
            )}
            {media.note && (
              <div className="mt-2.5">
                <p className="label">Hinweis zur Version</p>
                <p className="prose-plain mt-0.5 text-base text-ink">{media.note}</p>
              </div>
            )}
            {media.download && (
              <a href={media.download} className="mt-2.5 inline-flex max-w-full items-center gap-1.5 text-sm text-ink-soft hover:text-ink">
                <Icon name="download" size={13} className="flex-none text-ink-mute" />
                <span className="min-w-0 truncate underline decoration-line-strong underline-offset-2">{media.fileName}</span>
                {media.sizeLabel && <span className="num flex-none text-xs text-ink-mute">{media.sizeLabel}</span>}
              </a>
            )}
          </div>

          {decisions.length > 0 && (
            <div className="border-b border-line px-4 py-3">
              <p className="label">Entscheidung zu dieser Version</p>
              <ul className="mt-1.5 space-y-3">
                {decisions.map((decision) => (
                  <li key={decision.itemId}>
                    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                      <State tone={decision.tone}>{decision.label}</State>
                      <Link href={`${base}/${decision.requestId}`} className="link min-w-0 text-sm [overflow-wrap:anywhere]">
                        {decision.requestTitle}
                      </Link>
                    </div>
                    <p className="mt-0.5 text-sm text-ink-mute">{decision.line}</p>
                    {decision.comment && <p className="prose-plain mt-1.5 border-l-2 border-line-strong pl-2.5 text-base text-ink">{decision.comment}</p>}
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className="px-4 pt-3">
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
              <h2 className="text-md">
                Kommentare <span className="num font-normal text-ink-mute">{comments.length}</span>
              </h2>
              {canBundle && bundle === null && (
                <button type="button" className="btn btn-quiet btn-sm -mr-2" onClick={() => setBundle(comments.filter(eligible).map((c) => c.id))}>
                  Zu Korrekturrunde bündeln
                </button>
              )}
            </div>
            <p className="mt-0.5 text-xs text-ink-mute">
              Kommentare bleiben an Version {version.versionNo} gebunden.
              {rounds ? ` Korrekturrunden dieser Leistung: ${rounds.used} von ${rounds.included} verbraucht${rounds.openNumber ? `, Runde ${rounds.openNumber} läuft` : ""}.` : ""}
            </p>
          </div>

          {bundle !== null && (
            <ActionForm action={bundleCommentsAction} closeOnSuccess={false} onSuccess={() => setBundle(null)} className="mx-4 mt-2.5 rounded-sm border border-cobalt-line bg-cobalt-wash/50 p-3">
              <input type="hidden" name="orderId" value={orderId} />
              {bundle.map((id) => (
                <input key={id} type="hidden" name="commentIds[]" value={id} />
              ))}
              <p className="text-sm font-medium text-ink">{bundle.length === 1 ? "1 Kommentar ausgewählt" : `${bundle.length} Kommentare ausgewählt`}</p>
              <p className="mt-0.5 text-xs text-ink-soft">{rounds?.openNumber ? `Sie kommen zu Korrekturrunde ${rounds.openNumber}, die gerade läuft.` : "Aus der Auswahl entsteht eine neue Korrekturrunde dieser Leistung."}</p>
              {!rounds?.openNumber && (
                <label className="mt-2 flex items-start gap-2 text-sm text-ink-soft">
                  <input type="checkbox" name="goodwill" className="check mt-0.5" />
                  <span>Kulanz – zählt nicht als vereinbarte Runde</span>
                </label>
              )}
              <div className="mt-2.5 flex flex-wrap gap-2">
                <SubmitButton className="btn btn-primary btn-sm" pendingLabel="Wird gebündelt …" disabled={bundle.length === 0}>
                  Auswahl bündeln
                </SubmitButton>
                <button type="button" className="btn btn-quiet btn-sm" onClick={() => setBundle(null)}>
                  Abbrechen
                </button>
              </div>
            </ActionForm>
          )}

          {comments.length === 0 ? (
            <p className="px-4 pb-4 pt-2 text-sm text-ink-mute">Noch kein Kommentar zu dieser Version.{media.kind === "IMAGE" || media.pages ? " Klicken Sie in den Entwurf, um eine Stelle zu markieren." : ""}</p>
          ) : (
            <CommentList
              className="mt-2"
              comments={comments}
              activeId={review.activeId}
              onShow={review.show}
              audience="agency"
              selection={bundle !== null ? { ids: bundle, toggle: (id) => setBundle((ids) => (ids === null ? ids : ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id])), eligible } : undefined}
              actions={
                perms.manage || perms.tasks
                  ? (comment) => (
                      <div className="-ml-2 mt-1 flex flex-wrap items-center">
                        {perms.manage && (
                          <ActionButton action={resolveCommentAction} fields={{ orderId, commentId: comment.id, resolved: !comment.resolved }} className="btn btn-quiet btn-sm">
                            {comment.resolved ? "Wieder öffnen" : "Erledigt"}
                          </ActionButton>
                        )}
                        {!comment.task && <CommentTaskDialog orderId={orderId} commentId={comment.id} mark={comment.mark} team={team} minDate={minDate} />}
                        {perms.manage && !comment.fromClient && (
                          <ActionButton
                            action={setCommentVisibilityAction}
                            fields={{ orderId, commentId: comment.id, internal: !comment.internal }}
                            className="btn btn-quiet btn-sm"
                            confirm={comment.internal ? "Diesen Kommentar für den Kunden sichtbar machen?" : undefined}
                          >
                            {comment.internal ? "Für Kunden sichtbar machen" : "Nur intern zeigen"}
                          </ActionButton>
                        )}
                      </div>
                    )
                  : undefined
              }
            />
          )}
        </div>

        <div className="flex-none border-t border-line px-4 py-3">
          {writing ? (
            <CommentComposer action={addCommentAction} fields={{ orderId, versionId: version.id }} media={media} review={review} audience="agency" canPublish={perms.manage} orderId={orderId} onPlace={place} onCancel={stopWriting} onDone={() => setWriting(false)} autoFocus />
          ) : (
            <button type="button" className="input flex items-center gap-2 text-left text-ink-mute" onClick={() => setWriting(true)}>
              <Icon name="message" size={14} className="flex-none" />
              Kommentar zu Version {version.versionNo} schreiben
            </button>
          )}
        </div>
      </aside>

      <ProofFullscreen open={full} onClose={closeFull} title={proof.title} meta={`Version ${version.versionNo} · ${stateLabel}`}>
        {full && stage(true)}
      </ProofFullscreen>
    </div>
  );
}
