import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { Explain, Meter, Money, PageHeader, Section } from "@/components/ui/page";
import { addDays, addMonths, day, endOfMonth, formatDay, formatPeriod, isoDay, parseDay, startOfMonth, today as todayFn } from "@/lib/dates";
import { INVOICE_TYPE, TIME_KIND } from "@/lib/labels";
import { formatDuration, formatMoney, formatPercent } from "@/lib/money";
import { param, type RawParams } from "@/lib/params";
import { requirePermission } from "@/lib/session";
import { loadAgencyReport, NO_DOMAIN, timeDetail, type AgencyPeriod, type GroupRow } from "@/server/agency-report";
import { ReportsNav } from "../nav";

export const metadata: Metadata = { title: "Agenturauswertung" };

const PATH = "/berichte/agentur";

function presets(today: Date): { key: string; label: string; period: AgencyPeriod }[] {
  const year = today.getUTCFullYear();
  const lastMonth = addMonths(startOfMonth(today), -1);
  return [
    { key: "jahr", label: `Jahr ${year}`, period: { from: day(year, 1, 1), to: today } },
    { key: "quartal", label: "Dieses Quartal", period: { from: day(year, Math.floor(today.getUTCMonth() / 3) * 3 + 1, 1), to: today } },
    { key: "monat", label: "Dieser Monat", period: { from: startOfMonth(today), to: today } },
    { key: "vormonat", label: "Letzter Monat", period: { from: lastMonth, to: endOfMonth(lastMonth) } },
    { key: "12m", label: "Letzte 12 Monate", period: { from: addDays(addMonths(today, -12), 1), to: today } },
  ];
}

const hours = (minutes: number) => formatDuration(minutes);

/**
 * Agenturauswertung: Umsatz und Deckungsbeitrag nach Kunde und Leistung, geplante gegenüber
 * tatsächlichen Stunden, Korrekturrunden, Engpässe und Auslastung. Jede Zahl führt zu den
 * Belegen, Zeiteinträgen oder Vorgängen dahinter.
 */
export default async function AgencyReportPage({ searchParams }: { searchParams: Promise<RawParams> }) {
  const user = await requirePermission("reports.agency");
  const params = await searchParams;
  const today = todayFn();
  const options = presets(today);
  const from = parseDay(param(params, "von"));
  const to = parseDay(param(params, "bis"));
  const custom = !!from && !!to && from <= to;
  const preset = custom ? null : (options.find((o) => o.key === param(params, "zeitraum")) ?? options[0]);
  const period: AgencyPeriod = custom ? { from: from!, to: to! } : preset!.period;
  const report = await loadAgencyReport(user, period, today);
  const { perms } = report;
  const range = { von: isoDay(period.from), bis: isoDay(period.to) };
  const self = (extra: Record<string, string> = {}) => `${PATH}?${new URLSearchParams({ ...(custom ? range : { zeitraum: preset!.key }), ...extra }).toString()}`;
  const detailHref = (extra: Record<string, string>) => `${self(extra)}#vorgaenge`;

  // ── Vorgänge hinter einer Zahl ──
  const show = param(params, "zeige");
  const fCustomer = param(params, "kunde");
  const fDomain = param(params, "bereich");
  const fItem = param(params, "leistung");
  const fOrder = param(params, "auftrag");
  const fPerson = param(params, "person");
  const cumulative = param(params, "gesamt") === "1";
  const revenueDetail = show === "umsatz" && report.revenue ? report.revenue.lines.filter((l) => (!fCustomer || l.companyId === fCustomer) && (!fDomain || l.domain === fDomain)) : null;
  const times = show === "zeiten" ? await timeDetail(user, period, { companyId: fCustomer, domain: fDomain, orderItemId: fItem, orderId: fOrder, userId: fPerson, cumulative }) : null;
  const detailLabel =
    [
      fCustomer ? report.byCustomer.find((r) => r.key === fCustomer)?.label : null,
      fDomain ? report.byDomain.find((r) => r.key === fDomain)?.label : null,
      fItem ? report.hours.find((r) => r.itemId === fItem)?.title : null,
      fOrder ? report.hours.find((r) => r.orderId === fOrder)?.orderNumber : null,
      fPerson ? report.utilization.find((r) => r.userId === fPerson)?.name : null,
    ]
      .filter(Boolean)
      .join(" · ") || "gesamt";

  const num = (value: ReactNode, href: string | null) =>
    href ? (
      <Link href={href} className="link num" scroll>
        {value}
      </Link>
    ) : (
      <span className="num">{value}</span>
    );
  const scroller = (minWidth: string, children: ReactNode) => (
    <div className="scrollbar-thin -mx-4 overflow-x-auto px-4 sm:mx-0 sm:px-0">
      <table className="tbl" style={{ minWidth }}>
        {children}
      </table>
    </div>
  );

  const groupTable = (rows: GroupRow[], head: string, filterKey: "kunde" | "bereich") => {
    const max = Math.max(1, ...rows.map((r) => r.revenueCents ?? 0));
    if (rows.length === 0) return <p className="text-sm text-ink-mute">Im Zeitraum gibt es weder Belege noch erfasste Zeit.</p>;
    return scroller(
      perms.margins ? "46rem" : "30rem",
      <>
        <thead>
          <tr>
            <th>{head}</th>
            {perms.finance && <th className="w-[26%]">Umsatz netto</th>}
            <th className="text-right">Stunden</th>
            {perms.margins && <th className="text-right">Arbeitskosten</th>}
            {perms.margins && <th className="text-right">Fremdkosten</th>}
            {perms.finance && perms.margins && <th className="text-right">Deckungsbeitrag</th>}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.key}>
              <td className="[overflow-wrap:anywhere]">{filterKey === "kunde" && row.key !== "NONE" ? <Link href={`/kunden/${row.key}`} className="link">{row.label}</Link> : row.label}</td>
              {perms.finance && (
                <td>
                  <div className="flex items-center gap-2">
                    <div className="min-w-8 flex-1">
                      <Meter value={Math.max(0, row.revenueCents ?? 0)} max={max} label={`Umsatz ${row.label}`} />
                    </div>
                    {num(formatMoney(row.revenueCents), row.revenueCents ? detailHref({ zeige: "umsatz", [filterKey]: row.key }) : null)}
                  </div>
                </td>
              )}
              <td className="text-right">{row.minutes > 0 ? num(hours(row.minutes), detailHref({ zeige: "zeiten", [filterKey]: row.key })) : <span className="num text-ink-faint">–</span>}</td>
              {perms.margins && (
                <td className="text-right">
                  <Money cents={row.labourCents} />
                  {row.unratedMinutes > 0 && <span className="block text-xs text-amber">{hours(row.unratedMinutes)} ohne Kostensatz</span>}
                </td>
              )}
              {perms.margins && (
                <td className="text-right">
                  <Money cents={row.externalCents} />
                </td>
              )}
              {perms.finance && perms.margins && (
                <td className="text-right">
                  <Money cents={row.marginCents} className={row.marginCents !== null && row.marginCents < 0 ? "text-red" : ""} />
                  <span className="num block text-xs text-ink-mute">{row.marginBp === null ? "–" : formatPercent(row.marginBp)}</span>
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </>,
    );
  };

  return (
    <>
      <PageHeader title="Agenturauswertung" description={<>Zeitraum <span className="num">{formatPeriod(period.from, period.to)}</span>. Jede Zahl führt zu den Belegen, Zeiteinträgen oder Vorgängen dahinter.</>} />
      <ReportsNav />

      <div className="mb-6 flex flex-wrap items-end gap-x-5 gap-y-3">
        <div role="group" aria-label="Zeitraum" className="flex flex-wrap gap-1.5">
          {options.map((o) => (
            <Link key={o.key} href={`${PATH}?zeitraum=${o.key}`} aria-current={!custom && preset?.key === o.key ? "true" : undefined} className={`btn btn-sm ${!custom && preset?.key === o.key ? "btn-primary" : "btn-secondary"}`}>
              {o.label}
            </Link>
          ))}
        </div>
        <form method="get" action={PATH} className="flex flex-wrap items-end gap-2">
          <label className="text-xs text-ink-mute">
            <span className="mb-0.5 block">von</span>
            <input type="date" name="von" defaultValue={range.von} className="input input-sm num w-auto" required />
          </label>
          <label className="text-xs text-ink-mute">
            <span className="mb-0.5 block">bis</span>
            <input type="date" name="bis" defaultValue={range.bis} className="input input-sm num w-auto" required />
          </label>
          <button type="submit" className="btn btn-secondary btn-sm">
            Zeitraum anwenden
          </button>
        </form>
      </div>

      {(revenueDetail || times) && (
        <section id="vorgaenge" className="mb-8 scroll-mt-24 rounded-md border border-line-strong bg-sheet px-4 py-4" aria-label="Zugrunde liegende Vorgänge">
          <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-md">
              {revenueDetail ? "Belegpositionen" : cumulative ? "Zeiteinträge bis zum Ende des Zeitraums" : "Zeiteinträge im Zeitraum"}: {detailLabel}
            </h2>
            <Link href={self()} className="btn btn-quiet btn-sm" scroll={false}>
              Schließen
            </Link>
          </div>
          {revenueDetail &&
            (revenueDetail.length === 0 ? (
              <p className="text-sm text-ink-mute">Keine Belegpositionen.</p>
            ) : (
              scroller(
                "38rem",
                <>
                  <thead>
                    <tr>
                      <th>Beleg</th>
                      <th>Datum</th>
                      <th>Kunde</th>
                      <th>Position</th>
                      <th className="text-right">Netto</th>
                    </tr>
                  </thead>
                  <tbody>
                    {revenueDetail.map((l, i) => (
                      <tr key={i}>
                        <td>
                          <Link href={`/finanzen/rechnungen/${l.invoiceId}`} className="link num">
                            {l.invoiceNumber ?? "ohne Nummer"}
                          </Link>
                          {l.invoiceType !== "INVOICE" && <span className="block text-xs text-ink-mute">{INVOICE_TYPE[l.invoiceType] ?? l.invoiceType}</span>}
                        </td>
                        <td className="num">{formatDay(l.issueDate)}</td>
                        <td className="[overflow-wrap:anywhere]">{l.company}</td>
                        <td className="[overflow-wrap:anywhere]">
                          {l.title}
                          {l.media && <span className="block text-xs text-amber">Werbebudget – durchlaufend, kein Umsatz</span>}
                        </td>
                        <td className="text-right">
                          <Money cents={l.netCents} className={l.media ? "text-ink-mute" : ""} />
                        </td>
                      </tr>
                    ))}
                    <tr>
                      <td colSpan={4} className="font-medium">
                        Umsatz (ohne Werbebudget)
                      </td>
                      <td className="text-right font-semibold">
                        <Money cents={revenueDetail.filter((l) => !l.media).reduce((s, l) => s + l.netCents, 0)} />
                      </td>
                    </tr>
                  </tbody>
                </>,
              )
            ))}
          {times &&
            (times.length === 0 ? (
              <p className="text-sm text-ink-mute">Keine Zeiteinträge.</p>
            ) : (
              <>
                {scroller(
                  "40rem",
                  <>
                    <thead>
                      <tr>
                        <th>Datum</th>
                        <th>Person</th>
                        <th>Auftrag</th>
                        <th>Tätigkeit</th>
                        <th className="text-right">Dauer</th>
                        {perms.margins && <th className="text-right">Kosten</th>}
                      </tr>
                    </thead>
                    <tbody>
                      {times.map((t) => (
                        <tr key={t.id}>
                          <td className="num">{formatDay(t.date)}</td>
                          <td>{t.person}</td>
                          <td className="[overflow-wrap:anywhere]">
                            {t.order ? (
                              <Link href={`/auftraege/${t.order.id}`} className="link num">
                                {t.order.number}
                              </Link>
                            ) : (
                              "–"
                            )}
                            {t.item && <span className="block text-xs text-ink-mute">{t.item}</span>}
                          </td>
                          <td className="[overflow-wrap:anywhere]">
                            {t.description || t.activity}
                            <span className="block text-xs text-ink-mute">
                              {t.activity} · {TIME_KIND[t.kind] ?? t.kind}
                            </span>
                          </td>
                          <td className="num text-right">{hours(t.minutes)}</td>
                          {perms.margins && (
                            <td className="text-right">
                              <Money cents={t.costCents} />
                            </td>
                          )}
                        </tr>
                      ))}
                    </tbody>
                  </>,
                )}
                <p className="mt-2 text-sm text-ink-mute">
                  {times.length === 300 ? "Die 300 neuesten Einträge. " : ""}Summe <span className="num">{hours(times.reduce((s, t) => s + t.minutes, 0))}</span>. Bearbeiten in der{" "}
                  <Link href={`/zeiten?${new URLSearchParams({ ...(cumulative ? { bis: range.bis } : range), ...(fPerson ? { person: fPerson } : {}), ...(fCustomer && fCustomer !== "NONE" ? { kunde: fCustomer } : {}) }).toString()}`} className="link">
                    Zeiterfassung
                  </Link>
                  .
                </p>
              </>
            ))}
        </section>
      )}

      <div className="space-y-10">
        {report.revenue && (
          <Section title="Umsatz und Deckungsbeitrag" description="Netto, nach Belegdatum. Werbebudget des Kunden ist kein Agenturumsatz.">
            <table className="w-full max-w-xl text-base">
              <tbody>
                <tr className="border-b border-line">
                  <th scope="row" className="py-1.5 pr-3 text-left font-normal">
                    Umsatz <span className="text-ink-mute">aus {report.revenue.invoiceCount} {report.revenue.invoiceCount === 1 ? "Beleg" : "Belegen"}</span>
                  </th>
                  <td className="py-1.5 text-right font-semibold">{num(formatMoney(report.revenue.totalCents), detailHref({ zeige: "umsatz" }))}</td>
                </tr>
                {report.margin && (
                  <>
                    <tr className="border-b border-line">
                      <th scope="row" className="py-1.5 pr-3 text-left font-normal">
                        − Arbeitskosten
                        {report.margin.unratedMinutes > 0 && <span className="block text-xs text-amber">{hours(report.margin.unratedMinutes)} ohne Kostensatz fehlen hier – der Deckungsbeitrag ist insoweit zu hoch.</span>}
                      </th>
                      <td className="py-1.5 text-right">{num(formatMoney(report.margin.labourCents), detailHref({ zeige: "zeiten" }))}</td>
                    </tr>
                    <tr className="border-b border-line">
                      <th scope="row" className="py-1.5 pr-3 text-left font-normal">
                        − Fremdkosten
                      </th>
                      <td className="py-1.5 text-right">{num(formatMoney(report.margin.externalCents), `/finanzen/ausgaben?${new URLSearchParams(range).toString()}`)}</td>
                    </tr>
                    <tr className="border-b border-line-strong">
                      <th scope="row" className="py-1.5 pr-3 text-left font-semibold">
                        Deckungsbeitrag
                      </th>
                      <td className="py-1.5 text-right font-semibold">
                        <Money cents={report.margin.marginCents} className={report.margin.marginCents < 0 ? "text-red" : ""} />
                        <span className="num ml-2 font-normal text-ink-mute">{report.margin.marginBp === null ? "–" : formatPercent(report.margin.marginBp)}</span>
                      </td>
                    </tr>
                  </>
                )}
                <tr>
                  <th scope="row" className="py-1.5 pr-3 text-left font-normal text-ink-mute">
                    Durchlaufendes Werbebudget (kein Umsatz)
                  </th>
                  <td className="py-1.5 text-right text-ink-mute">{report.revenue.mediaCents === 0 ? <span className="text-sm">keines berechnet</span> : num(formatMoney(report.revenue.mediaCents), detailHref({ zeige: "umsatz" }))}</td>
                </tr>
              </tbody>
            </table>
            <div className="mt-3">
              <Explain summary="So wird gerechnet">
                <p>
                  <strong>Umsatz</strong> ist die Nettosumme aller Positionen der ausgestellten Belege mit Belegdatum im Zeitraum; Stornos und Korrekturen zählen mit ihrem Vorzeichen, Entwürfe nicht. Werbebudget zählt nie zum Umsatz: Zahlt der Kunde direkt an Google oder Meta, gibt es dazu keinen Beleg. Läuft es über die Agentur, steht es als durchlaufender Posten getrennt.
                </p>
                <p className="mt-1.5">
                  Probe: Umsatz <span className="num">{formatMoney(report.revenue.totalCents)}</span> + Werbebudget <span className="num">{formatMoney(report.revenue.mediaCents)}</span> = Nettosumme der Belege <span className="num">{formatMoney(report.revenue.invoiceNetCents)}</span>.
                </p>
                {perms.margins && (
                  <p className="mt-1.5">
                    <strong>Arbeitskosten</strong> sind die im Zeitraum erfassten Stunden (ohne „intern“) mal Kostensatz des Eintrags bzw. der Person. <strong>Fremdkosten</strong> sind die Ausgaben im Zeitraum ohne ausgelegtes Werbebudget. <strong>Deckungsbeitrag</strong> = Umsatz − Arbeitskosten − Fremdkosten. Umsatz zählt nach Belegdatum, Arbeit nach Leistungstag – bei Anzahlungen und Schlussrechnungen fallen beide in verschiedene Zeiträume.
                  </p>
                )}
              </Explain>
            </div>
          </Section>
        )}

        <Section title="Nach Kunde">{groupTable(report.byCustomer, "Kunde", "kunde")}</Section>
        <Section title="Nach Leistung" description="Zuordnung über die Leistung des Auftrags, zu der Belegposition, Zeiteintrag oder Ausgabe gehören.">
          {groupTable(report.byDomain.map((r) => (r.key === NO_DOMAIN ? { ...r, label: "Ohne Zuordnung zu einer Leistung" } : r)), "Leistungsbereich", "bereich")}
        </Section>

        <Section title="Geplante und tatsächliche Stunden" description="Je Leistung laufender oder im Zeitraum bearbeiteter Aufträge.">
          {report.hours.length === 0 ? (
            <p className="text-sm text-ink-mute">Keine Leistung mit Planung oder erfasster Zeit.</p>
          ) : (
            scroller(
              "40rem",
              <>
                <thead>
                  <tr>
                    <th>Auftrag und Leistung</th>
                    <th className="text-right">Geplant</th>
                    <th className="w-[28%]">Tatsächlich</th>
                    <th className="text-right">davon im Zeitraum</th>
                  </tr>
                </thead>
                <tbody>
                  {report.hours.map((row) => {
                    const over = row.plannedMinutes !== null && row.actualMinutes > row.plannedMinutes;
                    const filter: Record<string, string> = row.itemId ? { leistung: row.itemId } : { auftrag: row.orderId };
                    return (
                      <tr key={row.key}>
                        <td className="[overflow-wrap:anywhere]">
                          <Link href={`/auftraege/${row.orderId}`} className="link num">
                            {row.orderNumber}
                          </Link>{" "}
                          {row.title}
                          <span className="block text-xs text-ink-mute">
                            {row.company}
                            {row.monthly ? " · laufend, Planung je Monat" : ""}
                          </span>
                        </td>
                        <td className="num text-right">{row.plannedMinutes === null ? "–" : hours(row.plannedMinutes)}</td>
                        <td>
                          <div className="flex items-center gap-2">
                            <div className="min-w-8 flex-1">{row.plannedMinutes ? <Meter value={row.actualMinutes} max={row.plannedMinutes} tone={over ? "bad" : row.actualMinutes > row.plannedMinutes * 0.85 ? "warn" : "info"} label={`${hours(row.actualMinutes)} von ${hours(row.plannedMinutes)}`} /> : null}</div>
                            {row.actualMinutes > 0 ? num(hours(row.actualMinutes), detailHref({ zeige: "zeiten", ...filter, ...(row.monthly || !row.itemId ? {} : { gesamt: "1" }) })) : <span className="num text-ink-faint">–</span>}
                          </div>
                          {over && <span className="block text-xs text-red">{hours(row.actualMinutes - row.plannedMinutes!)} über Plan</span>}
                        </td>
                        <td className="text-right">{row.periodMinutes > 0 ? num(hours(row.periodMinutes), detailHref({ zeige: "zeiten", ...filter })) : <span className="num text-ink-faint">–</span>}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </>,
            )
          )}
          <div className="mt-3">
            <Explain summary="So wird gerechnet">
              Einmalige Leistungen: geplant ist der kalkulierte Aufwand der Leistung insgesamt, tatsächlich die gesamte bis zum Ende des Zeitraums erfasste Zeit. Laufende Leistungen: geplant ist der Monatsaufwand mal Anzahl der angefangenen Monate im Zeitraum, tatsächlich die im Zeitraum erfasste Zeit. Als „intern“ gebuchte Zeit zählt nicht. „–“ heißt: Für die Leistung ist kein Aufwand geplant.
              {!perms.allTimes && " Sie sehen nur Ihre eigenen Zeiteinträge."}
            </Explain>
          </div>
        </Section>

        <Section title="Korrekturrunden" description="Genutzte gegenüber vereinbarten Runden je Leistung.">
          {report.revisions.length === 0 ? (
            <p className="text-sm text-ink-mute">Keine Leistung mit vereinbarten oder geöffneten Korrekturrunden.</p>
          ) : (
            scroller(
              "34rem",
              <>
                <thead>
                  <tr>
                    <th>Auftrag und Leistung</th>
                    <th className="text-right">Vereinbart</th>
                    <th className="w-[26%]">Genutzt</th>
                    <th className="text-right">im Zeitraum geöffnet</th>
                  </tr>
                </thead>
                <tbody>
                  {report.revisions.map((row, i) => (
                    <tr key={i}>
                      <td className="[overflow-wrap:anywhere]">
                        <Link href={`/auftraege/${row.orderId}/freigaben`} className="link num">
                          {row.orderNumber}
                        </Link>{" "}
                        {row.title}
                        <span className="block text-xs text-ink-mute">{row.company}</span>
                      </td>
                      <td className="num text-right">{row.included}</td>
                      <td>
                        <div className="flex items-center gap-2">
                          <div className="min-w-8 flex-1">{row.included > 0 ? <Meter value={row.used} max={row.included} tone={row.used > row.included ? "bad" : row.used === row.included ? "warn" : "info"} label={`${row.used} von ${row.included} Korrekturrunden`} /> : null}</div>
                          {num(row.used, `/auftraege/${row.orderId}/freigaben`)}
                        </div>
                        {row.used > row.included && <span className="block text-xs text-red">{row.used - row.included} über dem Vereinbarten</span>}
                        {row.uncounted > 0 && <span className="block text-xs text-ink-mute">dazu {row.uncounted} nicht angerechnet</span>}
                      </td>
                      <td className="num text-right">{row.inPeriod > 0 ? row.inPeriod : <span className="text-ink-faint">–</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </>,
            )
          )}
          <div className="mt-3">
            <Explain summary="So wird gerechnet">Gezählt werden die bis zum Ende des Zeitraums geöffneten Korrekturrunden einer Leistung, die auf die vereinbarten Runden angerechnet werden. Runden, die ausdrücklich nicht angerechnet werden (z. B. Fehler der Agentur), stehen getrennt.</Explain>
          </div>
        </Section>

        <Section title="Engpässe" description="Was Arbeit heute aufhält – unabhängig vom gewählten Zeitraum.">
          {report.blockers.open.length === 0 ? (
            <p className="text-sm text-ink-mute">Zurzeit hält nichts die Arbeit auf.</p>
          ) : (
            <>
              <p className="mb-2 text-base text-ink-soft">
                {report.blockers.byKind.map((k, i) => (
                  <span key={k.kind}>
                    {i > 0 ? " · " : ""}
                    <span className="num font-semibold text-ink">{k.count}</span> × {k.kind} <span className="text-ink-mute">(ältester seit {k.oldestDays} {k.oldestDays === 1 ? "Tag" : "Tagen"})</span>
                  </span>
                ))}
              </p>
              <ul className="border-t border-line">
                {report.blockers.open.map((b) => (
                  <li key={b.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-4 border-b border-line py-2">
                    <div className="min-w-0 [overflow-wrap:anywhere]">
                      <span className="text-ink-mute">{b.kind}:</span>{" "}
                      <Link href={b.href} className="link">
                        {b.what}
                      </Link>
                      <span className="block text-sm text-ink-mute">
                        {b.orderNumber} · {b.company}
                        {b.blocks ? ` · hält auf: ${b.blocks}` : ""}
                      </span>
                    </div>
                    <span className={`num text-sm ${b.days > 14 ? "text-red" : b.days > 7 ? "text-amber" : "text-ink-soft"}`}>
                      seit {b.days} {b.days === 1 ? "Tag" : "Tagen"}
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}
          <p className="mt-2 text-sm text-ink-mute">
            Im Zeitraum aufgelöst: <span className="num">{report.blockers.resolvedInPeriod}</span>
            {report.blockers.resolvedAvgDays !== null ? <>, im Mittel nach <span className="num">{new Intl.NumberFormat("de-DE").format(report.blockers.resolvedAvgDays)}</span> Tagen</> : null}.
          </p>
        </Section>

        <Section title="Auslastung" description={<>Erfasste gegenüber verfügbarer Zeit{period.to > today ? <> bis heute (<span className="num">{formatDay(today)}</span>)</> : null}.</>}>
          {scroller(
            "40rem",
            <>
              <thead>
                <tr>
                  <th>Person</th>
                  <th className="text-right">Verfügbar</th>
                  <th className="w-[26%]">Erfasst</th>
                  <th className="text-right">Abrechenbar</th>
                  <th className="text-right">Kulanz</th>
                  <th className="text-right">Intern</th>
                </tr>
              </thead>
              <tbody>
                {report.utilization.map((u) => {
                  const total = u.billableMinutes + u.goodwillMinutes + u.internalMinutes;
                  const share = u.availableMinutes > 0 ? Math.round((total * 10000) / u.availableMinutes) : null;
                  return (
                    <tr key={u.userId}>
                      <td>
                        {u.name}
                        {u.absentDays > 0 && <span className="block text-xs text-ink-mute">{u.absentDays} {u.absentDays === 1 ? "Tag" : "Tage"} abwesend</span>}
                      </td>
                      <td className="num text-right">{hours(u.availableMinutes)}</td>
                      <td>
                        <div className="flex items-center gap-2">
                          <div className="min-w-8 flex-1">
                            <Meter value={total} max={Math.max(u.availableMinutes, 1)} tone={share !== null && share > 10000 ? "bad" : "info"} label={`${hours(total)} von ${hours(u.availableMinutes)}`} />
                          </div>
                          {total > 0 ? num(hours(total), detailHref({ zeige: "zeiten", person: u.userId })) : <span className="num text-ink-faint">–</span>}
                          <span className="num w-12 text-right text-xs text-ink-mute">{share === null ? "–" : formatPercent(share)}</span>
                        </div>
                      </td>
                      <td className="num text-right">{u.billableMinutes ? hours(u.billableMinutes) : "–"}</td>
                      <td className="num text-right">{u.goodwillMinutes ? hours(u.goodwillMinutes) : "–"}</td>
                      <td className="num text-right">{u.internalMinutes ? hours(u.internalMinutes) : "–"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </>,
          )}
          <div className="mt-3">
            <Explain summary="So wird gerechnet">
              Verfügbar sind die Wochenstunden der Person, verteilt auf Montag bis Freitag, für alle Arbeitstage des Zeitraums bis höchstens heute – ohne Feiertage und eingetragene Abwesenheiten. Erfasst ist alle im Zeitraum gebuchte Zeit. Der Anteil zeigt, wie viel der verfügbaren Zeit erfasst ist; nicht erfasste Arbeit erscheint hier nicht. Die Planung der kommenden Wochen steht unter{" "}
              <Link href="/kalender/auslastung" className="link">
                Kalender → Auslastung
              </Link>
              .{!perms.allTimes && " Sie sehen nur Ihre eigenen Zeiten."}
            </Explain>
          </div>
        </Section>
      </div>
    </>
  );
}
