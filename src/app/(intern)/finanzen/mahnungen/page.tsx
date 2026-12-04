import type { Metadata } from "next";
import Link from "next/link";
import { EmptyState, PageHeader, Section, State } from "@/components/ui/page";
import { formatDay, today as todayFn, toDay } from "@/lib/dates";
import { db } from "@/lib/db";
import { plural } from "@/lib/format";
import { formatMoney } from "@/lib/money";
import { hasPermission } from "@/lib/permissions";
import { requirePermission } from "@/lib/session";
import { getAgency } from "@/lib/settings";
import { reminderOverview, type ReminderState } from "@/server/billing";
import { reminderLabel } from "../lib";
import { FinanceNav } from "../nav";
import { PauseControl, PayInvoiceDialog, PromiseDialog, SendReminderDialog } from "../parts";
import { invoiceScope } from "../scope";

export const metadata: Metadata = { title: "Erinnerungen" };

// Rechnung · überfällig · offen · Stand der Erinnerungen
const COLS = "lg:grid-cols-[minmax(0,4fr)_9.5rem_8rem_minmax(0,5fr)]";

export default async function RemindersPage() {
  const user = await requirePermission("finance.view");
  const today = todayFn();
  const [agency, rows] = await Promise.all([getAgency(), reminderOverview(db, today, invoiceScope(user))]);
  const canSend = hasPermission(user, "finance.finalize");
  const canNote = canSend || hasPermission(user, "finance.prepare");
  const levels = agency.reminderRules.invoiceLevels;

  const due = rows.filter((r) => r.due);
  const paused = rows.filter((r) => r.paused);
  const waiting = rows.filter((r) => !r.paused && !r.due && r.nextLevel !== null);
  const exhausted = rows.filter((r) => !r.paused && r.nextLevel === null);
  const openTotal = rows.reduce((sum, r) => sum + r.openCents, 0);

  const group = (title: string, description: string, list: ReminderState[], kind: "due" | "paused" | "waiting" | "exhausted") =>
    list.length > 0 && (
      <Section title={`${title} (${list.length})`} description={description}>
        <div className={`hidden gap-x-5 border-b border-line-strong pb-1.5 lg:grid ${COLS}`}>
          <span className="label">Rechnung</span>
          <span className="label">Überfällig</span>
          <span className="label text-right">Offen</span>
          <span className="label">Stand der Erinnerungen</span>
        </div>
        <ul className="border-t border-line-strong lg:border-t-0">
          {list.map((row) => {
            const nextFrom = row.nextLevelFrom;
            return (
              <li key={row.invoiceId} className="border-b border-line py-3.5">
                <div className={`grid grid-cols-[minmax(0,1fr)_auto] gap-x-5 gap-y-1 lg:items-baseline ${COLS}`}>
                  <div className="min-w-0">
                    <p>
                      <Link href={`/finanzen/rechnungen/${row.invoiceId}`} className="link num font-semibold">
                        {row.number}
                      </Link>{" "}
                      <span className="text-sm text-ink-mute">{row.title}</span>
                    </p>
                    <p className="text-sm text-ink-soft [overflow-wrap:anywhere]">{row.company}</p>
                  </div>
                  <p className="num col-start-2 row-start-1 text-right font-semibold lg:hidden">{formatMoney(row.openCents)}</p>
                  <div className="col-span-2 flex flex-wrap items-baseline gap-x-2 text-sm lg:col-span-1 lg:block">
                    <p className="num font-medium text-red">seit {plural(row.daysOverdue, "Tag", "Tagen")}</p>
                    <p className="num text-ink-mute">fällig {formatDay(row.dueDate)}</p>
                  </div>
                  <p className="num hidden text-right font-semibold lg:block">{formatMoney(row.openCents)}</p>
                  <div className="col-span-2 min-w-0 space-y-0.5 text-sm lg:col-span-1">
                    {row.sent.length === 0 ? (
                      <p className="text-ink-mute">Noch keine Erinnerung versendet</p>
                    ) : (
                      row.sent.map((sent) => (
                        <p key={sent.level} className="text-ink-soft">
                          {reminderLabel(sent.level)} {sent.sentAt ? `am ${formatDay(toDay(sent.sentAt))}` : ""}
                          {sent.status === "NO_ADDRESS" ? " – nur vermerkt, keine E-Mail-Adresse hinterlegt" : ""}
                        </p>
                      ))
                    )}
                    {!row.paused && row.promise && row.promise.promisedDate < today && <p className="font-medium text-red">Zahlungszusage bis {formatDay(row.promise.promisedDate)} wurde nicht eingehalten</p>}
                    {row.paused ? (
                      <p className="[overflow-wrap:anywhere]">
                        <State tone="info" className="whitespace-normal">
                          {row.pausedUntil && !row.promise ? `Pausiert bis ${formatDay(row.pausedUntil)}` : row.promise ? "Zahlung zugesagt" : "Pausiert"}
                          {row.promise ? ` bis ${formatDay(row.promise.promisedDate)}${row.promise.amountCents ? ` über ${formatMoney(row.promise.amountCents)}` : ""}${row.promise.note ? ` – ${row.promise.note}` : ""}` : row.pauseNote ? ` – ${row.pauseNote}` : ""}
                        </State>
                      </p>
                    ) : row.nextLevel === null ? (
                      <p className="text-ink">Alle {plural(levels.length, "Stufe", "Stufen")} sind versendet. Entscheiden Sie das weitere Vorgehen mit dem Kunden.</p>
                    ) : row.due ? (
                      <p>
                        <State tone="bad" className="whitespace-normal">
                          {reminderLabel(row.nextLevel)} ist fällig{nextFrom ? ` seit ${formatDay(nextFrom)}` : ""}
                        </State>
                      </p>
                    ) : (
                      <p className="text-ink-mute">
                        {reminderLabel(row.nextLevel)} ab {formatDay(nextFrom)} ({row.nextLevelInDays === 1 ? "morgen" : `in ${row.nextLevelInDays} Tagen`})
                      </p>
                    )}
                  </div>
                </div>
                {(canSend || canNote) && (
                  <div className="mt-2.5 flex flex-wrap items-center gap-2">
                    {canSend && <SendReminderDialog row={row} recipient={row.recipient} testMode={agency.testMode} early={kind === "waiting"} triggerClassName={kind === "due" ? "btn btn-primary btn-sm" : "btn btn-secondary btn-sm"} />}
                    {canSend && <PayInvoiceDialog invoice={{ id: row.invoiceId, number: row.number, title: row.title, openCents: row.openCents, company: row.company }} today={today} triggerClassName="btn btn-secondary btn-sm" />}
                    {canNote && <PromiseDialog row={row} today={today} />}
                    {canNote && <PauseControl row={row} />}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </Section>
    );

  return (
    <div>
      <FinanceNav />
      <PageHeader
        title="Erinnerungen"
        description={
          <>
            Überfällige Rechnungen und der Stand ihrer Zahlungserinnerungen. Es geht nichts von selbst hinaus – jede Stufe senden Sie bewusst.
          </>
        }
      />
      <p className="mb-6 max-w-3xl text-sm text-ink-mute">
        Stufen laut Einstellungen: {levels.map((days, index) => `${reminderLabel(index + 1)} ab ${plural(days, "Tag", "Tagen")}`).join(", ")} nach Fälligkeit – mit demselben Abstand zur vorigen Erinnerung. Eine Zahlungszusage oder Pause hält die Erinnerungen an.
        {agency.testMode ? " Im Testbetrieb landen die E-Mails im Testpostfach." : ""}
      </p>

      {rows.length === 0 ? (
        <EmptyState
          icon="check"
          title="Keine Rechnung ist überfällig."
          action={
            <Link href="/finanzen/rechnungen?zustand=offen" className="btn btn-secondary btn-sm">
              Offene Rechnungen ansehen
            </Link>
          }
        >
          Sobald eine offene Rechnung ihr Zahlungsziel überschreitet, erscheint sie hier mit der nächsten Erinnerungsstufe.
        </EmptyState>
      ) : (
        <div className="space-y-10">
          {group("Jetzt senden", "Die Frist der nächsten Stufe ist erreicht.", due, "due")}
          {group("Zugesagt oder pausiert", "Hier ruht die Erinnerung, bis die Zusage abläuft oder Sie die Pause aufheben.", paused, "paused")}
          {group("Nächste Stufe steht noch aus", "Überfällig, aber die Frist der nächsten Stufe läuft noch.", waiting, "waiting")}
          {group("Alle Stufen versendet", "Weitere Schritte geschehen außerhalb des Panels.", exhausted, "exhausted")}
          <p className="text-sm text-ink-mute">
            <span className="num">{plural(rows.length, "überfällige Rechnung", "überfällige Rechnungen")}</span> · offen <span className="num font-medium text-red">{formatMoney(openTotal)}</span>
          </p>
        </div>
      )}
    </div>
  );
}
