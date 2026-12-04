import type { Metadata } from "next";
import Link from "next/link";
import { Dialog } from "@/components/ui/dialog";
import { ActionForm, SubmitButton } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { EmptyState, PageHeader, Section, State } from "@/components/ui/page";
import { daysBetween, formatDay, relativeDay, today as todayFn, toDay } from "@/lib/dates";
import { db } from "@/lib/db";
import { plural } from "@/lib/format";
import { INVOICE_TYPE } from "@/lib/labels";
import { formatMoney } from "@/lib/money";
import { hasPermission } from "@/lib/permissions";
import { requirePermission } from "@/lib/session";
import { getAgency } from "@/lib/settings";
import { refreshDueBillables, reminderOverview, unallocatedPayments } from "@/server/billing";
import { createDraftAction } from "./actions";
import { openOf, originLabel, prepareLabel, reminderLabel } from "./lib";
import { FinanceNav } from "./nav";
import { PayInvoiceDialog, PromiseDialog, SendReminderDialog } from "./parts";
import { AllocateForm, type OpenInvoiceOption } from "./payment-form";
import { billableScope, invoiceScope, paymentScope } from "./scope";

export const metadata: Metadata = { title: "Finanzen" };

/**
 * Arbeitsübersicht der Finanzen: links, was abzurechnen ist (Entwürfe, abrechenbare Leistungen),
 * rechts, was nachzuhalten ist (überfällige Rechnungen, Zusagen, nicht zugeordnete Eingänge).
 * Beträge stehen nur dort, wo sie zu einer Handlung führen.
 */
export default async function FinanceOverviewPage() {
  const user = await requirePermission("finance.view");
  const today = todayFn();
  const canPrepare = hasPermission(user, "finance.prepare");
  const canFinalize = hasPermission(user, "finance.finalize");
  const canNote = canPrepare || canFinalize;

  // Zahlungsschritte mit erreichtem Termin werden abrechenbar – es entsteht dabei kein Beleg.
  await refreshDueBillables(db, today);

  const [agency, drafts, ready, overdue, freeRows, promises, openRows] = await Promise.all([
    getAgency(),
    db.invoice.findMany({
      where: { AND: [invoiceScope(user), { status: "DRAFT" }] },
      orderBy: { createdAt: "asc" },
      take: 50,
      include: { company: { select: { name: true } }, order: { select: { number: true } }, _count: { select: { lines: { where: { kind: "ITEM" } } } } },
    }),
    db.billableItem.findMany({
      where: {
        AND: [billableScope(user)],
        status: "READY",
        invoiceLines: { none: { invoice: { status: { in: ["DRAFT", "ISSUED", "PARTIALLY_PAID", "PAID"] }, type: { not: "CANCELLATION" } } } },
      },
      orderBy: [{ readyAt: "asc" }, { sortOrder: "asc" }],
      take: 200,
      include: { order: { select: { id: true, number: true, title: true, company: { select: { name: true } } } } },
    }),
    reminderOverview(db, today, invoiceScope(user)),
    unallocatedPayments(db),
    db.paymentPromise.findMany({
      where: { status: "OPEN", promisedDate: { lte: today }, invoice: { AND: [invoiceScope(user), { status: { in: ["ISSUED", "PARTIALLY_PAID"] } }] } },
      orderBy: { promisedDate: "asc" },
      include: { invoice: { include: { company: { select: { name: true } } } } },
    }),
    db.invoice.findMany({
      where: { AND: [invoiceScope(user), { status: { in: ["ISSUED", "PARTIALLY_PAID"] }, type: { not: "CANCELLATION" } }] },
      include: { company: { select: { name: true } } },
      orderBy: [{ dueDate: "asc" }, { number: "asc" }],
      take: 500,
    }),
  ]);
  const free = new Map(freeRows.map((p) => [p.paymentId, p.freeCents]));
  const payments = free.size
    ? await db.payment.findMany({ where: { AND: [paymentScope(user), { id: { in: [...free.keys()] } }] }, orderBy: { receivedOn: "asc" }, include: { company: { select: { name: true } } } })
    : [];

  // Abrechenbare Leistungen je Auftrag – aus einem Auftrag entsteht eine Rechnung.
  const byOrder = new Map<string, { order: (typeof ready)[number]["order"]; rows: typeof ready }>();
  for (const b of ready) {
    const group = byOrder.get(b.orderId) ?? { order: b.order, rows: [] };
    group.rows.push(b);
    byOrder.set(b.orderId, group);
  }
  const readyGroups = [...byOrder.values()];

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
  const openTotal = openInvoices.reduce((sum, o) => sum + o.openCents, 0);
  const overdueTotal = overdue.reduce((sum, r) => sum + r.openCents, 0);

  const nothingToBill = drafts.length === 0 && readyGroups.length === 0;
  const nothingToChase = overdue.length === 0 && promises.length === 0 && payments.length === 0;

  return (
    <div>
      <FinanceNav />
      <PageHeader title="Finanzen" description="Was heute abzurechnen, nachzuhalten und zuzuordnen ist.">
        {openInvoices.length > 0 && (
          <p className="mt-3 text-base text-ink-soft">
            Offen sind{" "}
            <Link href="/finanzen/rechnungen?zustand=offen" className="link">
              <span className="num">{formatMoney(openTotal)}</span> aus {plural(openInvoices.length, "Rechnung", "Rechnungen")}
            </Link>
            {overdue.length > 0 && (
              <>
                , davon{" "}
                <Link href="/finanzen/rechnungen?zustand=ueberfaellig" className="font-medium text-red underline decoration-red-line underline-offset-2">
                  <span className="num">{formatMoney(overdueTotal)}</span> überfällig
                </Link>
              </>
            )}
            .
          </p>
        )}
      </PageHeader>

      {nothingToBill && nothingToChase ? (
        <EmptyState
          icon="check"
          title="Heute ist nichts abzurechnen und nichts nachzuhalten."
          action={
            <Link href="/finanzen/rechnungen?zustand=alle" className="btn btn-secondary btn-sm">
              Alle Rechnungen ansehen
            </Link>
          }
        >
          Abrechenbare Leistungen erscheinen hier, sobald ein Meilenstein erreicht, ein Monat abgeschlossen oder ein Nachtrag bestätigt ist.
        </EmptyState>
      ) : (
        <div className="grid gap-x-14 gap-y-10 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
          <div className="min-w-0 space-y-10">
            {drafts.length > 0 && (
              <Section title={`Entwürfe ausstellen (${drafts.length})`} description="Vorbereitet, aber noch ohne Nummer. Der Kunde sieht davon nichts.">
                <ul className="border-t border-line-strong">
                  {drafts.map((draft) => (
                    <li key={draft.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-5 gap-y-1 border-b border-line py-3 sm:grid-cols-[minmax(0,1fr)_8rem_auto]">
                      <div className="min-w-0">
                        <p className="font-medium text-ink [overflow-wrap:anywhere]">
                          {INVOICE_TYPE[draft.type] ?? draft.title} für {draft.company.name}
                        </p>
                        <p className="text-sm text-ink-mute [overflow-wrap:anywhere]">
                          {draft.order ? `${draft.order.number} · ` : ""}
                          {plural(draft._count.lines, "Position", "Positionen")} · angelegt am {formatDay(toDay(draft.createdAt))}
                        </p>
                      </div>
                      <p className="num text-right font-semibold">{formatMoney(draft.grossCents)}</p>
                      <p className="col-span-2 sm:col-span-1 sm:text-right">
                        <Link href={`/finanzen/rechnungen/${draft.id}`} className="btn btn-secondary btn-sm">
                          {canFinalize ? "Prüfen und ausstellen" : "Entwurf öffnen"}
                        </Link>
                      </p>
                    </li>
                  ))}
                </ul>
              </Section>
            )}

            <Section
              title={readyGroups.length > 0 ? `Abrechenbare Leistungen (${plural(readyGroups.length, "Auftrag", "Aufträge")})` : "Abrechenbare Leistungen"}
              description="Vereinbart, erbracht oder fällig – und noch auf keiner Rechnung."
            >
              {readyGroups.length === 0 ? (
                <p className="border-y border-line py-3 text-sm text-ink-mute">Zurzeit ist keine Leistung abrechenbar. Geplante Zahlungsschritte stehen im Reiter „Finanzen“ des jeweiligen Auftrags.</p>
              ) : (
                <ul className="space-y-6">
                  {readyGroups.map(({ order, rows }) => {
                    const sum = rows.reduce((acc, b) => acc + b.netCents, 0);
                    return (
                      <li key={order.id} className="border-t border-line-strong">
                        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 border-b border-line py-2">
                          <p className="min-w-0 font-medium text-ink [overflow-wrap:anywhere]">{order.company.name}</p>
                          <Link href={`/auftraege/${order.id}/finanzen`} className="link text-sm [overflow-wrap:anywhere]">
                            {order.number} · {order.title}
                          </Link>
                        </div>
                        <ul>
                          {rows.map((b) => (
                            <li key={b.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-5 border-b border-line py-2">
                              <div className="min-w-0">
                                <p className="text-ink [overflow-wrap:anywhere]">{b.title}</p>
                                <p className="text-xs text-ink-mute [overflow-wrap:anywhere]">
                                  {originLabel(b.sourceType)}
                                  {b.costKind === "MEDIA_BUDGET" ? " · Werbebudget, kein Agenturumsatz" : ""}
                                  {b.readyAt ? ` · abrechenbar seit ${formatDay(toDay(b.readyAt))}` : ""}
                                </p>
                              </div>
                              <p className="num text-right">{formatMoney(b.netCents)}</p>
                            </li>
                          ))}
                        </ul>
                        <div className="flex flex-wrap items-center justify-between gap-x-5 gap-y-2 py-2.5">
                          <p className="text-sm text-ink-mute">
                            {rows.length > 1 ? "Zusammen " : ""}
                            <span className="num font-medium text-ink">{formatMoney(sum)}</span> netto
                          </p>
                          {canPrepare ? (
                            <ActionForm action={createDraftAction} errorAsToast>
                              {rows.map((b) => (
                                <input key={b.id} type="hidden" name="billableIds[]" value={b.id} />
                              ))}
                              <SubmitButton className="btn btn-primary btn-sm" pendingLabel="Bereitet vor …">
                                {prepareLabel(rows.map((b) => b.kind))}
                              </SubmitButton>
                            </ActionForm>
                          ) : (
                            <span className="text-sm text-ink-mute">Entwürfe legt an, wer Rechnungen vorbereiten darf.</span>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </Section>
          </div>

          <div className="min-w-0 space-y-10">
            <Section
              title={overdue.length > 0 ? `Überfällige Rechnungen (${overdue.length})` : "Überfällige Rechnungen"}
              actions={
                overdue.length > 0 && (
                  <Link href="/finanzen/mahnungen" className="link text-sm">
                    Alle Erinnerungen
                  </Link>
                )
              }
            >
              {overdue.length === 0 ? (
                <p className="border-y border-line py-3 text-sm text-ink-mute">Keine Rechnung ist überfällig.</p>
              ) : (
                <ul className="border-t border-line-strong">
                  {overdue.map((row) => (
                    <li key={row.invoiceId} className="border-b border-line py-3">
                      <div className="flex items-baseline justify-between gap-4">
                        <p className="min-w-0">
                          <Link href={`/finanzen/rechnungen/${row.invoiceId}`} className="link num font-semibold">
                            {row.number}
                          </Link>
                        </p>
                        <p className="num flex-none font-semibold">{formatMoney(row.openCents)}</p>
                      </div>
                      <p className="text-sm text-ink-soft [overflow-wrap:anywhere]">{row.company}</p>
                      <p className="mt-0.5 text-sm">
                        <span className="num font-medium text-red">seit {plural(row.daysOverdue, "Tag", "Tagen")} fällig</span>
                        <span className="text-ink-mute">
                          {row.paused
                            ? row.promise
                              ? ` · Zahlung zugesagt bis ${formatDay(row.promise.promisedDate)}`
                              : " · Erinnerungen pausiert"
                            : row.nextLevel === null
                              ? " · alle Stufen versendet"
                              : row.due
                                ? ` · ${reminderLabel(row.nextLevel)} steht an`
                                : ` · ${reminderLabel(row.nextLevel)} ${row.nextLevelInDays === 1 ? "ab morgen" : `in ${row.nextLevelInDays} Tagen`}`}
                        </span>
                      </p>
                      {((canFinalize && row.due) || (canNote && !row.paused)) && (
                        <div className="mt-2 flex flex-wrap items-center gap-2">
                          {canFinalize && row.due && <SendReminderDialog row={row} recipient={row.recipient} testMode={agency.testMode} />}
                          {canNote && !row.paused && <PromiseDialog row={row} today={today} />}
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </Section>

            {promises.length > 0 && (
              <Section title={`Zahlungszusagen prüfen (${promises.length})`} description="Der zugesagte Termin ist erreicht, die Rechnung noch offen.">
                <ul className="border-t border-line-strong">
                  {promises.map((promise) => {
                    const open = openOf(promise.invoice);
                    return (
                      <li key={promise.id} className="border-b border-line py-3">
                        <div className="flex items-baseline justify-between gap-4">
                          <p className="min-w-0">
                            <Link href={`/finanzen/rechnungen/${promise.invoiceId}`} className="link num font-semibold">
                              {promise.invoice.number}
                            </Link>
                          </p>
                          <p className="num flex-none font-semibold">{formatMoney(open)}</p>
                        </div>
                        <p className="text-sm text-ink-soft [overflow-wrap:anywhere]">{promise.invoice.company.name}</p>
                        <p className="mt-0.5 text-sm text-ink-mute [overflow-wrap:anywhere]">
                          <State tone={promise.promisedDate < today ? "bad" : "warn"} className="whitespace-normal">
                            Zugesagt bis {formatDay(promise.promisedDate)} ({relativeDay(promise.promisedDate, today)})
                          </State>
                          {promise.note ? ` – ${promise.note}` : ""}
                        </p>
                        {(canFinalize || canNote) && (
                          <div className="mt-2 flex flex-wrap items-center gap-2">
                            {canFinalize && <PayInvoiceDialog invoice={{ id: promise.invoiceId, number: promise.invoice.number, title: promise.invoice.title, openCents: open, company: promise.invoice.company.name }} today={today} triggerClassName="btn btn-secondary btn-sm" />}
                            {canNote && <PromiseDialog row={{ invoiceId: promise.invoiceId, number: promise.invoice.number ?? "", openCents: open }} today={today} triggerClassName="btn btn-quiet btn-sm" />}
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </Section>
            )}

            {payments.length > 0 && (
              <Section
                title={`Zahlungseingänge zuordnen (${payments.length})`}
                description="Eingegangen, aber noch keiner Rechnung vollständig zugeordnet."
                actions={
                  <Link href="/finanzen/zahlungen?zuordnung=offen" className="link text-sm">
                    Zu den Zahlungen
                  </Link>
                }
              >
                <ul className="border-t border-line-strong">
                  {payments.map((payment) => {
                    const rest = free.get(payment.id) ?? 0;
                    const payer = payment.payerName || payment.company?.name || "Zahler unbekannt";
                    return (
                      <li key={payment.id} className="border-b border-line py-3">
                        <div className="flex items-baseline justify-between gap-4">
                          <p className="min-w-0 font-medium text-ink [overflow-wrap:anywhere]">{payer}</p>
                          <p className="num flex-none font-semibold">{formatMoney(rest)}</p>
                        </div>
                        <p className="text-sm text-ink-mute [overflow-wrap:anywhere]">
                          <span className="num">{formatDay(payment.receivedOn)}</span>
                          {payment.reference ? ` · ${payment.reference}` : ""}
                          {rest !== payment.amountCents ? ` · Rest von ${formatMoney(payment.amountCents)}` : ""}
                        </p>
                        {canFinalize && (
                          <div className="mt-2">
                            <Dialog
                              trigger={
                                <>
                                  <Icon name="link" size={12} /> Zuordnen
                                </>
                              }
                              triggerClassName="btn btn-secondary btn-sm"
                              triggerLabel={`Zahlung von ${payer} zuordnen`}
                              title="Zahlungseingang zuordnen"
                              description={`${payer} · ${formatDay(payment.receivedOn)} · noch frei ${formatMoney(rest)}`}
                              wide
                            >
                              <AllocateForm payment={{ id: payment.id, freeCents: rest, reference: payment.reference, payerName: payment.payerName, companyId: payment.companyId }} openInvoices={openInvoices} />
                            </Dialog>
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </Section>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
