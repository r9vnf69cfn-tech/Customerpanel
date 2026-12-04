import Link from "next/link";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionButton, ActionForm, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { EmptyState, Section, State } from "@/components/ui/page";
import { formatDay, relativeDay, toDay } from "@/lib/dates";
import { plural } from "@/lib/format";
import { QUERY_STATUS } from "@/lib/labels";
import { answerQueryAction, closeQueryAction } from "./actions";
import { AskDialog, type AskOptions } from "./ask-dialog";
import type { MaterialPageData } from "./data";
import { TARGET_ROW } from "./material-list";

type Query = MaterialPageData["queries"][number];

/** Wer fragt wen – und bei wem liegt die Rückfrage gerade. */
function parties(q: Query, data: MaterialPageData) {
  const fromClient = !!q.fromContactId;
  const internal = !fromClient && !q.toContactId && !!q.toUserId;
  const from = fromClient ? (data.contactName.get(q.fromContactId!) ?? "Kunde") : q.fromUserId ? (data.userName.get(q.fromUserId) ?? "Agentur") : "Agentur";
  const to = q.toContactId ? (data.contactName.get(q.toContactId) ?? "Kunde") : q.toUserId ? (data.userName.get(q.toUserId) ?? "Agentur") : fromClient ? "die Agentur" : "den Kunden";
  // Offen: Es wartet, wer gefragt wurde. Beantwortet: Wir sehen die Antwort durch und schließen.
  const waitingOnClient = q.status === "OPEN" && !fromClient && !internal;
  return { fromClient, internal, from, to, waitingOnClient };
}

function Reference({ q, data }: { q: Query; data: MaterialPageData }) {
  if (q.briefingId && q.questionKey) {
    return (
      <a href={`#frage-${q.questionKey}`} className="link [overflow-wrap:anywhere]">
        {q.contextLabel ?? "Briefingantwort"}
      </a>
    );
  }
  if (q.materialRequestId) {
    return (
      <a href={`#material-${q.materialRequestId}`} className="link [overflow-wrap:anywhere]">
        {q.contextLabel ?? "Material"}
      </a>
    );
  }
  if (q.taskId) {
    const title = data.taskTitle.get(q.taskId);
    return (
      <Link href={`/auftraege/${q.orderId}/aufgaben?aufgabe=${q.taskId}#aufgabe-${q.taskId}`} className="link [overflow-wrap:anywhere]">
        {title ? `Aufgabe: ${title}` : "Aufgabe"}
      </Link>
    );
  }
  if (q.contextLabel) return <span className="[overflow-wrap:anywhere]">{q.contextLabel}</span>;
  return null;
}

function QueryRow({ q, data, canEdit, today }: { q: Query; data: MaterialPageData; canEdit: boolean; today: Date }) {
  const status = QUERY_STATUS[q.status];
  const { fromClient, internal, from, to, waitingOnClient } = parties(q, data);
  const held = data.held.get(`QUERY:${q.id}`) ?? [];
  const overdue = q.status === "OPEN" && !!q.dueDate && q.dueDate < today;
  const hasReference = !!(q.briefingId || q.materialRequestId || q.taskId || q.contextLabel);
  const accent = q.status === "CLOSED" ? "border-l-transparent" : waitingOnClient ? "border-l-amber-mark" : "border-l-cobalt";

  return (
    <li id={`rueckfrage-${q.id}`} className={`${TARGET_ROW} ${accent}`}>
      <div className="grid gap-x-6 gap-y-3 lg:grid-cols-[minmax(0,1fr)_18rem]">
        <div className="min-w-0">
          <p className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <span className={`text-md [overflow-wrap:anywhere] ${q.status === "CLOSED" ? "text-ink-soft" : "font-medium text-ink"}`}>{q.subject}</span>
            <State tone={status.tone}>{status.label}</State>
            {internal && <span className="text-xs text-ink-mute">intern</span>}
          </p>
          <p className="mt-1 flex flex-wrap gap-x-4 gap-y-0.5 text-sm text-ink-mute">
            <span className="[overflow-wrap:anywhere]">
              {from} an {to}, <span className="num">{formatDay(toDay(q.createdAt))}</span>
            </span>
            {q.dueDate && (
              <span className={overdue ? "font-medium text-red" : undefined}>
                Antwort bis <span className="num">{formatDay(q.dueDate)}</span>
                {q.status === "OPEN" ? ` (${relativeDay(q.dueDate, today)})` : ""}
              </span>
            )}
            {hasReference && (
              <span className="min-w-0">
                Bezug: <Reference q={q} data={data} />
              </span>
            )}
          </p>
          {held.length > 0 && <p className="mt-1 text-sm text-amber [overflow-wrap:anywhere]">Hält auf: {held.join(", ")}</p>}
          <p className="prose-plain mt-2 text-base text-ink [overflow-wrap:anywhere]">{q.body}</p>
          {q.answer && (
            <div className="mt-2 border-l-2 border-line-strong pl-3">
              <p className="label">
                Antwort{q.answeredByLabel ? ` von ${q.answeredByLabel}` : ""}
                {q.answeredAt && (
                  <>
                    , <span className="num">{formatDay(toDay(q.answeredAt))}</span>
                  </>
                )}
              </p>
              <p className="prose-plain mt-0.5 text-base text-ink [overflow-wrap:anywhere]">{q.answer}</p>
            </div>
          )}
        </div>

        {canEdit && q.status !== "CLOSED" && (
          <div className="flex flex-wrap content-start items-center gap-1.5 lg:justify-end">
            {q.status === "OPEN" && (
              <Dialog
                trigger={fromClient ? "Antworten" : "Antwort eintragen"}
                triggerClassName={fromClient ? "btn btn-primary btn-sm" : "btn btn-secondary btn-sm"}
                title={fromClient ? `Antwort an ${from}` : "Antwort eintragen"}
                description={fromClient ? "Der Kunde sieht die Antwort im Portal." : internal ? "Die Antwort bleibt intern." : "Wenn die Antwort am Telefon oder per E-Mail kam. Der Kunde sieht den Eintrag im Portal."}
              >
                <ActionForm action={answerQueryAction}>
                  <input type="hidden" name="orderId" value={q.orderId} />
                  <input type="hidden" name="queryId" value={q.id} />
                  <p className="mb-3 border-l-2 border-line-strong pl-3 text-sm text-ink-soft [overflow-wrap:anywhere]">{q.body}</p>
                  <TextArea label="Antwort" name="answer" required rows={5} maxLength={4000} data-autofocus />
                  {held.length > 0 && <p className="mt-2 text-sm text-ink-mute [overflow-wrap:anywhere]">Danach geht weiter: {held.join(", ")}</p>}
                  <DialogActions>
                    <SubmitButton pendingLabel="Speichert …">{fromClient ? "Antwort senden" : "Antwort festhalten"}</SubmitButton>
                  </DialogActions>
                </ActionForm>
              </Dialog>
            )}
            <ActionButton
              action={closeQueryAction}
              fields={{ orderId: q.orderId, queryId: q.id }}
              className={q.status === "ANSWERED" ? "btn btn-secondary btn-sm" : "btn btn-quiet btn-sm"}
              confirm={q.status === "OPEN" ? `Rückfrage „${q.subject}“ ohne Antwort schließen? Was darauf gewartet hat, läuft dann weiter.` : undefined}
            >
              {q.status === "ANSWERED" ? "Erledigt – schließen" : "Ohne Antwort schließen"}
            </ActionButton>
          </div>
        )}
      </div>
    </li>
  );
}

export function QuerySection({ data, ask, canEdit, today }: { data: MaterialPageData; ask: AskOptions; canEdit: boolean; today: Date }) {
  const byDue = (a: Query, b: Query) => (a.dueDate?.getTime() ?? Infinity) - (b.dueDate?.getTime() ?? Infinity) || b.createdAt.getTime() - a.createdAt.getTime();
  const answered = data.queries.filter((q) => q.status === "ANSWERED");
  const open = data.queries.filter((q) => q.status === "OPEN").sort(byDue);
  const closed = data.queries.filter((q) => q.status === "CLOSED");
  const row = (q: Query) => <QueryRow key={q.id} q={q} data={data} canEdit={canEdit} today={today} />;
  const parts: string[] = [];
  if (open.length > 0) parts.push(`${plural(open.length, "Rückfrage", "Rückfragen")} offen`);
  if (answered.length > 0) parts.push(`${plural(answered.length, "Antwort", "Antworten")} durchzusehen`);

  return (
    <Section
      id="rueckfragen"
      className="scroll-mt-28"
      title="Rückfragen"
      description={data.queries.length === 0 ? undefined : parts.length > 0 ? `${parts.join(", ")}.` : "Alle Rückfragen sind geschlossen."}
      actions={canEdit ? <AskDialog options={ask} trigger={<><Icon name="plus" size={12} /> Rückfrage stellen</>} triggerClassName="btn btn-secondary btn-sm" /> : undefined}
    >
      {data.queries.length === 0 ? (
        <EmptyState icon="message" title="Zu diesem Auftrag gibt es keine Rückfragen.">
          Eine Rückfrage geht an einen Kontakt des Kunden oder an eine Kollegin, hat eine Frist und einen Bezug – und kann eine Aufgabe aufhalten, bis sie beantwortet ist.
        </EmptyState>
      ) : (
        <>
          {answered.length + open.length > 0 && (
            <ul>
              {answered.map(row)}
              {open.map(row)}
            </ul>
          )}
          {closed.length > 0 && (
            <details className="group mt-2">
              <summary className="inline-flex cursor-pointer list-none items-center gap-1.5 py-1.5 text-sm text-ink-mute hover:text-ink [&::-webkit-details-marker]:hidden">
                <Icon name="chevron-right" size={12} className="transition-transform group-open:rotate-90" />
                {plural(closed.length, "geschlossene Rückfrage", "geschlossene Rückfragen")}
              </summary>
              <ul>{closed.map(row)}</ul>
            </details>
          )}
        </>
      )}
    </Section>
  );
}
