import type { Metadata } from "next";
import Link from "next/link";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionButton, ActionForm, Field, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { EmptyState, Money, Section, State } from "@/components/ui/page";
import { TEST_STATUS } from "@/lib/creative-pipeline";
import { addDays, daysBetween, formatDayShort, formatPeriod, isoDay } from "@/lib/dates";
import { CREATIVE_STAGE } from "@/lib/labels";
import { formatMoneyPlain } from "@/lib/money";
import type { AdTestView, CreativeView } from "@/server/creatives";
import { cancelTestAction, decideTestAction, saveTestAction, startTestAction } from "../actions";
import { loadMetaAds, loadTests } from "../data";
import { MotifMedia } from "../parts";

export const metadata: Metadata = { title: "Testkalender" };

// Testkalender: je Test eine Hypothese, die Varianten, Laufzeit, Budget, Erfolgskriterium und am
// Ende die Entscheidung. Die Zeitleiste zeigt, welche Tests gleichzeitig laufen. „Start vermerken“
// hält fest, was im Werbekonto eingerichtet wurde – geschaltet wird hier nichts.

function TestFields({ test, creatives }: { test?: AdTestView; creatives: CreativeView[] }) {
  const chosen = new Set(test?.creativeIds);
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <Field label="Name des Tests" name="name" defaultValue={test?.name} required maxLength={160} className="sm:col-span-2" data-autofocus />
      <TextArea label="Hypothese" name="hypothesis" defaultValue={test?.hypothesis} rows={2} maxLength={2000} className="sm:col-span-2" hint="Was erwarten wir und warum? Zum Beispiel: Der Preis im Hook senkt die Kosten je Kauf." />
      <fieldset className="sm:col-span-2">
        <legend className="mb-1 text-sm font-medium text-ink-soft">Varianten (mindestens zwei)</legend>
        <ul className="divide-y divide-line border-y border-line">
          {creatives.map((c) => (
            <li key={c.id}>
              <label className="flex items-center gap-2.5 py-1.5 text-base">
                <input type="checkbox" className="check" name="creativeIds[]" value={c.id} defaultChecked={chosen.has(c.id)} />
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                  <span className="num text-ink-mute">{c.code}</span> {c.title}
                </span>
                <span className={`flex-none text-sm ${c.ready ? "text-ink-mute" : "text-amber"}`}>{c.rightsExpired ? "Rechte abgelaufen" : (CREATIVE_STAGE[c.stage]?.label ?? c.stage)}</span>
              </label>
            </li>
          ))}
        </ul>
      </fieldset>
      <Field label="Beginn" name="startDate" type="date" defaultValue={isoDay(test?.startDate)} />
      <Field label="Ende" name="endDate" type="date" defaultValue={isoDay(test?.endDate)} />
      <Field label="Testbudget in €" name="budget" inputMode="decimal" defaultValue={formatMoneyPlain(test?.budgetCents)} hint="Teil des Werbebudgets des Kunden, kein Honorar." />
      <TextArea label="Erfolgskriterium" name="criterion" defaultValue={test?.criterion} rows={2} maxLength={1000} hint="Woran wird entschieden? Zum Beispiel: niedrigere Kosten je Kauf bei mindestens 20 Käufen." />
    </div>
  );
}

export default async function TestsPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { order, today, creatives, rights } = await loadMetaAds(id);
  const tests = await loadTests(id);
  const here = `/auftraege/${order.id}/meta-ads`;
  const selectable = creatives.filter((c) => c.stage !== "ARCHIVED");
  const byId = new Map(creatives.map((c) => [c.id, c]));

  // Gemeinsame Zeitachse aller Tests mit Laufzeit.
  const dated = tests.filter((t) => t.startDate && t.endDate && t.status !== "CANCELLED");
  const axisFrom = dated.length ? new Date(Math.min(today.getTime(), ...dated.map((t) => t.startDate!.getTime()))) : today;
  const axisTo = dated.length ? new Date(Math.max(addDays(today, 1).getTime(), ...dated.map((t) => t.endDate!.getTime()))) : today;
  const span = Math.max(1, daysBetween(axisFrom, axisTo) + 1);
  const pct = (days: number) => `${Math.min(100, Math.max(0, (days / span) * 100))}%`;

  const create =
    rights.work && selectable.length >= 2 ? (
      <Dialog trigger={<><Icon name="plus" size={13} /> Test planen</>} triggerClassName="btn btn-primary" title="Test planen" description="Ein Test vergleicht mindestens zwei Varianten über eine feste Laufzeit." wide>
        <ActionForm action={saveTestAction}>
          <input type="hidden" name="orderId" value={order.id} />
          <TestFields creatives={selectable} />
          <DialogActions>
            <SubmitButton pendingLabel="Plant …">Test planen</SubmitButton>
          </DialogActions>
        </ActionForm>
      </Dialog>
    ) : undefined;

  return (
    <Section title="Testkalender" description="Hypothese, Varianten, Laufzeit, Budget und Erfolgskriterium – und am Ende die Entscheidung." actions={tests.length > 0 ? create : undefined}>
      {tests.length === 0 ? (
        <EmptyState icon="target" title="Noch kein Test geplant" action={create}>
          {selectable.length >= 2 ? "Planen Sie den ersten Test: zwei Varianten, eine Hypothese, ein Kriterium, an dem Sie entscheiden." : "Ein Test vergleicht mindestens zwei Motive. Legen Sie zuerst ein weiteres Motiv an."}
        </EmptyState>
      ) : (
        <>
          {dated.length > 0 && (
            <div className="mb-1 hidden items-baseline justify-between text-xs text-ink-mute sm:flex sm:pl-[calc(50%+1.5rem)]" aria-hidden="true">
              <span className="num">{formatDayShort(axisFrom)}</span>
              <span className="num">{formatDayShort(axisTo)}</span>
            </div>
          )}
          <ul className="border-b border-line">
            {tests.map((t) => {
              const status = TEST_STATUS[t.status];
              const open = t.status === "PLANNED" || t.status === "RUNNING";
              const hasBar = !!t.startDate && !!t.endDate && t.status !== "CANCELLED";
              return (
                <li key={t.id} id={`test-${t.id}`} className={`scroll-mt-24 border-t border-line py-5 ${t.status === "CANCELLED" ? "text-ink-mute" : ""}`}>
                  <div className="grid gap-x-12 gap-y-3 sm:grid-cols-2">
                    <div className="min-w-0">
                      <h3 className="text-md font-semibold [overflow-wrap:anywhere]">{t.name}</h3>
                      <p className="text-sm">
                        <State tone={t.awaitingDecision ? "warn" : status.tone}>{t.awaitingDecision ? "Laufzeit vorbei – Entscheidung steht aus" : t.status === "RUNNING" ? "Läuft (vermerkt)" : status.label}</State>
                      </p>
                    </div>
                    <div className="min-w-0">
                      <p className="text-base">
                        <span className="num">{formatPeriod(t.startDate, t.endDate)}</span>
                        {t.startDate && t.endDate ? <span className="text-ink-mute"> · {daysBetween(t.startDate, t.endDate) + 1} Tage</span> : <span className="text-ink-mute"> Laufzeit offen</span>}
                        <span className="text-ink-mute"> · Budget </span>
                        <Money cents={t.budgetCents} />
                      </p>
                      {hasBar && (
                        <div className="relative mt-2 h-2 rounded-xs bg-well" role="img" aria-label={`Laufzeit ${formatPeriod(t.startDate, t.endDate)}`}>
                          <div className={`absolute inset-y-0 rounded-xs ${t.status === "RUNNING" ? "bg-cobalt" : t.status === "DECIDED" ? "bg-ink-faint" : "border border-cobalt bg-cobalt-wash"}`} style={{ left: pct(daysBetween(axisFrom, t.startDate!)), width: pct(daysBetween(t.startDate!, t.endDate!) + 1) }} />
                          <div className="absolute inset-y-[-3px] w-px bg-ink" style={{ left: pct(daysBetween(axisFrom, today) + 0.5) }} title="heute" />
                        </div>
                      )}
                    </div>
                  </div>

                  {t.clashes.length > 0 && <p className="mt-2 text-sm text-amber">Überschneidet sich mit {t.clashes.map((n) => `„${n}“`).join(", ")}: Dieselbe Variante läuft gleichzeitig in zwei Tests – die Ergebnisse lassen sich dann nicht trennen.</p>}

                  <dl className="mt-3 grid gap-x-12 gap-y-3 sm:grid-cols-2">
                    <div className="min-w-0">
                      <dt className="label">Hypothese</dt>
                      <dd className="mt-0.5 whitespace-pre-line text-base [overflow-wrap:anywhere]">{t.hypothesis || <span className="text-ink-faint">–</span>}</dd>
                      <dt className="label mt-3">Erfolgskriterium</dt>
                      <dd className="mt-0.5 whitespace-pre-line text-base [overflow-wrap:anywhere]">{t.criterion || <span className="text-ink-faint">–</span>}</dd>
                    </div>
                    <div className="min-w-0">
                      <dt className="label">Varianten</dt>
                      <dd className="mt-1.5">
                        <ul className="flex flex-wrap gap-3">
                          {t.variants.map((v) => {
                            const c = byId.get(v.id);
                            return (
                              <li key={v.id} className="w-24 min-w-0">
                                <Link href={`${here}/motive/${v.id}`} className="block" aria-label={`Motiv ${v.code} öffnen`}>
                                  <MotifMedia file={c?.cover ?? null} empty="–" plain />
                                </Link>
                                <p className="mt-1 text-xs leading-tight [overflow-wrap:anywhere]">
                                  <span className="num text-ink-mute">{v.code}</span> {v.title}
                                </p>
                                {c && open && !c.ready && <p className="text-xs text-amber">{c.rightsExpired ? "Rechte abgelaufen" : (CREATIVE_STAGE[c.stage]?.label ?? c.stage)}</p>}
                              </li>
                            );
                          })}
                        </ul>
                      </dd>
                    </div>
                    {t.decision && (
                      <div className="min-w-0 sm:col-span-2">
                        <dt className="label">Entscheidung</dt>
                        <dd className="mt-0.5 whitespace-pre-line border-l-2 border-green pl-3 text-base [overflow-wrap:anywhere]">{t.decision}</dd>
                      </div>
                    )}
                  </dl>

                  {rights.work && open && (
                    <div className="mt-3 flex flex-wrap items-center gap-1.5">
                      {t.status === "PLANNED" && rights.release && (
                        <ActionButton action={startTestAction} fields={{ orderId: order.id, testId: t.id }} className="btn btn-secondary btn-sm" title="Hält fest, dass der Test im Werbekonto eingerichtet ist. Hier wird nichts geschaltet.">
                          Start vermerken
                        </ActionButton>
                      )}
                      {t.status === "RUNNING" && rights.release && (
                        <Dialog trigger="Entscheidung festhalten" triggerClassName={t.awaitingDecision ? "btn btn-primary btn-sm" : "btn btn-secondary btn-sm"} title={`Entscheidung: ${t.name}`} description={t.criterion ? `Erfolgskriterium: ${t.criterion}` : undefined}>
                          <ActionForm action={decideTestAction} className="space-y-4">
                            <input type="hidden" name="orderId" value={order.id} />
                            <input type="hidden" name="testId" value={t.id} />
                            <TextArea label="Was wurde entschieden und warum?" name="decision" rows={4} maxLength={2000} required data-autofocus hint="Steht danach unter den Entscheidungen im Verlauf des Auftrags." />
                            <DialogActions>
                              <SubmitButton pendingLabel="Speichert …">Entscheidung festhalten</SubmitButton>
                            </DialogActions>
                          </ActionForm>
                        </Dialog>
                      )}
                      <Dialog trigger={<><Icon name="edit" size={13} /> Bearbeiten</>} triggerClassName="btn btn-quiet btn-sm" title={`Test bearbeiten: ${t.name}`} wide>
                        <ActionForm action={saveTestAction}>
                          <input type="hidden" name="orderId" value={order.id} />
                          <input type="hidden" name="testId" value={t.id} />
                          <TestFields test={t} creatives={selectable} />
                          <DialogActions>
                            <SubmitButton pendingLabel="Speichert …">Test speichern</SubmitButton>
                          </DialogActions>
                        </ActionForm>
                      </Dialog>
                      <ActionButton action={cancelTestAction} fields={{ orderId: order.id, testId: t.id }} className="btn btn-quiet btn-sm" confirm={`Test „${t.name}“ absagen?`}>
                        Absagen
                      </ActionButton>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}
    </Section>
  );
}
