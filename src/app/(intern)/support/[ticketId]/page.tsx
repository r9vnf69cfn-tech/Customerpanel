import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { FileChip, FileThumb } from "@/components/ui/file-chip";
import { FileInput } from "@/components/ui/file-input";
import { ActionButton, ActionForm, CheckField, Field, SelectField, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { Fact, Meter, Section, State } from "@/components/ui/page";
import { orderScope } from "@/lib/access";
import { ActionError } from "@/lib/errors";
import { formatDay, formatDayShort, formatInstant, isoDay, today as todayFn } from "@/lib/dates";
import { db } from "@/lib/db";
import { CHANGE_STATUS, TICKET_CLASS, TICKET_PRIORITY, TICKET_STATUS } from "@/lib/labels";
import { formatDuration } from "@/lib/money";
import { can, requirePermission } from "@/lib/session";
import { TICKET_CLASS_HINT, ticketClass } from "@/lib/site-labels";
import { currentQuota, loadTicket, quotaContract, siteScope, ticketBooking, ticketChange, ticketScope, ticketThread, TICKET_CLASSES } from "@/server/support";
import { TIME_KIND_LABELS } from "@/server/time";
import { assignTicketAction, classifyTicketAction, ticketNoteAction, ticketReplyAction, ticketStatusAction, ticketTimeAction, updateTicketAction } from "../actions";

export async function generateMetadata({ params }: { params: Promise<{ ticketId: string }> }): Promise<Metadata> {
  const { ticketId } = await params;
  const user = await requirePermission("support.manage");
  const ticket = await db.ticket.findFirst({ where: { AND: [{ id: ticketId }, ticketScope(user)] }, select: { number: true, title: true } });
  return { title: ticket ? `${ticket.number} ${ticket.title}` : "Ticket" };
}

/**
 * Ein Ticket: links das Anliegen und das Gespräch (interne Notizen und bewusst gesendete
 * Antworten sind klar getrennt), rechts Einordnung, Zeit, Zuständigkeit und Zustand.
 */
export default async function TicketPage({ params }: { params: Promise<{ ticketId: string }> }) {
  const { ticketId } = await params;
  const user = await requirePermission("support.manage");
  const ticket = await loadTicket({ AND: [{ id: ticketId }, ticketScope(user)] });
  if (!ticket) notFound();
  const today = todayFn();
  const klass = ticketClass(ticket.classification);
  const [thread, contract, change, times, staff, screenshot, orders, sites, contacts] = await Promise.all([
    ticketThread(ticket),
    quotaContract(ticket),
    ticketChange(ticket.changeRequestId),
    db.timeEntry.findMany({ where: { ticketId: ticket.id, running: false }, orderBy: [{ date: "desc" }, { createdAt: "desc" }], select: { id: true, date: true, minutes: true, kind: true, description: true, contractPeriodId: true, user: { select: { name: true } } } }),
    db.user.findMany({ where: { active: true, role: { not: "CLIENT" } }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
    ticket.screenshotFileId ? db.fileAsset.findFirst({ where: { id: ticket.screenshotFileId, deletedAt: null }, select: { id: true, originalName: true, mimeType: true, sizeBytes: true } }) : null,
    db.order.findMany({ where: { AND: [{ companyId: ticket.companyId }, orderScope(user)] }, select: { id: true, number: true, title: true }, orderBy: { number: "desc" }, take: 100 }),
    db.managedSite.findMany({ where: { AND: [{ companyId: ticket.companyId }, siteScope(user)] }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
    db.contact.findMany({ where: { companyId: ticket.companyId, archivedAt: null }, select: { id: true, firstName: true, lastName: true }, orderBy: { lastName: "asc" } }),
  ]);
  const usage = klass === "INCLUDED_MAINTENANCE" && contract ? await currentQuota(contract.id, today) : null;
  let bookingNote: string | null = null;
  let bookingBlocked: string | null = null;
  try {
    bookingNote = (await ticketBooking(ticket)).note;
  } catch (error) {
    if (!(error instanceof ActionError)) throw error;
    bookingBlocked = error.message;
  }
  const state = TICKET_STATUS[ticket.status] ?? TICKET_STATUS.NEW;
  const prio = TICKET_PRIORITY[ticket.priority] ?? TICKET_PRIORITY.NORMAL;
  const closed = ticket.status === "CLOSED";
  const done = ticket.status === "RESOLVED" || closed;
  const assignee = staff.find((u) => u.id === ticket.assigneeId) ?? null;
  const reporterMail = ticket.reporterContact && !ticket.reporterContact.archivedAt ? ticket.reporterContact.email : null;
  const mayTrack = can(user, "time.track");
  const totalMinutes = times.reduce((sum, t) => sum + t.minutes, 0);
  const changeHref = change ? `/auftraege/${change.orderId}/umfang#nachtrag-${change.id}` : null;

  return (
    <div>
      <Link href="/support" className="inline-flex items-center gap-1.5 text-sm text-ink-mute hover:text-ink">
        <Icon name="arrow-left" size={12} /> Support
      </Link>
      <header className="mb-7 mt-3 border-b border-line-strong pb-5">
        <p className="label flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="num">{ticket.number}</span>
          <State tone={state.tone}>{state.label}</State>
          {ticket.priority !== "NORMAL" && <State tone={prio.tone}>Priorität {prio.label}</State>}
        </p>
        <h1 className="mt-1.5 text-2xl [overflow-wrap:anywhere]">{ticket.title}</h1>
        <p className="mt-1 text-ink-mute [overflow-wrap:anywhere]">
          <Link href={`/kunden/${ticket.company.id}`} className="underline decoration-line-strong underline-offset-4 hover:text-ink">{ticket.company.name}</Link>
          {ticket.managedSite ? ` · ${ticket.managedSite.name}` : ""}
          {ticket.order && (
            <>
              {" · "}
              <Link href={`/auftraege/${ticket.order.id}`} className="underline decoration-line-strong underline-offset-4 hover:text-ink">{ticket.order.number}</Link>
            </>
          )}
          {" · "}gemeldet {ticket.reporterLabel ? `von ${ticket.reporterLabel} ` : ""}am {formatDay(ticket.createdAt)}
        </p>
      </header>

      <div className="grid gap-x-12 gap-y-10 lg:grid-cols-[minmax(0,1fr)_23rem]">
        <div className="min-w-0 space-y-9">
          <Section
            title="Anliegen"
            actions={
              <Dialog trigger={<><Icon name="edit" size={12} /> Angaben bearbeiten</>} triggerClassName="btn btn-quiet btn-sm" title="Ticket bearbeiten" wide>
                <ActionForm action={updateTicketAction} className="grid gap-4 sm:grid-cols-2">
                  <input type="hidden" name="ticketId" value={ticket.id} />
                  <input type="hidden" name="assigneeId" value={ticket.assigneeId ?? ""} />
                  <Field label="Titel" name="title" required maxLength={160} defaultValue={ticket.title} className="sm:col-span-2" data-autofocus />
                  <TextArea label="Beschreibung" name="description" rows={5} maxLength={5000} defaultValue={ticket.description} className="sm:col-span-2" />
                  <Field label="Betroffene Adresse" name="url" maxLength={500} defaultValue={ticket.url ?? ""} className="sm:col-span-2" />
                  <SelectField label="Betreute Website" name="managedSiteId" defaultValue={ticket.managedSiteId ?? ""}>
                    <option value="">Keine</option>
                    {sites.map((s) => (
                      <option key={s.id} value={s.id}>{s.name}</option>
                    ))}
                  </SelectField>
                  <SelectField label="Auftrag" name="orderId" defaultValue={ticket.orderId ?? ""} hint={ticket.changeRequestId ? "Wegen des Nachtrags nicht mehr änderbar." : undefined}>
                    <option value="">Kein Auftrag</option>
                    {ticket.order && !orders.some((o) => o.id === ticket.order!.id) && <option value={ticket.order.id}>{ticket.order.number} {ticket.order.title}</option>}
                    {orders.map((o) => (
                      <option key={o.id} value={o.id}>{o.number} {o.title}</option>
                    ))}
                  </SelectField>
                  <SelectField label="Gemeldet von" name="reporterContactId" defaultValue={ticket.reporterContactId ?? ""}>
                    <option value="">Niemand bestimmtes</option>
                    {contacts.map((c) => (
                      <option key={c.id} value={c.id}>{c.firstName} {c.lastName}</option>
                    ))}
                  </SelectField>
                  <SelectField label="Priorität" name="priority" defaultValue={ticket.priority}>
                    {Object.entries(TICKET_PRIORITY).map(([value, p]) => (
                      <option key={value} value={value}>{p.label}</option>
                    ))}
                  </SelectField>
                  {ticket.orderId && (
                    <div className="sm:col-span-2">
                      <FileInput name="screenshotFileId" label={screenshot ? "Bildschirmfoto ersetzen" : "Bildschirmfoto"} accept="image/*,application/pdf" orderId={ticket.orderId} category="SCREENSHOT" />
                    </div>
                  )}
                  <DialogActions>
                    <SubmitButton>Speichern</SubmitButton>
                  </DialogActions>
                </ActionForm>
              </Dialog>
            }
          >
            {ticket.description ? <p className="max-w-prose whitespace-pre-wrap text-ink [overflow-wrap:anywhere]">{ticket.description}</p> : <p className="text-ink-mute">Keine Beschreibung.</p>}
            <dl className="mt-4 grid gap-4 sm:grid-cols-2">
              <Fact label="Betroffene Adresse">
                {ticket.url ? (
                  <a href={ticket.url} target="_blank" rel="noopener noreferrer" className="link [overflow-wrap:anywhere]">
                    {ticket.url}
                  </a>
                ) : (
                  "–"
                )}
              </Fact>
              <Fact label="Bildschirmfoto">
                {screenshot ? (
                  <span className="flex min-w-0 items-center gap-3">
                    {screenshot.mimeType.startsWith("image/") && <FileThumb file={screenshot} size={56} />}
                    <FileChip file={screenshot} />
                  </span>
                ) : (
                  "–"
                )}
              </Fact>
            </dl>
            {done && ticket.resolution && (
              <p className="notice notice-ok mt-4 [overflow-wrap:anywhere]">
                <span className="font-medium">{closed ? "Geschlossen" : "Gelöst"}{ticket.resolvedAt ? ` am ${formatDay(ticket.resolvedAt)}` : ""}:</span> {ticket.resolution}
              </p>
            )}
          </Section>

          <Section title="Gespräch" description="Der Kunde sieht nur, was als Antwort gesendet wurde – und seine eigenen Nachrichten.">
            {thread.length === 0 ? (
              <p className="text-sm text-ink-mute">Noch keine Einträge.</p>
            ) : (
              <ol className="border-t border-line">
                {thread.map((entry) => {
                  const system = entry.kind === "status" || entry.kind === "class" || entry.kind === "created";
                  return (
                    <li key={entry.id} className={`border-b border-line py-3 ${entry.kind === "reply" ? "border-l-2 border-l-cobalt pl-3" : entry.byCustomer ? "border-l-2 border-l-amber-mark pl-3" : ""}`}>
                      <p className="flex flex-wrap items-baseline gap-x-2 text-sm">
                        <span className="font-medium text-ink">{entry.byCustomer ? `${entry.author ?? "Kunde"} (Kunde)` : (entry.author ?? "System")}</span>
                        <span className="num text-ink-mute">{formatInstant(entry.at)}</span>
                        <span className="text-ink-mute">
                          {entry.kind === "reply" ? "Antwort an den Kunden" : entry.kind === "customer" ? "Nachricht des Kunden" : entry.kind === "note" ? "interne Notiz" : entry.kind === "created" ? (entry.byCustomer ? "im Portal gemeldet" : "angelegt") : "intern"}
                        </span>
                      </p>
                      {system && entry.kind !== "created" && <p className="mt-0.5 text-sm text-ink-soft [overflow-wrap:anywhere]">{entry.title.replace(`Ticket ${ticket.number}: `, "")}</p>}
                      {entry.body && entry.kind !== "created" && <p className="mt-0.5 max-w-prose whitespace-pre-wrap text-ink [overflow-wrap:anywhere]">{entry.body}</p>}
                    </li>
                  );
                })}
              </ol>
            )}

            <div className="mt-6 grid gap-8 xl:grid-cols-2">
              <ActionForm action={ticketReplyAction} resetOnSuccess className="grid gap-3" confirm={reporterMail ? `Antwort jetzt an ${reporterMail} senden?` : "Antwort jetzt im Kundenportal veröffentlichen?"}>
                <input type="hidden" name="ticketId" value={ticket.id} />
                <TextArea label="Antwort an den Kunden" name="body" rows={5} maxLength={5000} required disabled={closed} hint={closed ? "Das Ticket ist geschlossen." : reporterMail ? `Erscheint im Portal und geht per E-Mail an ${reporterMail}.` : "Erscheint im Portal. Für eine E-Mail ist kein Kontakt mit Adresse hinterlegt."} />
                <CheckField name="waitForCustomer" label="Danach auf die Antwort des Kunden warten" disabled={closed} />
                <div>
                  <SubmitButton disabled={closed}>
                    <span className="inline-flex items-center gap-1.5"><Icon name="send" size={12} /> Antwort an Kunden senden</span>
                  </SubmitButton>
                </div>
              </ActionForm>
              <ActionForm action={ticketNoteAction} resetOnSuccess className="grid content-start gap-3">
                <input type="hidden" name="ticketId" value={ticket.id} />
                <TextArea label="Interne Notiz" name="body" rows={5} maxLength={5000} required hint="Bleibt intern – der Kunde sieht sie nicht." />
                <div>
                  <SubmitButton className="btn btn-secondary">Notiz speichern</SubmitButton>
                </div>
              </ActionForm>
            </div>
          </Section>
        </div>

        <aside className="min-w-0 space-y-9">
          <Section title="Einordnung" description={klass === "UNCLASSIFIED" ? <span className="text-amber">Noch nicht eingeordnet – davon hängt ab, wie die Zeit zählt.</span> : undefined}>
            <ul className="border-t border-line">
              {TICKET_CLASSES.map((c) => {
                const active = klass === c;
                return (
                  <li key={c} className={`border-b border-line py-3 ${active ? "border-l-2 border-l-cobalt pl-3" : ""}`}>
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="font-medium text-ink">{TICKET_CLASS[c]}</p>
                        <p className="mt-0.5 text-sm text-ink-mute">{TICKET_CLASS_HINT[c]}</p>
                      </div>
                      {active ? (
                        <State tone="info" className="flex-none">gewählt</State>
                      ) : (
                        <ActionButton action={classifyTicketAction} fields={{ ticketId: ticket.id, classification: c }} className="btn btn-secondary btn-sm flex-none" confirm={c === "PAID_EXTRA" ? "Als kostenpflichtige Zusatzleistung einordnen? Im Auftrag entsteht ein Nachtrag als Entwurf." : undefined} disabled={closed}>
                          Wählen
                        </ActionButton>
                      )}
                    </div>
                    {active && c === "INCLUDED_MAINTENANCE" && contract && (
                      <div className="mt-2.5 text-sm">
                        {usage && usage.availableMinutes !== null ? (
                          <>
                            <Meter value={usage.usedMinutes} max={usage.availableMinutes} tone={usage.overrunExpected ? "warn" : "info"} label="Verbrauch des Kontingents" />
                            <p className="mt-1 text-ink-soft">
                              <span className="num">{formatDuration(usage.usedMinutes)}</span> von <span className="num">{formatDuration(usage.availableMinutes)}</span> verbraucht · {contract.number}
                            </p>
                          </>
                        ) : (
                          <p className="text-ink-mute">Kontingent {formatDuration(contract.includedMinutes)} je Monat · {contract.number}. Für den laufenden Monat ist noch nichts gebucht.</p>
                        )}
                        <Link href={`/auftraege/${contract.orderId}/betreuung`} className="link">Betreuung im Auftrag</Link>
                      </div>
                    )}
                    {active && c === "PAID_EXTRA" && change && (
                      <p className="mt-2 text-sm text-ink-soft">
                        Nachtrag <Link href={changeHref!} className="link num">{change.number}</Link> · <State tone={CHANGE_STATUS[change.status]?.tone ?? "open"}>{CHANGE_STATUS[change.status]?.label ?? change.status}</State>
                        <span className="mt-0.5 block text-ink-mute">{change.status === "CONFIRMED" ? "Bestätigt – die Leistung ist abrechenbar." : "Abrechenbar erst nach Bestätigung des Kunden."}</span>
                      </p>
                    )}
                  </li>
                );
              })}
            </ul>
          </Section>

          <Section title="Zeit" description={times.length > 0 ? `${formatDuration(totalMinutes)} gebucht` : undefined}>
            {bookingBlocked ? (
              <p className="text-sm text-ink-mute">{bookingBlocked}</p>
            ) : closed ? (
              <p className="text-sm text-ink-mute">Das Ticket ist geschlossen. Öffnen Sie es wieder, um Zeit nachzutragen.</p>
            ) : mayTrack ? (
              <ActionForm action={ticketTimeAction} resetOnSuccess className="grid grid-cols-2 gap-3">
                <input type="hidden" name="ticketId" value={ticket.id} />
                <Field label="Datum" name="date" type="date" required defaultValue={isoDay(today)} max={isoDay(today)} size="sm" />
                <Field label="Dauer" name="hours" required placeholder="0:30" inputMode="decimal" size="sm" />
                <Field label="Was wurde getan?" name="description" required maxLength={300} size="sm" className="col-span-2" />
                <p className="col-span-2 text-xs text-ink-mute">{bookingNote}</p>
                <div className="col-span-2">
                  <SubmitButton className="btn btn-secondary btn-sm">Zeit buchen</SubmitButton>
                </div>
              </ActionForm>
            ) : (
              <p className="text-sm text-ink-mute">Zum Buchen fehlt Ihnen das Recht „Zeiten erfassen“.</p>
            )}
            {times.length > 0 && (
              <ul className="mt-4 border-t border-line">
                {times.map((t) => (
                  <li key={t.id} className="border-b border-line py-2 text-sm">
                    <p className="flex items-baseline justify-between gap-3">
                      <span className="min-w-0 text-ink [overflow-wrap:anywhere]">{t.description}</span>
                      <span className="num flex-none font-medium">{formatDuration(t.minutes)}</span>
                    </p>
                    <p className="text-xs text-ink-mute">
                      <span className="num">{formatDayShort(t.date)}</span> · {t.user.name} · {t.kind === "BILLABLE" && t.contractPeriodId ? "gegen Kontingent" : TIME_KIND_LABELS[t.kind]}
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </Section>

          <Section title="Zuständig">
            <ActionForm action={assignTicketAction} className="flex items-end gap-2">
              <input type="hidden" name="ticketId" value={ticket.id} />
              <SelectField label="Person" name="assigneeId" defaultValue={ticket.assigneeId ?? ""} size="sm" className="min-w-0 flex-1">
                <option value="">Noch niemand</option>
                {staff.map((u) => (
                  <option key={u.id} value={u.id}>{u.name}</option>
                ))}
              </SelectField>
              <SubmitButton className="btn btn-secondary btn-sm">Zuweisen</SubmitButton>
            </ActionForm>
            {!assignee && <p className="mt-1.5 text-xs text-amber">Niemand ist zuständig.</p>}
          </Section>

          <Section title="Zustand" description={<State tone={state.tone}>{state.label}</State>}>
            <div className="flex flex-wrap gap-1.5">
              {done ? (
                <ActionButton action={ticketStatusAction} fields={{ ticketId: ticket.id, status: "IN_PROGRESS" }} className="btn btn-secondary btn-sm">
                  Wieder öffnen
                </ActionButton>
              ) : (
                <>
                  {ticket.status !== "IN_PROGRESS" && (
                    <ActionButton action={ticketStatusAction} fields={{ ticketId: ticket.id, status: "IN_PROGRESS" }} className="btn btn-secondary btn-sm">
                      In Arbeit nehmen
                    </ActionButton>
                  )}
                  {ticket.status !== "WAITING_CUSTOMER" && (
                    <ActionButton action={ticketStatusAction} fields={{ ticketId: ticket.id, status: "WAITING_CUSTOMER" }} className="btn btn-secondary btn-sm">
                      Wartet auf Kunde
                    </ActionButton>
                  )}
                  <Dialog trigger="Als gelöst vermerken" triggerClassName="btn btn-ok btn-sm" title={`${ticket.number} lösen`} description="Der Kunde sieht den Zustand im Portal. Die Lösung selbst bleibt intern – schreiben Sie ihm bei Bedarf eine Antwort.">
                    <ActionForm action={ticketStatusAction} className="grid gap-4">
                      <input type="hidden" name="ticketId" value={ticket.id} />
                      <input type="hidden" name="status" value="RESOLVED" />
                      <TextArea label="Wie wurde das Anliegen gelöst?" name="resolution" rows={3} required maxLength={1000} defaultValue={ticket.resolution ?? ""} data-autofocus />
                      <DialogActions>
                        <SubmitButton>Als gelöst vermerken</SubmitButton>
                      </DialogActions>
                    </ActionForm>
                  </Dialog>
                </>
              )}
              {!closed && (
                <Dialog trigger="Schließen" triggerClassName="btn btn-quiet btn-sm" title={`${ticket.number} schließen`} description="Geschlossene Tickets nehmen keine Antworten und keine Zeit mehr an.">
                  <ActionForm action={ticketStatusAction} className="grid gap-4">
                    <input type="hidden" name="ticketId" value={ticket.id} />
                    <input type="hidden" name="status" value="CLOSED" />
                    <TextArea label={ticket.resolution ? "Lösung" : "Warum wird das Ticket geschlossen?"} name="resolution" rows={3} required maxLength={1000} defaultValue={ticket.resolution ?? ""} data-autofocus />
                    <DialogActions>
                      <SubmitButton>Ticket schließen</SubmitButton>
                    </DialogActions>
                  </ActionForm>
                </Dialog>
              )}
            </div>
          </Section>
        </aside>
      </div>
    </div>
  );
}
