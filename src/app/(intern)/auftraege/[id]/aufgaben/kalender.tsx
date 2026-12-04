import Link from "next/link";
import { Icon } from "@/components/ui/icons";
import { EmptyState } from "@/components/ui/page";
import { formatDayWeekday, formatMonth, isoDay } from "@/lib/dates";
import { plural } from "@/lib/format";
import type { CalendarDay, CalendarEntry } from "./data";

// Kalender: Monatsraster mit Fälligkeiten, Meilensteinen und Besprechungen des Auftrags.
// Ist der Bereich schmal (Smartphone, geöffnete Aufgabe daneben), wird daraus eine Tagesliste.

const WEEKDAYS = ["Mo", "Di", "Mi", "Do", "Fr", "Sa", "So"];

interface Props {
  month: Date;
  days: CalendarDay[];
  undated: number;
  truncated: boolean;
  monthHref: (month: Date | null) => string;
  previous: Date;
  next: Date;
  taskHref: (taskId: string) => string;
  milestoneHref: (milestoneId: string) => string;
  undatedHref: string;
  activeId: string | null;
}

export function TaskCalendar({ month, days, undated, truncated, monthHref, previous, next, taskHref, milestoneHref, undatedHref, activeId }: Props) {
  const withEntries = days.filter((d) => d.inMonth && (d.entries.length > 0 || d.holiday));
  const total = days.filter((d) => d.inMonth).reduce((sum, d) => sum + d.entries.length, 0);
  const entry = (e: CalendarEntry) => <Entry key={`${e.kind}-${e.id}`} entry={e} href={e.kind === "TASK" ? taskHref(e.id) : e.kind === "MILESTONE" ? milestoneHref(e.id) : `/kalender/termin/${e.id}`} active={e.kind === "TASK" && e.id === activeId} />;
  return (
    <div className="@container">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <h3 className="text-md font-semibold" aria-live="polite">
          {formatMonth(month)}
        </h3>
        <nav className="flex items-center gap-1" aria-label="Monat wechseln">
          <Link href={monthHref(previous)} scroll={false} className="btn btn-secondary btn-sm" rel="prev">
            <Icon name="chevron-left" size={12} /> {formatMonth(previous).split(" ")[0]}
          </Link>
          <Link href={monthHref(null)} scroll={false} className="btn btn-quiet btn-sm">
            Heute
          </Link>
          <Link href={monthHref(next)} scroll={false} className="btn btn-secondary btn-sm" rel="next">
            {formatMonth(next).split(" ")[0]} <Icon name="chevron-right" size={12} />
          </Link>
        </nav>
      </div>

      {/* Monatsraster */}
      <div className="hidden @3xl:block">
        <div className="grid grid-cols-7 border-b border-line-strong" aria-hidden="true">
          {WEEKDAYS.map((name) => (
            <span key={name} className="label px-1.5 pb-1.5">
              {name}
            </span>
          ))}
        </div>
        <ol className="grid grid-cols-7 border-l border-line">
          {days.map((day) => (
            <li key={isoDay(day.date)} className={`min-h-[6.75rem] min-w-0 border-b border-r border-line px-1.5 pb-2 pt-1 ${day.weekend || day.holiday ? "bg-well/50" : ""} ${day.inMonth ? "" : "opacity-55"}`}>
              <div className="mb-1 flex items-baseline justify-between gap-1">
                <span className={`num text-xs ${day.today ? "rounded-xs bg-ink px-1 font-semibold text-paper" : day.inMonth ? "text-ink-soft" : "text-ink-mute"}`}>
                  <span className="sr-only">{formatDayWeekday(day.date)} </span>
                  <span aria-hidden="true">{day.date.getUTCDate()}.</span>
                  {day.today && <span className="sr-only"> heute</span>}
                </span>
                {day.holiday && <span className="truncate text-2xs text-ink-mute" title={day.holiday}>{day.holiday}</span>}
              </div>
              {day.entries.length > 0 && <ul className="space-y-1">{day.entries.map(entry)}</ul>}
            </li>
          ))}
        </ol>
      </div>

      {/* Tagesliste */}
      <div className="@3xl:hidden">
        {withEntries.length === 0 ? null : (
          <ol className="border-y border-line">
            {withEntries.map((day) => (
              <li key={isoDay(day.date)} className="grid grid-cols-[4.75rem_minmax(0,1fr)] gap-x-3 border-b border-line py-2.5 last:border-b-0">
                <span className={`num text-sm ${day.today ? "font-semibold text-ink" : "text-ink-soft"}`}>
                  {formatDayWeekday(day.date)}
                  {day.today && <span className="block text-2xs font-semibold uppercase tracking-wider text-cobalt">heute</span>}
                </span>
                <div className="min-w-0">
                  {day.holiday && <p className="text-xs text-ink-mute">{day.holiday}</p>}
                  {day.entries.length > 0 && <ul className="space-y-1.5">{day.entries.map(entry)}</ul>}
                </div>
              </li>
            ))}
          </ol>
        )}
      </div>

      {total === 0 && (
        <div className="mt-4">
          <EmptyState icon="calendar" title={`Im ${formatMonth(month)} ist in diesem Auftrag nichts fällig`}>
            Fristen, Meilensteine und Besprechungen erscheinen hier, sobald sie in diesen Monat fallen. Blättern Sie weiter oder wechseln Sie in die Liste.
          </EmptyState>
        </div>
      )}
      <p className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-ink-mute">
        <span className="inline-flex items-center gap-1.5">
          <Icon name="flag" size={11} /> Meilenstein
        </span>
        <span className="inline-flex items-center gap-1.5">
          <Icon name="users" size={11} /> Besprechung
        </span>
        <span className="inline-flex items-center gap-1.5">
          <Icon name="lock" size={11} className="text-amber" /> wartet auf etwas
        </span>
        {undated > 0 && (
          <Link href={undatedHref} className="link">
            {plural(undated, "Aufgabe hat", "Aufgaben haben")} keine Frist und {undated === 1 ? "steht" : "stehen"} nur in der Liste
          </Link>
        )}
        {truncated && <span>In diesem Monat sind sehr viele Aufgaben fällig – der Kalender zeigt die ersten 400. Bitte filtern.</span>}
      </p>
    </div>
  );
}

function Entry({ entry, href, active }: { entry: CalendarEntry; href: string | null; active: boolean }) {
  if (entry.kind === "MILESTONE") {
    const body = (
      <>
        <Icon name="flag" size={11} className="mt-[0.1875rem] flex-none" />
        <span className="min-w-0 [overflow-wrap:anywhere]">
          {entry.title}
          {entry.done && <span className="font-normal"> · erreicht</span>}
        </span>
      </>
    );
    const tone = entry.done ? "text-ink-mute" : entry.late ? "text-red" : "text-ink";
    return (
      <li>
        {href ? (
          <Link href={href} scroll={false} className={`flex gap-1 text-xs font-semibold hover:underline ${tone}`}>
            {body}
          </Link>
        ) : (
          <span className={`flex gap-1 text-xs font-semibold ${tone}`}>{body}</span>
        )}
      </li>
    );
  }
  if (entry.kind === "MEETING") {
    return (
      <li>
        <Link href={href ?? "#"} className={`flex gap-1 text-xs hover:underline ${entry.done ? "text-ink-mute" : "text-ink-soft"}`}>
          <Icon name="users" size={11} className="mt-[0.1875rem] flex-none" />
          <span className="min-w-0 [overflow-wrap:anywhere]">
            <span className="num">{entry.time}</span> {entry.title}
            {entry.done && " · hat stattgefunden"}
          </span>
        </Link>
      </li>
    );
  }
  return (
    <li>
      <Link
        href={href ?? "#"}
        scroll={false}
        aria-current={active ? "true" : undefined}
        title={entry.assignee ? `Zuständig: ${entry.assignee}` : undefined}
        className={`flex gap-1 rounded-xs text-xs hover:underline ${active ? "bg-cobalt-wash" : ""} ${entry.done ? "text-ink-mute line-through decoration-line-strong" : entry.late ? "font-medium text-red" : "text-ink"}`}
      >
        {entry.waiting && <Icon name="lock" size={11} className="mt-[0.1875rem] flex-none text-amber" />}
        <span className="min-w-0 [overflow-wrap:anywhere]">
          {entry.title}
          {entry.waiting && <span className="sr-only"> – wartet auf etwas</span>}
          {entry.late && <span className="sr-only"> – überfällig</span>}
        </span>
      </Link>
    </li>
  );
}
