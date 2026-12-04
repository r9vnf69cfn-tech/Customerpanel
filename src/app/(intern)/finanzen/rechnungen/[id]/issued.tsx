import Link from "next/link";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { DocumentPreview } from "@/components/ui/document-preview";
import { ActionButton, ActionForm, CheckField, Field, SelectField, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { Section, State } from "@/components/ui/page";
import { formatDay, formatInstant, relativeDay, toDay } from "@/lib/dates";
import { db } from "@/lib/db";
import { fileUrl } from "@/lib/files";
import { formatFileSize, plural } from "@/lib/format";
import { INVOICE_STATUS, INVOICE_TYPE } from "@/lib/labels";
import { formatMoney, formatPercent } from "@/lib/money";
import { getAgency } from "@/lib/settings";
import { reminderOverview } from "@/server/billing";
import type { AddressSnapshot } from "@/server/documents/build";
import type { InvoiceSnapshot } from "@/server/documents/types";
import { validateEInvoice } from "@/server/documents/xrechnung";
import { cancelAction, correctionAction, publishAction, removeAllocationAction } from "../../actions";
import { invoiceState, openOf, reminderLabel } from "../../lib";
import { PauseControl, PayInvoiceDialog, PromiseDialog, SendReminderDialog } from "../../parts";
import { loadInvoiceLog, loadRelations, type InvoiceFile } from "./data";

/**
 * Ausgestellter Beleg. Das Blatt zeigt ausschließlich den bei der Ausstellung festgehaltenen
 * Stand; daneben stehen Zahlungen, Erinnerungen, Dokumente und der Bezug zu anderen Belegen.
 */
export async function IssuedView({ file }: { file: InvoiceFile }) {
  const { invoice, perms, today } = file;
  const agency = await getAgency();
  const snapshot = invoice.snapshot as unknown as InvoiceSnapshot | null;
  const [relations, log, reminderRows, invoiceContacts] = await Promise.all([
    loadRelations(invoice),
    loadInvoiceLog(invoice),
    reminderOverview(db, today, { id: invoice.id }),
    invoice.orderId ? db.orderContact.findMany({ where: { orderId: invoice.orderId, receivesInvoices: true }, select: { contact: { select: { firstName: true, lastName: true, email: true } } } }) : [],
  ]);
  const reminder = reminderRows[0] ?? null;
  const state = invoiceState(invoice, today);
  const open = openOf(invoice);
  const address = invoice.billingAddress as unknown as AddressSnapshot;
  const creditDocument = invoice.type === "CANCELLATION" || invoice.grossCents < 0;
  const cancelled = invoice.status === "CANCELLED";
  const cancellation = invoice.followUps.find((f) => f.type === "CANCELLATION");
  const active = !cancelled && !creditDocument;
  const kindLabel = INVOICE_TYPE[invoice.type] ?? "Rechnung";
  const einvoiceIssues = snapshot && !invoice.xmlFileId ? validateEInvoice(snapshot.figures) : [];
  const recipients = invoiceContacts.map((c) => c.contact).filter((c) => c.email);
  const notifyTargets = recipients.length ? recipients.map((c) => `${c.firstName} ${c.lastName} (${c.email})`) : address.email ? [`${address.recipient} (${address.email})`] : [];
  const reminderRecipient = recipients[0]?.email ?? address.email ?? null;
  const pdfUrl = `/api/dokumente/rechnung/${invoice.id}`;
  const pausedUntil = invoice.remindersPausedUntil && invoice.remindersPausedUntil >= today ? invoice.remindersPausedUntil : null;
  const paused = invoice.remindersPaused || !!pausedUntil;
  const openPromise = invoice.promises.find((p) => p.status === "OPEN") ?? null;
  const taxRates = [...new Set([agency.defaultTaxRateBp, 1900, 700, 0])];

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <Link href="/finanzen/rechnungen" className="inline-flex items-center gap-1.5 text-sm text-ink-mute hover:text-ink">
          <Icon name="arrow-left" size={12} /> Rechnungen
        </Link>
        <div className="flex flex-wrap items-center gap-1">
          <a href={pdfUrl} target="_blank" rel="noreferrer" className="btn btn-quiet btn-sm">
            <Icon name="file" size={13} /> PDF öffnen
          </a>
          <a href={`${pdfUrl}?download=1`} className="btn btn-quiet btn-sm">
            <Icon name="download" size={13} /> PDF herunterladen
          </a>
        </div>
      </div>

      <header className="grid gap-x-10 gap-y-4 border-b border-line-strong pb-5 lg:grid-cols-[minmax(0,1fr)_auto]">
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="label num">{invoice.number}</span>
            <span className="label">{kindLabel}</span>
            <State tone={state.tone}>
              {state.label}
              {state.overdueDays > 0 ? ` · seit ${plural(state.overdueDays, "Tag", "Tagen")}` : ""}
            </State>
          </p>
          <h1 className="mt-1.5 text-2xl [overflow-wrap:anywhere]">
            {invoice.title} {invoice.number}
          </h1>
          <p className="mt-0.5 text-md text-ink-soft [overflow-wrap:anywhere]">
            {perms.customers ? (
              <Link href={`/kunden/${invoice.company.id}`} className="underline decoration-line-strong underline-offset-[3px] hover:decoration-ink">
                {invoice.company.name}
              </Link>
            ) : (
              invoice.company.name
            )}
            {invoice.order && (
              <>
                <span className="text-ink-mute"> · </span>
                <Link href={`/auftraege/${invoice.order.id}/finanzen`} className="underline decoration-line-strong underline-offset-[3px] hover:decoration-ink">
                  {invoice.order.number} {invoice.order.title}
                </Link>
              </>
            )}
          </p>
          <p className="mt-2 flex items-start gap-1.5 text-sm text-ink-mute">
            <Icon name="lock" size={12} className="mt-[3px] flex-none" />
            <span>
              Ausgestellt am <span className="num">{formatDay(invoice.issueDate)}</span>
              {relations.finalizedBy ? ` von ${relations.finalizedBy}` : ""}. Anschrift, Positionen, Beträge und Gestaltung sind seitdem festgehalten und ändern sich nicht mehr – auch wenn Kundendaten, Preise oder das Logo später angepasst werden.
            </span>
          </p>
        </div>
        {active && (
          <div className="flex flex-wrap items-end justify-between gap-x-8 gap-y-3 lg:flex-col lg:items-end lg:justify-start">
            <div className="lg:text-right">
              <p className="label">{open > 0 ? "Offen" : "Rechnungsbetrag"}</p>
              <p className={`num text-2xl font-semibold ${state.tone === "bad" ? "text-red" : ""}`}>{formatMoney(open > 0 ? open : invoice.grossCents)}</p>
              <p className="num text-xs text-ink-mute">
                {open > 0 ? `von ${formatMoney(invoice.grossCents)} · fällig ${formatDay(invoice.dueDate)}` : `netto ${formatMoney(invoice.netCents)}`}
              </p>
            </div>
            {perms.finalize && open > 0 && <PayInvoiceDialog invoice={{ id: invoice.id, number: invoice.number, title: invoice.title, openCents: open, company: invoice.company.name }} today={today} />}
          </div>
        )}
      </header>

      {cancelled && (
        <div className="notice mt-4">
          <Icon name="info" className="mt-0.5 flex-none" />
          <p className="min-w-0">
            Diese Rechnung wurde am {formatDay(invoice.cancelledAt ? toDay(invoice.cancelledAt) : null)} storniert
            {cancellation ? (
              <>
                {" "}
                mit{" "}
                <Link href={`/finanzen/rechnungen/${cancellation.id}`} className="link">
                  {cancellation.title} {cancellation.number}
                </Link>
              </>
            ) : null}
            . Die abgerechneten Leistungen sind wieder abrechenbar; zugeordnete Zahlungen wurden gelöst.
          </p>
        </div>
      )}

      <div className="mt-5 grid gap-x-10 gap-y-9 xl:grid-cols-[minmax(0,1fr)_21rem]">
        <div className="min-w-0">
          {snapshot?.document ? (
            <div className="rounded-md bg-well px-2 py-4 sm:px-6 sm:py-7">
              <DocumentPreview doc={snapshot.document} logoUrl={snapshot.document.agency.logoFileId ? fileUrl(snapshot.document.agency.logoFileId) : null} className="mx-auto max-w-[52rem]" />
            </div>
          ) : (
            <div className="notice notice-warn">
              <Icon name="alert" className="mt-0.5 flex-none" />
              <p>Zu diesem Beleg ist kein festgehaltener Stand gespeichert. Maßgeblich ist das ausgestellte PDF.</p>
            </div>
          )}
        </div>

        <aside className="min-w-0 space-y-8">
          {active && (
            <Section title="Zahlung">
              <dl>
                <div className="flex items-baseline justify-between gap-6 py-0.5">
                  <dt className="text-ink-mute">Rechnungsbetrag</dt>
                  <dd className="num">{formatMoney(invoice.grossCents)}</dd>
                </div>
                <div className="flex items-baseline justify-between gap-6 py-0.5">
                  <dt className="text-ink-mute">Bezahlt</dt>
                  <dd className="num">{formatMoney(invoice.paidCents)}</dd>
                </div>
                {invoice.creditedCents > 0 && (
                  <div className="flex items-baseline justify-between gap-6 py-0.5">
                    <dt className="text-ink-mute">Gutgeschrieben</dt>
                    <dd className="num">{formatMoney(invoice.creditedCents)}</dd>
                  </div>
                )}
                <div className={`mt-1 flex items-baseline justify-between gap-6 border-t border-ink pt-1.5 font-semibold ${state.tone === "bad" ? "text-red" : ""}`}>
                  <dt>Offen</dt>
                  <dd className="num">{formatMoney(open)}</dd>
                </div>
              </dl>
              {open > 0 && invoice.dueDate && (
                <p className={`num mt-1.5 text-sm ${state.tone === "bad" ? "font-medium text-red" : "text-ink-mute"}`}>
                  Fällig am {formatDay(invoice.dueDate)} · {relativeDay(invoice.dueDate, today)}
                </p>
              )}
              {invoice.allocations.length > 0 ? (
                <ul className="mt-3 border-t border-line">
                  {invoice.allocations.map((allocation) => (
                    <li key={allocation.id} className="border-b border-line py-2 text-sm">
                      <p className="flex items-baseline justify-between gap-3">
                        <span className="num text-ink-soft">{formatDay(allocation.payment.receivedOn)}</span>
                        <span className="num font-medium">{formatMoney(allocation.amountCents)}</span>
                      </p>
                      <p className="text-xs text-ink-mute [overflow-wrap:anywhere]">
                        {[allocation.payment.method, allocation.payment.payerName, allocation.payment.reference].filter(Boolean).join(" · ")}
                        {allocation.payment.amountCents !== allocation.amountCents ? ` · Teil einer Zahlung über ${formatMoney(allocation.payment.amountCents)}` : ""}
                      </p>
                      {perms.finalize && (
                        <ActionButton action={removeAllocationAction} fields={{ allocationId: allocation.id }} className="btn btn-quiet btn-sm -ml-2 mt-0.5" confirm={`Zuordnung von ${formatMoney(allocation.amountCents)} lösen? Der Betrag ist danach wieder offen; die Zahlung bleibt als nicht zugeordnet erhalten.`}>
                          Zuordnung lösen
                        </ActionButton>
                      )}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="mt-2 text-sm text-ink-mute">Noch kein Zahlungseingang zugeordnet.</p>
              )}
              {!perms.finalize && open > 0 && <p className="mt-2 text-xs text-ink-mute">Zahlungen bucht, wer Rechnungen ausstellen darf.</p>}
            </Section>
          )}

          {active && open > 0 && invoice.dueDate && (
            <Section title="Erinnerungen">
              <p className="text-sm text-ink-soft">
                {reminder
                  ? `Seit ${plural(reminder.daysOverdue, "Tag", "Tagen")} überfällig.`
                  : `Noch nicht überfällig. Die erste Erinnerung ist ${plural(agency.reminderRules.invoiceLevels[0] ?? 0, "Tag", "Tage")} nach Fälligkeit vorgesehen.`}
              </p>
              {invoice.reminders.length > 0 && (
                <ul className="mt-2 border-t border-line text-sm">
                  {invoice.reminders.map((r) => (
                    <li key={r.id} className="flex items-baseline justify-between gap-3 border-b border-line py-1.5">
                      <span>{reminderLabel(r.level)}</span>
                      <span className="num text-ink-mute">
                        {formatDay(r.sentAt ? toDay(r.sentAt) : null)} · {r.status === "SENT" ? "versendet" : "ohne Versand vermerkt"}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
              {paused && (
                <p className="mt-2 text-sm text-amber [overflow-wrap:anywhere]">
                  {invoice.remindersPaused ? "Erinnerungen sind pausiert" : `Erinnerungen ruhen bis ${formatDay(pausedUntil)}`}
                  {invoice.reminderPauseNote ? `: ${invoice.reminderPauseNote}` : "."}
                </p>
              )}
              {openPromise && !paused && (
                <p className="mt-2 text-sm text-ink-soft [overflow-wrap:anywhere]">
                  Zahlung war zugesagt bis {formatDay(openPromise.promisedDate)}
                  {openPromise.amountCents ? ` (${formatMoney(openPromise.amountCents)})` : ""}
                  {openPromise.note ? ` – ${openPromise.note}` : ""}. Der Termin ist verstrichen.
                </p>
              )}
              {reminder && !paused && reminder.nextLevel !== null && (
                <p className="mt-2 text-sm text-ink-soft">
                  Nächste Stufe: {reminderLabel(reminder.nextLevel)} –{" "}
                  {reminder.nextLevelInDays === 0 ? `nach Ihren Regeln seit ${formatDay(reminder.nextLevelFrom)} fällig.` : `vorgesehen ab ${formatDay(reminder.nextLevelFrom)} (${reminder.nextLevelInDays === 1 ? "morgen" : `in ${reminder.nextLevelInDays} Tagen`}).`}
                </p>
              )}
              {reminder && reminder.nextLevel === null && <p className="mt-2 text-sm text-ink-soft">Alle vorgesehenen Stufen sind versendet.</p>}
              <div className="mt-3 flex flex-wrap items-center gap-2">
                {perms.finalize && reminder && (
                  <SendReminderDialog
                    row={{ invoiceId: invoice.id, number: invoice.number ?? "", openCents: open, nextLevel: reminder.nextLevel, nextLevelInDays: reminder.nextLevelInDays, paused, pausedUntil }}
                    recipient={reminderRecipient}
                    testMode={agency.testMode}
                    early
                    triggerClassName={reminder.due ? "btn btn-primary btn-sm" : "btn btn-secondary btn-sm"}
                  />
                )}
                {(perms.prepare || perms.finalize) && <PromiseDialog row={{ invoiceId: invoice.id, number: invoice.number ?? "", openCents: open }} today={today} />}
                {(perms.prepare || perms.finalize) && <PauseControl row={{ invoiceId: invoice.id, number: invoice.number ?? "", paused, pausedUntil }} />}
              </div>
            </Section>
          )}

          <Section title="Dokumente">
            <ul className="border-t border-line text-sm">
              <li className="border-b border-line py-2">
                <p className="font-medium text-ink [overflow-wrap:anywhere]">{relations.pdfFile?.originalName ?? `${invoice.title} ${invoice.number}.pdf`}</p>
                <p className="text-xs text-ink-mute">PDF{relations.pdfFile ? ` · ${formatFileSize(relations.pdfFile.sizeBytes)}` : ""} · Stand der Ausstellung</p>
                <p className="mt-1 flex flex-wrap gap-x-3">
                  <a href={pdfUrl} target="_blank" rel="noreferrer" className="link">
                    Öffnen
                  </a>
                  <a href={`${pdfUrl}?download=1`} className="link">
                    Herunterladen
                  </a>
                </p>
              </li>
              <li className="border-b border-line py-2">
                <p className="font-medium text-ink">E-Rechnung (XRechnung, XML)</p>
                {relations.xmlFile ? (
                  <>
                    <p className="text-xs text-ink-mute">{formatFileSize(relations.xmlFile.sizeBytes)} · Pflichtangaben und Rechenregeln bei der Ausstellung geprüft, ohne Beanstandung</p>
                    <p className="mt-1">
                      <a href={`${pdfUrl}/xml`} className="link">
                        XML herunterladen
                      </a>
                    </p>
                  </>
                ) : einvoiceIssues.length > 0 ? (
                  <>
                    <p className="text-xs text-amber">Nicht erzeugt – bei der Ausstellung fehlten Pflichtangaben:</p>
                    <ul className="mt-0.5 space-y-0.5 text-xs text-ink-soft">
                      {einvoiceIssues.map((issue) => (
                        <li key={issue.rule + issue.message} className="[overflow-wrap:anywhere]">
                          {issue.message}
                        </li>
                      ))}
                    </ul>
                  </>
                ) : (
                  <p className="text-xs text-ink-mute">Zu diesem Beleg wurde keine E-Rechnung erzeugt.</p>
                )}
              </li>
              <li className="border-b border-line py-2">
                <p className="font-medium text-ink">Kundenportal</p>
                {invoice.publishedAt ? (
                  <p className="text-xs text-ink-mute">
                    Bereitgestellt am {formatInstant(invoice.publishedAt)}
                    {relations.publishedBy ? ` von ${relations.publishedBy}` : ""}. Sichtbar für Kontakte, die in diesem Auftrag Rechnungen empfangen.
                  </p>
                ) : (
                  <>
                    <p className="text-xs text-ink-mute">Noch nicht bereitgestellt – der Kunde sieht diesen Beleg nicht.</p>
                    {perms.publish && (
                      <div className="mt-1.5">
                        <Dialog trigger="Im Kundenportal bereitstellen" triggerClassName="btn btn-secondary btn-sm" title={`${invoice.title} ${invoice.number} bereitstellen`} description="Der Beleg erscheint im Kundenportal unter „Rechnungen“ – mit PDF und, falls vorhanden, E-Rechnung.">
                          <ActionForm action={publishAction}>
                            <input type="hidden" name="invoiceId" value={invoice.id} />
                            <CheckField
                              name="notify"
                              defaultChecked={notifyTargets.length > 0}
                              disabled={notifyTargets.length === 0}
                              label="Per E-Mail benachrichtigen"
                              hint={notifyTargets.length ? `Geht an ${notifyTargets.join(", ")}.${agency.testMode ? " Testbetrieb: Die E-Mail wird nur im Postausgang abgelegt." : ""}` : "Es ist kein Rechnungskontakt mit E-Mail-Adresse hinterlegt."}
                            />
                            <DialogActions>
                              <SubmitButton pendingLabel="Stellt bereit …">Im Kundenportal bereitstellen</SubmitButton>
                            </DialogActions>
                          </ActionForm>
                        </Dialog>
                      </div>
                    )}
                  </>
                )}
              </li>
            </ul>
          </Section>

          <Section title="Bezug">
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
              {invoice.order && (
                <>
                  <dt className="text-ink-mute">Auftrag</dt>
                  <dd className="[overflow-wrap:anywhere]">
                    <Link href={`/auftraege/${invoice.order.id}/finanzen`} className="link">
                      {invoice.order.number}
                    </Link>{" "}
                    {invoice.order.title}
                  </dd>
                </>
              )}
              {invoice.order?.quote && (
                <>
                  <dt className="text-ink-mute">Angebot</dt>
                  <dd className="num">
                    {perms.sales ? (
                      <Link href={`/vertrieb/angebote/${invoice.order.quote.id}`} className="link">
                        {invoice.order.quote.number}
                      </Link>
                    ) : (
                      invoice.order.quote.number
                    )}
                  </dd>
                </>
              )}
              {relations.changes.map((change) => (
                <div key={change.id} className="contents">
                  <dt className="text-ink-mute">Nachtrag</dt>
                  <dd className="[overflow-wrap:anywhere]">
                    {invoice.order ? (
                      <Link href={`/auftraege/${invoice.order.id}/umfang`} className="link">
                        {change.number}
                      </Link>
                    ) : (
                      change.number
                    )}{" "}
                    {change.title}
                    {change.confirmedAt ? <span className="text-ink-mute"> · bestätigt am {formatDay(toDay(change.confirmedAt))}</span> : null}
                  </dd>
                </div>
              ))}
              {relations.deducted.map((d) => (
                <div key={d.id} className="contents">
                  <dt className="text-ink-mute">Verrechnet</dt>
                  <dd className="[overflow-wrap:anywhere]">
                    <Link href={`/finanzen/rechnungen/${d.id}`} className="link">
                      {d.title} {d.number}
                    </Link>{" "}
                    <span className="num text-ink-mute">{formatMoney(d.netCents)} netto</span>
                  </dd>
                </div>
              ))}
              {relations.usedIn.map((u) => (
                <div key={u.id} className="contents">
                  <dt className="text-ink-mute">Abgezogen in</dt>
                  <dd className="[overflow-wrap:anywhere]">
                    <Link href={`/finanzen/rechnungen/${u.id}`} className="link">
                      {u.number ? `${u.title} ${u.number}` : `${u.title} (Entwurf)`}
                    </Link>
                  </dd>
                </div>
              ))}
              {invoice.relatedInvoice && (
                <>
                  <dt className="text-ink-mute">{invoice.type === "CANCELLATION" ? "Storniert" : "Korrigiert"}</dt>
                  <dd className="[overflow-wrap:anywhere]">
                    <Link href={`/finanzen/rechnungen/${invoice.relatedInvoice.id}`} className="link">
                      {invoice.relatedInvoice.title} {invoice.relatedInvoice.number}
                    </Link>{" "}
                    <span className="num text-ink-mute">vom {formatDay(invoice.relatedInvoice.issueDate)}</span>
                  </dd>
                </>
              )}
              {invoice.followUps.map((f) => (
                <div key={f.id} className="contents">
                  <dt className="text-ink-mute">{f.type === "CANCELLATION" ? "Storno" : "Korrektur"}</dt>
                  <dd className="[overflow-wrap:anywhere]">
                    <Link href={`/finanzen/rechnungen/${f.id}`} className="link">
                      {f.number ? `${f.title} ${f.number}` : `${f.title} (Entwurf)`}
                    </Link>{" "}
                    <span className="num text-ink-mute">
                      {formatMoney(f.grossCents)}
                      {f.status === "DRAFT" ? ` · ${INVOICE_STATUS.DRAFT.label}` : ""}
                    </span>
                  </dd>
                </div>
              ))}
              {!invoice.order && !invoice.relatedInvoice && invoice.followUps.length === 0 && relations.deducted.length === 0 && (
                <>
                  <dt className="text-ink-mute">Auftrag</dt>
                  <dd className="text-ink-mute">ohne Bezug zu einem einzelnen Auftrag</dd>
                </>
              )}
            </dl>
          </Section>

          {active && (perms.prepare || perms.finalize) && (
            <Section title="Korrigieren oder stornieren" description="Ein ausgestellter Beleg wird nie überschrieben – Änderungen entstehen als eigener Beleg mit Bezug.">
              <div className="flex flex-wrap items-center gap-2">
                {perms.prepare && (
                  <Dialog trigger="Korrektur vorbereiten" triggerClassName="btn btn-secondary btn-sm" title={`Korrektur zu ${invoice.number}`} description="Es entsteht ein Entwurf einer Rechnungskorrektur, den Sie prüfen und danach ausstellen." wide>
                    <ActionForm action={correctionAction} className="grid grid-cols-2 gap-x-4 gap-y-4 sm:grid-cols-6">
                      <input type="hidden" name="invoiceId" value={invoice.id} />
                      <SelectField label="Art der Korrektur" name="direction" defaultValue="CREDIT" className="col-span-2 sm:col-span-6" data-autofocus>
                        <option value="CREDIT">Gutschrift – mindert den Rechnungsbetrag</option>
                        <option value="CHARGE">Nachberechnung – erhöht den Rechnungsbetrag</option>
                      </SelectField>
                      <TextArea label="Grund der Korrektur" name="reason" required rows={2} maxLength={500} className="col-span-2 sm:col-span-6" hint="Erscheint in der Einleitung des Korrekturbelegs." />
                      <Field label="Bezeichnung der Position" name="title" required maxLength={200} className="col-span-2 sm:col-span-6" />
                      <Field label="Menge" name="quantity" inputMode="decimal" defaultValue="1" required className="sm:col-span-2" />
                      <Field label="Einheit" name="unit" defaultValue="Pauschal" required maxLength={30} className="sm:col-span-2" />
                      <Field label="Einzelpreis netto" name="unitPrice" inputMode="decimal" required className="sm:col-span-1 col-span-1" placeholder="0,00" />
                      <SelectField label="USt" name="taxRate" defaultValue={String(snapshot?.figures.lines[0]?.taxRateBp ?? agency.defaultTaxRateBp)} className="col-span-1">
                        {taxRates.map((bp) => (
                          <option key={bp} value={bp}>
                            {formatPercent(bp)}
                          </option>
                        ))}
                      </SelectField>
                      <div className="col-span-2 sm:col-span-6">
                        <DialogActions>
                          <SubmitButton pendingLabel="Legt an …">Korrekturentwurf anlegen</SubmitButton>
                        </DialogActions>
                      </div>
                    </ActionForm>
                  </Dialog>
                )}
                {perms.finalize && relations.usedIn.length === 0 && (
                  <Dialog trigger="Rechnung stornieren" triggerClassName="btn btn-danger btn-sm" title={`${invoice.title} ${invoice.number} stornieren`} description={`${invoice.company.name} · ${formatMoney(invoice.grossCents)}`}>
                    <ActionForm action={cancelAction}>
                      <input type="hidden" name="invoiceId" value={invoice.id} />
                      <ul className="mb-4 list-disc space-y-1 pl-5 text-sm text-ink-soft">
                        <li>Es entsteht eine Stornorechnung mit eigener Nummer und Bezug auf diesen Beleg.</li>
                        <li>Die abgerechneten Leistungen werden wieder abrechenbar.</li>
                        {invoice.paidCents > 0 && <li>Die zugeordneten Zahlungen über {formatMoney(invoice.paidCents)} werden gelöst und bleiben als nicht zugeordnete Zahlungseingänge erhalten.</li>}
                        {invoice.publishedAt && <li>Der Stornobeleg wird wie die Rechnung im Kundenportal bereitgestellt.</li>}
                      </ul>
                      <TextArea label="Grund des Stornos" name="reason" required rows={2} maxLength={500} data-autofocus hint="Erscheint auf dem Stornobeleg." />
                      <CheckField name="confirmed" label="Ich storniere diese Rechnung vollständig." className="mt-4" required />
                      <DialogActions>
                        <SubmitButton className="btn btn-danger" pendingLabel="Storniert …">
                          Rechnung stornieren
                        </SubmitButton>
                      </DialogActions>
                    </ActionForm>
                  </Dialog>
                )}
              </div>
              {perms.finalize && relations.usedIn.length > 0 && (
                <p className="mt-2 text-sm text-ink-mute">Ein Storno ist erst möglich, wenn {relations.usedIn.map((u) => (u.number ? `${u.title} ${u.number}` : `der Entwurf der ${u.title}`)).join(", ")} storniert bzw. verworfen ist – dort ist dieser Beleg abgezogen.</p>
              )}
            </Section>
          )}

          <Section title="Protokoll">
            {log.length === 0 ? (
              <p className="text-sm text-ink-mute">Keine Einträge.</p>
            ) : (
              <ol className="border-t border-line text-sm">
                {log.map((entry) => (
                  <li key={entry.id} className="border-b border-line py-1.5">
                    <p className="text-ink-soft [overflow-wrap:anywhere]">{entry.summary}</p>
                    <p className="num text-xs text-ink-mute">
                      {formatInstant(entry.at)}
                      {entry.actorLabel ? ` · ${entry.actorLabel}` : ""}
                    </p>
                  </li>
                ))}
              </ol>
            )}
          </Section>
        </aside>
      </div>
    </div>
  );
}
