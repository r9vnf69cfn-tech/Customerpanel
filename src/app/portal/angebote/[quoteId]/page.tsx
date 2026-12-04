import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { cache } from "react";
import { ContactBlock } from "@/components/portal/contact";
import { Icon } from "@/components/ui/icons";
import { State } from "@/components/ui/page";
import { portalOrderScope } from "@/lib/access";
import { daysBetween, formatDay, today, toDay } from "@/lib/dates";
import { db } from "@/lib/db";
import type { Tone } from "@/lib/labels";
import { formatMoney, formatPercent, formatQuantity } from "@/lib/money";
import { param, type RawParams } from "@/lib/params";
import { getAgency } from "@/lib/settings";
import { portalMayAccept, portalQuote, portalQuoteState, type PortalQuoteState } from "@/server/portal-quotes";
import { itemSection } from "@/server/quotes";
import { parseDeliverables, parsePaymentPlan } from "@/server/template-types";
import { getViewer } from "../../data";
import { acceptQuoteAction, askQuoteQuestionAction, declineQuoteAction } from "../actions";
import { QuoteSheet, type SheetItem, type SheetQuestion } from "./quote-sheet";

const STATE: Record<PortalQuoteState, { label: string; tone: Tone }> = {
  OPEN: { label: "Wartet auf Ihre Entscheidung", tone: "warn" },
  EXPIRED: { label: "Abgelaufen", tone: "bad" },
  ACCEPTED: { label: "Angenommen", tone: "ok" },
  DECLINED: { label: "Abgelehnt", tone: "neutral" },
  SUPERSEDED: { label: "Ersetzt", tone: "neutral" },
  WITHDRAWN: { label: "Zurückgezogen", tone: "neutral" },
};

/** Angebot des Betrachters – oder „nicht gefunden“, auch für Angebote anderer Firmen. */
const loadQuote = cache(async (quoteId: string) => {
  const viewer = await getViewer();
  const quote = await portalQuote(viewer, quoteId);
  if (!quote || quote.versions.length === 0) notFound();
  return { viewer, quote };
});

export async function generateMetadata({ params }: { params: Promise<{ quoteId: string }> }): Promise<Metadata> {
  const { quoteId } = await params;
  const { quote } = await loadQuote(quoteId);
  return { title: `Angebot ${quote.number}` };
}

type Item = Awaited<ReturnType<typeof loadQuote>>["quote"]["versions"][number]["items"][number];

function itemTerms(item: Item): string[] {
  const terms: string[] = [];
  if (item.quantityMilli !== 1000) terms.push(`${formatQuantity(item.quantityMilli)} ${item.unit} zu je ${formatMoney(item.unitPriceCents)}`);
  if (item.discountBp > 0) terms.push(`${formatPercent(item.discountBp)} Nachlass`);
  if (item.billing === "MONTHLY") terms.push(item.termMonths ? `Laufzeit ${item.termMonths} Monate` : "monatlich, ohne feste Laufzeit");
  if (item.costKind === "MEDIA_BUDGET" && item.mediaPayer === "VIA_AGENCY") terms.push("Werbebudget, Abrechnung über uns");
  if (item.costKind === "THIRD_PARTY") terms.push("Fremdleistung, wir rechnen sie mit ab");
  if (item.includedRevisions > 0) terms.push(item.includedRevisions === 1 ? "1 Korrekturrunde enthalten" : `${item.includedRevisions} Korrekturrunden enthalten`);
  return terms;
}

function itemDeliverables(item: Item): string[] {
  return parseDeliverables(item.deliverables).map((d) => (d.perUnit && item.quantityMilli !== 1000 ? `${formatQuantity(item.quantityMilli)} × ${d.title}` : d.count && d.count > 1 ? `${d.count} × ${d.title}` : d.title));
}

/**
 * Angebot aus Sicht des Kunden, zuerst für das Smartphone gebaut: die konkrete Fassung mit
 * Gültigkeit, Positionen, wählbaren Optionen, Rückfragen, PDF und der verbindlichen Annahme.
 */
export default async function PortalQuotePage({ params, searchParams }: { params: Promise<{ quoteId: string }>; searchParams: Promise<RawParams> }) {
  const { quoteId } = await params;
  const sp = await searchParams;
  const { viewer, quote } = await loadQuote(quoteId);
  const agency = await getAgency();
  const now = today(agency.timezone);

  const wanted = Number(param(sp, "version"));
  const latest = quote.versions[0];
  const version = quote.versions.find((v) => v.versionNo === wanted) ?? quote.versions.find((v) => v.status === "ACCEPTED") ?? latest;
  const state = portalQuoteState(quote, version, now);
  const base = `/portal/angebote/${quote.id}`;

  const [mayAccept, owner, order] = await Promise.all([
    portalMayAccept(viewer, quote),
    quote.ownerId ? db.user.findUnique({ where: { id: quote.ownerId }, select: { name: true, title: true, email: true, phone: true } }) : null,
    state === "ACCEPTED" ? db.order.findFirst({ where: { quoteVersionId: version.id, ...portalOrderScope(viewer) }, select: { id: true, number: true } }) : null,
  ]);

  const dayOf = (instant: Date) => formatDay(toDay(instant, agency.timezone));
  const toQuestion = (q: (typeof version.questions)[number]): SheetQuestion => ({
    id: q.id,
    author: q.authorContactId === viewer.contactId ? "Ihre Frage" : `Frage von ${q.authorName}`,
    body: q.body,
    askedAt: dayOf(q.createdAt),
    answer: q.answer,
    answeredAt: q.answeredAt ? dayOf(q.answeredAt) : null,
  });
  // Nur was der Kunde sehen soll: Preise der Positionen, keine Kosten und keine Kalkulation.
  const items: SheetItem[] = version.items.map((item) => ({
    id: item.id,
    title: item.title,
    description: item.description,
    quantityMilli: item.quantityMilli,
    unitPriceCents: item.unitPriceCents,
    discountBp: item.discountBp,
    taxRateBp: item.taxRateBp,
    costKind: item.costKind,
    mediaPayer: item.mediaPayer,
    billing: item.billing,
    isOptional: item.isOptional,
    optionGroup: item.optionGroup,
    selected: item.selected,
    terms: itemTerms(item),
    deliverables: itemDeliverables(item),
    section: itemSection(item),
    questions: version.questions.filter((q) => q.quoteItemId === item.id).map(toQuestion),
  }));
  const generalQuestions = version.questions.filter((q) => !q.quoteItemId || !version.items.some((i) => i.id === q.quoteItemId)).map(toQuestion);
  const plan = parsePaymentPlan(version.paymentPlan).map((step) => ({
    label: step.label,
    percentBp: step.percentBp,
    when: step.label || (step.trigger === "ORDER_START" ? "bei Auftragsstart" : step.trigger === "COMPLETION" ? "bei Abschluss" : step.trigger === "MILESTONE" ? "bei erreichtem Meilenstein" : `${step.offsetDays ?? 0} Tage nach Start`),
  }));
  const recipient = quote.contact ? `${quote.contact.firstName} ${quote.contact.lastName}`.trim() : null;
  const daysLeft = version.validUntil ? daysBetween(now, version.validUntil) : null;
  const wording = STATE[state];

  return (
    <div className="grid gap-x-14 gap-y-9 lg:grid-cols-[minmax(0,1fr)_18.5rem]">
      <div className="min-w-0">
        <p>
          <Link href="/portal" className="btn btn-quiet btn-sm -ml-2">
            <Icon name="arrow-left" size={13} /> Übersicht
          </Link>
        </p>
        <p className="label mt-3 flex flex-wrap items-center gap-x-3 gap-y-1">
          <span>
            Angebot <span className="num">{quote.number}</span> · Version <span className="num">{version.versionNo}</span>
          </span>
          <State tone={wording.tone}>{wording.label}</State>
        </p>
        <h1 className="statement mt-2 max-w-2xl text-2xl [overflow-wrap:anywhere] sm:text-3xl">{quote.title}</h1>

        <div className="mt-4 space-y-3">
          {state === "OPEN" && version.validUntil && (
            <p className="text-md text-ink-soft">
              Gültig bis <span className="num font-semibold text-ink">{formatDay(version.validUntil)}</span>
              {daysLeft !== null && daysLeft <= 14 && <span className={daysLeft <= 3 ? "text-amber" : "text-ink-mute"}> – {daysLeft === 0 ? "nur noch heute" : daysLeft === 1 ? "noch 1 Tag" : `noch ${daysLeft} Tage`}</span>}.
            </p>
          )}
          {state === "EXPIRED" && (
            <div className="notice notice-warn">
              <Icon name="clock" size={15} className="mt-0.5 flex-none" />
              <p>
                Dieses Angebot war bis zum <span className="num">{version.validUntil ? formatDay(version.validUntil) : "–"}</span> gültig und kann nicht mehr angenommen werden. Schreiben Sie uns unten kurz, dann erhalten Sie eine aktuelle Fassung.
              </p>
            </div>
          )}
          {state === "SUPERSEDED" && (
            <div className="notice notice-info">
              <Icon name="history" size={15} className="mt-0.5 flex-none" />
              <p>
                Diese Fassung ist überholt und kann nicht mehr angenommen werden.{" "}
                {latest.id !== version.id && (
                  <Link href={`${base}?version=${latest.versionNo}`} className="link">
                    Aktuelle Fassung (Version {latest.versionNo}) öffnen
                  </Link>
                )}
              </p>
            </div>
          )}
          {state === "WITHDRAWN" && (
            <div className="notice notice-info">
              <Icon name="info" size={15} className="mt-0.5 flex-none" />
              <p>Wir haben dieses Angebot zurückgezogen. Es kann nicht mehr angenommen werden. Bei Fragen erreichen Sie uns direkt.</p>
            </div>
          )}
          {state === "DECLINED" && (
            <div className="notice">
              <Icon name="close" size={15} className="mt-0.5 flex-none" />
              <p>
                Dieses Angebot wurde{version.declinedAt ? <> am <span className="num">{dayOf(version.declinedAt)}</span></> : null} abgelehnt{version.declineReason ? <>: „{version.declineReason}“</> : "."} Wenn sich etwas geändert hat, sprechen Sie uns gern an.
              </p>
            </div>
          )}
          {state === "ACCEPTED" && (
            <div className="notice notice-ok" data-annahme="bestaetigt">
              <Icon name="check" size={15} className="mt-0.5 flex-none" />
              <div className="min-w-0">
                <p className="font-semibold [overflow-wrap:anywhere]">
                  Verbindlich angenommen{version.acceptedAt ? <> am <span className="num">{dayOf(version.acceptedAt)}</span></> : null}
                  {version.acceptedByName ? ` von ${version.acceptedByName}` : ""}.
                </p>
                <p className="mt-0.5 text-ink-soft">
                  Bestätigt: einmalig <span className="num">{formatMoney(version.confirmedGrossCents)}</span> einschließlich Umsatzsteuer (<span className="num">{formatMoney(version.confirmedNetCents)}</span> netto)
                  {version.confirmedMonthlyNetCents ? (
                    <>
                      , monatlich <span className="num">{formatMoney(version.confirmedMonthlyNetCents)}</span> netto
                    </>
                  ) : null}
                  .
                </p>
                <p className="mt-1.5 text-ink-soft">
                  {order ? (
                    <Link href={`/portal/auftraege/${order.id}`} className="link font-medium">
                      Zum Auftrag <span className="num">{order.number}</span>
                    </Link>
                  ) : (
                    "Wir richten Ihren Auftrag ein und melden uns mit dem Briefing."
                  )}
                </p>
              </div>
            </div>
          )}

          <dl className="flex flex-wrap gap-x-8 gap-y-1.5 text-base">
            {version.sentAt && (
              <div className="flex gap-2">
                <dt className="text-ink-mute">Gesendet am</dt>
                <dd className="num">{dayOf(version.sentAt)}</dd>
              </div>
            )}
            {recipient && (
              <div className="flex min-w-0 gap-2">
                <dt className="text-ink-mute">An</dt>
                <dd className="min-w-0 [overflow-wrap:anywhere]">{recipient}</dd>
              </div>
            )}
            {version.desiredStart && (
              <div className="flex gap-2">
                <dt className="text-ink-mute">Geplanter Start</dt>
                <dd className="num">{formatDay(version.desiredStart)}</dd>
              </div>
            )}
          </dl>
          <p className="flex flex-wrap gap-2">
            <a href={`/api/dokumente/angebot/${version.id}`} target="_blank" rel="noopener" className="btn btn-secondary btn-sm">
              <Icon name="download" size={13} /> Angebot als PDF
            </a>
          </p>
          {quote.versions.length > 1 && (
            <nav aria-label="Fassungen" className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-ink-mute">
              <span>Fassungen:</span>
              {quote.versions.map((v) => (
                <Link key={v.id} href={`${base}?version=${v.versionNo}`} aria-current={v.id === version.id ? "page" : undefined} className={v.id === version.id ? "font-semibold text-ink" : "link"}>
                  Version {v.versionNo}
                  {v.id === latest.id ? " (aktuell)" : ""}
                </Link>
              ))}
            </nav>
          )}
        </div>

        {version.intro.trim() && <p className="mt-7 max-w-2xl whitespace-pre-line text-md text-ink-soft [overflow-wrap:anywhere]">{version.intro}</p>}

        <div className="mt-8">
          <QuoteSheet
            key={version.id}
            versionId={version.id}
            items={items}
            generalQuestions={generalQuestions}
            open={state === "OPEN"}
            mayAccept={mayAccept}
            canAsk={!viewer.preview && (state === "OPEN" || state === "EXPIRED")}
            preview={viewer.preview}
            viewerName={viewer.name}
            recipient={recipient}
            paymentPlan={plan}
            paymentTermDays={version.paymentTermDays}
            acceptAction={acceptQuoteAction}
            declineAction={declineQuoteAction}
            askAction={askQuoteQuestionAction}
          />
        </div>

        {version.outro.trim() && <p className="mt-8 max-w-2xl whitespace-pre-line text-base text-ink-soft [overflow-wrap:anywhere]">{version.outro}</p>}
      </div>

      <aside className="min-w-0 space-y-7 lg:pt-12">
        <ContactBlock person={owner} agency={{ name: agency.name, email: agency.email || null, phone: agency.phone || null }} heading="Fragen zum Angebot?" />
      </aside>
    </div>
  );
}
