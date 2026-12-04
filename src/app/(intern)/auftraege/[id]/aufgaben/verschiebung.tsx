import Link from "next/link";
import { Icon } from "@/components/ui/icons";
import { EmptyState, Explain, Meter, Money, Section } from "@/components/ui/page";
import { Avatar } from "@/components/ui/person";
import { addDays, formatDay, formatDayShort, formatDayWeekday, isoDay } from "@/lib/dates";
import { plural } from "@/lib/format";
import { hm, shiftWords } from "./anzeige";
import { ShiftApplyForm, ShiftControls } from "./bausteine";
import type { ShiftState } from "./data";

// Terminverschiebung als Vorschau: Die Seite rechnet die Folgen aus und zeigt sie – geändert wird
// erst mit „Verschiebung übernehmen“.

/** Spalten der Aufgabenliste, sobald die Fläche breit genug ist: Aufgabe, zuständig, bisher, neu. */
const TASK_COLUMNS = "@xl:grid-cols-[minmax(0,1fr)_11rem_6.5rem_6.5rem]";

interface Props {
  shift: ShiftState;
  orderId: string;
  today: Date;
  backHref: string;
  /** `orders.manage`: darf Meilensteine, Zieltermin und geplante Abrechnung bewegen. */
  canLead: boolean;
  /** `capacity.view` */
  seeCapacity: boolean;
  /** `finance.view` */
  seeFinance: boolean;
  leadName: string | null;
  taskHref: (taskId: string) => string;
}

export function ShiftView({ shift, orderId, today, backHref, canLead, seeCapacity, seeFinance, leadName, taskHref }: Props) {
  const back = (
    <Link href={backHref} className="link inline-flex items-center gap-1 text-sm">
      <Icon name="arrow-left" size={12} /> Zurück zu den Aufgaben
    </Link>
  );
  if (shift.state === "gone") {
    return (
      <div className="max-w-2xl">
        {back}
        <div className="mt-4">
          <EmptyState icon="calendar" title="Hier lässt sich nichts verschieben" action={<Link href={backHref} className="btn btn-secondary">Zu den Aufgaben</Link>}>
            {shift.message}
          </EmptyState>
        </div>
      </div>
    );
  }

  const { subject } = shift;
  const kind = subject.kind === "MILESTONE" ? "Meilenstein" : "Aufgabe";
  const preview = shift.state === "preview" ? shift.preview : null;
  const movesPlan = !!preview && (preview.milestones.length > 0 || !!preview.targetDate || preview.billables.length > 0);
  const blockedByRight = (subject.kind === "MILESTONE" || movesPlan) && !canLead;

  return (
    <div>
      {back}
      <header className="mt-4 max-w-4xl">
        <p className="label">Termin verschieben · {kind}</p>
        <h2 className="mt-1 text-xl [overflow-wrap:anywhere]">{subject.title}</h2>
        {shift.state === "preview" ? (
          <p className="statement mt-3 text-3xl sm:text-4xl">
            <span className="num text-ink-mute">{formatDay(subject.date)}</span> <span aria-hidden="true">→</span>
            <span className="sr-only"> wird zu </span> <span className="num">{formatDay(shift.newDate)}</span>
          </p>
        ) : (
          <p className="statement mt-3 text-3xl text-ink-mute sm:text-4xl">
            <span className="num">{formatDay(subject.date)}</span>
          </p>
        )}
        <p className="mt-1.5 text-base text-ink-mute">
          {shift.state === "preview"
            ? `${shiftWords(shift.days)} (${formatDayWeekday(shift.newDate)}). Wochenenden und Feiertage zählen nicht mit.`
            : "Wählen Sie den neuen Termin. Die Folgen für Aufgaben, Personen, Kundentermine und Abrechnung erscheinen darunter – bevor sich etwas ändert."}
        </p>
      </header>

      <div className="mt-5 border-y border-line py-4">
        <ShiftControls days={shift.state === "preview" ? shift.days : null} date={shift.state === "preview" ? isoDay(shift.newDate) : isoDay(subject.date)} />
        {shift.state === "input" && shift.message && (
          <p className="mt-3 text-sm font-medium text-red" role="alert">
            {shift.message}
          </p>
        )}
      </div>

      {preview && shift.state === "preview" && (
        <>
          <p className="notice notice-info mt-5 max-w-4xl">
            <Icon name="info" className="mt-0.5 flex-none" />
            <span>
              <strong className="font-semibold text-ink">Vorschau – noch ist nichts geändert.</strong> Erst „Verschiebung übernehmen“ ändert Termine, benachrichtigt die betroffenen Personen und schreibt in den Verlauf.
            </span>
          </p>

          <div className="mt-7 grid gap-x-10 gap-y-9 xl:grid-cols-[minmax(0,1fr)_25rem] xl:grid-rows-[auto_1fr]">
            <div className="min-w-0 space-y-9 xl:col-start-1 xl:row-start-1">
              <Section title={`Aufgaben, die sich mitbewegen (${preview.tasks.length})`} description={subject.kind === "TASK" ? "Die Aufgabe selbst und alles, was – auch mittelbar – von ihr abhängt." : "Offene Aufgaben der verschobenen Meilensteine und alles, was von ihnen abhängt."}>
                {preview.tasks.length === 0 ? (
                  <p className="border-y border-line py-2.5 text-sm text-ink-mute">Keine offene Aufgabe mit Frist ist betroffen.</p>
                ) : (
                  <div className="@container">
                    <div className={`hidden gap-x-4 border-b border-line-strong pb-1.5 @xl:grid ${TASK_COLUMNS}`} aria-hidden="true">
                      <span className="label">Aufgabe</span>
                      <span className="label">Zuständig</span>
                      <span className="label text-right">Bisher</span>
                      <span className="label text-right">Neu</span>
                    </div>
                    <ul className="border-t border-line @xl:border-t-0" aria-label="Aufgaben mit neuem Termin">
                      {preview.tasks.map((t) => (
                        <li key={t.id} className={`grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-4 gap-y-0.5 border-b border-line py-2.5 ${TASK_COLUMNS}`}>
                          <div className="min-w-0">
                            <Link href={taskHref(t.id)} className="font-medium text-ink [overflow-wrap:anywhere] hover:underline">
                              {t.title}
                            </Link>
                            {t.to && t.to < today && <span className="block text-xs font-medium text-red">läge in der Vergangenheit</span>}
                          </div>
                          <span className="col-start-1 row-start-2 min-w-0 text-sm text-ink-soft @xl:col-start-auto @xl:row-start-auto @xl:text-base">
                            {t.assignee ? (
                              <span className="inline-flex max-w-full items-center gap-1.5">
                                <Avatar name={t.assignee} size={18} />
                                <span className="truncate">{t.assignee}</span>
                              </span>
                            ) : (
                              <span className="text-ink-mute">niemand zuständig</span>
                            )}
                          </span>
                          <span className="num col-start-2 row-start-1 whitespace-nowrap text-sm @xl:contents">
                            <time dateTime={isoDay(t.from)} className="text-ink-mute @xl:text-right @xl:text-base">
                              {formatDay(t.from)}
                            </time>
                            <span aria-hidden="true" className="@xl:hidden">
                              {" → "}
                            </span>
                            <span className="sr-only"> wird zu </span>
                            <time dateTime={isoDay(t.to)} className="font-semibold text-ink @xl:text-right @xl:text-base">
                              {formatDay(t.to)}
                            </time>
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </Section>

              <Section title={`Meilensteine und Zieltermin (${preview.milestones.length + (preview.targetDate ? 1 : 0)})`}>
                {preview.milestones.length === 0 && !preview.targetDate ? (
                  <p className="border-y border-line py-2.5 text-sm text-ink-mute">Kein Meilenstein rückt mit – die Aufgaben bleiben vor ihren Meilensteinen. Der Zieltermin bleibt.</p>
                ) : (
                  <ul className="border-y border-line">
                    {preview.milestones.map((m) => (
                      <li key={m.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-4 gap-y-0.5 border-b border-line py-2.5 last:border-b-0">
                        <div className="min-w-0">
                          <p className="font-medium text-ink [overflow-wrap:anywhere]">{m.title}</p>
                          <p className={`text-xs ${m.customerVisible ? "text-amber" : "text-ink-mute"}`}>{m.customerVisible ? "Der Kunde sieht diesen Termin im Portal." : "Interner Termin."}</p>
                        </div>
                        <Change from={m.from} to={m.to} />
                      </li>
                    ))}
                    {preview.targetDate && (
                      <li className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-4 border-b border-line py-2.5 last:border-b-0">
                        <div className="min-w-0">
                          <p className="font-medium text-ink">Zieltermin des Auftrags</p>
                          <p className="text-xs text-ink-mute">Steht im Kopf der Auftragsakte.</p>
                        </div>
                        <Change from={preview.targetDate.from} to={preview.targetDate.to} />
                      </li>
                    )}
                  </ul>
                )}
              </Section>
            </div>

            <aside className="min-w-0 space-y-9 xl:col-start-2 xl:row-span-2 xl:row-start-1 xl:border-l xl:border-line xl:pl-8">
              {seeCapacity && (
                <Section title="Personen" description="Auslastung in den Wochen, die sich ändern – über alle Aufträge.">
                  {preview.people.length === 0 ? (
                    <p className="border-y border-line py-2.5 text-sm text-ink-mute">Keine der betroffenen Aufgaben ist einer Person zugewiesen.</p>
                  ) : (
                    <ul className="border-y border-line">
                      {preview.people.map((person) => (
                        <li key={person.userId} className="border-b border-line py-2.5 last:border-b-0">
                          <p className="flex items-center gap-2 font-medium text-ink">
                            <Avatar name={person.name} size={20} /> {person.name}
                          </p>
                          <ul className="mt-1.5 space-y-2">
                            {person.weeks.map((week) => {
                              const over = week.afterMinutes > week.availableMinutes;
                              const changed = week.afterMinutes !== week.beforeMinutes;
                              return (
                                <li key={isoDay(week.weekStart)} className="text-sm">
                                  <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                                    <span className="num text-ink-soft">
                                      KW {week.week} · {formatDayShort(week.weekStart)}–{formatDayShort(addDays(week.weekStart, 4))}
                                    </span>
                                    <span className={`num ${over ? "font-semibold text-red" : "text-ink"}`}>
                                      {changed && <span className="font-normal text-ink-mute">{hm(week.beforeMinutes)} → </span>}
                                      {hm(week.afterMinutes)} <span className="font-normal text-ink-mute">von {hm(week.availableMinutes)} Std.</span>
                                    </span>
                                  </div>
                                  <div className="mt-1">
                                    <Meter value={week.afterMinutes} max={week.availableMinutes} tone={over ? "bad" : "info"} label={`Geplante Stunden von ${person.name} in Kalenderwoche ${week.week}`} />
                                  </div>
                                  {(week.absence || over) && (
                                    <p className={`mt-0.5 text-xs ${over ? "text-red" : "text-ink-mute"}`}>
                                      {[week.absence ? `abwesend: ${week.absence}` : null, over ? (week.availableMinutes === 0 ? "in dieser Woche nicht verfügbar" : `${hm(week.afterMinutes - week.availableMinutes)} Std. über der verfügbaren Zeit`) : null].filter(Boolean).join(" · ")}
                                    </p>
                                  )}
                                </li>
                              );
                            })}
                          </ul>
                        </li>
                      ))}
                    </ul>
                  )}
                  <div className="mt-2">
                    <Explain summary="So wird gerechnet">
                      Verfügbar sind die Wochenstunden der Person abzüglich Feiertagen und Abwesenheiten. Geplant ist der Aufwand aller offenen Aufgaben, die in der Woche fällig sind – über alle Aufträge –, zuzüglich reservierter Stunden. Überfälliges zählt in der laufenden Woche, Aufgaben ohne geschätzten Aufwand zählen nicht mit.
                    </Explain>
                  </div>
                </Section>
              )}

              <Section title="Kundentermine" description="Besprechungen und Zusagen dieses Auftrags im betroffenen Zeitraum.">
                {preview.appointments.length === 0 ? (
                  <p className="border-y border-line py-2.5 text-sm text-ink-mute">Im betroffenen Zeitraum steht keine Besprechung und keine offene Zusage an.</p>
                ) : (
                  <ul className="border-y border-line">
                    {preview.appointments.map((a) => (
                      <li key={`${a.kind}-${a.id}`} className="grid grid-cols-[4.75rem_minmax(0,1fr)] gap-x-3 border-b border-line py-2 last:border-b-0">
                        <span className="num text-sm text-ink">
                          {formatDayShort(a.date)}
                          {a.time && <span className="block text-xs text-ink-mute">{a.time} Uhr</span>}
                        </span>
                        <div className="min-w-0">
                          <p className="text-ink [overflow-wrap:anywhere]">
                            {a.kind === "MEETING" ? (
                              <Link href={`/kalender/termin/${a.id}`} className="hover:underline">
                                {a.title}
                              </Link>
                            ) : (
                              a.title
                            )}
                          </p>
                          <p className="text-xs text-ink-mute [overflow-wrap:anywhere]">
                            {a.kind === "MEETING" ? "Besprechung" : "Zusage"} · {a.note}
                          </p>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </Section>

              <Section title="Geplante Abrechnung">
                {preview.billables.length === 0 ? (
                  <p className="border-y border-line py-2.5 text-sm text-ink-mute">Kein geplanter Zahlungsschritt hängt an den verschobenen Terminen.</p>
                ) : (
                  <ul className="border-y border-line">
                    {preview.billables.map((b) => (
                      <li key={b.id} className="border-b border-line py-2.5 last:border-b-0">
                        <div className="flex items-baseline justify-between gap-3">
                          <p className="min-w-0 font-medium text-ink [overflow-wrap:anywhere]">{b.title}</p>
                          {seeFinance && <Money cents={b.netCents} className="text-sm" />}
                        </div>
                        <p className="mt-0.5 flex flex-wrap items-baseline justify-between gap-x-3 text-xs text-ink-mute">
                          <span>{b.reason}</span>
                          <Change from={b.from} to={b.to} small />
                        </p>
                      </li>
                    ))}
                  </ul>
                )}
                {preview.billables.length > 0 && <p className="mt-1.5 text-xs text-ink-mute">Verschoben wird nur der geplante Zeitpunkt. Eine Rechnung entsteht dadurch nicht.</p>}
              </Section>
            </aside>

            <div className="min-w-0 space-y-6 xl:col-start-1 xl:row-start-2">
              {preview.notes.length > 0 && (
                <div className="notice notice-warn max-w-3xl" role="status">
                  <Icon name="alert" className="mt-0.5 flex-none" />
                  <div className="min-w-0">
                    <p className="font-medium">Bitte beachten</p>
                    <ul className="mt-0.5 list-disc space-y-0.5 pl-4">
                      {preview.notes.map((note, index) => (
                        <li key={index} className="[overflow-wrap:anywhere]">
                          {note}
                        </li>
                      ))}
                    </ul>
                  </div>
                </div>
              )}

              <section className="max-w-2xl border-t border-line-strong pt-5" aria-labelledby="verschiebung-uebernehmen">
                <h3 id="verschiebung-uebernehmen" className="text-md">
                  Verschiebung übernehmen
                </h3>
                <p className="mt-0.5 text-sm text-ink-mute">
                  {[plural(preview.tasks.length, "Aufgabe", "Aufgaben"), preview.milestones.length ? plural(preview.milestones.length, "Meilenstein", "Meilensteine") : null, preview.targetDate ? "der Zieltermin" : null, preview.billables.length ? plural(preview.billables.length, "geplanter Zahlungsschritt", "geplante Zahlungsschritte") : null].filter(Boolean).join(", ")}{" "}
                  {preview.tasks.length + preview.milestones.length + preview.billables.length + (preview.targetDate ? 1 : 0) === 1 ? "erhält" : "erhalten"} den neuen Termin.
                </p>
                {blockedByRight ? (
                  <div className="notice notice-info mt-3">
                    <Icon name="lock" className="mt-0.5 flex-none" />
                    <span>
                      Diese Verschiebung bewegt auch Meilensteine, den Zieltermin oder die geplante Abrechnung. Das übernimmt, wer den Auftrag führt{leadName ? ` – hier ${leadName}` : ""}. Sie können die Adresse dieser Vorschau weitergeben.
                    </span>
                  </div>
                ) : (
                  <div className="mt-3">
                    <ShiftApplyForm orderId={orderId} subject={shift.key} days={shift.days} stand={shift.stand} backHref={backHref} />
                  </div>
                )}
              </section>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

function Change({ from, to, small }: { from: Date | null; to: Date | null; small?: boolean }) {
  return (
    <span className={`num whitespace-nowrap ${small ? "text-xs" : "text-sm"}`}>
      <span className="text-ink-mute">{formatDay(from)}</span> <span aria-hidden="true">→</span>
      <span className="sr-only"> wird zu </span> <span className="font-semibold text-ink">{formatDay(to)}</span>
    </span>
  );
}
