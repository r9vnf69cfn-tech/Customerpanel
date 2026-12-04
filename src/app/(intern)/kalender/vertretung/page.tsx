import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { ActionButton } from "@/components/ui/form";
import { FilterBar, FilterSelect } from "@/components/ui/filter-bar";
import { Icon } from "@/components/ui/icons";
import { EmptyState, PageHeader } from "@/components/ui/page";
import { addDays, clock, formatDay, formatDayWeekday, formatPeriod, relativeDay, toDay, today as todayFn } from "@/lib/dates";
import { db } from "@/lib/db";
import { param, type RawParams } from "@/lib/params";
import { hasPermission } from "@/lib/permissions";
import { requirePermission } from "@/lib/session";
import { listAbsences } from "@/server/capacity";
import { takeOverTaskAction } from "../actions";
import { CalendarNav } from "../nav";
import { loadCover } from "./data";

export const metadata: Metadata = { title: "Vertretung" };

export default async function CoverPage({ searchParams }: { searchParams: Promise<RawParams> }) {
  const user = await requirePermission("capacity.view");
  const params = await searchParams;
  const today = todayFn();
  const [staff, absences] = await Promise.all([
    db.user.findMany({ where: { active: true, role: { in: ["OWNER", "PROJECT_LEAD", "STAFF", "FREELANCER"] } }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
    listAbsences({ from: today, to: addDays(today, 60) }),
  ]);
  // Vorgabe: wen ich gerade oder als Nächstes vertrete – sonst die nächste Abwesenheit im Team.
  // Sie steht in der Adresse, damit Auswahl, „Zurück“ und geteilte Links dasselbe zeigen.
  const person = staff.find((s) => s.id === param(params, "person")) ?? null;
  if (!person) {
    const suggested = absences.find((a) => a.substitute?.id === user.id) ?? absences.find((a) => a.userId !== user.id) ?? null;
    if (suggested && staff.some((s) => s.id === suggested.userId)) redirect(`/kalender/vertretung?person=${suggested.userId}`);
  }
  const absence = person ? (absences.find((a) => a.userId === person.id) ?? null) : null;
  const range = absence ? { from: absence.fromDate < today ? today : absence.fromDate, to: absence.toDate } : { from: today, to: addDays(today, 14) };
  const orders = person ? await loadCover(user, person.id, range, today) : [];
  const canTake = person && person.id !== user.id && (hasPermission(user, "tasks.manage") || absence?.substitute?.id === user.id);

  return (
    <div>
      <PageHeader title="Vertretung" description="Der Stand der Aufträge einer Person: letzter Eintrag, nächste Zusage, Ansprechpartner und was offen ist." />
      <CalendarNav user={user} />

      <FilterBar className="mb-5" label="Person">
        <FilterSelect name="person" label="Person" defaultValue={person?.id ?? ""} allLabel={person ? undefined : "Person wählen …"} options={staff.map((s) => ({ value: s.id, label: s.name }))} className="w-auto max-w-[16rem]" />
      </FilterBar>

      {!person ? (
        <EmptyState icon="users" title="In den nächsten Wochen ist niemand abwesend.">
          Wählen Sie eine Person, um den Stand ihrer Aufträge zu sehen. Abwesenheiten tragen Sie unter{" "}
          <Link href="/kalender/auslastung" className="link">
            Auslastung
          </Link>{" "}
          ein.
        </EmptyState>
      ) : (
        <>
          <p className="mb-6 max-w-3xl border-y border-line py-3 text-base">
            <span className="font-semibold">{person.name}</span>
            {absence ? (
              <>
                {" "}
                · {absence.kind} <span className="num">{absence.fromDate.getTime() === absence.toDate.getTime() ? formatDay(absence.fromDate) : formatPeriod(absence.fromDate, absence.toDate)}</span>
                {absence.fromDate <= today ? " (läuft)" : ` (${relativeDay(absence.fromDate, today)})`} · {absence.substitute ? `Vertretung: ${absence.substitute.name}` : "keine Vertretung benannt"}
                {absence.note ? <span className="block text-sm text-ink-mute">{absence.note}</span> : null}
              </>
            ) : (
              <span className="text-ink-mute"> · keine Abwesenheit eingetragen – gezeigt wird der Stand für die nächsten 14 Tage.</span>
            )}
          </p>

          {orders.length === 0 ? (
            <EmptyState icon="folder" title={`${person.name} führt zurzeit keinen offenen Auftrag, den Sie sehen dürfen.`} />
          ) : (
            <div className="space-y-10">
              {orders.map((order) => (
                <article key={order.id} aria-label={`${order.number} ${order.title}`} className="border-t border-line-strong pt-4">
                  <header className="mb-3 flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
                    <div className="min-w-0">
                      <h2 className="text-md [overflow-wrap:anywhere]">
                        <Link href={`/auftraege/${order.id}`} className="underline-offset-2 hover:underline">
                          {order.title}
                        </Link>
                      </h2>
                      <p className="text-sm text-ink-mute [overflow-wrap:anywhere]">
                        <span className="num">{order.number}</span> · {order.company} · {person.name}: {order.role}
                      </p>
                    </div>
                    <Link href={`/auftraege/${order.id}`} className="link text-sm">
                      Akte öffnen
                    </Link>
                  </header>

                  <div className="grid gap-x-12 gap-y-5 lg:grid-cols-2">
                    <dl className="space-y-3">
                      <Row label="Letzter Stand">
                        {order.lastEntry ? (
                          <>
                            {order.lastEntry.title}
                            {order.lastEntry.excerpt && <span className="block text-sm text-ink-soft">{order.lastEntry.excerpt}</span>}
                            <span className="block text-xs text-ink-mute">
                              <span className="num">{formatDay(order.lastEntry.at)}</span>
                              {order.lastEntry.author ? ` · ${order.lastEntry.author}` : ""}
                            </span>
                          </>
                        ) : (
                          <span className="text-ink-mute">Noch kein Eintrag im Verlauf.</span>
                        )}
                      </Row>
                      <Row label="Nächster Schritt">
                        {order.nextStep ? (
                          <>
                            {order.nextStep.text}
                            <span className="block text-xs text-ink-mute">
                              {[order.nextStep.owner, order.nextStep.due ? relativeDay(order.nextStep.due, today) : null].filter(Boolean).join(" · ")}
                            </span>
                          </>
                        ) : (
                          <span className="text-amber">Nicht festgelegt.</span>
                        )}
                      </Row>
                      <Row label="Nächste Zusage">
                        {order.commitments.length === 0 ? (
                          <span className="text-ink-mute">Keine offene Zusage.</span>
                        ) : (
                          <ul className="space-y-1">
                            {order.commitments.map((c) => (
                              <li key={c.id}>
                                <Link href={`/auftraege/${order.id}/verlauf#eintrag-${c.id}`} className="underline-offset-2 hover:underline">
                                  {c.title}
                                </Link>
                                <span className={`block text-xs ${c.overdue ? "font-medium text-red" : "text-ink-mute"}`}>
                                  {relativeDay(c.due, today)}
                                  {c.owner ? ` · ${c.owner}` : ""}
                                </span>
                              </li>
                            ))}
                          </ul>
                        )}
                      </Row>
                      <Row label="Ansprechpartner">
                        {order.contact ? (
                          <>
                            {order.contact.name}
                            {order.contact.role ? <span className="text-ink-mute"> · {order.contact.role}</span> : null}
                            <span className="block text-sm">
                              {order.contact.phone && (
                                <a href={`tel:${order.contact.phone.replace(/[^+\d]/g, "")}`} className="link num mr-3">
                                  {order.contact.phone}
                                </a>
                              )}
                              {order.contact.email && (
                                <a href={`mailto:${order.contact.email}`} className="link [overflow-wrap:anywhere]">
                                  {order.contact.email}
                                </a>
                              )}
                            </span>
                          </>
                        ) : (
                          <span className="text-amber">Kein Ansprechpartner zugeordnet.</span>
                        )}
                      </Row>
                      <Row label="Termine">
                        {order.nextMilestone || order.nextMeeting ? (
                          <ul className="space-y-1">
                            {order.nextMeeting && (
                              <li>
                                <Link href={`/kalender/termin/${order.nextMeeting.id}`} className="underline-offset-2 hover:underline">
                                  {order.nextMeeting.title}
                                </Link>
                                <span className="num block text-xs text-ink-mute">
                                  {formatDayWeekday(toDay(order.nextMeeting.at))}, {clock(order.nextMeeting.at)} Uhr
                                </span>
                              </li>
                            )}
                            {order.nextMilestone && (
                              <li>
                                Meilenstein „{order.nextMilestone.title}“
                                <span className={`num block text-xs ${order.nextMilestone.late ? "font-medium text-red" : "text-ink-mute"}`}>
                                  {formatDayWeekday(order.nextMilestone.date)}
                                  {order.nextMilestone.late ? " · überschritten" : ""}
                                </span>
                              </li>
                            )}
                          </ul>
                        ) : (
                          <span className="text-ink-mute">Kein Termin geplant.</span>
                        )}
                      </Row>
                    </dl>

                    <div className="space-y-5">
                      <div>
                        <h3 className="label mb-1">Offene Risiken</h3>
                        {order.risks.length === 0 ? (
                          <p className="text-sm text-ink-mute">Nichts blockiert.</p>
                        ) : (
                          <ul className="border-t border-line">
                            {order.risks.map((risk) => (
                              <li key={risk.href} className="flex items-baseline gap-2.5 border-b border-line py-2">
                                <span className={`relative top-px h-2 w-2 flex-none ${risk.waitingOn === "AGENCY" ? "bg-cobalt" : "bg-amber-mark"}`} title={risk.waitingOn === "AGENCY" ? "Der Kunde wartet auf uns" : "Wir warten auf den Kunden"} />
                                <span className="min-w-0 flex-1">
                                  <Link href={risk.href} className="underline-offset-2 hover:underline [overflow-wrap:anywhere]">
                                    {risk.sentence}
                                  </Link>
                                  <span className="block text-xs text-ink-mute">
                                    {risk.waitingOn === "AGENCY" ? "wir sind am Zug" : "wartet auf den Kunden"} · {relativeDay(risk.since, today, "since")}
                                  </span>
                                </span>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                      <div>
                        <h3 className="label mb-1">Aufgaben von {person.name.split(" ")[0]} bis {formatDay(addDays(range.to, 7))}</h3>
                        {order.tasks.length === 0 ? (
                          <p className="text-sm text-ink-mute">Keine offenen Aufgaben in diesem Zeitraum.</p>
                        ) : (
                          <ul className="border-t border-line">
                            {order.tasks.map((task) => (
                              <li key={task.id} className="flex items-center gap-3 border-b border-line py-1.5">
                                <span className="min-w-0 flex-1">
                                  <Link href={task.href} className="underline-offset-2 hover:underline [overflow-wrap:anywhere]">
                                    {task.title}
                                  </Link>
                                  <span className={`num block text-xs ${task.overdue ? "font-medium text-red" : "text-ink-mute"}`}>{task.due ? relativeDay(task.due, today) : "ohne Frist"}</span>
                                </span>
                                {canTake && (
                                  <ActionButton action={takeOverTaskAction} fields={{ taskId: task.id }} className="btn btn-secondary btn-sm">
                                    Übernehmen
                                  </ActionButton>
                                )}
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    </div>
                  </div>
                </article>
              ))}
            </div>
          )}
          <p className="mt-8 flex items-center gap-1.5 text-xs text-ink-mute">
            <Icon name="info" size={12} /> Gezeigt werden offene Aufträge, in denen {person.name} verantwortlich ist, mitarbeitet oder offene Aufgaben hat – soweit Sie darauf Zugriff haben.
          </p>
        </>
      )}
    </div>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-1 gap-x-4 gap-y-0.5 sm:grid-cols-[8.5rem_minmax(0,1fr)]">
      <dt className="label pt-0.5">{label}</dt>
      <dd className="min-w-0 text-base [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}
