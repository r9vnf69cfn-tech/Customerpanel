import type { Metadata } from "next";
import Link from "next/link";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionButton, ActionForm, Field, SelectField, SubmitButton } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { EmptyState, Explain, Meter, PageHeader, Section } from "@/components/ui/page";
import { orderScope } from "@/lib/access";
import { addDays, formatDay, formatDayShort, formatDayWeekday, formatPeriod, isoDay, parseDay, startOfWeek, today as todayFn } from "@/lib/dates";
import { db } from "@/lib/db";
import { formatDuration } from "@/lib/money";
import { hrefWith, param, type RawParams } from "@/lib/params";
import { hasPermission, ROLE_LABELS } from "@/lib/permissions";
import { requireStaff } from "@/lib/session";
import { ABSENCE_KINDS, listAbsences, loadCapacity, type PersonWeek } from "@/server/capacity";
import { addAbsenceAction, removeAbsenceAction, removeReservationAction, reserveCapacityAction } from "../actions";
import { CalendarNav } from "../nav";

export const metadata: Metadata = { title: "Auslastung" };

const WEEKS = 8;
const hours = (minutes: number) => formatDuration(minutes).replace(" Std.", "");

function weekTone(week: PersonWeek): "bad" | "warn" | "info" {
  if (week.plannedMinutes > week.availableMinutes && week.plannedMinutes > 0) return "bad";
  return week.availableMinutes > 0 && week.plannedMinutes / week.availableMinutes > 0.85 ? "warn" : "info";
}

export default async function CapacityPage({ searchParams }: { searchParams: Promise<RawParams> }) {
  const user = await requireStaff();
  const params = await searchParams;
  const today = todayFn();
  const team = hasPermission(user, "capacity.view");
  const canPlan = hasPermission(user, "orders.manage");
  const from = startOfWeek(parseDay(param(params, "ab")) ?? today);
  const isCurrent = isoDay(from) === isoDay(startOfWeek(today));
  const to = addDays(from, WEEKS * 7 - 1);

  const people = await loadCapacity(user, { from, weeks: WEEKS, userIds: team ? undefined : [user.id] });
  const [absences, staff, orders, substitutes] = await Promise.all([
    listAbsences({ from: today, to: addDays(today, 180), userIds: team ? undefined : [user.id] }),
    canPlan ? db.user.findMany({ where: { active: true, role: { not: "CLIENT" } }, orderBy: { name: "asc" }, select: { id: true, name: true } }) : Promise.resolve([{ id: user.id, name: user.name }]),
    canPlan ? db.order.findMany({ where: { AND: [orderScope(user), { status: { in: ["PREPARING", "ACTIVE", "PAUSED"] } }] }, orderBy: { number: "desc" }, take: 250, select: { id: true, number: true, title: true, company: { select: { name: true } } } }) : Promise.resolve([]),
    team || canPlan ? db.user.findMany({ where: { active: true, role: { in: ["OWNER", "PROJECT_LEAD", "STAFF"] } }, orderBy: { name: "asc" }, select: { id: true, name: true } }) : Promise.resolve([]),
  ]);

  const weeks = people[0]?.weeks.map((w) => ({ weekStart: w.weekStart, week: w.week })) ?? [];
  const selectedPerson = people.find((p) => p.user.id === param(params, "person")) ?? null;
  const selectedWeek = selectedPerson?.weeks.find((w) => isoDay(w.weekStart) === param(params, "woche")) ?? null;
  const base = "/kalender/auslastung";
  const link = (patch: Record<string, string | null>) => hrefWith(base, params, patch);
  const cellHref = (personId: string, week: PersonWeek) => `${link({ person: personId, woche: isoDay(week.weekStart) })}#woche`;

  return (
    <div>
      <PageHeader
        title="Auslastung"
        description={team ? "Verplante Zeit je Person und Woche, gemessen an der Arbeitszeit ohne Abwesenheiten und Feiertage." : "Ihre verplante Zeit je Woche, gemessen an Ihrer Arbeitszeit ohne Abwesenheiten und Feiertage."}
        actions={
          <>
            {canPlan && (
              <Dialog trigger="Zeit reservieren" title="Zeit reservieren" description="Hält Stunden je Woche frei – für einen Auftrag oder allgemein, etwa für Akquise. Je Person, Woche und Auftrag gilt ein Wert.">
                <ActionForm action={reserveCapacityAction} className="space-y-4">
                  <SelectField label="Person" name="userId" defaultValue={selectedPerson?.user.id ?? user.id} required>
                    {staff.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </SelectField>
                  <div className="grid gap-4 sm:grid-cols-3">
                    <Field label="Ab Woche vom" name="weekOf" type="date" required defaultValue={isoDay(selectedWeek?.weekStart ?? from)} hint="Ein beliebiger Tag der Woche." className="sm:col-span-1" />
                    <Field label="Wochen" name="weeks" type="number" min={1} max={26} required defaultValue={1} />
                    <Field label="Stunden je Woche" name="minutes" required inputMode="decimal" placeholder="8" autoComplete="off" data-autofocus />
                  </div>
                  <SelectField label="Auftrag" name="orderId" defaultValue="">
                    <option value="">Ohne Auftrag</option>
                    {orders.map((o) => (
                      <option key={o.id} value={o.id}>
                        {o.number} · {o.company.name} – {o.title}
                      </option>
                    ))}
                  </SelectField>
                  <Field label="Wofür" name="note" maxLength={200} autoComplete="off" />
                  <DialogActions>
                    <SubmitButton>Zeit reservieren</SubmitButton>
                  </DialogActions>
                </ActionForm>
              </Dialog>
            )}
            <Dialog trigger={<><Icon name="plus" /> Abwesenheit eintragen</>} triggerClassName="btn btn-primary" title="Abwesenheit eintragen" description="Abwesende Tage zählen nicht zur verfügbaren Zeit. Die Vertretung erhält einen Hinweis im Eingang.">
              <ActionForm action={addAbsenceAction} className="space-y-4">
                {canPlan ? (
                  <SelectField label="Person" name="userId" defaultValue={user.id} required>
                    {staff.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </SelectField>
                ) : (
                  <input type="hidden" name="userId" value={user.id} />
                )}
                <div className="grid gap-4 sm:grid-cols-3">
                  <Field label="Von" name="fromDate" type="date" required defaultValue={isoDay(today)} data-autofocus />
                  <Field label="Bis" name="toDate" type="date" required defaultValue={isoDay(today)} />
                  <SelectField label="Art" name="kind" defaultValue={ABSENCE_KINDS[0]}>
                    {ABSENCE_KINDS.map((kind) => (
                      <option key={kind} value={kind}>
                        {kind}
                      </option>
                    ))}
                  </SelectField>
                </div>
                <VertretungSelect people={substitutes} />
                <Field label="Hinweis" name="note" maxLength={300} autoComplete="off" hint="Zum Beispiel, wer welchen Auftrag übernimmt." />
                <DialogActions>
                  <SubmitButton>Abwesenheit eintragen</SubmitButton>
                </DialogActions>
              </ActionForm>
            </Dialog>
          </>
        }
      />
      <CalendarNav user={user} />

      <div className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1">
        <div className="flex items-center">
          <Link href={link({ ab: isoDay(addDays(from, -28)), person: null, woche: null })} className="btn btn-quiet btn-icon" aria-label="Vier Wochen früher" scroll={false}>
            <Icon name="chevron-left" />
          </Link>
          <Link href={link({ ab: isoDay(addDays(from, 28)), person: null, woche: null })} className="btn btn-quiet btn-icon" aria-label="Vier Wochen später" scroll={false}>
            <Icon name="chevron-right" />
          </Link>
        </div>
        <p className="min-w-0 text-md">
          <span className="num">
            KW {weeks[0]?.week ?? "–"} bis KW {weeks[weeks.length - 1]?.week ?? "–"}
          </span>{" "}
          <span className="num text-sm text-ink-mute">{formatPeriod(from, to)}</span>
        </p>
        {!isCurrent && (
          <Link href={link({ ab: null, person: null, woche: null })} className="btn btn-quiet btn-sm" scroll={false}>
            Diese Woche
          </Link>
        )}
      </div>

      {people.length === 0 ? (
        <EmptyState icon="users" title="Für Sie ist keine Arbeitszeit hinterlegt.">
          Die Wochenstunden pflegt die Inhaberin unter Einstellungen, Benutzer.
        </EmptyState>
      ) : (
        <>
          {/* Breite Bildschirme: Personen als Zeilen, Wochen als Spalten */}
          <div className="hidden lg:block">
            <table className="w-full table-fixed border-collapse text-sm">
              <thead>
                <tr className="border-b border-line-strong">
                  <th scope="col" className="label w-[12.5rem] py-2 text-left">
                    Person
                  </th>
                  {weeks.map((w) => (
                    <th key={isoDay(w.weekStart)} scope="col" className="px-2 py-2 text-left font-normal">
                      <span className={`num block text-xs font-semibold ${isoDay(w.weekStart) === isoDay(startOfWeek(today)) ? "text-cobalt" : "text-ink"}`}>
                        KW {w.week}
                        {isoDay(w.weekStart) === isoDay(startOfWeek(today)) ? " · diese Woche" : ""}
                      </span>
                      <span className="num block text-[0.6875rem] text-ink-mute">{formatDayShort(w.weekStart)}–{formatDayShort(addDays(w.weekStart, 4))}</span>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {people.map((person) => (
                  <tr key={person.user.id} className="border-b border-line align-top">
                    <th scope="row" className="py-3 pr-3 text-left font-normal">
                      <span className="block font-medium text-ink [overflow-wrap:anywhere]">{person.user.name}</span>
                      <span className="block text-xs text-ink-mute [overflow-wrap:anywhere]">
                        {person.user.title ?? ROLE_LABELS[person.user.role]} · <span className="num">{hours(person.user.weeklyMinutes)} Std./Woche</span>
                      </span>
                    </th>
                    {person.weeks.map((week) => {
                      const selected = selectedPerson?.user.id === person.user.id && selectedWeek?.weekStart.getTime() === week.weekStart.getTime();
                      return (
                        <td key={isoDay(week.weekStart)} className="p-0">
                          <Link href={cellHref(person.user.id, week)} scroll={false} className={`block h-full px-2 py-3 hover:bg-well/60 ${selected ? "bg-well" : ""}`} aria-label={`${person.user.name}, Kalenderwoche ${week.week}: ${hours(week.plannedMinutes)} von ${hours(week.availableMinutes)} Stunden verplant`}>
                            <WeekCell week={week} person={person.user.name} />
                          </Link>
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Schmale Bildschirme: je Person die Wochen in zwei Spalten */}
          <div className="space-y-7 lg:hidden">
            {people.map((person) => (
              <section key={person.user.id} aria-label={person.user.name}>
                <h2 className="text-base font-semibold [overflow-wrap:anywhere]">{person.user.name}</h2>
                <p className="mb-1.5 text-xs text-ink-mute [overflow-wrap:anywhere]">
                  {person.user.title ?? ROLE_LABELS[person.user.role]} · <span className="num">{hours(person.user.weeklyMinutes)} Std./Woche</span>
                </p>
                <ul className="grid grid-cols-2 gap-x-5 border-t border-line sm:grid-cols-4">
                  {person.weeks.map((week) => {
                    const selected = selectedPerson?.user.id === person.user.id && selectedWeek?.weekStart.getTime() === week.weekStart.getTime();
                    return (
                      <li key={isoDay(week.weekStart)} className="min-w-0 border-b border-line">
                        <Link href={cellHref(person.user.id, week)} scroll={false} className={`block py-2 ${selected ? "bg-well" : ""}`} aria-label={`${person.user.name}, Kalenderwoche ${week.week}: ${hours(week.plannedMinutes)} von ${hours(week.availableMinutes)} Stunden verplant`}>
                          <span className="mb-0.5 flex items-baseline justify-between gap-2">
                            <span className={`num text-xs font-semibold ${isoDay(week.weekStart) === isoDay(startOfWeek(today)) ? "text-cobalt" : ""}`}>KW {week.week}</span>
                            <span className="num text-[0.6875rem] text-ink-mute">{formatDayShort(week.weekStart)}–{formatDayShort(addDays(week.weekStart, 4))}</span>
                          </span>
                          <WeekCell week={week} person={person.user.name} />
                        </Link>
                      </li>
                    );
                  })}
                </ul>
              </section>
            ))}
          </div>
        </>
      )}

      <div className="mt-3">
        <Explain summary="So wird gerechnet">
          Verfügbar ist die Wochenarbeitszeit, anteilig für die Arbeitstage ohne Feiertag und Abwesenheit. Verplant sind die Aufwandsschätzungen der offenen Aufgaben, die in der Woche fällig werden, plus reservierte Zeit. Überfällige offene
          Aufgaben zählen in die laufende Woche. Aufgaben ohne Schätzung fehlen in der Summe und werden deshalb genannt.
        </Explain>
      </div>

      {selectedPerson && selectedWeek && (
        <Section
          id="woche"
          className="mt-8 scroll-mt-28 border-t border-line-strong pt-5"
          title={`${selectedPerson.user.name} · KW ${selectedWeek.week}`}
          description={
            <span className="num">
              {formatPeriod(selectedWeek.weekStart, addDays(selectedWeek.weekStart, 6))} · verfügbar {formatDuration(selectedWeek.availableMinutes)} an {selectedWeek.workDays} {selectedWeek.workDays === 1 ? "Arbeitstag" : "Arbeitstagen"} · Aufgaben{" "}
              {formatDuration(selectedWeek.taskMinutes)} · reserviert {formatDuration(selectedWeek.reservedMinutes)}
            </span>
          }
          actions={
            <Link href={link({ person: null, woche: null })} className="btn btn-quiet btn-sm" scroll={false}>
              Schließen
            </Link>
          }
        >
          {selectedWeek.off.length > 0 && <p className="mb-3 text-sm text-ink-soft">{selectedWeek.off.join(" · ")}</p>}
          {selectedWeek.tasks.length === 0 && selectedWeek.reservations.length === 0 && selectedWeek.hiddenTasks === 0 ? (
            <p className="text-sm text-ink-mute">In dieser Woche ist nichts verplant.</p>
          ) : (
            <div className="grid gap-x-12 gap-y-6 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
              <div>
                <h3 className="label mb-1">Fällige Aufgaben</h3>
                {selectedWeek.tasks.length === 0 ? (
                  <p className="text-sm text-ink-mute">Keine fälligen Aufgaben.</p>
                ) : (
                  <ul className="border-t border-line">
                    {selectedWeek.tasks.map((task) => (
                      <li key={task.id} className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 border-b border-line py-2">
                        <span className="min-w-0">
                          {task.href ? (
                            <Link href={task.href} className="font-medium text-ink underline-offset-2 hover:underline [overflow-wrap:anywhere]">
                              {task.title}
                            </Link>
                          ) : (
                            <span className="font-medium [overflow-wrap:anywhere]">{task.title}</span>
                          )}
                          <span className="block text-xs text-ink-mute [overflow-wrap:anywhere]">
                            {task.order ? `${task.order.number} · ${task.order.company}` : "Intern"} · <span className={task.overdue ? "font-medium text-red" : ""}>{task.overdue ? `überfällig seit ${formatDayWeekday(task.dueDate)}` : `fällig ${formatDayWeekday(task.dueDate)}`}</span>
                          </span>
                        </span>
                        <span className={`num whitespace-nowrap text-right ${task.estimateMinutes == null ? "text-amber" : "text-ink-soft"}`}>{task.estimateMinutes == null ? "ohne Schätzung" : formatDuration(task.estimateMinutes)}</span>
                      </li>
                    ))}
                  </ul>
                )}
                {selectedWeek.hiddenTasks > 0 && (
                  <p className="mt-2 text-xs text-ink-mute">
                    Dazu {selectedWeek.hiddenTasks} {selectedWeek.hiddenTasks === 1 ? "Aufgabe" : "Aufgaben"} in Aufträgen, die für Sie nicht freigeschaltet sind – in der Summe enthalten.
                  </p>
                )}
              </div>
              <div>
                <h3 className="label mb-1">Reservierte Zeit</h3>
                {selectedWeek.reservations.length === 0 ? (
                  <p className="text-sm text-ink-mute">Nichts reserviert.</p>
                ) : (
                  <ul className="border-t border-line">
                    {selectedWeek.reservations.map((reservation) => (
                      <li key={reservation.id} className="flex items-baseline gap-3 border-b border-line py-2">
                        <span className="min-w-0 flex-1">
                          <span className="block [overflow-wrap:anywhere]">{reservation.order ? `${reservation.order.number} · ${reservation.order.title}` : (reservation.note ?? "Ohne Auftrag")}</span>
                          {reservation.order && reservation.note && <span className="block text-xs text-ink-mute [overflow-wrap:anywhere]">{reservation.note}</span>}
                        </span>
                        <span className="num whitespace-nowrap text-ink-soft">{formatDuration(reservation.minutes)}</span>
                        {canPlan && (
                          <ActionButton action={removeReservationAction} fields={{ reservationId: reservation.id }} className="btn btn-quiet btn-sm btn-icon" confirm="Reservierung entfernen?" ariaLabel="Reservierung entfernen" title="Reservierung entfernen">
                            <Icon name="trash" size={13} />
                          </ActionButton>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          )}
        </Section>
      )}

      <Section className="mt-10 max-w-4xl" title="Abwesenheiten" description="Die nächsten sechs Monate.">
        {absences.length === 0 ? (
          <p className="border-t border-line pt-3 text-sm text-ink-mute">Keine Abwesenheit eingetragen.</p>
        ) : (
          <ul className="border-t border-line">
            {absences.map((absence) => {
              const mayRemove = absence.userId === user.id || canPlan;
              const running = absence.fromDate <= today && absence.toDate >= today;
              return (
                <li key={absence.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-4 gap-y-0.5 border-b border-line py-2.5 sm:grid-cols-[11rem_minmax(0,1fr)_auto]">
                  <span className="num text-sm text-ink-soft max-sm:col-span-2">
                    {isoDay(absence.fromDate) === isoDay(absence.toDate) ? formatDay(absence.fromDate) : formatPeriod(absence.fromDate, absence.toDate)}
                    {running && <span className="ml-2 text-xs font-medium text-cobalt">läuft</span>}
                  </span>
                  <span className="min-w-0">
                    <span className="font-medium [overflow-wrap:anywhere]">
                      {absence.userName} · {absence.kind}
                    </span>
                    <span className="block text-xs text-ink-mute [overflow-wrap:anywhere]">
                      {absence.substitute ? `Vertretung: ${absence.substitute.name}` : "Keine Vertretung benannt"}
                      {absence.note ? ` · ${absence.note}` : ""}
                    </span>
                  </span>
                  <span className="flex items-center gap-1">
                    {team && (
                      <Link href={`/kalender/vertretung?person=${absence.userId}`} className="btn btn-quiet btn-sm">
                        Vertretungsansicht
                      </Link>
                    )}
                    {mayRemove && (
                      <ActionButton action={removeAbsenceAction} fields={{ absenceId: absence.id }} className="btn btn-quiet btn-sm btn-icon" confirm={`Abwesenheit von ${absence.userName} entfernen?`} ariaLabel="Abwesenheit entfernen" title="Abwesenheit entfernen">
                        <Icon name="trash" size={13} />
                      </ActionButton>
                    )}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </Section>
    </div>
  );
}

function VertretungSelect({ people }: { people: { id: string; name: string }[] }) {
  if (people.length === 0) return null;
  return (
    <SelectField label="Vertretung" name="substituteId" defaultValue="">
      <option value="">Keine Vertretung</option>
      {people.map((p) => (
        <option key={p.id} value={p.id}>
          {p.name}
        </option>
      ))}
    </SelectField>
  );
}

function WeekCell({ week, person }: { week: PersonWeek; person: string }) {
  const tone = weekTone(week);
  const away = week.availableMinutes === 0;
  return (
    <span className="block min-w-0">
      <span className={`num block whitespace-nowrap text-sm ${tone === "bad" ? "font-semibold text-red" : "text-ink"}`}>
        {away ? (week.plannedMinutes > 0 ? `${hours(week.plannedMinutes)} verplant` : "–") : `${hours(week.plannedMinutes)} / ${hours(week.availableMinutes)}`}
      </span>
      <span className="mt-1 block">
        <Meter value={week.plannedMinutes} max={week.availableMinutes} tone={tone} label={`Auslastung ${person}, Kalenderwoche ${week.week}`} />
      </span>
      {week.off.length > 0 && <span className="mt-1 block text-[0.6875rem] leading-tight text-ink-mute [overflow-wrap:anywhere]">{away ? "abwesend · " : ""}{week.off.join(" · ")}</span>}
      {week.unestimated > 0 && (
        <span className="mt-0.5 block text-[0.6875rem] leading-tight text-amber">
          {week.unestimated} ohne Schätzung
        </span>
      )}
    </span>
  );
}
