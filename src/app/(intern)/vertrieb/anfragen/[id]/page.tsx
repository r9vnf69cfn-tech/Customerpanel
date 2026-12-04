import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionButton, ActionForm, CheckField, Field, SelectField, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { Fact, PageHeader, Section, State } from "@/components/ui/page";
import { ActivityFeed } from "@/components/ui/timeline";
import { companyScope } from "@/lib/access";
import { formatDay, formatInstant, isoDay, relativeDay, toDay, today as todayFn } from "@/lib/dates";
import { db } from "@/lib/db";
import { COMPANY_STATUS, LEAD_STATUS, QUOTE_STATUS } from "@/lib/labels";
import { formatMoney } from "@/lib/money";
import { quoteTotals } from "@/lib/quote-calc";
import { can, requirePermission } from "@/lib/session";
import { BUDGET_RANGES, findLeadDuplicates, INQUIRY_SERVICES, stageSince } from "@/server/leads";
import { addLeadEntryAction, assignCompanyAction, createCompanyAction, markSpamAction, mergeLeadsAction, moveLeadFormAction, reopenLeadAction, startCallAction, updateLeadDetailsAction, updateLeadStepAction } from "../../actions";
import { getLeadFacets, getLostReasons, getSalesPeople, getStages } from "../../data";

type Props = { params: Promise<{ id: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { id } = await params;
  const lead = await db.lead.findUnique({ where: { id }, select: { companyName: true } });
  return { title: lead ? `Anfrage ${lead.companyName}` : "Anfrage" };
}

export default async function LeadPage({ params }: Props) {
  const user = await requirePermission("sales.view");
  const { id } = await params;
  const lead = await db.lead.findUnique({ where: { id }, include: { stage: true, owner: { select: { id: true, name: true } }, lostReason: true } });
  if (!lead) notFound();
  const today = todayFn();
  const mayManage = can(user, "sales.manage") && lead.status !== "MERGED";
  const mayCreateCustomer = mayManage && can(user, "customers.manage");
  const scope = companyScope(user);

  const [stages, lostReasons, people, facets, duplicates, since, company, quotes, sessions, guides, activities, mergedInto, mergedFrom, companies] = await Promise.all([
    getStages(),
    getLostReasons(),
    getSalesPeople(),
    getLeadFacets(),
    lead.status === "MERGED" || lead.status === "SPAM" ? Promise.resolve({ leads: [], companies: [] }) : findLeadDuplicates(lead.id),
    stageSince([lead]),
    // Den zugeordneten Kunden zeigt die Seite nur, wenn er im Zugriff des Betrachters liegt.
    lead.companyId ? db.company.findFirst({ where: { AND: [{ id: lead.companyId }, scope] }, select: { id: true, name: true, number: true, status: true, contacts: { where: { archivedAt: null }, orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }], select: { id: true, firstName: true, lastName: true, email: true } } } }) : null,
    db.quote.findMany({ where: { AND: [{ leadId: lead.id }, { company: { is: scope } }] }, orderBy: { createdAt: "desc" }, select: { id: true, number: true, title: true, status: true, versions: { orderBy: { versionNo: "desc" }, select: { versionNo: true, status: true, validUntil: true, confirmedNetCents: true, confirmedMonthlyNetCents: true, items: true } } } }),
    db.callSession.findMany({ where: { leadId: lead.id }, orderBy: { conductedAt: "desc" }, include: { guide: { select: { name: true } } } }),
    db.callGuide.findMany({ where: { active: true }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
    db.activity.findMany({ where: { leadId: lead.id }, orderBy: { occurredAt: "desc" }, take: 60 }),
    lead.mergedIntoId ? db.lead.findUnique({ where: { id: lead.mergedIntoId }, select: { id: true, companyName: true } }) : null,
    db.lead.findMany({ where: { mergedIntoId: lead.id }, orderBy: { createdAt: "desc" }, select: { id: true, companyName: true, createdAt: true, source: true } }),
    mayManage && !lead.companyId ? db.company.findMany({ where: { AND: [scope, { archivedAt: null }] }, orderBy: { name: "asc" }, take: 500, select: { id: true, name: true, number: true } }) : [],
  ]);
  const conductors = new Map((await db.user.findMany({ where: { id: { in: [...new Set(sessions.map((s) => s.conductedById))] } }, select: { id: true, name: true } })).map((u) => [u.id, u.name]));
  const state = LEAD_STATUS[lead.status];
  const answers = lead.answers && typeof lead.answers === "object" && !Array.isArray(lead.answers) ? Object.entries(lead.answers as Record<string, unknown>).filter(([, v]) => typeof v === "string" && v) : [];
  const openStages = stages.filter((s) => s.kind === "OPEN");
  const wonStage = stages.find((s) => s.kind === "WON");
  const lostStages = stages.filter((s) => s.kind === "LOST");
  const activeReasons = lostReasons.filter((r) => r.active || r.id === lead.lostReasonId);
  const followLate = lead.status === "OPEN" && !!lead.followUpAt && lead.followUpAt < today;
  const serviceOptions = [...new Set([...INQUIRY_SERVICES.map((s) => s.label), ...facets.services, ...lead.services])];
  const openQuote = quotes.find((q) => q.status === "DRAFT" || q.status === "SENT");
  const pendingCalls = sessions.filter((s) => !s.appliedAt);
  const companyHidden = !!lead.companyId && !company;

  return (
    <div>
      <Link href="/vertrieb" className="mb-4 inline-flex items-center gap-1.5 text-sm text-ink-mute hover:text-ink">
        <Icon name="arrow-left" size={12} /> Pipeline
      </Link>
      <PageHeader
        eyebrow={
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span>Anfrage</span>
            <State tone={state.tone}>{lead.status === "OPEN" ? lead.stage.name : state.label}</State>
          </span>
        }
        title={lead.companyName}
        description={[lead.contactName, lead.email, lead.phone].filter(Boolean).join(" · ") || undefined}
        actions={
          mayManage &&
          (lead.status === "OPEN" ? (
            <>
              {lostStages.length > 0 && (
                <Dialog trigger="Als verloren markieren" triggerClassName="btn btn-quiet" title="Als verloren markieren" description="Der Verlustgrund geht in die Vertriebsauswertung ein.">
                  <ActionForm action={moveLeadFormAction} className="space-y-4">
                    <input type="hidden" name="leadId" value={lead.id} />
                    {lostStages.length === 1 ? (
                      <input type="hidden" name="stageId" value={lostStages[0].id} />
                    ) : (
                      <SelectField label="Phase" name="stageId" defaultValue={lostStages[0].id}>
                        {lostStages.map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.name}
                          </option>
                        ))}
                      </SelectField>
                    )}
                    <SelectField label="Verlustgrund" name="lostReasonId" required defaultValue="" data-autofocus>
                      <option value="" disabled>
                        Bitte wählen
                      </option>
                      {activeReasons.map((r) => (
                        <option key={r.id} value={r.id}>
                          {r.label}
                        </option>
                      ))}
                    </SelectField>
                    <TextArea label="Anmerkung" name="lostNote" rows={2} maxLength={500} hint="Zum Beispiel, wann sich ein neuer Anlauf lohnt." />
                    <DialogActions>
                      <SubmitButton className="btn btn-danger">Als verloren markieren</SubmitButton>
                    </DialogActions>
                  </ActionForm>
                </Dialog>
              )}
              {openQuote ? (
                <Link href={`/vertrieb/angebote/${openQuote.id}`} className="btn btn-primary">
                  Angebot {openQuote.number} öffnen
                </Link>
              ) : (
                <Link href={`/vertrieb/angebote/neu?anfrage=${lead.id}`} className="btn btn-primary">
                  <Icon name="plus" size={14} /> Angebot anlegen
                </Link>
              )}
            </>
          ) : (
            <ActionButton action={reopenLeadAction} fields={{ leadId: lead.id }} className="btn btn-secondary" confirm="Die Anfrage wieder öffnen? Sie steht dann in der ersten offenen Phase.">
              Wieder öffnen
            </ActionButton>
          ))
        }
      />

      {lead.status === "MERGED" && (
        <p className="notice notice-info mb-6">
          Diese Anfrage wurde zusammengeführt{mergedInto ? " mit " : "."}
          {mergedInto && (
            <Link href={`/vertrieb/anfragen/${mergedInto.id}`} className="link">
              der Anfrage von {mergedInto.companyName}
            </Link>
          )}
          {mergedInto && ". Verlauf, Gespräche und Angebote stehen dort."}
        </p>
      )}
      {lead.status === "LOST" && (
        <p className="notice notice-bad mb-6">
          Verloren{lead.closedAt ? ` am ${formatDay(toDay(lead.closedAt))}` : ""} – {lead.lostReason?.label ?? "ohne Verlustgrund"}
          {lead.lostNote ? `: ${lead.lostNote}` : "."}
        </p>
      )}

      <div className="grid gap-x-12 gap-y-9 lg:grid-cols-[minmax(0,1fr)_21rem]">
        <div className="min-w-0 space-y-9">
          {lead.status === "OPEN" && (
            <section aria-labelledby="naechster-schritt">
              <p className="label" id="naechster-schritt">
                Nächster Schritt
              </p>
              {lead.nextStep ? <p className="statement mt-1.5 text-xl [overflow-wrap:anywhere] sm:text-2xl">{lead.nextStep}</p> : <p className="mt-1.5 text-lg text-amber">Kein nächster Schritt festgelegt.</p>}
              <p className={`mt-1 text-base ${followLate ? "font-medium text-red" : "text-ink-mute"}`}>
                {lead.followUpAt ? (
                  <span className="num whitespace-normal">
                    Wiedervorlage am {formatDay(lead.followUpAt)} · {relativeDay(lead.followUpAt, today)}
                  </span>
                ) : (
                  "Ohne Wiedervorlage – die Anfrage erscheint nicht in „Heute“."
                )}
              </p>

              <ol className="mt-4 flex flex-wrap items-center gap-x-1 gap-y-1.5 text-sm" aria-label="Phase">
                {openStages.map((stage, index) => (
                  <li key={stage.id} className="flex items-center gap-1">
                    {index > 0 && <Icon name="chevron-right" size={11} className="text-ink-faint" />}
                    {stage.id === lead.stageId ? (
                      <span className="rounded-sm bg-cobalt-wash px-2 py-1 font-semibold text-cobalt-deep" aria-current="step">
                        {stage.name}
                      </span>
                    ) : mayManage ? (
                      <ActionButton action={moveLeadFormAction} fields={{ leadId: lead.id, stageId: stage.id }} className="rounded-sm px-2 py-1 text-ink-mute hover:bg-well hover:text-ink" title={`In „${stage.name}“ verschieben`}>
                        {stage.name}
                      </ActionButton>
                    ) : (
                      <span className="px-2 py-1 text-ink-mute">{stage.name}</span>
                    )}
                  </li>
                ))}
                {mayManage && wonStage && (
                  <li className="flex items-center gap-1">
                    <Icon name="chevron-right" size={11} className="text-ink-faint" />
                    <ActionButton action={moveLeadFormAction} fields={{ leadId: lead.id, stageId: wonStage.id }} className="rounded-sm px-2 py-1 text-ink-mute hover:bg-green-wash hover:text-green" confirm="Als gewonnen markieren? Üblicherweise geschieht das mit der Annahme des Angebots.">
                      {wonStage.name}
                    </ActionButton>
                  </li>
                )}
              </ol>
              <p className="num mt-1 text-sm text-ink-mute">In dieser Phase {relativeDay(toDay(since.get(lead.id) ?? lead.createdAt), today, "since")}</p>

              {mayManage && (
                <ActionForm action={updateLeadStepAction} className="mt-5 grid gap-x-4 gap-y-3 border-t border-line pt-4 sm:grid-cols-2 xl:grid-cols-[minmax(0,2fr)_10.5rem_minmax(0,1fr)_9rem_auto] xl:items-end">
                  <input type="hidden" name="leadId" value={lead.id} />
                  <Field label="Nächster Schritt" name="nextStep" defaultValue={lead.nextStep ?? ""} maxLength={200} size="sm" />
                  <Field label="Wiedervorlage" name="followUpAt" type="date" defaultValue={isoDay(lead.followUpAt)} size="sm" />
                  <SelectField label="Verantwortlich" name="ownerId" defaultValue={lead.ownerId ?? ""} size="sm">
                    <option value="">Niemand</option>
                    {[...people, ...(lead.owner && !people.some((p) => p.id === lead.owner!.id) ? [lead.owner] : [])].map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </SelectField>
                  <Field label="Schätzwert netto" name="valueCents" defaultValue={lead.valueCents !== null ? formatMoney(lead.valueCents).replace(/\s?€/, "") : ""} inputMode="decimal" size="sm" />
                  <SubmitButton className="btn btn-secondary btn-sm">Speichern</SubmitButton>
                </ActionForm>
              )}
            </section>
          )}

          <Section
            title="Anliegen"
            actions={
              mayManage && (
                <Dialog trigger={<><Icon name="edit" size={13} /> Angaben bearbeiten</>} triggerClassName="btn btn-quiet btn-sm" title="Angaben der Anfrage" wide>
                  <ActionForm action={updateLeadDetailsAction} className="grid gap-x-4 gap-y-4 sm:grid-cols-2">
                    <input type="hidden" name="leadId" value={lead.id} />
                    <Field label="Firma oder Name" name="companyName" defaultValue={lead.companyName} required maxLength={160} data-autofocus />
                    <Field label="Ansprechperson" name="contactName" defaultValue={lead.contactName} maxLength={120} />
                    <Field label="E-Mail" name="email" type="email" defaultValue={lead.email ?? ""} maxLength={200} />
                    <Field label="Telefon" name="phone" defaultValue={lead.phone ?? ""} maxLength={60} />
                    <Field label="Website" name="website" defaultValue={lead.website ?? ""} maxLength={200} />
                    <Field label="Herkunft" name="source" defaultValue={lead.source} required maxLength={80} list="herkunft-liste" />
                    <datalist id="herkunft-liste">
                      {facets.sources.map((s) => (
                        <option key={s} value={s} />
                      ))}
                    </datalist>
                    <fieldset className="sm:col-span-2">
                      <legend className="label mb-1.5">Gewünschte Leistungen</legend>
                      <div className="flex flex-wrap gap-x-5 gap-y-1.5">
                        {serviceOptions.map((service) => (
                          <CheckField key={service} name="services[]" value={service} label={service} defaultChecked={lead.services.includes(service)} />
                        ))}
                      </div>
                    </fieldset>
                    <Field label="Budgetrahmen" name="budgetRange" defaultValue={lead.budgetRange ?? ""} maxLength={80} list="budget-liste" />
                    <datalist id="budget-liste">
                      {BUDGET_RANGES.map((b) => (
                        <option key={b} value={b} />
                      ))}
                    </datalist>
                    <Field label="Gewünschter Start" name="desiredStart" defaultValue={lead.desiredStart ?? ""} maxLength={120} />
                    <TextArea label="Anliegen" name="message" defaultValue={lead.message ?? ""} rows={4} maxLength={4000} className="sm:col-span-2" />
                    <div className="sm:col-span-2">
                      <DialogActions>
                        <SubmitButton>Angaben speichern</SubmitButton>
                      </DialogActions>
                    </div>
                  </ActionForm>
                </Dialog>
              )
            }
          >
            {lead.message ? <p className="max-w-2xl whitespace-pre-line text-md text-ink [overflow-wrap:anywhere]">{lead.message}</p> : <p className="text-ink-mute">Kein Text zur Anfrage.</p>}
            <dl className="mt-4 grid gap-x-8 gap-y-3 sm:grid-cols-3">
              <Fact label="Gewünschte Leistungen">{lead.services.length > 0 ? lead.services.join(", ") : "–"}</Fact>
              <Fact label="Budgetrahmen">{lead.budgetRange ?? "–"}</Fact>
              <Fact label="Gewünschter Start">{lead.desiredStart ?? "–"}</Fact>
            </dl>
            {answers.length > 0 && (
              <dl className="mt-4 border-t border-line">
                {answers.map(([question, answer]) => (
                  <div key={question} className="grid gap-x-6 gap-y-0.5 border-b border-line py-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
                    <dt className="text-sm text-ink-mute [overflow-wrap:anywhere]">{question}</dt>
                    <dd className="text-base text-ink [overflow-wrap:anywhere]">{String(answer)}</dd>
                  </div>
                ))}
              </dl>
            )}
          </Section>

          <Section id="gespraech" title="Gespräch nach Leitfaden" description="Antworten mit fachlicher Kennung gehen in die Kundenakte – das Briefing fragt sie nicht noch einmal ab.">
            {sessions.length > 0 && (
              <ul className="mb-3 border-t border-line">
                {sessions.map((session) => (
                  <li key={session.id} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 border-b border-line py-2.5">
                    <div className="min-w-0">
                      <Link href={`/vertrieb/anfragen/${lead.id}/gespraech/${session.id}`} className="font-medium text-ink hover:underline">
                        {session.guide.name}
                      </Link>
                      <p className="text-sm text-ink-mute">
                        <span className="num">{formatInstant(session.conductedAt)}</span> · {conductors.get(session.conductedById) ?? "–"}
                      </p>
                    </div>
                    {session.appliedAt ? <State tone="ok">In die Kundenakte übernommen</State> : <State tone="warn">Noch nicht übernommen</State>}
                  </li>
                ))}
              </ul>
            )}
            {mayManage &&
              (guides.length === 0 ? (
                <p className="text-sm text-ink-mute">
                  Es gibt keinen aktiven Leitfaden.{" "}
                  <Link href="/vertrieb/leitfaeden" className="link">
                    Leitfaden anlegen
                  </Link>
                </p>
              ) : (
                <ActionForm action={startCallAction} className="flex flex-wrap items-end gap-2">
                  <input type="hidden" name="leadId" value={lead.id} />
                  <SelectField label="Leitfaden" name="guideId" defaultValue={guides[0].id} size="sm" className="min-w-[12rem]">
                    {guides.map((g) => (
                      <option key={g.id} value={g.id}>
                        {g.name}
                      </option>
                    ))}
                  </SelectField>
                  <SubmitButton className="btn btn-secondary btn-sm">
                    <span className="inline-flex items-center gap-1.5">
                      <Icon name="phone" size={13} /> {pendingCalls.length > 0 ? "Gespräch fortsetzen" : "Gespräch führen"}
                    </span>
                  </SubmitButton>
                </ActionForm>
              ))}
          </Section>

          <Section title="Verlauf">
            {mayManage && (
              <ActionForm action={addLeadEntryAction} resetOnSuccess className="mb-5 grid gap-x-3 gap-y-2 sm:grid-cols-[10rem_minmax(0,1fr)_auto] sm:items-end">
                <input type="hidden" name="leadId" value={lead.id} />
                <SelectField label="Art" name="type" defaultValue="CALL" size="sm">
                  <option value="CALL">Telefonat</option>
                  <option value="EMAIL_IN">E-Mail erhalten</option>
                  <option value="EMAIL_OUT">E-Mail gesendet</option>
                  <option value="NOTE">Notiz</option>
                </SelectField>
                <TextArea label="Was wurde besprochen?" name="body" rows={1} maxLength={5000} required size="sm" />
                <SubmitButton className="btn btn-secondary btn-sm">Festhalten</SubmitButton>
              </ActionForm>
            )}
            <ActivityFeed
              showVisibility={false}
              empty="Noch nichts festgehalten."
              items={activities.map((a) => ({ id: a.id, type: a.type, title: a.title, body: a.body, occurredAt: a.occurredAt, authorLabel: a.authorLabel, visibility: a.visibility, linkUrl: a.linkUrl, linkLabel: a.linkLabel }))}
            />
          </Section>
        </div>

        <aside className="min-w-0 space-y-8">
          <Section id="kunde" title="Kunde">
            {company ? (
              <>
                <Link href={`/kunden/${company.id}`} className="font-semibold text-ink [overflow-wrap:anywhere] hover:underline">
                  {company.name}
                </Link>
                <p className="text-sm text-ink-mute">
                  <span className="num">{company.number}</span> · {COMPANY_STATUS[company.status]?.label ?? company.status}
                </p>
                {lead.contactId && company.contacts.some((c) => c.id === lead.contactId) && (
                  <p className="mt-1 text-sm text-ink-soft [overflow-wrap:anywhere]">Kontakt: {company.contacts.filter((c) => c.id === lead.contactId).map((c) => `${c.firstName} ${c.lastName}`)[0]}</p>
                )}
                {pendingCalls.length > 0 && (
                  <p className="notice notice-warn mt-3 text-sm">
                    {pendingCalls.length === 1 ? "Ein Gespräch ist" : `${pendingCalls.length} Gespräche sind`} noch nicht in die Kundenakte übernommen.{" "}
                    <Link href={`/vertrieb/anfragen/${lead.id}/gespraech/${pendingCalls[0].id}#uebernahme`} className="link">
                      Jetzt übernehmen
                    </Link>
                  </p>
                )}
                {mayManage && quotes.length === 0 && (
                  <ActionButton action={assignCompanyAction} fields={{ leadId: lead.id }} className="btn btn-quiet btn-sm mt-2 -ml-2" confirm="Die Zuordnung zum Kunden lösen?">
                    Zuordnung lösen
                  </ActionButton>
                )}
              </>
            ) : companyHidden ? (
              <p className="text-sm text-ink-mute">Dieser Anfrage ist ein Kunde zugeordnet, der für Sie nicht freigeschaltet ist.</p>
            ) : (
              <>
                <p className="text-sm text-ink-mute">Noch keinem Kunden zugeordnet. Für ein Angebot braucht die Anfrage einen Kunden.</p>
                {duplicates.companies.length > 0 && (
                  <div className="mt-3">
                    <p className="label">Könnte dieser Kunde sein</p>
                    <ul className="mt-1 border-t border-line">
                      {duplicates.companies.map((hit) => (
                        <li key={hit.id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-line py-2">
                          <div className="min-w-0">
                            <Link href={`/kunden/${hit.id}`} className="font-medium text-ink [overflow-wrap:anywhere] hover:underline">
                              {hit.name}
                            </Link>
                            <p className="text-sm text-ink-mute [overflow-wrap:anywhere]">
                              <span className="num">{hit.number}</span> · {hit.reasons.join(", ")}
                            </p>
                          </div>
                          {mayManage && (
                            <ActionButton action={assignCompanyAction} fields={{ leadId: lead.id, companyId: hit.id }} className="btn btn-secondary btn-sm">
                              Zuordnen
                            </ActionButton>
                          )}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {mayManage && (
                  <div className="mt-3 flex flex-wrap gap-2">
                    {mayCreateCustomer && (
                      <Dialog trigger={<><Icon name="plus" size={13} /> Kunden anlegen</>} triggerClassName="btn btn-secondary btn-sm" title="Kunden aus der Anfrage anlegen" description={`${lead.contactName ? `${lead.contactName} wird erster Ansprechpartner. ` : ""}Website und Herkunft kommen aus der Anfrage.`}>
                        <ActionForm action={createCompanyAction} className="grid gap-x-4 gap-y-4 sm:grid-cols-[6rem_minmax(0,1fr)]">
                          <input type="hidden" name="leadId" value={lead.id} />
                          <Field label="Firma" name="name" defaultValue={lead.companyName} required maxLength={160} className="sm:col-span-2" data-autofocus />
                          <Field label="Branche" name="industry" maxLength={120} className="sm:col-span-2" />
                          <Field label="Straße und Hausnummer" name="street" maxLength={120} className="sm:col-span-2" hint="Die Anschrift kann auch später in der Kundenakte ergänzt werden." />
                          <Field label="PLZ" name="zip" maxLength={12} />
                          <Field label="Ort" name="city" maxLength={80} />
                          {duplicates.companies.length > 0 && (
                            <div className="sm:col-span-2">
                              <p className="notice notice-warn mb-2 text-sm">
                                Ähnliche Kunden gibt es bereits: {duplicates.companies.map((d) => `${d.name} (${d.number})`).join(", ")}.
                              </p>
                              <CheckField name="acceptDuplicates" label="Trotzdem einen neuen Kunden anlegen" />
                            </div>
                          )}
                          <div className="sm:col-span-2">
                            <DialogActions>
                              <SubmitButton>Kunden anlegen und zuordnen</SubmitButton>
                            </DialogActions>
                          </div>
                        </ActionForm>
                      </Dialog>
                    )}
                    {companies.length > 0 && (
                      <Dialog trigger="Bestehenden Kunden zuordnen" triggerClassName="btn btn-quiet btn-sm" title="Bestehenden Kunden zuordnen">
                        <ActionForm action={assignCompanyAction} className="space-y-4">
                          <input type="hidden" name="leadId" value={lead.id} />
                          <SelectField label="Kunde" name="companyId" required defaultValue="" data-autofocus>
                            <option value="" disabled>
                              Bitte wählen
                            </option>
                            {companies.map((c) => (
                              <option key={c.id} value={c.id}>
                                {c.name} ({c.number})
                              </option>
                            ))}
                          </SelectField>
                          <DialogActions>
                            <SubmitButton>Zuordnen</SubmitButton>
                          </DialogActions>
                        </ActionForm>
                      </Dialog>
                    )}
                  </div>
                )}
              </>
            )}
          </Section>

          <Section title="Angebote">
            {quotes.length === 0 ? (
              <p className="text-sm text-ink-mute">Noch kein Angebot.</p>
            ) : (
              <ul className="border-t border-line">
                {quotes.map((quote) => {
                  const version = quote.versions.find((v) => v.status === "ACCEPTED") ?? quote.versions.find((v) => v.status === "SENT") ?? quote.versions[0];
                  const confirmed = version?.status === "ACCEPTED" && version.confirmedNetCents !== null;
                  const totals = version && !confirmed ? quoteTotals(version.items) : null;
                  const oneTime = confirmed ? version.confirmedNetCents : (totals?.oneTime.netCents ?? null);
                  const monthly = confirmed ? version.confirmedMonthlyNetCents : (totals?.monthly.netCents ?? null);
                  const qs = QUOTE_STATUS[quote.status];
                  return (
                    <li key={quote.id} className="border-b border-line py-2.5">
                      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                        <Link href={`/vertrieb/angebote/${quote.id}`} className="num font-medium text-ink hover:underline">
                          {quote.number}
                        </Link>
                        <State tone={qs.tone}>{qs.label}</State>
                      </div>
                      <p className="text-sm text-ink-soft [overflow-wrap:anywhere]">{quote.title}</p>
                      {version && (
                        <p className="num whitespace-normal text-sm text-ink-mute">
                          Version {version.versionNo} · {formatMoney(oneTime)} einmalig{monthly ? ` + ${formatMoney(monthly)} mtl.` : ""} netto{confirmed ? " (bestätigt)" : ""}
                        </p>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </Section>

          {(duplicates.leads.length > 0 || mergedFrom.length > 0) && (
            <Section id="dubletten" title="Mögliche Dubletten" description={duplicates.leads.length > 0 ? "Beim Zusammenführen wandern Verlauf, Gespräche und Angebote der anderen Anfrage hierher. Angaben hier bleiben unverändert." : undefined}>
              <ul className="border-t border-line">
                {duplicates.leads.map((other) => (
                  <li key={other.id} className="border-b border-line py-2.5">
                    <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                      <Link href={`/vertrieb/anfragen/${other.id}`} className="min-w-0 font-medium text-ink [overflow-wrap:anywhere] hover:underline">
                        {other.companyName}
                      </Link>
                      <span className="text-sm text-ink-mute">{other.status === "OPEN" ? other.stageName : LEAD_STATUS[other.status].label}</span>
                    </div>
                    <p className="text-sm text-ink-mute [overflow-wrap:anywhere]">
                      <span className="num">Eingang {formatDay(toDay(other.createdAt))}</span> · {other.reasons.join(", ")}
                    </p>
                    {mayManage && (
                      <ActionForm action={mergeLeadsAction} confirm={`Die Anfrage von ${other.companyName} (Eingang ${formatDay(toDay(other.createdAt))}) in diese Anfrage zusammenführen? Das lässt sich nicht rückgängig machen.`} errorAsToast>
                        <input type="hidden" name="sourceId" value={other.id} />
                        <input type="hidden" name="targetId" value={lead.id} />
                        <SubmitButton className="btn btn-quiet btn-sm mt-1 -ml-2">
                          <span className="inline-flex items-center gap-1.5">
                            <Icon name="swap" size={13} /> Hierher zusammenführen
                          </span>
                        </SubmitButton>
                      </ActionForm>
                    )}
                  </li>
                ))}
                {mergedFrom.map((source) => (
                  <li key={source.id} className="border-b border-line py-2.5 text-sm text-ink-mute">
                    <Link href={`/vertrieb/anfragen/${source.id}`} className="text-ink-soft hover:underline">
                      Anfrage vom <span className="num">{formatDay(toDay(source.createdAt))}</span>
                    </Link>{" "}
                    ({source.source}) wurde hierher zusammengeführt.
                  </li>
                ))}
              </ul>
            </Section>
          )}

          <Section title="Eingang">
            <dl className="space-y-2.5">
              <Fact label="Eingegangen am">
                <span className="num">{formatInstant(lead.createdAt)}</span>
              </Fact>
              <Fact label="Herkunft">{[lead.source, lead.sourceDetail && lead.sourceDetail !== lead.source ? lead.sourceDetail : null].filter(Boolean).join(" · ")}</Fact>
              <Fact label="Website">{lead.website ?? "–"}</Fact>
              <Fact label="Verantwortlich">{lead.owner?.name ?? "Niemand"}</Fact>
            </dl>
            {mayManage && lead.status === "OPEN" && quotes.length === 0 && (
              <ActionButton action={markSpamAction} fields={{ leadId: lead.id }} className="btn btn-quiet btn-sm mt-3 -ml-2 text-ink-mute" confirm="Diese Anfrage als unseriös markieren? Sie verschwindet aus Pipeline und Auswertung.">
                Als unseriös markieren
              </ActionButton>
            )}
          </Section>
        </aside>
      </div>
    </div>
  );
}
