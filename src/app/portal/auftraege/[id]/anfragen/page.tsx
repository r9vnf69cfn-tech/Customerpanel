import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { LEAD_CHOICES, LEAD_QUALITY, lookup } from "@/components/ads/labels";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionButton, ActionForm, Field, SelectField, SubmitButton, TextArea } from "@/components/ui/form";
import { Money, State } from "@/components/ui/page";
import { formatDay, isoDay, today, toDay } from "@/lib/dates";
import { formatMoneyPlain } from "@/lib/money";
import { LEAD_CHANNELS, portalLeadItems } from "@/server/ads";
import { getOrder } from "../../../data";
import { addLeadAction, rateLeadAction } from "./actions";

export const metadata: Metadata = { title: "Anfragen" };

/**
 * Anfragequalität aus Sicht des Kunden: Was ist aus den Anfragen geworden? Vier Antworten –
 * unpassend, qualifiziert, Angebot erstellt, gewonnen. Offene Anfragen stehen oben; jede
 * Einschätzung lässt sich später ändern.
 */
export default async function PortalAnfragenPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const order = await getOrder(id);
  const { viewer } = order;
  const items = await portalLeadItems(viewer, order.id);
  if (items.length === 0) notFound();
  const now = today();
  const mayAct = !viewer.preview;
  const leads = items.flatMap((item) => item.leadFeedback.map((lead) => ({ ...lead, itemTitle: item.title })));
  const open = leads.filter((l) => l.quality === "OPEN");
  const rated = leads.filter((l) => l.quality !== "OPEN");

  const choices = (lead: (typeof leads)[number]) => (
    <div className="mt-3 grid grid-cols-2 gap-2 sm:flex sm:flex-wrap">
      {LEAD_CHOICES.filter((c) => c !== "WON").map((choice) => (
        <ActionButton key={choice} action={rateLeadAction} fields={{ orderId: order.id, leadId: lead.id, quality: choice, note: lead.note }} className={`btn ${lead.quality === choice ? "btn-primary" : "btn-secondary"}`} ariaLabel={`„${lead.label}“: ${LEAD_QUALITY[choice].label}`}>
          {LEAD_QUALITY[choice].label}
        </ActionButton>
      ))}
      <Dialog trigger={LEAD_QUALITY.WON.label} triggerClassName={`btn ${lead.quality === "WON" ? "btn-primary" : "btn-secondary"}`} triggerLabel={`„${lead.label}“: gewonnen`} title="Auftrag gewonnen" description={lead.label}>
        <ActionForm action={rateLeadAction} className="space-y-4">
          <input type="hidden" name="orderId" value={order.id} />
          <input type="hidden" name="leadId" value={lead.id} />
          <input type="hidden" name="quality" value="WON" />
          <Field label="Auftragswert in €" name="value" inputMode="decimal" defaultValue={formatMoneyPlain(lead.valueCents)} hint="Freiwillig. Er hilft uns einzuschätzen, was eine Anfrage wert ist." data-autofocus />
          <TextArea label="Anmerkung" name="note" rows={2} maxLength={500} defaultValue={lead.note ?? ""} />
          <DialogActions>
            <SubmitButton>Als gewonnen melden</SubmitButton>
          </DialogActions>
        </ActionForm>
      </Dialog>
    </div>
  );

  return (
    <div className="max-w-[44rem]">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-xl">Was ist aus Ihren Anfragen geworden?</h2>
          <p className="mt-1 text-base text-ink-soft">Ihre Einschätzung zeigt uns, welche Anzeigen passende Kunden bringen. Daran richten wir die Kampagnen aus.</p>
        </div>
        {mayAct && (
          <Dialog trigger="Anfrage melden" triggerClassName="btn btn-secondary" title="Anfrage melden" description="Für eine Anfrage, die hier noch nicht steht.">
            <ActionForm action={addLeadAction} className="space-y-4">
              <input type="hidden" name="orderId" value={order.id} />
              {items.length > 1 ? (
                <SelectField label="Gehört zu" name="orderItemId" defaultValue={items[0].id}>
                  {items.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.title}
                    </option>
                  ))}
                </SelectField>
              ) : (
                <input type="hidden" name="orderItemId" value={items[0].id} />
              )}
              <Field label="Worum ging es?" name="label" required maxLength={160} placeholder="z. B. Neuanlage Garten, Einfamilienhaus" hint="Ein Stichwort genügt. Bitte keine Namen oder Telefonnummern." data-autofocus />
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Eingegangen am" name="date" type="date" required defaultValue={isoDay(now)} max={isoDay(now)} />
                <SelectField label="Wie kam sie?" name="channel" defaultValue={LEAD_CHANNELS[0]}>
                  {LEAD_CHANNELS.map((channel) => (
                    <option key={channel}>{channel}</option>
                  ))}
                </SelectField>
              </div>
              <SelectField label="Ihre Einschätzung" name="quality" defaultValue="GOOD">
                {LEAD_CHOICES.map((choice) => (
                  <option key={choice} value={choice}>
                    {LEAD_QUALITY[choice].label}
                  </option>
                ))}
              </SelectField>
              <Field label="Auftragswert in €" name="value" inputMode="decimal" hint="Freiwillig, nur bei gewonnenen Anfragen." />
              <TextArea label="Anmerkung" name="note" rows={2} maxLength={500} />
              <DialogActions>
                <SubmitButton>Anfrage melden</SubmitButton>
              </DialogActions>
            </ActionForm>
          </Dialog>
        )}
      </div>

      <section className="mt-7" aria-labelledby="offen">
        <h3 id="offen" className="label">
          Noch ohne Einschätzung · {open.length}
        </h3>
        {open.length === 0 ? (
          <p className="mt-2 border-y border-line py-4 text-base text-ink-soft">{leads.length === 0 ? "Bisher ist keine Anfrage erfasst. Kommt eine über die Anzeigen, können Sie sie hier melden." : "Alle Anfragen sind eingeschätzt. Vielen Dank."}</p>
        ) : (
          <ul className="mt-2 border-t border-line">
            {open.map((lead) => (
              <li key={lead.id} id={`anfrage-${lead.id}`} className="scroll-mt-24 border-b border-line py-4">
                <p className="text-md font-medium [overflow-wrap:anywhere]">{lead.label}</p>
                <p className="mt-0.5 text-sm text-ink-mute">
                  <span className="num">{formatDay(lead.date)}</span>
                  {lead.channel ? ` · ${lead.channel}` : ""}
                  {items.length > 1 ? ` · ${lead.itemTitle}` : ""}
                </p>
                {lead.note && <p className="mt-1 whitespace-pre-line text-base text-ink-soft [overflow-wrap:anywhere]">{lead.note}</p>}
                {mayAct && choices(lead)}
              </li>
            ))}
          </ul>
        )}
      </section>

      {rated.length > 0 && (
        <section className="mt-9" aria-labelledby="bewertet">
          <h3 id="bewertet" className="label">
            Bereits eingeschätzt · {rated.length}
          </h3>
          <ul className="mt-2 border-t border-line">
            {rated.map((lead) => {
              const quality = lookup(LEAD_QUALITY, lead.quality);
              return (
                <li key={lead.id} id={`anfrage-${lead.id}`} className="scroll-mt-24 border-b border-line py-3">
                  <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                    <p className="min-w-0 font-medium [overflow-wrap:anywhere]">{lead.label}</p>
                    <State tone={quality.tone}>{quality.label}</State>
                  </div>
                  <p className="mt-0.5 text-sm text-ink-mute">
                    <span className="num">{formatDay(lead.date)}</span>
                    {lead.channel ? ` · ${lead.channel}` : ""}
                    {lead.reportedAt ? ` · eingeschätzt am ${formatDay(toDay(lead.reportedAt))}${lead.reportedByContactId === viewer.contactId ? " von Ihnen" : ""}` : ""}
                    {lead.quality === "WON" && lead.valueCents !== null && (
                      <>
                        {" "}
                        · Auftragswert <Money cents={lead.valueCents} />
                      </>
                    )}
                  </p>
                  {lead.note && <p className="mt-1 whitespace-pre-line text-base text-ink-soft [overflow-wrap:anywhere]">{lead.note}</p>}
                  {mayAct && (
                    <details className="mt-1.5">
                      <summary className="cursor-pointer text-sm text-ink-mute hover:text-ink">Einschätzung ändern</summary>
                      {choices(lead)}
                    </details>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </div>
  );
}
