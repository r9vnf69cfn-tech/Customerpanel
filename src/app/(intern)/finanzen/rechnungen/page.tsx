import type { Metadata } from "next";
import Link from "next/link";
import { Dialog } from "@/components/ui/dialog";
import { FilterBar, FilterReset, FilterSearch, FilterSelect } from "@/components/ui/filter-bar";
import { Icon } from "@/components/ui/icons";
import { EmptyState, PageHeader, Pagination, State } from "@/components/ui/page";
import { SavedViews } from "@/components/ui/saved-views";
import { companyScope, orderScope } from "@/lib/access";
import { formatDay, today as todayFn, toDay } from "@/lib/dates";
import { db } from "@/lib/db";
import { plural } from "@/lib/format";
import { INVOICE_TYPE } from "@/lib/labels";
import { formatMoney } from "@/lib/money";
import { hrefWith, pageParam, param, paramOf, queryString, type RawParams } from "@/lib/params";
import { hasPermission } from "@/lib/permissions";
import { requirePermission } from "@/lib/session";
import type { Prisma } from "@/generated/prisma/client";
import { invoiceState, openOf, reminderLabel } from "../lib";
import { FinanceNav } from "../nav";
import { invoiceScope } from "../scope";
import { NewInvoiceForm } from "./new-invoice";

export const metadata: Metadata = { title: "Rechnungen" };

const PAGE_SIZE = 25;
const OPEN = ["ISSUED", "PARTIALLY_PAID"] as const;
const STATES = ["", "offen", "ueberfaellig", "entwurf", "bezahlt", "storniert", "alle"] as const;
type StateFilter = (typeof STATES)[number];

// Beleg · Kunde und Auftrag · Datum · Fällig · Brutto · Offen · Zustand
const COLS = "lg:grid-cols-[minmax(0,5fr)_minmax(0,5fr)_5.5rem_7rem_7.5rem_7.5rem_12.5rem]";

function stateWhere(state: StateFilter, today: Date): Prisma.InvoiceWhereInput {
  switch (state) {
    case "alle":
      return {};
    case "entwurf":
      return { status: "DRAFT" };
    case "offen":
      return { status: { in: [...OPEN] } };
    case "ueberfaellig":
      return { status: { in: [...OPEN] }, dueDate: { lt: today } };
    case "bezahlt":
      return { status: "PAID", type: { not: "CANCELLATION" }, grossCents: { gte: 0 } };
    case "storniert":
      return { OR: [{ status: "CANCELLED" }, { type: "CANCELLATION" }] };
    default:
      return { status: { in: ["DRAFT", ...OPEN] } };
  }
}

export default async function InvoicesPage({ searchParams }: { searchParams: Promise<RawParams> }) {
  const user = await requirePermission("finance.view");
  const params = await searchParams;
  const q = param(params, "q");
  const state = paramOf(params, "zustand", STATES, "");
  const type = param(params, "art");
  const company = param(params, "kunde");
  const page = pageParam(params);
  const today = todayFn();
  const canPrepare = hasPermission(user, "finance.prepare");

  const where: Prisma.InvoiceWhereInput = {
    AND: [
      invoiceScope(user),
      stateWhere(state, today),
      type && type in INVOICE_TYPE ? { type: type as Prisma.InvoiceWhereInput["type"] } : {},
      company ? { companyId: company } : {},
      q
        ? {
            OR: [
              { number: { contains: q, mode: "insensitive" } },
              { title: { contains: q, mode: "insensitive" } },
              { company: { name: { contains: q, mode: "insensitive" } } },
              { order: { number: { contains: q, mode: "insensitive" } } },
              { lines: { some: { title: { contains: q, mode: "insensitive" } } } },
            ],
          }
        : {},
    ],
  };
  const working = state === "" || state === "offen" || state === "ueberfaellig" || state === "entwurf";

  const [total, invoices, openSum, overdueSum, companies, newCompanies] = await Promise.all([
    db.invoice.count({ where }),
    db.invoice.findMany({
      where,
      orderBy: working ? [{ dueDate: { sort: "asc", nulls: "first" } }, { createdAt: "desc" }] : [{ issueDate: { sort: "desc", nulls: "first" } }, { number: "desc" }, { createdAt: "desc" }],
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      include: {
        company: { select: { name: true } },
        order: { select: { number: true, title: true } },
        lines: { where: { kind: "ITEM" }, orderBy: { sortOrder: "asc" }, take: 1, select: { title: true } },
        reminders: { orderBy: { level: "desc" }, take: 1, select: { level: true, sentAt: true, createdAt: true } },
        _count: { select: { lines: { where: { kind: "ITEM" } } } },
      },
    }),
    db.invoice.aggregate({ where: { AND: [where, { status: { in: [...OPEN] } }] }, _sum: { grossCents: true, paidCents: true, creditedCents: true }, _count: true }),
    db.invoice.aggregate({ where: { AND: [where, { status: { in: [...OPEN] }, dueDate: { lt: today } }] }, _sum: { grossCents: true, paidCents: true, creditedCents: true }, _count: true }),
    db.company.findMany({ where: { invoices: { some: invoiceScope(user) } }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
    canPrepare
      ? db.company.findMany({
          where: { AND: [companyScope(user), { status: { not: "ARCHIVED" } }] },
          select: { id: true, name: true, number: true, orders: { where: orderScope(user), select: { id: true, number: true, title: true }, orderBy: { number: "desc" } } },
          orderBy: { name: "asc" },
        })
      : [],
  ]);
  const sumOpen = (s: typeof openSum) => (s._sum.grossCents ?? 0) - (s._sum.paidCents ?? 0) - (s._sum.creditedCents ?? 0);

  const current = queryString(params);
  const filtered = !!(q || state || type || company);

  return (
    <div>
      <FinanceNav />
      <PageHeader
        title="Rechnungen"
        description="Entwürfe, ausgestellte Belege und was davon noch offen ist."
        actions={
          canPrepare && (
            <Dialog
              trigger={
                <>
                  <Icon name="plus" size={13} /> Freie Rechnung anlegen
                </>
              }
              triggerClassName="btn btn-secondary"
              title="Freie Rechnung anlegen"
              description="Für Leistungen, die in keinem Auftrag vereinbart sind."
            >
              <NewInvoiceForm companies={newCompanies} />
            </Dialog>
          )
        }
      />
      <div className="mb-4 space-y-3">
        <SavedViews
          scope="rechnungen"
          basePath="/finanzen/rechnungen"
          userId={user.id}
          currentQuery={current}
          presets={[
            { name: "Entwürfe und offene", query: "" },
            { name: "Überfällige", query: "zustand=ueberfaellig" },
            { name: "Entwürfe", query: "zustand=entwurf" },
            { name: "Bezahlte", query: "zustand=bezahlt" },
            { name: "Alle", query: "zustand=alle" },
          ]}
        />
        <FilterBar label="Rechnungen filtern">
          <FilterSearch placeholder="Nummer, Kunde, Leistung" defaultValue={q} />
          <FilterSelect
            name="zustand"
            label="Zustand"
            defaultValue={state}
            allLabel="Entwürfe und offene"
            options={[
              { value: "entwurf", label: "Entwürfe" },
              { value: "offen", label: "Offene" },
              { value: "ueberfaellig", label: "Überfällige" },
              { value: "bezahlt", label: "Bezahlte" },
              { value: "storniert", label: "Stornierte und Stornobelege" },
              { value: "alle", label: "Alle Zustände" },
            ]}
          />
          <FilterSelect name="art" label="Art" defaultValue={type} allLabel="Jede Art" options={Object.entries(INVOICE_TYPE).map(([value, label]) => ({ value, label }))} />
          <FilterSelect name="kunde" label="Kunde" defaultValue={company} allLabel="Alle Kunden" options={companies.map((c) => ({ value: c.id, label: c.name }))} />
          <FilterReset href="/finanzen/rechnungen" active={filtered} />
        </FilterBar>
      </div>

      {invoices.length === 0 ? (
        <EmptyState
          icon="receipt"
          title={filtered ? "Kein Beleg passt zu dieser Auswahl." : "Keine Entwürfe und keine offenen Rechnungen."}
          action={
            !filtered && (
              <Link href="/finanzen" className="btn btn-secondary btn-sm">
                Abrechenbare Leistungen ansehen
              </Link>
            )
          }
        >
          {filtered ? "Ändern Sie die Filter oder setzen Sie sie zurück." : "Rechnungen entstehen aus abrechenbaren Leistungen der Aufträge. Bezahlte und stornierte Belege finden Sie über die Ansichten oben."}
        </EmptyState>
      ) : (
        <>
          <div className={`hidden gap-x-5 border-b border-line-strong pb-1.5 lg:grid ${COLS}`}>
            <span className="label">Beleg</span>
            <span className="label">Kunde und Auftrag</span>
            <span className="label">Datum</span>
            <span className="label">Fällig</span>
            <span className="label text-right">Brutto</span>
            <span className="label text-right">Offen</span>
            <span className="label">Zustand</span>
          </div>
          <ul>
            {invoices.map((invoice) => {
              const st = invoiceState(invoice, today);
              const draft = invoice.status === "DRAFT";
              const open = openOf(invoice);
              const more = invoice._count.lines - 1;
              const reminder = invoice.reminders[0];
              const payable = !draft && invoice.type !== "CANCELLATION" && invoice.grossCents > 0;
              return (
                <li key={invoice.id} className="border-b border-line">
                  <Link href={`/finanzen/rechnungen/${invoice.id}`} className={`grid grid-cols-[minmax(0,1fr)_auto] gap-x-5 gap-y-1 py-3 hover:bg-ink/[0.025] focus-visible:bg-ink/[0.025] lg:items-baseline ${COLS}`}>
                    <div className="min-w-0">
                      <p className="flex flex-wrap items-baseline gap-x-2">
                        <span className={`num font-semibold ${draft ? "text-ink-soft" : "text-ink"}`}>{invoice.number ?? "Entwurf"}</span>
                        <span className="text-sm text-ink-mute">{INVOICE_TYPE[invoice.type] ?? invoice.title}</span>
                      </p>
                      <p className="text-sm text-ink-soft [overflow-wrap:anywhere]">
                        {invoice.lines[0]?.title ?? <span className="text-ink-mute">Noch keine Position</span>}
                        {more > 0 && <span className="text-ink-mute"> und {plural(more, "weitere Position", "weitere Positionen")}</span>}
                      </p>
                    </div>
                    <div className="col-span-2 min-w-0 text-sm lg:col-span-1">
                      <p className="text-ink [overflow-wrap:anywhere]">{invoice.company.name}</p>
                      <p className="text-ink-mute [overflow-wrap:anywhere]">{invoice.order ? `${invoice.order.number} · ${invoice.order.title}` : "ohne Auftragsbezug"}</p>
                    </div>
                    {draft ? <p className="hidden text-sm text-ink-mute lg:col-span-2 lg:block">angelegt am {formatDay(toDay(invoice.createdAt))}</p> : <p className="num hidden text-sm lg:block">{formatDay(invoice.issueDate)}</p>}
                    <div className={`col-span-2 flex flex-wrap items-baseline gap-x-2 text-sm lg:col-span-1 ${draft ? "lg:hidden" : "lg:block"}`}>
                      {draft ? (
                        <span className="text-ink-mute">angelegt am {formatDay(toDay(invoice.createdAt))}</span>
                      ) : payable ? (
                        <>
                          <span className="text-ink-mute lg:hidden">vom {formatDay(invoice.issueDate)} · fällig</span>
                          <span className={`num ${st.overdueDays > 0 ? "font-medium text-red" : ""}`}>{formatDay(invoice.dueDate)}</span>
                          {st.overdueDays > 0 && <span className="num text-xs text-red lg:block">seit {plural(st.overdueDays, "Tag", "Tagen")}</span>}
                        </>
                      ) : (
                        <>
                          <span className="text-ink-mute lg:hidden">vom {formatDay(invoice.issueDate)}</span>
                          <span className="hidden text-ink-mute lg:inline">–</span>
                        </>
                      )}
                    </div>
                    <p className="num col-start-2 row-start-1 text-right font-medium lg:col-start-auto lg:row-start-auto lg:font-normal">{formatMoney(invoice.grossCents)}</p>
                    <p className={`num hidden text-right lg:block ${open > 0 ? "font-semibold" : "text-ink-mute"}`}>{payable ? formatMoney(open) : "–"}</p>
                    <div className="col-span-2 flex min-w-0 flex-wrap items-baseline gap-x-3 lg:col-span-1 lg:block">
                      <State tone={st.tone}>{st.label}</State>
                      {open > 0 && invoice.paidCents + invoice.creditedCents > 0 && <p className="num text-xs text-ink-mute lg:hidden">offen {formatMoney(open)}</p>}
                      {open > 0 && reminder && (
                        <p className="text-xs text-ink-mute">
                          {reminderLabel(reminder.level)} am {formatDay(toDay(reminder.sentAt ?? reminder.createdAt))}
                        </p>
                      )}
                      {open > 0 && invoice.remindersPaused && <p className="text-xs text-ink-mute">Erinnerungen pausiert</p>}
                    </div>
                  </Link>
                </li>
              );
            })}
          </ul>
          <p className="mt-3 text-sm text-ink-mute">
            <span className="num">{plural(total, "Beleg", "Belege")}</span>
            {openSum._count > 0 && (
              <>
                {" · "}offen <span className="num font-medium text-ink">{formatMoney(sumOpen(openSum))}</span> aus {plural(openSum._count, "Rechnung", "Rechnungen")}
                {overdueSum._count > 0 && (
                  <>
                    , davon überfällig <span className="num font-medium text-red">{formatMoney(sumOpen(overdueSum))}</span>
                  </>
                )}
              </>
            )}
          </p>
          <Pagination page={page} pageSize={PAGE_SIZE} total={total} hrefFor={(p) => hrefWith("/finanzen/rechnungen", params, { seite: p })} />
        </>
      )}
    </div>
  );
}
