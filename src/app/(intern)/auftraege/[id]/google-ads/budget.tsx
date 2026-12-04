import Link from "next/link";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionButton, ActionForm, CheckField, Field, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { Explain, Money, Section } from "@/components/ui/page";
import { formatDay, formatInstant, formatMonth, isoDay } from "@/lib/dates";
import { formatMoney, formatMoneyPlain } from "@/lib/money";
import { budgetPlanAt } from "@/server/ads";
import { changeBudgetAction, withdrawBudgetChangeAction } from "./actions";
import { loadBudget } from "./data";
import { isoToDay, Row, type AreaProps } from "./shared";
import { ForecastSteps } from "./stand";

// Budget: Plan, tatsächliche Ausgaben, Prognose mit sichtbarem Rechenweg und der lückenlose
// Verlauf der Änderungen. Eine Änderung hier ändert nur den Plan im Panel.

export async function BudgetArea({ orderId, item, context, today, perms, mayManage }: AreaProps) {
  const { changes, forecast, months, hasData } = await loadBudget(context, today);
  const current = budgetPlanAt(changes, today);
  const media = context.mediaItems;
  const direct = media.length > 0 && media.every((m) => m.mediaPayer !== "VIA_AGENCY");
  const agreed = media.reduce((sum, m) => sum + m.netCents, 0);
  const history = [...changes].reverse();

  return (
    <div className="grid gap-x-10 gap-y-8 lg:grid-cols-[minmax(0,1fr)_21rem]">
      <div className="min-w-0 space-y-8">
        <Section
          title={`Werbebudget ${formatMonth(today)}`}
          description={direct ? "Das Werbebudget zahlt der Kunde direkt an Google. Es ist kein Umsatz der Agentur und erscheint auf keiner Rechnung." : "Werbebudget und Honorar werden getrennt geführt."}
          actions={
            mayManage ? (
              <Dialog trigger="Budgetplan ändern" triggerClassName="btn btn-secondary btn-sm" title="Budgetplan ändern" description="Die Änderung wird mit Datum, Grund und Ihrem Namen festgehalten. Im Werbekonto ändert sich dadurch nichts – dort stellen Sie das Budget von Hand ein.">
                <ActionForm action={changeBudgetAction} className="space-y-4">
                  <input type="hidden" name="orderId" value={orderId} />
                  <input type="hidden" name="orderItemId" value={item.id} />
                  <p className="text-base">
                    Bisher geplant: <Money cents={current} /> <span className="text-ink-mute">je Monat</span>
                  </p>
                  <div className="grid gap-4 sm:grid-cols-2">
                    <Field label="Neues Monatsbudget in €" name="newMonthly" required inputMode="decimal" defaultValue={formatMoneyPlain(current)} data-autofocus />
                    <Field label="Gilt ab" name="effectiveFrom" type="date" required defaultValue={isoDay(today)} />
                  </div>
                  <TextArea label="Grund" name="reason" required rows={2} maxLength={500} placeholder="z. B. Saisonstart, Kunde wünscht mehr Anfragen" />
                  <Field label="Mit dem Kunden abgestimmt durch" name="approvedBy" maxLength={160} placeholder="Name beim Kunden" hint="Leer lassen, wenn die Abstimmung noch aussteht." />
                  <CheckField name="confirmed" required label="Ich ändere den Plan bewusst" hint="Das tatsächliche Budget im Werbekonto bleibt unverändert, bis es dort von Hand angepasst wird." />
                  <DialogActions>
                    <SubmitButton>Budgetplan ändern</SubmitButton>
                  </DialogActions>
                </ActionForm>
              </Dialog>
            ) : undefined
          }
        >
          <dl className="divide-y divide-line border-y border-line">
            <Row label="Plan für den Monat" hint={forecast.plan.prorated ? `Anteilig nach Tagen: ${forecast.plan.segments.map((s) => `${isoToDay(s.from)}–${isoToDay(s.to)} ${s.monthlyCents === null ? "ohne Plan" : formatMoney(s.monthlyCents)}`).join(", ")}.` : current === null ? "Es ist noch kein Monatsbudget geplant." : undefined}>
              <Money cents={forecast.plan.cents} className="font-medium" />
            </Row>
            <Row label="Ausgaben bisher" hint={forecast.lastDataDay ? `${forecast.daysWithData} Tage mit Daten, letzter Datenstand ${isoToDay(forecast.lastDataDay)}${forecast.gapDays.length ? `, ${forecast.gapDays.length} Tage ohne Wert` : ""}. Quelle: Werbedaten des Auftrags (Import oder Pflege von Hand).` : "Für diesen Auftrag liegen keine Ausgaben vor."}>
              <Money cents={forecast.spentCents} className="font-medium" />
            </Row>
            <Row label="Prognose bis Monatsende" hint={forecast.forecastCents === null ? forecast.reason : undefined}>
              <Money cents={forecast.forecastCents} className="font-medium" />
            </Row>
            <Row label="Abweichung der Prognose vom Plan">
              {forecast.deviationCents === null ? (
                "–"
              ) : (
                <span className={`num ${forecast.plan.cents && Math.abs(forecast.deviationCents) > forecast.plan.cents * 0.1 ? "font-medium text-amber" : ""}`}>
                  {forecast.deviationCents > 0 ? "+" : forecast.deviationCents < 0 ? "−" : ""}
                  {formatMoney(Math.abs(forecast.deviationCents))}
                </span>
              )}
            </Row>
          </dl>
          {forecast.forecastCents !== null && (
            <div className="mt-3">
              <Explain summary="So wird die Prognose gerechnet">
                <ForecastSteps forecast={forecast} />
              </Explain>
            </div>
          )}
          {!hasData && (
            <p className="notice mt-3">
              Es liegen keine Werbedaten vor. Ausgaben entstehen hier erst durch CSV-Import oder Pflege von Hand.{" "}
              <Link href={`/auftraege/${orderId}/werbedaten?plattform=google`} className="link">
                Werbedaten öffnen
              </Link>
            </p>
          )}
        </Section>

        <Section title="Plan und Ausgaben je Monat" description="Ausgaben aus den Werbedaten des Auftrags. Ein Strich bedeutet: kein Wert bekannt.">
          <div className="scrollbar-thin overflow-x-auto">
            <table className="tbl min-w-[34rem]">
              <thead>
                <tr>
                  <th>Monat</th>
                  <th className="text-right">Plan</th>
                  <th className="text-right">Ausgaben</th>
                  <th className="text-right">Tage mit Daten</th>
                  <th className="text-right">Ausgaben − Plan</th>
                </tr>
              </thead>
              <tbody>
                {months.map((month) => {
                  const diff = !month.current && month.plan.cents !== null && month.actual.costCents !== null && month.actual.missingDays.length === 0 ? month.actual.costCents - month.plan.cents : null;
                  return (
                    <tr key={isoDay(month.start)}>
                      <td>
                        {formatMonth(month.start)}
                        {month.current && <span className="text-ink-mute"> · läuft</span>}
                      </td>
                      <td className="text-right">
                        <Money cents={month.plan.cents} />
                      </td>
                      <td className="text-right">
                        <Money cents={month.actual.costCents} />
                      </td>
                      <td className="num text-right">
                        {month.actual.daysWithData} von {month.actual.days}
                      </td>
                      <td className="num text-right">{diff === null ? "–" : `${diff > 0 ? "+" : diff < 0 ? "−" : ""}${formatMoney(Math.abs(diff))}`}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <p className="mt-2 text-xs text-ink-mute">Die Abweichung steht nur für abgeschlossene Monate, in denen für jeden Tag Ausgaben vorliegen.</p>
        </Section>
      </div>

      <aside className="min-w-0 space-y-8">
        <Section title="Budgetänderungen" description="Wer hat wann was geändert – nichts wird überschrieben.">
          {history.length === 0 ? (
            <p className="text-base text-ink-mute">Noch kein Budget geplant.{agreed > 0 ? ` Vereinbart sind ${formatMoney(agreed)} je Monat.` : ""}</p>
          ) : (
            <ol className="divide-y divide-line border-y border-line">
              {history.map((change) => {
                const future = change.effectiveFrom.getTime() > today.getTime();
                return (
                  <li key={change.id} className="py-3">
                    <p className="flex flex-wrap items-baseline justify-between gap-x-3">
                      <span className="num text-sm text-ink-mute">
                        ab {formatDay(change.effectiveFrom)}
                        {future ? " · geplant" : ""}
                      </span>
                      <span className="text-base">
                        <Money cents={change.oldMonthlyCents} className="text-ink-mute" /> <Icon name="arrow-right" size={11} className="inline text-ink-mute" /> <Money cents={change.newMonthlyCents} className="font-medium" />
                      </span>
                    </p>
                    <p className="mt-1 text-base [overflow-wrap:anywhere]">{change.reason}</p>
                    <p className="mt-0.5 text-xs text-ink-mute">
                      Eingetragen von {change.createdByLabel ?? "unbekannt"} am {formatInstant(change.createdAt)}
                      {change.approvedBy ? ` · abgestimmt mit ${change.approvedBy}` : " · Abstimmung mit dem Kunden nicht vermerkt"}
                    </p>
                    {future && mayManage && (
                      <ActionButton action={withdrawBudgetChangeAction} fields={{ orderId, changeId: change.id }} className="btn btn-quiet btn-sm -ml-2 mt-1" confirm={`Geplante Änderung ab ${formatDay(change.effectiveFrom)} zurückziehen?`}>
                        Zurückziehen
                      </ActionButton>
                    )}
                  </li>
                );
              })}
            </ol>
          )}
        </Section>

        {perms.finance && (
          <Section title="Honorar der Agentur" description="Getrennt vom Werbebudget.">
            <dl className="divide-y divide-line border-y border-line">
              {context.feeItems.map((fee) => (
                <Row key={fee.id} label={<span className="[overflow-wrap:anywhere]">{fee.title}</span>}>
                  <Money cents={fee.netCents} />
                  <span className="text-sm text-ink-mute">{fee.billing === "MONTHLY" ? " netto je Monat" : " netto"}</span>
                </Row>
              ))}
            </dl>
          </Section>
        )}
      </aside>
    </div>
  );
}
