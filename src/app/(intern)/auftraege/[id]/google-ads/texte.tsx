import Link from "next/link";
import { AdPreview } from "@/components/ads/ad-preview";
import { CopyEditor } from "@/components/ads/copy-editor";
import { COPY_STATE, lookup } from "@/components/ads/labels";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionButton, ActionForm, CheckField, Field, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { EmptyState, Section, State } from "@/components/ui/page";
import { AD_LIMITS_CHECKED, charCount, checkGoogleCopy, GOOGLE_SEARCH_LIMITS } from "@/lib/ad-limits";
import { addDays, formatDay, formatInstant, isoDay } from "@/lib/dates";
import { addCopyCommentAction, removeCopyAction, removeCopyCommentAction, saveCopyAction, submitCopiesAction } from "./actions";
import { loadGroupCopies, loadPlan, type CopyView } from "./data";
import { areaHref, Ids, type AreaProps } from "./shared";

// Textwerkstatt: Anzeigentexte je Anzeigengruppe mit Zeichenzählern, Vorschau, internen
// Kommentaren und Vorlage beim Kunden über das Freigabecenter.

const L = GOOGLE_SEARCH_LIMITS;

function Lines({ title, lines, max }: { title: string; lines: string[]; max: number }) {
  return (
    <div className="min-w-0">
      <p className="label">{title}</p>
      {lines.length === 0 ? (
        <p className="mt-1 text-base text-amber">fehlt</p>
      ) : (
        <ol className="mt-1 divide-y divide-line border-y border-line">
          {lines.map((line, index) => {
            const count = charCount(line);
            return (
              <li key={index} className="flex items-baseline justify-between gap-3 py-1.5 text-base">
                <span className="min-w-0 [overflow-wrap:anywhere]">{line}</span>
                <span className={`num shrink-0 text-xs ${count > max ? "font-semibold text-red" : "text-ink-mute"}`}>
                  {count}/{max}
                </span>
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}

function CopyBlock({ orderId, groupId, landingUrl, copy, userId, mayEdit, mayModerate }: { orderId: string; groupId: string; landingUrl: string; copy: CopyView; userId: string; mayEdit: boolean; mayModerate: boolean }) {
  const state = lookup(COPY_STATE, copy.state);
  const missing = checkGoogleCopy(copy, { complete: true });
  const locked = copy.state === "IN_REVIEW";
  return (
    <article id={`text-${copy.id}`} className="scroll-mt-24 border-t-2 border-ink/80 pt-3">
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
        <div className="min-w-0">
          <h4 className="text-md font-medium [overflow-wrap:anywhere]">{copy.label}</h4>
          <p className="mt-1 flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <State tone={state.tone}>{state.label}</State>
            {copy.versionNo !== null && <span className="text-sm text-ink-mute">Version {copy.versionNo} im Freigabecenter</span>}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {copy.pendingRequestId && (
            <Link href={`/auftraege/${orderId}/freigaben/${copy.pendingRequestId}`} className="btn btn-quiet btn-sm">
              Freigabe öffnen
            </Link>
          )}
          {mayEdit && !locked && (
            <>
              <Dialog trigger="Text bearbeiten" triggerClassName="btn btn-secondary btn-sm" triggerLabel={`${copy.label} bearbeiten`} title={`${copy.label} bearbeiten`} wide>
                <CopyEditor action={saveCopyAction} orderId={orderId} adGroupId={groupId} copy={copy} defaultUrl={landingUrl} approved={copy.state === "APPROVED"} />
              </Dialog>
              <ActionButton action={removeCopyAction} fields={{ orderId, copyId: copy.id }} className="btn btn-quiet btn-icon btn-sm" confirm={`„${copy.label}“ entfernen? Der Text und seine Kommentare gehen verloren.`} ariaLabel={`${copy.label} entfernen`}>
                <Icon name="trash" size={14} />
              </ActionButton>
            </>
          )}
        </div>
      </div>

      {locked && <p className="notice mt-3">Der Text liegt dem Kunden zur Freigabe vor und ist solange gesperrt. Zurückziehen lässt sich die Freigabe im Freigabecenter.</p>}
      {copy.changeRequest && (
        <div className="mt-3 border-l-2 border-red pl-3">
          <p className="text-sm font-medium text-red">
            Änderungswunsch{copy.changeRequest.by ? ` von ${copy.changeRequest.by}` : ""}
            {copy.changeRequest.at ? ` am ${formatInstant(copy.changeRequest.at)}` : ""}
          </p>
          <p className="mt-0.5 whitespace-pre-line text-base [overflow-wrap:anywhere]">{copy.changeRequest.comment || "Ohne Kommentar."}</p>
        </div>
      )}
      {copy.state === "APPROVED" && copy.approved && (
        <p className="mt-3 text-sm text-ink-mute">
          Freigegeben{copy.approved.by ? ` von ${copy.approved.by}` : ""}
          {copy.approved.at ? ` am ${formatInstant(copy.approved.at)}` : ""} (Version {copy.approved.versionNo}).
        </p>
      )}

      <div className="mt-4 grid gap-x-8 gap-y-5 lg:grid-cols-[minmax(0,1fr)_19rem]">
        <div className="min-w-0 space-y-4">
          <Lines title={`${L.headline.label} · ${copy.headlines.length} von ${L.headline.min}–${L.headline.max}`} lines={copy.headlines} max={L.headline.maxChars} />
          <Lines title={`Beschreibungen · ${copy.descriptions.length} von ${L.description.min}–${L.description.max}`} lines={copy.descriptions} max={L.description.maxChars} />
          {missing.length > 0 && copy.state !== "APPROVED" && (
            <div className="text-sm text-amber">
              <p className="font-medium">Vor der Vorlage beim Kunden fehlt noch:</p>
              <ul className="mt-0.5 list-disc pl-4">
                {missing.map((problem) => (
                  <li key={`${problem.field}-${problem.message}`}>{problem.message}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
        <div className="min-w-0 space-y-5">
          <AdPreview copy={copy} />
          <div>
            <p className="label">Interne Kommentare · {copy.comments.length}</p>
            {copy.comments.length > 0 && (
              <ul className="mt-1 divide-y divide-line border-y border-line">
                {copy.comments.map((comment) => (
                  <li key={comment.id} className="py-2">
                    <p className="flex items-baseline justify-between gap-2 text-xs text-ink-mute">
                      <span>
                        {comment.authorLabel} · {formatInstant(new Date(comment.at))}
                      </span>
                      {mayEdit && (mayModerate || comment.authorId === userId) && (
                        <ActionButton action={removeCopyCommentAction} fields={{ orderId, copyId: copy.id, commentId: comment.id }} className="link text-xs" confirm="Kommentar entfernen?">
                          entfernen
                        </ActionButton>
                      )}
                    </p>
                    <p className="mt-0.5 whitespace-pre-line text-base [overflow-wrap:anywhere]">{comment.body}</p>
                  </li>
                ))}
              </ul>
            )}
            {mayEdit ? (
              <ActionForm action={addCopyCommentAction} resetOnSuccess className="mt-2 space-y-2">
                <Ids orderId={orderId} />
                <input type="hidden" name="copyId" value={copy.id} />
                <TextArea label={<span className="sr-only">Kommentar zu {copy.label}</span>} name="body" rows={2} maxLength={1000} placeholder="Kommentar für das Team – der Kunde sieht ihn nicht" />
                <SubmitButton className="btn btn-secondary btn-sm">Kommentar speichern</SubmitButton>
              </ActionForm>
            ) : (
              copy.comments.length === 0 && <p className="mt-1 text-sm text-ink-mute">Keine Kommentare.</p>
            )}
          </div>
        </div>
      </div>
    </article>
  );
}

export async function TexteArea({ orderId, item, today, perms, mayEdit, groupParam, userId, orderOpen }: AreaProps & { groupParam: string | undefined; userId: string; orderOpen: boolean }) {
  const campaigns = (await loadPlan(item.id)).filter((c) => c.status !== "ARCHIVED");
  const groups = campaigns.flatMap((campaign) => campaign.adGroups.map((group) => ({ ...group, campaign })));
  if (groups.length === 0) {
    return (
      <EmptyState icon="edit" title="Noch keine Anzeigengruppe" action={<Link href={areaHref(orderId, "plan")} className="btn btn-primary">Zum Kampagnenplan</Link>}>
        Anzeigentexte gehören zu einer Anzeigengruppe. Legen Sie zuerst im Kampagnenplan eine Kampagne mit Anzeigengruppe an.
      </EmptyState>
    );
  }
  const group = groups.find((g) => g.id === groupParam) ?? groups[0];
  const copies = await loadGroupCopies(group.id);
  const submittable = groups.flatMap((g) => g.adCopies.filter((c) => c.state === "DRAFT" || c.state === "CHANGES_REQUESTED").map((c) => ({ ...c, group: g.name, campaign: g.campaign.name, here: g.id === group.id })));
  const maySubmit = perms.approvals && orderOpen;

  return (
    <div className="grid gap-x-10 gap-y-6 lg:grid-cols-[15rem_minmax(0,1fr)]">
      <nav aria-label="Anzeigengruppen" className="min-w-0">
        <p className="label mb-2">Anzeigengruppen</p>
        <ul className="scrollbar-thin flex gap-1 overflow-x-auto pb-1 lg:block lg:space-y-4 lg:overflow-visible lg:pb-0">
          {campaigns.map((campaign) => (
            <li key={campaign.id} className="contents lg:block">
              <p className="hidden text-sm text-ink-mute [overflow-wrap:anywhere] lg:block">{campaign.name}</p>
              <ul className="contents lg:mt-1 lg:block lg:border-l lg:border-line">
                {campaign.adGroups.map((g) => {
                  const current = g.id === group.id;
                  const wishes = g.adCopies.filter((c) => c.state === "CHANGES_REQUESTED").length;
                  return (
                    <li key={g.id} className="shrink-0">
                      <Link href={areaHref(orderId, "texte", `&gruppe=${g.id}`)} aria-current={current ? "true" : undefined} className={`flex items-baseline gap-2 whitespace-nowrap rounded-sm px-2.5 py-1.5 text-base lg:-ml-px lg:whitespace-normal lg:rounded-none lg:border-l-2 ${current ? "bg-well font-semibold text-ink lg:border-cobalt lg:bg-transparent" : "text-ink-soft hover:text-ink lg:border-transparent"}`}>
                        <span className="min-w-0 lg:[overflow-wrap:anywhere]">{g.name}</span>
                        <span className="num text-xs text-ink-mute">{g.adCopies.length}</span>
                        {wishes > 0 && <span className="num text-xs font-semibold text-red">{wishes} Änderung</span>}
                      </Link>
                    </li>
                  );
                })}
              </ul>
            </li>
          ))}
        </ul>
      </nav>

      <Section
        title={group.name}
        description={group.intent ? `Suchintention: ${group.intent}` : `Kampagne ${group.campaign.name}`}
        actions={
          <>
            {maySubmit && submittable.length > 0 && (
              <Dialog trigger="Dem Kunden vorlegen" triggerClassName="btn btn-primary btn-sm" title="Anzeigentexte zur Freigabe vorlegen" description="Der Kunde prüft die Texte im Portal und entscheidet je Text. Im Werbekonto ändert sich dadurch nichts.">
                <ActionForm action={submitCopiesAction} className="space-y-4">
                  <Ids orderId={orderId} itemId={item.id} />
                  <fieldset className="space-y-2">
                    <legend className="label mb-1">Texte</legend>
                    {submittable.map((c) => (
                      <CheckField key={c.id} name="copyIds[]" value={c.id} defaultChecked={c.here} label={`${c.label} · ${c.group}`} hint={c.state === "CHANGES_REQUESTED" ? "Überarbeitet nach Änderungswunsch" : c.campaign} />
                    ))}
                  </fieldset>
                  <Field label="Titel der Freigabe" name="title" maxLength={160} placeholder="Anzeigentexte Google Ads" />
                  <TextArea label="Nachricht an den Kunden" name="message" rows={3} maxLength={2000} />
                  <Field label="Rückmeldung bis" name="dueDate" type="date" defaultValue={isoDay(addDays(today, 5))} min={isoDay(today)} />
                  <DialogActions>
                    <SubmitButton>Zur Freigabe vorlegen</SubmitButton>
                  </DialogActions>
                </ActionForm>
              </Dialog>
            )}
            {mayEdit && (
              <Dialog trigger="Variante schreiben" triggerClassName="btn btn-secondary btn-sm" title={`Neue Variante für „${group.name}“`} wide>
                <CopyEditor action={saveCopyAction} orderId={orderId} adGroupId={group.id} defaultUrl={group.landingUrl} />
              </Dialog>
            )}
          </>
        }
      >
        {copies.length === 0 ? (
          <EmptyState icon="edit" title="Noch kein Anzeigentext">
            Schreiben Sie die erste Variante. Für eine Vorlage beim Kunden braucht ein Text mindestens {L.headline.min} Titel, {L.description.min} Beschreibungen und eine Zielseite.
          </EmptyState>
        ) : (
          <div className="space-y-10">
            {copies.map((copy) => (
              <CopyBlock key={copy.id} orderId={orderId} groupId={group.id} landingUrl={group.landingUrl} copy={copy} userId={userId} mayEdit={mayEdit} mayModerate={perms.manage} />
            ))}
          </div>
        )}
        <p className="mt-8 text-xs text-ink-mute">
          Grenzen von Google Ads für responsive Suchanzeigen: Titel {L.headline.maxChars}, Beschreibung {L.description.maxChars}, Pfad {L.path.maxChars} Zeichen. Zuletzt geprüft: {AD_LIMITS_CHECKED}. Stand der Texte: {formatDay(today)}.
        </p>
      </Section>
    </div>
  );
}
