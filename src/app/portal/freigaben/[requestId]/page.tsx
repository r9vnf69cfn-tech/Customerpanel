import type { Metadata } from "next";
import Link from "next/link";
import { Icon } from "@/components/ui/icons";
import { EmptyState, State } from "@/components/ui/page";
import { daysBetween, formatDay, formatDayWeekday, formatInstant, relativeDay, today, toDay } from "@/lib/dates";
import { DECISION } from "@/lib/labels";
import { param, type RawParams } from "@/lib/params";
import { approvalNotes } from "../../data";
import { loadPortalApproval, type PortalDecision, type PortalItem } from "../data";
import { ApprovalReview, type ReviewItemView } from "./review";

export async function generateMetadata({ params }: { params: Promise<{ requestId: string }> }): Promise<Metadata> {
  const { requestId } = await params;
  const { request } = await loadPortalApproval(requestId, null, null);
  return { title: `Freigabe: ${request.title}` };
}

// Die Freigabe ist ein Prüftisch: Kopf und Beleg bleiben in der Lesespalte des Portals, die
// Entwürfe darunter dürfen auf breiten Bildschirmen nach beiden Seiten über sie hinausreichen.
const WIDE_CSS = `@media (min-width: 1024px) { [data-pruefbreite] { margin-inline: calc((min(100vw, 64rem) - 3rem - min(100vw - 3rem, 84rem)) / 2); } }`;

/** „Freigegeben von Ihnen am 04.12.2026, 10:12“ */
function decisionLine(decision: PortalDecision, versionNo: number): string | null {
  if (decision.decision === "PENDING") return null;
  const verb = decision.decision === "APPROVED" ? "Freigegeben" : "Änderung verlangt";
  const who = decision.own ? "von Ihnen" : decision.decidedByName ? `von ${decision.decidedByName}` : "";
  const recorded = decision.recorded ? " – von uns für Sie eingetragen" : "";
  return `${verb} ${who} am ${formatInstant(decision.decidedAt)}${recorded}. Gilt für Version ${versionNo}.`.replace(/\s+/g, " ");
}

type Rounds = NonNullable<PortalItem["rounds"]>;

/** „1 von 2 vereinbarten verbraucht · Runde 2 läuft“ */
function roundsLine(r: Rounds): string {
  const count = r.used > r.included ? `${r.included} vereinbart, ${r.used} verbraucht` : `${r.used} von ${r.included} vereinbarten verbraucht`;
  return r.openNumber ? `${count} · Runde ${r.openNumber} läuft` : count;
}

/** Was ein Änderungswunsch für die Korrekturrunden der Leistung bedeutet – steht bei „Änderung verlangen“. */
function roundsNote(r: Rounds): { extra: boolean; text: string } {
  if (r.next === "running") return { extra: false, text: `Ihr Änderungswunsch gehört zur laufenden Korrekturrunde ${r.openNumber}.` };
  const agreed = r.included === 1 ? "ist 1 Korrekturrunde" : `sind ${r.included} Korrekturrunden`;
  if (r.next === "included") return { extra: false, text: `Im Auftrag ${agreed} vereinbart, ${r.used === 0 ? "bisher ist keine verbraucht" : `${r.used} davon ${r.used === 1 ? "ist" : "sind"} verbraucht`}. Ihr Änderungswunsch beginnt die nächste.` };
  return {
    extra: true,
    text: `${r.included === 1 ? "Die vereinbarte Korrekturrunde ist" : `Die ${r.included} vereinbarten Korrekturrunden sind`} verbraucht. Eine weitere Runde ist nicht mehr im Auftrag enthalten und kann zusätzlich berechnet werden. Aufwand und Preis stimmen wir vorher mit Ihnen ab.`,
  };
}

/**
 * Eine Freigabe aus Sicht des Kunden: Der Entwurf steht groß im Mittelpunkt, je Ergebnis wird
 * einzeln entschieden. Wer in diesem Auftrag nicht freigibt (oder die Vorschau nutzt), sieht
 * alles, entscheidet aber nichts. Entschiedenes bleibt als Beleg stehen.
 */
export default async function PortalApprovalPage({ params, searchParams }: { params: Promise<{ requestId: string }>; searchParams: Promise<RawParams> }) {
  const { requestId } = await params;
  const query = await searchParams;
  // Prüft den Betrachter und ob die Freigabe zu einem seiner Aufträge gehört; sonst „nicht gefunden“.
  const withVersion = Number(param(query, "mit"));
  const { viewer, request, order, items, compare, rounds, approvers } = await loadPortalApproval(requestId, param(query, "vergleich") ?? null, Number.isInteger(withVersion) && withVersion > 0 ? withVersion : null);
  const notes = await approvalNotes(request.id);
  const now = today();
  const base = `/portal/freigaben/${request.id}`;

  const open = request.status === "OPEN";
  const decided = items.filter((i) => i.decision.decision !== "PENDING");
  const pending = items.length - decided.length;
  const mine = items.filter((i) => i.canDecide).length;
  const overdue = open && request.dueDate !== null && daysBetween(now, request.dueDate) < 0;

  const views: ReviewItemView[] = items.map((item) => ({
    id: item.id,
    lockVersion: item.lockVersion,
    title: item.proofTitle,
    subtitle: item.subtitle,
    media: item.media,
    comments: item.comments,
    decision: item.decision.decision,
    decisionLine: decisionLine(item.decision, item.media.versionNo),
    decisionComment: item.decision.comment,
    canDecide: item.canDecide,
    rounds: item.canDecide && item.rounds ? roundsNote(item.rounds) : null,
    closedNote:
      item.decision.decision !== "PENDING" || item.canDecide
        ? null
        : request.status === "WITHDRAWN"
          ? "Wir haben diese Freigabe zurückgezogen. Zu diesem Ergebnis ist nichts mehr zu entscheiden."
          : item.newer
            ? `Zu diesem Ergebnis gibt es inzwischen Version ${item.newer.versionNo}. Version ${item.media.versionNo} kann nicht mehr freigegeben werden.`
            : viewer.preview
              ? "In der Vorschau wird nichts entschieden."
              : !viewer.canApprove
                ? `Die Entscheidung steht noch aus.${approvers.length ? ` Sie liegt bei ${approvers.join(" oder ")}.` : ""}`
                : null,
    earlier: item.earlier.map((e) => ({
      versionNo: e.versionNo,
      label: e.decision.decision === "PENDING" ? "Ohne Entscheidung" : DECISION[e.decision.decision].label,
      tone: e.decision.decision === "PENDING" ? ("neutral" as const) : DECISION[e.decision.decision].tone,
      date: e.decision.decidedAt ? formatDay(toDay(e.decision.decidedAt)) : null,
      href: `/portal/freigaben/${e.requestId}`,
      compareHref: `${base}?vergleich=${item.id}&mit=${e.versionNo}#ergebnis-${item.id}`,
    })),
    newer: item.newer
      ? item.newer.requestId && item.newer.requestId !== request.id
        ? { text: item.newer.open ? `Version ${item.newer.versionNo} wartet auf Ihre Entscheidung.` : `Inzwischen liegt Version ${item.newer.versionNo} vor.`, href: `/portal/freigaben/${item.newer.requestId}`, linkLabel: `Version ${item.newer.versionNo} ansehen` }
        : { text: `Wir arbeiten an Version ${item.newer.versionNo} und legen sie Ihnen zur Freigabe vor.`, href: null, linkLabel: null }
      : null,
    compare:
      compare && compare.itemId === item.id
        ? {
            versionNo: compare.versionNo,
            media: compare.media,
            comments: compare.comments,
            line: decisionLine(compare.decision, compare.versionNo),
            label: compare.decision.decision === "PENDING" ? "Ohne Entscheidung" : DECISION[compare.decision.decision].label,
            tone: compare.decision.decision === "PENDING" ? ("neutral" as const) : DECISION[compare.decision.decision].tone,
          }
        : null,
  }));

  const state =
    request.status === "WITHDRAWN"
      ? { label: "Zurückgezogen", tone: "neutral" as const }
      : open
        ? pending === items.length
          ? { label: viewer.canApprove ? "Wartet auf Ihre Entscheidung" : "Entscheidung offen", tone: "warn" as const }
          : { label: `${decided.length} von ${items.length} entschieden`, tone: "warn" as const }
        : { label: "Entschieden", tone: "ok" as const };

  return (
    <div>
      <style dangerouslySetInnerHTML={{ __html: WIDE_CSS }} />
      <Link href={`/portal/auftraege/${order.id}`} className="-ml-1 inline-flex min-h-8 items-center gap-1.5 rounded-sm px-1 text-base text-ink-mute hover:text-ink">
        <Icon name="arrow-left" size={13} className="flex-none" />
        <span className="[overflow-wrap:anywhere]">{order.title}</span>
      </Link>

      <header className="mt-3 max-w-3xl">
        <p className="label">
          Freigabe · Auftrag <span className="num">{order.number}</span>
        </p>
        <h1 className="mt-1 text-2xl [overflow-wrap:anywhere] sm:text-3xl">{request.title}</h1>
        <p className="mt-2 flex flex-wrap items-baseline gap-x-3 gap-y-1 text-base">
          <State tone={state.tone}>{state.label}</State>
          {open && request.dueDate && (
            <span className={`num whitespace-normal ${overdue ? "font-medium text-red" : "text-ink-soft"}`}>
              Erbeten bis {formatDayWeekday(request.dueDate)} · {relativeDay(request.dueDate, now)}
            </span>
          )}
          {!open && request.completedAt && <span className="num text-ink-mute">{formatInstant(request.completedAt)}</span>}
        </p>
        {open && notes.map((note) => (
          <p key={note} className="mt-3 whitespace-pre-line text-base text-ink-soft [overflow-wrap:anywhere]">{note}</p>
        ))}
        {request.message && (
          <div className="mt-4 border-l-2 border-line-strong pl-3">
            <p className="whitespace-pre-line text-md text-ink [overflow-wrap:anywhere]">{request.message}</p>
            <p className="mt-1 text-sm text-ink-mute">
              {request.requestedBy ?? "Ihre Agentur"}
              {request.requestedAt && <span className="num"> · {formatDay(toDay(request.requestedAt))}</span>}
            </p>
          </div>
        )}
        {!request.message && request.requestedAt && (
          <p className="mt-2 text-sm text-ink-mute">
            Vorgelegt{request.requestedBy ? ` von ${request.requestedBy}` : ""} am <span className="num">{formatDay(toDay(request.requestedAt))}</span>
          </p>
        )}

        {open && mine > 0 && (
          <p className="mt-4 text-md text-ink-soft">
            {items.length === 1
              ? "Sehen Sie sich den Entwurf an. Passt er, geben Sie ihn frei – sonst schreiben Sie uns, was wir ändern sollen."
              : `Bitte entscheiden Sie jedes der ${items.length} Ergebnisse einzeln: freigeben oder eine Änderung verlangen. Abgesendet wird alles zusammen am Ende.`}
          </p>
        )}
        {overdue && mine > 0 && (
          <p className="notice notice-warn mt-4">
            <Icon name="alert" className="mt-0.5 flex-none" />
            <span>Die erbetene Frist ist abgelaufen. Sie können weiterhin entscheiden – der Zeitplan kann sich dadurch verschieben.</span>
          </p>
        )}
        {open && pending > 0 && rounds.length > 0 && (
          <div className="mt-4">
            <p className="label">Korrekturrunden</p>
            <ul className="mt-0.5 text-sm">
              {rounds.map((r) => (
                <li key={r.orderItemId} className="flex flex-wrap items-baseline gap-x-3">
                  <span className="min-w-0 text-ink-soft [overflow-wrap:anywhere]">{r.itemTitle}</span>
                  <span className={`num ${r.next === "extra" || r.used > r.included ? "font-medium text-amber" : "text-ink"}`}>{roundsLine(r)}</span>
                </li>
              ))}
            </ul>
            {rounds.some((r) => r.next === "extra") && <p className="mt-1 text-sm text-ink-mute">Sind die vereinbarten Runden verbraucht, ist eine weitere nicht mehr im Auftrag enthalten und kann zusätzlich berechnet werden.</p>}
          </div>
        )}
        {open && mine === 0 && pending > 0 && !viewer.preview && !viewer.canApprove && (
          <p className="notice notice-info mt-4">
            <Icon name="eye" className="mt-0.5 flex-none" />
            <span>
              Sie sehen diese Freigabe zur Information. In diesem Auftrag geben Sie nicht frei{approvers.length ? ` – die Entscheidung trifft ${approvers.join(" oder ")}.` : "."}
            </span>
          </p>
        )}
        {open && viewer.preview && (
          <p className="notice notice-info mt-4">
            <Icon name="eye" className="mt-0.5 flex-none" />
            <span>Vorschau: So sieht der Kontakt die Freigabe. Entscheiden und kommentieren kann nur der Kontakt selbst.</span>
          </p>
        )}
        {request.status === "WITHDRAWN" && (
          <p className="notice notice-info mt-4">
            <Icon name="info" className="mt-0.5 flex-none" />
            <span>Wir haben diese Freigabe zurückgezogen. Was bis dahin entschieden wurde, bleibt hier festgehalten.</span>
          </p>
        )}
      </header>

      {decided.length > 0 && (
        <section aria-labelledby="beleg" className="mt-6 max-w-3xl border-y border-line py-4">
          <h2 id="beleg" className="label">
            {pending === 0 || !open ? "Beleg der Entscheidung" : "Bereits entschieden"}
          </h2>
          <ul className="mt-2 divide-y divide-line">
            {decided.map((item) => (
              <li key={item.id} className="py-2">
                <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5">
                  <a href={`#ergebnis-${item.id}`} className="min-w-0 font-medium text-ink underline decoration-line-strong underline-offset-[3px] hover:decoration-ink [overflow-wrap:anywhere]">
                    {item.proofTitle} <span className="num font-normal text-ink-mute">· Version {item.media.versionNo}</span>
                  </a>
                  <State tone={DECISION[item.decision.decision].tone}>{DECISION[item.decision.decision].label}</State>
                </div>
                <p className="mt-0.5 text-sm text-ink-mute">
                  {item.decision.own ? "Von Ihnen" : (item.decision.decidedByName ?? "–")}
                  {item.decision.recorded ? " – von uns für Sie eingetragen" : ""} · <span className="num">{formatInstant(item.decision.decidedAt)}</span>
                </p>
              </li>
            ))}
          </ul>
          <p className="mt-3 text-sm text-ink-mute">Diese Entscheidung ist festgehalten und lässt sich nicht mehr ändern. Jede neue Version legen wir Ihnen erneut zur Freigabe vor.</p>
        </section>
      )}

      {items.length === 0 ? (
        <div className="mt-6 max-w-3xl">
          <EmptyState icon="layers" title="Kein Ergebnis in dieser Freigabe">
            Zu dieser Freigabe liegt kein Entwurf mehr vor. Offene Punkte finden Sie in der Übersicht Ihres Auftrags.
          </EmptyState>
        </div>
      ) : (
        <ApprovalReview requestId={request.id} orderId={order.id} items={views} preview={viewer.preview} base={base} />
      )}
    </div>
  );
}
