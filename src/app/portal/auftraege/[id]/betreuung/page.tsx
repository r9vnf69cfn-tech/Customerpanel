import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionForm, CheckField, SubmitButton, TextArea } from "@/components/ui/form";
import { Meter, State } from "@/components/ui/page";
import { formatDay, formatInstant, formatMonth, today } from "@/lib/dates";
import { formatDuration, formatMoney } from "@/lib/money";
import { portalCare, type PortalCareContract } from "@/server/contracts";
import { getOrder } from "../../../data";
import { confirmPriceAction, decideExtraAction, declinePriceAction } from "./actions";

export const metadata: Metadata = { title: "Betreuung" };

// Betreuung aus Sicht des Kunden: zuerst, was auf eine Entscheidung wartet (Zusatzbudget,
// Preisänderung), dann der laufende Monat in der vereinbarten Darstellung, dann der Umfang.
// Entscheiden kann nur, wer in diesem Auftrag über das Budget bestimmt; nur diese Person sieht Preise.

function Contingent({ contract }: { contract: PortalCareContract }) {
  const p = contract.period;
  if (!p) {
    return <p className="text-base text-ink-soft">{contract.pause ? `Die Betreuung ruht bis ${formatDay(contract.pause.toDate)}.` : contract.status === "ENDED" || contract.status === "TERMINATED" ? "Der Vertrag ist beendet." : "Für diesen Monat ist noch kein Zeitraum angelegt."}</p>;
  }
  if (contract.display === "HIDDEN" || p.availableMinutes === null) {
    return <p className="text-base text-ink-soft">Die Betreuung ist als Pauschale vereinbart – ein Stundenkontingent wird nicht ausgewiesen.</p>;
  }
  const over = p.remainingMinutes !== null && p.remainingMinutes < 0;
  return (
    <div>
      {contract.display === "PERCENT" ? (
        <p className="text-base">
          <span className="num text-2xl font-semibold">{p.usedPct ?? 0} %</span> <span className="text-ink-mute">des vereinbarten Kontingents verbraucht</span>
        </p>
      ) : (
        <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
          <p className="text-base">
            <span className="num text-2xl font-semibold">{formatDuration(p.usedMinutes)}</span> <span className="text-ink-mute">von</span> <span className="num">{formatDuration(p.availableMinutes)}</span> <span className="text-ink-mute">verbraucht</span>
          </p>
          <p className={`text-base ${over ? "text-red" : ""}`}>
            {over ? "Überschritten um " : "Rest "}
            <span className="num font-medium">{formatDuration(Math.abs(p.remainingMinutes ?? 0))}</span>
          </p>
        </div>
      )}
      <div className="mt-3">
        <Meter value={p.usedMinutes} max={p.availableMinutes} tone={p.overrunExpected ? "warn" : "info"} label={`Kontingent ${formatMonth(p.periodStart)}`} />
      </div>
      {contract.display === "HOURS" && (p.carriedOverMinutes > 0 || p.extraApprovedMinutes > 0) && (
        <p className="mt-2 text-sm text-ink-mute">
          Darin enthalten:
          {p.carriedOverMinutes > 0 ? ` ${formatDuration(p.carriedOverMinutes)} Übertrag aus dem Vormonat` : ""}
          {p.carriedOverMinutes > 0 && p.extraApprovedMinutes > 0 ? "," : ""}
          {p.extraApprovedMinutes > 0 ? ` ${formatDuration(p.extraApprovedMinutes)} freigegebenes Zusatzbudget` : ""}.
        </p>
      )}
      {p.overrunExpected && !over && <p className="mt-2 text-sm text-amber">Mit den noch geplanten Arbeiten reicht das Kontingent in diesem Monat voraussichtlich nicht.</p>}
    </div>
  );
}

export default async function PortalCarePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const order = await getOrder(id);
  const care = await portalCare(order.viewer, order.id, today());
  if (!care || care.contracts.length === 0) notFound();
  const { mayDecide } = care;
  const lead = order.leadUser;

  return (
    <div className="max-w-2xl space-y-10">
      {care.contracts.map((contract) => {
        const open = contract.requests.filter((r) => r.status === "OPEN");
        const decided = contract.requests.filter((r) => r.status !== "OPEN");
        const change = contract.priceChange;
        return (
          <section key={contract.id} aria-labelledby={`vertrag-${contract.id}`}>
            <h2 id={`vertrag-${contract.id}`} className="text-xl [overflow-wrap:anywhere]">
              {contract.title}
            </h2>
            <p className="mt-1 text-sm text-ink-mute">
              Läuft seit <span className="num">{formatDay(contract.startDate)}</span>
              {contract.endDate ? (
                <>
                  {" "}
                  · endet am <span className="num">{formatDay(contract.endDate)}</span>
                </>
              ) : null}
            </p>

            {open.map((r) => (
              <div key={r.id} className="mt-5 rounded-md border border-line bg-sheet px-4 py-4" id={`anfrage-${r.id}`}>
                <p className="label">
                  <State tone="warn">{mayDecide ? "Wartet auf Ihre Entscheidung" : "Wartet auf Entscheidung"}</State>
                </p>
                <p className="mt-2 text-md font-medium">
                  <span className="num">{formatDuration(r.minutes)}</span> zusätzliche Zeit{contract.period ? ` für ${formatMonth(contract.period.periodStart)}` : ""}
                </p>
                <p className="mt-1 whitespace-pre-line text-base text-ink-soft [overflow-wrap:anywhere]">{r.reason}</p>
                <p className="mt-1 text-sm text-ink-mute">
                  Angefragt am {formatInstant(r.requestedAt)}
                  {r.requestedBy ? ` von ${r.requestedBy}` : ""}. Ohne Ihre Freigabe bleibt es beim vereinbarten Kontingent.
                </p>
                {mayDecide ? (
                  <div className="mt-4 flex flex-col gap-2 sm:flex-row">
                    <Dialog trigger={`${formatDuration(r.minutes)} freigeben`} triggerClassName="btn btn-primary btn-lg" title="Zusatzbudget freigeben" description={`Sie geben ${formatDuration(r.minutes)} zusätzliche Arbeitszeit frei. Sie wird wie für Mehrarbeit vereinbart abgerechnet.`}>
                      <ActionForm action={decideExtraAction} className="space-y-4">
                        <input type="hidden" name="orderId" value={order.id} />
                        <input type="hidden" name="requestId" value={r.id} />
                        <input type="hidden" name="decision" value="approve" />
                        <DialogActions>
                          <SubmitButton data-autofocus>Verbindlich freigeben</SubmitButton>
                        </DialogActions>
                      </ActionForm>
                    </Dialog>
                    <Dialog trigger="Ablehnen" triggerClassName="btn btn-secondary btn-lg" title="Zusatzbudget ablehnen" description="Es bleibt beim vereinbarten Kontingent. Was darüber hinausginge, wird in diesem Monat nicht umgesetzt.">
                      <ActionForm action={decideExtraAction} className="space-y-4">
                        <input type="hidden" name="orderId" value={order.id} />
                        <input type="hidden" name="requestId" value={r.id} />
                        <input type="hidden" name="decision" value="decline" />
                        <TextArea label="Hinweis an die Agentur (freiwillig)" name="note" rows={2} maxLength={500} data-autofocus />
                        <DialogActions>
                          <SubmitButton>Zusatzbudget ablehnen</SubmitButton>
                        </DialogActions>
                      </ActionForm>
                    </Dialog>
                  </div>
                ) : (
                  <p className="mt-3 text-sm text-ink-soft">Über das Budget dieses Auftrags entscheidet eine andere Person in Ihrem Unternehmen.</p>
                )}
              </div>
            ))}

            {change && (
              <div className="mt-5 rounded-md border border-line bg-sheet px-4 py-4" id={`preis-${change.id}`}>
                <p className="label">
                  <State tone="warn">{mayDecide ? "Wartet auf Ihre Bestätigung" : "Wartet auf Bestätigung"}</State>
                </p>
                <p className="mt-2 text-md font-medium">Preisänderung ab {formatMonth(change.effectiveFrom)}</p>
                {change.reason && <p className="mt-1 whitespace-pre-line text-base text-ink-soft [overflow-wrap:anywhere]">{change.reason}</p>}
                {mayDecide && change.newPriceCents !== null ? (
                  <>
                    <table className="mt-3 w-full max-w-sm text-base">
                      <tbody>
                        <tr>
                          <td className="py-0.5 text-ink-soft">Bisher je Monat</td>
                          <td className="num py-0.5 text-right">{formatMoney(change.oldPriceCents)}</td>
                        </tr>
                        <tr className="border-t border-line-strong font-medium">
                          <td className="pt-1.5">Neu je Monat ab {formatMonth(change.effectiveFrom)}</td>
                          <td className="num pt-1.5 text-right">{formatMoney(change.newPriceCents)}</td>
                        </tr>
                      </tbody>
                    </table>
                    <p className="mt-2 text-sm text-ink-mute">Nettobeträge. Frühere Monate und bereits gestellte Rechnungen bleiben unverändert. Ohne Ihre Bestätigung gilt weiter der bisherige Preis.</p>
                    <div className="mt-4 flex flex-col gap-2 sm:flex-row">
                      <Dialog trigger="Neuen Preis bestätigen" triggerClassName="btn btn-primary btn-lg" title="Preisänderung bestätigen" description={`${formatMoney(change.newPriceCents)} netto je Monat ab ${formatMonth(change.effectiveFrom)} – statt bisher ${formatMoney(change.oldPriceCents)}.`}>
                        <ActionForm action={confirmPriceAction} className="space-y-4">
                          <input type="hidden" name="orderId" value={order.id} />
                          <input type="hidden" name="changeId" value={change.id} />
                          <input type="hidden" name="shownPriceCents" value={change.newPriceCents} />
                          <CheckField name="agree" label={`Ich bestätige den neuen Preis ab ${formatMonth(change.effectiveFrom)}.`} data-autofocus />
                          <DialogActions>
                            <SubmitButton>Verbindlich bestätigen</SubmitButton>
                          </DialogActions>
                        </ActionForm>
                      </Dialog>
                      <Dialog trigger="Ablehnen" triggerClassName="btn btn-secondary btn-lg" title="Preisänderung ablehnen" description="Es gilt weiter der bisherige Preis. Ihre Agentur meldet sich bei Ihnen.">
                        <ActionForm action={declinePriceAction} className="space-y-4">
                          <input type="hidden" name="orderId" value={order.id} />
                          <input type="hidden" name="changeId" value={change.id} />
                          <TextArea label="Hinweis an die Agentur (freiwillig)" name="note" rows={2} maxLength={500} data-autofocus />
                          <DialogActions>
                            <SubmitButton>Preisänderung ablehnen</SubmitButton>
                          </DialogActions>
                        </ActionForm>
                      </Dialog>
                    </div>
                  </>
                ) : (
                  <p className="mt-3 text-sm text-ink-soft">Den Preis sieht und bestätigt die Person, die in Ihrem Unternehmen über das Budget dieses Auftrags entscheidet.</p>
                )}
              </div>
            )}

            <div className="mt-6 border-t border-line pt-4">
              <p className="label">{contract.period ? formatMonth(contract.period.periodStart) : "Laufender Monat"}</p>
              <div className="mt-2">
                <Contingent contract={contract} />
              </div>
            </div>

            {decided.length > 0 && (
              <ul className="mt-4 divide-y divide-line border-y border-line">
                {decided.map((r) => (
                  <li key={r.id} className="py-2.5 text-base">
                    <span className="num">{formatDuration(r.minutes)}</span> Zusatzbudget · <State tone={r.status === "APPROVED" ? "ok" : "neutral"}>{r.status === "APPROVED" ? "freigegeben" : "abgelehnt"}</State>
                    <span className="block text-sm text-ink-mute">
                      {r.decidedByName ?? "–"}
                      {r.method ? ` (${r.method})` : ""}
                      {r.decidedAt ? `, ${formatInstant(r.decidedAt)}` : ""}
                    </span>
                  </li>
                ))}
              </ul>
            )}

            <dl className="mt-6 space-y-4 border-t border-line pt-4">
              <div>
                <dt className="label">Vereinbarte Leistungen</dt>
                <dd className="mt-1 whitespace-pre-line text-base [overflow-wrap:anywhere]">{contract.includedServices || "–"}</dd>
              </div>
              {mayDecide && contract.priceCents !== null && (
                <div>
                  <dt className="label">Honorar</dt>
                  <dd className="mt-1 text-base">
                    <span className="num">{formatMoney(contract.priceCents)}</span> netto je Monat
                  </dd>
                </div>
              )}
            </dl>
          </section>
        );
      })}

      {lead && (
        <p className="border-t border-line pt-4 text-base text-ink-soft">
          Fragen zur Betreuung beantwortet {lead.name}
          {lead.email ? (
            <>
              {" "}
              ·{" "}
              <a href={`mailto:${lead.email}`} className="link [overflow-wrap:anywhere]">
                {lead.email}
              </a>
            </>
          ) : null}
          {lead.phone ? ` · ${lead.phone}` : ""}
        </p>
      )}
    </div>
  );
}
