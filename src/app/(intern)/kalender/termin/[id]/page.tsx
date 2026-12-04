import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionButton, ActionForm, Field, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { Fact, PageHeader, Section, State } from "@/components/ui/page";
import { companyScope, orderScope } from "@/lib/access";
import { redactText } from "@/lib/activity-view";
import { clock, formatDay, formatDayLong, isoDay, parseDay, toDay } from "@/lib/dates";
import { db } from "@/lib/db";
import { formatDuration } from "@/lib/money";
import { hasPermission } from "@/lib/permissions";
import { requireStaff } from "@/lib/session";
import { OUTCOME_KINDS, parseAgenda, parseOutcomes, parseParticipants, type MeetingOutcome } from "@/server/meetings";
import { cancelMeetingAction, discardClientUpdateAction, prepareMeetingUpdateAction, publishClientUpdateAction, saveClientUpdateAction, updateMeetingAction, updateProtocolAction } from "../../actions";
import { MeetingForm } from "../../meeting-form";

export const metadata: Metadata = { title: "Besprechung" };

const STATUS: Record<string, { label: string; tone: "info" | "ok" | "neutral" }> = {
  PLANNED: { label: "geplant", tone: "info" },
  HELD: { label: "hat stattgefunden", tone: "ok" },
  CANCELLED: { label: "abgesagt", tone: "neutral" },
};

export default async function MeetingPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requireStaff();
  const { id } = await params;
  const meeting = await db.meeting.findFirst({
    where: { id, OR: [{ order: { is: orderScope(user) } }, { orderId: null, company: { is: companyScope(user) } }, { ownerUserId: user.id }] },
    include: { order: { select: { id: true, number: true, title: true } }, company: { select: { id: true, name: true } } },
  });
  if (!meeting) notFound();

  const participants = parseParticipants(meeting.participants);
  const agenda = parseAgenda(meeting.agenda);
  const outcomes = parseOutcomes(meeting.outcomes);
  const canEdit = meeting.status === "PLANNED" && (meeting.ownerUserId === user.id || hasPermission(user, "orders.manage"));
  // Führen und nachbereiten: Verantwortliche, Teilnehmende und die Auftragsführung.
  const mayRun = meeting.ownerUserId === user.id || hasPermission(user, "orders.manage") || participants.some((p) => p.userId === user.id);
  const held = meeting.status === "HELD";
  const [staff, contacts, owner, update] = await Promise.all([
    canEdit ? db.user.findMany({ where: { active: true, role: { not: "CLIENT" } }, orderBy: { name: "asc" }, select: { id: true, name: true } }) : Promise.resolve([]),
    canEdit && meeting.companyId ? db.contact.findMany({ where: { companyId: meeting.companyId, archivedAt: null }, orderBy: [{ lastName: "asc" }], select: { id: true, firstName: true, lastName: true, position: true } }) : Promise.resolve([]),
    meeting.ownerUserId ? db.user.findUnique({ where: { id: meeting.ownerUserId }, select: { name: true } }) : Promise.resolve(null),
    meeting.clientUpdateId ? db.clientUpdate.findUnique({ where: { id: meeting.clientUpdateId } }) : Promise.resolve(null),
  ]);
  const publisher = update?.publishedById ? await db.user.findUnique({ where: { id: update.publishedById }, select: { name: true } }) : null;
  const mayEditUpdate = hasPermission(user, "orders.manage") || hasPermission(user, "portal.publish");
  const mayPublish = hasPermission(user, "portal.publish");
  const day = toDay(meeting.scheduledAt);
  const end = new Date(meeting.scheduledAt.getTime() + meeting.durationMinutes * 60000);
  const status = STATUS[meeting.status] ?? STATUS.PLANNED;
  const client = participants.filter((p) => p.kind === "Kunde");
  const agency = participants.filter((p) => p.kind === "Agentur");

  return (
    <div className="max-w-4xl">
      <Link href={`/kalender?monat=${isoDay(day).slice(0, 7)}#tag-${isoDay(day)}`} className="mb-4 inline-flex items-center gap-1.5 text-sm text-ink-mute hover:text-ink">
        <Icon name="arrow-left" size={12} /> Kalender
      </Link>
      <PageHeader
        eyebrow="Besprechung"
        title={meeting.title}
        description={
          <span className="num">
            {formatDayLong(day)}, {clock(meeting.scheduledAt)}–{clock(end)} Uhr
          </span>
        }
        actions={
          meeting.status === "PLANNED" && (canEdit || mayRun) ? (
            <>
              {mayRun && (
                <Link href={`/kalender/termin/${meeting.id}/fuehren`} className="btn btn-primary">
                  <Icon name="play" size={13} /> Besprechung führen
                </Link>
              )}
              {canEdit && (
              <Dialog trigger={<><Icon name="edit" size={13} /> Besprechung ändern</>} title="Besprechung ändern" wide>
                <MeetingForm
                  action={updateMeetingAction}
                  values={{
                    meetingId: meeting.id,
                    title: meeting.title,
                    day: isoDay(day),
                    time: clock(meeting.scheduledAt),
                    duration: meeting.durationMinutes,
                    location: meeting.location ?? "",
                    userIds: agency.flatMap((p) => (p.userId ? [p.userId] : [])),
                    contactIds: client.flatMap((p) => (p.contactId ? [p.contactId] : [])),
                    agenda: agenda.map((a) => a.title),
                    customerVisible: meeting.customerVisible,
                    ownerUserId: meeting.ownerUserId,
                  }}
                  staff={staff}
                  contacts={contacts.map((c) => ({ id: c.id, name: `${c.firstName} ${c.lastName}`, position: c.position }))}
                  submit="Änderungen speichern"
                />
              </Dialog>
              )}
              {canEdit && (
              <Dialog trigger="Absagen" triggerClassName="btn btn-quiet" title="Besprechung absagen" description="Die internen Teilnehmenden erfahren davon im Eingang. Den Kunden informieren Sie selbst.">
                <ActionForm action={cancelMeetingAction}>
                  <input type="hidden" name="meetingId" value={meeting.id} />
                  <Field label="Grund" name="reason" maxLength={300} autoComplete="off" data-autofocus />
                  <DialogActions>
                    <SubmitButton className="btn btn-danger">Besprechung absagen</SubmitButton>
                  </DialogActions>
                </ActionForm>
              </Dialog>
              )}
            </>
          ) : undefined
        }
      />

      <dl className="mb-8 grid gap-x-8 gap-y-4 border-y border-line py-4 sm:grid-cols-2 lg:grid-cols-4">
        <Fact label="Zustand">
          <State tone={status.tone}>{status.label}</State>
        </Fact>
        <Fact label="Dauer">
          <span className="num">{formatDuration(meeting.durationMinutes)}</span>
        </Fact>
        <Fact label="Ort">{meeting.location || "–"}</Fact>
        <Fact label="Verantwortlich">{owner?.name ?? "–"}</Fact>
        <Fact label="Auftrag" className="sm:col-span-2">
          {meeting.order ? (
            <Link href={`/auftraege/${meeting.order.id}`} className="link">
              {meeting.order.number} · {meeting.order.title}
            </Link>
          ) : (
            "–"
          )}
        </Fact>
        <Fact label="Kunde">
          {meeting.company ? (
            <Link href={`/kunden/${meeting.company.id}`} className="link">
              {meeting.company.name}
            </Link>
          ) : (
            "intern"
          )}
        </Fact>
        <Fact label="Vorbereitung">
          {meeting.company ? (
            <Link href={meeting.order ? `/assistent?auftrag=${meeting.order.id}&thema=gespraech` : `/assistent?kunde=${meeting.company.id}&thema=gespraech`} className="link">
              Entscheidungen und offene Anliegen
            </Link>
          ) : (
            "intern"
          )}
        </Fact>
        <Fact label="Im Kundenportal">{meeting.company ? (meeting.customerVisible ? "als Termin sichtbar" : "nicht sichtbar") : "–"}</Fact>
      </dl>

      <div className="grid gap-x-12 gap-y-8 md:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        {held ? (
          <Section
            title="Protokoll"
            actions={
              mayRun ? (
                <Dialog trigger={<><Icon name="edit" size={13} /> Protokoll bearbeiten</>} triggerClassName="btn btn-secondary btn-sm" title="Protokoll bearbeiten" description="Der bisherige Text bleibt im Änderungsprotokoll erhalten." wide>
                  <ActionForm action={updateProtocolAction} draftKey={`protokoll-${meeting.id}`}>
                    <input type="hidden" name="meetingId" value={meeting.id} />
                    <TextArea label="Protokoll" name="protocol" rows={18} required maxLength={20000} defaultValue={meeting.protocol} data-autofocus />
                    <DialogActions>
                      <SubmitButton>Protokoll speichern</SubmitButton>
                    </DialogActions>
                  </ActionForm>
                </Dialog>
              ) : undefined
            }
          >
            {meeting.protocol ? <p className="prose-plain border-t border-line pt-3 leading-relaxed">{meeting.protocol}</p> : <p className="text-sm text-ink-mute">Kein Protokoll vorhanden.</p>}
          </Section>
        ) : (
          <Section title="Gesprächspunkte">
            {agenda.length === 0 ? (
              <p className="text-sm text-ink-mute">Noch keine Gesprächspunkte.{canEdit ? " Über „Besprechung ändern“ ergänzen Sie sie." : ""}</p>
            ) : (
              <ol className="border-t border-line">
                {agenda.map((point, index) => (
                  <li key={index} className="flex items-baseline gap-3 border-b border-line py-2">
                    <span className="num w-5 flex-none text-right text-sm text-ink-faint">{index + 1}</span>
                    <span className={`min-w-0 flex-1 [overflow-wrap:anywhere] ${point.done ? "text-ink-mute" : ""}`}>{point.title}</span>
                    {point.done && <span className="text-xs text-ink-mute">besprochen</span>}
                  </li>
                ))}
              </ol>
            )}
            {meeting.status === "PLANNED" && outcomes.length > 0 && (
              <p className="mt-3 text-sm text-ink-mute">
                {outcomes.length === 1 ? "Ein Ergebnis ist" : `${outcomes.length} Ergebnisse sind`} bereits festgehalten.{" "}
                {mayRun && (
                  <Link href={`/kalender/termin/${meeting.id}/fuehren`} className="link">
                    Besprechung fortsetzen
                  </Link>
                )}
              </p>
            )}
          </Section>
        )}

        <div className="space-y-8">
          {held && (
            <Section title="Ergebnisse">
              {outcomes.length === 0 ? (
                <p className="text-sm text-ink-mute">Es wurden keine Ergebnisse festgehalten.</p>
              ) : (
                <ul className="border-t border-line">
                  {outcomes.map((outcome) => {
                    const href = outcomeHref(outcome, meeting.orderId, meeting.companyId);
                    return (
                      <li key={outcome.id} className="border-b border-line py-2">
                        <p className="label">{OUTCOME_KINDS[outcome.kind]}</p>
                        <p className="[overflow-wrap:anywhere]">
                          {href ? (
                            <Link href={href} className="underline decoration-line-strong underline-offset-2 hover:decoration-ink">
                              {redactText(user, outcome.text)}
                            </Link>
                          ) : (
                            redactText(user, outcome.text)
                          )}
                        </p>
                        {(outcome.assigneeName || outcome.dueDate) && <p className="text-xs text-ink-mute">{[outcome.assigneeName, outcome.dueDate ? `bis ${formatDay(parseDay(outcome.dueDate)!)}` : null].filter(Boolean).join(" · ")}</p>}
                      </li>
                    );
                  })}
                </ul>
              )}
            </Section>
          )}
          <Section title="Teilnehmende">
            {participants.length === 0 ? (
              <p className="text-sm text-ink-mute">Niemand eingetragen.</p>
            ) : (
              <div className="space-y-4">
                {[
                  { label: meeting.company?.name ?? "Kunde", list: client },
                  { label: "Agentur", list: agency },
                ]
                  .filter((group) => group.list.length > 0)
                  .map((group) => (
                    <div key={group.label}>
                      <p className="label mb-1">{group.label}</p>
                      <ul className="text-base">
                        {group.list.map((p, index) => (
                          <li key={index} className="[overflow-wrap:anywhere]">
                            {p.name}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ))}
              </div>
            )}
          </Section>
        </div>
      </div>

      {held && meeting.orderId && (
        <section aria-label="Kundenupdate" className="mt-10 border-t border-line-strong pt-6">
          <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-2">
            <div>
              <h2 className="text-md">Kundenupdate</h2>
              <p className="text-sm text-ink-mute">
                {!update
                  ? "Eine Zusammenfassung für den Kunden – als Entwurf, den Sie vor dem Veröffentlichen bearbeiten."
                  : update.status === "PUBLISHED"
                    ? `Veröffentlicht am ${update.publishedAt ? formatDay(toDay(update.publishedAt)) : "–"}${publisher ? ` von ${publisher.name}` : ""}. Der Kunde sieht es im Portal.`
                    : "Entwurf – bisher nur intern sichtbar."}
              </p>
            </div>
            {!update && mayRun && (
              <ActionButton action={prepareMeetingUpdateAction} fields={{ meetingId: meeting.id }} className="btn btn-secondary">
                Kundenupdate vorbereiten
              </ActionButton>
            )}
            {update?.status === "DRAFT" && mayEditUpdate && (
              <div className="flex flex-wrap items-center gap-2">
                <Dialog trigger={<><Icon name="edit" size={13} /> Entwurf bearbeiten</>} title="Kundenupdate bearbeiten" description="So liest es der Kunde im Portal und in der E-Mail." wide>
                  <ActionForm action={saveClientUpdateAction} className="space-y-4" draftKey={`kundenupdate-${update.id}`}>
                    <input type="hidden" name="updateId" value={update.id} />
                    <Field label="Titel" name="title" required maxLength={200} defaultValue={update.title} autoComplete="off" />
                    <TextArea label="Text" name="body" rows={16} required maxLength={10000} defaultValue={update.body} data-autofocus />
                    <DialogActions>
                      <SubmitButton>Entwurf speichern</SubmitButton>
                    </DialogActions>
                  </ActionForm>
                </Dialog>
                <ActionButton action={discardClientUpdateAction} fields={{ updateId: update.id }} className="btn btn-quiet" confirm="Entwurf des Kundenupdates verwerfen?">
                  Verwerfen
                </ActionButton>
                {mayPublish && (
                  <ActionButton
                    action={publishClientUpdateAction}
                    fields={{ updateId: update.id }}
                    className="btn btn-primary"
                    confirm="Das Update erscheint im Kundenportal und geht als Hinweis per E-Mail an die Kontakte mit Portalzugang. Jetzt veröffentlichen?"
                  >
                    <Icon name="send" size={13} /> Für den Kunden veröffentlichen
                  </ActionButton>
                )}
              </div>
            )}
          </div>
          {update && (
            <article className="max-w-3xl border border-line bg-sheet px-5 py-4">
              <h3 className="mb-2 text-base font-semibold [overflow-wrap:anywhere]">{update.title}</h3>
              <p className="prose-plain leading-relaxed">{update.body}</p>
            </article>
          )}
          {update?.status === "DRAFT" && !mayPublish && <p className="mt-2 text-sm text-ink-mute">Veröffentlichen kann die Projektleitung.</p>}
        </section>
      )}
    </div>
  );
}

/** Wohin ein Ergebnis nach dem Abschluss führt: zur Aufgabe oder zum Eintrag im Verlauf. */
function outcomeHref(outcome: MeetingOutcome, orderId: string | null, companyId: string | null): string | null {
  if (outcome.taskId) return orderId ? `/auftraege/${orderId}/aufgaben?aufgabe=${outcome.taskId}#aufgabe-${outcome.taskId}` : `/heute?aufgabe=${outcome.taskId}#aufgabe-${outcome.taskId}`;
  if (outcome.activityId) return orderId ? `/auftraege/${orderId}/verlauf#eintrag-${outcome.activityId}` : companyId ? `/kunden/${companyId}/verlauf#eintrag-${outcome.activityId}` : null;
  return null;
}
