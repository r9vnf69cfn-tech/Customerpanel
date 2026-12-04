import type { Metadata } from "next";
import Link from "next/link";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionButton, ActionForm, Field, SelectField, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { EmptyState, Money, Section, State } from "@/components/ui/page";
import { CREATOR_KINDS, CREATOR_STATUS } from "@/lib/creative-pipeline";
import { formatDay, formatInstant, formatPeriod, isoDay, relativeDay } from "@/lib/dates";
import { formatMoneyPlain } from "@/lib/money";
import type { CreatorContractView } from "@/server/creatives";
import { creatorStatusAction, rawMaterialAction, removeContractAction, saveContractAction } from "../actions";
import { loadContracts, loadMetaAds } from "../data";

export const metadata: Metadata = { title: "Creator und Produktion" };

// Creator und externe Produktion: was vereinbart ist, wann geliefert wird, ob Rohmaterial da ist
// und wofür es wie lange genutzt werden darf. Honorare sieht nur, wer Finanzen sehen darf.

function ContractFields({ contract, creatives, fees }: { contract?: CreatorContractView; creatives: { id: string; code: string; title: string }[]; fees: boolean }) {
  const linked = new Set(contract?.creatives.map((c) => c.id));
  const kinds = contract && !(CREATOR_KINDS as readonly string[]).includes(contract.kind) ? [contract.kind, ...CREATOR_KINDS] : [...CREATOR_KINDS];
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <Field label="Name" name="name" defaultValue={contract?.name} required maxLength={160} data-autofocus />
      <SelectField label="Art" name="kind" defaultValue={contract?.kind ?? "Creator"}>
        {kinds.map((k) => (
          <option key={k} value={k}>
            {k}
          </option>
        ))}
      </SelectField>
      <Field label="Kontakt" name="contactInfo" defaultValue={contract?.contactInfo} maxLength={500} className="sm:col-span-2" hint="E-Mail, Telefon oder Agentur." />
      <TextArea label="Vereinbarte Leistung" name="agreedWork" defaultValue={contract?.agreedWork} rows={3} maxLength={4000} className="sm:col-span-2" hint="Zum Beispiel: drei Videos à 20 Sekunden, hochkant, ohne Musik." />
      <Field label="Liefertermin" name="deliveryDate" type="date" defaultValue={isoDay(contract?.deliveryDate)} />
      {fees ? (
        <>
          <input type="hidden" name="feeShown" value="1" />
          <Field label="Honorar in € (netto)" name="fee" inputMode="decimal" defaultValue={formatMoneyPlain(contract?.fee?.cents)} hint="Nur mit Einblick in Finanzen sichtbar." />
        </>
      ) : (
        <p className="self-end text-sm text-ink-mute">Das Honorar pflegt, wer Finanzen sehen darf. Es bleibt beim Speichern unverändert.</p>
      )}
      <TextArea label="Umfang der Nutzungsrechte" name="usageScope" defaultValue={contract?.usageScope} rows={2} maxLength={2000} className="sm:col-span-2" hint="Wofür darf das Material genutzt werden? Zum Beispiel: bezahlte Anzeigen auf Meta, Deutschland." />
      <Field label="Nutzung ab" name="usageStart" type="date" defaultValue={isoDay(contract?.usageStart)} />
      <Field label="Nutzung bis" name="usageEnd" type="date" defaultValue={isoDay(contract?.usageEnd)} hint="Leer = unbefristet." />
      {creatives.length > 0 && (
        <fieldset className="sm:col-span-2">
          <legend className="mb-1 text-sm font-medium text-ink-soft">Motive aus diesem Material</legend>
          <div className="flex flex-wrap gap-x-5 gap-y-1.5">
            {creatives.map((c) => (
              <label key={c.id} className="flex items-center gap-2 text-base">
                <input type="checkbox" className="check" name="creativeIds[]" value={c.id} defaultChecked={linked.has(c.id)} />
                <span className="num text-ink-mute">{c.code}</span> {c.title}
              </label>
            ))}
          </div>
        </fieldset>
      )}
      <TextArea label="Notiz" name="notes" defaultValue={contract?.notes} rows={2} maxLength={4000} className="sm:col-span-2" />
    </div>
  );
}

export default async function CreatorPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { order, today, creatives, rights, home } = await loadMetaAds(id);
  const contracts = await loadContracts(id, rights.fees);
  const here = `/auftraege/${order.id}/meta-ads`;
  const selectable = creatives.filter((c) => c.stage !== "ARCHIVED").map((c) => ({ id: c.id, code: c.code, title: c.title }));
  const known = contracts.filter((c) => c.status !== "ABGESAGT" && c.fee?.cents != null);
  const warnDays = home.plan.rightsWarnDays;

  const create = rights.work ? (
    <Dialog trigger={<><Icon name="plus" size={13} /> Vertrag anlegen</>} triggerClassName="btn btn-primary" title="Creator oder Produktion" wide>
      <ActionForm action={saveContractAction}>
        <input type="hidden" name="orderId" value={order.id} />
        <ContractFields creatives={selectable} fees={rights.fees} />
        <DialogActions>
          <SubmitButton pendingLabel="Legt an …">Vertrag anlegen</SubmitButton>
        </DialogActions>
      </ActionForm>
    </Dialog>
  ) : undefined;

  return (
    <Section
      title="Creator und externe Produktion"
      description={
        rights.fees && known.length > 0 ? (
          <>
            Vereinbarte Honorare: <Money cents={known.reduce((sum, c) => sum + (c.fee?.cents ?? 0), 0)} /> netto{known.length < contracts.filter((c) => c.status !== "ABGESAGT").length ? " (nicht bei allen hinterlegt)" : ""}
          </>
        ) : (
          "Liefertermine, vereinbarte Leistungen, Rohmaterial und Nutzungsrechte."
        )
      }
      actions={contracts.length > 0 ? create : undefined}
    >
      {contracts.length === 0 ? (
        <EmptyState icon="users" title="Noch kein Creator und keine Produktion" action={create}>
          Halten Sie fest, wer Material liefert, bis wann und wofür es genutzt werden darf. Die Akte erinnert dann vor Ablauf der Nutzungsrechte.
        </EmptyState>
      ) : (
        <ul className="border-b border-line">
          {contracts.map((c) => {
            const status = CREATOR_STATUS[c.status];
            const expired = c.usageDaysLeft !== null && c.usageDaysLeft < 0;
            const expiring = c.usageDaysLeft !== null && !expired && c.usageDaysLeft <= warnDays;
            const cancelled = c.status === "ABGESAGT";
            return (
              <li key={c.id} id={`vertrag-${c.id}`} className={`scroll-mt-24 border-t border-line py-5 ${cancelled ? "text-ink-mute" : ""}`}>
                <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-2">
                  <div className="min-w-0">
                    <h3 className="text-md font-semibold [overflow-wrap:anywhere]">{c.name}</h3>
                    <p className="text-sm">
                      <span className="text-ink-mute">{c.kind} · </span>
                      <State tone={status.tone}>{status.label}</State>
                      {c.contactInfo && <span className="text-ink-mute [overflow-wrap:anywhere]"> · {c.contactInfo}</span>}
                    </p>
                  </div>
                  {rights.work && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      {c.status === "ANGEFRAGT" && (
                        <ActionButton action={creatorStatusAction} fields={{ orderId: order.id, contractId: c.id, status: "BEAUFTRAGT" }} className="btn btn-secondary btn-sm">
                          Beauftragung vermerken
                        </ActionButton>
                      )}
                      {c.status === "BEAUFTRAGT" && (
                        <ActionButton action={creatorStatusAction} fields={{ orderId: order.id, contractId: c.id, status: "GELIEFERT" }} className="btn btn-secondary btn-sm">
                          Lieferung vermerken
                        </ActionButton>
                      )}
                      {c.status === "GELIEFERT" && (
                        <ActionButton action={creatorStatusAction} fields={{ orderId: order.id, contractId: c.id, status: "ABGESCHLOSSEN" }} className="btn btn-secondary btn-sm">
                          Vertrag abschließen
                        </ActionButton>
                      )}
                      {cancelled && (
                        <ActionButton action={creatorStatusAction} fields={{ orderId: order.id, contractId: c.id, status: "ANGEFRAGT" }} className="btn btn-quiet btn-sm">
                          Wieder anfragen
                        </ActionButton>
                      )}
                      <Dialog trigger={<><Icon name="edit" size={13} /> Bearbeiten</>} triggerClassName="btn btn-quiet btn-sm" title={`Vertrag mit ${c.name}`} wide>
                        <ActionForm action={saveContractAction}>
                          <input type="hidden" name="orderId" value={order.id} />
                          <input type="hidden" name="contractId" value={c.id} />
                          <ContractFields contract={c} creatives={[...selectable, ...c.creatives.filter((k) => !selectable.some((s) => s.id === k.id))]} fees={rights.fees} />
                          <DialogActions>
                            <SubmitButton pendingLabel="Speichert …">Vertrag speichern</SubmitButton>
                          </DialogActions>
                        </ActionForm>
                      </Dialog>
                      {(c.status === "ANGEFRAGT" || c.status === "BEAUFTRAGT") && (
                        <ActionButton action={creatorStatusAction} fields={{ orderId: order.id, contractId: c.id, status: "ABGESAGT" }} className="btn btn-quiet btn-sm" confirm={`Zusammenarbeit mit ${c.name} absagen? Zugeordnete Motive verlieren die Rechte aus diesem Vertrag.`}>
                          Absagen
                        </ActionButton>
                      )}
                      {(c.status === "ANGEFRAGT" || cancelled) && c.expenses === 0 && (
                        <ActionButton action={removeContractAction} fields={{ orderId: order.id, contractId: c.id }} className="btn btn-quiet btn-sm btn-icon" ariaLabel={`Vertrag mit ${c.name} entfernen`} confirm={`Vertrag mit ${c.name} entfernen?`}>
                          <Icon name="trash" size={13} />
                        </ActionButton>
                      )}
                    </div>
                  )}
                </div>

                <dl className="mt-3 grid gap-x-8 gap-y-3 sm:grid-cols-2 lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_minmax(0,1.2fr)]">
                  <div className="min-w-0">
                    <dt className="label">Vereinbarte Leistung</dt>
                    <dd className="mt-0.5 whitespace-pre-line text-base [overflow-wrap:anywhere]">{c.agreedWork || <span className="text-ink-faint">–</span>}</dd>
                    {c.fee && (
                      <>
                        <dt className="label mt-3">Honorar</dt>
                        <dd className="mt-0.5 text-base">
                          <Money cents={c.fee.cents} /> {c.fee.cents != null && <span className="text-sm text-ink-mute">netto</span>}
                        </dd>
                      </>
                    )}
                  </div>
                  <div className="min-w-0">
                    <dt className="label">Liefertermin</dt>
                    <dd className={`mt-0.5 text-base ${c.deliveryLate ? "text-red" : ""}`}>
                      <span className="num">{formatDay(c.deliveryDate)}</span>
                      {c.deliveryDate && !c.rawMaterialAt && !cancelled && c.status !== "ABGESCHLOSSEN" ? ` · ${relativeDay(c.deliveryDate, today)}` : ""}
                    </dd>
                    <dt className="label mt-3">Rohmaterial</dt>
                    <dd className="mt-0.5 text-base">
                      {c.rawMaterialAt ? (
                        <>
                          eingegangen am <span className="num">{formatInstant(c.rawMaterialAt)}</span>
                        </>
                      ) : (
                        <span className={c.deliveryLate ? "text-red" : "text-ink-mute"}>steht aus</span>
                      )}
                      {rights.work && !cancelled && (
                        <span className="mt-1 block">
                          <ActionButton action={rawMaterialAction} fields={{ orderId: order.id, contractId: c.id, received: !c.rawMaterialAt }} className="btn btn-quiet btn-sm -ml-2">
                            {c.rawMaterialAt ? "Eingang zurücknehmen" : "Eingang vermerken"}
                          </ActionButton>
                        </span>
                      )}
                    </dd>
                  </div>
                  <div className="min-w-0 sm:col-span-2 lg:col-span-1">
                    <dt className="label">Nutzungsrechte</dt>
                    <dd className="mt-0.5 text-base [overflow-wrap:anywhere]">
                      {c.usageScope || <span className="text-ink-mute">Umfang nicht festgehalten</span>}
                      <span className={`block text-sm ${expired ? "text-red" : expiring ? "text-amber" : "text-ink-mute"}`}>
                        {c.usageStart || c.usageEnd ? <span className="num">{formatPeriod(c.usageStart, c.usageEnd)}</span> : "Laufzeit nicht hinterlegt"}
                        {c.usageEnd ? (expired ? " · abgelaufen" : c.usageDaysLeft === 0 ? " · endet heute" : ` · noch ${c.usageDaysLeft} ${c.usageDaysLeft === 1 ? "Tag" : "Tage"}`) : c.usageStart ? " · unbefristet" : ""}
                      </span>
                    </dd>
                    <dt className="label mt-3">Motive</dt>
                    <dd className="mt-0.5 text-base">
                      {c.creatives.length === 0 ? (
                        <span className="text-ink-faint">–</span>
                      ) : (
                        c.creatives.map((k, i) => (
                          <span key={k.id}>
                            {i > 0 && ", "}
                            <Link href={`${here}/motive/${k.id}`} className="link">
                              {k.code} {k.title}
                            </Link>
                          </span>
                        ))
                      )}
                    </dd>
                  </div>
                </dl>
                {c.notes && <p className="mt-3 whitespace-pre-line text-sm text-ink-mute [overflow-wrap:anywhere]">{c.notes}</p>}
              </li>
            );
          })}
        </ul>
      )}
    </Section>
  );
}
