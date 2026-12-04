import type { Metadata } from "next";
import Link from "next/link";
import { FilterBar, FilterReset, FilterSearch, FilterSelect } from "@/components/ui/filter-bar";
import { EmptyState, PageHeader, Pagination, State } from "@/components/ui/page";
import { Avatar } from "@/components/ui/person";
import { SavedViews } from "@/components/ui/saved-views";
import { orderScope } from "@/lib/access";
import { formatDayShort, relativeDay, today as todayFn } from "@/lib/dates";
import { db } from "@/lib/db";
import { ORDER_KIND, ORDER_STATUS } from "@/lib/labels";
import { hrefWith, pageParam, param, queryString, type RawParams } from "@/lib/params";
import { can, requireStaff } from "@/lib/session";
import { openBlockers } from "@/server/blockers";
import type { Prisma } from "@/generated/prisma/client";

export const metadata: Metadata = { title: "Aufträge" };

const PAGE_SIZE = 25;
const OPEN = ["PREPARING", "ACTIVE", "PAUSED"] as const;

export default async function OrdersPage({ searchParams }: { searchParams: Promise<RawParams> }) {
  const user = await requireStaff();
  const params = await searchParams;
  const q = param(params, "q");
  const status = param(params, "status");
  const kind = param(params, "art");
  const lead = param(params, "verantwortlich");
  const page = pageParam(params);
  const today = todayFn();

  const where: Prisma.OrderWhereInput = {
    AND: [
      orderScope(user),
      // Archivierte Aufträge stehen nicht in der Liste (Einstellungen → Daten → Archiv); nichts ist gelöscht.
      { archivedAt: null },
      status === "alle" ? {} : status && status in ORDER_STATUS ? { status: status as keyof typeof ORDER_STATUS as Prisma.OrderWhereInput["status"] } : { status: { in: [...OPEN] } },
      kind && kind in ORDER_KIND ? { kind: kind as Prisma.OrderWhereInput["kind"] } : {},
      lead === "ich" ? { OR: [{ leadUserId: user.id }, { members: { some: { userId: user.id } } }] } : lead ? { leadUserId: lead } : {},
      q ? { OR: [{ number: { contains: q, mode: "insensitive" } }, { title: { contains: q, mode: "insensitive" } }, { company: { name: { contains: q, mode: "insensitive" } } }] } : {},
    ],
  };

  const [total, orders, leads] = await Promise.all([
    db.order.count({ where }),
    db.order.findMany({
      where,
      orderBy: [{ nextStepDue: { sort: "asc", nulls: "last" } }, { number: "desc" }],
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      include: {
        company: { select: { name: true } },
        leadUser: { select: { id: true, name: true } },
        milestones: { where: { status: "PLANNED", plannedDate: { not: null } }, orderBy: { plannedDate: "asc" }, take: 1 },
      },
    }),
    db.user.findMany({ where: { ledOrders: { some: orderScope(user) } }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
  ]);
  const blockers = orders.length ? await openBlockers(db, { orderIds: orders.map((o) => o.id) }) : [];
  const waitingOf = (orderId: string) => {
    const causes = [...new Map(blockers.filter((b) => b.orderId === orderId).map((b) => [b.href, b])).values()];
    return { agency: causes.filter((b) => b.waitingOn === "AGENCY").length, client: causes.filter((b) => b.waitingOn === "CLIENT").length };
  };

  const current = queryString(params);
  const filtered = !!(q || status || kind || lead);

  return (
    <div>
      <PageHeader
        title="Aufträge"
        description="Jede Akte zeigt, was vereinbart ist, was als Nächstes ansteht und was fehlt."
        actions={
          can(user, "orders.manage") ? (
            <Link href="/auftraege/neu" className="btn btn-primary btn-sm">
              Neuer Auftrag
            </Link>
          ) : undefined
        }
      />
      <div className="mb-4 space-y-3">
        <SavedViews
          scope="auftraege"
          basePath="/auftraege"
          userId={user.id}
          currentQuery={current}
          presets={[
            { name: "Laufende", query: "" },
            { name: "Meine", query: "verantwortlich=ich" },
            { name: "Abgeschlossene", query: "status=COMPLETED" },
            { name: "Alle", query: "status=alle" },
          ]}
        />
        <FilterBar label="Aufträge filtern">
          <FilterSearch placeholder="Nummer, Titel oder Kunde" defaultValue={q} />
          <FilterSelect name="status" label="Zustand" defaultValue={status} allLabel="Laufende" options={[...Object.entries(ORDER_STATUS).map(([value, s]) => ({ value, label: s.label })), { value: "alle", label: "Alle Zustände" }]} />
          <FilterSelect name="art" label="Art" defaultValue={kind} allLabel="Jede Art" options={Object.entries(ORDER_KIND).map(([value, label]) => ({ value, label }))} />
          <FilterSelect name="verantwortlich" label="Verantwortlich" defaultValue={lead} allLabel="Alle Verantwortlichen" options={[{ value: "ich", label: "Meine Aufträge" }, ...leads.map((l) => ({ value: l.id, label: l.name }))]} />
          <FilterReset href="/auftraege" active={filtered} />
        </FilterBar>
      </div>

      {orders.length === 0 ? (
        <EmptyState icon="folder" title={filtered ? "Kein Auftrag passt zu dieser Auswahl." : "Noch kein laufender Auftrag."}>
          {filtered ? "Ändern Sie die Filter oder setzen Sie sie zurück." : "Aufträge entstehen, sobald ein Kunde ein Angebot annimmt."}
        </EmptyState>
      ) : (
        <>
          <div className="hidden grid-cols-[minmax(0,5fr)_minmax(0,4fr)_minmax(0,3fr)_9rem_8rem] gap-x-5 border-b border-line-strong pb-1.5 lg:grid">
            <span className="label">Auftrag</span>
            <span className="label">Nächster Schritt</span>
            <span className="label">Nächster Meilenstein</span>
            <span className="label">Wer wartet</span>
            <span className="label">Zustand</span>
          </div>
          <ul>
            {orders.map((order) => {
              const waiting = waitingOf(order.id);
              const milestone = order.milestones[0];
              const state = ORDER_STATUS[order.status];
              const stepLate = !!order.nextStepDue && order.nextStepDue < today;
              const milestoneLate = !!milestone?.plannedDate && milestone.plannedDate < today;
              return (
                <li key={order.id} className="border-b border-line">
                  <Link href={`/auftraege/${order.id}`} className="grid gap-x-5 gap-y-1.5 py-3 hover:bg-ink/[0.025] focus-visible:bg-ink/[0.025] lg:grid-cols-[minmax(0,5fr)_minmax(0,4fr)_minmax(0,3fr)_11rem_7rem] lg:items-baseline">
                    <div className="min-w-0">
                      <p className="flex items-baseline gap-2">
                        <span className="label num flex-none">{order.number}</span>
                        <span className="label hidden truncate font-normal normal-case tracking-normal text-ink-mute sm:inline">{ORDER_KIND[order.kind]}</span>
                      </p>
                      <p className="mt-0.5 font-semibold text-ink [overflow-wrap:anywhere]">{order.title}</p>
                      <p className="flex items-center gap-1.5 text-sm text-ink-mute">
                        <span className="min-w-0 [overflow-wrap:anywhere]">{order.company.name}</span>
                        {order.leadUser && (
                          <>
                            <span aria-hidden="true">·</span>
                            <Avatar name={order.leadUser.name} size={16} />
                            <span className="flex-none">{order.leadUser.name}</span>
                          </>
                        )}
                      </p>
                    </div>
                    <div className="min-w-0 text-sm">
                      {order.nextStep ? (
                        <>
                          <p className="text-ink [overflow-wrap:anywhere]">{order.nextStep}</p>
                          {order.nextStepDue && (
                            <p className={`num ${stepLate ? "font-medium text-red" : "text-ink-mute"}`}>
                              bis {formatDayShort(order.nextStepDue)} · {relativeDay(order.nextStepDue, today)}
                            </p>
                          )}
                        </>
                      ) : (
                        <p className="text-ink-mute">{order.status === "ACTIVE" ? "Kein nächster Schritt festgelegt" : "–"}</p>
                      )}
                    </div>
                    <div className="min-w-0 text-sm">
                      {milestone ? (
                        <>
                          <p className="text-ink [overflow-wrap:anywhere]">
                            <span className="text-ink-mute lg:hidden">Meilenstein: </span>
                            {milestone.title}
                          </p>
                          <p className={`num ${milestoneLate ? "font-medium text-red" : "text-ink-mute"}`}>
                            {formatDayShort(milestone.plannedDate)} · {relativeDay(milestone.plannedDate, today)}
                          </p>
                        </>
                      ) : (
                        <p className="hidden text-ink-mute lg:block">–</p>
                      )}
                    </div>
                    <div className="flex flex-wrap gap-x-3 text-sm lg:block">
                      {waiting.agency > 0 && <State tone="info">Kunde wartet auf uns · {waiting.agency}</State>}
                      {waiting.client > 0 && <State tone="warn" className="lg:mt-0.5 lg:flex">Wir warten · {waiting.client}</State>}
                      {waiting.agency + waiting.client === 0 && <span className="hidden text-ink-mute lg:inline">niemand</span>}
                    </div>
                    <div className="text-sm">
                      <State tone={state.tone}>{state.label}</State>
                    </div>
                  </Link>
                </li>
              );
            })}
          </ul>
          <Pagination page={page} pageSize={PAGE_SIZE} total={total} hrefFor={(p) => hrefWith("/auftraege", params, { seite: p === 1 ? null : p })} />
        </>
      )}
    </div>
  );
}
