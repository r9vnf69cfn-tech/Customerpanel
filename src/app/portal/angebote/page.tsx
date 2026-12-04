import type { Metadata } from "next";
import Link from "next/link";
import { Icon } from "@/components/ui/icons";
import { State } from "@/components/ui/page";
import { formatDay, today, toDay } from "@/lib/dates";
import type { Tone } from "@/lib/labels";
import { getAgency } from "@/lib/settings";
import { portalQuotes, portalQuoteState, type PortalQuoteState } from "@/server/portal-quotes";
import { getViewer } from "../data";

export const metadata: Metadata = { title: "Angebote" };

const STATE: Record<PortalQuoteState, { label: string; tone: Tone }> = {
  OPEN: { label: "Wartet auf Ihre Entscheidung", tone: "warn" },
  EXPIRED: { label: "Abgelaufen", tone: "bad" },
  ACCEPTED: { label: "Angenommen", tone: "ok" },
  DECLINED: { label: "Abgelehnt", tone: "neutral" },
  SUPERSEDED: { label: "Ersetzt", tone: "neutral" },
  WITHDRAWN: { label: "Zurückgezogen", tone: "neutral" },
};

/** Alle Angebote, die an den Betrachter gerichtet sind – offene zuerst. */
export default async function PortalQuotesPage() {
  const viewer = await getViewer();
  const [quotes, agency] = await Promise.all([portalQuotes(viewer), getAgency()]);
  const now = today(agency.timezone);
  const rows = quotes
    .filter((quote) => quote.versions.length > 0)
    .map((quote) => {
      const version = quote.versions.find((v) => v.status === "ACCEPTED") ?? quote.versions[0];
      return { quote, version, state: portalQuoteState(quote, version, now) };
    })
    .sort((a, b) => Number(b.state === "OPEN") - Number(a.state === "OPEN"));

  return (
    <div className="max-w-3xl">
      <p>
        <Link href="/portal" className="btn btn-quiet btn-sm -ml-2">
          <Icon name="arrow-left" size={13} /> Übersicht
        </Link>
      </p>
      <h1 className="mt-3 text-2xl sm:text-3xl">Angebote</h1>
      {rows.length === 0 ? (
        <p className="mt-4 text-md text-ink-mute">Für Sie liegt kein Angebot vor. Sobald wir Ihnen eines senden, finden Sie es hier und auf der Übersicht.</p>
      ) : (
        <ul className="mt-5 border-t border-line">
          {rows.map(({ quote, version, state }) => (
            <li key={quote.id} className="border-b border-line">
              <Link href={`/portal/angebote/${quote.id}`} className="grid gap-x-5 gap-y-1 py-3 hover:bg-ink/[0.025] sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
                <span className="min-w-0">
                  <span className="block text-md font-semibold text-ink [overflow-wrap:anywhere]">{quote.title}</span>
                  <span className="block text-sm text-ink-mute">
                    <span className="num">{quote.number}</span> · Version <span className="num">{version.versionNo}</span>
                    {state === "OPEN" && version.validUntil ? (
                      <>
                        {" "}
                        · gültig bis <span className="num">{formatDay(version.validUntil)}</span>
                      </>
                    ) : state === "ACCEPTED" && version.acceptedAt ? (
                      <>
                        {" "}
                        · angenommen am <span className="num">{formatDay(toDay(version.acceptedAt, agency.timezone))}</span>
                      </>
                    ) : null}
                  </span>
                </span>
                <span>
                  <State tone={STATE[state].tone}>{STATE[state].label}</State>
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
