import type { Metadata } from "next";
import Link from "next/link";
import { ViewSwitch } from "@/components/ui/filter-bar";
import { ActionButton } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { Meter, Money } from "@/components/ui/page";
import { WaitingList } from "@/components/ui/waiting";
import { addDays, formatDayLong, formatDayShort, formatDayWeekday, isoDay, isoWeek, relativeDay } from "@/lib/dates";
import { formatDuration } from "@/lib/money";
import { hrefWith, param, paramOf, type RawParams } from "@/lib/params";
import { hasPermission } from "@/lib/permissions";
import { requireStaff } from "@/lib/session";
import { loadToday, type PlanItem, type PreviewEntry, type TodayDecision } from "@/server/today";
import { completeCommitmentAction, completeTaskAction, remindMaterialAction } from "./actions";

export const metadata: Metadata = { title: "Heute" };

const KIND_LABEL: Record<PlanItem["kind"], string> = { TASK: "Aufgabe", MEETING: "Termin", COMMITMENT: "Zusage", FOLLOW_UP: "Wiedervorlage", MILESTONE: "Meilenstein", STEP: "Nächster Schritt" };
const PREVIEW_LABEL: Record<PreviewEntry["kind"], string> = { START: "Start", MILESTONE: "Meilenstein", RENEWAL: "Verlängerung", CONTRACT_END: "Vertragsende", INVOICING: "Abrechnung", PAYMENT: "Zahlung" };
const SHOWN_DECISIONS = 5;

export default async function TodayPage({ searchParams }: { searchParams: Promise<RawParams> }) {
  const user = await requireStaff();
  const params = await searchParams;
  const data = await loadToday(user, { scope: paramOf(params, "sicht", ["ich", "team"] as const, "ich"), days: Number(param(params, "tage")) || 7 });
  const { today } = data;
  const allDecisions = param(params, "entscheidungen") === "alle";
  const [first, ...more] = data.decisions;
  const further = allDecisions ? more : more.slice(0, SHOWN_DECISIONS - 1);
  const canRemind = hasPermission(user, "orders.manage") || hasPermission(user, "tasks.manage");
  const highlighted = param(params, "aufgabe");
  const showAmounts = data.preview.some((p) => p.amountCents !== null);

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
        <h1 className="label">
          <span className="text-ink">Heute</span> · {formatDayLong(today)} · KW {isoWeek(today)}
        </h1>
        {data.canTeam && (
          <ViewSwitch
            label="Sicht"
            items={[
              { href: hrefWith("/heute", params, { sicht: null }), label: "Meine Arbeit", icon: "user", active: data.scope === "ich" },
              { href: hrefWith("/heute", params, { sicht: "team" }), label: "Team", icon: "users", active: data.scope === "team" },
            ]}
          />
        )}
      </div>

      {/* Die nächste Entscheidung */}
      <section aria-labelledby="naechste-entscheidung" className="border-b border-line-strong pb-7 pt-6">
        <h2 id="naechste-entscheidung" className="label text-cobalt-deep">
          Als Nächstes entscheiden
        </h2>
        {first ? (
          <>
            <p className="statement mt-2 max-w-[54rem] text-3xl [overflow-wrap:anywhere] [text-wrap:balance] lg:text-[2.5rem] lg:leading-[1.12]">{first.sentence}</p>
            <DecisionMeta decision={first} className="mt-3 text-base" />
            <div className="mt-4 flex flex-wrap items-center gap-2">
              <Link href={first.href} className="btn btn-primary">
                {first.action} <Icon name="arrow-right" size={14} />
              </Link>
              {first.remindOrderId && canRemind && (
                <ActionButton action={remindMaterialAction} fields={{ orderId: first.remindOrderId }} className="btn btn-secondary">
                  An offene Punkte erinnern
                </ActionButton>
              )}
            </div>
          </>
        ) : (
          <>
            <p className="statement mt-2 text-3xl lg:text-[2.5rem]">Nichts wartet auf Ihre Entscheidung.</p>
            <p className="mt-2 text-base text-ink-mute">Der Plan zeigt, was heute und in den nächsten Tagen ansteht.</p>
          </>
        )}

        {further.length > 0 && (
          <ol className="mt-7 border-t border-line" start={2}>
            {further.map((decision, index) => (
              <li key={decision.key} className="grid grid-cols-[1.5rem_minmax(0,1fr)] gap-x-3 gap-y-1 border-b border-line py-2.5 sm:grid-cols-[1.5rem_minmax(0,1fr)_auto] sm:items-baseline">
                <span className="num text-sm text-ink-faint">{index + 2}</span>
                <div className="min-w-0">
                  <p className="text-base font-medium text-ink [overflow-wrap:anywhere]">{decision.sentence}</p>
                  <DecisionMeta decision={decision} className="text-sm" />
                </div>
                <Link href={decision.href} className="link col-start-2 inline-flex items-center gap-1 justify-self-start whitespace-nowrap text-sm sm:col-start-auto sm:justify-self-end">
                  {decision.action} <Icon name="arrow-right" size={12} />
                </Link>
              </li>
            ))}
          </ol>
        )}
        {!allDecisions && more.length > further.length && (
          <p className="mt-3 text-sm">
            <Link href={hrefWith("/heute", params, { entscheidungen: "alle" })} className="link">
              {more.length - further.length} weitere Entscheidungen anzeigen
            </Link>
          </p>
        )}
      </section>

      <div className="mt-8 grid gap-x-14 gap-y-12 lg:grid-cols-[minmax(0,7fr)_minmax(0,5fr)]">
        {/* Plan */}
        <section aria-labelledby="plan">
          <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-2 border-b border-line-strong pb-2">
            <h2 id="plan" className="text-lg font-semibold">
              Plan
            </h2>
            <nav aria-label="Zeitraum des Plans" className="flex gap-4 text-sm">
              {[7, 14, 30].map((n) => (
                <Link
                  key={n}
                  href={hrefWith("/heute", params, { tage: n === 7 ? null : n })}
                  aria-current={data.days === n ? "true" : undefined}
                  className={data.days === n ? "font-semibold text-ink underline decoration-cobalt decoration-2 underline-offset-[6px]" : "text-ink-mute hover:text-ink"}
                >
                  {n} Tage
                </Link>
              ))}
            </nav>
          </div>

          {data.overdue.length > 0 && (
            <div>
              <h3 className="flex items-baseline gap-2 border-b border-line pb-1.5 pt-5">
                <span className="text-md font-semibold text-red">Überfällig</span>
                <span className="num text-sm text-ink-mute">{data.overdue.length}</span>
              </h3>
              <ul>
                {data.overdue.map((item) => (
                  <PlanRow key={item.key} item={item} today={today} highlighted={highlighted} />
                ))}
              </ul>
            </div>
          )}

          {data.plan.map((group) => {
            const isToday = isoDay(group.day) === isoDay(today);
            const isTomorrow = isoDay(group.day) === isoDay(addDays(today, 1));
            return (
              <div key={isoDay(group.day)}>
                <h3 className="flex items-baseline gap-2 border-b border-line pb-1.5 pt-5">
                  <span className="text-md font-semibold">{isToday ? "Heute" : isTomorrow ? "Morgen" : formatDayWeekday(group.day)}</span>
                  {(isToday || isTomorrow) && <span className="num text-sm text-ink-mute">{formatDayWeekday(group.day)}</span>}
                </h3>
                {group.items.length === 0 ? (
                  <p className="py-3 text-sm text-ink-mute">Für heute steht nichts im Plan.</p>
                ) : (
                  <ul>
                    {group.items.map((item) => (
                      <PlanRow key={item.key} item={item} today={today} highlighted={highlighted} />
                    ))}
                  </ul>
                )}
              </div>
            );
          })}
        </section>

        <div className="space-y-11">
          {/* Wer wartet auf wen */}
          <section aria-labelledby="warten">
            <h2 id="warten" className="mb-3 text-lg font-semibold">
              Wer wartet auf wen?
            </h2>
            <WaitingList items={data.waiting} today={today} stacked empty={data.scope === "ich" ? "In Ihren Aufträgen wartet niemand – nichts ist blockiert." : undefined} />
          </section>

          {/* Gefährdete Meilensteine */}
          <section aria-labelledby="gefaehrdet">
            <h2 id="gefaehrdet" className="border-b border-line-strong pb-2 text-lg font-semibold">
              Gefährdete Meilensteine
            </h2>
            {data.risks.length === 0 ? (
              <p className="pt-3 text-sm text-ink-mute">Kein Meilenstein der nächsten 45 Tage ist gefährdet.</p>
            ) : (
              <ul>
                {data.risks.map((risk) => {
                  const late = !!risk.date && risk.date < today;
                  const shift = risk.date && risk.baselineDate ? Math.round((risk.date.getTime() - risk.baselineDate.getTime()) / 86400000) : 0;
                  return (
                    <li key={risk.id} className="border-b border-line py-3">
                      <p className="flex items-baseline justify-between gap-4">
                        <span className="min-w-0 font-semibold [overflow-wrap:anywhere]">{risk.title}</span>
                        <span className={`num flex-none whitespace-nowrap text-sm ${late ? "font-medium text-red" : "text-ink-soft"}`}>
                          {formatDayShort(risk.date)} · {relativeDay(risk.date, today)}
                        </span>
                      </p>
                      <p className="text-sm text-ink-mute [overflow-wrap:anywhere]">
                        <Link href={risk.order.href} className="underline decoration-line-strong underline-offset-2 hover:text-ink">
                          {risk.order.label}
                        </Link>
                        {shift > 0 && ` · ${shift} Tage später als zugesagt`}
                      </p>
                      <ul className="mt-2 space-y-1.5">
                        {risk.causes.map((cause) => (
                          <li key={cause.href} className="flex items-baseline gap-2 text-sm">
                            <span className={`mt-[0.4em] inline-block h-[6px] w-[6px] flex-none ${cause.waitingOn === "AGENCY" ? "bg-cobalt" : "bg-amber-mark"}`} aria-hidden="true" />
                            <span className="min-w-0 [overflow-wrap:anywhere]">
                              <Link href={cause.href} className="link">
                                {cause.sentence}
                              </Link>{" "}
                              <span className="num whitespace-nowrap text-ink-mute">{relativeDay(cause.since, today, "since")}</span>
                            </span>
                          </li>
                        ))}
                        {risk.overdueTasks > 0 && (
                          <li className="flex items-baseline gap-2 text-sm">
                            <span className="mt-[0.4em] inline-block h-[6px] w-[6px] flex-none bg-red" aria-hidden="true" />
                            <Link href={`${risk.order.href}/aufgaben`} className="link">
                              {risk.overdueTasks === 1 ? "Eine Aufgabe ist überfällig." : `${risk.overdueTasks} Aufgaben sind überfällig.`}
                            </Link>
                          </li>
                        )}
                        {risk.causes.length === 0 && risk.overdueTasks === 0 && <li className="text-sm text-ink-mute">Der Termin ist überschritten und der Meilenstein noch nicht abgeschlossen.</li>}
                      </ul>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          {/* 30-Tage-Vorschau */}
          <section aria-labelledby="vorschau">
            <h2 id="vorschau" className="border-b border-line-strong pb-2 text-lg font-semibold">
              Nächste 30 Tage
            </h2>
            {data.preview.length === 0 ? (
              <p className="pt-3 text-sm text-ink-mute">In den nächsten 30 Tagen stehen keine Starts, Meilensteine, Verlängerungen oder Abrechnungen an.</p>
            ) : (
              <ul>
                {data.preview.map((entry) => (
                  <li key={entry.key} className={`grid gap-x-3 border-b border-line py-2 text-sm ${showAmounts ? "grid-cols-[4.25rem_minmax(0,1fr)_auto]" : "grid-cols-[4.25rem_minmax(0,1fr)]"}`}>
                    <span className="num text-ink-soft">{formatDayWeekday(entry.day)}</span>
                    <Link href={entry.href} className="min-w-0 hover:underline">
                      <span className="label mr-1.5">{PREVIEW_LABEL[entry.kind]}</span>
                      <span className="text-ink [overflow-wrap:anywhere]">{entry.title}</span>
                      {entry.context && <span className="block text-xs text-ink-mute [overflow-wrap:anywhere]">{entry.context}</span>}
                    </Link>
                    {showAmounts && <Money cents={entry.amountCents} fallback="" className="whitespace-nowrap text-right" />}
                  </li>
                ))}
              </ul>
            )}

            {data.capacity && (
              <div className="mt-6">
                <div className="flex items-baseline justify-between gap-3">
                  <h3 className="label">{data.scope === "team" ? "Auslastung des Teams" : "Meine Auslastung"}</h3>
                  <Link href="/kalender/auslastung" className="link text-xs">
                    {data.scope === "team" ? "Je Person ansehen" : "Wochen ansehen"}
                  </Link>
                </div>
                <ul className="mt-1.5">
                  {data.capacity.map((week) => {
                    const pct = week.availableMinutes > 0 ? Math.round((week.plannedMinutes / week.availableMinutes) * 100) : null;
                    return (
                      <li key={week.week} className="grid grid-cols-[3.25rem_minmax(0,1fr)] items-center gap-x-3 gap-y-0.5 border-b border-line py-2 text-sm sm:grid-cols-[3.25rem_minmax(0,1fr)_auto]">
                        <span className="num text-ink-soft">KW {week.week}</span>
                        <Meter value={week.plannedMinutes} max={week.availableMinutes} tone={pct !== null && pct > 85 ? "warn" : "info"} label={`Auslastung in Kalenderwoche ${week.week}`} />
                        <span className="num col-start-2 whitespace-nowrap text-ink-soft sm:col-start-auto">
                          {week.availableMinutes > 0 ? `${formatDuration(week.plannedMinutes).replace(" Std.", "")} von ${formatDuration(week.availableMinutes)}` : "nicht im Dienst"}
                        </span>
                        {(week.overbooked.length > 0 || week.unestimated > 0) && (
                          <span className="col-span-full text-xs text-ink-mute sm:col-start-2">
                            {week.overbooked.length > 0 && <span className="text-red">Überbucht: {week.overbooked.join(", ")}. </span>}
                            {week.unestimated > 0 && `${week.unestimated} fällige ${week.unestimated === 1 ? "Aufgabe" : "Aufgaben"} ohne Schätzung.`}
                          </span>
                        )}
                      </li>
                    );
                  })}
                </ul>
                <p className="mt-1.5 text-xs text-ink-mute">Geschätzter Aufwand der fälligen Aufgaben plus reservierte Zeit, gemessen an der Arbeitszeit ohne Abwesenheiten und Feiertage. Überfälliges zählt in die laufende Woche.</p>
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}

function DecisionMeta({ decision, className }: { decision: TodayDecision; className?: string }) {
  if (!decision.context && !decision.detail) return null;
  return (
    <p className={`text-ink-mute [overflow-wrap:anywhere] ${className ?? ""}`}>
      {decision.context && (
        <Link href={decision.context.href} className="text-ink-soft underline decoration-line-strong underline-offset-2 hover:text-ink">
          {decision.context.label}
        </Link>
      )}
      {decision.context && decision.detail && " · "}
      {decision.detail}
    </p>
  );
}

function PlanRow({ item, today, highlighted }: { item: PlanItem; today: Date; highlighted?: string }) {
  const isHighlighted = !!item.taskId && item.taskId === highlighted;
  return (
    <li id={item.taskId ? `aufgabe-${item.taskId}` : undefined} className={`grid grid-cols-[2.75rem_minmax(0,1fr)] gap-x-3 border-b border-line py-2.5 ${isHighlighted ? "bg-cobalt-wash" : ""}`}>
      <div className="flex items-start pt-px">
        {item.kind === "MEETING" ? (
          <span className="num pt-0.5 text-sm font-semibold text-ink">{item.time}</span>
        ) : item.taskId ? (
          <ActionButton action={completeTaskAction} fields={{ taskId: item.taskId }} className="btn btn-secondary btn-icon btn-sm" ariaLabel={`Erledigt: ${item.title}`} title="Als erledigt abhaken">
            <Icon name="check" size={14} />
          </ActionButton>
        ) : item.commitmentId ? (
          <ActionButton action={completeCommitmentAction} fields={{ activityId: item.commitmentId }} className="btn btn-secondary btn-icon btn-sm" ariaLabel={`Zusage eingelöst: ${item.title}`} title="Zusage als eingelöst abhaken">
            <Icon name="check" size={14} />
          </ActionButton>
        ) : (
          <Icon name={item.kind === "MILESTONE" ? "flag" : item.kind === "FOLLOW_UP" ? "phone" : "arrow-right"} size={15} className="ml-1.5 mt-1 text-ink-faint" />
        )}
      </div>
      <div className="min-w-0">
        <p className="flex items-baseline justify-between gap-4">
          <Link href={item.href} className="min-w-0 text-base font-medium text-ink hover:underline [overflow-wrap:anywhere]">
            {item.title}
          </Link>
          {item.overdue && <span className="num hidden flex-none whitespace-nowrap text-sm font-medium text-red sm:inline">{relativeDay(item.day, today)}</span>}
        </p>
        <p className="mt-0.5 text-sm text-ink-mute [overflow-wrap:anywhere]">
          {item.overdue && <span className="num mr-1.5 font-medium text-red sm:hidden">{relativeDay(item.day, today)} ·</span>}
          <span className="label mr-1.5">{KIND_LABEL[item.kind]}</span>
          {item.context && (
            <Link href={item.context.href} className="underline decoration-line-strong underline-offset-2 hover:text-ink">
              {item.context.label}
            </Link>
          )}
          {[item.person, item.note].filter(Boolean).map((part) => (
            <span key={part}> · {part}</span>
          ))}
        </p>
        {item.waitsFor && (
          <p className="mt-0.5 text-sm text-amber [overflow-wrap:anywhere]">
            <Icon name="pause" size={12} className="mr-1 inline align-[-1px]" />
            Wartet: {item.waitsFor}
          </p>
        )}
      </div>
    </li>
  );
}
