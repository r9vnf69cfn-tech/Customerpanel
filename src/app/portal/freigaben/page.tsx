import type { Metadata } from "next";
import Link from "next/link";
import { Icon } from "@/components/ui/icons";
import { EmptyState, State } from "@/components/ui/page";
import { daysBetween, formatDay, formatDayWeekday, relativeDay, today, toDay } from "@/lib/dates";
import { loadPortalApprovals } from "./data";

export const metadata: Metadata = { title: "Freigaben" };

type Row = Awaited<ReturnType<typeof loadPortalApprovals>>[number];

function outcome(row: Row): string {
  return [row.approved ? `${row.approved} freigegeben` : null, row.changes ? `${row.changes} mit Änderungswunsch` : null, row.pending ? `${row.pending} offen` : null].filter(Boolean).join(" · ");
}

/**
 * Alle Freigaben des Betrachters über seine Aufträge: was auf eine Entscheidung wartet, zuerst;
 * darunter, was entschieden ist – jede Zeile führt zum Entwurf und zum Beleg.
 */
export default async function PortalApprovalsPage() {
  // `loadPortalApprovals` geht vom Betrachter aus und fragt nur in seinen Aufträgen (`portalOrderScope`).
  const rows = await loadPortalApprovals();
  const now = today();
  const open = rows.filter((r) => r.status === "OPEN").sort((a, b) => (a.dueDate?.getTime() ?? Infinity) - (b.dueDate?.getTime() ?? Infinity));
  const done = rows.filter((r) => r.status === "COMPLETED");

  return (
    <div className="max-w-3xl">
      <Link href="/portal" className="-ml-1 inline-flex h-8 items-center gap-1.5 rounded-sm px-1 text-base text-ink-mute hover:text-ink">
        <Icon name="arrow-left" size={13} />
        Übersicht
      </Link>
      <h1 className="mt-3 text-2xl sm:text-3xl">Freigaben</h1>
      <p className="mt-1 text-md text-ink-soft">Entwürfe, die wir Ihnen zur Entscheidung vorlegen. Jede Freigabe gilt für genau die Version, die Sie gesehen haben.</p>

      {rows.length === 0 ? (
        <div className="mt-6">
          <EmptyState icon="eye" title="Noch nichts zur Freigabe">
            Sobald wir Ihnen einen Entwurf vorlegen, finden Sie ihn hier – und wir benachrichtigen Sie per E-Mail.
          </EmptyState>
        </div>
      ) : (
        <>
          <section aria-labelledby="offen" className="mt-7">
            <h2 id="offen" className="text-md">
              Wartet auf eine Entscheidung
            </h2>
            {open.length === 0 ? (
              <p className="mt-2 border-y border-line py-3 text-base text-ink-mute">Im Moment liegt nichts zur Entscheidung vor.</p>
            ) : (
              <ul className="mt-2 border-t border-line">
                {open.map((row) => {
                  const overdue = row.dueDate !== null && daysBetween(now, row.dueDate) < 0;
                  return (
                    <li key={row.id} className="border-b border-line">
                      <Link href={`/portal/freigaben/${row.id}`} className="group -mx-2 flex min-h-14 items-start gap-3 rounded-md px-2 py-3 hover:bg-sheet">
                        <span className="min-w-0 flex-1">
                          <span className="block font-medium text-ink [overflow-wrap:anywhere] group-hover:underline group-hover:decoration-line-strong group-hover:underline-offset-4">{row.title}</span>
                          <span className="mt-0.5 block text-sm text-ink-mute">
                            <span className="[overflow-wrap:anywhere]">{row.order.title}</span>
                            {row.total > 1 ? ` · ${row.total - row.pending} von ${row.total} entschieden` : ""}
                            {!row.canApprove ? " · zur Information" : ""}
                          </span>
                          {row.dueDate && (
                            <span className={`num mt-0.5 block whitespace-normal text-sm ${overdue ? "font-medium text-red" : "text-ink-soft"}`}>
                              {overdue ? "Frist abgelaufen · erbeten" : "Erbeten"} bis {formatDayWeekday(row.dueDate)} · {relativeDay(row.dueDate, now)}
                            </span>
                          )}
                        </span>
                        <Icon name="chevron-right" size={14} className="mt-1 flex-none text-ink-faint group-hover:text-ink" />
                      </Link>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          {done.length > 0 && (
            <section aria-labelledby="entschieden" className="mt-9">
              <h2 id="entschieden" className="text-md">
                Entschieden
              </h2>
              <ul className="mt-2 border-t border-line">
                {done.map((row) => (
                  <li key={row.id} className="border-b border-line">
                    <Link href={`/portal/freigaben/${row.id}`} className="group -mx-2 flex min-h-14 items-start gap-3 rounded-md px-2 py-3 hover:bg-sheet">
                      <span className="min-w-0 flex-1">
                        <span className="block font-medium text-ink [overflow-wrap:anywhere] group-hover:underline group-hover:decoration-line-strong group-hover:underline-offset-4">{row.title}</span>
                        <span className="mt-0.5 block text-sm text-ink-mute">
                          <span className="[overflow-wrap:anywhere]">{row.order.title}</span>
                          {row.completedAt && <span className="num"> · {formatDay(toDay(row.completedAt))}</span>}
                        </span>
                        <span className="mt-1 block">
                          <State tone={row.changes > 0 ? "bad" : "ok"}>{outcome(row)}</State>
                        </span>
                      </span>
                      <Icon name="chevron-right" size={14} className="mt-1 flex-none text-ink-faint group-hover:text-ink" />
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </>
      )}
    </div>
  );
}
