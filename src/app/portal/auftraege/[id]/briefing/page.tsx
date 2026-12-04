import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { answerText, fileIds, isAnswered, isVisible, type PortalQuestion, type PortalSection } from "@/components/portal/briefing-logic";
import { FileLink } from "@/components/portal/file-link";
import { QueryCard } from "@/components/portal/query-card";
import { PORTAL_BRIEFING_STATE, wordingOf } from "@/components/portal/wording";
import { Icon } from "@/components/ui/icons";
import { EmptyState, State } from "@/components/ui/page";
import { portalOrderScope } from "@/lib/access";
import { formatDay, toDay } from "@/lib/dates";
import { db } from "@/lib/db";
import { param, type RawParams } from "@/lib/params";
import { getAgency } from "@/lib/settings";
import { briefingSections } from "@/server/onboarding";
import { answerQueryAction } from "../../../actions";
import { getOrder, orderQueries, type PortalQuery } from "../../../data";
import { BriefingForm, type BriefingAnswerState, type BriefingFile } from "./briefing-form";

export const metadata: Metadata = { title: "Briefing" };

/** Eingabefeld, mit dem eine Angabe bei der Antwort auf eine Rückfrage gleich berichtigt wird. */
function CorrectionField({ question, current }: { question: PortalQuestion; current: string }) {
  if (question.type === "file") return null;
  const label = "Angabe berichtigen";
  const hint = `Nur ausfüllen, wenn sich Ihre Angabe ändert.${current ? ` Bisher: „${current.length > 80 ? `${current.slice(0, 80)}…` : current}“` : ""}`;
  const id = `berichtigung-${question.key}`;
  const shell = (control: ReactNode) => (
    <div className="min-w-0">
      <label htmlFor={question.type === "multiselect" ? undefined : id} id={`${id}-titel`} className="mb-1 block text-sm font-medium text-ink-soft">
        {label} <span className="font-normal text-ink-mute">(freiwillig)</span>
      </label>
      {control}
      <p id={`${id}-hinweis`} className="mt-1 text-sm text-ink-mute [overflow-wrap:anywhere]">
        {hint}
      </p>
    </div>
  );
  switch (question.type) {
    case "textarea":
      return shell(<textarea id={id} name="newValue" rows={3} maxLength={5000} className="input input-lg" aria-describedby={`${id}-hinweis`} />);
    case "select":
    case "yesno":
      return shell(
        <select id={id} name="newValue" className="input input-lg" defaultValue="" aria-describedby={`${id}-hinweis`}>
          <option value="">Unverändert lassen</option>
          {(question.type === "yesno" ? ["ja", "nein"] : (question.options ?? [])).map((option) => (
            <option key={option} value={option}>
              {question.type === "yesno" ? (option === "ja" ? "Ja" : "Nein") : option}
            </option>
          ))}
        </select>,
      );
    case "multiselect":
      return shell(
        <div role="group" aria-labelledby={`${id}-titel`} aria-describedby={`${id}-hinweis`} className="grid gap-2 sm:grid-cols-2">
          {(question.options ?? []).map((option) => (
            <label key={option} className="flex min-h-11 cursor-pointer items-center gap-3 rounded-md border border-line-input bg-white px-3.5 py-2 has-[:checked]:border-cobalt has-[:checked]:bg-cobalt-wash">
              <input type="checkbox" className="check" name="newValue[]" value={option} />
              <span className="min-w-0 [overflow-wrap:anywhere]">{option}</span>
            </label>
          ))}
        </div>,
      );
    default:
      return shell(<input id={id} name="newValue" type={question.type === "date" ? "date" : question.type === "url" ? "url" : "text"} inputMode={question.type === "number" ? "decimal" : undefined} maxLength={question.type === "date" ? undefined : 500} placeholder={question.type === "url" ? "https://" : undefined} className={`input input-lg ${question.type === "number" || question.type === "date" ? "num" : ""}`} aria-describedby={`${id}-hinweis`} />);
  }
}

/**
 * Briefing im Kundenportal. Solange es offen ist und der Kontakt liefern darf, erscheint der
 * Assistent; danach – oder für Kontakte ohne diese Befugnis – der Stand zum Nachlesen.
 * `?frage=<Kennung>` öffnet genau die Frage, zu der eine Rückfrage gestellt wurde.
 */
export default async function PortalBriefingPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<RawParams> }) {
  const { id } = await params;
  const sp = await searchParams;
  const order = await getOrder(id);
  const { viewer, rights } = order;
  const base = `/portal/auftraege/${order.id}`;

  const briefings = await db.briefing.findMany({ where: { orderId: order.id, order: portalOrderScope(viewer), status: { not: "DRAFT" } }, orderBy: { createdAt: "desc" }, include: { answers: true } });
  // Ein offenes Briefing geht vor; sonst das jüngste.
  const briefing = briefings.find((b) => b.status === "SENT" || b.status === "IN_PROGRESS") ?? briefings[0];
  if (!briefing) {
    return (
      <EmptyState icon="list" title="Für diesen Auftrag gibt es noch kein Briefing" action={<Link href={base} className="btn btn-secondary">Zur Auftragsübersicht</Link>}>
        Sobald wir Angaben von Ihnen brauchen, finden Sie die Fragen hier. Sie erhalten dann eine Nachricht.
      </EmptyState>
    );
  }

  const sections: PortalSection[] = briefingSections(briefing.definition).map((s) => ({
    key: s.key,
    title: s.title,
    description: s.description,
    questions: s.questions.map((q) => ({ key: q.key, label: q.label, help: q.help, example: q.example, type: q.type, options: q.options, required: q.required, dependsOn: q.dependsOn, sources: q.sources ?? [] })),
  }));
  const questions = sections.flatMap((s) => s.questions);
  const answerOf = new Map(briefing.answers.map((a) => [a.questionKey, a]));
  const values = new Map(briefing.answers.map((a) => [a.questionKey, a.value as unknown]));

  // Dateien aus Dateiantworten – nur solche, die dieser Kontakt auch öffnen darf.
  const wantedFiles = questions.filter((q) => q.type === "file").flatMap((q) => fileIds(values.get(q.key)));
  const fileRows = wantedFiles.length
    ? await db.fileAsset.findMany({
        where: { id: { in: wantedFiles }, orderId: order.id, order: portalOrderScope(viewer), deletedAt: null, OR: [{ uploadedByContactId: viewer.contactId }, { visibility: "CLIENT", publishedAt: { not: null } }] },
        select: { id: true, originalName: true, mimeType: true, sizeBytes: true, materialRequestId: true },
      })
    : [];
  const files: Record<string, BriefingFile> = Object.fromEntries(fileRows.map((f) => [f.id, { id: f.id, originalName: f.originalName, mimeType: f.mimeType, sizeBytes: f.sizeBytes, delivered: !!f.materialRequestId }]));

  const queryRows = await orderQueries(order, { briefingId: briefing.id });
  const queries: Record<string, PortalQuery[]> = {};
  for (const q of queryRows) {
    if (!q.questionKey) continue;
    // Die Rückfrage steht direkt an ihrer Frage – der Verweis dorthin entfällt.
    (queries[q.questionKey] ??= []).push({ ...q, context: null });
  }

  const requested = param(sp, "frage") ?? null;
  const focusKey = requested && questions.some((q) => q.key === requested) ? requested : null;
  const open = briefing.status === "SENT" || briefing.status === "IN_PROGRESS";
  const state = wordingOf(PORTAL_BRIEFING_STATE, briefing.status);

  if (open && rights.canProvideMaterial) {
    const counts = (key: string) => {
      const a = answerOf.get(key);
      return !!a && isAnswered(a.value) && (!a.prefilled || a.confirmed);
    };
    const firstOpen = sections.findIndex((s) => s.questions.some((q) => q.required && isVisible(q, values) && !counts(q.key)));
    const stepParam = param(sp, "abschnitt");
    let initialStep: number;
    if (focusKey) initialStep = sections.findIndex((s) => s.questions.some((q) => q.key === focusKey));
    else if (stepParam === "pruefen") initialStep = sections.length;
    else if (stepParam && /^\d+$/.test(stepParam) && Number(stepParam) >= 1 && Number(stepParam) <= sections.length) initialStep = Number(stepParam) - 1;
    // Später weitermachen: dort, wo noch eine Pflichtangabe fehlt – sonst bei der Prüfung.
    else initialStep = briefing.answers.length === 0 ? 0 : firstOpen >= 0 ? firstOpen : sections.length;

    const agency = await getAgency();
    const answers: Record<string, BriefingAnswerState> = Object.fromEntries(briefing.answers.map((a) => [a.questionKey, { value: a.value as unknown, prefilled: a.prefilled, confirmed: a.confirmed, updatedAt: a.updatedAt.toISOString() }]));
    return (
      <BriefingForm
        key={briefing.id}
        briefingId={briefing.id}
        orderId={order.id}
        sections={sections}
        answers={answers}
        files={files}
        queries={queries}
        initialStep={initialStep}
        focusKey={focusKey}
        intro={agency.portalTexts.briefingIntro}
        readOnly={viewer.preview}
      />
    );
  }

  // ── Zum Nachlesen ────────────────────────────────────────────────────────
  const [submitter, fillers] = await Promise.all([
    briefing.submittedByContactId ? db.contact.findFirst({ where: { id: briefing.submittedByContactId, companyId: viewer.companyId }, select: { firstName: true, lastName: true } }) : null,
    open ? db.orderContact.findMany({ where: { orderId: order.id, portalAccess: true, canProvideMaterial: true, contact: { archivedAt: null } }, select: { contact: { select: { firstName: true, lastName: true } } } }) : [],
  ]);
  const fillerNames = fillers.map((f) => `${f.contact.firstName} ${f.contact.lastName}`).join(", ");
  const answered = questions.filter((q) => isVisible(q, values) && isAnswered(values.get(q.key))).length;
  const total = questions.filter((q) => isVisible(q, values)).length;

  return (
    <div className="max-w-2xl">
      <section aria-labelledby="briefing-stand">
        <p className="label flex flex-wrap items-center gap-x-3 gap-y-1">
          <span>Briefing</span>
          <State tone={state.tone}>{state.label}</State>
        </p>
        <h2 id="briefing-stand" className="statement mt-2 text-2xl sm:text-3xl">
          {briefing.status === "REVIEWED" ? "Ihre Angaben sind geprüft." : briefing.status === "SUBMITTED" ? "Ihr Briefing ist bei uns." : "Das Briefing wird gerade ausgefüllt."}
        </h2>
        <p className="mt-2 text-ink-soft">
          {briefing.status === "REVIEWED"
            ? `Geprüft am ${formatDay(briefing.reviewedAt ? toDay(briefing.reviewedAt) : null)}. Wir arbeiten mit diesen Angaben.`
            : briefing.status === "SUBMITTED"
              ? `Abgesendet am ${formatDay(briefing.submittedAt ? toDay(briefing.submittedAt) : null)}${submitter ? ` von ${submitter.firstName} ${submitter.lastName}` : ""}. Wir prüfen Ihre Angaben und melden uns, falls etwas unklar ist.`
              : fillerNames
                ? `${answered} von ${total} Fragen sind beantwortet. Ausfüllen und absenden ${fillers.length === 1 ? "kann" : "können"} ${fillerNames}.`
                : `${answered} von ${total} Fragen sind beantwortet.`}
        </p>
        {!open && <p className="mt-1.5 text-sm text-ink-mute">Wenn sich etwas geändert hat, schreiben Sie uns über „Frage stellen“ in der Auftragsübersicht.</p>}
      </section>

      {sections.map((section) => {
        const visible = section.questions.filter((q) => isVisible(q, values));
        if (visible.length === 0) return null;
        return (
          <section key={section.key} className="mt-8" aria-label={section.title}>
            <h3 className="border-b border-line-strong pb-1.5 text-md font-semibold [overflow-wrap:anywhere]">{section.title}</h3>
            <dl>
              {visible.map((q) => {
                const value = values.get(q.key);
                const ids = q.type === "file" ? fileIds(value) : [];
                const shown = ids.filter((fileId) => files[fileId]);
                const hidden = ids.length - shown.length;
                const related = queries[q.key] ?? [];
                const text = answerText(q, value);
                return (
                  <div key={q.key} id={`frage-${q.key}`} className={`scroll-mt-4 border-b border-line py-3 ${focusKey === q.key ? "-mx-3 rounded-md border-b-transparent bg-cobalt-wash px-3" : ""}`}>
                    <dt className="text-sm text-ink-mute [overflow-wrap:anywhere]">{q.label}</dt>
                    <dd className="mt-0.5 min-w-0">
                      {!isAnswered(value) ? (
                        <span className="text-ink-faint">Keine Angabe</span>
                      ) : q.type === "file" ? (
                        <div className="mt-1 space-y-2">
                          {shown.map((fileId) => (
                            <FileLink key={fileId} file={files[fileId]} preview={viewer.preview} />
                          ))}
                          {hidden > 0 && <p className="text-sm text-ink-mute">{hidden === 1 ? "Eine Datei liegt uns vor." : `${hidden} Dateien liegen uns vor.`}</p>}
                        </div>
                      ) : (
                        <span className="prose-plain text-ink">{text}</span>
                      )}
                      {related.length > 0 && (
                        <div className="mt-2.5 space-y-3">
                          {related.map((query) => (
                            <QueryCard
                              key={query.id}
                              query={query}
                              canAnswer={query.canAnswer}
                              answerAction={answerQueryAction}
                              focus={focusKey === q.key}
                              // Nach dem Absenden ändert der Kunde eine Angabe nur noch auf diesem Weg.
                              correction={!open && query.canAnswer ? <CorrectionField question={q} current={text} /> : undefined}
                            />
                          ))}
                        </div>
                      )}
                    </dd>
                  </div>
                );
              })}
            </dl>
          </section>
        );
      })}

      <p className="mt-6">
        <Link href={base} className="btn btn-secondary">
          <Icon name="arrow-left" size={13} /> Zur Auftragsübersicht
        </Link>
      </p>
    </div>
  );
}
