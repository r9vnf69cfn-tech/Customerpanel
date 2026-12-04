import Link from "next/link";
import { forbidden } from "next/navigation";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionButton, ActionForm, SubmitButton, TextArea } from "@/components/ui/form";
import { Explain, Money, Section, State } from "@/components/ui/page";
import { formatDay, formatDayShort, formatPeriod, toDay } from "@/lib/dates";
import { db } from "@/lib/db";
import { plural } from "@/lib/format";
import { BILLABLE_STATUS, BILLING_MODE, INVOICE_TYPE } from "@/lib/labels";
import { formatDuration, formatMoney, lineNet } from "@/lib/money";
import { orderFinance } from "@/server/billing";
import { createDraftAction, markReadyAction } from "@/app/(intern)/finanzen/actions";
import { invoiceState, openOf, prepareLabel, triggerLabel } from "@/app/(intern)/finanzen/lib";
import { loadOrderFile } from "../data";

// Finanzen eines Auftrags. Vier Stände stehen getrennt nebeneinander: vereinbart, abrechenbar,
// berechnet, bezahlt. Abgerechnet wird nur, was vereinbart und abrechenbar ist; Werbebudget,
// das der Kunde direkt an die Plattform zahlt, erscheint in keiner dieser Zahlen.

const ROWS = "lg:grid-cols-[minmax(0,1fr)_7.5rem_12rem_12.5rem]";

export default async function OrderFinancePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { order, perms, today } = await loadOrderFile(id);
  if (!perms.finance) forbidden();

  const [finance, billables, invoices, changes, expenses] = await Promise.all([
    orderFinance(db, id, today),
    db.billableItem.findMany({
      where: { orderId: id },
      orderBy: [{ sortOrder: "asc" }, { plannedDate: "asc" }, { createdAt: "asc" }],
      include: {
        milestone: { select: { title: true, plannedDate: true, status: true } },
        invoiceLines: { where: { invoice: { status: { in: ["DRAFT", "ISSUED", "PARTIALLY_PAID", "PAID"] }, type: { not: "CANCELLATION" } } }, select: { invoice: { select: { id: true, number: true, title: true, status: true } } } },
      },
    }),
    db.invoice.findMany({ where: { orderId: id }, orderBy: [{ issueDate: { sort: "desc", nulls: "first" } }, { createdAt: "desc" }] }),
    db.changeRequest.findMany({ where: { orderId: id, status: { in: ["OFFERED", "CONFIRMED"] } }, orderBy: { number: "asc" } }),
    db.expense.findMany({ where: { orderId: id }, orderBy: { date: "desc" } }),
  ]);

  const base = `/auftraege/${order.id}`;
  const items = order.items.filter((i) => i.status !== "CANCELLED");
  const media = items.filter((i) => i.costKind === "MEDIA_BUDGET");
  const monthly = items.filter((i) => i.billing === "MONTHLY" && i.costKind !== "MEDIA_BUDGET");
  const original = items.filter((i) => i.billing === "ONE_TIME" && i.costKind !== "MEDIA_BUDGET" && !i.sourceChangeRequestId);
  const originalIds = new Set(original.map((i) => i.id));
  const originalCents = original.reduce((sum, i) => sum + i.netCents, 0);
  const live = billables.filter((b) => b.status !== "CANCELLED");
  const plan = live.filter((b) => b.sourceType === "PAYMENT_PLAN" && b.orderItemId && originalIds.has(b.orderItemId));
  const invoicedOriginal = plan.filter((b) => b.status === "INVOICED").reduce((sum, b) => sum + b.netCents, 0);
  const confirmed = changes.filter((c) => c.status === "CONFIRMED");
  const offered = changes.filter((c) => c.status === "OFFERED");
  const changeBillable = (changeId: string) => billables.find((b) => b.sourceType === "CHANGE_REQUEST" && b.sourceId === changeId) ?? null;
  const invoiceOf = (b: (typeof billables)[number]) => b.invoiceLines[0]?.invoice ?? null;

  // Betreuungsmonate: offene vollständig, berechnete nur die jüngsten – der Rest steht bei den Rechnungen.
  const periods = live.filter((b) => b.sourceType === "CONTRACT_PERIOD").sort((a, b) => (b.servicePeriodStart?.getTime() ?? 0) - (a.servicePeriodStart?.getTime() ?? 0));
  const periodsOpen = periods.filter((b) => b.status !== "INVOICED");
  const periodsInvoiced = periods.filter((b) => b.status === "INVOICED");
  const periodsShown = [...periodsOpen, ...periodsInvoiced.slice(0, 2)].sort((a, b) => (b.servicePeriodStart?.getTime() ?? 0) - (a.servicePeriodStart?.getTime() ?? 0));
  const groups = [
    { key: "plan", title: "Zahlungsplan", hint: "Anteile der vereinbarten einmaligen Leistungen", rows: live.filter((b) => b.sourceType === "PAYMENT_PLAN") },
    { key: "changes", title: "Bestätigte Nachträge", hint: "gesondert vereinbart und gesondert abrechenbar", rows: live.filter((b) => b.sourceType === "CHANGE_REQUEST") },
    { key: "periods", title: "Betreuungsmonate", hint: periodsInvoiced.length > 2 ? `${periodsInvoiced.length - 2} frühere Monate sind berechnet und stehen unten bei den Rechnungen` : "je Monat der laufenden Betreuung", rows: periodsShown },
    { key: "extra", title: "Zusatzbudget", hint: "freigegebene Mehrstunden", rows: live.filter((b) => b.sourceType === "EXTRA_BUDGET") },
    { key: "other", title: "Weitere Positionen", hint: "", rows: live.filter((b) => !["PAYMENT_PLAN", "CHANGE_REQUEST", "CONTRACT_PERIOD", "EXTRA_BUDGET"].includes(b.sourceType)) },
  ].filter((g) => g.rows.length > 0);
  const readyFree = live.filter((b) => b.status === "READY" && !invoiceOf(b));
  const oneTime = finance.originalFeeCents + finance.changeFeeCents + finance.thirdPartyCents;

  const ledger: { label: string; value: string; note: string; tone?: "warn" | "bad" }[] = [
    {
      label: "Vereinbart",
      value: formatMoney(oneTime > 0 ? oneTime : finance.monthlyFeeCents),
      note: [oneTime > 0 ? "einmalig netto" : "netto je Monat", oneTime > 0 && finance.monthlyFeeCents > 0 ? `dazu ${formatMoney(finance.monthlyFeeCents)} je Monat` : null, finance.changeFeeCents > 0 ? `davon ${formatMoney(finance.changeFeeCents)} aus Nachträgen` : null].filter(Boolean).join(" · "),
    },
    { label: "Abrechenbar", value: formatMoney(finance.readyCents), note: finance.plannedCents > 0 ? `netto · weitere ${formatMoney(finance.plannedCents)} geplant` : "netto, bereit zur Abrechnung", tone: finance.readyCents > 0 ? "warn" : undefined },
    { label: "Berechnet", value: formatMoney(finance.invoicedNetCents), note: `netto · ${formatMoney(finance.invoicedGrossCents)} brutto` },
    {
      label: "Bezahlt",
      value: formatMoney(finance.paidCents),
      note: finance.overdueCents > 0 ? `brutto · ${formatMoney(finance.openCents)} offen, davon ${formatMoney(finance.overdueCents)} überfällig` : finance.openCents > 0 ? `brutto · ${formatMoney(finance.openCents)} offen` : "brutto · nichts offen",
      tone: finance.overdueCents > 0 ? "bad" : undefined,
    },
  ];

  return (
    <div className="space-y-10">
      <section aria-label="Stand der Abrechnung">
        <dl className="grid grid-cols-2 gap-px border-y border-line-strong bg-line lg:grid-cols-4">
          {ledger.map((entry) => (
            <div key={entry.label} className="min-w-0 bg-paper px-3 py-3 lg:first:pl-0">
              <dt className="label">{entry.label}</dt>
              <dd className="num mt-1 text-lg font-semibold text-ink">{entry.value}</dd>
              <dd className={`mt-0.5 text-xs ${entry.tone === "bad" ? "font-medium text-red" : entry.tone === "warn" ? "text-amber" : "text-ink-mute"}`}>{entry.note}</dd>
            </div>
          ))}
        </dl>
        {media.length > 0 && (
          <p className="mt-2 text-xs text-ink-mute">
            Werbebudget {media.map((m) => `${formatMoney(m.netCents)} ${BILLING_MODE[m.billing]}${m.mediaPayer === "VIA_AGENCY" ? " über die Agentur" : " direkt an die Plattform"}`).join(", ")} – kein Agenturumsatz und in keiner dieser Zahlen enthalten.
          </p>
        )}
      </section>

      <div className="grid gap-x-12 gap-y-10 xl:grid-cols-[minmax(0,1fr)_21rem]">
        <div className="min-w-0 space-y-10">
          {original.length > 0 && (
            <Section title="Auftragswert der einmaligen Leistungen" description="Ursprünglich vereinbart, davon berechnet und was noch aussteht. Nachträge stehen getrennt darunter.">
              <dl className="max-w-2xl">
                {original.map((item) => (
                  <div key={item.id} className="flex items-baseline justify-between gap-6 border-b border-line py-1.5">
                    <dt className="min-w-0 [overflow-wrap:anywhere]">{item.title}</dt>
                    <dd className="num text-right">{formatMoney(item.netCents)}</dd>
                  </div>
                ))}
                <div className="flex items-baseline justify-between gap-6 border-b border-line py-1.5">
                  <dt className="font-medium">Ursprünglicher Auftragswert</dt>
                  <dd className="num text-right font-medium">{formatMoney(originalCents)}</dd>
                </div>
                <div className="flex items-baseline justify-between gap-6 border-b border-ink py-1.5">
                  <dt className="min-w-0 text-ink-soft [overflow-wrap:anywhere]">
                    Davon berechnet
                    {plan.filter((b) => b.status === "INVOICED").length > 0 && (
                      <span className="text-ink-mute">
                        {" "}
                        (
                        {plan
                          .filter((b) => b.status === "INVOICED")
                          .map((b) => `${b.title.split(" – ")[0]}${invoiceOf(b)?.number ? ` · ${invoiceOf(b)!.number}` : ""}`)
                          .join(", ")}
                        )
                      </span>
                    )}
                  </dt>
                  <dd className="num text-right">{invoicedOriginal > 0 ? `− ${formatMoney(invoicedOriginal)}` : formatMoney(0)}</dd>
                </div>
                <div className="flex items-baseline justify-between gap-6 py-2">
                  <dt className="text-md font-semibold">Verbleibender ursprünglicher Auftragswert</dt>
                  <dd className="num text-right text-md font-semibold">{formatMoney(originalCents - invoicedOriginal)}</dd>
                </div>
              </dl>

              <div className="mt-4 max-w-2xl">
                <p className="label border-b border-line-strong pb-1.5">Nachträge – getrennt vom ursprünglichen Auftragswert</p>
                {confirmed.length === 0 && offered.length === 0 && <p className="py-2 text-sm text-ink-mute">Zu diesem Auftrag gibt es keinen Nachtrag.</p>}
                {confirmed.map((change) => {
                  const billable = changeBillable(change.id);
                  const invoice = billable ? invoiceOf(billable) : null;
                  return (
                    <div key={change.id} className="flex items-baseline justify-between gap-6 border-b border-line py-1.5">
                      <div className="min-w-0">
                        <p className="[overflow-wrap:anywhere]">
                          <span className="num text-ink-mute">{change.number}</span> {change.title}
                        </p>
                        <p className="text-xs text-ink-mute">
                          bestätigt{change.confirmedAt ? ` am ${formatDay(toDay(change.confirmedAt))}` : ""}
                          {change.confirmedByName ? ` von ${change.confirmedByName}` : ""} ·{" "}
                          {invoice?.number ? `berechnet mit ${invoice.number}` : invoice ? "im Rechnungsentwurf" : billable?.status === "READY" ? "abrechenbar" : "noch nicht abrechenbar"}
                        </p>
                      </div>
                      <p className="num text-right">{formatMoney(billable?.netCents ?? lineNet({ quantityMilli: change.quantityMilli, unitPriceCents: change.unitPriceCents, discountBp: 0 }))}</p>
                    </div>
                  );
                })}
                {offered.map((change) => (
                  <div key={change.id} className="flex items-baseline justify-between gap-6 border-b border-line py-1.5 text-ink-mute">
                    <div className="min-w-0">
                      <p className="[overflow-wrap:anywhere]">
                        <span className="num">{change.number}</span> {change.title}
                      </p>
                      <p className="text-xs">
                        angeboten, vom Kunden noch nicht bestätigt – zählt weder zum Auftragswert noch zu den abrechenbaren Beträgen.{" "}
                        <Link href={`${base}/umfang`} className="link">
                          Zum Nachtrag
                        </Link>
                      </p>
                    </div>
                    <p className="num text-right">({formatMoney(lineNet({ quantityMilli: change.quantityMilli, unitPriceCents: change.unitPriceCents, discountBp: 0 }))})</p>
                  </div>
                ))}
                {confirmed.length > 0 && (
                  <div className="flex items-baseline justify-between gap-6 py-1.5">
                    <p className="font-medium">Bestätigte Nachträge</p>
                    <p className="num text-right font-medium">{formatMoney(finance.changeFeeCents)}</p>
                  </div>
                )}
              </div>
            </Section>
          )}

          <Section
            title="Abrechenbare Positionen"
            description="Jede Position kennt ihren Ursprung und steht höchstens auf einer gültigen Rechnung."
            actions={
              perms.financePrepare &&
              readyFree.length > 1 && (
                <ActionForm action={createDraftAction} errorAsToast>
                  {readyFree.map((b) => (
                    <input key={b.id} type="hidden" name="billableIds[]" value={b.id} />
                  ))}
                  <SubmitButton className="btn btn-secondary btn-sm" pendingLabel="Bereitet vor …">
                    Alle {readyFree.length} bereiten Positionen in eine Rechnung
                  </SubmitButton>
                </ActionForm>
              )
            }
          >
            {groups.length === 0 ? (
              <div className="rounded-md border border-dashed border-line-strong px-5 py-6">
                <p className="font-medium text-ink">Für diesen Auftrag ist nichts abzurechnen.</p>
                <p className="mt-0.5 max-w-xl text-sm text-ink-mute">Abrechenbare Positionen entstehen aus dem Zahlungsplan des Angebots, aus Betreuungsmonaten und aus bestätigten Nachträgen.</p>
              </div>
            ) : (
              <div>
                <div className={`hidden gap-x-5 border-b border-line-strong pb-1.5 lg:grid ${ROWS}`}>
                  <span className="label">Position, Ursprung und Zeitpunkt</span>
                  <span className="label text-right">Netto</span>
                  <span className="label">Zustand</span>
                  <span className="label sr-only">Aktion</span>
                </div>
                {groups.map((group) => (
                  <div key={group.key}>
                    <p className="flex flex-wrap items-baseline gap-x-2 border-b border-line bg-well/60 px-2 py-1 text-xs">
                      <span className="font-semibold text-ink-soft">{group.title}</span>
                      {group.hint && <span className="text-ink-mute">{group.hint}</span>}
                    </p>
                    <ul>
                      {group.rows.map((b) => {
                        const invoice = invoiceOf(b);
                        const state = BILLABLE_STATUS[b.status];
                        const when = [
                          triggerLabel(b.trigger),
                          b.trigger === "MILESTONE" && b.milestone ? `„${b.milestone.title}“` : null,
                          b.status === "PLANNED" && (b.milestone?.plannedDate ?? b.plannedDate) ? `voraussichtlich ${formatDayShort(b.milestone?.plannedDate ?? b.plannedDate)}` : null,
                        ]
                          .filter(Boolean)
                          .join(" · ");
                        return (
                          <li key={b.id} className={`grid grid-cols-[minmax(0,1fr)_auto] gap-x-5 gap-y-1 border-b border-line py-2.5 lg:items-baseline ${ROWS}`}>
                            <div className="min-w-0">
                              <p className="font-medium text-ink [overflow-wrap:anywhere]">{b.title}</p>
                              <p className="text-xs text-ink-mute [overflow-wrap:anywhere]">
                                {b.sourceLabel}
                                {b.servicePeriodStart ? ` · Leistungszeitraum ${formatPeriod(b.servicePeriodStart, b.servicePeriodEnd ?? b.servicePeriodStart)}` : ""}
                              </p>
                              {b.status !== "INVOICED" && <p className="mt-0.5 text-sm text-ink-soft [overflow-wrap:anywhere]">Abrechenbar {when}</p>}
                            </div>
                            <p className="num col-start-2 row-start-1 text-right font-medium lg:col-start-auto lg:row-start-auto">{formatMoney(b.netCents)}</p>
                            <div className="min-w-0 text-sm">
                              {invoice ? (
                                <State tone={invoice.status === "DRAFT" ? "open" : "ok"}>
                                  {invoice.status === "DRAFT" ? "Im Entwurf · " : "Berechnet · "}
                                  <Link href={`/finanzen/rechnungen/${invoice.id}`} className="link num">
                                    {invoice.number ?? "öffnen"}
                                  </Link>
                                </State>
                              ) : (
                                <State tone={state.tone}>{state.label}</State>
                              )}
                            </div>
                            <div className="col-span-2 flex lg:col-span-1 lg:justify-end">
                              {perms.financePrepare && b.status === "READY" && !invoice && (
                                <ActionButton action={createDraftAction} fields={{ "billableIds[]": b.id }} className="btn btn-primary btn-sm">
                                  {prepareLabel([b.kind])}
                                </ActionButton>
                              )}
                              {perms.financePrepare && b.status === "PLANNED" && (
                                <Dialog trigger="Vorzeitig freigeben" triggerClassName="btn btn-quiet btn-sm" triggerLabel={`„${b.title}“ vorzeitig zur Abrechnung freigeben`} title="Vorzeitig zur Abrechnung freigeben" description={`„${b.title}“ wird regulär ${triggerLabel(b.trigger)} abrechenbar.`}>
                                  <ActionForm action={markReadyAction}>
                                    <input type="hidden" name="billableId" value={b.id} />
                                    <TextArea label="Warum schon jetzt?" name="reason" required rows={2} maxLength={300} data-autofocus hint="Die Begründung steht im Protokoll, zum Beispiel: mit dem Kunden vereinbart." />
                                    <DialogActions>
                                      <SubmitButton pendingLabel="Gibt frei …">Zur Abrechnung freigeben</SubmitButton>
                                    </DialogActions>
                                  </ActionForm>
                                </Dialog>
                              )}
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                ))}
              </div>
            )}
          </Section>

          <Section title="Rechnungen dieses Auftrags" actions={<Link href={`/finanzen/rechnungen?q=${encodeURIComponent(order.number)}&zustand=alle`} className="link text-sm">In der Rechnungsliste</Link>}>
            {invoices.length === 0 ? (
              <p className="text-sm text-ink-mute">Zu diesem Auftrag wurde noch keine Rechnung vorbereitet.</p>
            ) : (
              <div className="scrollbar-thin -mx-4 overflow-x-auto px-4 sm:mx-0 sm:px-0">
                <table className="tbl min-w-[44rem]">
                  <thead>
                    <tr>
                      <th>Beleg</th>
                      <th>Datum</th>
                      <th>Fällig</th>
                      <th className="r">Netto</th>
                      <th className="r">Brutto</th>
                      <th className="r">Offen</th>
                      <th>Zustand</th>
                    </tr>
                  </thead>
                  <tbody>
                    {invoices.map((invoice) => {
                      const state = invoiceState(invoice, today);
                      const open = openOf(invoice);
                      return (
                        <tr key={invoice.id}>
                          <td>
                            <Link href={`/finanzen/rechnungen/${invoice.id}`} className="link num font-medium">
                              {invoice.number ?? "Entwurf öffnen"}
                            </Link>
                            <span className="block text-xs text-ink-mute">{INVOICE_TYPE[invoice.type]}</span>
                          </td>
                          <td className="num">{formatDay(invoice.issueDate)}</td>
                          <td className={`num ${state.tone === "bad" ? "font-medium text-red" : ""}`}>{formatDay(invoice.dueDate)}</td>
                          <td className="r">
                            <Money cents={invoice.netCents} />
                          </td>
                          <td className="r">
                            <Money cents={invoice.grossCents} />
                          </td>
                          <td className="r">{invoice.status === "DRAFT" || invoice.type === "CANCELLATION" ? <span className="text-ink-mute">–</span> : <Money cents={open} className={open > 0 ? "font-medium" : "text-ink-mute"} />}</td>
                          <td>
                            <State tone={state.tone}>{state.label}</State>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Section>
        </div>

        <aside className="min-w-0 space-y-9">
          {monthly.length > 0 && (
            <Section title="Laufende Leistungen">
              <dl>
                {monthly.map((item) => (
                  <div key={item.id} className="flex items-baseline justify-between gap-4 border-b border-line py-1.5">
                    <dt className="min-w-0 [overflow-wrap:anywhere]">{item.title}</dt>
                    <dd className="num text-right">
                      {formatMoney(item.netCents)} <span className="text-xs text-ink-mute">je Monat</span>
                    </dd>
                  </div>
                ))}
              </dl>
              <p className="mt-1.5 text-xs text-ink-mute">Jeder Monat wird nach seinem Ende abrechenbar – siehe Betreuungsmonate.</p>
            </Section>
          )}

          {media.length > 0 && (
            <Section title="Werbebudget">
              <dl>
                {media.map((item) => (
                  <div key={item.id} className="flex items-baseline justify-between gap-4 border-b border-line py-1.5">
                    <dt className="min-w-0 [overflow-wrap:anywhere]">{item.title}</dt>
                    <dd className="num text-right">
                      {formatMoney(item.netCents)} <span className="text-xs text-ink-mute">{BILLING_MODE[item.billing]}</span>
                    </dd>
                  </div>
                ))}
              </dl>
              <p className="mt-1.5 text-sm text-ink-soft">
                {media.every((m) => m.mediaPayer !== "VIA_AGENCY")
                  ? "Zahlt der Kunde direkt an die Plattform. Kein Agenturumsatz – das Budget erscheint auf keiner Rechnung und in keiner Summe dieser Seite."
                  : "Über die Agentur abgerechnetes Budget ist ein durchlaufender Posten und kein Honorar."}
              </p>
            </Section>
          )}

          {perms.margins && (
            <Section title="Deckungsbeitrag" description="Ertrag des Auftrags – unabhängig davon, was schon bezahlt ist.">
              <table className="tbl tbl-inset">
                <thead>
                  <tr>
                    <th></th>
                    <th className="r">Plan</th>
                    <th className="r">Ist</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>Honorar</td>
                    <td className="r num">{oneTime > 0 ? formatMoney(oneTime) : "–"}</td>
                    <td className="r num">{formatMoney(finance.invoicedNetCents)}</td>
                  </tr>
                  <tr>
                    <td>Arbeitszeit</td>
                    <td className="r num">{finance.plannedMinutes === null ? <span className="text-amber">fehlt</span> : formatDuration(finance.plannedMinutes)}</td>
                    <td className="r num">{formatDuration(finance.actualMinutes)}</td>
                  </tr>
                  <tr>
                    <td>Arbeitskosten</td>
                    <td className="r num">{finance.plannedLabourCents === null ? <span className="text-amber">fehlt</span> : formatMoney(finance.plannedLabourCents)}</td>
                    <td className="r num">{formatMoney(finance.actualLabourCents)}</td>
                  </tr>
                  <tr>
                    <td>Fremdkosten</td>
                    <td className="r num">{finance.expectedExternalCents === null ? <span className="text-amber">fehlt</span> : formatMoney(finance.expectedExternalCents)}</td>
                    <td className="r num">{formatMoney(finance.actualExpenseCents)}</td>
                  </tr>
                  <tr>
                    <td className="font-semibold">Deckungsbeitrag</td>
                    <td className="r num font-semibold">{finance.expectedMarginCents === null ? <span className="text-amber">–</span> : formatMoney(finance.expectedMarginCents)}</td>
                    <td className={`r num font-semibold ${finance.actualMarginCents < 0 ? "text-red" : ""}`}>{formatMoney(finance.actualMarginCents)}</td>
                  </tr>
                </tbody>
              </table>
              {finance.missing.length > 0 && <p className="mt-2 text-xs text-amber [overflow-wrap:anywhere]">Es fehlt: {finance.missing.join(", ")}. Fehlende Werte werden nicht als 0 gerechnet.</p>}
              <div className="mt-2">
                <Explain summary="So wird gerechnet">
                  <p>Plan: vereinbartes Honorar der einmaligen Leistungen abzüglich kalkulierter Arbeitszeit zum internen Kostensatz und erwarteter Fremdkosten.</p>
                  <p className="mt-1">Ist: bisher berechnetes Honorar (netto) des gesamten Auftrags abzüglich erfasster Arbeitszeit und gebuchter Fremdkosten. Zahlungseingänge spielen hier keine Rolle – sie stehen oben unter „Bezahlt“.</p>
                  {finance.unratedMinutes > 0 && <p className="mt-1">{formatDuration(finance.unratedMinutes)} erfasste Zeit haben keinen Kostensatz und fehlen in den Arbeitskosten.</p>}
                </Explain>
              </div>
            </Section>
          )}

          <Section title="Fremdkosten" actions={<Link href="/finanzen/ausgaben" className="link text-sm">Ausgaben</Link>}>
            {expenses.length === 0 ? (
              <p className="text-sm text-ink-mute">Für diesen Auftrag sind keine Ausgaben gebucht.</p>
            ) : (
              <ul className="border-t border-line">
                {expenses.map((expense) => (
                  <li key={expense.id} className="flex items-baseline justify-between gap-4 border-b border-line py-1.5">
                    <div className="min-w-0">
                      <p className="[overflow-wrap:anywhere]">{expense.vendor}</p>
                      <p className="text-xs text-ink-mute [overflow-wrap:anywhere]">
                        <span className="num">{formatDay(expense.date)}</span> · {expense.category}
                        {expense.description ? ` · ${expense.description}` : ""}
                      </p>
                    </div>
                    <p className="num text-right">{formatMoney(expense.netCents)}</p>
                  </li>
                ))}
                <li className="flex items-baseline justify-between gap-4 py-1.5">
                  <p className="font-medium">{plural(expenses.length, "Beleg", "Belege")} netto</p>
                  <p className="num text-right font-medium">{formatMoney(finance.actualExpenseCents)}</p>
                </li>
              </ul>
            )}
          </Section>
        </aside>
      </div>
    </div>
  );
}
