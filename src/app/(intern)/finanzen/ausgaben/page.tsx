import type { Metadata } from "next";
import Link from "next/link";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { FilterBar, FilterReset, FilterSearch, FilterSelect, ViewSwitch } from "@/components/ui/filter-bar";
import { ActionButton, ActionForm, Field, SubmitButton } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { EmptyState, PageHeader, Pagination, State } from "@/components/ui/page";
import { SavedViews } from "@/components/ui/saved-views";
import { orderScope } from "@/lib/access";
import { addMonths, endOfMonth, formatDay, isoDay, startOfMonth, today as todayFn } from "@/lib/dates";
import { db } from "@/lib/db";
import { plural } from "@/lib/format";
import { formatMoney } from "@/lib/money";
import { hrefWith, pageParam, param, paramOf, queryString, type RawParams } from "@/lib/params";
import { hasPermission } from "@/lib/permissions";
import { requirePermission } from "@/lib/session";
import { EXPENSE_CATEGORIES, expensesByOrder, expenseTotals, PASS_THROUGH_CATEGORY } from "@/server/expenses";
import type { Prisma } from "@/generated/prisma/client";
import { FinanceNav } from "../nav";
import { deleteExpenseAction, setExpensePaidAction } from "./actions";
import { ExpenseForm, QueryDialog, type ExpenseValues } from "./expense-form";
import { expenseScope } from "./scope";

export const metadata: Metadata = { title: "Ausgaben" };

const PAGE_SIZE = 25;
const BASE = "/finanzen/ausgaben";
// Belegdatum · Lieferant und Zweck · Kategorie · Betrag · Zahlung · Aktionen
const COLS = "lg:grid-cols-[6.5rem_minmax(0,1fr)_8.5rem_8.5rem_10.5rem_10.5rem]";

const PERIODS = [
  { value: "monat", label: "Dieser Monat" },
  { value: "vormonat", label: "Letzter Monat" },
  { value: "jahr", label: "Dieses Jahr" },
  { value: "vorjahr", label: "Letztes Jahr" },
] as const;

function periodRange(period: string, today: Date): { gte: Date; lte: Date } | null {
  const year = today.getUTCFullYear();
  if (period === "monat") return { gte: startOfMonth(today), lte: endOfMonth(today) };
  if (period === "vormonat") return { gte: startOfMonth(addMonths(today, -1)), lte: endOfMonth(addMonths(startOfMonth(today), -1)) };
  if (period === "jahr") return { gte: new Date(Date.UTC(year, 0, 1)), lte: new Date(Date.UTC(year, 11, 31)) };
  if (period === "vorjahr") return { gte: new Date(Date.UTC(year - 1, 0, 1)), lte: new Date(Date.UTC(year - 1, 11, 31)) };
  return null;
}

/**
 * Eingangs- und Fremdkosten. Die Liste zeigt jeden Beleg; „Je Auftrag“ wertet dieselbe Auswahl
 * projektbezogen aus. Einsehen: Finanzen einsehen. Erfassen und ändern: Rechnungen vorbereiten.
 */
export default async function ExpensesPage({ searchParams }: { searchParams: Promise<RawParams> }) {
  const user = await requirePermission("finance.view");
  const params = await searchParams;
  const q = param(params, "q");
  const category = param(params, "kategorie") ?? "";
  const status = paramOf(params, "status", ["", "offen", "bezahlt"] as const, "");
  const period = paramOf(params, "zeitraum", ["", "monat", "vormonat", "jahr", "vorjahr"] as const, "");
  const view = paramOf(params, "ansicht", ["liste", "auftraege"] as const, "liste");
  const orderParam = param(params, "auftrag");
  const editId = param(params, "bearbeiten");
  const page = pageParam(params);
  const today = todayFn();
  const todayIso = isoDay(today);
  const canEdit = hasPermission(user, "finance.prepare");
  const canMargins = hasPermission(user, "finance.margins");
  const range = periodRange(period, today);

  const where: Prisma.ExpenseWhereInput = {
    AND: [
      expenseScope(user),
      category ? { category } : {},
      status === "offen" ? { paidOn: null } : status === "bezahlt" ? { paidOn: { not: null } } : {},
      orderParam === "ohne" ? { orderId: null } : orderParam ? { orderId: orderParam } : {},
      range ? { date: range } : {},
      q
        ? {
            OR: [
              { vendor: { contains: q, mode: "insensitive" } },
              { description: { contains: q, mode: "insensitive" } },
              { vendorInvoiceNo: { contains: q, mode: "insensitive" } },
              { order: { is: { OR: [{ number: { contains: q, mode: "insensitive" } }, { title: { contains: q, mode: "insensitive" } }] } } },
              { company: { is: { name: { contains: q, mode: "insensitive" } } } },
            ],
          }
        : {},
    ],
  };

  const [totals, used, orders, focusOrder, editing] = await Promise.all([
    expenseTotals(db, where),
    // Kategorien aus dem Bestand bleiben filterbar, auch wenn sie nicht mehr zur Auswahl gehören.
    db.expense.findMany({ where: expenseScope(user), distinct: ["category"], select: { category: true } }),
    canEdit
      ? db.order.findMany({ where: { AND: [orderScope(user), { status: { not: "CANCELLED" } }] }, select: { id: true, number: true, title: true, company: { select: { name: true } } }, orderBy: { createdAt: "desc" }, take: 300 })
      : [],
    orderParam && orderParam !== "ohne" ? db.order.findFirst({ where: { AND: [{ id: orderParam }, orderScope(user)] }, select: { id: true, number: true, title: true } }) : null,
    editId && canEdit ? db.expense.findFirst({ where: { AND: [{ id: editId }, expenseScope(user)] } }) : null,
  ]);
  const orderOptions = orders.map((o) => ({ id: o.id, label: `${o.number} · ${o.title} – ${o.company.name}`.slice(0, 110) }));
  const editReceipt = editing?.receiptFileId ? await db.fileAsset.findFirst({ where: { id: editing.receiptFileId, deletedAt: null }, select: { id: true, originalName: true } }) : null;
  const editValues: ExpenseValues | null = editing
    ? {
        id: editing.id,
        vendor: editing.vendor,
        category: editing.category,
        description: editing.description,
        dateIso: isoDay(editing.date),
        netCents: editing.netCents,
        taxCents: editing.taxCents,
        vendorInvoiceNo: editing.vendorInvoiceNo ?? "",
        orderId: editing.orderId,
        paidOnIso: isoDay(editing.paidOn),
        rebillable: editing.rebillable,
        receipt: editReceipt ? { id: editReceipt.id, name: editReceipt.originalName } : null,
      }
    : null;
  // Ein Auftrag außerhalb der Auswahlliste (z. B. storniert) bleibt beim Bearbeiten wählbar.
  if (editing?.orderId && !orderOptions.some((o) => o.id === editing.orderId)) {
    const own = await db.order.findFirst({ where: { AND: [{ id: editing.orderId }, orderScope(user)] }, select: { id: true, number: true, title: true } });
    if (own) orderOptions.unshift({ id: own.id, label: `${own.number} · ${own.title}` });
  }

  const current = queryString(params, ["seite", "bearbeiten"]);
  const filtered = !!(q || category || status || period || orderParam);
  const closeEdit = hrefWith(BASE, params, { bearbeiten: null });
  const categories = [...new Set([...EXPENSE_CATEGORIES, ...(editing ? [editing.category] : [])])];
  const filterCategories = [...new Set([...EXPENSE_CATEGORIES, ...used.map((u) => u.category)])];

  return (
    <div>
      <FinanceNav />
      <PageHeader
        title="Ausgaben"
        description="Eingangsrechnungen und Fremdkosten – je Auftrag zugeordnet, mit Beleg. Sie zählen in den Deckungsbeitrag des Auftrags und in die Liquiditätsvorschau."
        actions={
          canEdit && (
            <Dialog
              trigger={
                <>
                  <Icon name="plus" size={13} /> Ausgabe erfassen
                </>
              }
              triggerClassName="btn btn-primary"
              title="Ausgabe erfassen"
              description="Eingangsrechnung oder Fremdkosten mit Beleg."
              wide
            >
              <ExpenseForm orders={orderOptions} categories={EXPENSE_CATEGORIES} passThroughCategory={PASS_THROUGH_CATEGORY} todayIso={todayIso} defaultOrderId={focusOrder?.id} />
            </Dialog>
          )
        }
      />

      {editValues && (
        <QueryDialog closeHref={closeEdit} title="Ausgabe bearbeiten" description={`${editValues.vendor} · Beleg vom ${formatDay(editing!.date)}`} wide>
          <ExpenseForm orders={orderOptions} categories={categories} passThroughCategory={PASS_THROUGH_CATEGORY} todayIso={todayIso} initial={editValues} />
          <p className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-line pt-3 text-sm text-ink-mute">
            Irrtümlich erfasst?
            <ActionButton action={deleteExpenseAction} fields={{ expenseId: editValues.id, back: closeEdit }} className="btn btn-quiet btn-sm" confirm={`Ausgabe „${editValues.vendor}“ über ${formatMoney(editValues.netCents)} netto entfernen? Der Beleg wird mit entfernt; der Vorgang steht im Protokoll.`}>
              Ausgabe entfernen
            </ActionButton>
          </p>
        </QueryDialog>
      )}

      {orderParam && orderParam !== "ohne" && (
        <p className="notice notice-info mb-4">
          <Icon name="folder" className="mt-0.5 flex-none" />
          <span className="min-w-0 [overflow-wrap:anywhere]">
            {focusOrder ? (
              <>
                Ausgaben zum Auftrag{" "}
                <Link href={`/auftraege/${focusOrder.id}/finanzen`} className="link">
                  <span className="num">{focusOrder.number}</span> {focusOrder.title}
                </Link>
                .
              </>
            ) : (
              "Dieser Auftrag ist nicht vorhanden oder für Sie nicht freigeschaltet."
            )}{" "}
            <Link href={hrefWith(BASE, params, { auftrag: null, seite: null })} className="link">
              Alle Ausgaben zeigen
            </Link>
          </span>
        </p>
      )}

      <div className="mb-4 space-y-3">
        <SavedViews
          scope="ausgaben"
          basePath={BASE}
          userId={user.id}
          currentQuery={current}
          presets={[
            { name: "Alle Ausgaben", query: "" },
            { name: "Noch nicht bezahlt", query: "status=offen" },
            { name: "Dieser Monat", query: "zeitraum=monat" },
            { name: "Je Auftrag", query: "ansicht=auftraege" },
          ]}
        />
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <FilterBar label="Ausgaben filtern">
            <FilterSearch placeholder="Lieferant, Zweck, Auftrag" defaultValue={q} />
            <FilterSelect name="kategorie" label="Kategorie" defaultValue={category} allLabel="Alle Kategorien" options={filterCategories.map((c) => ({ value: c, label: c }))} />
            <FilterSelect
              name="status"
              label="Zahlung"
              defaultValue={status}
              allLabel="Bezahlt und offen"
              options={[
                { value: "offen", label: "Noch nicht bezahlt" },
                { value: "bezahlt", label: "Bezahlt" },
              ]}
            />
            <FilterSelect name="zeitraum" label="Belegdatum" defaultValue={period} allLabel="Jedes Belegdatum" options={PERIODS.map((p) => ({ value: p.value, label: p.label }))} />
            <FilterReset href={view === "auftraege" ? `${BASE}?ansicht=auftraege` : BASE} active={filtered} />
          </FilterBar>
          <ViewSwitch
            items={[
              { href: hrefWith(BASE, params, { ansicht: null, seite: null, bearbeiten: null }), label: "Belege", icon: "list", active: view === "liste" },
              { href: hrefWith(BASE, params, { ansicht: "auftraege", seite: null, bearbeiten: null }), label: "Je Auftrag", icon: "folder", active: view === "auftraege" },
            ]}
          />
        </div>
      </div>

      {totals.count === 0 ? (
        <EmptyState icon="receipt" title={filtered ? "Keine Ausgabe passt zu dieser Auswahl." : "Noch keine Ausgabe erfasst."}>
          {filtered ? "Ändern Sie die Filter oder setzen Sie sie zurück." : canEdit ? "Erfassen Sie die erste Eingangsrechnung über „Ausgabe erfassen“ – am besten gleich mit Beleg und Auftrag." : "Ausgaben erfasst, wer Rechnungen vorbereiten darf. Hier sehen Sie, was je Auftrag an Fremdkosten angefallen ist."}
        </EmptyState>
      ) : view === "auftraege" ? (
        <ByOrder where={where} page={page} params={params} canMargins={canMargins} />
      ) : (
        <ExpenseList where={where} page={page} params={params} canEdit={canEdit} todayIso={todayIso} total={totals.count} />
      )}

      {totals.count > 0 && (
        <p className="mt-3 text-sm text-ink-mute [overflow-wrap:anywhere]">
          <span className="num">{plural(totals.count, "Ausgabe", "Ausgaben")}</span> · netto <span className="num font-medium text-ink">{formatMoney(totals.netCents)}</span> · Umsatzsteuer <span className="num">{formatMoney(totals.taxCents)}</span> · brutto{" "}
          <span className="num">{formatMoney(totals.grossCents)}</span>
          {totals.unpaidCount > 0 && (
            <>
              {" "}
              · davon noch nicht bezahlt <span className="num font-medium text-amber">{formatMoney(totals.unpaidGrossCents)}</span> ({plural(totals.unpaidCount, "Beleg", "Belege")})
            </>
          )}
        </p>
      )}
    </div>
  );
}

async function ExpenseList({ where, page, params, canEdit, todayIso, total }: { where: Prisma.ExpenseWhereInput; page: number; params: RawParams; canEdit: boolean; todayIso: string; total: number }) {
  const expenses = await db.expense.findMany({
    where,
    orderBy: [{ date: "desc" }, { createdAt: "desc" }],
    skip: (page - 1) * PAGE_SIZE,
    take: PAGE_SIZE,
    include: { order: { select: { id: true, number: true, title: true } }, company: { select: { name: true } } },
  });
  const receiptIds = expenses.map((e) => e.receiptFileId).filter((id): id is string => !!id);
  const receipts = new Set(receiptIds.length ? (await db.fileAsset.findMany({ where: { id: { in: receiptIds }, deletedAt: null }, select: { id: true } })).map((f) => f.id) : []);
  return (
    <>
      <div className={`hidden gap-x-5 border-b border-line-strong pb-1.5 lg:grid ${COLS}`}>
        <span className="label">Belegdatum</span>
        <span className="label">Lieferant und Zweck</span>
        <span className="label">Kategorie</span>
        <span className="label text-right">Netto</span>
        <span className="label">Zahlung</span>
        <span className="label sr-only">Aktionen</span>
      </div>
      <ul>
        {expenses.map((expense) => {
          const gross = expense.netCents + expense.taxCents;
          const hasReceipt = !!expense.receiptFileId && receipts.has(expense.receiptFileId);
          return (
            <li key={expense.id} className={`grid grid-cols-[minmax(0,1fr)_auto] gap-x-5 gap-y-1 border-b border-line py-3 lg:items-baseline ${COLS}`}>
              <p className="num order-1 text-sm text-ink-soft lg:order-none">{formatDay(expense.date)}</p>
              <div className="order-3 col-span-2 min-w-0 lg:order-none lg:col-span-1">
                <p className="font-medium text-ink [overflow-wrap:anywhere]">{expense.vendor}</p>
                {expense.description && <p className="text-sm text-ink-soft [overflow-wrap:anywhere]">{expense.description}</p>}
                <p className="text-xs text-ink-mute [overflow-wrap:anywhere]">
                  {expense.order ? (
                    <Link href={`/auftraege/${expense.order.id}/finanzen`} className="link">
                      <span className="num">{expense.order.number}</span> {expense.order.title}
                    </Link>
                  ) : (
                    "Ohne Auftrag"
                  )}
                  {expense.company && !expense.order ? ` · ${expense.company.name}` : ""}
                  {expense.vendorInvoiceNo ? ` · Beleg-Nr. ${expense.vendorInvoiceNo}` : ""}
                  {expense.rebillable ? " · wird weiterberechnet" : ""}
                </p>
              </div>
              <p className="order-4 col-span-2 text-sm text-ink-soft lg:order-none lg:col-span-1">
                {expense.category}
                {expense.category === PASS_THROUGH_CATEGORY && <span className="block text-xs text-ink-mute">durchlaufend</span>}
              </p>
              <div className="order-2 text-right lg:order-none">
                <p className="num font-semibold">{formatMoney(expense.netCents)}</p>
                <p className="num text-xs text-ink-mute">{expense.taxCents > 0 ? `brutto ${formatMoney(gross)}` : "ohne Umsatzsteuer"}</p>
              </div>
              <div className="order-5 col-span-2 min-w-0 text-sm lg:order-none lg:col-span-1">
                {expense.paidOn ? (
                  <State tone="ok">
                    Bezahlt <span className="num">{formatDay(expense.paidOn)}</span>
                  </State>
                ) : (
                  <State tone="warn">Noch nicht bezahlt</State>
                )}
                {canEdit && !expense.paidOn && (
                  <div className="lg:-ml-2">
                    <Dialog trigger="Zahlung eintragen" triggerClassName="btn btn-quiet btn-sm" triggerLabel={`Zahlung an ${expense.vendor} eintragen`} title="Zahlung eintragen" description={`${expense.vendor} · ${formatMoney(gross)} brutto`}>
                      <ActionForm action={setExpensePaidAction}>
                        <input type="hidden" name="expenseId" value={expense.id} />
                        <Field label="Bezahlt am" name="paidOn" type="date" required max={todayIso} defaultValue={todayIso} data-autofocus />
                        <DialogActions>
                          <SubmitButton pendingLabel="Wird gespeichert …">Als bezahlt eintragen</SubmitButton>
                        </DialogActions>
                      </ActionForm>
                    </Dialog>
                  </div>
                )}
              </div>
              <div className="order-6 col-span-2 flex min-w-0 flex-wrap items-center gap-1 lg:order-none lg:col-span-1 lg:-my-1 lg:justify-end">
                {hasReceipt ? (
                  <a href={`/api/dateien/${expense.receiptFileId}`} target="_blank" rel="noreferrer" className="btn btn-quiet btn-sm" aria-label={`Beleg von ${expense.vendor} öffnen`}>
                    <Icon name="file" size={13} /> Beleg
                  </a>
                ) : (
                  <span className="px-2 text-xs text-ink-mute">kein Beleg</span>
                )}
                {canEdit && (
                  <Link href={hrefWith(BASE, params, { bearbeiten: expense.id })} scroll={false} className="btn btn-quiet btn-sm" aria-label={`Ausgabe ${expense.vendor} bearbeiten`}>
                    Bearbeiten
                  </Link>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      <Pagination page={page} pageSize={PAGE_SIZE} total={total} hrefFor={(p) => hrefWith(BASE, params, { seite: p, bearbeiten: null })} />
    </>
  );
}

/** Auswertung derselben Auswahl je Auftrag: höchste Fremdkosten zuerst. */
async function ByOrder({ where, page, params, canMargins }: { where: Prisma.ExpenseWhereInput; page: number; params: RawParams; canMargins: boolean }) {
  const all = await expensesByOrder(db, where);
  const rows = all.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  const ids = rows.map((r) => r.orderId).filter((id): id is string => !!id);
  const [orders, planned] = await Promise.all([
    ids.length ? db.order.findMany({ where: { id: { in: ids } }, select: { id: true, number: true, title: true, company: { select: { name: true } } } }) : [],
    canMargins && ids.length ? db.orderItem.groupBy({ by: ["orderId"], where: { orderId: { in: ids }, status: { not: "CANCELLED" }, costKind: { not: "MEDIA_BUDGET" }, expectedExternalCostCents: { not: null } }, _sum: { expectedExternalCostCents: true } }) : [],
  ]);
  const orderOf = new Map(orders.map((o) => [o.id, o]));
  const plannedOf = new Map(planned.map((p) => [p.orderId, p._sum.expectedExternalCostCents]));
  return (
    <>
      <div className="scrollbar-thin -mx-4 overflow-x-auto px-4 sm:mx-0 sm:px-0">
        <table className="tbl min-w-[46rem]">
          <thead>
            <tr>
              <th>Auftrag</th>
              <th className="r">Belege</th>
              <th className="r">Fremdkosten netto</th>
              {canMargins && <th className="r">Kalkuliert</th>}
              <th className="r">Werbebudget</th>
              <th className="r">Offen brutto</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const order = row.orderId ? orderOf.get(row.orderId) : null;
              const own = row.netCents - row.passThroughNetCents;
              const plan = row.orderId ? plannedOf.get(row.orderId) : null;
              return (
                <tr key={row.orderId ?? "ohne"}>
                  <td className="min-w-0">
                    {order ? (
                      <Link href={`/auftraege/${order.id}/finanzen`} className="link font-medium">
                        <span className="num">{order.number}</span> {order.title}
                      </Link>
                    ) : (
                      <span className="font-medium">Ohne Auftrag</span>
                    )}
                    <span className="block text-xs text-ink-mute [overflow-wrap:anywhere]">
                      {order ? `${order.company.name} · ` : "Allgemeine Ausgaben der Agentur · "}
                      {row.byCategory.map((c) => `${c.category} ${formatMoney(c.netCents)}`).join(" · ")}
                    </span>
                  </td>
                  <td className="r">
                    <Link href={hrefWith(BASE, params, { ansicht: null, auftrag: row.orderId ?? "ohne", seite: null })} className="link num">
                      {row.count}
                    </Link>
                  </td>
                  <td className="r num font-medium">{formatMoney(own)}</td>
                  {canMargins && <td className={`r num ${plan !== null && plan !== undefined && own > plan ? "font-medium text-red" : ""}`}>{plan === null || plan === undefined ? <span className="text-ink-mute">–</span> : formatMoney(plan)}</td>}
                  <td className="r num">{row.passThroughNetCents > 0 ? formatMoney(row.passThroughNetCents) : <span className="text-ink-mute">–</span>}</td>
                  <td className={`r num ${row.unpaidGrossCents > 0 ? "text-amber" : "text-ink-mute"}`}>{row.unpaidGrossCents > 0 ? formatMoney(row.unpaidGrossCents) : "–"}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="mt-2 text-xs text-ink-mute">
        Fremdkosten ohne ausgelegtes Werbebudget – das ist ein durchlaufender Posten und steht in der eigenen Spalte.{canMargins ? " „Kalkuliert“ sind die im Angebot erwarteten Fremdkosten; fehlt die Angabe, bleibt das Feld leer." : ""}
      </p>
      <Pagination page={page} pageSize={PAGE_SIZE} total={all.length} hrefFor={(p) => hrefWith(BASE, params, { seite: p })} />
    </>
  );
}
