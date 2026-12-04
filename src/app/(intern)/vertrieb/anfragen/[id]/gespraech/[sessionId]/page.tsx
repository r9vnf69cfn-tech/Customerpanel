import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ActionButton, ActionForm, Field, SelectField, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { Fact, PageHeader, Section, State } from "@/components/ui/page";
import { companyScope } from "@/lib/access";
import { formatInstant } from "@/lib/dates";
import { db } from "@/lib/db";
import { can, requirePermission } from "@/lib/session";
import { callTakeover, parseGuideQuestions } from "@/server/leads";
import { applyCallAction, saveCallAction } from "../../../../actions";

export const metadata: Metadata = { title: "Gespräch nach Leitfaden" };

type Props = { params: Promise<{ id: string; sessionId: string }> };

/**
 * Gespräch führen: links die Fragen des Leitfadens zum Mitschreiben, rechts, was die Anfrage
 * schon verrät. Nach dem Speichern zeigt die Seite, welche Antworten in die Kundenakte gehen.
 */
export default async function CallPage({ params }: Props) {
  const user = await requirePermission("sales.view");
  const { id, sessionId } = await params;
  const session = await db.callSession.findFirst({ where: { id: sessionId, leadId: id }, include: { guide: { select: { name: true } }, lead: true } });
  if (!session || !session.lead) notFound();
  const lead = session.lead;
  const companyId = lead.companyId ?? session.companyId;
  const [company, conductor, takeover] = await Promise.all([
    companyId ? db.company.findFirst({ where: { AND: [{ id: companyId }, companyScope(user)] }, select: { id: true, name: true } }) : null,
    db.user.findUnique({ where: { id: session.conductedById }, select: { name: true } }),
    callTakeover(session.id),
  ]);
  const questions = parseGuideQuestions(session.guideSnapshot);
  const answers = (session.answers as Record<string, string> | null) ?? {};
  const applied = !!session.appliedAt;
  const mayManage = can(user, "sales.manage") && lead.status !== "MERGED";
  const editable = mayManage && !applied;
  const formAnswers = lead.answers && typeof lead.answers === "object" && !Array.isArray(lead.answers) ? Object.entries(lead.answers as Record<string, unknown>).filter(([, v]) => typeof v === "string" && v) : [];
  const toFile = takeover.filter((t) => t.target === "FACT");

  return (
    <div>
      <Link href={`/vertrieb/anfragen/${lead.id}`} className="mb-4 inline-flex items-center gap-1.5 text-sm text-ink-mute hover:text-ink">
        <Icon name="arrow-left" size={12} /> Anfrage {lead.companyName}
      </Link>
      <PageHeader
        eyebrow={
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span>Gespräch nach Leitfaden</span>
            {applied ? <State tone="ok">In die Kundenakte übernommen</State> : <State tone="open">Wird mitgeschrieben</State>}
          </span>
        }
        title={session.guide.name}
        description={`${lead.companyName}${lead.contactName ? ` · ${lead.contactName}` : ""} · ${formatInstant(session.conductedAt)} · ${conductor?.name ?? "–"}`}
      />

      <div className="grid gap-x-12 gap-y-9 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="min-w-0 space-y-9">
          {editable ? (
            <ActionForm action={saveCallAction} draftKey={`gespraech:${session.id}`} className="max-w-2xl space-y-5">
              <input type="hidden" name="sessionId" value={session.id} />
              {questions.map((question, index) => {
                const hint = question.factKey ? "Geht in die Kundenakte und wird im Briefing zur Bestätigung angeboten." : undefined;
                const label = `${index + 1}. ${question.label}`;
                const name = `a:${question.key}`;
                if (question.type === "select") {
                  return (
                    <SelectField key={question.key} label={label} name={name} defaultValue={answers[question.key] ?? ""} hint={hint}>
                      <option value="">Noch offen</option>
                      {(question.options ?? []).map((option) => (
                        <option key={option} value={option}>
                          {option}
                        </option>
                      ))}
                    </SelectField>
                  );
                }
                if (question.type === "textarea") return <TextArea key={question.key} label={label} name={name} defaultValue={answers[question.key] ?? ""} rows={3} maxLength={4000} hint={hint} data-autofocus={index === 0 ? true : undefined} />;
                return <Field key={question.key} label={label} name={name} defaultValue={answers[question.key] ?? ""} maxLength={4000} hint={hint} />;
              })}
              <TextArea label="Notizen zum Gespräch" name="notes" defaultValue={session.notes ?? ""} rows={3} maxLength={5000} hint="Bleibt intern an der Anfrage." />
              <div className="flex flex-wrap items-center gap-3">
                <SubmitButton>Antworten speichern</SubmitButton>
                <span className="text-sm text-ink-mute">Ungespeicherte Eingaben bleiben in diesem Browser erhalten.</span>
              </div>
            </ActionForm>
          ) : (
            <dl className="max-w-2xl border-t border-line">
              {questions.map((question, index) => (
                <div key={question.key} className="border-b border-line py-3">
                  <dt className="text-sm text-ink-mute [overflow-wrap:anywhere]">
                    {index + 1}. {question.label}
                  </dt>
                  <dd className="mt-0.5 whitespace-pre-line text-md text-ink [overflow-wrap:anywhere]">{answers[question.key] || <span className="text-ink-faint">–</span>}</dd>
                </div>
              ))}
              {session.notes && (
                <div className="border-b border-line py-3">
                  <dt className="text-sm text-ink-mute">Notizen zum Gespräch</dt>
                  <dd className="mt-0.5 whitespace-pre-line text-md text-ink [overflow-wrap:anywhere]">{session.notes}</dd>
                </div>
              )}
            </dl>
          )}

          <Section id="uebernahme" title="Übernahme in die Kundenakte" description={applied ? `Übernommen am ${formatInstant(session.appliedAt)}.` : "Gespeicherte Antworten und wohin sie gehen. Erst mit der Übernahme stehen sie in der Kundenakte."} className="max-w-2xl">
            {takeover.length === 0 ? (
              <p className="text-sm text-ink-mute">Noch keine Antwort gespeichert.</p>
            ) : (
              <ul className="border-t border-line">
                {takeover.map((entry) => (
                  <li key={entry.key} className="grid gap-x-5 gap-y-0.5 border-b border-line py-2.5 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
                    <div className="min-w-0">
                      <p className="text-sm text-ink-mute [overflow-wrap:anywhere]">{entry.label}</p>
                      <p className="text-base text-ink [overflow-wrap:anywhere]">{entry.value}</p>
                    </div>
                    <p className={`flex items-start gap-1.5 text-sm ${entry.target === "FACT" ? "text-ink-soft" : "text-ink-mute"}`}>
                      <Icon name={entry.target === "FACT" ? "arrow-right" : entry.target === "KEPT" ? "lock" : "note"} size={13} className="mt-0.5 flex-none" />
                      <span className="min-w-0 [overflow-wrap:anywhere]">{applied && entry.target === "FACT" ? "steht als gemeinsame Angabe in der Kundenakte" : entry.note}</span>
                    </p>
                  </li>
                ))}
              </ul>
            )}
            {!applied &&
              mayManage &&
              (company ? (
                <div className="mt-4 flex flex-wrap items-center gap-3">
                  <ActionButton action={applyCallAction} fields={{ sessionId: session.id }} className="btn btn-primary" disabled={takeover.length === 0} confirm={`${toFile.length === 0 ? "Keine Antwort betrifft eine gemeinsame Angabe. Das Gespräch" : `${toFile.length} ${toFile.length === 1 ? "Angabe geht" : "Angaben gehen"} in die Kundenakte von ${company.name}. Das Gespräch`} lässt sich danach nicht mehr ändern. Fortfahren?`}>
                    Antworten in die Kundenakte übernehmen
                  </ActionButton>
                  <span className="text-sm text-ink-mute [overflow-wrap:anywhere]">Kunde: {company.name}</span>
                </div>
              ) : (
                <p className="notice notice-warn mt-4 text-sm">
                  Der Anfrage ist noch kein Kunde zugeordnet.{" "}
                  <Link href={`/vertrieb/anfragen/${lead.id}#kunde`} className="link">
                    Kunden anlegen oder zuordnen
                  </Link>{" "}
                  – danach lassen sich die Antworten übernehmen.
                </p>
              ))}
            {applied && company && (
              <p className="mt-3 text-sm">
                <Link href={`/kunden/${company.id}/wissen`} className="link">
                  Gemeinsame Angaben von {company.name} ansehen
                </Link>
              </p>
            )}
          </Section>
        </div>

        <aside className="min-w-0">
          <Section title="Aus der Anfrage">
            {lead.message && <p className="whitespace-pre-line text-base text-ink-soft [overflow-wrap:anywhere]">{lead.message}</p>}
            <dl className="mt-3 space-y-2.5">
              <Fact label="Gewünschte Leistungen">{lead.services.length > 0 ? lead.services.join(", ") : "–"}</Fact>
              <Fact label="Budgetrahmen">{lead.budgetRange ?? "–"}</Fact>
              <Fact label="Gewünschter Start">{lead.desiredStart ?? "–"}</Fact>
              <Fact label="Herkunft">{lead.source}</Fact>
              {formAnswers.map(([question, answer]) => (
                <Fact key={question} label={question}>
                  {String(answer)}
                </Fact>
              ))}
            </dl>
          </Section>
        </aside>
      </div>
    </div>
  );
}
