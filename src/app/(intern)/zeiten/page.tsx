import type { Metadata } from "next";
import Link from "next/link";
import { FilterBar, FilterReset, FilterSelect, ViewSwitch } from "@/components/ui/filter-bar";
import { Icon } from "@/components/ui/icons";
import { EmptyState, Meter, PageHeader, Pagination } from "@/components/ui/page";
import { addDays, clock, formatDay, formatDayShort, isoDay, isoWeek, parseDay, startOfWeek, today } from "@/lib/dates";
import { db } from "@/lib/db";
import { TIME_KIND } from "@/lib/labels";
import { formatDuration } from "@/lib/money";
import { hrefWith, pageParam, param, paramOf, type RawParams } from "@/lib/params";
import { can, requirePermission } from "@/lib/session";
import { ACTIVITY_TYPES, runningTimer, timerMinutes, weekOverview } from "@/server/time";
import { loadBookingOptions, loadEntryList, loadFilterOptions, loadWeekEntries } from "./data";
import { EntryList, ManualEntryDialog, RunningPanel, StartTimerDialog, type RunningView } from "./time-ui";

export const metadata: Metadata = { title: "Zeiten" };

// Zeiterfassung: Zeitmessung und Nachträge, die eigene Woche gegen die Sollzeit und – mit dem
// Recht „Alle Zeiten ansehen“ – die Einträge der anderen. Beträge und Sätze erscheinen hier nicht.

const WEEKDAYS = ["Mo", "Di", "Mi", "Do", "Fr", "Sa", "So"];
const PAGE_SIZE = 40;

export default async function TimePage({ searchParams }: { searchParams: Promise<RawParams> }) {
  const user = await requirePermission("time.track");
  const params = await searchParams;
  const viewAll = can(user, "time.view_all");
  const view = paramOf(params, "ansicht", ["woche", "liste"] as const, "woche");
  const now = today();
  const [options, timer, filters] = await Promise.all([loadBookingOptions(user), runningTimer(db, user.id), loadFilterOptions(user)]);
  const activityTypes = [...ACTIVITY_TYPES];
  const personParam = param(params, "person");
  const person = viewAll ? (filters.people.find((p) => p.id === personParam) ?? null) : null;

  const running: RunningView | null =
    timer && timer.startedAt
      ? {
          startedAt: timer.startedAt.toISOString(),
          elapsedMinutes: timerMinutes(timer.startedAt),
          since: clock(timer.startedAt),
          description: timer.description,
          target: [timer.order ? `${timer.order.number} ${timer.order.title}` : null, timer.task?.title ?? null].filter(Boolean).join(" · ") || null,
          kind: timer.kind,
        }
      : null;

  const base = "/zeiten";
  const switcher = (
    <ViewSwitch
      items={[
        { href: hrefWith(base, {}, { person: person?.id }), label: "Woche", icon: "calendar", active: view === "woche" },
        { href: hrefWith(base, {}, { ansicht: "liste", person: person?.id }), label: "Liste", icon: "list", active: view === "liste" },
      ]}
    />
  );
  const listProps = { options, activityTypes, today: isoDay(now), selfId: user.id, manageOthers: viewAll };

  return (
    <div className="max-w-5xl">
      <PageHeader
        eyebrow="Zeit"
        title="Zeiten"
        description={options.requireOrder ? "Sie buchen auf den Auftrag, dem Sie zugewiesen sind." : "Zeitmessung oder Nachtrag – mit Auftrag, Aufgabe, Leistungsart und Art."}
        actions={
          <>
            <StartTimerDialog options={options} activityTypes={activityTypes} replaces={!!running} />
            <ManualEntryDialog options={options} activityTypes={activityTypes} today={isoDay(now)} people={viewAll ? filters.people : []} selfId={user.id} />
          </>
        }
      />
      {running && <RunningPanel running={running} />}
      {view === "woche" ? (
        <WeekView params={params} personId={person?.id ?? user.id} personName={person && person.id !== user.id ? person.name : null} people={filters.people} switcher={switcher} listProps={listProps} now={now} user={user} />
      ) : (
        <ListView params={params} people={filters.people} companies={filters.companies} orders={filters.orders} switcher={switcher} listProps={listProps} user={user} viewAll={viewAll} />
      )}
    </div>
  );
}

type ListProps = Omit<Parameters<typeof EntryList>[0], "entries" | "showPerson" | "showDate">;
type Viewer = Awaited<ReturnType<typeof requirePermission>>;

async function WeekView({ params, personId, personName, people, switcher, listProps, now, user }: { params: RawParams; personId: string; personName: string | null; people: { id: string; name: string }[]; switcher: React.ReactNode; listProps: ListProps; now: Date; user: Viewer }) {
  const anchor = parseDay(param(params, "woche")) ?? now;
  const weekStart = startOfWeek(anchor);
  const [week, entries] = await Promise.all([weekOverview(db, personId, weekStart), loadWeekEntries(user, personId, weekStart, addDays(weekStart, 6))]);
  const isCurrent = isoDay(weekStart) === isoDay(startOfWeek(now));
  const href = (start: Date | null) => hrefWith("/zeiten", params, { woche: start ? isoDay(start) : null, ansicht: null });
  const open = week.targetMinutes - week.totalMinutes;

  return (
    <section aria-label="Wochenansicht">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="flex flex-wrap items-center gap-2">
          {switcher}
          {people.length > 0 && (
            <FilterBar label="Person">
              <FilterSelect name="person" label="Person" defaultValue={personName ? personId : ""} options={people.filter((p) => p.id !== user.id).map((p) => ({ value: p.id, label: p.name }))} allLabel="Meine Zeiten" />
            </FilterBar>
          )}
        </div>
        <div className="flex items-center gap-1">
          <Link href={href(addDays(weekStart, -7))} className="btn btn-secondary btn-sm btn-icon" aria-label="Vorwoche" title="Vorwoche">
            <Icon name="chevron-left" size={13} />
          </Link>
          {!isCurrent && (
            <Link href={href(null)} className="btn btn-secondary btn-sm">
              Diese Woche
            </Link>
          )}
          <Link href={href(addDays(weekStart, 7))} className="btn btn-secondary btn-sm btn-icon" aria-label="Folgewoche" title="Folgewoche">
            <Icon name="chevron-right" size={13} />
          </Link>
        </div>
      </div>

      <div className="mt-5 flex flex-wrap items-end justify-between gap-x-8 gap-y-3 border-b border-line-strong pb-3">
        <div>
          <p className="label">
            Kalenderwoche <span className="num">{isoWeek(weekStart)}</span>
            {personName ? ` · ${personName}` : ""}
          </p>
          <h2 className="mt-0.5 text-xl">
            <span className="num">{formatDayShort(weekStart)}</span> bis <span className="num">{formatDay(week.weekEnd)}</span>
          </h2>
        </div>
        <div className="w-full sm:w-80">
          <p className="flex items-baseline justify-between gap-3">
            <span className="text-lg">
              <span className="num font-semibold">{formatDuration(week.totalMinutes)}</span>
              <span className="text-base text-ink-mute">
                {" "}
                von <span className="num">{formatDuration(week.targetMinutes)}</span>
              </span>
            </span>
            {week.targetMinutes > 0 && <span className="num text-sm text-ink-mute">{open > 0 ? `${formatDuration(open)} offen` : open < 0 ? `${formatDuration(-open)} mehr` : "Soll erreicht"}</span>}
          </p>
          <div className="mt-1.5">
            <Meter value={week.totalMinutes} max={Math.max(week.targetMinutes, week.totalMinutes)} tone="info" label="Gebuchte Zeit der Woche gegen die Sollzeit" />
          </div>
          <p className="mt-1.5 text-xs text-ink-mute">
            abrechenbar <span className="num">{formatDuration(week.billableMinutes)}</span> · intern <span className="num">{formatDuration(week.internalMinutes)}</span> · Kulanz <span className="num">{formatDuration(week.goodwillMinutes)}</span>
          </p>
        </div>
      </div>

      {week.days.map((day, index) => {
        const own = entries.filter((e) => e.date === isoDay(day.date));
        const future = day.date > now;
        if (index > 4 && own.length === 0) return null;
        return (
          <div key={isoDay(day.date)} className="grid gap-x-6 border-b border-line py-3 sm:grid-cols-[9.5rem_minmax(0,1fr)]">
            <div className="flex items-baseline justify-between gap-3 sm:block">
              <p className={`text-base ${isoDay(day.date) === isoDay(now) ? "font-semibold text-ink" : "text-ink-soft"}`}>
                {WEEKDAYS[index]}, <span className="num">{formatDayShort(day.date)}</span>
              </p>
              <p className="num text-sm text-ink-mute">
                {formatDuration(day.minutes)}
                {day.targetMinutes > 0 ? ` von ${formatDuration(day.targetMinutes)}` : ""}
              </p>
              {day.off && <p className="text-xs text-ink-mute">{day.off}</p>}
            </div>
            <div className="min-w-0">{own.length > 0 ? <EntryList entries={own} {...listProps} /> : <p className="py-2.5 text-sm text-ink-faint">{day.off ? "Keine Sollzeit" : future ? "–" : "Nichts gebucht"}</p>}</div>
          </div>
        );
      })}
      {entries.length === 0 && (
        <div className="mt-6">
          <EmptyState icon="timer" title="In dieser Woche ist noch nichts gebucht">
            Starten Sie die Zeitmessung oder tragen Sie eine Zeit nach.
          </EmptyState>
        </div>
      )}
    </section>
  );
}

async function ListView({ params, people, companies, orders, switcher, listProps, user, viewAll }: { params: RawParams; people: { id: string; name: string }[]; companies: { id: string; name: string }[]; orders: { id: string; number: string; title: string }[]; switcher: React.ReactNode; listProps: ListProps; user: Viewer; viewAll: boolean }) {
  const kind = paramOf(params, "art", ["", "BILLABLE", "INTERNAL", "GOODWILL"] as const, "");
  const page = pageParam(params);
  const person = viewAll ? param(params, "person") : user.id;
  const filter = { person, company: param(params, "kunde"), order: param(params, "auftrag"), kind: kind || undefined, from: parseDay(param(params, "von")), to: parseDay(param(params, "bis")), page, pageSize: PAGE_SIZE };
  const list = await loadEntryList(user, filter);
  const active = !!(param(params, "person") || filter.company || filter.order || kind || filter.from || filter.to);

  return (
    <section aria-label="Liste der Zeiteinträge">
      <div className="flex flex-wrap items-center gap-2">
        {switcher}
        <FilterBar label="Zeiteinträge filtern">
          {viewAll && <FilterSelect name="person" label="Person" defaultValue={param(params, "person")} options={people.map((p) => ({ value: p.id, label: p.name }))} allLabel="Alle Personen" />}
          <FilterSelect name="kunde" label="Kunde" defaultValue={filter.company} options={companies.map((c) => ({ value: c.id, label: c.name }))} allLabel="Alle Kunden" />
          <FilterSelect name="auftrag" label="Auftrag" defaultValue={filter.order} options={orders.map((o) => ({ value: o.id, label: `${o.number} ${o.title}` }))} allLabel="Alle Aufträge" />
          <FilterSelect name="art" label="Art" defaultValue={kind} options={Object.entries(TIME_KIND).map(([value, label]) => ({ value, label }))} allLabel="Jede Art" />
          <label className="flex items-center gap-1.5 text-sm text-ink-mute">
            von
            <input type="date" name="von" defaultValue={param(params, "von") ?? ""} className="input input-sm num w-auto" aria-label="Zeitraum von" />
          </label>
          <label className="flex items-center gap-1.5 text-sm text-ink-mute">
            bis
            <input type="date" name="bis" defaultValue={param(params, "bis") ?? ""} className="input input-sm num w-auto" aria-label="Zeitraum bis" />
          </label>
          <FilterReset href="/zeiten?ansicht=liste" active={active} />
        </FilterBar>
      </div>
      <p className="mt-4 border-b border-line-strong pb-2 text-sm text-ink-mute">
        <span className="num font-semibold text-ink">{formatDuration(list.sums.total)}</span> in <span className="num">{list.total}</span> {list.total === 1 ? "Eintrag" : "Einträgen"} · abrechenbar <span className="num">{formatDuration(list.sums.billable)}</span> · intern{" "}
        <span className="num">{formatDuration(list.sums.internal)}</span> · Kulanz <span className="num">{formatDuration(list.sums.goodwill)}</span>
      </p>
      {list.rows.length === 0 ? (
        <div className="mt-6">
          <EmptyState icon="timer" title={active ? "Keine Einträge für diese Auswahl" : "Noch keine Zeiten gebucht"}>
            {active ? "Ändern Sie die Filter oder setzen Sie sie zurück." : "Starten Sie die Zeitmessung oder tragen Sie eine Zeit nach."}
          </EmptyState>
        </div>
      ) : (
        <EntryList entries={list.rows} {...listProps} showPerson={viewAll} showDate />
      )}
      <Pagination page={page} pageSize={PAGE_SIZE} total={list.total} hrefFor={(p) => hrefWith("/zeiten", params, { seite: p })} />
    </section>
  );
}
