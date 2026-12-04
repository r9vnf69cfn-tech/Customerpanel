import Link from "next/link";
import type { ReactNode } from "react";
import { ActionForm, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import type { FormActionFn } from "@/lib/action-types";

export interface QueryView {
  id: string;
  subject: string;
  body: string;
  status: "OPEN" | "ANSWERED" | "CLOSED";
  /** Rückfrage der Agentur an den Kunden – sonst eine Frage des Kunden an die Agentur. */
  fromAgency: boolean;
  /** Wer gefragt hat, z. B. „Jonas Meier“ oder der Name des Kontakts. */
  askedBy: string;
  /** Tag der Frage, fertig formatiert. */
  askedOn: string;
  /** An wen die Rückfrage gerichtet ist, wenn nicht an den Betrachter. */
  toName: string | null;
  /** „Erbeten bis …“, fertig formatiert, mit Dringlichkeit. */
  due: { text: string; tone: "bad" | "warn" | "quiet" } | null;
  answer: string | null;
  answeredBy: string | null;
  answeredOn: string | null;
  /** Worauf sich die Rückfrage bezieht (Briefingfrage, Material) – mit Ziel, wenn es woanders liegt. */
  context: { label: string; href: string | null } | null;
}

interface QueryCardProps {
  query: QueryView;
  /** Der Betrachter darf antworten (Adressat oder liefernder Kontakt, nicht in der Vorschau). */
  canAnswer: boolean;
  answerAction: FormActionFn;
  /** Zusätzliches Feld im Antwortformular, mit dem die Angabe im Briefing gleich berichtigt wird (`newValue`). */
  correction?: ReactNode;
  /** Hinweis unter dem Antwortfeld, z. B. dass die Angabe oben direkt geändert werden kann. */
  answerHint?: string;
  /** Das Antwortfeld erhält beim Öffnen den Fokus (Aufruf über den Verweis aus der Benachrichtigung). */
  focus?: boolean;
}

/**
 * Eine Rückfrage mit ihrem Stand. Offene Rückfragen der Agentur tragen das Antwortformular
 * direkt bei sich – der Kunde muss dafür nirgendwohin wechseln.
 */
export function QueryCard({ query, canAnswer, answerAction, correction, answerHint, focus }: QueryCardProps) {
  const open = query.status === "OPEN";
  const mayAnswer = open && query.fromAgency && canAnswer;
  // Hervorgehoben wird nur, was beim Betrachter selbst liegt – nicht die Rückfrage an eine Kollegin.
  const waitsForViewer = mayAnswer && !query.toName;
  const form = (
    <ActionForm action={answerAction} resetOnSuccess className="mt-3 space-y-3">
      <input type="hidden" name="queryId" value={query.id} />
      <TextArea label="Ihre Antwort" name="answer" required rows={3} size="lg" maxLength={5000} hint={answerHint} autoFocus={focus && waitsForViewer} />
      {correction}
      <SubmitButton pendingLabel="Wird gesendet …" className="btn btn-primary btn-lg w-full sm:w-auto">
        Antwort senden
      </SubmitButton>
    </ActionForm>
  );
  return (
    <article id={`rueckfrage-${query.id}`} className={`scroll-mt-6 rounded-md border bg-white px-4 py-3.5 data-[hash-target]:border-cobalt data-[hash-target]:outline-2 data-[hash-target]:outline-cobalt-wash ${waitsForViewer ? "border-amber-line" : "border-line"}`}>
      <p className="text-sm text-ink-mute [overflow-wrap:anywhere]">
        {query.fromAgency ? `Rückfrage von ${query.askedBy}` : `Frage von ${query.askedBy}`}
        {query.fromAgency && query.toName ? ` an ${query.toName}` : ""} · <span className="num">{query.askedOn}</span>
      </p>
      <h3 className="mt-0.5 font-semibold text-ink [overflow-wrap:anywhere]">{query.subject}</h3>
      {query.body && <p className="prose-plain mt-1 text-ink-soft">{query.body}</p>}
      {query.context && (
        <p className="mt-1.5 text-sm text-ink-mute [overflow-wrap:anywhere]">
          Bezieht sich auf:{" "}
          {query.context.href ? (
            <Link href={query.context.href} className="link">
              {query.context.label}
            </Link>
          ) : (
            <span className="text-ink-soft">{query.context.label}</span>
          )}
        </p>
      )}
      {open && query.due && (
        <p className="mt-1.5 text-sm">
          <span className={`num whitespace-normal ${query.due.tone === "bad" ? "font-medium text-red" : query.due.tone === "warn" ? "font-medium text-amber" : "text-ink-mute"}`}>{query.due.text}</span>
        </p>
      )}

      {query.answer ? (
        <div className="mt-3 border-l-2 border-line-strong pl-3">
          <p className="text-sm text-ink-mute">
            Antwort{query.answeredBy ? ` von ${query.answeredBy}` : ""}
            {query.answeredOn && (
              <>
                {" "}
                · <span className="num">{query.answeredOn}</span>
              </>
            )}
          </p>
          <p className="prose-plain mt-0.5 text-ink">{query.answer}</p>
        </div>
      ) : waitsForViewer ? (
        form
      ) : mayAnswer ? (
        // An eine Kollegin oder einen Kollegen gerichtet: Wer mitliefert, darf trotzdem antworten.
        <details className="group mt-2.5">
          <summary className="inline-flex min-h-8 list-none items-center gap-1.5 text-sm text-ink-mute hover:text-ink [&::-webkit-details-marker]:hidden">
            <Icon name="chevron-right" size={12} className="transition-transform group-open:rotate-90" />
            <span className="underline decoration-line-strong underline-offset-4">Selbst antworten</span>
          </summary>
          {form}
        </details>
      ) : open ? (
        <p className="mt-2.5 text-sm text-ink-mute">{query.fromAgency ? (query.toName ? `Liegt bei ${query.toName}.` : "Diese Rückfrage beantwortet ein anderer Kontakt Ihres Unternehmens.") : "Wir antworten Ihnen hier im Portal."}</p>
      ) : (
        <p className="mt-2.5 text-sm text-ink-mute">Erledigt.</p>
      )}
    </article>
  );
}
