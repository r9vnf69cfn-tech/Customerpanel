import Link from "next/link";
import { Fragment, type ReactNode } from "react";
import { Icon } from "@/components/ui/icons";
import {
  formatDay,
  formatDayShort,
  formatInstant,
  formatPeriod,
  parseDay,
} from "@/lib/dates";
import {
  ATTRIBUTION_NOTE,
  dataStatus,
  formatKpi,
  KPI_LABEL,
  kpiChange,
  TEXT_SECTIONS,
  type KpiField,
  type PlatformKpis,
  type ReportEvent,
  type ReportMetrics,
  type ReportView,
} from "@/server/reports";

// Darstellung eines Berichts – dieselbe für die Vorschau in der Agentur, das Kundenportal und
// (als Vorlage) das PDF. Zuerst für 390 px gebaut: eine Spalte, Tabellen mit wenigen Spalten.

const SHORT: Record<KpiField, string> = {
  sessions: "Sitzungen",
  impressions: "Impr.",
  reach: "Reichw.",
  clicks: "Klicks",
  costCents: "Kosten",
  conversions: "Conv.",
  conversionValueCents: "Wert",
};

/** Spalten des Verlaufs: der führende Messwert bekommt den Balken, dazu höchstens zwei weitere. */
function trendFields(p: PlatformKpis): KpiField[] {
  const order: KpiField[] = [
    "sessions",
    "clicks",
    "costCents",
    "conversions",
    "impressions",
    "reach",
    "conversionValueCents",
  ];
  return order.filter((f) => p.fields.includes(f)).slice(0, 3);
}

function Events({ events }: { events: ReportEvent[] }) {
  return (
    <ul className="space-y-1">
      {events.map((e) => (
        <li key={e.id} className="flex items-start gap-2 text-sm text-ink-soft">
          <Icon
            name="flag"
            size={13}
            className="mt-[3px] flex-none text-cobalt"
          />
          <span className="min-w-0 [overflow-wrap:anywhere]">
            <span className="num">{formatDayShort(parseDay(e.date))}</span> ·{" "}
            {e.kind}: <span className="font-medium text-ink">{e.title}</span>
            {e.note ? <span className="text-ink-mute"> – {e.note}</span> : null}
          </span>
        </li>
      ))}
    </ul>
  );
}

function Platform({ p, events }: { p: PlatformKpis; events: ReportEvent[] }) {
  const fields = trendFields(p);
  const lead = fields[0];
  const max = lead
    ? Math.max(1, ...p.buckets.map((b) => b.values[lead].value ?? 0))
    : 1;
  const incomplete = p.buckets.some((b) =>
    fields.some(
      (f) => b.values[f].value !== null && b.values[f].missingDays > 0,
    ),
  );
  return (
    <div className="border-t border-line pt-4" data-platform={p.platform}>
      <h3 className="text-md font-semibold">{p.label}</h3>
      <p className="mt-0.5 text-xs text-ink-mute [overflow-wrap:anywhere]">
        {dataStatus(p)}
      </p>

      <table className="mt-3 w-full text-base">
        <thead>
          <tr className="border-b border-line text-left text-xs text-ink-mute">
            <th className="py-1.5 pr-2 font-medium">Kennzahl</th>
            <th className="py-1.5 pl-2 text-right font-medium">Zeitraum</th>
            <th className="py-1.5 pl-2 text-right font-medium">Zuvor</th>
          </tr>
        </thead>
        <tbody>
          {p.fields.map((f) => {
            const total = p.totals[f];
            const before = p.previous?.[f];
            const change = kpiChange(total, before);
            return (
              <tr key={f} className="border-b border-line align-top">
                <td className="py-1.5 pr-2">
                  {KPI_LABEL[f]}
                  {total.missingDays > 0 && (
                    <span className="block text-xs text-amber">
                      an {total.missingDays} von {p.days} Tagen fehlt der Wert
                    </span>
                  )}
                </td>
                <td className="num py-1.5 pl-2 text-right font-semibold">
                  {formatKpi(f, total.value)}
                </td>
                <td className="num py-1.5 pl-2 text-right text-ink-mute">
                  {before ? formatKpi(f, before.value) : "–"}
                  {change && <span className="block text-xs">{change}</span>}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>

      {lead && p.buckets.length > 1 && (
        <div className="mt-4">
          <p className="label mb-1">
            Verlauf {p.days <= 14 ? "je Tag" : "je Woche"}
          </p>
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-line text-left text-xs text-ink-mute">
                <th className="py-1 pr-2 font-medium">
                  {p.days <= 14 ? "Tag" : "Woche"}
                </th>
                <th className="w-[34%] py-1 font-medium">{KPI_LABEL[lead]}</th>
                {fields.map((f) => (
                  <th key={f} className="py-1 pl-2 text-right font-medium">
                    {SHORT[f]}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {p.buckets.map((b) => {
                const inBucket = events.filter(
                  (e) => e.date >= b.from && e.date <= b.to,
                );
                const leadValue = b.values[lead].value;
                return (
                  <Fragment key={b.from}>
                    <tr
                      className={`align-top ${inBucket.length ? "" : "border-b border-line"}`}
                    >
                      <td className="py-1.5 pr-2">
                        <span className="num">{b.label}</span>
                        {p.days > 14 && (
                          <span className="num block text-xs text-ink-mute">
                            {formatDayShort(parseDay(b.from))}–
                            {formatDayShort(parseDay(b.to))}
                          </span>
                        )}
                      </td>
                      <td className="py-1.5">
                        {leadValue === null ? (
                          <span className="text-xs text-ink-faint">
                            keine Werte
                          </span>
                        ) : (
                          <div
                            className="mt-[7px] h-1.5 w-full rounded-xs bg-well-deep"
                            role="img"
                            aria-label={`${KPI_LABEL[lead]} ${formatKpi(lead, leadValue)}`}
                          >
                            <div
                              className="h-full rounded-xs bg-cobalt"
                              style={{
                                width: `${Math.max(leadValue > 0 ? 2 : 0, (leadValue / max) * 100)}%`,
                              }}
                            />
                          </div>
                        )}
                      </td>
                      {fields.map((f) => (
                        <td key={f} className="num py-1.5 pl-2 text-right">
                          {formatKpi(f, b.values[f].value)}
                          {b.values[f].value !== null &&
                          b.values[f].missingDays > 0 ? (
                            <span className="text-amber">*</span>
                          ) : null}
                        </td>
                      ))}
                    </tr>
                    {inBucket.length > 0 && (
                      <tr className="border-b border-line">
                        <td colSpan={fields.length + 2} className="pb-1.5">
                          {inBucket.map((e) => (
                            <span
                              key={e.id}
                              className="flex items-start gap-1 text-xs text-cobalt"
                            >
                              <Icon
                                name="flag"
                                size={11}
                                className="mt-[2px] flex-none"
                              />
                              <span className="[overflow-wrap:anywhere]">
                                <span className="num">
                                  {formatDayShort(parseDay(e.date))}
                                </span>{" "}
                                {e.kind}: {e.title}
                              </span>
                            </span>
                          ))}
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
          {incomplete && (
            <p className="mt-1.5 text-xs text-ink-mute">
              <span className="text-amber">*</span> unvollständig: an einzelnen
              Tagen fehlt der Wert. Fehlende Werte sind nicht als 0 gerechnet.
            </p>
          )}
        </div>
      )}
    </div>
  );
}

/** Kennzahlen mit Zeitraum, Quelle, Datenstand, Verlauf und Ereignissen. */
export function KpiBlock({
  metrics,
  stand,
}: {
  metrics: ReportMetrics;
  stand: ReactNode;
}) {
  const hasConversions = metrics.platforms.some(
    (p) => p.totals.conversions.value !== null,
  );
  return (
    <div className="space-y-5">
      <p className="text-sm text-ink-mute">
        Zeitraum{" "}
        <span className="num">
          {formatPeriod(parseDay(metrics.from), parseDay(metrics.to))}
        </span>
        , verglichen mit{" "}
        <span className="num">
          {formatPeriod(
            parseDay(metrics.previousFrom),
            parseDay(metrics.previousTo),
          )}
        </span>
        . {stand}
      </p>
      {metrics.platforms.length === 0 && metrics.missing.length === 0 && (
        <p className="text-base text-ink-soft">
          Für diesen Zeitraum liegen keine Messwerte vor.
        </p>
      )}
      {metrics.platforms.map((p) => (
        <Platform key={p.platform} p={p} events={metrics.events} />
      ))}
      {metrics.missing.map((m) => (
        <div
          key={m.platform}
          className="border-t border-line pt-4"
          data-platform-missing={m.platform}
        >
          <h3 className="text-md font-semibold">{m.label}</h3>
          <p className="mt-0.5 text-base text-ink-soft">
            {m.reason} Die Werte bleiben leer.
          </p>
        </div>
      ))}
      {metrics.events.length > 0 && (
        <div className="border-t border-line pt-4">
          <p className="label mb-1.5">Ereignisse im Zeitraum</p>
          <Events events={metrics.events} />
        </div>
      )}
      {hasConversions && (
        <p className="notice notice-info text-sm" data-hinweis="zuschreibung">
          {ATTRIBUTION_NOTE}
        </p>
      )}
    </div>
  );
}

export interface DecisionLink {
  key: string;
  kind: string;
  title: string;
  /** Ziel der Handlung; null, wenn der Betrachter dort nichts entscheiden kann. */
  href: string | null;
  action: string;
  /** Inzwischen erledigt. */
  done: boolean;
}

/** Bericht als ruhiges Blatt: Ziel, Kennzahlen, Arbeit, Erkenntnisse, Maßnahmen, Entscheidungen. */
export function ReportSheet({
  view,
  decisions,
  footer,
}: {
  view: ReportView;
  decisions: DecisionLink[];
  footer?: ReactNode;
}) {
  const text = (key: (typeof TEXT_SECTIONS)[number]["key"]) =>
    view.texts[key].trim();
  const stand =
    view.frozen && view.dataAsOf ? (
      <>
        Stand der Zahlen:{" "}
        <span className="num">{formatInstant(view.dataAsOf)}</span>, bei
        Veröffentlichung festgehalten.
      </>
    ) : (
      <>
        Stand der Zahlen:{" "}
        <span className="num">
          {formatInstant(new Date(view.metrics.computedAt))}
        </span>{" "}
        (Entwurf, noch nicht festgehalten).
      </>
    );
  const block = (title: string, body: ReactNode, id: string) => (
    <section className="mt-8" aria-labelledby={`bericht-${id}`}>
      <h2 id={`bericht-${id}`} className="text-lg">
        {title}
      </h2>
      <div className="mt-2">{body}</div>
    </section>
  );
  const prose = (value: string) => (
    <p className="whitespace-pre-line text-md text-ink-soft [overflow-wrap:anywhere]">
      {value}
    </p>
  );
  return (
    <article data-bericht={view.id}>
      <p className="label">
        Bericht ·{" "}
        <span className="num">
          {formatPeriod(view.periodStart, view.periodEnd)}
        </span>
      </p>
      <h1 className="mt-1 text-2xl [overflow-wrap:anywhere] sm:text-3xl">
        {view.title}
      </h1>
      <p className="mt-1 text-base text-ink-mute [overflow-wrap:anywhere]">
        {view.company}
        {view.order ? ` · ${view.order.title}` : ""}
        {view.publishedAt ? (
          <>
            {" "}
            · veröffentlicht am{" "}
            <span className="num">{formatDay(view.publishedAt)}</span>
          </>
        ) : null}
      </p>

      {decisions.some((d) => !d.done) && (
        <div
          className="mt-5 border-l-2 border-cobalt pl-3"
          data-entscheidungen="offen"
        >
          <p className="label">Ihre Entscheidung ist gefragt</p>
          <ul className="mt-1.5 space-y-2">
            {decisions
              .filter((d) => !d.done)
              .map((d) => (
                <li
                  key={d.key}
                  className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5"
                >
                  <span className="min-w-0 text-md [overflow-wrap:anywhere]">
                    <span className="text-ink-mute">{d.kind}:</span> {d.title}
                  </span>
                  {d.href ? (
                    <Link href={d.href} className="btn btn-primary btn-sm">
                      {d.action}
                    </Link>
                  ) : (
                    <span className="text-sm text-ink-mute">
                      liegt bei Ihrer Kollegin oder Ihrem Kollegen
                    </span>
                  )}
                </li>
              ))}
          </ul>
        </div>
      )}

      {text("goal") && block("Geschäftsziel", prose(text("goal")), "ziel")}
      {block(
        "Kennzahlen",
        <KpiBlock metrics={view.metrics} stand={stand} />,
        "kennzahlen",
      )}
      {text("workDone") &&
        block("Geleistete Arbeit", prose(text("workDone")), "arbeit")}
      {text("insights") &&
        block("Erkenntnisse", prose(text("insights")), "erkenntnisse")}
      {text("nextSteps") &&
        block("Nächste Maßnahmen", prose(text("nextSteps")), "massnahmen")}
      {(text("decisions") || decisions.length > 0) &&
        block(
          "Erforderliche Entscheidungen",
          <>
            {text("decisions") && prose(text("decisions"))}
            {decisions.length > 0 && (
              <ul className="mt-3 border-t border-line">
                {decisions.map((d) => (
                  <li
                    key={d.key}
                    className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-b border-line py-2"
                  >
                    <span className="min-w-0 text-base [overflow-wrap:anywhere]">
                      <span className="text-ink-mute">{d.kind}:</span> {d.title}
                    </span>
                    {d.done ? (
                      <span className="state state-ok">erledigt</span>
                    ) : d.href ? (
                      <Link href={d.href} className="link text-base">
                        {d.action}
                      </Link>
                    ) : (
                      <span className="text-sm text-ink-mute">offen</span>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </>,
          "entscheidungen",
        )}
      {footer && <div className="mt-8 border-t border-line pt-4">{footer}</div>}
    </article>
  );
}
