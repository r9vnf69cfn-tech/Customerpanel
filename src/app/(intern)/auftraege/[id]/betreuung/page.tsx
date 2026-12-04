import type { Metadata } from "next";
import Link from "next/link";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionButton, ActionForm, CheckField, Field, SelectField, SubmitButton, TextArea } from "@/components/ui/form";
import { EmptyState, Explain, Fact, Meter, Money, Section, State } from "@/components/ui/page";
import { addMonths, endOfMonth, formatDay, formatInstant, formatMonth, isoDay, relativeDay, startOfMonth } from "@/lib/dates";
import { plural } from "@/lib/format";
import { BILLABLE_STATUS, CONTRACT_STATUS, labelOf, TASK_STATUS, toneOf } from "@/lib/labels";
import { formatDuration, formatHoursDecimal, formatMoneyPlain } from "@/lib/money";
import { param, type RawParams } from "@/lib/params";
import {
  approveExtraAction,
  confirmPriceAction,
  documentExtraDecisionAction,
  ensurePeriodAction,
  pauseAction,
  rejectPriceAction,
  removePauseAction,
  requestExtraAction,
  setPeriodTaskAction,
  terminateAction,
  updateTermsAction,
  withdrawExtraAction,
  withdrawTerminationAction,
} from "./actions";
import { loadCare } from "./data";
import { PriceChangeDialog } from "./forms";

export const metadata: Metadata = { title: "Betreuung" };

// Reiter „Betreuung“: links der laufende Monat (Stand, Kontingent, Entscheidungen), darunter Preis
// und alle Zeiträume; rechts der Vertrag mit Laufzeit, Pausen und Terminen. Beträge erscheinen nur
// mit „Finanzen ansehen“ – `loadCare` gibt sie sonst gar nicht heraus.

const METHODS = ["E-Mail", "Telefon", "Vor Ort", "Schriftlich"];
const ROLLOVER: Record<string, string> = { EXPIRE: "Verfällt am Monatsende", CARRY_OVER: "Wird in den Folgemonat übertragen" };
const OVERAGE: Record<string, string> = { APPROVAL: "Nur nach Freigabe des Kunden", BILL: "Wird nach Aufwand berechnet", GOODWILL: "Geht auf Kulanz" };
const DISPLAY: Record<string, string> = { HOURS: "Stunden", PERCENT: "Anteil in Prozent", HIDDEN: "Kein Kontingent sichtbar" };
const PERIOD_STATUS: Record<string, string> = { OPEN: "Läuft", CLOSED: "Abgeschlossen" };
const REPORT_STATUS: Record<string, string> = { DRAFT: "Entwurf", PUBLISHED: "Veröffentlicht" };
const REQUEST_STATUS: Record<string, { label: string; tone: "warn" | "ok" | "bad" | "neutral" }> = {
  OPEN: { label: "Wartet auf den Kunden", tone: "warn" },
  APPROVED: { label: "Freigegeben", tone: "ok" },
  DECLINED: { label: "Abgelehnt", tone: "bad" },
  WITHDRAWN: { label: "Zurückgezogen", tone: "neutral" },
};
const CHANGE_STATUS: Record<string, { label: string; tone: "warn" | "ok" | "neutral" }> = {
  PROPOSED: { label: "Wartet auf Bestätigung", tone: "warn" },
  CONFIRMED: { label: "Bestätigt", tone: "ok" },
  REJECTED: { label: "Verworfen", tone: "neutral" },
};

function MethodSelect() {
  return (
    <SelectField label="Auf welchem Weg" name="method" required defaultValue="">
      <option value="" disabled>
        Bitte wählen
      </option>
      {METHODS.map((m) => (
        <option key={m}>{m}</option>
      ))}
    </SelectField>
  );
}

function StandRow({ label, ok, children }: { label: string; ok: boolean | null; children: React.ReactNode }) {
  return (
    <li className="grid grid-cols-[7.5rem_minmax(0,1fr)] gap-x-3 py-2 text-base sm:grid-cols-[9rem_minmax(0,1fr)]">
      <span className="label pt-0.5">{label}</span>
      <span className={`min-w-0 [overflow-wrap:anywhere] ${ok === false ? "text-amber" : ""}`}>{children}</span>
    </li>
  );
}

export default async function BetreuungPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<RawParams> }) {
  const { id } = await params;
  const care = await loadCare(id, param(await searchParams, "vertrag"));
  const { contract, current, usage, now, finance, manage, manageTasks, term, price, missing } = care;
  const base = `/auftraege/${id}/betreuung`;
  const month = formatMonth(now);
  const openRequest = current ? (care.requests.find((r) => r.periodId === current.id && r.status === "OPEN") ?? null) : null;
  const openTasks = current ? current.tasks.filter((t) => t.status === "TODO" || t.status === "DOING" || t.status === "REVIEW") : [];
  const skipped = current ? current.tasks.filter((t) => t.status === "CANCELLED") : [];
  const currentRow = current ? care.rows.find((r) => r.id === current.id) : undefined;
  const overBy = usage && usage.availableMinutes !== null ? Math.max(0, Math.max(usage.usedMinutes, usage.forecastMinutes ?? 0, usage.usedMinutes + usage.openTaskMinutes) - usage.availableMinutes) : 0;
  const nextMonth = startOfMonth(addMonths(now, 1));
  const terminated = !!contract.endDate;
  // Eine im Portal oder per Dokumentation entschiedene Anfrage steht schon als Anfrage in der Liste.
  const directApprovals = care.approvals.filter((a) => !care.requests.some((r) => r.status === "APPROVED" && r.minutes === a.minutes && r.decidedByName === a.approvedByName && care.rows.find((p) => p.id === r.periodId)?.periodStart.getTime() === a.periodStart?.getTime()));

  return (
    <div>
      <div className="mb-6 flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <p className="label">
            Vertrag <span className="num">{contract.number}</span>
          </p>
          <h2 className="mt-1 text-xl [overflow-wrap:anywhere]">{contract.title}</h2>
          <p className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-ink-mute">
            <State tone={toneOf(CONTRACT_STATUS, contract.status)}>{labelOf(CONTRACT_STATUS, contract.status)}</State>
            <span>
              seit <span className="num">{formatDay(contract.startDate)}</span>
            </span>
            {contract.endDate && (
              <span>
                endet am <span className="num">{formatDay(contract.endDate)}</span>
              </span>
            )}
          </p>
        </div>
        {care.contracts.length > 1 && (
          <nav aria-label="Verträge dieses Auftrags" className="flex flex-wrap gap-1">
            {care.contracts.map((c) => (
              <Link key={c.id} href={`${base}?vertrag=${c.id}`} aria-current={c.id === contract.id ? "page" : undefined} className={`btn btn-sm ${c.id === contract.id ? "btn-secondary font-semibold" : "btn-quiet"}`}>
                {c.title}
              </Link>
            ))}
          </nav>
        )}
      </div>

      <div className="grid gap-x-10 gap-y-9 lg:grid-cols-[minmax(0,1fr)_21rem]">
        <div className="min-w-0 space-y-9">
          {/* ── Laufender Monat ─────────────────────────────────────────── */}
          <Section title={`Zeitraum ${month}`} description="Je Monat genau ein Satz Aufgaben, ein Kontingent, ein Bericht und eine Abrechnungsposition.">
            {!current ? (
              <EmptyState
                title={`Für ${month} ist kein Zeitraum angelegt`}
                action={
                  missing?.creatable && manage ? (
                    <ActionButton action={ensurePeriodAction} fields={{ contractId: contract.id }} className="btn btn-primary">
                      Zeitraum {month} anlegen
                    </ActionButton>
                  ) : undefined
                }
              >
                {missing?.reason} {missing?.creatable && !manage ? "Die Projektleitung legt ihn an." : ""}
              </EmptyState>
            ) : (
              <>
                {usage && usage.availableMinutes !== null ? (
                  <div className="border-y border-line py-4">
                    <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
                      <p className="text-base">
                        <span className="num text-xl font-semibold">{formatDuration(usage.usedMinutes)}</span> <span className="text-ink-mute">von</span> <span className="num">{formatDuration(usage.availableMinutes)}</span> <span className="text-ink-mute">verbraucht</span>
                      </p>
                      <p className={`text-base ${usage.remainingMinutes !== null && usage.remainingMinutes < 0 ? "text-red" : ""}`}>
                        {usage.remainingMinutes !== null && usage.remainingMinutes < 0 ? "Überschritten um " : "Rest "}
                        <span className="num font-medium">{formatDuration(Math.abs(usage.remainingMinutes ?? 0))}</span>
                      </p>
                    </div>
                    <div className="mt-2.5">
                      <Meter value={usage.usedMinutes} max={usage.availableMinutes} tone={usage.overrunExpected ? "warn" : "info"} label={`Kontingent ${month}`} />
                    </div>
                    <dl className="mt-3 flex flex-wrap gap-x-8 gap-y-2">
                      <Fact label="Vereinbart">
                        <span className="num">{formatDuration(usage.includedMinutes)}</span>
                      </Fact>
                      {usage.carriedOverMinutes > 0 && (
                        <Fact label="Übertrag">
                          <span className="num">{formatDuration(usage.carriedOverMinutes)}</span>
                        </Fact>
                      )}
                      {usage.extraApprovedMinutes > 0 && (
                        <Fact label="Zusatzbudget">
                          <span className="num">{formatDuration(usage.extraApprovedMinutes)}</span>
                        </Fact>
                      )}
                      <Fact label="Prognose Monatsende">
                        <span className="num">{formatDuration(usage.forecastMinutes)}</span>
                      </Fact>
                      <Fact label="Offene Aufgaben">
                        <span className="num">{usage.openTaskMinutes > 0 ? formatDuration(usage.openTaskMinutes) : "–"}</span>
                      </Fact>
                      {usage.goodwillMinutes > 0 && (
                        <Fact label="Kulanz">
                          <span className="num">{formatDuration(usage.goodwillMinutes)}</span>
                        </Fact>
                      )}
                      {usage.internalMinutes > 0 && (
                        <Fact label="Intern">
                          <span className="num">{formatDuration(usage.internalMinutes)}</span>
                        </Fact>
                      )}
                    </dl>
                    <div className="mt-2">
                      <Explain summary="So wird gerechnet">
                        Gegen das Kontingent zählt nur abrechenbare Zeit; Kulanz und interne Zeit stehen daneben. Die Prognose rechnet den bisherigen Verbrauch auf das Monatsende hoch. „Offene Aufgaben“ ist der geschätzte Aufwand der noch nicht erledigten Aufgaben dieses Monats.
                      </Explain>
                    </div>
                  </div>
                ) : (
                  <p className="border-y border-line py-3 text-base text-ink-mute">
                    Für diesen Vertrag ist kein Stundenkontingent vereinbart. Gebucht in {month}: <span className="num text-ink">{formatDuration(usage?.usedMinutes ?? 0)}</span>
                  </p>
                )}

                <ul className="divide-y divide-line border-b border-line">
                  <StandRow label="Aufgaben" ok={!care.tasksPending}>
                    {care.tasksPending ? (
                      "Noch nicht angelegt, obwohl die Leistung wiederkehrende Aufgaben vorsieht."
                    ) : currentRow && currentRow.tasksTotal > 0 ? (
                      <>
                        <span className="num">
                          {currentRow.tasksDone} von {currentRow.tasksTotal}
                        </span>{" "}
                        erledigt ·{" "}
                        <Link href={`/auftraege/${id}/aufgaben`} className="link">
                          Aufgaben öffnen
                        </Link>
                      </>
                    ) : (
                      <span className="text-ink-mute">Keine wiederkehrenden Aufgaben vorgesehen</span>
                    )}
                  </StandRow>
                  <StandRow label="Bericht" ok={!!current.report}>
                    {current.report ? (
                      <>
                        {current.report.title} <span className="text-ink-mute">· {REPORT_STATUS[current.report.status] ?? current.report.status}</span>
                      </>
                    ) : (
                      "Berichtszeitraum fehlt"
                    )}
                  </StandRow>
                  <StandRow label="Abrechnung" ok={!!current.billableItem}>
                    {current.billableItem ? (
                      <>
                        {labelOf(BILLABLE_STATUS, current.billableItem.status)}
                        {finance && (
                          <>
                            {" "}
                            · <Money cents={current.priceCents} /> netto
                          </>
                        )}
                        {currentRow?.invoices.map((inv) => (
                          <span key={inv.id}>
                            {" "}
                            ·{" "}
                            <Link href={`/finanzen/rechnungen/${inv.id}`} className="link num">
                              {inv.number}
                            </Link>
                          </span>
                        ))}
                      </>
                    ) : (
                      "Abrechnungsposition fehlt"
                    )}
                  </StandRow>
                </ul>
                {(care.tasksPending || !current.report || !current.billableItem) && manage && (
                  <div className="mt-3 flex flex-wrap items-center gap-3">
                    <ActionButton action={ensurePeriodAction} fields={{ contractId: contract.id }} className="btn btn-primary btn-sm">
                      Zeitraum {month} vervollständigen
                    </ActionButton>
                    <span className="text-sm text-ink-mute">Legt nur an, was fehlt – nichts doppelt.</span>
                  </div>
                )}
                {care.setupOpen > 0 && <p className="mt-3 text-sm text-ink-mute">Die Einrichtung dieser Leistung ist noch nicht abgeschlossen ({plural(care.setupOpen, "offener Schritt", "offene Schritte")}).</p>}

                {/* Erwartete Überschreitung: priorisieren oder Zusatzbudget */}
                {usage?.overrunExpected && (
                  <div className="mt-6" id="ueberschreitung">
                    <p className="notice">
                      <strong className="font-semibold">Das Kontingent reicht voraussichtlich nicht.</strong> Verbrauch, Prognose und offene Aufgaben liegen zusammen um etwa <span className="num">{formatDuration(overBy)}</span> über der verfügbaren Zeit. {OVERAGE[contract.overagePolicy] ? `Vereinbart für Mehrarbeit: ${OVERAGE[contract.overagePolicy]}.` : ""}
                    </p>
                    <h3 className="label mt-4">Offene Aufgaben in {month}</h3>
                    {openTasks.length === 0 ? (
                      <p className="mt-1 text-base text-ink-mute">Keine offenen Aufgaben – die Überschreitung ergibt sich aus der gebuchten Zeit.</p>
                    ) : (
                      <ul className="mt-1 divide-y divide-line border-y border-line">
                        {openTasks.map((task) => (
                          <li key={task.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-2">
                            <div className="min-w-0">
                              <Link href={`/auftraege/${id}/aufgaben?aufgabe=${task.id}#aufgabe-${task.id}`} className="link [overflow-wrap:anywhere]">
                                {task.title}
                              </Link>
                              <p className="text-sm text-ink-mute">
                                {labelOf(TASK_STATUS, task.status)}
                                {task.dueDate ? ` · fällig ${formatDay(task.dueDate)}` : ""}
                                {task.assignee ? ` · ${task.assignee.name}` : ""}
                                {task.estimateMinutes ? ` · geschätzt ${formatDuration(task.estimateMinutes)}` : ""}
                              </p>
                            </div>
                            {manageTasks && (
                              <ActionButton action={setPeriodTaskAction} fields={{ taskId: task.id, mode: "skip" }} className="btn btn-quiet btn-sm" confirm={`„${task.title}“ in ${month} aussetzen? Die Aufgabe entfällt nur in diesem Monat.`}>
                                In {month} aussetzen
                              </ActionButton>
                            )}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
                {skipped.length > 0 && (
                  <div className="mt-4">
                    <h3 className="label">Ausgesetzt in {month}</h3>
                    <ul className="mt-1 divide-y divide-line border-y border-line">
                      {skipped.map((task) => (
                        <li key={task.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-2">
                          <span className="min-w-0 text-ink-mute [overflow-wrap:anywhere]">{task.title}</span>
                          {manageTasks && (
                            <ActionButton action={setPeriodTaskAction} fields={{ taskId: task.id, mode: "resume" }} className="btn btn-quiet btn-sm">
                              Wieder einplanen
                            </ActionButton>
                          )}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {/* Zusatzbudget */}
                {usage && usage.availableMinutes !== null && (manage || care.requests.length > 0 || care.approvals.length > 0) && (
                  <div className="mt-6" id="zusatzbudget">
                    <div className="flex flex-wrap items-end justify-between gap-2">
                      <div>
                        <h3 className="text-base font-semibold">Zusatzbudget</h3>
                        <p className="text-sm text-ink-mute">{care.budgetContacts.length ? `Freigeben darf beim Kunden: ${care.budgetContacts.join(", ")}.` : "Beim Kunden hat kein Portalkontakt eine Budgetbefugnis – Freigaben werden hier dokumentiert."}</p>
                      </div>
                      {manage && (
                        <div className="flex flex-wrap gap-2">
                          <Dialog trigger="Zusatzbudget anfragen" triggerClassName="btn btn-secondary btn-sm" title={`Zusatzbudget für ${month} anfragen`} description="Der Kunde sieht die Anfrage im Portal und kann sie dort freigeben oder ablehnen. Bis dahin ändert sich am Kontingent nichts." disabled={!!openRequest}>
                            <ActionForm action={requestExtraAction} className="space-y-4">
                              <input type="hidden" name="periodId" value={current.id} />
                              <Field label="Zusätzliche Stunden" name="hours" required inputMode="decimal" placeholder="z. B. 2 oder 1:30" defaultValue={overBy > 0 ? formatHoursDecimal(Math.ceil(overBy / 30) * 30) : ""} data-autofocus />
                              <TextArea label="Wofür" name="reason" required rows={3} maxLength={500} hint="Steht so beim Kunden. Keine Beträge nennen." />
                              <DialogActions>
                                <SubmitButton>Anfrage an den Kunden senden</SubmitButton>
                              </DialogActions>
                            </ActionForm>
                          </Dialog>
                          {!openRequest && (
                            <Dialog trigger="Freigabe dokumentieren" triggerClassName="btn btn-quiet btn-sm" title={`Zusatzbudget für ${month} freigeben`} description="Für eine Zustimmung, die außerhalb des Portals vorliegt. Das Kontingent erhöht sich sofort; festgehalten wird, wer wie zugestimmt hat.">
                              <ActionForm action={approveExtraAction} className="space-y-4">
                                <input type="hidden" name="periodId" value={current.id} />
                                <Field label="Zusätzliche Stunden" name="hours" required inputMode="decimal" placeholder="z. B. 2 oder 1:30" data-autofocus />
                                <div className="grid gap-4 sm:grid-cols-2">
                                  <Field label="Zugestimmt hat" name="approvedByName" required maxLength={120} defaultValue={care.budgetContacts[0] ?? ""} />
                                  <MethodSelect />
                                </div>
                                <CheckField name="acknowledged" label="Die Zustimmung des Kunden liegt mir vor." />
                                <DialogActions>
                                  <SubmitButton>Zusatzbudget freigeben</SubmitButton>
                                </DialogActions>
                              </ActionForm>
                            </Dialog>
                          )}
                        </div>
                      )}
                    </div>
                    {care.requests.length === 0 && care.approvals.length === 0 ? (
                      <p className="mt-2 text-sm text-ink-mute">Bisher wurde kein Zusatzbudget angefragt oder freigegeben.</p>
                    ) : (
                      <ul className="mt-2 divide-y divide-line border-y border-line">
                        {care.requests.map((r) => {
                          const st = REQUEST_STATUS[r.status];
                          const periodStart = care.rows.find((p) => p.id === r.periodId)?.periodStart;
                          return (
                            <li key={r.id} className="py-2.5">
                              <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
                                <p className="text-base">
                                  <span className="num font-medium">{formatDuration(r.minutes)}</span> für {formatMonth(periodStart)} · <State tone={st.tone}>{st.label}</State>
                                </p>
                                {manage && r.status === "OPEN" && (
                                  <div className="flex flex-wrap gap-1">
                                    <Dialog trigger="Entscheidung dokumentieren" triggerClassName="btn btn-secondary btn-sm" title="Entscheidung des Kunden dokumentieren" description={`${formatDuration(r.minutes)} Zusatzbudget – der Kunde hat außerhalb des Portals geantwortet.`}>
                                      <ActionForm action={documentExtraDecisionAction} className="space-y-4">
                                        <input type="hidden" name="requestId" value={r.id} />
                                        <SelectField label="Entscheidung" name="decision" required defaultValue="approve" data-autofocus>
                                          <option value="approve">Freigegeben</option>
                                          <option value="decline">Abgelehnt</option>
                                        </SelectField>
                                        <div className="grid gap-4 sm:grid-cols-2">
                                          <Field label="Entschieden hat" name="decidedByName" required maxLength={120} defaultValue={care.budgetContacts[0] ?? ""} />
                                          <MethodSelect />
                                        </div>
                                        <CheckField name="acknowledged" label="Die Entscheidung des Kunden liegt mir vor." />
                                        <DialogActions>
                                          <SubmitButton>Entscheidung festhalten</SubmitButton>
                                        </DialogActions>
                                      </ActionForm>
                                    </Dialog>
                                    <ActionButton action={withdrawExtraAction} fields={{ requestId: r.id }} className="btn btn-quiet btn-sm" confirm="Anfrage zurückziehen? Der Kunde sieht sie danach nicht mehr als offen.">
                                      Zurückziehen
                                    </ActionButton>
                                  </div>
                                )}
                              </div>
                              <p className="mt-0.5 text-sm text-ink-soft [overflow-wrap:anywhere]">{r.reason}</p>
                              <p className="mt-0.5 text-xs text-ink-mute">
                                Angefragt {formatInstant(r.requestedAt)}
                                {r.requestedBy ? ` von ${r.requestedBy}` : ""}
                                {r.decidedAt ? ` · entschieden ${formatInstant(r.decidedAt)}${r.decidedByName ? ` von ${r.decidedByName}` : ""}${r.method ? ` (${r.method})` : ""}` : ""}
                              </p>
                            </li>
                          );
                        })}
                        {directApprovals.map((a) => (
                          <li key={a.id} className="py-2.5">
                            <p className="text-base">
                              <span className="num font-medium">{formatDuration(a.minutes)}</span> für {formatMonth(a.periodStart)} · <State tone="ok">Freigegeben</State>
                            </p>
                            <p className="mt-0.5 text-xs text-ink-mute">
                              {a.approvedByName ?? "–"}
                              {a.method ? ` (${a.method})` : ""} · {formatInstant(a.at)}
                              {a.documentedBy ? ` · festgehalten von ${a.documentedBy}` : ""}
                            </p>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
              </>
            )}
          </Section>

          {/* ── Preis ───────────────────────────────────────────────────── */}
          {price && (
            <Section
              id="preis"
              title="Honorar"
              description="Eine Preisänderung ist eine eigene Vertragsänderung: mit Wirksamkeitsmonat und dokumentierter Bestätigung."
              actions={manage ? <PriceChangeDialog contractId={contract.id} months={price.months} periods={price.periods} disabled={!!price.open} /> : undefined}
            >
              <dl className="flex flex-wrap gap-x-10 gap-y-2 border-y border-line py-3">
                <Fact label={`Gilt in ${month}`}>
                  <Money cents={price.currentCents} className="text-md font-semibold" /> <span className="text-sm text-ink-mute">netto je Monat</span>
                </Fact>
                {price.upcoming && (
                  <Fact label={`Ab ${formatMonth(price.upcoming.effectiveFrom)}`}>
                    <Money cents={price.upcoming.newPriceCents} className="text-md font-semibold" /> <span className="text-sm text-ink-mute">bestätigt</span>
                  </Fact>
                )}
                <Fact label="Mehrarbeit je Stunde">
                  <Money cents={price.overageRateCents} />
                </Fact>
              </dl>

              {price.open && price.openPreview && (
                <div className="mt-4 rounded-sm border border-line bg-sheet px-4 py-3">
                  <p className="text-base">
                    <State tone="warn">Wartet auf Bestätigung</State>
                  </p>
                  <p className="mt-2 text-base">
                    Bisher <Money cents={price.openPreview.oldPriceCents} className="font-medium" /> → neu <Money cents={price.openPreview.newPriceCents} className="font-semibold" /> je Monat ab <span className="font-medium">{formatMonth(price.open.effectiveFrom)}</span>
                  </p>
                  {price.open.reason && <p className="mt-1 text-sm text-ink-soft [overflow-wrap:anywhere]">Anlass: {price.open.reason}</p>}
                  <ul className="mt-2 space-y-1 text-sm text-ink-soft">
                    <li>
                      <span className="font-medium text-ink">Unverändert:</span>{" "}
                      {price.openPreview.unchanged.length
                        ? `${formatMonth(price.openPreview.unchanged[0].periodStart)}${price.openPreview.unchanged.length > 1 ? ` bis ${formatMonth(price.openPreview.unchanged[price.openPreview.unchanged.length - 1].periodStart)}` : ""} (${plural(price.openPreview.unchanged.length, "Monat", "Monate")})`
                        : "keine früheren Monate"}
                      {(() => {
                        const numbers = [...new Set(price.openPreview.unchanged.flatMap((u) => u.invoiceNumbers))];
                        return numbers.length ? ` und die ausgestellten Belege ${numbers.join(", ")}` : "";
                      })()}
                      .
                    </li>
                    <li>
                      <span className="font-medium text-ink">Neuer Preis:</span>{" "}
                      {price.openPreview.adjusted.length ? `${price.openPreview.adjusted.map((p) => formatMonth(p.periodStart)).join(", ")} (bereits angelegt, noch nicht abgerechnet) und alle Monate danach` : `alle Monate ab ${formatMonth(price.open.effectiveFrom)}`}.
                    </li>
                    <li>Bis zur Bestätigung gilt überall der bisherige Preis. Andere Kunden und Verträge sind nicht betroffen.</li>
                  </ul>
                  {manage && (
                    <div className="mt-3 flex flex-wrap gap-2">
                      <Dialog trigger="Bestätigung dokumentieren" triggerClassName="btn btn-primary btn-sm" title="Bestätigung des Kunden dokumentieren" description={`Neuer Preis ${formatMoneyPlain(price.open.newPriceCents)} € je Monat ab ${formatMonth(price.open.effectiveFrom)}. Erst mit dieser Bestätigung wird die Änderung wirksam.`}>
                        <ActionForm action={confirmPriceAction} className="space-y-4">
                          <input type="hidden" name="changeId" value={price.open.id} />
                          <div className="grid gap-4 sm:grid-cols-2">
                            <Field label="Bestätigt hat" name="confirmedByName" required maxLength={120} defaultValue={care.budgetContacts[0] ?? ""} data-autofocus />
                            <MethodSelect />
                          </div>
                          <TextArea label="Notiz" name="note" rows={2} maxLength={1000} placeholder="z. B. E-Mail vom 04.12.2026" />
                          <CheckField name="acknowledged" label={`Die Zustimmung des Kunden zum neuen Preis ab ${formatMonth(price.open.effectiveFrom)} liegt mir vor.`} />
                          <DialogActions>
                            <SubmitButton>Preisänderung wirksam machen</SubmitButton>
                          </DialogActions>
                        </ActionForm>
                      </Dialog>
                      <ActionButton action={rejectPriceAction} fields={{ changeId: price.open.id }} className="btn btn-quiet btn-sm" confirm="Preisänderung verwerfen? Es gilt weiter der bisherige Preis.">
                        Verwerfen
                      </ActionButton>
                    </div>
                  )}
                </div>
              )}

              {price.changes.length > 0 ? (
                <div className="scrollbar-thin mt-4 overflow-x-auto">
                  <table className="tbl min-w-[34rem]">
                    <thead>
                      <tr>
                        <th>Gilt ab</th>
                        <th className="text-right">Bisher</th>
                        <th className="text-right">Neu</th>
                        <th>Stand</th>
                        <th>Bestätigung</th>
                      </tr>
                    </thead>
                    <tbody>
                      {price.changes.map((c) => (
                        <tr key={c.id}>
                          <td>{formatMonth(c.effectiveFrom)}</td>
                          <td className="text-right">
                            <Money cents={c.oldPriceCents} />
                          </td>
                          <td className="text-right">
                            <Money cents={c.newPriceCents} />
                          </td>
                          <td>
                            <State tone={CHANGE_STATUS[c.status]?.tone ?? "neutral"}>{CHANGE_STATUS[c.status]?.label ?? c.status}</State>
                          </td>
                          <td className="text-sm text-ink-mute [overflow-wrap:anywhere]">
                            {c.status === "CONFIRMED" ? `${c.confirmedByName ?? "–"}${c.confirmationMethod ? ` (${c.confirmationMethod})` : ""}, ${formatDay(c.confirmedAt)}` : c.status === "REJECTED" ? (c.confirmationNote ?? "–") : "–"}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p className="mt-3 text-sm text-ink-mute">Bisher keine Preisänderung. Der früheste Wirksamkeitsmonat wäre {formatMonth(price.earliestEffective)}.</p>
              )}
            </Section>
          )}

          {/* ── Zeiträume ───────────────────────────────────────────────── */}
          <Section title="Zeiträume" description="Jeder Monat behält den Preis und das Kontingent, mit denen er angelegt wurde.">
            {care.rows.length === 0 ? (
              <p className="text-base text-ink-mute">Noch kein Zeitraum angelegt.</p>
            ) : (
              <div className="scrollbar-thin overflow-x-auto">
                <table className="tbl min-w-[40rem]">
                  <thead>
                    <tr>
                      <th>Monat</th>
                      <th>Stand</th>
                      <th className="text-right">Verbraucht</th>
                      <th className="text-right">Verfügbar</th>
                      <th className="text-right">Aufgaben</th>
                      <th>Bericht</th>
                      <th>Abrechnung</th>
                      {finance && <th className="text-right">Honorar</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {care.rows.map((r) => (
                      <tr key={r.id}>
                        <td className="whitespace-nowrap">{formatMonth(r.periodStart)}</td>
                        <td className="text-sm text-ink-mute">{PERIOD_STATUS[r.status] ?? r.status}</td>
                        <td className={`num text-right ${r.availableMinutes !== null && r.usedMinutes > r.availableMinutes ? "text-red" : ""}`}>{formatDuration(r.usedMinutes)}</td>
                        <td className="num text-right">{formatDuration(r.availableMinutes)}</td>
                        <td className="num text-right">{r.tasksTotal ? `${r.tasksDone}/${r.tasksTotal}` : "–"}</td>
                        <td className="text-sm">{r.report ? (REPORT_STATUS[r.report.status] ?? r.report.status) : "–"}</td>
                        <td className="text-sm">
                          {r.billableStatus ? labelOf(BILLABLE_STATUS, r.billableStatus) : "–"}
                          {r.invoices.map((inv) => (
                            <Link key={inv.id} href={`/finanzen/rechnungen/${inv.id}`} className="link num ml-1.5">
                              {inv.number}
                            </Link>
                          ))}
                        </td>
                        {finance && (
                          <td className="text-right">
                            <Money cents={r.priceCents} />
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Section>
        </div>

        {/* ── Vertrag, Laufzeit, Pausen, Termine ────────────────────────── */}
        <aside className="min-w-0 space-y-8">
          <Section
            title="Vereinbart"
            actions={
              manage ? (
                <Dialog trigger="Vertrag bearbeiten" triggerClassName="btn btn-secondary btn-sm" title="Vertrag bearbeiten" description="Gilt für künftige Zeiträume. Bereits angelegte Monate behalten ihr Kontingent. Das Honorar ändern Sie über „Preisänderung vorschlagen“." wide>
                  <ActionForm action={updateTermsAction} className="space-y-4">
                    <input type="hidden" name="contractId" value={contract.id} />
                    <input type="hidden" name="version" value={contract.lockVersion} />
                    <TextArea label="Enthaltene Leistungen" name="includedServices" rows={3} maxLength={2000} defaultValue={contract.includedServices} data-autofocus />
                    <div className="grid gap-4 sm:grid-cols-2">
                      <Field label="Kontingent je Monat (Stunden)" name="includedHours" inputMode="decimal" defaultValue={formatHoursDecimal(contract.includedMinutes)} hint="Leer: kein Kontingent vereinbart." />
                      <SelectField label="Zuständig" name="responsibleUserId" defaultValue={contract.responsibleUserId ?? ""}>
                        <option value="">Niemand festgelegt</option>
                        {care.staff.map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.name}
                          </option>
                        ))}
                      </SelectField>
                      <SelectField label="Nicht genutzte Zeit" name="rolloverPolicy" defaultValue={contract.rolloverPolicy}>
                        <option value="EXPIRE">Verfällt am Monatsende</option>
                        <option value="CARRY_OVER">Wird übertragen</option>
                      </SelectField>
                      <Field label="Übertrag höchstens (Stunden)" name="rolloverMaxHours" inputMode="decimal" defaultValue={formatHoursDecimal(contract.rolloverMaxMinutes)} hint="Nur bei Übertrag. Leer: ohne Obergrenze." />
                      <SelectField label="Mehrarbeit" name="overagePolicy" defaultValue={contract.overagePolicy}>
                        <option value="APPROVAL">Nur nach Freigabe des Kunden</option>
                        <option value="BILL">Nach Aufwand berechnen</option>
                        <option value="GOODWILL">Auf Kulanz</option>
                      </SelectField>
                      {finance && <Field label="Stundensatz Mehrarbeit (€ netto)" name="overageRate" inputMode="decimal" defaultValue={formatMoneyPlain(contract.overageRateCents)} />}
                      <SelectField label="Darstellung im Kundenportal" name="portalDisplay" defaultValue={contract.portalDisplay}>
                        <option value="HOURS">Stunden</option>
                        <option value="PERCENT">Anteil in Prozent</option>
                        <option value="HIDDEN">Kein Kontingent zeigen</option>
                      </SelectField>
                    </div>
                    <div className="grid grid-cols-2 gap-4 border-t border-line pt-4">
                      <Field label="Mindestlaufzeit (Monate)" name="minTermMonths" inputMode="numeric" required defaultValue={contract.minTermMonths} />
                      <Field label="Kündigungsfrist (Tage)" name="noticeDays" inputMode="numeric" required defaultValue={contract.noticeDays} />
                      <Field label="Verlängerung um (Monate)" name="renewalMonths" inputMode="numeric" required defaultValue={contract.renewalMonths} />
                      <Field label="Erinnern (Tage vorher)" name="reminderDaysBeforeEnd" inputMode="numeric" required defaultValue={contract.reminderDaysBeforeEnd} />
                    </div>
                    <DialogActions>
                      <SubmitButton>Vertrag speichern</SubmitButton>
                    </DialogActions>
                  </ActionForm>
                </Dialog>
              ) : undefined
            }
          >
            <dl className="space-y-3 border-y border-line py-3">
              <Fact label="Enthaltene Leistungen">{contract.includedServices ? <span className="whitespace-pre-line">{contract.includedServices}</span> : "–"}</Fact>
              <Fact label="Stundenkontingent">{contract.includedMinutes !== null ? <span className="num">{formatDuration(contract.includedMinutes)} je Monat</span> : "Keines vereinbart"}</Fact>
              {finance && price && (
                <Fact label="Pauschale">
                  <Money cents={price.currentCents} /> netto je Monat
                </Fact>
              )}
              <Fact label="Nicht genutzte Zeit">
                {ROLLOVER[contract.rolloverPolicy] ?? contract.rolloverPolicy}
                {contract.rolloverPolicy === "CARRY_OVER" && contract.rolloverMaxMinutes !== null ? `, höchstens ${formatDuration(contract.rolloverMaxMinutes)}` : ""}
              </Fact>
              <Fact label="Mehrarbeit">{OVERAGE[contract.overagePolicy] ?? contract.overagePolicy}</Fact>
              <Fact label="Der Kunde sieht">{DISPLAY[contract.portalDisplay] ?? contract.portalDisplay}</Fact>
              <Fact label="Zuständig">{care.responsible?.name ?? "–"}</Fact>
              <Fact label="Rhythmus">
                {contract.billingRhythmMonths === 1 ? "Monatlich" : `Alle ${contract.billingRhythmMonths} Monate`}, Abrechnung {contract.billInAdvance ? "im Voraus" : "nach dem Monat"}
              </Fact>
            </dl>
          </Section>

          <Section title="Laufzeit">
            <dl className="space-y-3 border-y border-line py-3">
              <Fact label="Start">
                <span className="num">{formatDay(contract.startDate)}</span>
              </Fact>
              <Fact label="Mindestlaufzeit">
                {term.minTermEnd ? (
                  <>
                    {plural(contract.minTermMonths, "Monat", "Monate")}, bis <span className="num">{formatDay(term.minTermEnd)}</span>
                    {term.minTermOver ? " (abgelaufen)" : ""}
                  </>
                ) : (
                  "Keine"
                )}
              </Fact>
              <Fact label="Kündigungsfrist">{plural(contract.noticeDays, "Tag", "Tage")} zum Ende der Vertragsperiode</Fact>
              {terminated ? (
                <Fact label="Ende">
                  <span className="num">{formatDay(contract.endDate)}</span> <span className="text-ink-mute">({relativeDay(contract.endDate, now)})</span>
                  {contract.terminationNote && <span className="mt-0.5 block text-sm text-ink-mute">{contract.terminationNote}</span>}
                </Fact>
              ) : (
                <>
                  <Fact label="Frühestes Ende bei Kündigung heute">
                    <span className="num">{formatDay(term.earliestEnd)}</span>
                  </Fact>
                  <Fact label="Nächste Verlängerung">
                    {term.monthly ? (
                      "Monat für Monat"
                    ) : (
                      <>
                        <span className="num">{formatDay(term.nextRenewal)}</span> um {plural(term.renewalMonths, "Monat", "Monate")}
                        {term.renewalFixed ? " (steht fest)" : ""}
                      </>
                    )}
                  </Fact>
                </>
              )}
            </dl>
            {manage && (
              <div className="mt-3 flex flex-wrap gap-2">
                {terminated ? (
                  <ActionButton action={withdrawTerminationAction} fields={{ contractId: contract.id }} className="btn btn-secondary btn-sm" confirm="Kündigung zurücknehmen? Der Vertrag läuft dann wie vereinbart weiter.">
                    Kündigung zurücknehmen
                  </ActionButton>
                ) : (
                  <Dialog trigger="Kündigung erfassen" triggerClassName="btn btn-quiet btn-sm" title="Kündigung erfassen" description={`Der Vertrag endet zum Monatsende, frühestens am ${formatDay(term.earliestEnd)} (Mindestlaufzeit und Frist).`}>
                    <ActionForm action={terminateAction} className="space-y-4">
                      <input type="hidden" name="contractId" value={contract.id} />
                      <Field label="Vertragsende" name="endDate" type="date" required defaultValue={isoDay(term.earliestEnd)} data-autofocus />
                      <TextArea label="Wer hat wann und wie gekündigt" name="note" required rows={3} maxLength={1000} />
                      <CheckField name="mutual" label="Einvernehmlich früher als Mindestlaufzeit und Frist" hint={`Nur ankreuzen, wenn beide Seiten ein Ende vor dem ${formatDay(term.earliestEnd)} vereinbart haben.`} />
                      <DialogActions>
                        <SubmitButton className="btn btn-danger">Kündigung erfassen</SubmitButton>
                      </DialogActions>
                    </ActionForm>
                  </Dialog>
                )}
              </div>
            )}
          </Section>

          <Section
            title="Pausen"
            actions={
              manage ? (
                <Dialog trigger="Pause eintragen" triggerClassName="btn btn-secondary btn-sm" title="Pause eintragen" description="Gilt für ganze Monate. In pausierten Monaten entstehen keine Aufgaben, kein Kontingent und keine Abrechnung. Bereits angelegte Monate bleiben bestehen.">
                  <ActionForm action={pauseAction} className="space-y-4">
                    <input type="hidden" name="contractId" value={contract.id} />
                    <div className="grid gap-4 sm:grid-cols-2">
                      <Field label="Von" name="fromDate" type="date" required defaultValue={isoDay(nextMonth)} data-autofocus />
                      <Field label="Bis" name="toDate" type="date" required defaultValue={isoDay(endOfMonth(nextMonth))} />
                    </div>
                    <TextArea label="Grund" name="reason" required rows={2} maxLength={500} placeholder="z. B. Praxisurlaub, mit dem Kunden vereinbart am …" />
                    <DialogActions>
                      <SubmitButton>Pause eintragen</SubmitButton>
                    </DialogActions>
                  </ActionForm>
                </Dialog>
              ) : undefined
            }
          >
            {contract.pauses.length === 0 ? (
              <p className="text-sm text-ink-mute">Keine Pause vereinbart.</p>
            ) : (
              <ul className="divide-y divide-line border-y border-line">
                {contract.pauses.map((p) => (
                  <li key={p.id} className="py-2.5">
                    <p className="text-base">
                      <span className="num">{formatDay(p.fromDate)}</span> – <span className="num">{formatDay(p.toDate)}</span>
                      {p.toDate < now ? <span className="text-ink-mute"> · vorbei</span> : p.fromDate <= now ? <span className="text-amber"> · läuft</span> : null}
                    </p>
                    <p className="text-sm text-ink-mute [overflow-wrap:anywhere]">{p.reason}</p>
                    {manage && p.toDate >= now && (
                      <ActionButton action={removePauseAction} fields={{ pauseId: p.id }} className="btn btn-quiet btn-sm -ml-2 mt-1" confirm="Pause aufheben? Die Monate werden danach wieder regulär angelegt.">
                        Pause aufheben
                      </ActionButton>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </Section>

          <Section title="Termine aus dem Vertrag">
            {care.reminders.length === 0 ? (
              <p className="text-sm text-ink-mute">{care.running ? "Der Vertrag läuft Monat für Monat weiter – es steht kein Termin an." : "Keine Termine – der Vertrag ist beendet."}</p>
            ) : (
              <ul className="divide-y divide-line border-y border-line">
                {care.reminders.map((r, i) => (
                  <li key={`${r.kind}-${i}`} className="py-2.5">
                    <p className="text-base">
                      <span className="num">{formatDay(r.date)}</span> · <span className={r.due ? "font-medium" : ""}>{r.title}</span>
                    </p>
                    <p className="text-sm text-ink-mute [overflow-wrap:anywhere]">{r.detail}</p>
                  </li>
                ))}
              </ul>
            )}
          </Section>

          {care.endReview && (
            <Section id="schlusspruefung" title="Vor Vertragsende prüfen" description={`Der Vertrag endet am ${formatDay(contract.endDate)}.`}>
              <ul className="divide-y divide-line border-y border-line text-base">
                <li className="py-2.5">
                  <p className="label">Offene Aufgaben</p>
                  {care.endReview.openTasks.length === 0 ? (
                    <p className="mt-0.5">Keine</p>
                  ) : (
                    <ul className="mt-0.5 space-y-0.5">
                      {care.endReview.openTasks.slice(0, 8).map((t) => (
                        <li key={t.id} className="[overflow-wrap:anywhere]">
                          <Link href={`/auftraege/${id}/aufgaben?aufgabe=${t.id}#aufgabe-${t.id}`} className="link">
                            {t.title}
                          </Link>
                          {t.dueDate && <span className="num text-sm text-ink-mute"> · {formatDay(t.dueDate)}</span>}
                        </li>
                      ))}
                      {care.endReview.openTasks.length > 8 && <li className="text-sm text-ink-mute">und {care.endReview.openTasks.length - 8} weitere</li>}
                    </ul>
                  )}
                </li>
                <li className="py-2.5">
                  <p className="label">Guthaben im laufenden Monat</p>
                  <p className="num mt-0.5">{formatDuration(care.endReview.remainingMinutes)}</p>
                </li>
                <li className="py-2.5">
                  <p className="label">Letzte Auswertung</p>
                  <p className="mt-0.5 [overflow-wrap:anywhere]">{care.endReview.lastReport ? `${care.endReview.lastReport.title} · ${REPORT_STATUS[care.endReview.lastReport.status] ?? care.endReview.lastReport.status}` : "Noch kein Bericht"}</p>
                </li>
                <li className="py-2.5">
                  <p className="label">Schlussabrechnung</p>
                  {care.endReview.uninvoiced.length === 0 ? (
                    <p className="mt-0.5">Alles abgerechnet</p>
                  ) : (
                    <>
                      <ul className="mt-0.5 space-y-0.5">
                        {care.endReview.uninvoiced.map((b) => (
                          <li key={b.id} className="flex justify-between gap-3">
                            <span className="min-w-0 [overflow-wrap:anywhere]">{b.title}</span>
                            {finance && <Money cents={b.netCents} />}
                          </li>
                        ))}
                      </ul>
                      {finance && (
                        <Link href={`/auftraege/${id}/finanzen`} className="link mt-1 inline-block text-sm">
                          Finanzen des Auftrags öffnen
                        </Link>
                      )}
                    </>
                  )}
                </li>
              </ul>
            </Section>
          )}
        </aside>
      </div>
    </div>
  );
}
