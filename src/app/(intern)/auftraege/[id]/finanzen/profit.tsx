import Link from "next/link";
import type { ReactNode } from "react";
import { Explain, Section } from "@/components/ui/page";
import { formatDay } from "@/lib/dates";
import { formatDuration, formatMoney, formatPercent } from "@/lib/money";
import type { ProjectProfit } from "@/server/project-profit";

// Projektertrag eines Auftrags (nur mit dem Recht „Kalkulation einsehen“).
// Links der Ertrag: Honorar gegen Arbeits- und Fremdkosten, netto, unabhängig vom Zahlungseingang.
// Rechts die Liquidität: was berechnet, eingegangen und offen ist, brutto. Jede Zahl führt zu
// ihren Vorgängen – als Verweis oder als aufklappbare Aufstellung.

const missing = <span className="text-amber">fehlt</span>;
const dash = <span className="text-ink-mute">–</span>;

function Row({ label, hint, plan, actual, strong }: { label: ReactNode; hint?: ReactNode; plan: ReactNode; actual: ReactNode; strong?: boolean }) {
  return (
    <tr>
      <td className={`min-w-0 ${strong ? "font-semibold" : ""}`}>
        {label}
        {hint && <span className="block text-xs font-normal text-ink-mute [overflow-wrap:anywhere]">{hint}</span>}
      </td>
      <td className={`r num ${strong ? "font-semibold" : ""}`}>{plan}</td>
      <td className={`r num ${strong ? "font-semibold" : ""}`}>{actual}</td>
    </tr>
  );
}

export function ProfitSection({ orderId, orderNumber, profit }: { orderId: string; orderNumber: string; profit: ProjectProfit }) {
  const { planned, actual, cash, media, monthlyPlan } = profit;
  const invoicesHref = `/finanzen/rechnungen?q=${encodeURIComponent(orderNumber)}&zustand=alle`;
  const expensesHref = `/finanzen/ausgaben?auftrag=${orderId}`;
  const own = profit.expenses.filter((e) => !e.passThrough);
  const hasMedia = media.directMonthlyCents > 0 || media.viaAgencyMonthlyCents > 0 || media.invoicedNetCents > 0 || media.spentNetCents > 0;
  return (
    <Section id="projektertrag" title="Projektertrag" description="Zwei getrennte Fragen: Was bleibt vom Honorar – und was davon ist schon auf dem Konto?">
      <div className="grid gap-x-12 gap-y-8 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <div className="min-w-0">
          <h3 className="label border-b border-line-strong pb-1.5">Ertrag · netto, unabhängig vom Zahlungseingang</h3>
          <table className="tbl tbl-inset">
            <thead>
              <tr>
                <th></th>
                <th className="r">Voraussichtlich</th>
                <th className="r">Tatsächlich</th>
              </tr>
            </thead>
            <tbody>
              <Row
                label="Honorar"
                hint={
                  <>
                    <a href="#auftragswert" className="link">
                      vereinbart
                    </a>{" "}
                    ·{" "}
                    <Link href={invoicesHref} className="link">
                      berechnet
                    </Link>
                    {actual.recurringRevenueCents > 0 ? ` · davon laufende Betreuung ${formatMoney(actual.recurringRevenueCents)}` : ""}
                  </>
                }
                plan={planned.revenueCents === null ? dash : formatMoney(planned.revenueCents)}
                actual={formatMoney(actual.revenueCents)}
              />
              <Row
                label="− Arbeitskosten"
                hint={`${planned.minutes === null ? "Zeitansatz fehlt" : `${formatDuration(planned.minutes)} kalkuliert`} · ${formatDuration(actual.minutes)} erfasst`}
                plan={planned.revenueCents === null ? dash : planned.labourCents === null ? missing : formatMoney(planned.labourCents)}
                actual={
                  <>
                    {formatMoney(actual.labourCents)}
                    {actual.unratedMinutes > 0 && <span className="block text-xs font-normal text-amber">+ {formatDuration(actual.unratedMinutes)} ohne Satz</span>}
                  </>
                }
              />
              <Row
                label="− Fremdkosten"
                hint={
                  <Link href={expensesHref} className="link">
                    {own.reduce((sum, e) => sum + e.count, 0) === 1 ? "1 Beleg" : `${own.reduce((sum, e) => sum + e.count, 0)} Belege`}
                  </Link>
                }
                plan={planned.revenueCents === null ? dash : planned.externalCents === null ? missing : formatMoney(planned.externalCents)}
                actual={formatMoney(actual.externalCents)}
              />
              <Row
                strong
                label="Deckungsbeitrag"
                hint={!actual.complete ? "tatsächlich noch unvollständig – Zeit ohne Kostensatz fehlt" : undefined}
                plan={planned.marginCents === null ? dash : formatMoney(planned.marginCents)}
                actual={<span className={actual.marginCents < 0 ? "text-red" : ""}>{formatMoney(actual.marginCents)}</span>}
              />
              <Row label="Anteil am Honorar" plan={planned.marginBp === null ? dash : formatPercent(planned.marginBp)} actual={actual.marginBp === null ? dash : formatPercent(actual.marginBp)} />
            </tbody>
          </table>
          {profit.missing.length > 0 && <p className="mt-2 text-xs text-amber [overflow-wrap:anywhere]">Es fehlt: {profit.missing.join(", ")}. Fehlende Werte werden nicht als 0 gerechnet.</p>}
          {planned.revenueCents === null && <p className="mt-2 text-xs text-ink-mute">Dieser Auftrag hat keine einmaligen Leistungen – ein voraussichtlicher Deckungsbeitrag entsteht nur aus deren Kalkulation.</p>}
          {monthlyPlan && (
            <p className="mt-2 text-sm text-ink-soft [overflow-wrap:anywhere]">
              Laufende Betreuung je Monat: Honorar <span className="num">{formatMoney(monthlyPlan.feeCents)}</span>
              {monthlyPlan.labourCents === null ? (
                <> · Kalkulation der Arbeitszeit {missing}</>
              ) : (
                <>
                  {" "}
                  · kalkuliert <span className="num">{formatDuration(monthlyPlan.minutes)}</span> = <span className="num">{formatMoney(monthlyPlan.labourCents)}</span> Arbeitskosten · Deckungsbeitrag <span className="num font-medium">{formatMoney(monthlyPlan.marginCents)}</span>
                </>
              )}
            </p>
          )}

          <div className="mt-3 space-y-2">
            <details className="group text-sm">
              <summary className="link inline-flex cursor-pointer list-none items-center gap-1 [&::-webkit-details-marker]:hidden">Arbeitszeit je Person</summary>
              {profit.labour.length === 0 ? (
                <p className="mt-1.5 text-ink-mute">Zu diesem Auftrag ist noch keine Zeit erfasst.</p>
              ) : (
                <table className="tbl tbl-inset mt-1.5">
                  <thead>
                    <tr>
                      <th>Person</th>
                      <th className="r">Zeit</th>
                      <th className="r">Kostensatz</th>
                      <th className="r">Kosten</th>
                    </tr>
                  </thead>
                  <tbody>
                    {profit.labour.map((row) => (
                      <tr key={row.userId}>
                        <td className="[overflow-wrap:anywhere]">{row.name}</td>
                        <td className="r num">{formatDuration(row.minutes)}</td>
                        <td className="r num">{row.unratedMinutes === row.minutes ? missing : row.rateCents === null ? "verschieden" : `${formatMoney(row.rateCents)}/Std.`}</td>
                        <td className="r num">
                          {row.unratedMinutes === row.minutes ? missing : formatMoney(row.costCents)}
                          {row.unratedMinutes > 0 && row.unratedMinutes < row.minutes && <span className="block text-xs text-amber">{formatDuration(row.unratedMinutes)} ohne Satz</span>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              {actual.internalMinutes > 0 && <p className="mt-1 text-xs text-ink-mute">Dazu {formatDuration(actual.internalMinutes)} als „intern“ gebuchte Zeit – sie zählt nicht in die Arbeitskosten des Auftrags.</p>}
            </details>
            {profit.expenses.length > 0 && (
              <details className="group text-sm">
                <summary className="link inline-flex cursor-pointer list-none items-center gap-1 [&::-webkit-details-marker]:hidden">Fremdkosten je Kategorie</summary>
                <ul className="mt-1.5 border-t border-line">
                  {profit.expenses.map((row) => (
                    <li key={row.category} className="flex items-baseline justify-between gap-4 border-b border-line py-1">
                      <span className="min-w-0 [overflow-wrap:anywhere]">
                        {row.category} <span className="text-xs text-ink-mute">· {row.count === 1 ? "1 Beleg" : `${row.count} Belege`}{row.passThrough ? " · durchlaufend, nicht im Ertrag" : ""}</span>
                      </span>
                      <span className={`num ${row.passThrough ? "text-ink-mute" : ""}`}>{formatMoney(row.netCents)}</span>
                    </li>
                  ))}
                </ul>
              </details>
            )}
            <Explain summary="So wird gerechnet">
              <p>Voraussichtlich: vereinbartes Honorar der einmaligen Leistungen samt bestätigter Nachträge, abzüglich der kalkulierten Arbeitszeit zum internen Kostensatz und der erwarteten Fremdkosten.</p>
              <p className="mt-1">Tatsächlich: bisher berechnetes Honorar (netto) abzüglich der erfassten Arbeitszeit × Kostensatz der Person und der gebuchten Fremdkosten. Zahlungseingänge spielen hier keine Rolle – sie stehen unter Liquidität.</p>
              <p className="mt-1">Werbebudget ist nie Agenturumsatz: Zahlt der Kunde direkt an die Plattform, kommt es in keiner Zahl vor. Läuft es über die Agentur, ist es ein durchlaufender Posten und steht getrennt.</p>
            </Explain>
          </div>
        </div>

        <div className="min-w-0">
          <h3 className="label border-b border-line-strong pb-1.5">Liquidität · brutto, was geflossen ist</h3>
          <dl>
            <div className="flex items-baseline justify-between gap-4 border-b border-line py-1.5">
              <dt className="min-w-0">
                <Link href={invoicesHref} className="link">
                  Fakturiert
                </Link>
              </dt>
              <dd className="num text-right">{formatMoney(cash.invoicedGrossCents)}</dd>
            </div>
            <div className="border-b border-line py-1.5">
              <div className="flex items-baseline justify-between gap-4">
                <dt>Zahlungseingang</dt>
                <dd className="num text-right">{formatMoney(cash.paidCents)}</dd>
              </div>
              {cash.payments.length > 0 && (
                <details className="mt-0.5 text-sm">
                  <summary className="link inline-flex cursor-pointer list-none text-xs [&::-webkit-details-marker]:hidden">{cash.payments.length === 1 ? "1 Zahlung" : `${cash.payments.length} Zahlungen`} ansehen</summary>
                  <ul className="mt-1">
                    {cash.payments.map((payment) => (
                      <li key={payment.allocationId} className="flex items-baseline justify-between gap-4 py-0.5 text-ink-soft">
                        <span className="min-w-0">
                          <span className="num">{formatDay(payment.receivedOn)}</span> auf{" "}
                          <Link href={`/finanzen/rechnungen/${payment.invoiceId}`} className="link num">
                            {payment.invoiceNumber ?? "Rechnung"}
                          </Link>
                        </span>
                        <span className="num">{formatMoney(payment.amountCents)}</span>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </div>
            <div className="flex items-baseline justify-between gap-4 border-b border-ink py-1.5">
              <dt className="min-w-0 font-semibold">
                Offen
                {cash.overdueCents > 0 && <span className="block text-xs font-medium text-red">davon überfällig {formatMoney(cash.overdueCents)}</span>}
              </dt>
              <dd className="num text-right font-semibold">{formatMoney(cash.openCents)}</dd>
            </div>
            <div className="flex items-baseline justify-between gap-4 border-b border-line py-1.5 text-ink-soft">
              <dt className="min-w-0">
                <Link href={expensesHref} className="link">
                  Ausgaben bezahlt
                </Link>
              </dt>
              <dd className="num text-right">{cash.expensePaidGrossCents > 0 ? `− ${formatMoney(cash.expensePaidGrossCents)}` : formatMoney(0)}</dd>
            </div>
            <div className="flex items-baseline justify-between gap-4 py-1.5 text-ink-soft">
              <dt className="min-w-0">
                <Link href={`${expensesHref}&status=offen`} className="link">
                  Ausgaben noch nicht bezahlt
                </Link>
              </dt>
              <dd className="num text-right">{formatMoney(cash.expenseOpenGrossCents)}</dd>
            </div>
          </dl>
          {hasMedia && (
            <p className="mt-3 text-xs text-ink-mute [overflow-wrap:anywhere]">
              Werbebudget – kein Agenturumsatz
              {media.directMonthlyCents > 0 ? `: ${formatMoney(media.directMonthlyCents)} je Monat zahlt der Kunde direkt an die Plattform` : ""}
              {media.invoicedNetCents > 0 || media.spentNetCents > 0 ? `${media.directMonthlyCents > 0 ? ";" : ":"} über die Agentur berechnet ${formatMoney(media.invoicedNetCents)}, ausgelegt ${formatMoney(media.spentNetCents)} (netto, durchlaufend)` : ""}.
            </p>
          )}
        </div>
      </div>
    </Section>
  );
}
