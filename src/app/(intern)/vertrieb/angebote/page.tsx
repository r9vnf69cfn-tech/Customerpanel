import type { Metadata } from "next";
import Link from "next/link";
import { FilterBar, FilterReset, FilterSearch, FilterSelect } from "@/components/ui/filter-bar";
import { Icon } from "@/components/ui/icons";
import { EmptyState, Money, PageHeader, Pagination, State } from "@/components/ui/page";
import { Avatar } from "@/components/ui/person";
import { SavedViews } from "@/components/ui/saved-views";
import { formatDay, formatDayShort, relativeDay, toDay, today as todayFn } from "@/lib/dates";
import { db } from "@/lib/db";
import { plural } from "@/lib/format";
import { QUOTE_STATUS } from "@/lib/labels";
import { hrefWith, pageParam, param, queryString, type RawParams } from "@/lib/params";
import { can, requirePermission } from "@/lib/session";
import type { Prisma } from "@/generated/prisma/client";
import { SalesNav } from "../nav";
import { leadingVersion, quoteScope, versionAmounts } from "./data";

export const metadata: Metadata = { title: "Angebote" };

const PAGE_SIZE = 25;
const STATES = ["DRAFT", "SENT", "ACCEPTED", "DECLINED", "EXPIRED", "WITHDRAWN"] as const;

export default async function QuotesPage({ searchParams }: { searchParams: Promise<RawParams> }) {
  const user = await requirePermission("sales.view");
  const params = await searchParams;
  const q = param(params, "q");
  const status = param(params, "status");
  const owner = param(params, "verantwortlich");
  const page = pageParam(params);
  const today = todayFn();

  const where: Prisma.QuoteWhereInput = {
    AND: [
      quoteScope(user),
      status === "alle" ? {} : status && (STATES as readonly string[]).includes(status) ? { status: status as (typeof STATES)[number] } : { status: { in: ["DRAFT", "SENT"] } },
      owner === "ich" ? { ownerId: user.id } : owner ? { ownerId: owner } : {},
      q ? { OR: [{ number: { contains: q, mode: "insensitive" } }, { title: { contains: q, mode: "insensitive" } }, { company: { name: { contains: q, mode: "insensitive" } } }] } : {},
    ],
  };

  const [total, quotes, ownerIds] = await Promise.all([
    db.quote.count({ where }),
    db.quote.findMany({
      where,
      orderBy: [{ updatedAt: "desc" }, { number: "desc" }],
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      include: {
        company: { select: { name: true } },
        versions: { orderBy: { versionNo: "desc" }, include: { items: true, questions: { where: { answer: null }, select: { id: true } } } },
        orders: { select: { id: true, number: true } },
      },
    }),
    db.quote.findMany({ where: { ...quoteScope(user), ownerId: { not: null } }, distinct: ["ownerId"], select: { ownerId: true } }),
  ]);
  const people = await db.user.findMany({ where: { id: { in: ownerIds.map((o) => o.ownerId!).filter(Boolean) } }, select: { id: true, name: true }, orderBy: { name: "asc" } });
  const nameOf = new Map(people.map((p) => [p.id, p.name]));

  const current = queryString(params);
  const filtered = !!(q || status || owner);
  const mayCreate = can(user, "sales.manage");

  return (
    <div>
      <SalesNav />
      <PageHeader
        title="Angebote"
        description="Jedes Angebot hat Fassungen. Was versandt ist, bleibt unverändert – Änderungen entstehen als neue Version."
        actions={
          mayCreate && (
            <Link href="/vertrieb/angebote/neu" className="btn btn-primary">
              <Icon name="plus" size={14} /> Angebot anlegen
            </Link>
          )
        }
      />
      <div className="mb-4 space-y-3">
        <SavedViews
          scope="angebote"
          basePath="/vertrieb/angebote"
          userId={user.id}
          currentQuery={current}
          presets={[
            { name: "Offene", query: "" },
            { name: "Meine", query: "verantwortlich=ich" },
            { name: "Angenommene", query: "status=ACCEPTED" },
            { name: "Alle", query: "status=alle" },
          ]}
        />
        <FilterBar label="Angebote filtern">
          <FilterSearch placeholder="Nummer, Titel oder Kunde" defaultValue={q} />
          <FilterSelect name="status" label="Zustand" defaultValue={status} allLabel="Offene" options={[...STATES.map((value) => ({ value, label: QUOTE_STATUS[value].label })), { value: "alle", label: "Alle Zustände" }]} />
          <FilterSelect name="verantwortlich" label="Verantwortlich" defaultValue={owner} allLabel="Alle Verantwortlichen" options={[{ value: "ich", label: "Meine Angebote" }, ...people.map((p) => ({ value: p.id, label: p.name }))]} />
          <FilterReset href="/vertrieb/angebote" active={filtered} />
        </FilterBar>
      </div>

      {quotes.length === 0 ? (
        <EmptyState
          icon="file"
          title={filtered ? "Kein Angebot passt zu dieser Auswahl." : "Kein offenes Angebot."}
          action={
            !filtered && mayCreate ? (
              <Link href="/vertrieb/angebote/neu" className="btn btn-secondary btn-sm">
                Angebot anlegen
              </Link>
            ) : undefined
          }
        >
          {filtered ? "Ändern Sie die Filter oder setzen Sie sie zurück." : "Ein Angebot entsteht aus einer Anfrage oder direkt für einen bestehenden Kunden."}
        </EmptyState>
      ) : (
        <>
          <div className="hidden grid-cols-[minmax(0,5fr)_minmax(0,3fr)_8.5rem_8.5rem] gap-x-5 border-b border-line-strong pb-1.5 lg:grid">
            <span className="label">Angebot</span>
            <span className="label">Stand</span>
            <span className="label text-right">Einmalig netto</span>
            <span className="label text-right">Monatlich netto</span>
          </div>
          <ul>
            {quotes.map((quote) => {
              const lead = leadingVersion(quote.versions);
              const draft = quote.versions.find((v) => v.status === "DRAFT");
              const amounts = lead ? versionAmounts(lead) : null;
              const state = QUOTE_STATUS[quote.status];
              const openQuestions = quote.versions.reduce((sum, v) => sum + v.questions.length, 0);
              const expired = quote.status === "SENT" && !!lead?.validUntil && lead.validUntil < today;
              const ownerName = quote.ownerId ? nameOf.get(quote.ownerId) : null;
              return (
                <li key={quote.id} className="border-b border-line">
                  <Link href={`/vertrieb/angebote/${quote.id}`} className="grid gap-x-5 gap-y-1.5 py-3 hover:bg-ink/[0.025] focus-visible:bg-ink/[0.025] lg:grid-cols-[minmax(0,5fr)_minmax(0,3fr)_8.5rem_8.5rem] lg:items-baseline">
                    <div className="min-w-0">
                      <p className="flex items-baseline gap-2">
                        <span className="label num flex-none">{quote.number}</span>
                        {lead && <span className="label font-normal normal-case tracking-normal text-ink-mute">Version {lead.versionNo}</span>}
                      </p>
                      <p className="mt-0.5 font-semibold text-ink [overflow-wrap:anywhere]">{quote.title}</p>
                      <p className="flex items-center gap-1.5 text-sm text-ink-mute">
                        <span className="min-w-0 [overflow-wrap:anywhere]">{quote.company.name}</span>
                        {ownerName && (
                          <>
                            <span aria-hidden="true">·</span>
                            <Avatar name={ownerName} size={16} />
                            <span className="flex-none">{ownerName}</span>
                          </>
                        )}
                      </p>
                    </div>
                    <div className="min-w-0 text-sm">
                      <State tone={expired ? "bad" : state.tone}>{expired ? "Gültigkeit abgelaufen" : state.label}</State>
                      <p className="num mt-0.5 text-ink-mute [overflow-wrap:anywhere]">
                        {quote.status === "SENT" && lead?.validUntil && (
                          <span className={expired ? "font-medium text-red" : ""}>
                            gültig bis {formatDayShort(lead.validUntil)} · {relativeDay(lead.validUntil, today)}
                          </span>
                        )}
                        {quote.status === "DRAFT" && lead && <>angelegt am {formatDay(toDay(lead.createdAt))}</>}
                        {quote.status === "ACCEPTED" && lead?.acceptedAt && (
                          <>
                            am {formatDay(toDay(lead.acceptedAt))}
                            {lead.acceptedByName ? ` von ${lead.acceptedByName}` : ""}
                            {quote.orders[0] ? ` · Auftrag ${quote.orders[0].number}` : ""}
                          </>
                        )}
                        {quote.status === "DECLINED" && lead?.declinedAt && <>am {formatDay(toDay(lead.declinedAt))}</>}
                        {quote.status === "EXPIRED" && lead?.validUntil && <>war gültig bis {formatDay(lead.validUntil)}</>}
                      </p>
                      {draft && lead && draft.id !== lead.id && <p className="text-ink-mute">Version {draft.versionNo} ist in Arbeit</p>}
                      {openQuestions > 0 && (
                        <p className="font-medium text-amber">
                          {plural(openQuestions, "offene Rückfrage", "offene Rückfragen")}
                        </p>
                      )}
                    </div>
                    <p className="flex items-baseline justify-between gap-3 text-sm lg:block lg:text-right lg:text-base">
                      <span className="text-ink-mute lg:hidden">Einmalig netto</span>
                      {amounts && amounts.oneTimeNetCents > 0 ? <Money cents={amounts.oneTimeNetCents} className="font-medium" /> : <span className="text-ink-mute">–</span>}
                    </p>
                    <p className="flex items-baseline justify-between gap-3 text-sm lg:block lg:text-right lg:text-base">
                      <span className="text-ink-mute lg:hidden">Monatlich netto</span>
                      {amounts && amounts.monthlyNetCents > 0 ? <Money cents={amounts.monthlyNetCents} className="font-medium" /> : <span className="text-ink-mute">–</span>}
                    </p>
                  </Link>
                </li>
              );
            })}
          </ul>
          <Pagination page={page} pageSize={PAGE_SIZE} total={total} hrefFor={(p) => hrefWith("/vertrieb/angebote", params, { seite: p === 1 ? null : p })} />
        </>
      )}
    </div>
  );
}
