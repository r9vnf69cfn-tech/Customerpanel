import type { Metadata } from "next";
import Link from "next/link";
import { Dialog } from "@/components/ui/dialog";
import { FilterBar, FilterCheck, FilterSelect, ViewSwitch } from "@/components/ui/filter-bar";
import { Icon, type IconName } from "@/components/ui/icons";
import { EmptyState, PageHeader } from "@/components/ui/page";
import { companyScope, orderScope } from "@/lib/access";
import { addDays, addMonths, day as makeDay, endOfMonth, formatDayLong, formatDayWeekday, formatMonth, isoDay, isoWeek, isWeekend, startOfMonth, startOfWeek, today as todayFn } from "@/lib/dates";
import { db } from "@/lib/db";
import { hrefWith, param, paramOf, type RawParams } from "@/lib/params";
import { hasPermission } from "@/lib/permissions";
import { requireStaff } from "@/lib/session";
import { CALENDAR_KINDS, calendarKindsFor, loadCalendar, type CalendarEntry, type CalendarKind } from "@/server/calendar";
import { planMeetingAction } from "./actions";
import { MeetingForm } from "./meeting-form";
import { CalendarNav } from "./nav";

export const metadata: Metadata = { title: "Kalender" };

const KIND_ICON: Record<CalendarKind, IconName> = {
  MEETING: "users",
  MILESTONE: "flag",
  TASK: "check",
  COMMITMENT: "pin",
  START: "play",
  FOLLOW_UP: "history",
  INVOICING: "euro",
  CONTRACT: "refresh",
  ABSENCE: "user",
  HOLIDAY: "star",
};

const KIND_LABEL: Record<CalendarKind, string> = {
  MEETING: "Besprechung",
  MILESTONE: "Meilenstein",
  TASK: "Aufgabe",
  COMMITMENT: "Zusage",
  START: "Projektstart",
  FOLLOW_UP: "Wiedervorlage",
  INVOICING: "Abrechnung",
  CONTRACT: "Vertrag",
  ABSENCE: "Abwesenheit",
  HOLIDAY: "Feiertag",
};

const WEEKDAYS = ["Mo", "Di", "Mi", "Do", "Fr", "Sa", "So"];
const CELL_LIMIT = 4;

function monthParam(value: string | undefined, fallback: Date): Date {
  const match = value ? /^(\d{4})-(\d{2})$/.exec(value) : null;
  if (!match) return startOfMonth(fallback);
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (year < 2000 || year > 2100 || month < 1 || month > 12) return startOfMonth(fallback);
  return makeDay(year, month, 1);
}

const monthKey = (date: Date) => isoDay(date).slice(0, 7);

export default async function CalendarPage({ searchParams }: { searchParams: Promise<RawParams> }) {
  const user = await requireStaff();
  const params = await searchParams;
  const today = todayFn();
  const canTeam = hasPermission(user, "orders.view_all") || hasPermission(user, "capacity.view");
  const scope = canTeam ? paramOf(params, "sicht", ["ich", "team"] as const, "ich") : "ich";
  const view = paramOf(params, "ansicht", ["monat", "liste"] as const, "monat");
  const allowed = calendarKindsFor(user);
  const only = paramOf(params, "art", ["", ...allowed] as const, "");
  const withTasks = scope === "ich" || param(params, "aufgaben") === "1" || only === "TASK";
  const kinds = only ? [only] : allowed.filter((kind) => kind !== "TASK" || withTasks);

  const first = monthParam(param(params, "monat"), today);
  const last = endOfMonth(first);
  const gridStart = startOfWeek(first);
  const gridEnd = addDays(startOfWeek(last), 6);
  const isCurrentMonth = monthKey(first) === monthKey(today);

  const [entries, staff, orders, companies] = await Promise.all([
    loadCalendar(user, { from: gridStart, to: gridEnd, mine: scope === "ich", kinds, today }),
    db.user.findMany({ where: { active: true, role: { not: "CLIENT" } }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
    db.order.findMany({ where: { AND: [orderScope(user), { status: { in: ["PREPARING", "ACTIVE", "PAUSED"] } }] }, orderBy: { number: "desc" }, take: 250, select: { id: true, number: true, title: true, company: { select: { name: true } } } }),
    db.company.findMany({ where: { AND: [companyScope(user), { archivedAt: null }] }, orderBy: { name: "asc" }, take: 400, select: { id: true, name: true } }),
  ]);

  // Raster: mehrtägige Einträge (Abwesenheiten) stehen an jedem ihrer Arbeitstage.
  // Liste: sie stehen einmal – am ersten Tag, der in den Monat fällt – mit ihrem Ende.
  const byDay = new Map<string, CalendarEntry[]>();
  const agenda = new Map<string, CalendarEntry[]>();
  const put = (map: Map<string, CalendarEntry[]>, date: Date, entry: CalendarEntry) => {
    const key = isoDay(date);
    const list = map.get(key);
    if (list) list.push(entry);
    else map.set(key, [entry]);
  };
  for (const entry of entries) {
    if (!entry.endDay || entry.endDay <= entry.day) {
      put(byDay, entry.day, entry);
      put(agenda, entry.day, entry);
      continue;
    }
    let listed = false;
    for (let date = entry.day; date <= entry.endDay; date = addDays(date, 1)) {
      if (isWeekend(date)) continue;
      put(byDay, date, entry);
      if (!listed && date >= first) {
        put(agenda, date, entry);
        listed = true;
      }
    }
  }

  const weeks: Date[][] = [];
  for (let start = gridStart; start <= gridEnd; start = addDays(start, 7)) weeks.push(Array.from({ length: 7 }, (_, i) => addDays(start, i)));
  const monthDays = weeks.flat().filter((date) => date >= first && date <= last);
  const agendaDays = monthDays.filter((date) => (agenda.get(isoDay(date))?.length ?? 0) > 0);
  const base = "/kalender";
  const link = (patch: Record<string, string | null>) => hrefWith(base, params, patch);

  return (
    <div>
      <PageHeader
        title="Kalender"
        description="Termine entstehen aus den Vorgängen: Meilensteine, Fristen, Zusagen, Besprechungen und Abwesenheiten."
        actions={
          <Dialog trigger={<><Icon name="plus" /> Besprechung planen</>} triggerClassName="btn btn-primary" title="Besprechung planen" description="Kontakte des Kunden wählen Sie danach im Termin." wide>
            <MeetingForm
              action={planMeetingAction}
              values={{ title: "", day: isoDay(isCurrentMonth ? today : first), time: "10:00", duration: 45, location: "", userIds: [user.id], contactIds: [], agenda: [], customerVisible: true }}
              staff={staff}
              targets={{ orders: orders.map((o) => ({ id: o.id, label: `${o.number} · ${o.company.name} – ${o.title}` })), companies: companies.map((c) => ({ id: c.id, label: c.name })) }}
              submit="Besprechung planen"
            />
          </Dialog>
        }
      />
      <CalendarNav user={user} />

      <div className="mb-4 flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="flex items-center gap-1">
          <Link href={link({ monat: monthKey(addMonths(first, -1)) })} className="btn btn-quiet btn-icon" aria-label={`Zu ${formatMonth(addMonths(first, -1))}`} scroll={false}>
            <Icon name="chevron-left" />
          </Link>
          <h2 className="num min-w-[10.5rem] text-center text-lg">{formatMonth(first)}</h2>
          <Link href={link({ monat: monthKey(addMonths(first, 1)) })} className="btn btn-quiet btn-icon" aria-label={`Zu ${formatMonth(addMonths(first, 1))}`} scroll={false}>
            <Icon name="chevron-right" />
          </Link>
          {!isCurrentMonth && (
            <Link href={link({ monat: null })} className="btn btn-quiet btn-sm ml-1" scroll={false}>
              Heute
            </Link>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2 sm:ml-auto">
          {canTeam && (
            <ViewSwitch
              label="Umfang"
              items={[
                { href: link({ sicht: null }), label: "Meine Termine", icon: "user", active: scope === "ich" },
                { href: link({ sicht: "team" }), label: "Team", icon: "users", active: scope === "team" },
              ]}
            />
          )}
          <ViewSwitch
            items={[
              { href: link({ ansicht: null }), label: "Monat", icon: "calendar", active: view === "monat" },
              { href: link({ ansicht: "liste" }), label: "Liste", icon: "list", active: view === "liste" },
            ]}
          />
        </div>
      </div>
      <FilterBar className="mb-4">
        <FilterSelect name="art" label="Art der Termine" defaultValue={only} allLabel="Alle Arten" options={allowed.map((kind) => ({ value: kind, label: CALENDAR_KINDS[kind] }))} />
        {scope === "team" && !only && <FilterCheck name="aufgaben" label="Aufgaben einblenden" defaultChecked={withTasks} />}
      </FilterBar>

      {view === "monat" && (
        <>
          {/* Breite Bildschirme: Monatsraster mit Einträgen */}
          <div className="mb-8 hidden md:block">
            <div className="grid grid-cols-[2.25rem_repeat(5,minmax(0,1fr))_repeat(2,minmax(0,0.55fr))] border-l border-t border-line bg-sheet" role="grid" aria-label={formatMonth(first)}>
              <div className="label border-b border-r border-line px-1 py-1.5 text-center" role="columnheader">
                KW
              </div>
              {WEEKDAYS.map((name) => (
                <div key={name} className="label border-b border-r border-line px-2 py-1.5" role="columnheader">
                  {name}
                </div>
              ))}
              {weeks.map((week) => (
                <div key={isoDay(week[0])} className="contents" role="row">
                  <div className="num border-b border-r border-line px-1 pt-2 text-center text-xs text-ink-faint">{isoWeek(week[0])}</div>
                  {week.map((date) => {
                    const key = isoDay(date);
                    const list = byDay.get(key) ?? [];
                    const holiday = list.find((e) => e.kind === "HOLIDAY");
                    const rest = list.filter((e) => e.kind !== "HOLIDAY");
                    const inMonth = date >= first && date <= last;
                    const isToday = key === isoDay(today);
                    return (
                      <div key={key} role="gridcell" className={`min-h-[7.25rem] min-w-0 border-b border-r border-line p-1.5 ${inMonth ? (isWeekend(date) || holiday ? "bg-well/40" : "") : "bg-well/70"}`}>
                        <div className="mb-1 flex items-baseline gap-1.5">
                          <span className={`num flex h-5 min-w-5 items-center justify-center rounded-full px-1 text-xs ${isToday ? "bg-cobalt font-semibold text-white" : inMonth ? "font-medium text-ink-soft" : "text-ink-faint"}`}>{date.getUTCDate()}</span>
                          {holiday && <span className="truncate text-[0.6875rem] text-ink-mute">{holiday.title}</span>}
                        </div>
                        <ul className="space-y-px">
                          {rest.slice(0, CELL_LIMIT).map((entry) => (
                            <li key={entry.key}>
                              <CellEntry entry={entry} />
                            </li>
                          ))}
                        </ul>
                        {rest.length > CELL_LIMIT &&
                          (inMonth && agenda.has(key) ? (
                            <a href={`#tag-${key}`} className="mt-0.5 block px-1 text-[0.6875rem] text-ink-mute underline decoration-line-strong underline-offset-2 hover:text-ink">
                              {rest.length - CELL_LIMIT} weitere
                            </a>
                          ) : (
                            <span className="mt-0.5 block px-1 text-[0.6875rem] text-ink-mute">{rest.length - CELL_LIMIT} weitere</span>
                          ))}
                      </div>
                    );
                  })}
                </div>
              ))}
            </div>
          </div>

          {/* Smartphone: Monatsübersicht mit Anzahl, die Einträge stehen darunter */}
          <div className="mb-6 md:hidden">
            <div className="grid grid-cols-7 border-l border-t border-line bg-sheet">
              {WEEKDAYS.map((name) => (
                <div key={name} className="label border-b border-r border-line py-1 text-center">
                  {name}
                </div>
              ))}
              {weeks.flat().map((date) => {
                const key = isoDay(date);
                const list = (agenda.get(key) ?? []).filter((e) => e.kind !== "HOLIDAY");
                const inMonth = date >= first && date <= last;
                const isToday = key === isoDay(today);
                const late = list.some((e) => e.late);
                const off = (byDay.get(key) ?? []).some((e) => e.kind === "HOLIDAY") || isWeekend(date);
                const content = (
                  <>
                    <span className={`num mx-auto flex h-6 w-6 items-center justify-center rounded-full text-sm ${isToday ? "bg-cobalt font-semibold text-white" : inMonth ? "text-ink" : "text-ink-faint"}`}>{date.getUTCDate()}</span>
                    <span className={`num block h-3.5 text-center text-[0.625rem] leading-none ${late ? "font-semibold text-red" : "text-ink-mute"}`}>{inMonth && list.length > 0 ? list.length : ""}</span>
                  </>
                );
                return inMonth && list.length > 0 ? (
                  <a key={key} href={`#tag-${key}`} className="border-b border-r border-line py-1" aria-label={`${formatDayLong(date)}: ${list.length} ${list.length === 1 ? "Eintrag" : "Einträge"}`}>
                    {content}
                  </a>
                ) : (
                  <div key={key} className={`border-b border-r border-line py-1 ${inMonth ? (off ? "bg-well/40" : "") : "bg-well/70"}`}>
                    {content}
                  </div>
                );
              })}
            </div>
          </div>
        </>
      )}

      <section aria-label={`Einträge im ${formatMonth(first)}`} className="max-w-4xl">
        {view === "monat" && agendaDays.length > 0 && <h2 className="mb-2 text-md">Alle Einträge im {formatMonth(first)}</h2>}
        {agendaDays.length === 0 ? (
          <EmptyState icon="calendar" title={`Im ${formatMonth(first)} steht nichts an.`}>
            {only || scope === "ich" ? "Mit dieser Auswahl gibt es keine Einträge. Im Team oder ohne Filter kann mehr erscheinen." : "Termine entstehen aus Meilensteinen, Fristen und Zusagen der Aufträge – oder Sie planen eine Besprechung."}
          </EmptyState>
        ) : (
          agendaDays.map((date) => {
            const key = isoDay(date);
            const list = agenda.get(key) ?? [];
            const isToday = key === isoDay(today);
            return (
              <div key={key} id={`tag-${key}`} className="scroll-mt-28 border-t border-line-strong pb-4 pt-2 target:border-cobalt">
                <h3 className="mb-1 flex items-baseline gap-2 text-sm font-semibold">
                  <span className={isToday ? "text-cobalt" : date < today ? "text-ink-mute" : ""}>{formatDayLong(date).replace(/ \d{4}$/, "")}</span>
                  {isToday && <span className="label text-cobalt">heute</span>}
                </h3>
                <ul>
                  {list.map((entry) => {
                    const until = entry.endDay && entry.endDay > entry.day ? `bis ${formatDayWeekday(entry.endDay)}` : null;
                    const person = entry.kind !== "ABSENCE" ? entry.person : null;
                    const meta = [entry.time ? KIND_LABEL[entry.kind] : null, entry.context, until].filter(Boolean).join(" · ");
                    return (
                      <li key={entry.key} className="grid grid-cols-[1rem_minmax(0,1fr)] gap-x-2.5 border-t border-line py-1.5 first:border-t-0 sm:grid-cols-[7.5rem_minmax(0,1fr)_minmax(0,14rem)] sm:gap-x-3">
                        <span className={`flex items-baseline gap-1.5 text-xs ${entry.time ? "num font-semibold text-ink" : "text-ink-mute"}`}>
                          <Icon name={KIND_ICON[entry.kind]} size={12} className="relative top-0.5 flex-none text-ink-mute" />
                          <span className="hidden sm:inline">{entry.time ?? KIND_LABEL[entry.kind]}</span>
                        </span>
                        <span className="min-w-0">
                          {entry.href ? (
                            <Link href={entry.href} className={`font-medium underline-offset-2 hover:underline [overflow-wrap:anywhere] ${entry.done ? "text-ink-mute line-through" : "text-ink"}`}>
                              {entry.title}
                            </Link>
                          ) : (
                            <span className={`font-medium [overflow-wrap:anywhere] ${entry.done ? "text-ink-mute line-through" : entry.kind === "HOLIDAY" ? "text-ink-mute" : "text-ink"}`}>{entry.title}</span>
                          )}
                          <span className="block text-xs text-ink-mute [overflow-wrap:anywhere]">
                            <span className="sm:hidden">
                              {entry.time ? <span className="num font-semibold text-ink">{entry.time} Uhr</span> : KIND_LABEL[entry.kind]}
                              {meta || person ? " · " : ""}
                            </span>
                            {meta}
                            {person && <span className="sm:hidden">{meta ? " · " : ""}{person}</span>}
                            {entry.late && (
                              <span className="font-medium text-red">
                                <span className={meta ? undefined : "sm:hidden"}> · </span>überfällig
                              </span>
                            )}
                          </span>
                        </span>
                        <span className="hidden min-w-0 text-right text-xs text-ink-mute [overflow-wrap:anywhere] sm:block">{person}</span>
                      </li>
                    );
                  })}
                </ul>
              </div>
            );
          })
        )}
      </section>
    </div>
  );
}

function CellEntry({ entry }: { entry: CalendarEntry }) {
  const tone = entry.done ? "text-ink-faint line-through" : entry.late ? "text-red" : entry.kind === "ABSENCE" ? "text-ink-mute" : "text-ink-soft";
  const content = (
    <>
      <Icon name={KIND_ICON[entry.kind]} size={11} className={`relative top-[1.5px] flex-none ${entry.late && !entry.done ? "text-red" : "text-ink-faint"}`} />
      {entry.time && <span className="num flex-none font-semibold text-ink">{entry.time}</span>}
      <span className="truncate">{entry.title}</span>
    </>
  );
  const title = [KIND_LABEL[entry.kind], entry.title, entry.context, entry.person, entry.late ? "überfällig" : null].filter(Boolean).join(" · ");
  const className = `flex items-baseline gap-1 rounded-xs px-1 py-px text-xs ${tone}`;
  return entry.href ? (
    <Link href={entry.href} className={`${className} hover:bg-well hover:text-ink`} title={title}>
      {content}
    </Link>
  ) : (
    <span className={className} title={title}>
      {content}
    </span>
  );
}
