import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionButton, ActionForm, CheckField, Field, SubmitButton } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { State } from "@/components/ui/page";
import { companyScope, orderScope } from "@/lib/access";
import { redactText } from "@/lib/activity-view";
import { clock, formatDay, formatDayLong, isoDay, parseDay, relativeDay, toDay, today as todayFn } from "@/lib/dates";
import { db } from "@/lib/db";
import { DELIVERABLE_STATUS } from "@/lib/labels";
import { hasPermission } from "@/lib/permissions";
import { requireStaff } from "@/lib/session";
import { openBlockers } from "@/server/blockers";
import { OUTCOME_KINDS, parseAgenda, parseOutcomes, parseParticipants, type MeetingOutcome } from "@/server/meetings";
import { blockerSentence } from "@/server/today";
import { addAgendaPointAction, addOutcomeAction, concludeMeetingAction, removeOutcomeAction, toggleAgendaPointAction } from "../../../actions";
import { AgendaCheck, OutcomeForm } from "./capture";

export const metadata: Metadata = { title: "Besprechung führen" };

export default async function MeetingModePage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requireStaff();
  const { id } = await params;
  const meeting = await db.meeting.findFirst({
    where: { id, OR: [{ order: { is: orderScope(user) } }, { orderId: null, company: { is: companyScope(user) } }, { ownerUserId: user.id }] },
    include: { order: { select: { id: true, number: true, title: true } }, company: { select: { id: true, name: true } } },
  });
  if (!meeting) notFound();
  const participants = parseParticipants(meeting.participants);
  const mayRun = meeting.ownerUserId === user.id || hasPermission(user, "orders.manage") || participants.some((p) => p.userId === user.id);
  if (meeting.status !== "PLANNED" || !mayRun) redirect(`/kalender/termin/${meeting.id}`);

  const today = todayFn();
  const agenda = parseAgenda(meeting.agenda);
  const outcomes = parseOutcomes(meeting.outcomes);
  const topics = new Set(agenda.map((point) => point.title));
  const loose = outcomes.filter((o) => !o.topic || !topics.has(o.topic));
  const context = meeting.orderId ? { orderId: meeting.orderId } : meeting.companyId ? { companyId: meeting.companyId } : null;

  const [staff, decisions, commitments, deliverables, blockers] = await Promise.all([
    db.user.findMany({ where: { active: true, role: { not: "CLIENT" } }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
    context ? db.activity.findMany({ where: { ...context, type: "DECISION" }, orderBy: { occurredAt: "desc" }, take: 5, select: { id: true, title: true, occurredAt: true, authorLabel: true } }) : Promise.resolve([]),
    context ? db.activity.findMany({ where: { ...context, type: "COMMITMENT", doneAt: null }, orderBy: [{ dueDate: "asc" }, { occurredAt: "asc" }], take: 12, select: { id: true, title: true, dueDate: true, ownerUserId: true } }) : Promise.resolve([]),
    meeting.orderId ? db.deliverable.findMany({ where: { orderId: meeting.orderId }, orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }], take: 40, select: { id: true, title: true, status: true, dueDate: true } }) : Promise.resolve([]),
    meeting.orderId ? openBlockers(db, { orderId: meeting.orderId }) : Promise.resolve([]),
  ]);
  const names = new Map(staff.map((s) => [s.id, s.name]));
  const causes = [...new Map(blockers.map((b) => [b.href, b])).values()];
  const day = toDay(meeting.scheduledAt);
  const end = new Date(meeting.scheduledAt.getTime() + meeting.durationMinutes * 60000);
  const count = (kind: MeetingOutcome["kind"]) => outcomes.filter((o) => o.kind === kind).length;
  const openPoints = agenda.filter((point) => !point.done).length;
  const capture = (topic: string | null) => <OutcomeForm action={addOutcomeAction} meetingId={meeting.id} topic={topic} staff={staff} defaultAssigneeId={user.id} minDay={isoDay(today)} />;

  return (
    <div>
      <Link href={`/kalender/termin/${meeting.id}`} className="mb-4 inline-flex items-center gap-1.5 text-sm text-ink-mute hover:text-ink">
        <Icon name="arrow-left" size={12} /> Termin
      </Link>
      <header className="mb-6 flex flex-wrap items-end justify-between gap-x-6 gap-y-3 border-b border-line-strong pb-4">
        <div className="min-w-0">
          <p className="label mb-1 text-cobalt">Besprechung läuft</p>
          <h1 className="text-xl [overflow-wrap:anywhere]">{meeting.title}</h1>
          <p className="mt-1 text-sm text-ink-mute [overflow-wrap:anywhere]">
            <span className="num">
              {formatDayLong(day)}, {clock(meeting.scheduledAt)}–{clock(end)} Uhr
            </span>
            {meeting.location ? ` · ${meeting.location}` : ""}
            {meeting.order ? (
              <>
                {" · "}
                <Link href={`/auftraege/${meeting.order.id}`} className="underline decoration-line-strong underline-offset-2 hover:text-ink">
                  {meeting.order.number} · {meeting.company?.name}
                </Link>
              </>
            ) : meeting.company ? (
              ` · ${meeting.company.name}`
            ) : (
              " · intern"
            )}
          </p>
          {participants.length > 0 && <p className="mt-0.5 text-sm text-ink-mute [overflow-wrap:anywhere]">Dabei: {participants.map((p) => p.name).join(", ")}</p>}
        </div>
        <Dialog trigger={<><Icon name="check" /> Besprechung abschließen</>} triggerClassName="btn btn-primary" title="Besprechung abschließen" description="Danach steht das Protokoll zum Bearbeiten bereit. Ergebnisse lassen sich dann nicht mehr ergänzen.">
          <ActionForm action={concludeMeetingAction} className="space-y-4">
            <input type="hidden" name="meetingId" value={meeting.id} />
            <ul className="border-y border-line text-base">
              <li className="flex justify-between gap-4 border-b border-line py-2">
                <span>Aufgaben werden angelegt</span>
                <span className="num">{count("TASK")}</span>
              </li>
              <li className="flex justify-between gap-4 border-b border-line py-2">
                <span>Zusagen kommen in den Verlauf und in „Heute“</span>
                <span className="num">{count("COMMITMENT")}</span>
              </li>
              <li className="flex justify-between gap-4 py-2">
                <span>Entscheidungen kommen in den Verlauf</span>
                <span className="num">{count("DECISION")}</span>
              </li>
            </ul>
            {openPoints > 0 && (
              <p className="notice notice-warn">
                {openPoints === 1 ? "Ein Gesprächspunkt ist" : `${openPoints} Gesprächspunkte sind`} nicht als besprochen abgehakt. Im Protokoll {openPoints === 1 ? "steht er" : "stehen sie"} als „nicht besprochen“.
              </p>
            )}
            {meeting.orderId ? (
              <CheckField label="Kundenupdate als Entwurf vorbereiten" hint="Eine Zusammenfassung für den Kunden. Sie bleibt intern, bis Sie sie bewusst veröffentlichen." name="clientUpdate" defaultChecked={participants.some((p) => p.kind === "Kunde")} />
            ) : (
              <p className="text-sm text-ink-mute">Ohne Auftrag entsteht kein Kundenupdate.</p>
            )}
            <DialogActions>
              <SubmitButton>Abschließen und Protokoll erzeugen</SubmitButton>
            </DialogActions>
          </ActionForm>
        </Dialog>
      </header>

      <div className="grid gap-x-12 gap-y-10 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <section aria-label="Gesprächspunkte">
          <h2 className="mb-2 text-md">Gesprächspunkte</h2>
          {agenda.length === 0 ? (
            <p className="border-t border-line py-3 text-sm text-ink-mute">Noch keine Gesprächspunkte. Ergänzen Sie den ersten – oder halten Sie Ergebnisse unten ohne Punkt fest.</p>
          ) : (
            <ol className="border-t border-line">
              {agenda.map((point, index) => (
                <li key={`${index}-${point.title}`} className="border-b border-line py-3">
                  <div className="flex items-start gap-3">
                    <span className="pt-0.5">
                      <AgendaCheck action={toggleAgendaPointAction} meetingId={meeting.id} index={index} done={point.done} label={point.title} />
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className={`text-md [overflow-wrap:anywhere] ${point.done ? "text-ink-mute" : ""}`}>
                        <span className="num mr-2 text-ink-faint">{index + 1}</span>
                        {point.title}
                      </p>
                      <OutcomeList meetingId={meeting.id} outcomes={outcomes.filter((o) => o.topic === point.title)} />
                      <div className="mt-1.5">{capture(point.title)}</div>
                    </div>
                  </div>
                </li>
              ))}
            </ol>
          )}
          <ActionForm action={addAgendaPointAction} resetOnSuccess closeOnSuccess={false} className="mt-3 flex flex-wrap items-end gap-2">
            <input type="hidden" name="meetingId" value={meeting.id} />
            <Field label="Weiterer Gesprächspunkt" name="title" maxLength={160} autoComplete="off" className="min-w-0 flex-1 basis-56" size="sm" />
            <SubmitButton className="btn btn-secondary btn-sm">Ergänzen</SubmitButton>
          </ActionForm>

          <div className="mt-8">
            <h2 className="mb-1 text-md">{agenda.length ? "Weitere Ergebnisse" : "Ergebnisse"}</h2>
            <p className="mb-2 text-sm text-ink-mute">Was zu keinem Gesprächspunkt gehört.</p>
            <OutcomeList meetingId={meeting.id} outcomes={loose} />
            <div className="mt-1.5">{capture(null)}</div>
          </div>
        </section>

        <aside aria-label="Stand des Auftrags" className="space-y-7">
          {!context ? (
            <p className="text-sm text-ink-mute">Interne Besprechung ohne Auftrag – es gibt keinen Vorgang, dessen Stand hier stünde.</p>
          ) : (
            <>
              <div>
                <h2 className="label mb-1">Offene Zusagen</h2>
                {commitments.length === 0 ? (
                  <p className="text-sm text-ink-mute">Keine offene Zusage.</p>
                ) : (
                  <ul className="border-t border-line">
                    {commitments.map((c) => (
                      <li key={c.id} className="border-b border-line py-2">
                        <p className="[overflow-wrap:anywhere]">{redactText(user, c.title)}</p>
                        <p className={`text-xs ${c.dueDate && c.dueDate < today ? "font-medium text-red" : "text-ink-mute"}`}>
                          {[c.dueDate ? relativeDay(c.dueDate, today) : "ohne Termin", c.ownerUserId ? names.get(c.ownerUserId) : null].filter(Boolean).join(" · ")}
                        </p>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <div>
                <h2 className="label mb-1">Letzte Entscheidungen</h2>
                {decisions.length === 0 ? (
                  <p className="text-sm text-ink-mute">Noch keine Entscheidung festgehalten.</p>
                ) : (
                  <ul className="border-t border-line">
                    {decisions.map((d) => (
                      <li key={d.id} className="border-b border-line py-2">
                        <p className="[overflow-wrap:anywhere]">{redactText(user, d.title)}</p>
                        <p className="text-xs text-ink-mute">
                          <span className="num">{formatDay(toDay(d.occurredAt))}</span>
                          {d.authorLabel ? ` · ${d.authorLabel}` : ""}
                        </p>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              {meeting.orderId && (
                <>
                  <div>
                    <h2 className="label mb-1">Worauf gewartet wird</h2>
                    {causes.length === 0 ? (
                      <p className="text-sm text-ink-mute">Nichts blockiert.</p>
                    ) : (
                      <ul className="border-t border-line">
                        {causes.map((b) => (
                          <li key={b.href} className="border-b border-line py-2">
                            <Link href={b.href} className="underline-offset-2 hover:underline [overflow-wrap:anywhere]">
                              {blockerSentence(b)}
                            </Link>
                            <p className="text-xs text-ink-mute">
                              {b.waitingOn === "AGENCY" ? "wir sind am Zug" : "wartet auf den Kunden"} · {relativeDay(b.since, today, "since")}
                            </p>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                  <div>
                    <h2 className="label mb-1">Ergebnisse des Auftrags</h2>
                    {deliverables.length === 0 ? (
                      <p className="text-sm text-ink-mute">Für diesen Auftrag sind keine Ergebnisse angelegt.</p>
                    ) : (
                      <ul className="border-t border-line">
                        {deliverables.map((d) => (
                          <li key={d.id} className="flex items-baseline justify-between gap-3 border-b border-line py-1.5">
                            <span className="min-w-0 [overflow-wrap:anywhere]">{d.title}</span>
                            <State tone={DELIVERABLE_STATUS[d.status]?.tone ?? "neutral"} className="flex-none">
                              {DELIVERABLE_STATUS[d.status]?.label ?? d.status}
                            </State>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </>
              )}
            </>
          )}
        </aside>
      </div>
    </div>
  );
}

function OutcomeList({ meetingId, outcomes }: { meetingId: string; outcomes: MeetingOutcome[] }) {
  if (outcomes.length === 0) return null;
  return (
    <ul className="mt-1.5 space-y-1">
      {outcomes.map((outcome) => (
        <li key={outcome.id} className="flex items-start gap-2 text-base">
          <span className="label w-[6.25rem] flex-none pt-1">{OUTCOME_KINDS[outcome.kind]}</span>
          <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
            {outcome.text}
            {(outcome.assigneeName || outcome.dueDate) && (
              <span className="block text-xs text-ink-mute">{[outcome.assigneeName, outcome.dueDate ? `bis ${formatDay(parseDay(outcome.dueDate)!)}` : null].filter(Boolean).join(" · ")}</span>
            )}
          </span>
          <ActionButton action={removeOutcomeAction} fields={{ meetingId, outcomeId: outcome.id }} className="btn btn-quiet btn-sm btn-icon -my-0.5" ariaLabel={`${OUTCOME_KINDS[outcome.kind]} entfernen`} title="Entfernen">
            <Icon name="close" size={12} />
          </ActionButton>
        </li>
      ))}
    </ul>
  );
}
