import type { Metadata } from "next";
import Link from "next/link";
import { Dialog } from "@/components/ui/dialog";
import { FilterBar, FilterReset, FilterSearch, FilterSelect } from "@/components/ui/filter-bar";
import { ActionButton } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { EmptyState, PageHeader, Pagination, State } from "@/components/ui/page";
import { SavedViews } from "@/components/ui/saved-views";
import { companyScope } from "@/lib/access";
import { daysBetween, formatDay, isoDay, today as todayFn } from "@/lib/dates";
import { db } from "@/lib/db";
import { plural } from "@/lib/format";
import { formatMoney } from "@/lib/money";
import { hrefWith, pageParam, param, paramOf, queryString, type RawParams } from "@/lib/params";
import { hasPermission } from "@/lib/permissions";
import { requirePermission } from "@/lib/session";
import { unallocatedPayments } from "@/server/billing";
import type { Prisma } from "@/generated/prisma/client";
import { deletePaymentAction, removeAllocationAction } from "../actions";
import { openOf } from "../lib";
import { FinanceNav } from "../nav";
import { AllocateForm, PaymentForm, type OpenInvoiceOption } from "../payment-form";
import { invoiceScope, paymentScope } from "../scope";

export const metadata: Metadata = { title: "Zahlungen" };

const PAGE_SIZE = 25;
// Eingang · Zahler und Verwendungszweck · Betrag · Zuordnung · Rest
const COLS = "lg:grid-cols-[6.5rem_minmax(0,4fr)_7.5rem_minmax(0,5fr)_12rem]";

export default async function PaymentsPage({ searchParams }: { searchParams: Promise<RawParams> }) {
  const user = await requirePermission("finance.view");
  const params = await searchParams;
  const q = param(params, "q");
  const allocation = paramOf(params, "zuordnung", ["", "offen", "zugeordnet"] as const, "");
  const company = param(params, "kunde");
  const page = pageParam(params);
  const today = todayFn();
  const canBook = hasPermission(user, "finance.finalize");

  const free = new Map((await unallocatedPayments(db)).map((p) => [p.paymentId, p.freeCents]));
  const where: Prisma.PaymentWhereInput = {
    AND: [
      paymentScope(user),
      allocation === "offen" ? { id: { in: [...free.keys()] } } : allocation === "zugeordnet" ? { id: { notIn: [...free.keys()] } } : {},
      company ? { companyId: company } : {},
      q
        ? {
            OR: [
              { reference: { contains: q, mode: "insensitive" } },
              { payerName: { contains: q, mode: "insensitive" } },
              { company: { name: { contains: q, mode: "insensitive" } } },
              { allocations: { some: { invoice: { number: { contains: q, mode: "insensitive" } } } } },
            ],
          }
        : {},
    ],
  };

  const [total, payments, sum, visibleFree, companies, payers, openRows] = await Promise.all([
    db.payment.count({ where }),
    db.payment.findMany({
      where,
      orderBy: [{ receivedOn: "desc" }, { createdAt: "desc" }],
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      include: {
        company: { select: { id: true, name: true } },
        allocations: { orderBy: { createdAt: "asc" }, include: { invoice: { select: { id: true, number: true, title: true } } } },
      },
    }),
    db.payment.aggregate({ where, _sum: { amountCents: true } }),
    db.payment.findMany({ where: { AND: [paymentScope(user), { id: { in: [...free.keys()] } }] }, select: { id: true } }),
    db.company.findMany({ where: { AND: [companyScope(user), { status: { not: "ARCHIVED" } }] }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
    db.company.findMany({ where: { AND: [companyScope(user), { payments: { some: {} } }] }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
    canBook
      ? db.invoice.findMany({
          where: { AND: [invoiceScope(user), { status: { in: ["ISSUED", "PARTIALLY_PAID"] }, type: { not: "CANCELLATION" } }] },
          include: { company: { select: { name: true } } },
          orderBy: [{ dueDate: "asc" }, { number: "asc" }],
          take: 500,
        })
      : [],
  ]);

  // Rechnungsnummern erscheinen nur als Verweis, wenn der Beleg für diese Person sichtbar ist.
  const allocatedIds = [...new Set(payments.flatMap((p) => p.allocations.map((a) => a.invoiceId)))];
  const visibleInvoices = new Set(allocatedIds.length ? (await db.invoice.findMany({ where: { AND: [invoiceScope(user), { id: { in: allocatedIds } }] }, select: { id: true } })).map((i) => i.id) : []);

  const openInvoices: OpenInvoiceOption[] = openRows
    .map((i) => ({
      id: i.id,
      number: i.number ?? "",
      company: i.company.name,
      companyId: i.companyId,
      openCents: openOf(i),
      due: i.dueDate && i.dueDate < today ? `überfällig seit ${plural(daysBetween(i.dueDate, today), "Tag", "Tagen")}` : `fällig ${formatDay(i.dueDate)}`,
    }))
    .filter((o) => o.openCents > 0);
  const freeTotal = visibleFree.reduce((acc, p) => acc + (free.get(p.id) ?? 0), 0);

  const current = queryString(params);
  const filtered = !!(q || allocation || company);

  return (
    <div>
      <FinanceNav />
      <PageHeader
        title="Zahlungen"
        description="Zahlungseingänge und ihre Zuordnung zu Rechnungen. Eine Überweisung kann mehrere Rechnungen begleichen."
        actions={
          canBook && (
            <>
              {hasPermission(user, "customers.view") && (
                <Link href="/finanzen/zahlungen/import" className="btn btn-secondary">
                  <Icon name="upload" size={13} /> Kontoumsätze importieren
                </Link>
              )}
              <Dialog
                trigger={
                  <>
                    <Icon name="plus" size={13} /> Zahlungseingang erfassen
                  </>
                }
                triggerClassName="btn btn-primary"
                title="Zahlungseingang erfassen"
                description="Angaben der Überweisung und ihre Verteilung auf offene Rechnungen."
                wide
              >
                <PaymentForm openInvoices={openInvoices} companies={companies} todayIso={isoDay(today)} />
              </Dialog>
            </>
          )
        }
      />

      {visibleFree.length > 0 && allocation !== "offen" && (
        <p className="notice notice-warn mb-4">
          <Icon name="alert" className="mt-0.5 flex-none" />
          <span className="min-w-0">
            {visibleFree.length === 1 ? "Ein Zahlungseingang ist" : `${visibleFree.length} Zahlungseingänge sind`} nicht vollständig zugeordnet – zusammen <span className="num font-medium">{formatMoney(freeTotal)}</span>.{" "}
            <Link href="/finanzen/zahlungen?zuordnung=offen" className="link">
              Ansehen und zuordnen
            </Link>
          </span>
        </p>
      )}

      <div className="mb-4 space-y-3">
        <SavedViews
          scope="zahlungen"
          basePath="/finanzen/zahlungen"
          userId={user.id}
          currentQuery={current}
          presets={[
            { name: "Alle Eingänge", query: "" },
            { name: "Nicht zugeordnet", query: "zuordnung=offen" },
          ]}
        />
        <FilterBar label="Zahlungen filtern">
          <FilterSearch placeholder="Zahler, Zweck, Rechnungsnummer" defaultValue={q} />
          <FilterSelect
            name="zuordnung"
            label="Zuordnung"
            defaultValue={allocation}
            allLabel="Jede Zuordnung"
            options={[
              { value: "offen", label: "Nicht vollständig zugeordnet" },
              { value: "zugeordnet", label: "Vollständig zugeordnet" },
            ]}
          />
          <FilterSelect name="kunde" label="Kunde" defaultValue={company} allLabel="Alle Kunden" options={payers.map((c) => ({ value: c.id, label: c.name }))} />
          <FilterReset href="/finanzen/zahlungen" active={filtered} />
        </FilterBar>
      </div>

      {payments.length === 0 ? (
        <EmptyState icon="euro" title={allocation === "offen" && !q && !company ? "Alle Zahlungseingänge sind zugeordnet." : filtered ? "Kein Zahlungseingang passt zu dieser Auswahl." : "Noch kein Zahlungseingang erfasst."}>
          {filtered ? "Ändern Sie die Filter oder setzen Sie sie zurück." : canBook ? "Erfassen Sie den ersten Eingang über „Zahlungseingang erfassen“ oder direkt an einer offenen Rechnung." : "Zahlungen bucht die Buchhaltung. Hier sehen Sie, welche Rechnung womit beglichen wurde."}
        </EmptyState>
      ) : (
        <>
          <div className={`hidden gap-x-5 border-b border-line-strong pb-1.5 lg:grid ${COLS}`}>
            <span className="label">Eingang</span>
            <span className="label">Zahler und Verwendungszweck</span>
            <span className="label text-right">Betrag</span>
            <span className="label">Zugeordnet zu</span>
            <span className="label">Rest</span>
          </div>
          <ul>
            {payments.map((payment) => {
              const rest = free.get(payment.id) ?? 0;
              const payer = payment.payerName || payment.company?.name || "Zahler unbekannt";
              return (
                <li key={payment.id} className={`grid grid-cols-[minmax(0,1fr)_auto] gap-x-5 gap-y-1.5 border-b border-line py-3 lg:items-baseline ${COLS}`}>
                  <p className="num order-1 text-sm text-ink-soft lg:order-none">{formatDay(payment.receivedOn)}</p>
                  <div className="order-3 col-span-2 min-w-0 lg:order-none lg:col-span-1">
                    <p className="font-medium text-ink [overflow-wrap:anywhere]">{payer}</p>
                    <p className="text-sm text-ink-soft [overflow-wrap:anywhere]">{payment.reference || <span className="text-ink-mute">ohne Verwendungszweck</span>}</p>
                    <p className="text-xs text-ink-mute [overflow-wrap:anywhere]">
                      {payment.method}
                      {payment.company ? (payment.payerName && payment.company.name !== payment.payerName ? ` · Kunde ${payment.company.name}` : "") : " · noch keinem Kunden zugeordnet"}
                      {payment.note ? ` · ${payment.note}` : ""}
                    </p>
                  </div>
                  <p className="num order-2 text-right font-semibold lg:order-none">{formatMoney(payment.amountCents)}</p>
                  <div className="order-4 col-span-2 min-w-0 lg:order-none lg:col-span-1">
                    {payment.allocations.length === 0 ? (
                      <p className="text-sm text-ink-mute">Keiner Rechnung zugeordnet</p>
                    ) : (
                      <ul className="space-y-0.5">
                        {payment.allocations.map((a) => (
                          <li key={a.id} className="flex flex-wrap items-baseline gap-x-2 text-sm">
                            {visibleInvoices.has(a.invoiceId) ? (
                              <Link href={`/finanzen/rechnungen/${a.invoiceId}`} className="link num">
                                {a.invoice.number ?? a.invoice.title}
                              </Link>
                            ) : (
                              <span className="text-ink-mute">Rechnung außerhalb Ihrer Aufträge</span>
                            )}
                            <span className="num text-ink-soft">{formatMoney(a.amountCents)}</span>
                            {canBook && visibleInvoices.has(a.invoiceId) && (
                              <ActionButton
                                action={removeAllocationAction}
                                fields={{ allocationId: a.id }}
                                className="btn btn-quiet btn-sm -my-1"
                                confirm={`Zuordnung von ${formatMoney(a.amountCents)} zu ${a.invoice.number ?? "dieser Rechnung"} lösen? Der Betrag ist dort wieder offen.`}
                                ariaLabel={`Zuordnung zu ${a.invoice.number ?? "dieser Rechnung"} lösen`}
                              >
                                Lösen
                              </ActionButton>
                            )}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                  <div className="order-5 col-span-2 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 lg:order-none lg:col-span-1 lg:block">
                    {rest > 0 ? (
                      <>
                        <State tone="warn">
                          <span className="num">{formatMoney(rest)}</span> offen
                        </State>
                        {canBook && (
                          <div className="flex flex-wrap items-center gap-1 lg:mt-1 lg:-ml-2">
                            <Dialog trigger="Zuordnen" triggerClassName="btn btn-quiet btn-sm" triggerLabel={`Zahlung von ${payer} zuordnen`} title="Zahlungseingang zuordnen" description={`${payer} · ${formatDay(payment.receivedOn)} · noch frei ${formatMoney(rest)}`} wide>
                              <AllocateForm payment={{ id: payment.id, freeCents: rest, reference: payment.reference, payerName: payment.payerName, companyId: payment.companyId }} openInvoices={openInvoices} />
                            </Dialog>
                            {payment.allocations.length === 0 && (
                              <ActionButton action={deletePaymentAction} fields={{ paymentId: payment.id }} className="btn btn-quiet btn-sm" confirm={`Zahlungseingang über ${formatMoney(payment.amountCents)} vom ${formatDay(payment.receivedOn)} entfernen? Das ist für irrtümlich erfasste Eingänge gedacht und wird protokolliert.`}>
                                Entfernen
                              </ActionButton>
                            )}
                          </div>
                        )}
                      </>
                    ) : (
                      <State tone="ok">Vollständig zugeordnet</State>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
          <p className="mt-3 text-sm text-ink-mute">
            <span className="num">{plural(total, "Zahlungseingang", "Zahlungseingänge")}</span> · zusammen <span className="num font-medium text-ink">{formatMoney(sum._sum.amountCents ?? 0)}</span>
          </p>
          <Pagination page={page} pageSize={PAGE_SIZE} total={total} hrefFor={(p) => hrefWith("/finanzen/zahlungen", params, { seite: p })} />
        </>
      )}
    </div>
  );
}
