import type { Metadata } from "next";
import Link from "next/link";
import { PROOF_KIND, type ProofKindKey } from "@/components/proof/state";
import { ActionButton } from "@/components/ui/form";
import { Icon, type IconName } from "@/components/ui/icons";
import { Fact, State } from "@/components/ui/page";
import { formatDay, formatInstant, relativeDay, toDay } from "@/lib/dates";
import { DECISION } from "@/lib/labels";
import { loadOrderFile } from "../../data";
import { remindApprovalAction, withdrawApprovalAction } from "../actions";
import { loadApprovalRequest, type HistoryEntry } from "../data";
import { RecordDecisionDialog } from "../dialoge";

export const metadata: Metadata = { title: "Freigabe" };

const KIND_ICON: Record<ProofKindKey, IconName> = { IMAGE: "image", PDF: "file", VIDEO: "video", URL: "link", TEXT: "note" };

const REQUEST_STATE = {
  DRAFT: { label: "Nicht vorgelegt", tone: "open" },
  OPEN: { label: "Beim Kunden", tone: "warn" },
  COMPLETED: { label: "Abgeschlossen", tone: "ok" },
  WITHDRAWN: { label: "Zurückgezogen", tone: "neutral" },
} as const;

const HISTORY_MARK: Record<HistoryEntry["kind"], { icon: IconName; className: string }> = {
  REQUESTED: { icon: "send", className: "text-ink-soft" },
  MAIL: { icon: "mail", className: "text-ink-mute" },
  REMINDER: { icon: "bell", className: "text-ink-mute" },
  APPROVED: { icon: "check", className: "text-green" },
  CHANGES: { icon: "edit", className: "text-red" },
  COMPLETED: { icon: "flag", className: "text-ink-soft" },
  WITHDRAWN: { icon: "close", className: "text-ink-mute" },
};

export default async function ApprovalRequestPage({ params }: { params: Promise<{ id: string; requestId: string }> }) {
  const { id, requestId } = await params;
  // Prüft Anmeldung und Zugriff auf genau diesen Auftrag (`orderScope`); die Freigabe gilt nur zusammen mit ihm.
  const { order, perms, today } = await loadOrderFile(id);
  const { request, items, history, approvers, waiting } = await loadApprovalRequest(order.id, requestId);
  const base = `/auftraege/${order.id}/freigaben`;
  const manage = perms.approvals;
  const open = request.status === "OPEN";

  const approved = items.filter((i) => i.decision === "APPROVED").length;
  const changes = items.filter((i) => i.decision === "CHANGES_REQUESTED").length;
  const pending = items.length - approved - changes;
  const overdue = open && request.dueDate !== null && request.dueDate.getTime() < today.getTime();
  const remindedToday = request.lastRemindedAt !== null && toDay(request.lastRemindedAt).getTime() === today.getTime();

  const summary =
    items.length === 1
      ? pending === 1
        ? open
          ? "Der Kunde hat noch nicht entschieden."
          : "Zu diesem Ergebnis gibt es keine Entscheidung."
        : approved === 1
          ? "Der Kunde hat das Ergebnis freigegeben."
          : "Der Kunde verlangt eine Änderung."
      : pending === items.length && open
        ? `Der Kunde hat noch keines der ${items.length} Ergebnisse entschieden.`
        : [approved ? `${approved} freigegeben` : null, changes ? `${changes} mit Änderungswunsch` : null, pending ? `${pending} ${open ? "noch offen" : "ohne Entscheidung"}` : null].filter(Boolean).join(", ") + ` – von ${items.length} Ergebnissen.`;

  return (
    <div className="space-y-8">
      <div>
        <Link href={base} className="inline-flex items-center gap-1.5 text-sm text-ink-mute hover:text-ink">
          <Icon name="arrow-left" size={13} /> Freigaben
        </Link>
        <div className="mt-2 flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
          <div className="min-w-0 max-w-3xl">
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <h2 className="text-xl [overflow-wrap:anywhere]">{request.title}</h2>
              <State tone={REQUEST_STATE[request.status].tone}>{REQUEST_STATE[request.status].label}</State>
            </div>
            <p className="mt-1 text-md text-ink-soft">{summary}</p>
          </div>
          {manage && open && (
            <div className="flex flex-wrap items-center gap-2">
              <ActionButton action={remindApprovalAction} fields={{ orderId: order.id, requestId: request.id }} className="btn btn-secondary" disabled={remindedToday} title={remindedToday ? "Heute wurde bereits erinnert." : undefined}>
                Kunden erinnern
              </ActionButton>
              <ActionButton
                action={withdrawApprovalAction}
                fields={{ orderId: order.id, requestId: request.id }}
                className="btn btn-quiet"
                confirm={`„${request.title}“ zurückziehen? Der Kunde kann dann nicht mehr entscheiden; bereits getroffene Entscheidungen bleiben erhalten.`}
              >
                Zurückziehen
              </ActionButton>
            </div>
          )}
        </div>

        <dl className="mt-4 grid gap-x-8 gap-y-3 border-y border-line py-3 sm:grid-cols-2 lg:grid-cols-4">
          <Fact label="Vorgelegt">
            <span className="num">{formatInstant(request.requestedAt)}</span>
            {request.requestedBy && <span className="block text-sm text-ink-mute">von {request.requestedBy}</span>}
          </Fact>
          <Fact label="Entscheidung bis">
            {request.dueDate ? (
              <>
                <span className="num">{formatDay(request.dueDate)}</span>
                {open && <span className={`block text-sm ${overdue ? "text-red" : "text-ink-mute"}`}>{relativeDay(request.dueDate, today)}</span>}
              </>
            ) : (
              <span className="text-ink-mute">Ohne Frist</span>
            )}
          </Fact>
          <Fact label="Entscheidet">
            {approvers.length === 0 ? (
              <span className="text-amber">Kein Kontakt mit Freigaberecht</span>
            ) : (
              <ul className="space-y-0.5">
                {approvers.map((a) => (
                  <li key={`${a.name}-${a.email}`}>
                    {a.name}
                    {!a.hasLogin && <span className="block text-sm text-amber">noch kein Portalzugang</span>}
                  </li>
                ))}
              </ul>
            )}
          </Fact>
          <Fact label={request.status === "WITHDRAWN" ? "Zurückgezogen" : "Abgeschlossen"}>
            {request.completedAt ? <span className="num">{formatInstant(request.completedAt)}</span> : <span className="text-ink-mute">–</span>}
            {open && request.lastRemindedAt && (
              <span className="block text-sm text-ink-mute">
                Zuletzt erinnert am <span className="num">{formatDay(toDay(request.lastRemindedAt))}</span>
              </span>
            )}
          </Fact>
        </dl>

        {(request.message || request.milestone || waiting.length > 0) && (
          <div className="mt-3 grid gap-x-8 gap-y-3 lg:grid-cols-2">
            {request.message && (
              <div className="min-w-0">
                <p className="label">Nachricht an den Kunden</p>
                <p className="mt-1 whitespace-pre-line text-base text-ink-soft [overflow-wrap:anywhere]">{request.message}</p>
              </div>
            )}
            {(request.milestone || waiting.length > 0) && (
              <div className="min-w-0">
                <p className="label">{open ? "Darauf wartet" : "Gehört zu"}</p>
                <ul className="mt-1 space-y-0.5 text-base text-ink-soft">
                  {request.milestone && (
                    <li className="[overflow-wrap:anywhere]">
                      Meilenstein „{request.milestone.title}“
                      {request.milestone.plannedDate && <span className="num text-ink-mute"> · geplant {formatDay(request.milestone.plannedDate)}</span>}
                    </li>
                  )}
                  {waiting
                    .filter((w) => !request.milestone || w.label !== `Meilenstein „${request.milestone.title}“`)
                    .map((w) => (
                      <li key={w.key} className="[overflow-wrap:anywhere]">
                        {w.href ? (
                          <Link href={w.href} className="link">
                            {w.label}
                          </Link>
                        ) : (
                          w.label
                        )}
                      </li>
                    ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </div>

      <div className="grid gap-x-12 gap-y-8 lg:grid-cols-[minmax(0,1fr)_22rem]">
        <section aria-labelledby="ergebnisse">
          <h3 id="ergebnisse" className="text-md">
            {items.length === 1 ? "Ergebnis" : `${items.length} Ergebnisse – jedes einzeln entschieden`}
          </h3>
          <ul className="mt-3 divide-y divide-line border-y border-line">
            {items.map((item) => {
              const href = `${base}/entwurf/${item.proofId}?version=${item.versionNo}`;
              return (
                <li key={item.id} id={`ergebnis-${item.id}`} className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-4 gap-y-2 py-4 sm:grid-cols-[6rem_minmax(0,1fr)]">
                  <Link href={href} className="relative flex h-[4.5rem] w-[4.5rem] flex-none items-center justify-center self-start overflow-hidden rounded-sm border border-line bg-well sm:h-24 sm:w-24" aria-hidden="true" tabIndex={-1}>
                    {item.thumb ? (
                      // Private Datei aus der geprüften Route – bewusst ohne Bildoptimierung.
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={item.thumb} alt="" loading="lazy" className="h-full w-full object-cover object-top" />
                    ) : (
                      <Icon name={KIND_ICON[item.kind]} size={20} className="text-ink-mute" />
                    )}
                  </Link>
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                      <p className="min-w-0 text-md font-semibold [overflow-wrap:anywhere]">
                        <Link href={href} className="text-ink underline decoration-line-strong underline-offset-[3px] hover:decoration-ink">
                          {item.proofTitle}
                        </Link>{" "}
                        <span className="num font-normal text-ink-mute">· Version {item.versionNo}</span>
                      </p>
                      <State tone={item.decision === "PENDING" && !open ? "neutral" : DECISION[item.decision].tone}>{item.decision === "PENDING" && !open ? "Keine Entscheidung" : DECISION[item.decision].label}</State>
                    </div>
                    <p className="mt-0.5 text-sm text-ink-mute [overflow-wrap:anywhere]">{[PROOF_KIND[item.kind], item.placement].filter(Boolean).join(" · ")}</p>

                    {item.decision !== "PENDING" && (
                      <p className="mt-2 text-base text-ink-soft">
                        {item.decision === "APPROVED" ? "Freigegeben" : "Änderung verlangt"} von <span className="font-medium text-ink">{item.decidedByName ?? "unbekannt"}</span>
                        {!item.byClient && " (für den Kunden eingetragen)"} am <span className="num">{formatInstant(item.decidedAt)}</span> – gilt für Version {item.versionNo}.
                      </p>
                    )}
                    {item.comment && (
                      <blockquote className="mt-1.5 border-l-2 border-line-strong pl-3 text-base whitespace-pre-line text-ink [overflow-wrap:anywhere]">{item.comment}</blockquote>
                    )}
                    {item.newerVersionNo !== null && (
                      <p className="mt-2 text-sm text-ink-mute">
                        Inzwischen gibt es{" "}
                        <Link href={`${base}/entwurf/${item.proofId}?version=${item.newerVersionNo}`} className="link">
                          Version {item.newerVersionNo}
                        </Link>
                        . Sie braucht eine eigene Freigabe.
                      </p>
                    )}
                    {item.task && (
                      <p className="mt-1 text-sm text-ink-mute">
                        Folgeaufgabe:{" "}
                        <Link href={item.task.href} className="link">
                          {item.task.title}
                        </Link>
                        {item.task.done ? " · erledigt" : ""}
                      </p>
                    )}
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <Link href={href} className="btn btn-secondary btn-sm">
                        Entwurf ansehen
                      </Link>
                      {manage && open && item.decision === "PENDING" && <RecordDecisionDialog orderId={order.id} itemId={item.id} lockVersion={item.lockVersion} proofTitle={item.proofTitle} versionNo={item.versionNo} />}
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        </section>

        <section aria-labelledby="verlauf" className="min-w-0">
          <h3 id="verlauf" className="text-md">
            Verlauf
          </h3>
          {history.length === 0 ? (
            <p className="mt-3 text-sm text-ink-mute">Noch nichts geschehen.</p>
          ) : (
            <ol className="mt-3 space-y-3 border-l border-line pl-4">
              {history.map((entry) => {
                const mark = HISTORY_MARK[entry.kind];
                return (
                  <li key={entry.key} className="relative">
                    <span className={`absolute top-0.5 -left-[1.5625rem] flex h-4 w-4 items-center justify-center bg-paper ${mark.className}`} aria-hidden="true">
                      <Icon name={mark.icon} size={12} />
                    </span>
                    <p className="num text-xs text-ink-mute">{formatInstant(entry.at)}</p>
                    <p className="text-base text-ink [overflow-wrap:anywhere]">{entry.title}</p>
                    {entry.detail && <p className="text-sm text-ink-mute [overflow-wrap:anywhere]">{entry.detail}</p>}
                    {entry.by && <p className="text-sm text-ink-mute">{entry.by}</p>}
                  </li>
                );
              })}
            </ol>
          )}
          <p className="mt-4 text-xs text-ink-mute">Entscheidungen lassen sich nachträglich nicht ändern. Eine neue Version wird neu vorgelegt und neu entschieden.</p>
        </section>
      </div>
    </div>
  );
}
