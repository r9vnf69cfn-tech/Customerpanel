import type { Metadata } from "next";
import Link from "next/link";
import { FilterBar, FilterReset, FilterSearch, FilterSelect } from "@/components/ui/filter-bar";
import { Icon } from "@/components/ui/icons";
import { EmptyState, PageHeader, Pagination, State } from "@/components/ui/page";
import { Avatar } from "@/components/ui/person";
import { SavedViews } from "@/components/ui/saved-views";
import { formatDayShort, toDay, today as todayFn } from "@/lib/dates";
import { db } from "@/lib/db";
import type { Prisma } from "@/generated/prisma/client";
import { TICKET_CLASS, TICKET_PRIORITY, TICKET_STATUS } from "@/lib/labels";
import { hrefWith, pageParam, param, queryString, type RawParams } from "@/lib/params";
import { requirePermission } from "@/lib/session";
import { ticketClass, TICKET_OPEN_STATUSES } from "@/lib/site-labels";
import { siteScope, supportReminders, ticketScope } from "@/server/support";
import { SupportNav } from "./nav";

export const metadata: Metadata = { title: "Support" };

const PAGE_SIZE = 25;
const PRIORITY_RANK: Record<string, number> = { URGENT: 0, HIGH: 1, NORMAL: 2, LOW: 3 };

/** Tickets: was offen ist, wie es eingeordnet ist und wer es bearbeitet. */
export default async function SupportPage({ searchParams }: { searchParams: Promise<RawParams> }) {
  const user = await requirePermission("support.manage");
  const params = await searchParams;
  const q = param(params, "q");
  const status = param(params, "status");
  const priority = param(params, "prio");
  const cls = param(params, "einordnung");
  const assignee = param(params, "zustaendig");
  const page = pageParam(params);
  const today = todayFn();

  const scope = ticketScope(user);
  const where: Prisma.TicketWhereInput = {
    AND: [
      scope,
      status === "alle" ? {} : status && status in TICKET_STATUS ? { status } : { status: { in: [...TICKET_OPEN_STATUSES] } },
      priority && priority in TICKET_PRIORITY ? { priority } : {},
      cls === "INCLUDED_MAINTENANCE" ? { classification: { in: ["INCLUDED_MAINTENANCE", "INCLUDED"] } } : cls && cls in TICKET_CLASS ? { classification: cls } : {},
      assignee === "ich" ? { assigneeId: user.id } : assignee === "niemand" ? { assigneeId: null } : assignee ? { assigneeId: assignee } : {},
      q ? { OR: [{ number: { contains: q, mode: "insensitive" } }, { title: { contains: q, mode: "insensitive" } }, { url: { contains: q, mode: "insensitive" } }, { company: { is: { name: { contains: q, mode: "insensitive" } } } }] } : {},
    ],
  };

  const [total, tickets, openCount, staff, reminders] = await Promise.all([
    db.ticket.count({ where }),
    db.ticket.findMany({
      where,
      orderBy: [{ updatedAt: "desc" }, { number: "desc" }],
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      include: { company: { select: { name: true } }, managedSite: { select: { name: true } }, order: { select: { number: true } } },
    }),
    db.ticket.count({ where: { AND: [scope, { status: { in: [...TICKET_OPEN_STATUSES] } }] } }),
    db.user.findMany({ where: { active: true, role: { not: "CLIENT" } }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
    supportReminders(siteScope(user), today),
  ]);
  const nameOf = new Map(staff.map((u) => [u.id, u.name]));
  // Innerhalb einer Seite stehen dringende Tickets oben.
  const sorted = [...tickets].sort((a, b) => (PRIORITY_RANK[a.priority] ?? 2) - (PRIORITY_RANK[b.priority] ?? 2));
  const current = queryString(params);
  const filtered = !!(q || status || priority || cls || assignee);

  return (
    <div>
      <PageHeader
        title="Support"
        description="Anliegen zu betreuten Websites: einordnen, bearbeiten, dem Kunden bewusst antworten."
        actions={
          <Link href="/support/neu" className="btn btn-primary btn-sm">
            <Icon name="plus" size={12} /> Ticket anlegen
          </Link>
        }
      />
      <SupportNav openTickets={openCount} reminders={reminders.length} />
      <div className="mb-4 space-y-3">
        <SavedViews
          scope="support"
          basePath="/support"
          userId={user.id}
          currentQuery={current}
          presets={[
            { name: "Offene", query: "" },
            { name: "Meine", query: "zustaendig=ich" },
            { name: "Nicht eingeordnet", query: "einordnung=UNCLASSIFIED" },
            { name: "Wartet auf Kunde", query: "status=WAITING_CUSTOMER" },
            { name: "Alle", query: "status=alle" },
          ]}
        />
        <FilterBar label="Tickets filtern">
          <FilterSearch placeholder="Nummer, Titel, Adresse oder Kunde" defaultValue={q} />
          <FilterSelect name="status" label="Zustand" defaultValue={status} allLabel="Offene" options={[...Object.entries(TICKET_STATUS).map(([value, s]) => ({ value, label: s.label })), { value: "alle", label: "Alle Zustände" }]} />
          <FilterSelect name="einordnung" label="Einordnung" defaultValue={cls} allLabel="Jede Einordnung" options={Object.entries(TICKET_CLASS).map(([value, label]) => ({ value, label }))} />
          <FilterSelect name="prio" label="Priorität" defaultValue={priority} allLabel="Jede Priorität" options={Object.entries(TICKET_PRIORITY).map(([value, p]) => ({ value, label: p.label }))} />
          <FilterSelect name="zustaendig" label="Zuständig" defaultValue={assignee} allLabel="Alle Zuständigen" options={[{ value: "ich", label: "Meine Tickets" }, { value: "niemand", label: "Noch niemand" }, ...staff.map((u) => ({ value: u.id, label: u.name }))]} />
          <FilterReset href="/support" active={filtered} />
        </FilterBar>
      </div>

      {tickets.length === 0 ? (
        <EmptyState icon="wrench" title={filtered ? "Kein Ticket passt zu dieser Auswahl." : "Kein offenes Ticket."} action={filtered ? undefined : <Link href="/support/neu" className="btn btn-secondary">Ticket anlegen</Link>}>
          {filtered ? "Ändern Sie die Filter oder setzen Sie sie zurück." : "Tickets entstehen, wenn ein Kunde im Portal ein Anliegen meldet – oder wenn Sie eines für ihn anlegen."}
        </EmptyState>
      ) : (
        <>
          <div className="hidden grid-cols-[minmax(0,6fr)_minmax(0,3fr)_6.5rem_minmax(0,2fr)_9.5rem_6.5rem] gap-x-5 border-b border-line-strong pb-1.5 lg:grid">
            <span className="label">Ticket</span>
            <span className="label">Einordnung</span>
            <span className="label">Priorität</span>
            <span className="label">Zuständig</span>
            <span className="label">Zustand</span>
            <span className="label">Zuletzt</span>
          </div>
          <ul>
            {sorted.map((t) => {
              const state = TICKET_STATUS[t.status] ?? TICKET_STATUS.NEW;
              const prio = TICKET_PRIORITY[t.priority] ?? TICKET_PRIORITY.NORMAL;
              const klass = ticketClass(t.classification);
              const owner = t.assigneeId ? nameOf.get(t.assigneeId) : null;
              return (
                <li key={t.id} className="border-b border-line">
                  <Link href={`/support/${t.id}`} className="grid gap-x-5 gap-y-1 py-3 hover:bg-ink/[0.025] focus-visible:bg-ink/[0.025] lg:grid-cols-[minmax(0,6fr)_minmax(0,3fr)_6.5rem_minmax(0,2fr)_9.5rem_6.5rem] lg:items-baseline">
                    <div className="min-w-0">
                      <p className="label num">{t.number}</p>
                      <p className="mt-0.5 font-semibold text-ink [overflow-wrap:anywhere]">{t.title}</p>
                      <p className="text-sm text-ink-mute [overflow-wrap:anywhere]">
                        {t.company.name}
                        {t.managedSite ? ` · ${t.managedSite.name}` : t.order ? ` · ${t.order.number}` : ""}
                        {t.reporterLabel ? ` · gemeldet von ${t.reporterLabel}` : ""}
                      </p>
                    </div>
                    <p className={`min-w-0 text-sm [overflow-wrap:anywhere] ${klass === "UNCLASSIFIED" ? "text-amber" : "text-ink-soft"}`}>{TICKET_CLASS[klass]}</p>
                    <div className="text-sm">
                      {t.priority === "NORMAL" || t.priority === "LOW" ? <span className="text-ink-mute">{prio.label}</span> : <State tone={prio.tone}>{prio.label}</State>}
                    </div>
                    <div className="flex min-w-0 items-center gap-1.5 text-sm text-ink-soft">
                      {owner ? (
                        <>
                          <Avatar name={owner} size={16} />
                          <span className="min-w-0 [overflow-wrap:anywhere]">{owner}</span>
                        </>
                      ) : (
                        <span className="text-ink-mute">noch niemand</span>
                      )}
                    </div>
                    <div className="text-sm">
                      <State tone={state.tone}>{state.label}</State>
                    </div>
                    <p className="num text-sm text-ink-mute">
                      <span className="lg:hidden">zuletzt </span>
                      {formatDayShort(toDay(t.updatedAt))}
                    </p>
                  </Link>
                </li>
              );
            })}
          </ul>
          <Pagination page={page} pageSize={PAGE_SIZE} total={total} hrefFor={(p) => hrefWith("/support", params, { seite: p === 1 ? null : p })} />
        </>
      )}
    </div>
  );
}
