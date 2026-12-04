import type { Metadata } from "next";
import Link from "next/link";
import {
  Explain,
  Meter,
  Money,
  PageHeader,
  Section,
} from "@/components/ui/page";
import { companyScope } from "@/lib/access";
import {
  addDays,
  addMonths,
  day,
  formatDay,
  formatPeriod,
  isoDay,
  parseDay,
  startOfMonth,
  toDay,
  today as todayFn,
} from "@/lib/dates";
import { formatPercent } from "@/lib/money";
import { param, type RawParams } from "@/lib/params";
import { requirePermission } from "@/lib/session";
import {
  loadSalesReport,
  NO_SERVICE,
  soldQuotes,
  type RateRow,
  type SalesPeriod,
} from "@/server/sales-report";
import { SalesNav } from "../nav";

export const metadata: Metadata = { title: "Vertriebsauswertung" };

const PATH = "/vertrieb/auswertung";

function presets(
  today: Date,
): { key: string; label: string; period: SalesPeriod }[] {
  const year = today.getUTCFullYear();
  const quarterStart = day(
    year,
    Math.floor(today.getUTCMonth() / 3) * 3 + 1,
    1,
  );
  return [
    {
      key: "12m",
      label: "Letzte 12 Monate",
      period: { from: addDays(addMonths(today, -12), 1), to: today },
    },
    {
      key: "quartal",
      label: "Dieses Quartal",
      period: { from: quarterStart, to: today },
    },
    {
      key: "jahr",
      label: `Jahr ${year}`,
      period: { from: day(year, 1, 1), to: today },
    },
    {
      key: "vorjahr",
      label: `Jahr ${year - 1}`,
      period: { from: day(year - 1, 1, 1), to: day(year - 1, 12, 31) },
    },
    {
      key: "monat",
      label: "Dieser Monat",
      period: { from: startOfMonth(today), to: today },
    },
  ];
}

/**
 * Vertriebsauswertung: Herkunft, angefragte und verkaufte Leistung, Abschlussquote, Zeit bis zum
 * Abschluss, Verlustgründe. Jede Zahl führt zur Liste der Anfragen oder Angebote dahinter.
 */
export default async function SalesReportPage({
  searchParams,
}: {
  searchParams: Promise<RawParams>;
}) {
  const user = await requirePermission("sales.view");
  const params = await searchParams;
  const today = todayFn();
  const options = presets(today);
  const from = parseDay(param(params, "von"));
  const to = parseDay(param(params, "bis"));
  const custom = !!from && !!to && from <= to;
  const preset = custom
    ? null
    : (options.find((o) => o.key === param(params, "zeitraum")) ?? options[0]);
  const period: SalesPeriod = custom
    ? { from: from!, to: to! }
    : preset!.period;
  const quoteScope = { company: companyScope(user) };
  const detail = param(params, "angebote");
  const [report, quotes] = await Promise.all([
    loadSalesReport(period, quoteScope),
    detail
      ? soldQuotes(period, quoteScope, detail === "alle" ? null : detail)
      : null,
  ]);

  const range = { von: isoDay(period.from), bis: isoDay(period.to) };
  const leads = (extra: Record<string, string>) =>
    `/vertrieb?${new URLSearchParams({ ansicht: "liste", status: "alle", ...range, ...extra }).toString()}`;
  const self = (extra: Record<string, string>) =>
    `${PATH}?${new URLSearchParams({ ...(custom ? range : { zeitraum: preset!.key }), ...extra }).toString()}`;
  const count = (value: number, href: string) =>
    value > 0 ? (
      <Link href={href} className="link num">
        {value}
      </Link>
    ) : (
      <span className="num text-ink-faint">0</span>
    );
  const total = report.total;
  const decided = total.won + total.lost;
  const soldLabel =
    detail && detail !== "alle"
      ? report.sold.find((s) => s.key === detail)?.title
      : null;

  const rateTable = (
    rows: RateRow[],
    head: string,
    filter: (row: RateRow) => Record<string, string>,
  ) => {
    const max = Math.max(1, ...rows.map((r) => r.received));
    return (
      <>
        <ul className="border-t border-line sm:hidden">
          {rows.map((row) => (
            <li key={row.key} className="border-b border-line py-2.5">
              <div className="flex items-baseline justify-between gap-3">
                <span className="min-w-0 font-medium [overflow-wrap:anywhere]">
                  {row.label}
                </span>
                <span className="num flex-none text-sm text-ink-mute">
                  Abschlussquote{" "}
                  {row.closeRateBp === null
                    ? "–"
                    : formatPercent(row.closeRateBp)}
                </span>
              </div>
              <div className="mt-1.5">
                <Meter
                  value={row.received}
                  max={max}
                  label={`${row.received} von ${total.received} Anfragen`}
                />
              </div>
              <p className="mt-1.5 text-sm text-ink-soft">
                {count(row.received, leads(filter(row)))} eingegangen ·{" "}
                {count(row.open, leads({ ...filter(row), status: "offen" }))}{" "}
                offen ·{" "}
                {count(row.won, leads({ ...filter(row), status: "gewonnen" }))}{" "}
                gewonnen ·{" "}
                {count(row.lost, leads({ ...filter(row), status: "verloren" }))}{" "}
                verloren
              </p>
            </li>
          ))}
        </ul>
        <div className="hidden overflow-x-auto sm:block">
          <table className="tbl min-w-[36rem]">
            <thead>
              <tr>
                <th className="w-[34%]">{head}</th>
                <th className="w-[22%]">Eingegangen</th>
                <th className="text-right">Offen</th>
                <th className="text-right">Gewonnen</th>
                <th className="text-right">Verloren</th>
                <th className="text-right">Abschlussquote</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.key}>
                  <td className="[overflow-wrap:anywhere]">{row.label}</td>
                  <td>
                    <span className="flex items-center gap-2.5">
                      <span className="w-6 flex-none text-right">
                        {count(row.received, leads(filter(row)))}
                      </span>
                      <span className="min-w-0 flex-1">
                        <Meter
                          value={row.received}
                          max={max}
                          label={`${row.received} von ${total.received} Anfragen`}
                        />
                      </span>
                    </span>
                  </td>
                  <td className="text-right">
                    {count(
                      row.open,
                      leads({ ...filter(row), status: "offen" }),
                    )}
                  </td>
                  <td className="text-right">
                    {count(
                      row.won,
                      leads({ ...filter(row), status: "gewonnen" }),
                    )}
                  </td>
                  <td className="text-right">
                    {count(
                      row.lost,
                      leads({ ...filter(row), status: "verloren" }),
                    )}
                  </td>
                  <td className="num text-right">
                    {row.closeRateBp === null ? (
                      <span className="text-ink-faint">–</span>
                    ) : (
                      formatPercent(row.closeRateBp)
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </>
    );
  };

  return (
    <div>
      <SalesNav />
      <PageHeader
        title="Auswertung"
        description={`Anfragen mit Eingang im Zeitraum ${formatPeriod(period.from, period.to)} und Angebote, die in dieser Zeit angenommen wurden.`}
      />

      <div className="mb-8 flex flex-wrap items-end gap-x-6 gap-y-3">
        <nav aria-label="Zeitraum" className="flex flex-wrap gap-1.5">
          {options.map((option) => (
            <Link
              key={option.key}
              href={`${PATH}?zeitraum=${option.key}`}
              aria-current={preset?.key === option.key ? "true" : undefined}
              className={`btn btn-sm ${preset?.key === option.key ? "btn-secondary font-semibold" : "btn-quiet"}`}
            >
              {option.label}
            </Link>
          ))}
        </nav>
        <form action={PATH} className="flex flex-wrap items-end gap-2">
          <label className="block">
            <span className="label mb-1 block">Von</span>
            <input
              type="date"
              name="von"
              defaultValue={isoDay(period.from)}
              className="input input-sm num"
              required
            />
          </label>
          <label className="block">
            <span className="label mb-1 block">Bis</span>
            <input
              type="date"
              name="bis"
              defaultValue={isoDay(period.to)}
              className="input input-sm num"
              required
            />
          </label>
          <button type="submit" className="btn btn-secondary btn-sm">
            Zeitraum anwenden
          </button>
        </form>
      </div>

      {total.received === 0 && report.acceptedQuotes === 0 ? (
        <p className="max-w-2xl text-md text-ink-mute">
          In diesem Zeitraum ist keine Anfrage eingegangen und kein Angebot
          angenommen worden. Wählen Sie einen anderen Zeitraum – oder sehen Sie
          in der{" "}
          <Link href="/vertrieb" className="link">
            Pipeline
          </Link>{" "}
          nach, was offen ist.
        </p>
      ) : (
        <div className="space-y-10">
          <section aria-labelledby="ueberblick" className="max-w-3xl">
            <h2 id="ueberblick" className="label">
              Überblick
            </h2>
            <p className="statement mt-2 text-xl sm:text-2xl">
              {count(total.received, leads({}))}{" "}
              {total.received === 1 ? "Anfrage" : "Anfragen"} eingegangen:{" "}
              {count(total.open, leads({ status: "offen" }))} offen,{" "}
              {count(total.won, leads({ status: "gewonnen" }))} gewonnen,{" "}
              {count(total.lost, leads({ status: "verloren" }))} verloren.
            </p>
            <dl className="mt-4 grid gap-x-10 gap-y-3 border-t border-line pt-3 sm:grid-cols-3">
              <div>
                <dt className="label">Abschlussquote</dt>
                <dd className="mt-0.5 text-md">
                  {total.closeRateBp === null ? (
                    <span className="text-ink-faint">–</span>
                  ) : (
                    <span className="num font-semibold">
                      {formatPercent(total.closeRateBp)}
                    </span>
                  )}
                  <span className="block text-sm text-ink-mute">
                    {decided === 0
                      ? "Noch nichts entschieden."
                      : `${total.won} von ${decided} entschiedenen Anfragen.`}
                  </span>
                </dd>
              </div>
              <div>
                <dt className="label">Zeit bis zum Abschluss</dt>
                <dd className="mt-0.5 text-md">
                  {report.daysToClose.median === null ? (
                    <span className="text-ink-faint">–</span>
                  ) : (
                    <span className="num font-semibold">
                      {report.daysToClose.median === 1
                        ? "1 Tag"
                        : `${report.daysToClose.median} Tage`}
                    </span>
                  )}
                  <span className="block text-sm text-ink-mute">
                    {report.daysToClose.count === 0
                      ? "Keine gewonnene Anfrage im Zeitraum."
                      : report.daysToClose.count === 1
                        ? "Eine gewonnene Anfrage."
                        : `Mittlerer Wert aus ${report.daysToClose.count} gewonnenen Anfragen, ${report.daysToClose.shortest} bis ${report.daysToClose.longest} Tage.`}
                  </span>
                </dd>
              </div>
              <div>
                <dt className="label">Angenommene Angebote</dt>
                <dd className="mt-0.5 text-md">
                  {report.acceptedQuotes > 0 ? (
                    <Link
                      href={`${self({ angebote: "alle" })}#angebote`}
                      className="link num font-semibold"
                    >
                      {report.acceptedQuotes}
                    </Link>
                  ) : (
                    <span className="num text-ink-faint">0</span>
                  )}
                  <span className="block text-sm text-ink-mute">
                    Nach dem Datum der Annahme.
                  </span>
                </dd>
              </div>
            </dl>
            <div className="mt-3">
              <Explain summary="So wird gerechnet">
                Gezählt werden Anfragen, die im Zeitraum eingegangen sind – ohne
                zusammengeführte und unseriöse. Die Abschlussquote ist gewonnen
                geteilt durch gewonnen plus verloren; offene Anfragen zählen
                nicht mit. Die Zeit bis zum Abschluss reicht vom Eingang bis zu
                dem Tag, an dem die Anfrage als gewonnen markiert wurde;
                angegeben ist der mittlere Wert (Median). Beträge sind netto und
                stammen aus den angenommenen Fassungen; Werbebudget, das Kunden
                direkt an die Plattform zahlen, ist nicht enthalten.
              </Explain>
            </div>
          </section>

          {report.bySource.length > 0 && (
            <Section title="Nach Herkunft">
              {rateTable(report.bySource, "Herkunft", (row) => ({
                herkunft: row.key,
              }))}
            </Section>
          )}

          {report.byRequested.length > 0 && (
            <Section
              title="Nach angefragter Leistung"
              description="Eine Anfrage kann mehrere Leistungen nennen und zählt dann in jeder Zeile."
            >
              {rateTable(report.byRequested, "Leistung", (row) => ({
                leistung: row.key === NO_SERVICE ? NO_SERVICE : row.key,
              }))}
            </Section>
          )}

          <Section
            title="Verkaufte Leistungen"
            description="Aus den Angeboten, die im Zeitraum angenommen wurden – mit der Auswahl, die der Kunde bestätigt hat."
          >
            {report.sold.length === 0 ? (
              <p className="text-sm text-ink-mute">
                Im Zeitraum wurde kein Angebot angenommen.
              </p>
            ) : (
              <>
                <ul className="border-t border-line sm:hidden">
                  {report.sold.map((row) => (
                    <li key={row.key} className="border-b border-line py-2.5">
                      <p className="font-medium [overflow-wrap:anywhere]">
                        {row.title}
                      </p>
                      <p className="mt-0.5 text-sm text-ink-soft">
                        <Link
                          href={`${self({ angebote: row.key })}#angebote`}
                          className="link num"
                        >
                          {row.quotes}
                        </Link>{" "}
                        {row.quotes === 1 ? "Angebot" : "Angebote"}
                        {row.oneTimeNetCents ? (
                          <>
                            {" "}
                            · <Money cents={row.oneTimeNetCents} /> einmalig
                          </>
                        ) : null}
                        {row.monthlyNetCents ? (
                          <>
                            {" "}
                            · <Money cents={row.monthlyNetCents} /> monatlich
                          </>
                        ) : null}
                      </p>
                    </li>
                  ))}
                </ul>
                <div className="hidden overflow-x-auto sm:block">
                  <table className="tbl min-w-[32rem]">
                    <thead>
                      <tr>
                        <th className="w-[44%]">Leistung</th>
                        <th className="text-right">Angebote</th>
                        <th className="text-right">Einmalig netto</th>
                        <th className="text-right">Monatlich netto</th>
                      </tr>
                    </thead>
                    <tbody>
                      {report.sold.map((row) => (
                        <tr key={row.key}>
                          <td className="[overflow-wrap:anywhere]">
                            {row.title}
                          </td>
                          <td className="text-right">
                            <Link
                              href={`${self({ angebote: row.key })}#angebote`}
                              className="link num"
                            >
                              {row.quotes}
                            </Link>
                          </td>
                          <td className="text-right">
                            {row.oneTimeNetCents ? (
                              <Money cents={row.oneTimeNetCents} />
                            ) : (
                              <span className="text-ink-faint">–</span>
                            )}
                          </td>
                          <td className="text-right">
                            {row.monthlyNetCents ? (
                              <Money cents={row.monthlyNetCents} />
                            ) : (
                              <span className="text-ink-faint">–</span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </Section>

          {quotes && (
            <Section
              id="angebote"
              title={
                soldLabel
                  ? `Angenommene Angebote mit „${soldLabel}“`
                  : "Angenommene Angebote"
              }
              actions={
                <Link href={self({})} className="btn btn-quiet btn-sm">
                  Liste schließen
                </Link>
              }
            >
              {quotes.length === 0 ? (
                <p className="text-sm text-ink-mute">Keine Angebote.</p>
              ) : (
                <ul className="max-w-3xl border-t border-line">
                  {quotes.map((quote) => (
                    <li key={quote.quoteId} className="border-b border-line">
                      <Link
                        href={`/vertrieb/angebote/${quote.quoteId}`}
                        className="grid gap-x-5 gap-y-0.5 py-2.5 hover:bg-ink/[0.025] sm:grid-cols-[minmax(0,1fr)_auto]"
                      >
                        <span className="min-w-0">
                          <span className="num font-medium text-ink">
                            {quote.number}
                          </span>{" "}
                          <span className="text-ink-soft [overflow-wrap:anywhere]">
                            {quote.title}
                          </span>
                          <span className="block text-sm text-ink-mute [overflow-wrap:anywhere]">
                            {quote.company} · Version {quote.versionNo} ·
                            angenommen am{" "}
                            <span className="num">
                              {formatDay(toDay(quote.acceptedAt))}
                            </span>
                          </span>
                        </span>
                        <span className="num whitespace-normal text-sm text-ink-soft sm:text-right">
                          <Money cents={quote.oneTimeNetCents} /> einmalig
                          {quote.monthlyNetCents ? (
                            <span className="block">
                              <Money cents={quote.monthlyNetCents} /> mtl.
                            </span>
                          ) : null}
                        </span>
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </Section>
          )}

          <Section title="Verlustgründe">
            {report.byReason.length === 0 ? (
              <p className="text-sm text-ink-mute">
                Im Zeitraum ging keine Anfrage verloren.
              </p>
            ) : (
              <ul className="max-w-2xl border-t border-line">
                {report.byReason.map((row) => (
                  <li
                    key={row.key}
                    className="grid grid-cols-[minmax(0,1fr)_2rem_minmax(0,8rem)] items-center gap-x-4 border-b border-line py-2"
                  >
                    <span className="[overflow-wrap:anywhere]">
                      {row.label}
                    </span>
                    <span className="text-right">
                      {count(
                        row.count,
                        leads({ status: "verloren", grund: row.key }),
                      )}
                    </span>
                    <Meter
                      value={row.count}
                      max={Math.max(1, total.lost)}
                      tone="bad"
                      label={`${row.count} von ${total.lost} verlorenen Anfragen`}
                    />
                  </li>
                ))}
              </ul>
            )}
          </Section>
        </div>
      )}
    </div>
  );
}
