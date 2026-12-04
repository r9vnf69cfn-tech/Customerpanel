import type { Metadata } from "next";
import Link from "next/link";
import { EmptyState, Money, Section, State } from "@/components/ui/page";
import { formatInstant, formatPeriod } from "@/lib/dates";
import { CREATIVE_STAGE } from "@/lib/labels";
import { formatPercent } from "@/lib/money";
import { SOURCE_LABEL } from "@/server/ads-data";
import { loadMetaAds } from "../data";
import { count, MotifMedia } from "../parts";

export const metadata: Metadata = { title: "Ergebnisse der Motive" };

// Ergebnisse neben dem tatsächlichen Motiv: Kosten, Zeitraum, Auslieferung, Quelle und Datenstand.
// Was nicht gepflegt ist, bleibt „–“. Abgeleitete Werte erscheinen nur, wenn beide Grundwerte
// bekannt sind.

function Figure({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="label">{label}</dt>
      <dd className="num mt-0.5 text-md">{children}</dd>
    </div>
  );
}

export default async function ResultsPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { order, creatives, rights } = await loadMetaAds(id);
  const base = `/auftraege/${order.id}`;
  const here = `${base}/meta-ads`;
  const used = creatives.filter((c) => c.results || c.stage === "LIVE" || c.stage === "EVALUATION").sort((a, b) => (b.results?.costCents ?? -1) - (a.results?.costCents ?? -1));
  const waiting = creatives.filter((c) => !used.includes(c) && c.stage !== "ARCHIVED");
  const withCost = used.filter((c) => c.results?.costCents != null);

  return (
    <Section
      title="Ergebnisse je Motiv"
      description={
        <>
          Werte je Motiv werden hier von Hand gepflegt. Tageswerte und Summen des Werbekontos stehen unter{" "}
          <Link href={`${base}/werbedaten?plattform=meta`} className="link">
            Werbedaten
          </Link>
          .
        </>
      }
    >
      {used.length === 0 ? (
        <EmptyState icon="chart" title="Noch kein Motiv im Einsatz">
          Ergebnisse erscheinen, sobald ein Motiv im Einsatz ist oder Werte eingetragen sind. {rights.work ? "Eintragen lassen sie sich auf der Seite des Motivs." : ""}
        </EmptyState>
      ) : (
        <>
          {withCost.length > 0 && (
            <p className="mb-3 text-base text-ink-soft">
              Gepflegte Kosten: <Money cents={withCost.reduce((sum, c) => sum + (c.results!.costCents ?? 0), 0)} /> aus {withCost.length === 1 ? "einem Motiv" : `${withCost.length} Motiven`}
              {withCost.length < used.length ? ` · bei ${used.length - withCost.length} ${used.length - withCost.length === 1 ? "Motiv fehlt" : "Motiven fehlen"} die Kosten` : ""}
            </p>
          )}
          <ul className="border-b border-line">
            {used.map((c) => {
              const r = c.results;
              const stage = CREATIVE_STAGE[c.stage];
              const ctrBp = r && r.clicks !== null && r.impressions ? Math.round((r.clicks / r.impressions) * 10000) : null;
              const perConversion = r && r.costCents !== null && r.conversions ? Math.round(r.costCents / r.conversions) : null;
              return (
                <li key={c.id} className="grid gap-x-6 gap-y-3 border-t border-line py-5 sm:grid-cols-[8rem_minmax(0,1fr)]">
                  <Link href={`${here}/motive/${c.id}`} className="block w-28 sm:w-auto" aria-label={`Motiv ${c.code} öffnen`}>
                    <MotifMedia file={c.cover} />
                  </Link>
                  <div className="min-w-0">
                    <h3 className="text-md font-semibold [overflow-wrap:anywhere]">
                      <Link href={`${here}/motive/${c.id}#ergebnisse`} className="hover:underline">
                        <span className="num mr-1.5 font-normal text-ink-mute">{c.code}</span>
                        {c.title}
                      </Link>
                    </h3>
                    <p className="text-sm">
                      <State tone={stage?.tone ?? "neutral"}>{stage?.label ?? c.stage}</State>
                      {c.hook && <span className="text-ink-mute [overflow-wrap:anywhere]"> · {c.hook}</span>}
                    </p>
                    {!r ? (
                      <p className="mt-3 text-base text-ink-mute">
                        Noch keine Ergebnisse eingetragen.{" "}
                        {rights.work && (
                          <Link href={`${here}/motive/${c.id}#ergebnisse`} className="link">
                            Ergebnis eintragen
                          </Link>
                        )}
                      </p>
                    ) : (
                      <>
                        <dl className="mt-3 grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-4 lg:grid-cols-7">
                          <Figure label="Kosten"><Money cents={r.costCents} /></Figure>
                          <Figure label="Impressionen">{count(r.impressions)}</Figure>
                          <Figure label="Reichweite">{count(r.reach)}</Figure>
                          <Figure label="Klicks">{count(r.clicks)}</Figure>
                          <Figure label="Klickrate">{formatPercent(ctrBp)}</Figure>
                          <Figure label="Conversions">{count(r.conversions)}</Figure>
                          <Figure label="Kosten je Conversion"><Money cents={perConversion} /></Figure>
                        </dl>
                        <p className="mt-2 text-sm text-ink-mute">
                          Zeitraum <span className="num">{formatPeriod(r.from, r.to)}</span>
                          {r.rows.length > 1 ? ` (${r.rows.length} Einträge)` : ""} · Quelle: {r.sources.map((s) => SOURCE_LABEL[s] ?? s).join(", ")} · Datenstand <span className="num">{formatInstant(r.dataAsOf)}</span>
                          {r.rows.length > 1 ? " · Reichweite mehrerer Zeiträume ist nicht addierbar" : ""}
                        </p>
                        {c.evaluation && <p className="mt-2 border-l-2 border-line-strong pl-3 text-base text-ink-soft [overflow-wrap:anywhere]">{c.evaluation}</p>}
                      </>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </>
      )}
      {waiting.length > 0 && used.length > 0 && <p className="mt-3 text-sm text-ink-mute">Noch nicht im Einsatz: {waiting.map((c) => `${c.code} ${c.title}`).join(", ")}.</p>}
    </Section>
  );
}
