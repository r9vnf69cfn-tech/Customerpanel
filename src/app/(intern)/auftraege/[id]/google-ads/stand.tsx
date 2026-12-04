import Link from "next/link";
import { CONNECTION, lookup } from "@/components/ads/labels";
import { Icon } from "@/components/ui/icons";
import { Explain, Money, Section, State } from "@/components/ui/page";
import { formatDay, formatMonth, relativeDay } from "@/lib/dates";
import { ACCESS_STATUS, TASK_STATUS } from "@/lib/labels";
import { formatMoney } from "@/lib/money";
import { SOURCE_LABEL } from "@/server/ads-data";
import { loadStand } from "./data";
import { areaHref, isoToDay, Row, type AreaProps } from "./shared";

// Stand: wo steht das Aufgabenpaket, wem gehört welches Geld, was fällt in den Daten auf.

export function ForecastSteps({ forecast }: { forecast: Awaited<ReturnType<typeof loadStand>>["forecast"] }) {
  const f = forecast;
  if (f.forecastCents === null || !f.basis) return <p>{f.reason ?? "Keine Prognose möglich."}</p>;
  const openDays = f.gapDays.length + f.remainingDays;
  return (
    <ol className="list-decimal space-y-1 pl-4">
      <li>
        Bekannte Ausgaben vom <span className="num">{isoToDay(f.monthStart)}</span> bis <span className="num">{isoToDay(f.lastDataDay)}</span>: <span className="num">{formatMoney(f.spentCents ?? 0)}</span> an <span className="num">{f.daysWithData}</span> Tagen mit Daten.
      </li>
      <li>
        Tagesdurchschnitt der letzten <span className="num">{f.basis.days}</span> Tage mit Ausgaben (<span className="num">{isoToDay(f.basis.from)}</span> bis <span className="num">{isoToDay(f.basis.to)}</span>): <span className="num">{formatMoney(f.basis.sumCents)}</span> ÷ <span className="num">{f.basis.days}</span> = <span className="num">{formatMoney(f.basis.avgCents)}</span>.
      </li>
      <li>
        Tage ohne Wert bis Monatsende: <span className="num">{f.remainingDays}</span> nach dem letzten Datenstand{f.gapDays.length > 0 && (
          <>
            {" "}
            und <span className="num">{f.gapDays.length}</span> Lücken davor
          </>
        )}{" "}
        = <span className="num">{openDays}</span> Tage × <span className="num">{formatMoney(f.basis.avgCents)}</span>.
      </li>
      <li>
        Prognose für den Monat: <span className="num">{formatMoney(f.spentCents ?? 0)}</span> + <span className="num">{formatMoney(f.forecastCents - (f.spentCents ?? 0))}</span> = <strong className="num font-semibold">{formatMoney(f.forecastCents)}</strong>.
      </li>
    </ol>
  );
}

export async function StandArea({ orderId, context, today, perms }: AreaProps) {
  const data = await loadStand(orderId, context, today);
  const { steps, alerts, status, forecast, dueJournal, upcoming } = data;
  const grant = context.grants.find((g) => g.required) ?? context.grants[0] ?? null;
  const media = context.mediaItems;
  const direct = media.length > 0 && media.every((m) => m.mediaPayer !== "VIA_AGENCY");
  const done = steps.filter((s) => s.state === "done").length;
  const sources = [...new Set(status.flatMap((s) => s.sources))].map((s) => SOURCE_LABEL[s] ?? s).join(", ");

  return (
    <div className="grid gap-x-10 gap-y-8 lg:grid-cols-[minmax(0,1fr)_21rem]">
      <div className="min-w-0 space-y-8">
        <Section title="Vom Briefing bis zur ersten Auswertung" description={`${done} von ${steps.length} Schritten sind belegt. Der Stand ergibt sich aus den Daten des Auftrags, nicht aus Häkchen.`}>
          <ol className="border-t border-line">
            {steps.map((step, index) => (
              <li key={step.key} className={`grid grid-cols-[1.75rem_minmax(0,1fr)] gap-x-2 border-b border-line py-3 ${step.state === "current" ? "bg-well/60 -mx-2 px-2" : ""}`}>
                <span className={`num mt-0.5 flex h-5 w-5 items-center justify-center rounded-full border text-xs ${step.state === "done" ? "border-green text-green" : step.state === "current" ? "border-cobalt font-semibold text-cobalt" : "border-line-strong text-ink-mute"}`} aria-hidden="true">
                  {step.state === "done" ? <Icon name="check" size={11} /> : index + 1}
                </span>
                <div className="min-w-0">
                  <p className="flex flex-wrap items-baseline gap-x-2">
                    <span className={step.state === "open" ? "text-ink-soft" : "font-medium"}>{step.title}</span>
                    <span className="text-xs text-ink-mute">{step.state === "done" ? "belegt" : step.state === "current" ? "aktueller Schritt" : "offen"}</span>
                  </p>
                  <p className="mt-0.5 text-base text-ink-soft">{step.evidence}</p>
                  {step.tasks.length > 0 && (
                    <ul className="mt-1.5 space-y-0.5">
                      {step.tasks.slice(0, 3).map((task) => (
                        <li key={task.id} className="flex flex-wrap items-baseline gap-x-2 text-sm">
                          <Link href={`/auftraege/${orderId}/aufgaben?aufgabe=${task.id}#aufgabe-${task.id}`} className="link [overflow-wrap:anywhere]">
                            {task.title}
                          </Link>
                          <span className="text-ink-mute">
                            {TASK_STATUS[task.status]?.label ?? task.status}
                            {task.dueDate && task.status !== "DONE" ? ` · ${relativeDay(task.dueDate, today)}` : ""}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                  {step.href && step.state !== "done" && (
                    <Link href={step.href} className="link mt-1.5 inline-flex items-center gap-1 text-sm">
                      {step.linkLabel} <Icon name="arrow-right" size={12} />
                    </Link>
                  )}
                </div>
              </li>
            ))}
          </ol>
        </Section>

        <Section title="Hinweise aus den Daten" description="Jeder Hinweis nennt Quelle, Zeitraum und Datenstand.">
          {alerts.length === 0 ? (
            <p className="text-base text-ink-mute">Keine Auffälligkeiten in den vorhandenen Daten{sources ? ` (${sources})` : ""}.</p>
          ) : (
            <ul className="divide-y divide-line border-y border-line">
              {alerts.map((alert) => (
                <li key={alert.key} className="py-3">
                  <State tone={alert.tone}>{alert.title}</State>
                  <p className="mt-1 text-base text-ink-soft">{alert.detail}</p>
                  <p className="mt-1 text-xs text-ink-mute">
                    Quelle: {alert.source}
                    {alert.period ? ` · Zeitraum: ${alert.period}` : ""}
                    {alert.compare ? ` · Vergleich: ${alert.compare}` : ""}
                    {alert.dataAsOf ? ` · ${alert.dataAsOf}` : ""}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </Section>

        {(dueJournal.length > 0 || upcoming.length > 0) && (
          <Section title="Steht an">
            <ul className="divide-y divide-line border-y border-line">
              {dueJournal.map((entry) => (
                <li key={entry.id} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 py-2.5">
                  <Link href={`${areaHref(orderId, "journal")}#eintrag-${entry.id}`} className="link min-w-0 [overflow-wrap:anywhere]">
                    Auswertung fällig: {entry.change}
                  </Link>
                  <span className="text-sm text-amber">{relativeDay(entry.evaluateOn, today)}</span>
                </li>
              ))}
              {upcoming.map((task) => (
                <li key={task.id} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 py-2.5">
                  <Link href={`/auftraege/${orderId}/aufgaben?aufgabe=${task.id}#aufgabe-${task.id}`} className="link min-w-0 [overflow-wrap:anywhere]">
                    {task.title}
                  </Link>
                  <span className="text-sm text-ink-mute">{task.dueDate ? relativeDay(task.dueDate, today) : "ohne Termin"}</span>
                </li>
              ))}
            </ul>
          </Section>
        )}
      </div>

      <aside className="min-w-0 space-y-8">
        <Section title="Konto und Zugang">
          {status.length === 0 ? (
            <p className="text-base text-amber">Diesem Auftrag ist noch kein Werbekonto zugeordnet.</p>
          ) : (
            <ul className="divide-y divide-line border-y border-line">
              {status.map((account) => (
                <li key={account.id} className="py-2.5">
                  <p className="font-medium [overflow-wrap:anywhere]">{account.name}</p>
                  <p className="num text-sm text-ink-mute">{account.externalId ?? "ohne Kundennummer"}</p>
                  <p className="mt-1.5">
                    <State tone={lookup(CONNECTION, account.connection).tone}>{lookup(CONNECTION, account.connection).label}</State>
                  </p>
                  <p className="mt-1 text-sm text-ink-mute">
                    {account.lastDate ? (
                      <>
                        Daten aus {account.sources.map((s) => SOURCE_LABEL[s] ?? s).join(" und ")}, letzter Stand <span className="num">{formatDay(account.lastDate)}</span>.
                      </>
                    ) : (
                      "Noch keine Daten. Sie entstehen durch CSV-Import oder Pflege von Hand."
                    )}
                  </p>
                </li>
              ))}
            </ul>
          )}
          <div className="mt-3">
            <p className="label">Zugang der Agentur</p>
            {grant ? (
              <p className="mt-1 text-sm text-ink-mute">
                <State tone={ACCESS_STATUS[grant.status]?.tone ?? "neutral"}>{ACCESS_STATUS[grant.status]?.label ?? grant.status}</State>
                <span className="mt-1 block">{grant.lastCheckedAt ? `Zuletzt geprüft am ${formatDay(grant.lastCheckedAt)}.` : "Noch nicht geprüft."}</span>
              </p>
            ) : (
              <p className="mt-1 text-sm text-amber">In der Zugangsübersicht ist kein Zugang zum Werbekonto hinterlegt.</p>
            )}
          </div>
          <Link href={`/auftraege/${orderId}/werbedaten?plattform=google`} className="link mt-3 inline-flex items-center gap-1 text-sm">
            Konto, Datenpflege und CSV-Import <Icon name="arrow-right" size={12} />
          </Link>
        </Section>

        <Section title="Werbebudget" description={direct ? "Zahlt der Kunde direkt an Google. Kein Umsatz der Agentur." : media.length ? "Läuft über die Agentur und wird getrennt vom Honorar geführt." : undefined}>
          <dl className="divide-y divide-line border-y border-line">
            <Row label={`Plan ${formatMonth(today)}`} hint={forecast.plan.prorated ? "Anteilig, weil sich das Budget im Monat ändert." : undefined}>
              <Money cents={forecast.plan.cents} />
            </Row>
            <Row label="Ausgaben bisher" hint={forecast.lastDataDay ? `Datenstand ${isoToDay(forecast.lastDataDay)}${sources ? ` · ${sources}` : ""}` : "Es liegen keine Ausgaben vor."}>
              <Money cents={forecast.spentCents} />
            </Row>
            <Row label="Prognose Monatsende" hint={forecast.forecastCents === null ? forecast.reason : undefined}>
              <Money cents={forecast.forecastCents} />
            </Row>
          </dl>
          {forecast.forecastCents !== null && (
            <div className="mt-2">
              <Explain summary="So wird gerechnet">
                <ForecastSteps forecast={forecast} />
              </Explain>
            </div>
          )}
          <Link href={areaHref(orderId, "budget")} className="link mt-3 inline-flex items-center gap-1 text-sm">
            Budgetplan und Änderungen <Icon name="arrow-right" size={12} />
          </Link>
        </Section>

        {perms.finance && (
          <Section title="Honorar der Agentur" description="Vergütung der Betreuung – getrennt vom Werbebudget.">
            <dl className="divide-y divide-line border-y border-line">
              {context.feeItems.map((fee) => (
                <Row key={fee.id} label={<span className="[overflow-wrap:anywhere]">{fee.title}</span>} hint={fee.contract ? `Vertrag ${fee.contract.number}` : undefined}>
                  <Money cents={fee.netCents} />
                  <span className="text-sm text-ink-mute">{fee.billing === "MONTHLY" ? " netto je Monat" : " netto"}</span>
                </Row>
              ))}
            </dl>
            <Link href={`/auftraege/${orderId}/finanzen`} className="link mt-3 inline-flex items-center gap-1 text-sm">
              Finanzen des Auftrags <Icon name="arrow-right" size={12} />
            </Link>
          </Section>
        )}
      </aside>
    </div>
  );
}
