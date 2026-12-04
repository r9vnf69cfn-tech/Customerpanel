import Link from "next/link";
import { Icon } from "@/components/ui/icons";
import { State } from "@/components/ui/page";
import { Avatar } from "@/components/ui/person";
import { relativeDay, toDay } from "@/lib/dates";
import { TASK_STATUS } from "@/lib/labels";
import { dayCompact, dueWords, hm } from "./anzeige";
import { TaskCheck } from "./bausteine";
import type { TaskRow } from "./data";

// Liste: nach Meilenstein gegliedert. Die Spalten richten sich nach der Breite des Bereichs,
// nicht des Bildschirms – neben einer geöffneten Aufgabe stapeln sich die Angaben wie auf dem Smartphone.

export interface MilestoneHead {
  id: string;
  title: string;
  plannedDate: Date | null;
  status: string;
  open: number;
  done: number;
}

const COLUMNS = "@3xl:grid-cols-[1.125rem_minmax(0,1fr)_9rem_8.75rem_5.75rem_6.25rem]";

export function TaskList({ rows, milestones, today, openHref, activeId }: { rows: TaskRow[]; milestones: Map<string, MilestoneHead>; today: Date; openHref: (taskId: string) => string; activeId: string | null }) {
  const groups: { key: string; head: MilestoneHead | null; rows: TaskRow[] }[] = [];
  for (const row of rows) {
    const key = row.milestoneId ?? "ohne";
    const last = groups[groups.length - 1];
    if (last && last.key === key) last.rows.push(row);
    else groups.push({ key, head: row.milestoneId ? (milestones.get(row.milestoneId) ?? null) : null, rows: [row] });
  }
  return (
    <div className="@container">
      <div className={`hidden gap-x-3 border-b border-line-strong pb-1.5 @3xl:grid ${COLUMNS}`} aria-hidden="true">
        <span />
        <span className="label">Aufgabe</span>
        <span className="label">Zuständig</span>
        <span className="label">Fällig</span>
        <span className="label text-right">Gebucht / Plan</span>
        <span className="label">Zustand</span>
      </div>
      {groups.map((group, index) => {
        const head = group.head;
        const late = head?.status === "PLANNED" && !!head.plannedDate && head.plannedDate < today;
        return (
          <section key={`${group.key}-${index}`} aria-label={head ? `Meilenstein ${head.title}` : "Ohne Meilenstein"}>
            <header className={`flex flex-wrap items-baseline gap-x-3 gap-y-0.5 border-b border-line pb-1.5 ${index === 0 ? "pt-3 @3xl:pt-4" : "pt-7"}`}>
              <h3 className="min-w-0 text-base font-semibold [overflow-wrap:anywhere]">{head ? head.title : group.rows[0].milestoneTitle ? group.rows[0].milestoneTitle : "Ohne Meilenstein"}</h3>
              {head && (
                <span className={`num text-sm ${late ? "font-semibold text-red" : "text-ink-mute"}`}>
                  {head.status === "DONE" ? `erreicht · ${dayCompact(head.plannedDate, today)}` : head.plannedDate ? `${dayCompact(head.plannedDate, today)} · ${relativeDay(head.plannedDate, today)}` : "ohne Termin"}
                </span>
              )}
              {head && head.open + head.done > 0 && (
                <span className="num ml-auto text-xs text-ink-mute">
                  {head.done} von {head.open + head.done} erledigt
                </span>
              )}
            </header>
            <ul>
              {group.rows.map((row) => (
                <TaskListRow key={row.id} row={row} today={today} href={openHref(row.id)} active={row.id === activeId} />
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

function TaskListRow({ row, today, href, active }: { row: TaskRow; today: Date; href: string; active: boolean }) {
  const status = TASK_STATUS[row.status];
  const closed = row.status === "DONE" || row.status === "CANCELLED";
  const over = row.estimateMinutes !== null && row.bookedMinutes !== null && row.bookedMinutes > row.estimateMinutes;
  return (
    <li
      id={`zeile-${row.id}`}
      className={`relative grid scroll-mt-20 grid-cols-[1.125rem_minmax(0,1fr)] items-start gap-x-3 gap-y-1 border-b border-line py-2.5 ${COLUMNS} ${active ? "bg-sheet before:absolute before:-left-2 before:top-0 before:h-full before:w-0.5 before:bg-cobalt" : ""}`}
    >
      <span className="pt-[0.1875rem]">
        <TaskCheck taskId={row.id} title={row.title} done={row.status === "DONE"} disabled={!row.canChange || row.status === "CANCELLED"} disabledReason={row.status === "CANCELLED" ? "Diese Aufgabe entfällt." : "Diese Aufgabe ist einer anderen Person zugewiesen."} />
      </span>
      <div className="min-w-0">
        <Link href={href} scroll={false} aria-current={active ? "true" : undefined} className={`font-medium [overflow-wrap:anywhere] hover:underline ${closed ? "text-ink-mute" : "text-ink"} ${row.status === "CANCELLED" ? "line-through decoration-line-strong" : ""}`}>
          {row.title}
        </Link>
        {(row.checklist.total > 0 || row.recurrence || row.customerVisible) && (
          <span className="ml-2 inline-flex flex-wrap items-center gap-x-2.5 align-baseline text-xs text-ink-mute">
            {row.checklist.total > 0 && (
              <span className="num inline-flex items-center gap-1" title="Checkliste">
                <Icon name="check" size={11} />
                {row.checklist.done}/{row.checklist.total}
                <span className="sr-only"> Punkte der Checkliste erledigt</span>
              </span>
            )}
            {row.recurrence && (
              <span className="inline-flex items-center gap-1">
                <Icon name="refresh" size={11} />
                {row.recurrence}
              </span>
            )}
            {row.customerVisible && (
              <span className="inline-flex items-center gap-1" title="Für das Kundenportal freigegeben">
                <Icon name="eye" size={11} />
                <span className="sr-only">Für das Kundenportal freigegeben</span>
              </span>
            )}
          </span>
        )}
        {row.holds.length > 0 && (
          <p className="mt-0.5 flex gap-1.5 text-xs text-amber [overflow-wrap:anywhere]">
            <Icon name="lock" size={11} className="mt-0.5 flex-none" />
            <span>
              Wartet auf:{" "}
              <Link href={row.holds[0].href} className="underline decoration-amber-line underline-offset-2 hover:decoration-current">
                {row.holds[0].text.replace(/^Vorgänger offen: /, "")}
              </Link>
              {row.holds.length > 1 ? ` und ${row.holds.length - 1} ${row.holds.length === 2 ? "weiteren Grund" : "weitere Gründe"}` : ""}
            </span>
          </p>
        )}
      </div>
      <div className="col-start-2 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-sm text-ink-soft @3xl:contents">
        <span className="inline-flex min-w-0 items-center gap-1.5">
          {row.assignee ? (
            <>
              <Avatar name={row.assignee.name} size={18} />
              <span className="truncate">{row.assignee.name}</span>
            </>
          ) : (
            <span className="text-ink-mute">niemand</span>
          )}
        </span>
        <span className={`num ${row.late ? "font-semibold text-red" : closed ? "text-ink-mute" : ""}`}>
          {row.status === "DONE" && row.completedAt ? (
            <>erledigt {dayCompact(toDay(row.completedAt), today)}</>
          ) : row.dueDate ? (
            <>
              {dayCompact(row.dueDate, today)}
              {!closed && <span className={row.late ? "" : "text-ink-mute"}> · {dueWords(row.dueDate, today)}</span>}
            </>
          ) : (
            <span className="text-ink-mute">–</span>
          )}
        </span>
        <span className={`num @3xl:text-right ${over ? "font-semibold text-red" : ""}`} title="Gebuchte Zeit / geplanter Aufwand in Stunden">
          <span className="@3xl:hidden">Zeit </span>
          {hm(row.bookedMinutes)} / {hm(row.estimateMinutes)}
        </span>
        <State tone={status.tone}>{status.label}</State>
      </div>
    </li>
  );
}
