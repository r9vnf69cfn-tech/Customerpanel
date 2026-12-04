import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { PROOF_KIND, VERSION_STATE, type ProofKindKey } from "@/components/proof/state";
import { ActionButton } from "@/components/ui/form";
import { Icon, type IconName } from "@/components/ui/icons";
import { EmptyState, Meter, Section, State } from "@/components/ui/page";
import { formatDay, isoDay, relativeDay, toDay } from "@/lib/dates";
import { plural } from "@/lib/format";
import { DECISION } from "@/lib/labels";
import { loadOrderFile } from "../data";
import { remindApprovalAction, setRoundCountingAction, withdrawApprovalAction } from "./actions";
import { loadApprovalCenter, type ProofRow, type RequestRow } from "./data";
import { AddVersionDialog, CreateProofDialog, PresentDialog, type PresentOption } from "./dialoge";

export const metadata: Metadata = { title: "Freigaben" };

const KIND_ICON: Record<ProofKindKey, IconName> = { IMAGE: "image", PDF: "file", VIDEO: "video", URL: "link", TEXT: "note" };

const REQUEST_STATE = {
  DRAFT: { label: "Nicht vorgelegt", tone: "open" },
  OPEN: { label: "Beim Kunden", tone: "warn" },
  COMPLETED: { label: "Abgeschlossen", tone: "ok" },
  WITHDRAWN: { label: "Zurückgezogen", tone: "neutral" },
} as const;

function outcome(request: RequestRow): string {
  const approved = request.items.filter((i) => i.decision === "APPROVED").length;
  const changes = request.items.filter((i) => i.decision === "CHANGES_REQUESTED").length;
  const pending = request.items.length - approved - changes;
  return [approved ? `${approved} freigegeben` : null, changes ? `${changes} mit Änderungswunsch` : null, pending ? `${pending} offen` : null].filter(Boolean).join(" · ") || "–";
}

export default async function OrderApprovalsPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  // Prüft Anmeldung und Zugriff auf genau diesen Auftrag (`orderScope`); sonst „nicht gefunden“.
  const { order, perms, today } = await loadOrderFile(id);
  const center = await loadApprovalCenter(order.id);
  const base = `/auftraege/${order.id}/freigaben`;
  const manage = perms.approvals;

  const open = center.requests.filter((r) => r.status === "OPEN");
  const closed = center.requests.filter((r) => r.status === "COMPLETED" || r.status === "WITHDRAWN");
  const options: PresentOption[] = center.proofs.filter((p) => p.presentable && p.current).map((p) => ({ versionId: p.current!.id, title: p.title, versionNo: p.current!.versionNo, state: p.current!.state }));
  const milestones = order.milestones.filter((m) => m.status === "PLANNED").map((m) => ({ id: m.id, title: m.title, date: m.plannedDate ? formatDay(m.plannedDate) : null }));
  const minDate = isoDay(today);
  const working = center.proofs.filter((p) => p.current && (p.current.state === "WORK" || p.current.state === "REVIEWED" || p.current.state === "CHANGES")).length;
  const pendingItems = open.reduce((sum, r) => sum + r.items.filter((i) => i.decision === "PENDING").length, 0);

  if (center.proofs.length === 0) {
    return (
      <EmptyState icon="layers" title="Noch kein Ergebnis zur Freigabe" action={manage ? <CreateProofDialog orderId={order.id} targets={center.targets} triggerClassName="btn btn-primary" /> : undefined}>
        Legen Sie einen Entwurf, ein Motiv oder ein Dokument als Ergebnis an. Jede Version wird einzeln geprüft, kommentiert und vom Kunden freigegeben.
        {!manage && " Ergebnisse legt an, wer Freigaben einholen darf."}
      </EmptyState>
    );
  }

  return (
    <div className="space-y-10">
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <p className="max-w-2xl text-md text-ink-soft">
          {open.length === 0 ? "Derzeit liegt nichts beim Kunden." : `${plural(pendingItems, "Ergebnis wartet", "Ergebnisse warten")} auf die Entscheidung des Kunden.`}{" "}
          {working > 0 ? `${plural(working, "Ergebnis ist", "Ergebnisse sind")} bei uns in Arbeit.` : ""}
        </p>
        {manage && (
          <div className="flex flex-wrap items-center gap-2">
            <CreateProofDialog orderId={order.id} targets={center.targets} />
            {options.length > 0 && <PresentDialog orderId={order.id} options={options} approvers={center.approvers} milestones={milestones} minDate={minDate} />}
          </div>
        )}
      </div>

      {open.length > 0 && (
        <Section title="Beim Kunden" description="Offene Freigaben – jedes Ergebnis wird einzeln entschieden.">
          <ul className="divide-y divide-line border-y border-line">
            {open.map((request) => {
              const overdue = request.dueDate !== null && request.dueDate.getTime() < today.getTime();
              const remindedToday = request.lastRemindedAt !== null && toDay(request.lastRemindedAt).getTime() === today.getTime();
              return (
                <li key={request.id} className="grid gap-x-8 gap-y-3 py-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)_auto]">
                  <div className="min-w-0">
                    <Link href={`${base}/${request.id}`} className="text-md font-semibold text-ink underline decoration-line-strong underline-offset-[3px] hover:decoration-ink [overflow-wrap:anywhere]">
                      {request.title}
                    </Link>
                    <p className="mt-1 text-sm text-ink-mute">
                      Vorgelegt am <span className="num">{formatDay(request.requestedAt ? toDay(request.requestedAt) : null)}</span>
                      {request.requestedBy ? ` von ${request.requestedBy}` : ""}
                    </p>
                    <p className={`mt-0.5 text-sm ${overdue ? "text-red" : "text-ink-soft"}`}>
                      {request.dueDate ? (
                        <>
                          Frist <span className="num">{formatDay(request.dueDate)}</span> · {relativeDay(request.dueDate, today)}
                        </>
                      ) : (
                        <span className="text-ink-mute">Ohne Frist</span>
                      )}
                    </p>
                    {request.lastRemindedAt && (
                      <p className="mt-0.5 text-sm text-ink-mute">
                        Zuletzt erinnert am <span className="num">{formatDay(toDay(request.lastRemindedAt))}</span>
                      </p>
                    )}
                  </div>
                  <ul className="min-w-0 space-y-1.5">
                    {request.items.map((item) => (
                      <li key={item.id} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 text-base">
                        <Link href={`${base}/entwurf/${item.proofId}?version=${item.versionNo}`} className="min-w-0 text-ink hover:underline [overflow-wrap:anywhere]">
                          {item.proofTitle} <span className="num text-ink-mute">· Version {item.versionNo}</span>
                        </Link>
                        <State tone={DECISION[item.decision].tone}>
                          {DECISION[item.decision].label}
                          {item.decidedAt && <span className="num text-ink-mute"> · {formatDay(toDay(item.decidedAt))}</span>}
                        </State>
                      </li>
                    ))}
                  </ul>
                  <div className="flex flex-wrap items-start gap-2 lg:flex-col lg:items-stretch">
                    <Link href={`${base}/${request.id}`} className="btn btn-secondary btn-sm">
                      Stand ansehen
                    </Link>
                    {manage && (
                      <>
                        <ActionButton action={remindApprovalAction} fields={{ orderId: order.id, requestId: request.id }} className="btn btn-quiet btn-sm" disabled={remindedToday} title={remindedToday ? "Heute wurde bereits erinnert." : undefined}>
                          Kunden erinnern
                        </ActionButton>
                        <ActionButton
                          action={withdrawApprovalAction}
                          fields={{ orderId: order.id, requestId: request.id }}
                          className="btn btn-quiet btn-sm"
                          confirm={`„${request.title}“ zurückziehen? Der Kunde kann dann nicht mehr entscheiden; bereits getroffene Entscheidungen bleiben erhalten.`}
                        >
                          Zurückziehen
                        </ActionButton>
                      </>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </Section>
      )}

      <Section title="Ergebnisse" description="Jedes Ergebnis mit seinen Versionen. Eine Freigabe gilt immer nur für die Version, zu der sie gegeben wurde.">
        <ul className="divide-y divide-line border-y border-line">
          {center.proofs.map((proof) => (
            <ProofLine key={proof.id} proof={proof} base={base} orderId={order.id} manage={manage} present={proof.presentable && proof.current ? <PresentDialog orderId={order.id} options={options} preselected={[proof.current.id]} approvers={center.approvers} milestones={milestones} minDate={minDate} trigger="Vorlegen" triggerClassName="btn btn-secondary btn-sm" /> : null} />
          ))}
        </ul>
      </Section>

      {center.rounds.length > 0 && (
        <Section title="Korrekturrunden" description="Je Leistung: vereinbart und verbraucht. Eine Runde entsteht mit einem Änderungswunsch des Kunden oder wenn Sie Kommentare bündeln.">
          <ul className="grid gap-x-10 gap-y-6 lg:grid-cols-2">
            {center.rounds.map((row) => (
              <li key={row.itemId} className="min-w-0">
                <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5">
                  <h3 className="text-base font-semibold [overflow-wrap:anywhere]">{row.itemTitle}</h3>
                  <p className={`num text-sm ${row.exceeded ? "text-red" : "text-ink-soft"}`}>
                    {row.used} von {row.included} vereinbarten verbraucht
                  </p>
                </div>
                <div className="mt-1.5">
                  <Meter value={row.used} max={Math.max(row.included, 1)} tone={row.exceeded ? "bad" : row.used === row.included && row.included > 0 ? "warn" : "info"} label={`Korrekturrunden zu ${row.itemTitle}`} />
                </div>
                {row.exceeded && <p className="mt-1.5 text-sm text-red">Mehr Runden als vereinbart. Weitere Korrekturen gehören in einen Nachtrag – oder Sie nehmen eine Runde als Kulanz aus der Zählung.</p>}
                {row.rounds.length === 0 ? (
                  <p className="mt-2 text-sm text-ink-mute">Noch keine Korrekturrunde.</p>
                ) : (
                  <ul className="mt-2 divide-y divide-line border-t border-line">
                    {row.rounds.map((round) => (
                      <li key={round.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-2 text-sm">
                        <div className="min-w-0 flex-1 basis-56">
                          <p className="text-ink [overflow-wrap:anywhere]">
                            <span className="num font-medium">Runde {round.number}</span>
                            {round.title ? <span className="text-ink-soft"> · {round.title}</span> : null}
                          </p>
                          <p className="text-ink-mute">
                            <span className="num">
                              {formatDay(toDay(round.openedAt))}
                              {round.closedAt ? ` – ${formatDay(toDay(round.closedAt))}` : ""}
                            </span>
                            {round.closedAt ? "" : " · läuft"} · {plural(round.comments, "Kommentar", "Kommentare")}
                            {!round.counts && " · Kulanz, zählt nicht mit"}
                          </p>
                        </div>
                        {manage && (
                          <ActionButton
                            action={setRoundCountingAction}
                            fields={{ orderId: order.id, roundId: round.id, counts: !round.counts }}
                            className="btn btn-quiet btn-sm -ml-2 sm:ml-0"
                            confirm={round.counts ? `Runde ${round.number} als Kulanz aus der Zählung nehmen?` : undefined}
                          >
                            {round.counts ? "Als Kulanz werten" : "Wieder mitzählen"}
                          </ActionButton>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        </Section>
      )}

      {closed.length > 0 && (
        <Section title="Abgeschlossene Freigaben">
          <div className="scrollbar-thin overflow-x-auto">
            <table className="tbl min-w-[40rem]">
              <thead>
                <tr>
                  <th>Freigabe</th>
                  <th>Vorgelegt</th>
                  <th>Abgeschlossen</th>
                  <th>Ergebnis</th>
                  <th>Stand</th>
                </tr>
              </thead>
              <tbody>
                {closed.map((request) => (
                  <tr key={request.id}>
                    <td>
                      <Link href={`${base}/${request.id}`} className="font-medium text-ink underline decoration-line-strong underline-offset-[3px] hover:decoration-ink">
                        {request.title}
                      </Link>
                    </td>
                    <td className="num">{formatDay(request.requestedAt ? toDay(request.requestedAt) : null)}</td>
                    <td className="num">{formatDay(request.completedAt ? toDay(request.completedAt) : null)}</td>
                    <td>{outcome(request)}</td>
                    <td>
                      <State tone={REQUEST_STATE[request.status].tone}>{REQUEST_STATE[request.status].label}</State>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Section>
      )}
    </div>
  );
}

function ProofLine({ proof, base, orderId, manage, present }: { proof: ProofRow; base: string; orderId: string; manage: boolean; present: ReactNode }) {
  const current = proof.current;
  const href = `${base}/entwurf/${proof.id}`;
  return (
    <li className="grid grid-cols-[3.5rem_minmax(0,1fr)] gap-x-4 gap-y-2 py-3 lg:grid-cols-[3.5rem_minmax(0,1.2fr)_minmax(0,1.3fr)_17rem] lg:items-center">
      <Link href={href} className="relative row-span-2 flex h-14 w-14 flex-none items-center justify-center self-start overflow-hidden rounded-sm border border-line bg-well lg:row-span-1" aria-hidden="true" tabIndex={-1}>
        {current?.thumb ? (
          // Private Datei aus der geprüften Route – bewusst ohne Bildoptimierung.
          // eslint-disable-next-line @next/next/no-img-element
          <img src={current.thumb} alt="" loading="lazy" className="h-full w-full object-cover object-top" />
        ) : (
          <Icon name={KIND_ICON[proof.kind]} size={18} className="text-ink-mute" />
        )}
      </Link>
      <div className="min-w-0">
        <Link href={href} className="text-md font-semibold text-ink underline decoration-line-strong underline-offset-[3px] hover:decoration-ink [overflow-wrap:anywhere]">
          {proof.title}
        </Link>
        <p className="mt-0.5 text-sm text-ink-mute [overflow-wrap:anywhere]">
          {[PROOF_KIND[proof.kind], proof.placement, proof.deliverableTitle && proof.deliverableTitle !== proof.title ? proof.deliverableTitle : null, proof.itemTitle].filter(Boolean).join(" · ")}
        </p>
      </div>
      <div className="col-start-2 min-w-0 lg:col-start-3">
        {current ? (
          <>
            <ul className="flex flex-wrap gap-x-4 gap-y-1">
              {proof.versions.map((version) => (
                <li key={version.id}>
                  <Link href={`${href}?version=${version.versionNo}`} className="group inline-flex items-baseline gap-1.5 text-sm" aria-current={version.id === current.id ? "true" : undefined}>
                    <span className={`num ${version.id === current.id ? "font-semibold text-ink" : "text-ink-mute"} group-hover:underline`}>V{version.versionNo}</span>
                    <State tone={VERSION_STATE[version.state].tone}>{VERSION_STATE[version.state].label}</State>
                  </Link>
                </li>
              ))}
            </ul>
            <p className="mt-1 text-sm text-ink-mute">
              Version {current.versionNo} vom <span className="num">{formatDay(toDay(current.uploadedAt))}</span>
              {current.uploadedBy ? ` · ${current.uploadedBy}` : ""}
              {current.reviewedBy ? ` · geprüft von ${current.reviewedBy}` : ""}
              {current.openComments > 0 ? ` · ${plural(current.openComments, "offener Kommentar", "offene Kommentare")}` : ""}
            </p>
            {proof.openRequest && (
              <p className="mt-0.5 text-sm text-ink-mute">
                In Freigabe{" "}
                <Link href={`${base}/${proof.openRequest.id}`} className="link">
                  {proof.openRequest.title}
                </Link>
              </p>
            )}
          </>
        ) : (
          <p className="text-sm text-ink-mute">Noch keine Version hochgeladen.</p>
        )}
      </div>
      <div className="col-start-2 flex flex-wrap items-center gap-2 lg:col-start-4 lg:justify-end">
        <Link href={href} className="btn btn-secondary btn-sm">
          Prüfen
        </Link>
        {manage && present}
        {manage && !proof.openRequest && proof.kind !== "TEXT" && <AddVersionDialog orderId={orderId} proofId={proof.id} proofTitle={proof.title} nextNo={(current?.versionNo ?? 0) + 1} origin="liste" trigger="Neue Version" triggerClassName="btn btn-quiet btn-sm" />}
      </div>
    </li>
  );
}
