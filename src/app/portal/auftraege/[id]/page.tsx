import type { Metadata } from "next";
import Link from "next/link";
import { ContactBlock } from "@/components/portal/contact";
import { DateList } from "@/components/portal/dates";
import { FileList } from "@/components/portal/file-link";
import { HistoryList } from "@/components/portal/history";
import { PointList } from "@/components/portal/points";
import { QueryCard } from "@/components/portal/query-card";
import { PORTAL_DELIVERABLE_STATE, PORTAL_ORDER_STATE, wordingOf } from "@/components/portal/wording";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionForm, Field, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { Pagination, State } from "@/components/ui/page";
import { formatDay, today, toDay } from "@/lib/dates";
import { formatQuantity } from "@/lib/money";
import { pageParam, type RawParams } from "@/lib/params";
import { getAgency } from "@/lib/settings";
import { answerQueryAction, askQuestionAction } from "../../actions";
import { agreedScope, getOrder, getOrderPoints, orderQueries, publishedFiles, reachedMilestones, recentActivities, upcomingDates, type PortalOrder } from "../../data";

const HISTORY_PAGE = 10;

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> {
  const { id } = await params;
  const order = await getOrder(id);
  return { title: order.title };
}

/** Der Stand des Auftrags als ein Satz – ohne Fachbegriffe der Agentur. */
function standOf(order: PortalOrder, open: number): { sentence: string; detail: string | null } {
  switch (order.status) {
    case "PREPARING":
      return { sentence: "Wir bereiten Ihren Auftrag vor.", detail: open > 0 ? "Damit wir starten können, brauchen wir noch etwas von Ihnen." : "Sobald alles bereitliegt, beginnen wir mit der Arbeit." };
    case "PAUSED":
      return { sentence: "Der Auftrag ist pausiert.", detail: "Sobald es weitergeht, melden wir uns bei Ihnen." };
    case "COMPLETED":
      return { sentence: "Der Auftrag ist abgeschlossen.", detail: order.completedAt ? `Abgeschlossen am ${formatDay(toDay(order.completedAt))}.` : null };
    default:
      return open > 0
        ? { sentence: open === 1 ? "Wir arbeiten an Ihrem Auftrag – ein Punkt wartet auf Sie." : `Wir arbeiten an Ihrem Auftrag – ${open} Punkte warten auf Sie.`, detail: null }
        : { sentence: "Wir arbeiten an Ihrem Auftrag.", detail: "Von Ihnen brauchen wir im Moment nichts." };
  }
}

function itemTerms(item: { quantityMilli: number; unit: string; costKind: string; mediaPayer: string | null; billing: string; termMonths: number | null; includedRevisions: number; sourceChangeRequestId: string | null }): string[] {
  const terms: string[] = [];
  if (item.sourceChangeRequestId) terms.push("Nachtrag");
  if (item.billing === "MONTHLY") terms.push(item.termMonths ? `monatlich, Laufzeit ${item.termMonths} Monate` : "monatlich");
  else if (item.quantityMilli !== 1000 && item.unit) terms.push(`${formatQuantity(item.quantityMilli)} ${item.unit}`);
  if (item.costKind === "MEDIA_BUDGET") terms.push(item.mediaPayer === "VIA_AGENCY" ? "Werbebudget, Abrechnung über uns" : "Werbebudget, Sie zahlen direkt an den Anbieter");
  if (item.includedRevisions > 0) terms.push(item.includedRevisions === 1 ? "1 Korrekturrunde enthalten" : `${item.includedRevisions} Korrekturrunden enthalten`);
  return terms;
}

/**
 * Auftrag aus Sicht des Kunden: Stand in einem Satz, was von ihm offen ist, was vereinbart
 * wurde, Termine, Dateien, Rückfragen und der veröffentlichte Verlauf.
 */
export default async function PortalOrderPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<RawParams> }) {
  const { id } = await params;
  const sp = await searchParams;
  const order = await getOrder(id);
  const { viewer, rights } = order;
  const page = pageParam(sp, "verlauf");
  const [points, dates, items, reached, files, queries, history, agency] = await Promise.all([
    getOrderPoints(order.id),
    upcomingDates(viewer, { orderId: order.id }),
    agreedScope(order),
    reachedMilestones(order),
    publishedFiles(order),
    orderQueries(order),
    recentActivities(viewer, { orderId: order.id, take: HISTORY_PAGE, skip: (page - 1) * HISTORY_PAGE }),
    getAgency(),
  ]);
  const now = today();
  const base = `/portal/auftraege/${order.id}`;
  const state = wordingOf(PORTAL_ORDER_STATE, order.status);
  const stand = standOf(order, points.mine.length);
  const nextMilestone = dates.find((d) => d.kind === "MILESTONE") ?? null;
  const openQueries = queries.filter((q) => q.status === "OPEN");
  const doneQueries = queries.filter((q) => q.status !== "OPEN");
  const agencyContact = { name: agency.name, email: agency.email || null, phone: agency.phone || null };

  return (
    <div className="grid gap-x-14 gap-y-9 lg:grid-cols-[minmax(0,1fr)_18.5rem]">
      <div className="min-w-0 space-y-8">
        <section aria-labelledby="stand">
          <p className="label flex flex-wrap items-center gap-x-3 gap-y-1">
            <span>Stand</span>
            <State tone={state.tone}>{state.label}</State>
          </p>
          <h2 id="stand" className="statement mt-2 max-w-2xl text-2xl sm:text-3xl">
            {stand.sentence}
          </h2>
          {stand.detail && <p className="mt-2 text-ink-soft">{stand.detail}</p>}
          <dl className="mt-3 flex flex-wrap gap-x-8 gap-y-1.5 text-base">
            {order.startDate && (
              <div className="flex gap-2">
                <dt className="text-ink-mute">Start</dt>
                <dd className="num">{formatDay(order.startDate)}</dd>
              </div>
            )}
            {nextMilestone && order.status !== "COMPLETED" && (
              <div className="flex min-w-0 flex-wrap gap-x-2">
                <dt className="text-ink-mute">Nächster Meilenstein</dt>
                <dd className="min-w-0 [overflow-wrap:anywhere]">
                  {nextMilestone.title} <span className="num">am {formatDay(nextMilestone.day)}</span>
                </dd>
              </div>
            )}
            {order.targetDate && order.status !== "COMPLETED" && (
              <div className="flex gap-2">
                <dt className="text-ink-mute">Geplanter Abschluss</dt>
                <dd className="num">{formatDay(order.targetDate)}</dd>
              </div>
            )}
          </dl>
        </section>

        {points.mine.length > 0 && (
          <section aria-labelledby="offen">
            <h2 id="offen" className="mb-2 text-lg">
              Von Ihnen offen
            </h2>
            <PointList points={points.mine} today={now} showOrder={false} label="Von Ihnen offen" />
          </section>
        )}

        {points.others.length > 0 && (
          <section aria-labelledby="kollegen">
            <h2 id="kollegen" className="text-lg">
              Bei Kolleginnen und Kollegen offen
            </h2>
            <p className="mb-2 mt-0.5 text-base text-ink-mute">Zur Kenntnis – diese Punkte liegen nicht bei Ihnen.</p>
            <PointList points={points.others} today={now} showOrder={false} label="Offen bei Kolleginnen und Kollegen" />
          </section>
        )}
      </div>

      <aside className="min-w-0 space-y-7 lg:col-start-2 lg:row-span-2 lg:border-l lg:border-line lg:pl-9">
        <section aria-labelledby="termine">
          <h2 id="termine" className="label mb-2">
            Nächste Termine
          </h2>
          {dates.length > 0 ? <DateList label="Nächste Termine" dates={dates} /> : <p className="text-base text-ink-mute">{order.status === "COMPLETED" ? "Keine weiteren Termine." : "Im Moment ist kein Termin geplant. Neue Termine erscheinen hier."}</p>}
          {reached.length > 0 && (
            <details className="group mt-3 text-base">
              <summary className="inline-flex min-h-8 list-none items-center gap-1.5 text-ink-mute hover:text-ink [&::-webkit-details-marker]:hidden">
                <Icon name="chevron-right" size={12} className="transition-transform group-open:rotate-90" />
                <span className="underline decoration-line-strong underline-offset-4">{reached.length === 1 ? "1 Meilenstein erreicht" : `${reached.length} Meilensteine erreicht`}</span>
              </summary>
              <ul className="mt-1.5 border-t border-line">
                {reached.map((m) => (
                  <li key={m.id} className="grid grid-cols-[5.25rem_minmax(0,1fr)] gap-x-3 border-b border-line py-2">
                    <span className="num text-ink-mute">{formatDay(m.doneAt ? toDay(m.doneAt) : m.plannedDate)}</span>
                    <span className="min-w-0 text-ink-soft [overflow-wrap:anywhere]">{m.title}</span>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </section>
        <ContactBlock person={order.leadUser} agency={agencyContact} />
      </aside>

      <div className="min-w-0 space-y-9 lg:col-start-1">
        <section aria-labelledby="vereinbart">
          <h2 id="vereinbart" className="mb-2 text-lg">
            Vereinbart
          </h2>
          {items.length > 0 ? (
            <ul className="border-t border-line">
              {items.map((item) => {
                const terms = itemTerms(item);
                return (
                  <li key={item.id} className="border-b border-line py-3">
                    <p className="font-semibold text-ink [overflow-wrap:anywhere]">{item.title}</p>
                    {item.description && <p className="prose-plain mt-0.5 text-base text-ink-soft">{item.description}</p>}
                    {item.intro && <p className="prose-plain mt-1 text-base text-ink-soft">{item.intro}</p>}
                    {terms.length > 0 && <p className="mt-1 text-sm text-ink-mute">{terms.join(" · ")}</p>}
                    {item.deliverables.length > 0 && (
                      <ul aria-label={`Ergebnisse: ${item.title}`} className="mt-2 space-y-1">
                        {item.deliverables.map((d) => {
                          const s = wordingOf(PORTAL_DELIVERABLE_STATE, d.status);
                          return (
                            <li key={d.id} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 text-base">
                              <span className="min-w-0 text-ink-soft [overflow-wrap:anywhere]">{d.title}</span>
                              <span className="flex flex-none items-baseline gap-3">
                                {d.dueDate && d.status !== "DELIVERED" && d.status !== "APPROVED" && <span className="num text-sm text-ink-mute">bis {formatDay(d.dueDate)}</span>}
                                <State tone={s.tone}>{s.label}</State>
                              </span>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="text-base text-ink-soft">{order.promisedOutcome || "Die vereinbarten Leistungen erscheinen hier, sobald der Auftrag vollständig angelegt ist."}</p>
          )}
          {rights.canApproveBudget || rights.receivesInvoices ? (
            <p className="mt-2.5 text-sm text-ink-mute">Preise und Zahlungsweise stehen in Ihrer Auftragsbestätigung{files.some((f) => f.category === "ORDER_CONFIRMATION") ? " unter „Dateien von uns“" : ""}.</p>
          ) : null}
        </section>

        <section aria-labelledby="dateien">
          <h2 id="dateien" className="mb-2 text-lg">
            Dateien von uns
          </h2>
          {files.length > 0 ? (
            <FileList label="Dateien von uns" files={files.map((f) => ({ id: f.id, originalName: f.originalName, mimeType: f.mimeType, sizeBytes: f.sizeBytes, meta: f.publishedAt ? <span className="num">veröffentlicht am {formatDay(toDay(f.publishedAt))}</span> : null }))} preview={viewer.preview} />
          ) : (
            <p className="text-base text-ink-mute">Noch keine Dateien. Was wir für Sie veröffentlichen, finden Sie hier.</p>
          )}
        </section>

        <section aria-labelledby="rueckfragen">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
            <h2 id="rueckfragen" className="text-lg">
              Rückfragen
            </h2>
            {!viewer.preview && (
              <Dialog
                trigger={
                  <>
                    <Icon name="message" size={14} /> Frage stellen
                  </>
                }
                title="Frage zum Auftrag stellen"
                description={`Ihre Frage geht an ${order.leadUser?.name ?? agency.name}. Die Antwort erscheint hier im Portal.`}
              >
                <ActionForm action={askQuestionAction} resetOnSuccess className="space-y-4">
                  <input type="hidden" name="orderId" value={order.id} />
                  <Field label="Worum geht es?" name="subject" required maxLength={160} size="lg" data-autofocus />
                  <TextArea label="Ihre Frage" name="body" required rows={5} size="lg" maxLength={5000} />
                  <DialogActions>
                    <SubmitButton pendingLabel="Wird gesendet …">Frage senden</SubmitButton>
                  </DialogActions>
                </ActionForm>
              </Dialog>
            )}
          </div>
          {queries.length === 0 ? (
            <p className="text-base text-ink-mute">Keine Rückfragen. Wenn etwas unklar ist, stellen Sie uns hier Ihre Frage – wir antworten im Portal.</p>
          ) : (
            <div className="space-y-3">
              {openQueries.map((q) => (
                <QueryCard key={q.id} query={q} canAnswer={q.canAnswer} answerAction={answerQueryAction} />
              ))}
              {openQueries.length === 0 && <p className="text-base text-ink-mute">Im Moment ist keine Rückfrage offen.</p>}
              {doneQueries.length > 0 && (
                <details className="group text-base">
                  <summary className="inline-flex min-h-8 list-none items-center gap-1.5 text-ink-mute hover:text-ink [&::-webkit-details-marker]:hidden">
                    <Icon name="chevron-right" size={12} className="transition-transform group-open:rotate-90" />
                    <span className="underline decoration-line-strong underline-offset-4">{doneQueries.length === 1 ? "1 beantwortete Rückfrage" : `${doneQueries.length} beantwortete Rückfragen`}</span>
                  </summary>
                  <div className="mt-2 space-y-3">
                    {doneQueries.map((q) => (
                      <QueryCard key={q.id} query={q} canAnswer={false} answerAction={answerQueryAction} />
                    ))}
                  </div>
                </details>
              )}
            </div>
          )}
        </section>

        <section id="verlauf" aria-labelledby="verlauf-titel" className="scroll-mt-6">
          <h2 id="verlauf-titel" className="mb-2 text-lg">
            Verlauf
          </h2>
          {history.rows.length > 0 ? (
            <>
              <HistoryList rows={history.rows} agencyName={agency.name} canApproveBudget={rights.canApproveBudget} preview={viewer.preview} />
              <Pagination page={page} pageSize={HISTORY_PAGE} total={history.total} hrefFor={(p) => `${base}${p > 1 ? `?verlauf=${p}` : ""}#verlauf`} />
            </>
          ) : page > 1 ? (
            <p className="text-base text-ink-mute">
              Auf dieser Seite steht nichts mehr.{" "}
              <Link href={`${base}#verlauf`} className="link">
                Zum Anfang des Verlaufs
              </Link>
            </p>
          ) : (
            <p className="text-base text-ink-mute">Noch keine Einträge. Hier steht, was im Auftrag geschieht – zum Beispiel neue Entwürfe, Termine und Ihre Lieferungen.</p>
          )}
        </section>
      </div>
    </div>
  );
}
