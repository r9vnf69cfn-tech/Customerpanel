import type { Metadata } from "next";
import Link from "next/link";
import { ContactBlock } from "@/components/portal/contact";
import { DateList } from "@/components/portal/dates";
import { HistoryList } from "@/components/portal/history";
import { PointList, TimingText, pointTiming } from "@/components/portal/points";
import { PORTAL_ORDER_STATE, wordingOf } from "@/components/portal/wording";
import { Icon } from "@/components/ui/icons";
import { State } from "@/components/ui/page";
import { formatDay, today, toDay } from "@/lib/dates";
import { getAgency } from "@/lib/settings";
import { getAccountManager, getAllPoints, getOrders, getViewer, recentActivities, upcomingDates } from "./data";

export const metadata: Metadata = { title: "Übersicht" };

/** Größe des einen Satzes richtet sich nach seiner Länge – er soll auf dem Smartphone nicht den Schirm füllen. */
function statementSize(text: string): string {
  if (text.length <= 30) return "text-4xl sm:text-5xl";
  if (text.length <= 60) return "text-3xl sm:text-4xl";
  return "text-2xl sm:text-3xl";
}

/**
 * Übersicht des Kundenportals: oben genau eine nächste Handlung als Satz mit einer Schaltfläche,
 * direkt darunter, was danach geschieht und wer Ansprechperson ist. Alles Weitere folgt als Liste.
 */
export default async function PortalHome() {
  const viewer = await getViewer();
  const [points, orders, agency, recent, dates] = await Promise.all([getAllPoints(), getOrders(), getAgency(), recentActivities(viewer, { take: 5 }), upcomingDates(viewer, { take: 4 })]);
  const now = today();
  const next = points.mine[0] ?? null;
  const rest = points.mine.slice(1);
  const several = orders.length > 1;
  const titleOf = new Map(orders.map((o) => [o.id, o.title]));
  const focusOrder = (next?.orderId ? orders.find((o) => o.id === next.orderId) : null) ?? orders[0] ?? null;
  const person = focusOrder?.leadUser ?? (await getAccountManager());
  const agencyContact = { name: agency.name, email: agency.email || null, phone: agency.phone || null };
  const timing = next ? pointTiming(next, now) : null;
  const upcoming = dates[0] ?? null;
  const dateRows = dates.map((d) => ({ ...d, orderTitle: several ? titleOf.get(d.orderId) : null }));

  return (
    <div className="grid gap-x-14 gap-y-9 lg:grid-cols-[minmax(0,1fr)_18.5rem]">
      {/* Die eine nächste Handlung */}
      <section aria-labelledby="naechste-handlung" className="min-w-0">
        {next ? (
          <>
            <p className="label">Als Nächstes{next.orderTitle && several ? ` · ${next.orderTitle}` : ""}</p>
            <h1 id="naechste-handlung" className={`statement mt-2 max-w-3xl [overflow-wrap:anywhere] ${statementSize(next.title)}`}>
              {next.title}
            </h1>
            {next.detail && <p className="prose-plain mt-3 max-w-2xl text-md text-ink-soft">{next.detail}</p>}
            {timing && (
              <p className="mt-2.5 text-sm">
                <TimingText timing={timing} />
              </p>
            )}
            {next.href && (
              <div className="mt-5">
                <Link href={next.href} className="btn btn-primary btn-lg w-full sm:w-auto">
                  {next.action}
                  <Icon name="arrow-right" size={15} />
                </Link>
              </div>
            )}
          </>
        ) : orders.length > 0 ? (
          <>
            <p className="label">Als Nächstes</p>
            <h1 id="naechste-handlung" className="statement mt-2 max-w-3xl text-3xl sm:text-4xl">
              Im Moment ist nichts von Ihnen offen.
            </h1>
            <p className="mt-3 max-w-2xl text-md text-ink-soft">
              {upcoming
                ? `Wir arbeiten weiter. Nächster Termin: ${upcoming.title} am ${formatDay(upcoming.day)}${upcoming.time ? `, ${upcoming.time} Uhr` : ""}.`
                : "Wir arbeiten weiter und melden uns hier, sobald wir etwas von Ihnen brauchen."}
            </p>
            {focusOrder && (
              <div className="mt-5">
                <Link href={`/portal/auftraege/${focusOrder.id}`} className="btn btn-secondary btn-lg w-full sm:w-auto">
                  {several ? "Aufträge ansehen" : "Auftrag ansehen"}
                </Link>
              </div>
            )}
          </>
        ) : (
          <>
            <p className="label">Kundenportal</p>
            <h1 id="naechste-handlung" className="statement mt-2 max-w-3xl text-3xl sm:text-4xl">
              Für Sie ist noch kein Auftrag freigeschaltet.
            </h1>
            <p className="mt-3 max-w-2xl text-md text-ink-soft">Sobald Ihr Auftrag angelegt ist, finden Sie hier Briefing, Termine, Entwürfe und Dateien. Bei Fragen erreichen Sie uns direkt.</p>
          </>
        )}
      </section>

      {/* Was danach geschieht und wer hilft – auf dem Smartphone direkt unter der Handlung */}
      <aside className="min-w-0 space-y-7 lg:col-start-2 lg:row-span-2 lg:border-l lg:border-line lg:pl-9">
        {next && (
          <section aria-labelledby="danach">
            <h2 id="danach" className="label">
              Danach
            </h2>
            <p className="mt-1.5 text-ink">{next.after}</p>
            {next.holds && (
              <p className="mt-1.5 text-base text-ink-mute">
                Davon hängt ab: <span className="text-ink-soft">{next.holds.title}</span>
                {next.holds.date && <span className="num"> am {formatDay(next.holds.date)}</span>}.
              </p>
            )}
          </section>
        )}
        <ContactBlock person={person} agency={agencyContact} />
        {/* Termine stehen am breiten Bildschirm in der Randspalte, auf dem Smartphone unter den offenen Punkten. */}
        {dateRows.length > 0 && (
          <section aria-labelledby="termine" className="hidden lg:block">
            <h2 id="termine" className="label mb-2">
              Nächste Termine
            </h2>
            <DateList label="Nächste Termine" dates={dateRows} />
          </section>
        )}
      </aside>

      <div className="min-w-0 space-y-9 lg:col-start-1">
        {rest.length > 0 && (
          <section aria-labelledby="weitere">
            <h2 id="weitere" className="mb-2 text-lg">
              Außerdem von Ihnen offen
            </h2>
            <PointList points={rest} today={now} showOrder={several} label="Weitere offene Punkte" />
          </section>
        )}

        {points.others.length > 0 && (
          <section aria-labelledby="kollegen">
            <h2 id="kollegen" className="text-lg">
              Bei Kolleginnen und Kollegen offen
            </h2>
            <p className="mb-2 mt-0.5 text-base text-ink-mute">Zur Kenntnis – diese Punkte liegen nicht bei Ihnen.</p>
            <PointList points={points.others} today={now} showOrder={several} label="Offen bei Kolleginnen und Kollegen" />
          </section>
        )}

        {orders.length > 0 && (
          <section aria-labelledby="auftraege">
            <h2 id="auftraege" className="mb-2 text-lg">
              {several ? "Ihre Aufträge" : "Ihr Auftrag"}
            </h2>
            <ul className="border-t border-line">
              {orders.map((order) => {
                const state = wordingOf(PORTAL_ORDER_STATE, order.status);
                const meeting = order.meetings[0];
                const milestone = order.milestones[0];
                const nextDate = meeting && (!milestone?.plannedDate || toDay(meeting.scheduledAt).getTime() <= milestone.plannedDate.getTime()) ? { title: meeting.title, day: toDay(meeting.scheduledAt) } : milestone?.plannedDate ? { title: milestone.title, day: milestone.plannedDate } : null;
                const open = points.mine.filter((p) => p.orderId === order.id).length;
                return (
                  <li key={order.id} className="border-b border-line">
                    <Link href={`/portal/auftraege/${order.id}`} className="group -mx-2 flex items-start gap-3 rounded-md px-2 py-3 hover:bg-sheet">
                      <span className="min-w-0 flex-1">
                        <span className="block font-semibold text-ink [overflow-wrap:anywhere] group-hover:underline group-hover:decoration-line-strong group-hover:underline-offset-4">{order.title}</span>
                        <span className="mt-1 flex flex-wrap items-baseline gap-x-4 gap-y-0.5 text-sm text-ink-mute">
                          <State tone={state.tone}>{state.label}</State>
                          {open > 0 && <span>{open === 1 ? "1 Punkt von Ihnen offen" : `${open} Punkte von Ihnen offen`}</span>}
                          {order.status === "COMPLETED" && order.completedAt ? (
                            <span className="num">seit {formatDay(toDay(order.completedAt))}</span>
                          ) : (
                            nextDate && (
                              <span className="[overflow-wrap:anywhere]">
                                Nächster Termin: {nextDate.title} <span className="num">am {formatDay(nextDate.day)}</span>
                              </span>
                            )
                          )}
                        </span>
                        <span className="num mt-0.5 block text-xs text-ink-faint">{order.number}</span>
                      </span>
                      <Icon name="chevron-right" size={14} className="mt-1.5 flex-none text-ink-faint group-hover:text-ink" />
                    </Link>
                  </li>
                );
              })}
            </ul>
          </section>
        )}

        {dateRows.length > 0 && (
          <section aria-labelledby="termine-unten" className="lg:hidden">
            <h2 id="termine-unten" className="mb-2 text-lg">
              Nächste Termine
            </h2>
            <DateList label="Nächste Termine" dates={dateRows} />
          </section>
        )}

        {recent.rows.length > 0 && (
          <section aria-labelledby="zuletzt">
            <h2 id="zuletzt" className="mb-2 text-lg">
              Zuletzt
            </h2>
            <HistoryList
              rows={recent.rows.map((r) => ({ ...r, orderTitle: several && r.orderId ? titleOf.get(r.orderId) : null }))}
              agencyName={agency.name}
              canApproveBudget={false}
              preview={viewer.preview}
              compact
            />
            {focusOrder && recent.total > recent.rows.length && (
              <p className="mt-3 text-base">
                <Link href={`/portal/auftraege/${focusOrder.id}#verlauf`} className="link">
                  Ganzen Verlauf ansehen
                </Link>
              </p>
            )}
          </section>
        )}
      </div>
    </div>
  );
}
