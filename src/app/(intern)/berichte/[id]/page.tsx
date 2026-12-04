import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionButton, ActionForm, CheckField, Field, SelectField, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { Fact, PageHeader, Section, State } from "@/components/ui/page";
import { formatDay, formatDayShort, formatInstant, formatPeriod, isoDay, parseDay } from "@/lib/dates";
import { db } from "@/lib/db";
import { param, type RawParams } from "@/lib/params";
import { can, requirePermission } from "@/lib/session";
import { DECISION_KIND, EVENT_KINDS, REPORT_INCLUDE, REPORT_STATUS, reportScope, reportView, stillOpen, TEXT_SECTIONS, type DecisionPoint } from "@/server/reports";
import { KpiBlock, ReportSheet, type DecisionLink } from "@/app/portal/berichte/sheet";
import { addEventAction, discardReportAction, prefillReportAction, publishReportAction, removeEventAction, saveReportAction } from "../actions";
import { ReportsNav } from "../nav";

export const metadata: Metadata = { title: "Bericht" };

function internalHref(p: DecisionPoint): string {
  if (p.kind === "APPROVAL") return `/auftraege/${p.orderId}/freigaben/${p.id}`;
  if (p.kind === "CHANGE") return `/auftraege/${p.orderId}/umfang#nachtrag-${p.id}`;
  return `/auftraege/${p.orderId}/material#rueckfrage-${p.id}`;
}

/** Ein Kundenbericht: als Entwurf in Abschnitten bearbeiten, Kundensicht prüfen, bewusst veröffentlichen. */
export default async function ReportPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<RawParams> }) {
  const user = await requirePermission("reports.clients");
  const { id } = await params;
  const report = await db.report.findFirst({ where: { id, ...reportScope(user) }, include: { ...REPORT_INCLUDE, contractPeriod: { select: { id: true } } } });
  if (!report) notFound();
  const view = await reportView(report);
  const open = await stillOpen(view.decisionPoints);
  const decisions: DecisionLink[] = view.decisionPoints.map((p) => ({ key: `${p.kind}:${p.id}`, kind: DECISION_KIND[p.kind], title: p.title, href: internalHref(p), action: "Vorgang öffnen", done: !open.has(`${p.kind}:${p.id}`) }));
  const draft = report.status === "DRAFT";
  const preview = param(await searchParams, "ansicht") === "kunde";
  const mayPublish = can(user, "portal.publish");
  const pdf = `/api/dokumente/bericht/${report.id}`;
  const stand = <>Stand der Zahlen: <span className="num">{formatInstant(new Date(view.metrics.computedAt))}</span> – wird bei der Veröffentlichung festgehalten.</>;

  const header = (
    <PageHeader
      eyebrow={
        <>
          <Link href="/berichte" className="link">
            Kundenberichte
          </Link>{" "}
          · <span className="num">{formatPeriod(report.periodStart, report.periodEnd)}</span>
        </>
      }
      title={report.title}
      description={
        <>
          <Link href={`/kunden/${report.companyId}`} className="link">
            {report.company.name}
          </Link>
          {report.order && (
            <>
              {" · "}
              <Link href={`/auftraege/${report.order.id}`} className="link">
                {report.order.number}
              </Link>
            </>
          )}
        </>
      }
      actions={
        <>
          <State tone={draft ? "open" : "ok"}>{REPORT_STATUS[report.status] ?? report.status}</State>
          {draft && (preview ? <Link href={`/berichte/${report.id}`} className="btn btn-secondary">Zurück zur Bearbeitung</Link> : <Link href={`/berichte/${report.id}?ansicht=kunde`} className="btn btn-secondary">Kundensicht ansehen</Link>)}
          <a href={pdf} target="_blank" rel="noreferrer" className="btn btn-secondary">
            <Icon name="download" size={14} /> {draft ? "PDF-Vorschau" : "PDF"}
          </a>
        </>
      }
    />
  );

  if (!draft || preview) {
    return (
      <>
        {header}
        <ReportsNav />
        <p className="notice notice-info mb-5 max-w-2xl text-sm">
          {draft
            ? "Vorschau der Kundensicht. Der Bericht ist noch ein Entwurf – der Kunde sieht ihn erst nach der Veröffentlichung."
            : `Veröffentlicht am ${formatDay(report.publishedAt)}. Der Stand ist festgehalten: Text und Zahlen ändern sich nicht mehr, auch wenn später Werte nachgetragen werden.`}
        </p>
        <div className="max-w-2xl rounded-md border border-line bg-white px-4 py-5 sm:px-8 sm:py-7">
          <ReportSheet view={view} decisions={decisions} />
        </div>
      </>
    );
  }

  return (
    <>
      {header}
      <ReportsNav />
      <div className="grid gap-x-10 gap-y-8 lg:grid-cols-[minmax(0,1fr)_21rem]">
        <ActionForm key={report.lockVersion} action={saveReportAction} className="min-w-0 space-y-6">
          <input type="hidden" name="reportId" value={report.id} />
          <input type="hidden" name="version" value={report.lockVersion} />
          <Field label="Titel" name="title" required maxLength={200} defaultValue={report.title} />
          <TextArea label="Geschäftsziel" name="goal" rows={3} defaultValue={view.texts.goal} hint={TEXT_SECTIONS[0].hint} />

          <Section title="Kennzahlen" description="Aus den Tageswerten gerechnet – nicht von Hand änderbar. Fehlende Werte bleiben leer.">
            <div className="rounded-md border border-line bg-sheet px-4 py-4">
              <KpiBlock metrics={view.metrics} stand={stand} />
            </div>
            {report.order && (
              <p className="mt-2 text-sm text-ink-mute">
                Werte nachtragen oder importieren:{" "}
                <Link href={`/auftraege/${report.order.id}/werbedaten`} className="link">
                  Werbedaten des Auftrags
                </Link>
                .
              </p>
            )}
          </Section>

          {TEXT_SECTIONS.slice(1).map((s) => (
            <TextArea key={s.key} label={s.label} name={s.key} rows={s.key === "workDone" ? 9 : 5} defaultValue={view.texts[s.key]} hint={s.hint} />
          ))}
          <div className="flex flex-wrap items-center gap-3">
            <SubmitButton pendingLabel="Wird gespeichert …">Entwurf speichern</SubmitButton>
            <span className="text-sm text-ink-mute">Gespeichert wird nur der Entwurf. Der Kunde sieht nichts davon.</span>
          </div>
        </ActionForm>

        <aside className="min-w-0 space-y-7">
          <Section title="Veröffentlichung">
            <dl className="mb-3 grid grid-cols-2 gap-3">
              <Fact label="Zustand">Entwurf</Fact>
              <Fact label="Zeitraum">
                <span className="num">{formatPeriod(report.periodStart, report.periodEnd)}</span>
              </Fact>
            </dl>
            {mayPublish ? (
              <Dialog trigger="Bericht veröffentlichen" triggerClassName="btn btn-primary w-full justify-center" title="Bericht veröffentlichen" description="Veröffentlicht wird der zuletzt gespeicherte Stand.">
                <ActionForm action={publishReportAction} className="space-y-4">
                  <input type="hidden" name="reportId" value={report.id} />
                  <input type="hidden" name="version" value={report.lockVersion} />
                  <ul className="list-disc space-y-1 pl-5 text-base text-ink-soft">
                    <li>Kontakte von {report.company.name}, die Berichte sehen dürfen, finden den Bericht im Kundenportal und erhalten einen Hinweis per E-Mail.</li>
                    <li>Text, Kennzahlen und Datenstand werden jetzt festgehalten und lassen sich danach nicht mehr ändern.</li>
                  </ul>
                  <CheckField name="confirm" required data-autofocus label="Ja, diesen Bericht für den Kunden veröffentlichen" />
                  <DialogActions>
                    <SubmitButton pendingLabel="Wird veröffentlicht …">Jetzt veröffentlichen</SubmitButton>
                  </DialogActions>
                </ActionForm>
              </Dialog>
            ) : (
              <p className="notice text-sm">Veröffentlichen kann, wer das Recht „Im Kundenportal veröffentlichen“ hat. Bitte geben Sie den Entwurf an die Projektleitung.</p>
            )}
            <div className="mt-3 flex flex-wrap gap-2">
              {report.order && (
                <ActionButton action={prefillReportAction} fields={{ reportId: report.id }} className="btn btn-secondary btn-sm" title="Füllt nur leere Abschnitte: Ziel, erledigte Aufgaben, Freigaben, Aufwand, offene Entscheidungen.">
                  Leere Abschnitte aus Projektdaten füllen
                </ActionButton>
              )}
              {!report.contractPeriod && (
                <ActionButton action={discardReportAction} fields={{ reportId: report.id }} className="btn btn-quiet btn-sm" confirm="Diesen Entwurf endgültig verwerfen?">
                  Entwurf verwerfen
                </ActionButton>
              )}
            </div>
            {report.contractPeriod && <p className="mt-2 text-xs text-ink-mute">Berichtszeitraum eines Betreuungsmonats – der Entwurf bleibt bestehen, bis er veröffentlicht ist.</p>}
          </Section>

          <Section
            title="Ereignisse im Zeitraum"
            description="Relaunch, Trackingausfall, Budgetwechsel, Kampagnenstart – im Verlauf markiert."
            actions={
              <Dialog trigger="Ereignis eintragen" triggerClassName="btn btn-secondary btn-sm" title="Ereignis eintragen">
                <ActionForm action={addEventAction} className="space-y-4">
                  <input type="hidden" name="reportId" value={report.id} />
                  <div className="grid grid-cols-2 gap-3">
                    <Field label="Datum" name="date" type="date" required defaultValue={isoDay(report.periodStart)} min={isoDay(report.periodStart)} max={isoDay(report.periodEnd)} data-autofocus />
                    <SelectField label="Art" name="kind" required defaultValue="Kampagne">
                      {EVENT_KINDS.map((k) => (
                        <option key={k}>{k}</option>
                      ))}
                    </SelectField>
                  </div>
                  <Field label="Ereignis" name="title" required maxLength={160} placeholder="z. B. Neue Kampagne gestartet" />
                  <TextArea label="Anmerkung" name="note" rows={2} maxLength={500} />
                  <DialogActions>
                    <SubmitButton>Ereignis eintragen</SubmitButton>
                  </DialogActions>
                </ActionForm>
              </Dialog>
            }
          >
            {view.metrics.events.length === 0 ? (
              <p className="text-sm text-ink-mute">Für diesen Zeitraum ist kein Ereignis eingetragen.</p>
            ) : (
              <ul className="border-t border-line">
                {view.metrics.events.map((e) => (
                  <li key={e.id} className="flex items-start justify-between gap-2 border-b border-line py-1.5 text-sm">
                    <span className="min-w-0 [overflow-wrap:anywhere]">
                      <span className="num text-ink-mute">{formatDayShort(parseDay(e.date))}</span> · {e.kind}: {e.title}
                    </span>
                    <ActionButton action={removeEventAction} fields={{ reportId: report.id, eventId: e.id }} className="btn btn-quiet btn-sm btn-icon" confirm="Dieses Ereignis entfernen?" ariaLabel={`Ereignis „${e.title}“ entfernen`}>
                      <Icon name="trash" size={13} />
                    </ActionButton>
                  </li>
                ))}
              </ul>
            )}
          </Section>

          <Section title="Offene Entscheidungen des Kunden" description="Stehen im Bericht mit direktem Weg zur Handlung; festgehalten wird der Stand bei Veröffentlichung.">
            {decisions.length === 0 ? (
              <p className="text-sm text-ink-mute">{report.order ? "Am Auftrag ist derzeit nichts zu entscheiden." : "Der Bericht gehört zu keinem Auftrag."}</p>
            ) : (
              <ul className="border-t border-line">
                {decisions.map((d) => (
                  <li key={d.key} className="border-b border-line py-1.5 text-sm [overflow-wrap:anywhere]">
                    <span className="text-ink-mute">{d.kind}:</span>{" "}
                    <Link href={d.href!} className="link">
                      {d.title}
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </Section>
        </aside>
      </div>
    </>
  );
}
