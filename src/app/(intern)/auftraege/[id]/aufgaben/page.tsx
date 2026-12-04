import type { Metadata } from "next";
import Link from "next/link";
import { forbidden } from "next/navigation";
import type { ReactNode } from "react";
import { Dialog } from "@/components/ui/dialog";
import { CheckField, Field, SelectField, TextArea } from "@/components/ui/form";
import { FilterBar, FilterCheck, FilterReset, FilterSearch, FilterSelect, ViewSwitch } from "@/components/ui/filter-bar";
import { Icon } from "@/components/ui/icons";
import { EmptyState, Pagination } from "@/components/ui/page";
import { SavedViews } from "@/components/ui/saved-views";
import { isoDay } from "@/lib/dates";
import { db } from "@/lib/db";
import { TASK_STATUS } from "@/lib/labels";
import { hrefWith, param, queryString, type RawParams } from "@/lib/params";
import { hasPermission } from "@/lib/permissions";
import { loadOrderBlockers, loadOrderFile } from "../data";
import { createTaskAction } from "./actions";
import { dayCompact, dueWords } from "./anzeige";
import { RECURRENCE_OPTIONS, TaskSheet } from "./aufgabe";
import { CreateTaskForm } from "./bausteine";
import { TaskBoard, type BoardColumnData } from "./board";
import { COLUMN_LIMIT, filterQuery, loadBoard, loadCalendar, loadMilestoneProgress, loadShift, loadTaskDetail, loadTaskList, loadTaskOptions, loadUpcomingMeetings, PAGE_SIZE, readFilters, readMonth, type Viewer } from "./data";
import { TaskCalendar } from "./kalender";
import { TaskList, type MilestoneHead } from "./liste";
import { MilestoneRail, type MilestoneItem } from "./meilensteine";
import { ShiftView } from "./verschiebung";

export const metadata: Metadata = { title: "Aufgaben" };

export default async function OrderTasksPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<RawParams> }) {
  const { id } = await params;
  const raw = await searchParams;
  // Prüft Anmeldung und Zugriff auf genau diesen Auftrag (`orderScope`); sonst „nicht gefunden“.
  const { user, order, perms, today } = await loadOrderFile(id);
  const orderBase = `/auftraege/${order.id}`;
  const base = `${orderBase}/aufgaben`;
  const viewer: Viewer = { userId: user.id, today, manage: perms.tasks };
  const canLead = perms.manage;
  const link = (patch: Record<string, string | number | null>) => hrefWith(base, raw, patch);
  const taskHref = (taskId: string) => link({ aufgabe: taskId, verschieben: null, tage: null, auf: null });

  // ── Terminverschiebung: eigene Ansicht mit Vorschau ─────────────────────
  if (param(raw, "verschieben")) {
    if (!perms.tasks && !canLead) forbidden();
    const shift = await loadShift(order.id, raw);
    if (shift) {
      return (
        <ShiftView
          shift={shift}
          orderId={order.id}
          today={today}
          backHref={link({ verschieben: null, tage: null, auf: null })}
          canLead={canLead}
          seeCapacity={hasPermission(user, "capacity.view")}
          seeFinance={perms.finance}
          leadName={order.leadUser?.name ?? null}
          taskHref={taskHref}
        />
      );
    }
  }

  const filters = readFilters(raw);
  const selectedId = param(raw, "aufgabe") ?? null;
  const month = readMonth(raw, today);
  const [detail, progress, blockers, totalTasks] = await Promise.all([
    selectedId ? loadTaskDetail(order.id, selectedId, viewer, { seeAllTime: hasPermission(user, "time.view_all") }) : null,
    loadMilestoneProgress(order.id),
    loadOrderBlockers(order.id),
    db.task.count({ where: { orderId: order.id } }),
  ]);

  const team = [...new Map([...(order.leadUser ? [order.leadUser] : []), ...order.members.filter((m) => m.user.active).map((m) => m.user)].map((u) => [u.id, { id: u.id, name: u.name }])).values()].sort((a, b) => a.name.localeCompare(b.name, "de"));
  const feeItems = order.items.filter((i) => i.costKind !== "MEDIA_BUDGET" && i.status !== "CANCELLED").map((i) => ({ id: i.id, title: i.title }));
  const plannedMilestones = order.milestones.filter((m) => m.status === "PLANNED");

  const risksOf = new Map<string, string[]>();
  for (const b of blockers) {
    if (!b.milestoneId) continue;
    const list = risksOf.get(b.milestoneId) ?? [];
    if (!list.includes(b.reason)) list.push(b.reason);
    risksOf.set(b.milestoneId, list);
  }
  const milestoneItems: MilestoneItem[] = order.milestones.map((m) => ({
    id: m.id,
    title: m.title,
    plannedDate: m.plannedDate,
    baselineDate: m.baselineDate,
    status: m.status,
    doneAt: m.doneAt,
    customerVisible: m.customerVisible,
    open: progress.get(m.id)?.open ?? 0,
    done: progress.get(m.id)?.done ?? 0,
    risks: risksOf.get(m.id) ?? [],
  }));
  const milestoneHeads = new Map<string, MilestoneHead>(milestoneItems.map((m) => [m.id, m]));

  // ── Ansichten, Filter, Darstellung ──────────────────────────────────────
  const viewPart: Record<string, string> = filters.view === "liste" ? {} : { ansicht: filters.view };
  const preset = (name: string, extra: Record<string, string>) => ({ name, query: queryString({ ...viewPart, ...extra }, []) });
  const presets =
    filters.view === "board"
      ? [preset("Alle", {}), preset("Meine", { zustaendig: "ich" }), preset("Überfällig", { ueberfaellig: "1" }), preset("Wartet", { wartet: "1" })]
      : [preset("Offen", {}), preset("Meine", { zustaendig: "ich" }), preset("Überfällig", { ueberfaellig: "1" }), preset("Wartet", { wartet: "1" }), preset("Erledigt", { zustand: "DONE" }), preset("Alle", { zustand: "alle" })];
  const resetHref = hrefWith(base, viewPart, selectedId ? { aufgabe: selectedId } : {});
  const milestoneHref = (milestoneId: string) => hrefWith(base, {}, { meilenstein: milestoneId, zustand: "alle", ...(selectedId ? { aufgabe: selectedId } : {}) });

  const emptyFiltered = (
    <EmptyState icon="filter" title="Keine Aufgabe passt zu dieser Filterung" action={<Link href={resetHref} className="btn btn-secondary btn-sm">Filter zurücksetzen</Link>}>
      Ändern Sie die Filter oder wechseln Sie die Ansicht – zum Beispiel „Alle“, um auch Erledigtes zu sehen.
    </EmptyState>
  );

  let main: ReactNode;
  if (totalTasks === 0) {
    main = (
      <EmptyState icon="list" title="In diesem Auftrag gibt es noch keine Aufgaben">
        Aufgaben entstehen beim Start des Auftrags aus der Vorlage der gekauften Leistungen, aus Änderungswünschen und Regeln – oder Sie legen sie von Hand an.{perms.tasks ? " Beginnen Sie oben mit „Aufgabe anlegen“." : ""}
      </EmptyState>
    );
  } else if (filters.view === "board") {
    const columns = await loadBoard(order.id, filters, viewer);
    const data: BoardColumnData[] = columns.map((column) => ({
      status: column.status,
      label: TASK_STATUS[column.status].label,
      total: column.total,
      moreHref: column.total > column.cards.length ? hrefWith(base, raw, { ansicht: null, zustand: column.status, aufgabe: null, seite: null }) : null,
      cards: column.cards.map((row) => ({
        id: row.id,
        title: row.title,
        href: taskHref(row.id),
        assignee: row.assignee?.name ?? null,
        due: row.dueDate && column.status !== "DONE" ? dayCompact(row.dueDate, today) : null,
        dueNote: row.dueDate && column.status !== "DONE" ? dueWords(row.dueDate, today) : null,
        late: row.late,
        holds: row.holds.map((h) => h.text.replace(/^Vorgänger offen: /, "")),
        checklist: row.checklist,
        milestone: row.milestoneTitle,
        recurrence: row.recurrence,
        canChange: row.canChange,
        active: row.id === selectedId,
      })),
    }));
    const shownCards = data.reduce((sum, c) => sum + c.cards.length, 0);
    main =
      shownCards === 0 && filters.active > 0 ? (
        emptyFiltered
      ) : (
        <>
          <TaskBoard columns={data} canMoveAny={perms.tasks || data.some((c) => c.cards.some((card) => card.canChange))} />
          <p className="mt-4 text-xs text-ink-mute">
            Karten mit der Maus ziehen oder über <Icon name="swap" size={11} className="inline align-[-1px]" /> an der Karte verschieben. „Erledigt“ zeigt die acht zuletzt abgeschlossenen, jede andere Spalte höchstens {COLUMN_LIMIT} Karten.
          </p>
        </>
      );
  } else if (filters.view === "kalender") {
    const calendar = await loadCalendar(order.id, filters, viewer, month);
    main = (
      <TaskCalendar
        month={month}
        days={calendar.days}
        undated={calendar.undated}
        truncated={calendar.truncated}
        previous={calendar.previous}
        next={calendar.next}
        monthHref={(target) => link({ monat: target ? isoDay(target).slice(0, 7) : null })}
        taskHref={taskHref}
        milestoneHref={(milestoneId) => hrefWith(base, {}, { meilenstein: milestoneId, zustand: "alle" })}
        undatedHref={hrefWith(base, raw, { ansicht: null, monat: null, aufgabe: null, seite: null })}
        activeId={selectedId}
      />
    );
  } else {
    const list = await loadTaskList(order.id, filters, viewer);
    main =
      list.total === 0 ? (
        emptyFiltered
      ) : (
        <>
          <TaskList rows={list.rows} milestones={milestoneHeads} today={today} openHref={taskHref} activeId={selectedId} />
          <Pagination page={filters.page} pageSize={PAGE_SIZE} total={list.total} hrefFor={(page) => link({ seite: page > 1 ? page : null })} />
        </>
      );
  }

  const options = detail || perms.tasks ? await loadTaskOptions(order.id) : [];
  const meetings = !detail && filters.view === "liste" ? await loadUpcomingMeetings(order.id, today) : [];
  const side: "task" | "rail" | null = detail ? "task" : filters.view === "liste" && totalTasks > 0 ? "rail" : null;
  const closedOrder = order.status === "COMPLETED" || order.status === "CANCELLED";

  return (
    <div>
      <div className={detail ? "hidden xl:block" : ""}>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2.5">
          <div className="min-w-0 max-w-full">
            <SavedViews scope={`aufgaben:${order.id}`} basePath={base} userId={user.id} currentQuery={filterQuery(raw)} presets={presets} />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <ViewSwitch
              items={[
                { href: link({ ansicht: null, seite: null, monat: null }), label: "Liste", icon: "list", active: filters.view === "liste" },
                { href: link({ ansicht: "board", seite: null, monat: null }), label: "Board", icon: "board", active: filters.view === "board" },
                { href: link({ ansicht: "kalender", seite: null }), label: "Kalender", icon: "calendar", active: filters.view === "kalender" },
              ]}
            />
            {perms.tasks && !closedOrder && (
              <Dialog trigger={<><Icon name="plus" size={13} /> Aufgabe anlegen</>} triggerClassName="btn btn-primary btn-sm" title="Aufgabe anlegen" description="Für mehrere hintereinander: „Anlegen und weitere erfassen“ lässt den Dialog offen." wide>
                <CreateTaskForm action={createTaskAction}>
                  <input type="hidden" name="orderId" value={order.id} />
                  <div className="grid gap-x-4 gap-y-3 sm:grid-cols-2">
                    <Field label="Aufgabe" name="title" required maxLength={200} data-autofocus className="sm:col-span-2" placeholder="z. B. Startseite mit Texten befüllen" />
                    <SelectField label="Zuständig" name="assigneeId" defaultValue="">
                      <option value="">niemand</option>
                      {team.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                    </SelectField>
                    <Field label="Frist" name="dueDate" type="date" />
                    <Field label="Beginn" name="startDate" type="date" />
                    <Field label="Aufwand in Stunden" name="estimate" inputMode="decimal" placeholder="z. B. 1,5 oder 1:30" />
                    <SelectField label="Meilenstein" name="milestoneId" defaultValue={plannedMilestones.some((m) => m.id === filters.milestone) ? filters.milestone : ""}>
                      <option value="">ohne Meilenstein</option>
                      {plannedMilestones.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.title}
                        </option>
                      ))}
                    </SelectField>
                    <SelectField label="Leistung" name="orderItemId" defaultValue="">
                      <option value="">keiner Leistung zugeordnet</option>
                      {feeItems.map((i) => (
                        <option key={i.id} value={i.id}>
                          {i.title}
                        </option>
                      ))}
                    </SelectField>
                    <SelectField label="Braucht vorher" name="dependsOnId" defaultValue="" hint="Die neue Aufgabe wartet, bis diese erledigt ist.">
                      <option value="">nichts</option>
                      {options
                        .filter((o) => o.status !== "DONE")
                        .map((o) => (
                          <option key={o.id} value={o.id}>
                            {o.title}
                          </option>
                        ))}
                    </SelectField>
                    <SelectField label="Wiederholung" name="recurrence" defaultValue="" hint="Beim Erledigen entsteht genau eine Folgeaufgabe.">
                      <option value="">einmalig</option>
                      {RECURRENCE_OPTIONS.map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.label}
                        </option>
                      ))}
                    </SelectField>
                    <TextArea label="Beschreibung" name="description" rows={3} maxLength={5000} className="sm:col-span-2" />
                    <TextArea label="Checkliste" name="checklist" rows={3} hint="Ein Punkt je Zeile." className="sm:col-span-2" />
                    {perms.publish && (
                      <CheckField label="Für das Kundenportal freigeben" name="customerVisible" hint="Gibt Titel, Frist und Zustand frei. Beschreibung, Checkliste und Zeiten bleiben intern." className="sm:col-span-2" />
                    )}
                  </div>
                </CreateTaskForm>
              </Dialog>
            )}
          </div>
        </div>

        {totalTasks > 0 && (
          <FilterBar label="Aufgaben filtern" className="mb-5">
            <FilterSearch defaultValue={filters.q} placeholder="Aufgabe suchen" className="w-full sm:w-56" />
            <FilterSelect
              name="zustaendig"
              label="Zuständig"
              defaultValue={filters.assignee}
              allLabel="Alle Personen"
              options={[{ value: "ich", label: "Mir zugewiesen" }, ...team.filter((p) => p.id !== user.id).map((p) => ({ value: p.id, label: p.name })), { value: "niemand", label: "Niemandem zugewiesen" }]}
            />
            {filters.view !== "board" && (
              <FilterSelect
                name="zustand"
                label="Zustand"
                defaultValue={filters.status}
                allLabel="Alle offenen"
                options={[...(["TODO", "DOING", "REVIEW", "DONE", "CANCELLED"] as const).map((s) => ({ value: s, label: TASK_STATUS[s].label })), { value: "alle", label: "Alle, auch erledigte" }]}
              />
            )}
            <FilterSelect name="meilenstein" label="Meilenstein" defaultValue={filters.milestone} allLabel="Alle Meilensteine" options={[...order.milestones.map((m) => ({ value: m.id, label: m.title })), { value: "ohne", label: "Ohne Meilenstein" }]} />
            <FilterCheck name="ueberfaellig" label="überfällig" defaultChecked={filters.overdue} />
            <FilterCheck name="wartet" label="wartet auf etwas" defaultChecked={filters.waiting} />
            <FilterReset href={resetHref} active={filters.active > 0} />
          </FilterBar>
        )}
      </div>

      {selectedId && !detail && (
        <div className="notice notice-warn mb-5" role="status">
          <Icon name="alert" className="mt-0.5 flex-none" />
          <span>
            Diese Aufgabe gibt es nicht mehr, oder sie gehört nicht zu diesem Auftrag.{" "}
            <Link href={link({ aufgabe: null })} scroll={false} className="underline underline-offset-2">
              Hinweis schließen
            </Link>
          </span>
        </div>
      )}

      <div className={side === "task" ? "grid gap-x-10 gap-y-8 xl:grid-cols-[minmax(0,1fr)_29rem]" : side === "rail" ? "grid gap-x-10 gap-y-10 xl:grid-cols-[minmax(0,1fr)_21rem]" : ""}>
        <div className={`min-w-0 ${detail ? "hidden xl:block" : ""}`}>{main}</div>
        {side === "task" && detail && (
          <aside className="scrollbar-thin min-w-0 xl:sticky xl:top-[4.25rem] xl:max-h-[calc(100dvh-5.25rem)] xl:self-start xl:overflow-y-auto xl:border-l xl:border-line xl:pl-8 xl:pr-1" aria-label="Geöffnete Aufgabe">
            <TaskSheet
              task={detail}
              orderBase={orderBase}
              today={today}
              rights={{ manage: perms.tasks, publish: perms.publish, time: hasPermission(user, "time.track") }}
              team={team}
              milestones={order.milestones.map((m) => ({ id: m.id, title: m.title, status: m.status }))}
              items={feeItems}
              options={options}
              closeHref={link({ aufgabe: null })}
              backHref={`${link({ aufgabe: null })}#zeile-${detail.id}`}
              backQuery={queryString(raw, ["aufgabe", "verschieben", "tage", "auf"])}
              taskHref={taskHref}
              milestoneHref={milestoneHref}
              shiftHref={link({ verschieben: `a-${detail.id}`, tage: null, auf: null })}
            />
          </aside>
        )}
        {side === "rail" && (
          <aside className="min-w-0 space-y-8 xl:border-l xl:border-line xl:pl-8" aria-label="Meilensteine und Termine">
            <MilestoneRail
              milestones={milestoneItems}
              meetings={meetings}
              today={today}
              canLead={canLead}
              filterHref={milestoneHref}
              shiftHref={(milestoneId) => link({ verschieben: `m-${milestoneId}`, aufgabe: null, tage: null, auf: null })}
              activeId={filters.milestone && filters.milestone !== "ohne" ? filters.milestone : null}
            />
          </aside>
        )}
      </div>
    </div>
  );
}
