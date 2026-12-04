import { Dialog, DialogActions } from "@/components/ui/dialog";
import { FileChip } from "@/components/ui/file-chip";
import { ActionButton, ActionForm, SubmitButton } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { EmptyState, Meter, Section, State } from "@/components/ui/page";
import { formatDay, parseDay, toDay } from "@/lib/dates";
import { plural } from "@/lib/format";
import { BRIEFING_STATUS } from "@/lib/labels";
import { isAnswered } from "@/server/onboarding";
import type { MergedQuestion } from "@/server/orders";
import { reopenBriefingAction, reviewBriefingAction, sendBriefingAction } from "./actions";
import { AskDialog, type AskOptions } from "./ask-dialog";
import type { MaterialPageData } from "./data";
import type { ContactOption } from "./material-list";

type BriefingView = MaterialPageData["briefings"][number];

/** Antwort so zeigen, wie der Kunde sie gegeben hat – je nach Art der Frage. */
function Answer({ question, value, files }: { question: MergedQuestion; value: unknown; files: MaterialPageData["briefingFile"] }) {
  if (!isAnswered(value)) return <span className="text-ink-faint">–</span>;
  if (question.type === "file") {
    const ids = (Array.isArray(value) ? value : [value]).map(String);
    const known = ids.map((id) => files.get(id)).filter((f): f is NonNullable<typeof f> => !!f);
    if (known.length === 0) return <span className="text-ink-mute">Datei nicht mehr vorhanden</span>;
    return (
      <div className="flex flex-wrap gap-1.5">
        {known.map((file) => (
          <FileChip key={file.id} file={file} />
        ))}
      </div>
    );
  }
  if (question.type === "yesno") return <>{value === true || String(value).toLowerCase() === "ja" ? "Ja" : "Nein"}</>;
  if (question.type === "multiselect" && Array.isArray(value)) return <>{value.map(String).join(", ")}</>;
  if (question.type === "number" && typeof value === "number") return <span className="num">{new Intl.NumberFormat("de-DE").format(value)}</span>;
  if (question.type === "date") {
    const date = parseDay(String(value));
    return <span className="num">{date ? formatDay(date) : String(value)}</span>;
  }
  if (question.type === "url" && /^https?:\/\//.test(String(value))) {
    return (
      <a href={String(value)} target="_blank" rel="noopener noreferrer" className="link [overflow-wrap:anywhere]">
        {String(value)}
      </a>
    );
  }
  return <span className="prose-plain [overflow-wrap:anywhere]">{Array.isArray(value) ? value.map(String).join(", ") : String(value)}</span>;
}

function BriefingBlock({ view, first, data, contacts, ask, canEdit }: { view: BriefingView; first: boolean; data: MaterialPageData; contacts: ContactOption[]; ask: AskOptions; canEdit: boolean }) {
  const { briefing, sections, answers, progress } = view;
  const status = BRIEFING_STATUS[briefing.status];
  const recipients = contacts.filter((c) => c.portal && c.material);
  const withClient = briefing.status === "SENT" || briefing.status === "IN_PROGRESS";
  const submittedBy = briefing.submittedByContactId ? (data.contactName.get(briefing.submittedByContactId) ?? null) : null;
  const reviewedBy = briefing.reviewedById ? (data.userName.get(briefing.reviewedById) ?? null) : null;
  const queriesByKey = new Map<string, MaterialPageData["queries"]>();
  for (const q of data.queries) {
    if (q.briefingId !== briefing.id || !q.questionKey) continue;
    queriesByKey.set(q.questionKey, [...(queriesByKey.get(q.questionKey) ?? []), q]);
  }
  const version = { orderId: briefing.orderId, briefingId: briefing.id, version: briefing.lockVersion };

  const sendDialog = (again: boolean) => (
    <Dialog
      trigger={<><Icon name="send" size={13} /> {again ? "Erneut senden" : "Briefing senden"}</>}
      triggerClassName={again ? "btn btn-secondary btn-sm" : "btn btn-primary btn-sm"}
      title={again ? "Briefing erneut senden" : "Briefing senden"}
      description={again ? "Der Kunde erhält den Verweis auf das Briefing noch einmal. Bereits gegebene Antworten bleiben erhalten." : "Der Kunde erhält einen Verweis auf das Briefing im Portal. Er kann jederzeit unterbrechen – die Antworten werden einzeln gespeichert."}
    >
      <ActionForm action={sendBriefingAction}>
        <input type="hidden" name="orderId" value={briefing.orderId} />
        <input type="hidden" name="briefingId" value={briefing.id} />
        <p className="text-base text-ink-soft">
          {recipients.length > 0 ? (
            <>
              {plural(progress.total, "Frage", "Fragen")} an {recipients.map((c) => c.name).join(", ")}.
            </>
          ) : (
            "Kein Kontakt mit Portalzugang und E-Mail-Adresse darf für diesen Auftrag Material liefern. Legen Sie das zuerst im Reiter „Team“ fest."
          )}
        </p>
        {again && <p className="mt-1 text-sm text-ink-mute">Höchstens einmal am Tag.</p>}
        {data.agency.testMode && <p className="mt-1 text-sm text-ink-mute">Testbetrieb: Die Nachricht wird im Testpostfach abgelegt und nicht versendet.</p>}
        <DialogActions>
          <SubmitButton pendingLabel="Wird gesendet …" disabled={recipients.length === 0}>
            {again ? "Erneut senden" : "Briefing senden"}
          </SubmitButton>
        </DialogActions>
      </ActionForm>
    </Dialog>
  );

  return (
    <div id={first ? undefined : `briefing-${briefing.id}`} className="scroll-mt-28">
      <div className="grid gap-x-6 gap-y-3 lg:grid-cols-[minmax(0,1fr)_auto]">
        <div className="min-w-0">
          <p className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            {(briefing.title !== "Briefing" || data.briefings.length > 1) && <span className="text-md font-medium text-ink [overflow-wrap:anywhere]">{briefing.title}</span>}
            <State tone={status.tone}>{status.label}</State>
          </p>
          <div className="mt-2 max-w-md">
            <Meter value={progress.answered} max={progress.total} tone={briefing.status === "REVIEWED" ? "ok" : "info"} label="Beantwortete Fragen" />
          </div>
          <p className="mt-1.5 flex flex-wrap gap-x-4 gap-y-0.5 text-sm text-ink-mute">
            <span>
              <span className="num text-ink-soft">
                {progress.answered} von {progress.total}
              </span>{" "}
              Fragen beantwortet
            </span>
            {withClient && progress.requiredOpen.length > 0 && <span className="text-amber">{plural(progress.requiredOpen.length, "Pflichtangabe fehlt", "Pflichtangaben fehlen")}</span>}
            {withClient && progress.toConfirm > 0 && <span>{plural(progress.toConfirm, "übernommene Angabe", "übernommene Angaben")} noch zu bestätigen</span>}
          </p>
          <p className="mt-0.5 flex flex-wrap gap-x-4 gap-y-0.5 text-sm text-ink-mute">
            {briefing.sentAt ? (
              <span>
                Gesendet am <span className="num">{formatDay(toDay(briefing.sentAt))}</span>
              </span>
            ) : (
              <span>Noch nicht an den Kunden gesendet</span>
            )}
            {briefing.submittedAt && (
              <span>
                Abgesendet am <span className="num">{formatDay(toDay(briefing.submittedAt))}</span>
                {submittedBy ? ` von ${submittedBy}` : ""}
              </span>
            )}
            {briefing.status === "REVIEWED" && briefing.reviewedAt && (
              <span>
                Geprüft am <span className="num">{formatDay(toDay(briefing.reviewedAt))}</span>
                {reviewedBy ? ` von ${reviewedBy}` : ""}
              </span>
            )}
          </p>
        </div>
        {canEdit && (
          <div className="flex flex-wrap content-start items-center gap-1.5 lg:justify-end">
            {briefing.status === "DRAFT" && sendDialog(false)}
            {withClient && sendDialog(true)}
            {briefing.status === "SUBMITTED" && (
              <ActionButton action={reviewBriefingAction} fields={version} className="btn btn-primary btn-sm">
                <Icon name="check" size={13} /> Als geprüft markieren
              </ActionButton>
            )}
            {(briefing.status === "SUBMITTED" || briefing.status === "REVIEWED") && (
              <ActionButton action={reopenBriefingAction} fields={version} className="btn btn-quiet btn-sm" confirm="Briefing wieder öffnen? Der Kunde kann seine Angaben dann ändern und muss erneut absenden. Arbeit, die auf das Briefing wartet, gilt bis dahin wieder als blockiert.">
                Wieder öffnen
              </ActionButton>
            )}
          </div>
        )}
      </div>

      <div className="mt-4 border-b border-line">
        {sections.map((section) => {
          const answered = section.questions.filter((q) => isAnswered(answers.get(q.key)?.value)).length;
          return (
            <details key={section.key} open={briefing.status !== "REVIEWED"} className="group border-t border-line">
              <summary className="flex cursor-pointer list-none items-baseline justify-between gap-3 py-2.5 hover:bg-well/60 [&::-webkit-details-marker]:hidden">
                <span className="flex min-w-0 items-baseline gap-2">
                  <Icon name="chevron-right" size={12} className="flex-none translate-y-px text-ink-mute transition-transform group-open:rotate-90" />
                  <span className="label [overflow-wrap:anywhere]">{section.title}</span>
                </span>
                <span className="num flex-none text-sm text-ink-mute">
                  {answered} / {section.questions.length}
                </span>
              </summary>
              <ul className="pb-1">
                {section.questions.map((question) => {
                  const answer = answers.get(question.key);
                  const has = isAnswered(answer?.value);
                  const queries = queriesByKey.get(question.key) ?? [];
                  const openQuery = queries.find((q) => q.status === "OPEN");
                  return (
                    <li
                      key={question.key}
                      id={`frage-${question.key}`}
                      className="scroll-mt-28 grid gap-x-6 gap-y-1 border-t border-line/70 py-2.5 pl-5 data-[hash-target]:bg-cobalt-wash/50 data-[hash-target]:outline data-[hash-target]:outline-1 data-[hash-target]:-outline-offset-1 data-[hash-target]:outline-cobalt-line sm:grid-cols-[minmax(0,17rem)_minmax(0,1fr)]"
                    >
                      <p className="text-sm text-ink-soft [overflow-wrap:anywhere]">
                        {question.label}
                        {question.required && !has && <span className="ml-1.5 text-xs text-amber">Pflicht</span>}
                      </p>
                      <div className="min-w-0">
                        <div className="text-base text-ink">{has ? <Answer question={question} value={answer?.value} files={data.briefingFile} /> : <span className="text-ink-mute">– {briefing.status === "DRAFT" ? "noch nicht gefragt" : "noch nicht beantwortet"}</span>}</div>
                        <div className="mt-0.5 flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-xs text-ink-mute">
                          {has && answer?.prefilled && <span className={answer.confirmed ? undefined : "text-amber"}>{answer.confirmed ? "Aus früherem Auftrag übernommen, bestätigt" : "Aus früherem Auftrag übernommen, noch nicht bestätigt"}</span>}
                          {has && !answer?.prefilled && answer?.updatedBy && (
                            <span>
                              {answer.updatedBy}, <span className="num">{formatDay(toDay(answer.updatedAt))}</span>
                            </span>
                          )}
                          {question.sources.length > 1 && <span className="[overflow-wrap:anywhere]">Gemeinsame Angabe für: {question.sources.join(", ")}</span>}
                          {queries.map((q) => (
                            <a key={q.id} href={`#rueckfrage-${q.id}`} className="link inline-flex items-center gap-1">
                              <Icon name="message" size={11} /> {q.status === "OPEN" ? "Rückfrage offen" : q.status === "ANSWERED" ? "Rückfrage beantwortet" : "Rückfrage geschlossen"}
                            </a>
                          ))}
                          {canEdit && has && !openQuery && (
                            <AskDialog options={ask} trigger="Rückfrage zu dieser Antwort" triggerClassName="link" title="Rückfrage zu dieser Antwort" subject={question.label.slice(0, 160)} briefing={{ briefingId: briefing.id, questionKey: question.key, label: question.label }} />
                          )}
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </details>
          );
        })}
      </div>
    </div>
  );
}

export function BriefingSection({ data, contacts, ask, canEdit }: { data: MaterialPageData; contacts: ContactOption[]; ask: AskOptions; canEdit: boolean }) {
  return (
    <Section id="briefing" className="scroll-mt-28" title="Briefing" description={data.briefings.length > 0 ? "Die Fragen aller Leistungen in einem Briefing. Angaben, die mehrere Leistungen brauchen, werden nur einmal gestellt." : undefined}>
      {data.briefings.length === 0 ? (
        <EmptyState icon="note" title="Für diesen Auftrag gibt es kein Briefing.">
          Ein Briefing entsteht aus den Fragen der Leistungsvorlagen. Einzelne Angaben holen Sie über eine Rückfrage oder eine Materialanforderung ein.
        </EmptyState>
      ) : (
        <div className="space-y-8">
          {data.briefings.map((view, index) => (
            <BriefingBlock key={view.briefing.id} view={view} first={index === 0} data={data} contacts={contacts} ask={ask} canEdit={canEdit} />
          ))}
        </div>
      )}
    </Section>
  );
}
