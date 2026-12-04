import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionButton, ActionForm, CheckField, Field, SelectField, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { addDays, formatDay, isoDay } from "@/lib/dates";
import { formatMoney, formatMoneyPlain } from "@/lib/money";
import { payInvoiceAction, pauseRemindersAction, promiseAction, sendReminderAction } from "./actions";
import { reminderLabel } from "./lib";

// Wiederkehrende Dialoge der Finanzansichten: Zahlung erfassen, Erinnerung senden,
// Zahlungszusage festhalten, Erinnerungen pausieren. Jede Aktion prüft ihr Recht selbst.

const METHODS = ["Überweisung", "Lastschrift", "Kartenzahlung", "Bar", "Verrechnung"];

export function PayInvoiceDialog({ invoice, today, triggerClassName = "btn btn-primary" }: { invoice: { id: string; number: string | null; title: string; openCents: number; company: string }; today: Date; triggerClassName?: string }) {
  return (
    <Dialog
      trigger={
        <>
          <Icon name="euro" size={13} /> Zahlung erfassen
        </>
      }
      triggerClassName={triggerClassName}
      title={`Zahlung zu ${invoice.number ?? invoice.title}`}
      description={`${invoice.company} · offen ${formatMoney(invoice.openCents)}`}
    >
      <ActionForm action={payInvoiceAction} className="grid gap-4 sm:grid-cols-2">
        <input type="hidden" name="invoiceId" value={invoice.id} />
        <Field label="Eingegangen am" name="receivedOn" type="date" defaultValue={isoDay(today)} max={isoDay(today)} required />
        <Field
          label="Betrag in Euro"
          name="amount"
          inputMode="decimal"
          autoComplete="off"
          defaultValue={formatMoneyPlain(invoice.openCents)}
          required
          data-autofocus
          hint="Ein kleinerer Betrag wird als Teilzahlung gebucht."
        />
        <Field label="Verwendungszweck" name="reference" defaultValue={invoice.number ?? ""} maxLength={300} className="sm:col-span-2" />
        <Field label="Zahler" name="payerName" defaultValue={invoice.company} maxLength={200} />
        <SelectField label="Zahlungsart" name="method" defaultValue="Überweisung">
          {METHODS.map((m) => (
            <option key={m} value={m}>
              {m}
            </option>
          ))}
        </SelectField>
        <TextArea label="Interne Notiz" name="note" rows={2} maxLength={1000} className="sm:col-span-2" />
        <div className="sm:col-span-2">
          <DialogActions>
            <SubmitButton pendingLabel="Bucht …">Zahlung buchen</SubmitButton>
          </DialogActions>
        </div>
      </ActionForm>
    </Dialog>
  );
}

export interface ReminderRow {
  invoiceId: string;
  number: string;
  openCents: number;
  nextLevel: number | null;
  nextLevelInDays: number | null;
  paused: boolean;
  pausedUntil: Date | null;
}

/** „Zahlungserinnerung senden“ bzw. „2. Mahnung senden“ – mit Empfänger und Betriebsart vor dem Absenden. */
export function SendReminderDialog({ row, recipient, testMode, early, triggerClassName = "btn btn-primary btn-sm" }: { row: ReminderRow; recipient?: string | null; testMode: boolean; early?: boolean; triggerClassName?: string }) {
  if (row.nextLevel === null || row.paused) return null;
  const label = reminderLabel(row.nextLevel);
  return (
    <Dialog
      trigger={
        <>
          <Icon name="send" size={12} /> {label} senden
        </>
      }
      triggerClassName={triggerClassName}
      title={`${label} zu ${row.number} senden`}
      description={`Offen sind ${formatMoney(row.openCents)}.`}
    >
      <ActionForm action={sendReminderAction}>
        <input type="hidden" name="invoiceId" value={row.invoiceId} />
        <input type="hidden" name="level" value={row.nextLevel} />
        <div className="space-y-2 text-base text-ink-soft">
          {recipient !== undefined && <p>{recipient ? <>Die E-Mail geht an <span className="font-medium text-ink [overflow-wrap:anywhere]">{recipient}</span>.</> : "Für diese Rechnung ist keine E-Mail-Adresse hinterlegt. Die Erinnerung wird nur vermerkt, damit Sie sie auf anderem Weg zustellen können."}</p>}
          {recipient === undefined && <p>Die E-Mail geht an die Rechnungskontakte des Auftrags, ersatzweise an die Adresse der Rechnungsanschrift.</p>}
          {early && row.nextLevelInDays !== null && row.nextLevelInDays > 0 && <p className="text-amber">Nach Ihren Regeln wäre diese Stufe erst in {row.nextLevelInDays === 1 ? "einem Tag" : `${row.nextLevelInDays} Tagen`} fällig.</p>}
          {testMode && <p className="text-ink-mute">Testbetrieb: Die E-Mail wird im Postausgang abgelegt und nicht zugestellt.</p>}
          <p className="text-ink-mute">Jede Stufe wird je Rechnung nur einmal versendet.</p>
        </div>
        <DialogActions>
          <SubmitButton pendingLabel="Sendet …">{label} senden</SubmitButton>
        </DialogActions>
      </ActionForm>
    </Dialog>
  );
}

export function PromiseDialog({ row, today, triggerClassName = "btn btn-secondary btn-sm" }: { row: { invoiceId: string; number: string; openCents: number }; today: Date; triggerClassName?: string }) {
  return (
    <Dialog trigger="Zahlungszusage festhalten" triggerClassName={triggerClassName} title={`Zahlungszusage zu ${row.number}`} description="Bis zum zugesagten Termin ruhen die Erinnerungen zu dieser Rechnung.">
      <ActionForm action={promiseAction} className="grid gap-4 sm:grid-cols-2">
        <input type="hidden" name="invoiceId" value={row.invoiceId} />
        <Field label="Zahlung zugesagt bis" name="promisedDate" type="date" defaultValue={isoDay(addDays(today, 7))} min={isoDay(today)} required data-autofocus />
        <Field label="Zugesagter Betrag in Euro" name="amount" inputMode="decimal" autoComplete="off" placeholder={formatMoneyPlain(row.openCents)} hint="Leer lassen, wenn der gesamte offene Betrag zugesagt ist." />
        <TextArea label="Wer hat was zugesagt?" name="note" rows={2} maxLength={500} className="sm:col-span-2" hint="Zum Beispiel: Telefonat mit der Buchhaltung, Überweisung nach Monatsabschluss." />
        <div className="sm:col-span-2">
          <DialogActions>
            <SubmitButton pendingLabel="Speichert …">Zusage festhalten</SubmitButton>
          </DialogActions>
        </div>
      </ActionForm>
    </Dialog>
  );
}

export function PauseControl({ row, triggerClassName = "btn btn-quiet btn-sm" }: { row: { invoiceId: string; number: string; paused: boolean; pausedUntil: Date | null }; triggerClassName?: string }) {
  if (row.paused) {
    return (
      <ActionButton
        action={pauseRemindersAction}
        fields={{ invoiceId: row.invoiceId, paused: false }}
        className={triggerClassName}
        confirm={row.pausedUntil ? `Die Erinnerungen ruhen wegen einer Zahlungszusage bis ${formatDay(row.pausedUntil)}. Jetzt wieder aufnehmen?` : undefined}
      >
        <Icon name="play" size={12} /> Erinnerungen fortsetzen
      </ActionButton>
    );
  }
  return (
    <Dialog
      trigger={
        <>
          <Icon name="pause" size={12} /> Erinnerungen pausieren
        </>
      }
      triggerClassName={triggerClassName}
      title={`Erinnerungen zu ${row.number} pausieren`}
      description="Die Rechnung bleibt offen und überfällig sichtbar; es geht nur keine Erinnerung hinaus, bis Sie die Pause aufheben."
    >
      <ActionForm action={pauseRemindersAction}>
        <input type="hidden" name="invoiceId" value={row.invoiceId} />
        <input type="hidden" name="paused" value="true" />
        <TextArea label="Grund der Pause" name="note" required rows={2} maxLength={300} data-autofocus hint="Zum Beispiel: Reklamation in Klärung, Ratenzahlung vereinbart." />
        <DialogActions>
          <SubmitButton pendingLabel="Pausiert …">Erinnerungen pausieren</SubmitButton>
        </DialogActions>
      </ActionForm>
    </Dialog>
  );
}

/** Bestätigung mit Häkchen – für Aktionen, die sich nicht zurücknehmen lassen. */
export function ConfirmCheck({ label, hint }: { label: string; hint?: string }) {
  return <CheckField name="confirmed" label={label} hint={hint} required />;
}
