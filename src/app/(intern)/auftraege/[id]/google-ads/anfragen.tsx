import Link from "next/link";
import { LEAD_CHOICES, LEAD_QUALITY, lookup } from "@/components/ads/labels";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionForm, Field, SelectField, SubmitButton, TextArea } from "@/components/ui/form";
import { EmptyState, Money, Section, State } from "@/components/ui/page";
import { formatDay, isoDay, toDay } from "@/lib/dates";
import { formatMoneyPlain } from "@/lib/money";
import { LEAD_CHANNELS, LEAD_MIN_QUALIFIED } from "@/server/ads";
import { addLeadAction, rateLeadAction } from "./actions";
import { LEAD_RANGE_LABEL, LEAD_RANGES, loadLeads, type LeadRange } from "./data";
import { areaHref, Ids, type AreaProps } from "./shared";

// Anfragequalität: Der Kunde meldet im Portal zurück, was aus einer Anfrage wurde. Kosten je
// qualifizierter Anfrage gibt es nur bei tragfähiger Datengrundlage – sonst „–“ mit Begründung.

export async function AnfragenArea({ orderId, item, context, today, mayEdit, range }: AreaProps & { range: LeadRange }) {
  const data = await loadLeads(context, range, today);
  const { summary, leads } = data;
  const create = mayEdit ? (
    <Dialog trigger="Anfrage erfassen" triggerClassName="btn btn-secondary btn-sm" title="Anfrage erfassen" description="Für Anfragen, die bei der Agentur bekannt werden. Der Kunde bewertet sie anschließend im Portal.">
      <ActionForm action={addLeadAction} className="space-y-4">
        <Ids orderId={orderId} itemId={item.id} />
        <Field label="Anfrage" name="label" required maxLength={160} placeholder="z. B. Neuanlage Garten, Familie aus Telgte" hint="Kurz und ohne unnötige persönliche Daten." data-autofocus />
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Eingegangen am" name="date" type="date" required defaultValue={isoDay(today)} max={isoDay(today)} />
          <SelectField label="Weg" name="channel" defaultValue={LEAD_CHANNELS[0]}>
            {LEAD_CHANNELS.map((channel) => (
              <option key={channel}>{channel}</option>
            ))}
          </SelectField>
        </div>
        <TextArea label="Notiz" name="note" rows={2} maxLength={500} />
        <DialogActions>
          <SubmitButton>Anfrage erfassen</SubmitButton>
        </DialogActions>
      </ActionForm>
    </Dialog>
  ) : null;

  return (
    <div className="space-y-8">
      <Section
        title="Anfragequalität"
        description="Rückmeldungen des Kunden aus dem Portal. Intern erfasste Bewertungen sind als solche gekennzeichnet."
        actions={
          <nav aria-label="Zeitraum" className="flex flex-wrap gap-1">
            {LEAD_RANGES.map((r) => (
              <Link key={r} href={areaHref(orderId, "anfragen", r === "30" ? "" : `&zeitraum=${r}`)} aria-current={r === range ? "true" : undefined} className={`btn btn-sm ${r === range ? "btn-secondary font-semibold" : "btn-quiet"}`}>
                {LEAD_RANGE_LABEL[r]}
              </Link>
            ))}
          </nav>
        }
      >
        <dl className="grid grid-cols-2 gap-x-8 gap-y-3 border-y border-line py-3 sm:grid-cols-3 lg:grid-cols-6">
          <div>
            <dt className="label">Anfragen</dt>
            <dd className="num mt-0.5 text-md">{summary.total}</dd>
          </div>
          <div>
            <dt className="label">Noch offen</dt>
            <dd className={`num mt-0.5 text-md ${summary.open ? "text-amber" : ""}`}>{summary.open}</dd>
          </div>
          <div>
            <dt className="label">Unpassend</dt>
            <dd className="num mt-0.5 text-md">{summary.bad}</dd>
          </div>
          <div>
            <dt className="label">Qualifiziert</dt>
            <dd className="num mt-0.5 text-md">{summary.qualified}</dd>
            <dd className="text-xs text-ink-mute">
              davon {summary.quoted} mit Angebot, {summary.won} gewonnen
            </dd>
          </div>
          <div>
            <dt className="label">Werbekosten</dt>
            <dd className="mt-0.5 text-md">
              <Money cents={summary.costCents} />
            </dd>
          </div>
          <div>
            <dt className="label">Je qualifizierter Anfrage</dt>
            <dd className="mt-0.5 text-md font-medium">
              <Money cents={summary.costPerQualifiedCents} />
            </dd>
          </div>
        </dl>
        <p className="mt-2 text-xs text-ink-mute">
          Zeitraum: <span className="num">{formatDay(data.from)}</span> bis <span className="num">{formatDay(data.to)}</span> · Quelle: Rückmeldungen im Portal und Werbedaten des Auftrags · {data.lastData ? `Datenstand der Kosten ${formatDay(data.lastData)}` : "keine Kostendaten vorhanden"}
          {summary.wonValueCents !== null ? ` · gemeldeter Auftragswert gewonnener Anfragen: ${formatMoneyPlain(summary.wonValueCents)} €` : ""}
        </p>
        {summary.costPerQualifiedCents === null ? (
          <div className="notice mt-3">
            <p className="font-medium">Kosten je qualifizierter Anfrage werden nicht berechnet.</p>
            <ul className="mt-1 list-disc pl-4">
              {summary.reasons.map((reason) => (
                <li key={reason}>{reason}</li>
              ))}
            </ul>
          </div>
        ) : (
          <p className="mt-2 text-xs text-ink-mute">
            Gerechnet: Werbekosten des Zeitraums ÷ {summary.qualified} qualifizierte Anfragen. Der Wert steht nur, wenn für jeden Tag Kosten vorliegen, mindestens 80 % der Anfragen bewertet und mindestens {LEAD_MIN_QUALIFIED} qualifiziert sind. Nicht jede Anfrage stammt sicher aus einer Anzeige.
          </p>
        )}
      </Section>

      <Section title="Anfragen im Zeitraum" actions={create}>
        {leads.length === 0 ? (
          <EmptyState icon="inbox" title="Keine Anfrage im Zeitraum" action={data.outside > 0 ? <Link href={areaHref(orderId, "anfragen", "&zeitraum=alles")} className="btn btn-secondary">Alle {data.outside} Anfragen zeigen</Link> : undefined}>
            Anfragen meldet der Kunde im Portal unter „Anfragen“ – oder Sie erfassen sie hier, und der Kunde bewertet sie dort.
          </EmptyState>
        ) : (
          <ul className="border-t border-line">
            {leads.map((lead) => {
              const quality = lookup(LEAD_QUALITY, lead.quality);
              return (
                <li key={lead.id} className="grid gap-x-6 gap-y-1.5 border-b border-line py-3 md:grid-cols-[6.5rem_minmax(0,1fr)_auto]">
                  <p className="num text-base text-ink-soft">{formatDay(lead.date)}</p>
                  <div className="min-w-0">
                    <p className="[overflow-wrap:anywhere]">
                      <span className="font-medium">{lead.label}</span>
                      {lead.channel && <span className="text-ink-mute"> · {lead.channel}</span>}
                    </p>
                    <p className="mt-1 flex flex-wrap items-baseline gap-x-3 gap-y-1">
                      <State tone={quality.tone}>{quality.label}</State>
                      {lead.quality === "WON" && lead.valueCents !== null && (
                        <span className="text-sm text-ink-mute">
                          Auftragswert laut Kunde <Money cents={lead.valueCents} />
                        </span>
                      )}
                      {lead.reportedAt && (
                        <span className="text-xs text-ink-mute">
                          {lead.reportedBy ? `gemeldet von ${lead.reportedBy.firstName} ${lead.reportedBy.lastName}` : "intern erfasst"} am {formatDay(toDay(lead.reportedAt))}
                        </span>
                      )}
                    </p>
                    {lead.note && <p className="mt-1 whitespace-pre-line text-base text-ink-soft [overflow-wrap:anywhere]">{lead.note}</p>}
                  </div>
                  {mayEdit && (
                    <div>
                      <Dialog trigger="Intern bewerten" triggerClassName="btn btn-quiet btn-sm" triggerLabel={`„${lead.label}“ intern bewerten`} title="Anfrage intern bewerten" description="Nur wenn die Rückmeldung des Kunden auf anderem Weg kam, etwa am Telefon. Sie wird als intern erfasst gekennzeichnet.">
                        <ActionForm action={rateLeadAction} className="space-y-4">
                          <Ids orderId={orderId} />
                          <input type="hidden" name="leadId" value={lead.id} />
                          <SelectField label="Bewertung" name="quality" defaultValue={lead.quality} data-autofocus>
                            <option value="OPEN">noch nicht bewertet</option>
                            {LEAD_CHOICES.map((choice) => (
                              <option key={choice} value={choice}>
                                {LEAD_QUALITY[choice].label}
                              </option>
                            ))}
                          </SelectField>
                          <Field label="Auftragswert in €" name="value" inputMode="decimal" defaultValue={formatMoneyPlain(lead.valueCents)} hint="Nur bei gewonnenen Anfragen, wenn der Kunde ihn genannt hat." />
                          <TextArea label="Notiz" name="note" rows={2} maxLength={500} defaultValue={lead.note ?? ""} />
                          <DialogActions>
                            <SubmitButton>Bewertung speichern</SubmitButton>
                          </DialogActions>
                        </ActionForm>
                      </Dialog>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {leads.length > 0 && data.outside > 0 && <p className="mt-2 text-sm text-ink-mute">{data.outside} weitere {data.outside === 1 ? "Anfrage liegt" : "Anfragen liegen"} außerhalb des Zeitraums.</p>}
      </Section>
    </div>
  );
}
