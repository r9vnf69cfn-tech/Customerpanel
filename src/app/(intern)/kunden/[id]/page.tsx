import Link from "next/link";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionButton, ActionForm, Field, SelectField, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { EmptyState, Money, Section, State } from "@/components/ui/page";
import { ActivityFeed, type FeedItem } from "@/components/ui/timeline";
import { WaitingList } from "@/components/ui/waiting";
import { redactText } from "@/lib/activity-view";
import { clock, day, formatDay, formatDayShort, formatDayWeekday, relativeDay, toDay } from "@/lib/dates";
import { db } from "@/lib/db";
import { plural } from "@/lib/format";
import { INVOICE_TYPE, ORDER_KIND, ORDER_STATUS, QUOTE_STATUS } from "@/lib/labels";
import { openCents } from "@/server/billing";
import { addCompanyNoteAction, completeCommitmentAction } from "./actions";
import { activityWhere, forViewer, loadCompanyBlockers, loadCompanyContacts, loadCompanyFile } from "./data";

export default async function CompanyOverviewPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { user, company, perms, orders, openOrders, today } = await loadCompanyFile(id);
  const base = `/kunden/${company.id}`;
  const orderIds = orders.map((o) => o.id);
  const visibleActivity = await activityWhere(id);
  const year = today.getUTCFullYear();

  const [blockers, contacts, activities, commitments, quotes, invoices, paid, billed, meeting] = await Promise.all([
    loadCompanyBlockers(id),
    loadCompanyContacts(id),
    db.activity.findMany({ where: visibleActivity, orderBy: { occurredAt: "desc" }, take: 5 }),
    db.activity.findMany({
      where: { AND: [visibleActivity, { type: "COMMITMENT", doneAt: null }] },
      orderBy: [{ dueDate: { sort: "asc", nulls: "last" } }, { occurredAt: "asc" }],
      take: 20,
      select: { id: true, title: true, dueDate: true, orderId: true, authorLabel: true, authorUserId: true, ownerUserId: true },
    }),
    perms.sales
      ? db.quote.findMany({
          where: { companyId: id, status: { in: ["DRAFT", "SENT"] } },
          orderBy: { updatedAt: "desc" },
          take: 10,
          select: { id: true, number: true, title: true, status: true, versions: { orderBy: { versionNo: "desc" }, take: 1, select: { versionNo: true, validUntil: true } } },
        })
      : [],
    perms.finance
      ? db.invoice.findMany({
          where: { companyId: id, status: { in: ["ISSUED", "PARTIALLY_PAID"] }, type: { notIn: ["CANCELLATION", "CORRECTION"] } },
          orderBy: [{ dueDate: "asc" }],
          take: 50,
          select: { id: true, number: true, type: true, status: true, dueDate: true, grossCents: true, paidCents: true, creditedCents: true },
        })
      : [],
    perms.finance ? db.payment.aggregate({ where: { companyId: id, receivedOn: { gte: day(year, 1, 1), lt: day(year + 1, 1, 1) } }, _sum: { amountCents: true } }) : null,
    // Ob überhaupt schon etwas berechnet wurde: Ohne Rechnung gibt es zu Finanzen nichts zu zeigen.
    perms.finance ? db.invoice.count({ where: { companyId: id, status: { not: "DRAFT" } } }) : 0,
    db.meeting.findFirst({
      where: { status: "PLANNED", scheduledAt: { gte: new Date() }, OR: [...(perms.full ? [{ companyId: id, orderId: null }] : []), { orderId: { in: orderIds } }] },
      orderBy: { scheduledAt: "asc" },
      select: { title: true, scheduledAt: true, location: true, orderId: true },
    }),
  ]);

  const orderById = new Map(orders.map((o) => [o.id, o]));
  const waiting = blockers.map((b) => {
    const order = orderById.get(b.orderId);
    return { ...b, order: order && openOrders.length > 1 ? { label: order.number, href: `/auftraege/${order.id}` } : null };
  });
  const closedOrders = orders.filter((o) => o.status === "COMPLETED" || o.status === "CANCELLED");
  const feed: FeedItem[] = (await forViewer(id, activities)).map((a) => {
    const order = a.orderId ? orderById.get(a.orderId) : undefined;
    return { ...a, context: order ? { label: order.number, href: `/auftraege/${order.id}` } : null };
  });
  const openInvoices = invoices.map((invoice) => ({ ...invoice, open: openCents(invoice) })).filter((invoice) => invoice.open > 0);
  const openTotal = openInvoices.reduce((sum, invoice) => sum + invoice.open, 0);
  const overdue = openInvoices.filter((invoice) => invoice.dueDate && invoice.dueDate < today);
  const activeContacts = contacts.filter((c) => !c.archivedAt);
  const paidThisYear = paid?._sum.amountCents ?? 0;

  return (
    <div className="grid gap-x-10 gap-y-10 xl:grid-cols-[minmax(0,1fr)_21rem]">
      <div className="min-w-0 space-y-9">
        <Section title="Läuft gerade" description={openOrders.length > 0 ? `${plural(openOrders.length, "Auftrag", "Aufträge")} in Arbeit oder Vorbereitung` : undefined}>
          {openOrders.length === 0 ? (
            <EmptyState
              icon="folder"
              title="Kein laufender Auftrag"
              action={
                perms.salesManage && !company.archivedAt && quotes.length === 0 ? (
                  <Link href={`/vertrieb/angebote/neu?kunde=${company.id}`} className="btn btn-secondary btn-sm">
                    <Icon name="plus" size={12} /> Angebot anlegen
                  </Link>
                ) : undefined
              }
            >
              {quotes.length > 0
                ? `${plural(quotes.length, "Angebot ist", "Angebote sind")} offen. Mit der Annahme entsteht daraus der Auftrag.`
                : company.archivedAt
                  ? "Der Kunde ist archiviert."
                  : "Aufträge entstehen, sobald der Kunde ein Angebot annimmt."}
            </EmptyState>
          ) : (
            <ul className="border-t border-line-strong">
              {openOrders.map((order) => {
                const milestone = order.milestones[0];
                const stepLate = !!order.nextStepDue && order.nextStepDue < today;
                const state = ORDER_STATUS[order.status];
                return (
                  <li key={order.id} className="border-b border-line">
                    <Link href={`/auftraege/${order.id}`} className="grid gap-x-6 gap-y-1.5 py-3 hover:bg-ink/[0.025] focus-visible:bg-ink/[0.025] md:grid-cols-[minmax(0,5fr)_minmax(0,4fr)]">
                      <div className="min-w-0">
                        <p className="flex flex-wrap items-baseline gap-x-2.5">
                          <span className="label num">{order.number}</span>
                          <span className="label font-normal normal-case tracking-normal text-ink-mute">{ORDER_KIND[order.kind]}</span>
                          {order.status !== "ACTIVE" && <State tone={state.tone}>{state.label}</State>}
                        </p>
                        <p className="mt-0.5 font-semibold text-ink [overflow-wrap:anywhere]">{order.title}</p>
                        <p className="text-sm text-ink-mute">
                          {order.leadUser ? `Verantwortlich: ${order.leadUser.name}` : "Niemand verantwortlich"}
                          {milestone?.plannedDate && (
                            <>
                              {" · "}
                              <span className={milestone.plannedDate < today ? "font-medium text-red" : ""}>
                                {milestone.title} am <span className="num">{formatDayShort(milestone.plannedDate)}</span>
                              </span>
                            </>
                          )}
                        </p>
                      </div>
                      <div className="min-w-0 text-sm">
                        <p className="label">Nächster Schritt</p>
                        {order.nextStep ? (
                          <>
                            <p className="mt-0.5 text-base text-ink [overflow-wrap:anywhere]">{order.nextStep}</p>
                            {order.nextStepDue && (
                              <p className={`num ${stepLate ? "font-medium text-red" : "text-ink-mute"}`}>
                                bis {formatDayWeekday(order.nextStepDue)} · {relativeDay(order.nextStepDue, today)}
                              </p>
                            )}
                          </>
                        ) : (
                          <p className="mt-0.5 text-ink-mute">{order.status === "ACTIVE" ? "Keiner festgelegt" : "–"}</p>
                        )}
                      </div>
                    </Link>
                  </li>
                );
              })}
            </ul>
          )}
        </Section>

        {openOrders.length > 0 && (
          <Section id="warten" title="Wer wartet auf wen?">
            <WaitingList items={waiting} today={today} empty={openOrders.length > 1 ? "Niemand wartet – in keinem Auftrag ist etwas blockiert." : "Niemand wartet – nichts ist blockiert."} />
          </Section>
        )}

        {commitments.length > 0 && (
          <Section title="Zugesagt" description="Zusagen mit Termin, die noch offen sind – unsere und die des Kunden.">
            <ul className="border-t border-line-strong">
              {commitments.map((item) => {
                const order = item.orderId ? orderById.get(item.orderId) : undefined;
                const late = !!item.dueDate && item.dueDate < today;
                return (
                  <li key={item.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 border-b border-line py-2.5">
                    <div className="min-w-0">
                      <p className="text-base text-ink [overflow-wrap:anywhere]">{item.authorUserId === user.id ? item.title : redactText(user, item.title)}</p>
                      <p className="text-sm text-ink-mute">
                        {item.dueDate ? (
                          <span className={`num ${late ? "font-medium text-red" : ""}`}>
                            bis {formatDayWeekday(item.dueDate)} · {relativeDay(item.dueDate, today)}
                          </span>
                        ) : (
                          "ohne Termin"
                        )}
                        {item.authorLabel && ` · ${item.authorLabel}`}
                        {order && (
                          <>
                            {" · "}
                            <Link href={`/auftraege/${order.id}`} className="underline decoration-line-strong underline-offset-2 hover:text-ink">
                              {order.number}
                            </Link>
                          </>
                        )}
                      </p>
                    </div>
                    {(perms.full || item.ownerUserId === user.id || item.authorUserId === user.id) && (
                      <ActionButton action={completeCommitmentAction} fields={{ companyId: company.id, activityId: item.id }} className="btn btn-secondary btn-sm">
                        <Icon name="check" size={12} /> Eingelöst
                      </ActionButton>
                    )}
                  </li>
                );
              })}
            </ul>
          </Section>
        )}

        {perms.sales && quotes.length > 0 && (
          <Section title="Offene Angebote">
            <ul className="border-t border-line-strong">
              {quotes.map((quote) => {
                const version = quote.versions[0];
                const state = QUOTE_STATUS[quote.status];
                const expired = !!version?.validUntil && version.validUntil < today;
                return (
                  <li key={quote.id} className="border-b border-line">
                    <Link href={`/vertrieb/angebote/${quote.id}`} className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-5 gap-y-0.5 py-2.5 hover:bg-ink/[0.025] focus-visible:bg-ink/[0.025]">
                      <p className="min-w-0 text-base [overflow-wrap:anywhere]">
                        <span className="label num mr-2">{quote.number}</span>
                        <span className="font-medium text-ink">{quote.title}</span>
                        {version && version.versionNo > 1 && <span className="text-ink-mute"> · Version {version.versionNo}</span>}
                      </p>
                      <p className="text-sm">
                        <State tone={state.tone}>{state.label}</State>
                      </p>
                      {version?.validUntil && quote.status === "SENT" && (
                        <p className={`num col-span-2 text-sm ${expired ? "font-medium text-red" : "text-ink-mute"}`}>
                          gültig bis {formatDay(version.validUntil)} · {relativeDay(version.validUntil, today)}
                        </p>
                      )}
                    </Link>
                  </li>
                );
              })}
            </ul>
          </Section>
        )}

        {perms.finance && billed > 0 && (
          <Section
            title="Offene Rechnungen"
            description={
              openInvoices.length > 0
                ? `${plural(openInvoices.length, "Rechnung", "Rechnungen")} offen${overdue.length > 0 ? `, davon ${overdue.length} überfällig` : ""}`
                : undefined
            }
          >
            {openInvoices.length === 0 ? (
              <p className="text-sm text-ink-mute">Keine Rechnung offen.</p>
            ) : (
              <table className="tbl w-full">
                <thead>
                  <tr>
                    <th>Rechnung</th>
                    <th>Fällig</th>
                    <th className="r">Offen</th>
                  </tr>
                </thead>
                <tbody>
                  {openInvoices.map((invoice) => {
                    const late = !!invoice.dueDate && invoice.dueDate < today;
                    return (
                      <tr key={invoice.id}>
                        <td>
                          <Link href={`/finanzen/rechnungen/${invoice.id}`} className="link num">
                            {invoice.number ?? "ohne Nummer"}
                          </Link>
                          <span className="block text-sm text-ink-mute">{INVOICE_TYPE[invoice.type] ?? invoice.type}{invoice.status === "PARTIALLY_PAID" ? " · teilweise bezahlt" : ""}</span>
                        </td>
                        <td className={`num ${late ? "font-medium text-red" : ""}`}>
                          {formatDay(invoice.dueDate)}
                          {invoice.dueDate && <span className={`block text-sm ${late ? "" : "text-ink-mute"}`}>{relativeDay(invoice.dueDate, today)}</span>}
                        </td>
                        <td className="r">
                          <Money cents={invoice.open} className="font-medium" />
                          {invoice.open !== invoice.grossCents && <span className="num block text-sm text-ink-mute">von <Money cents={invoice.grossCents} /></span>}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
                {openInvoices.length > 1 && (
                  <tfoot>
                    <tr>
                      <td colSpan={2} className="font-medium">
                        Offen insgesamt
                      </td>
                      <td className="r">
                        <Money cents={openTotal} className="font-semibold" />
                      </td>
                    </tr>
                  </tfoot>
                )}
              </table>
            )}
            {paidThisYear > 0 && (
              <p className="mt-2 text-sm text-ink-mute">
                Zahlungseingang {year}: <Money cents={paidThisYear} className="text-ink-soft" />
              </p>
            )}
          </Section>
        )}

        {closedOrders.length > 0 && (
          <Section title="Frühere Aufträge">
            <ul className="border-t border-line-strong">
              {closedOrders.map((order) => (
                <li key={order.id} className="border-b border-line">
                  <Link href={`/auftraege/${order.id}`} className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-5 py-2 text-sm hover:bg-ink/[0.025] focus-visible:bg-ink/[0.025]">
                    <span className="min-w-0 [overflow-wrap:anywhere]">
                      <span className="label num mr-2">{order.number}</span>
                      <span className="text-base text-ink">{order.title}</span>
                    </span>
                    <span className="num text-ink-mute">{order.status === "CANCELLED" ? "storniert" : order.completedAt ? `abgeschlossen ${formatDay(toDay(order.completedAt))}` : "abgeschlossen"}</span>
                  </Link>
                </li>
              ))}
            </ul>
          </Section>
        )}
      </div>

      <aside className="min-w-0 space-y-8 xl:border-l xl:border-line xl:pl-8">
        {meeting && (
          <section>
            <h2 className="label">Nächster Termin</h2>
            <p className="num mt-1.5 text-base font-medium text-ink">
              {formatDayWeekday(toDay(meeting.scheduledAt))}, {clock(meeting.scheduledAt)}
            </p>
            <p className="text-sm text-ink-soft [overflow-wrap:anywhere]">
              {meeting.title}
              {meeting.location ? ` · ${meeting.location}` : ""}
            </p>
          </section>
        )}

        <section>
          <div className="flex items-baseline justify-between gap-3">
            <h2 className="label">Ansprechpartner</h2>
            {perms.full && (
              <Link href={`${base}/kontakte`} className="text-sm text-ink-mute underline decoration-line-strong underline-offset-2 hover:text-ink">
                Kontakte und Befugnisse
              </Link>
            )}
          </div>
          {activeContacts.length === 0 ? (
            <p className="mt-2 text-sm text-ink-mute">
              Noch kein Ansprechpartner angelegt.
              {perms.manage && (
                <>
                  {" "}
                  <Link href={`${base}/kontakte`} className="link">
                    Kontakt anlegen
                  </Link>
                </>
              )}
            </p>
          ) : (
            <ul className="mt-1">
              {activeContacts.slice(0, 5).map((contact) => (
                <li key={contact.id} className="border-b border-line py-2 last:border-b-0">
                  <p className="text-base text-ink [overflow-wrap:anywhere]">
                    {contact.name}
                    {contact.position && <span className="text-ink-mute"> · {contact.position}</span>}
                  </p>
                  <p className="flex flex-wrap gap-x-3 text-sm text-ink-mute [overflow-wrap:anywhere]">
                    {contact.email && (
                      <a href={`mailto:${contact.email}`} className="hover:text-ink">
                        {contact.email}
                      </a>
                    )}
                    {(contact.phone || contact.mobile) && (
                      <a href={`tel:${(contact.phone ?? contact.mobile ?? "").replace(/[^\d+]/g, "")}`} className="num hover:text-ink">
                        {contact.phone ?? contact.mobile}
                      </a>
                    )}
                  </p>
                </li>
              ))}
              {activeContacts.length > 5 && <li className="pt-2 text-sm text-ink-mute">und {activeContacts.length - 5} weitere</li>}
            </ul>
          )}
        </section>

        {perms.full && (
          <section>
            <h2 className="label">Stammdaten</h2>
            <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-sm">
              <dt className="text-ink-mute">Kunde seit</dt>
              <dd className="num text-ink">{formatDay(toDay(company.createdAt))}</dd>
              {company.origin && (
                <>
                  <dt className="text-ink-mute">Herkunft</dt>
                  <dd className="text-ink [overflow-wrap:anywhere]">{company.origin}</dd>
                </>
              )}
              <dt className="text-ink-mute">Zahlungsziel</dt>
              <dd className="num text-ink">{company.paymentTermDays !== null ? `${company.paymentTermDays} Tage` : "Vorgabe der Agentur"}</dd>
              {company.vatId && (
                <>
                  <dt className="text-ink-mute">USt-IdNr.</dt>
                  <dd className="num text-ink [overflow-wrap:anywhere]">{company.vatId}</dd>
                </>
              )}
              {company.leitwegId && (
                <>
                  <dt className="text-ink-mute">Leitweg-ID</dt>
                  <dd className="num text-ink [overflow-wrap:anywhere]">{company.leitwegId}</dd>
                </>
              )}
            </dl>
            {company.notes && <p className="prose-plain mt-3 border-l-2 border-line-strong pl-3 text-sm text-ink-soft">{company.notes}</p>}
          </section>
        )}

        <Section
          title="Zuletzt"
          actions={
            perms.full && !company.archivedAt ? (
              <Dialog trigger={<><Icon name="plus" size={12} /> Festhalten</>} triggerClassName="btn btn-secondary btn-sm" title="Am Kunden festhalten" description="Für alles, was nicht zu einem einzelnen Auftrag gehört. Notizen sind intern.">
                <ActionForm action={addCompanyNoteAction} className="space-y-4" resetOnSuccess>
                  <input type="hidden" name="companyId" value={company.id} />
                  <SelectField label="Art" name="type" defaultValue="NOTE">
                    <option value="NOTE">Notiz</option>
                    <option value="CALL">Telefonat</option>
                    <option value="MEETING">Besprechung</option>
                    <option value="CUSTOMER_REQUEST">Kundenwunsch</option>
                    <option value="DECISION">Entscheidung</option>
                    <option value="COMMITMENT">Zusage an den Kunden</option>
                  </SelectField>
                  <Field label="Worum geht es?" name="title" required maxLength={200} data-autofocus />
                  <TextArea label="Einzelheiten" name="body" rows={4} maxLength={4000} />
                  <Field label="Zugesagt bis" name="dueDate" type="date" hint="Nur bei einer Zusage: Sie erscheint zum Termin in „Heute“." />
                  <DialogActions>
                    <SubmitButton pendingLabel="Speichert …">Festhalten</SubmitButton>
                  </DialogActions>
                </ActionForm>
              </Dialog>
            ) : undefined
          }
        >
          <ActivityFeed items={feed} compact empty="Zu diesem Kunden ist noch nichts festgehalten." />
          {feed.length > 0 && (
            <p className="mt-3 text-sm">
              <Link href={`${base}/verlauf`} className="text-ink-mute underline decoration-line-strong underline-offset-2 hover:text-ink">
                Ganzen Verlauf ansehen
              </Link>
            </p>
          )}
        </Section>
      </aside>
    </div>
  );
}
