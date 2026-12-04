"use client";

import { useState, useTransition } from "react";
import { DialogActions } from "@/components/ui/dialog";
import { ActionForm, Field, SelectField, Spinner, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { formatMoney, formatMoneyPlain, parseMoney } from "@/lib/money";
import { allocatePaymentAction, recordPaymentAction, suggestAllocationsAction } from "./actions";

export interface OpenInvoiceOption {
  id: string;
  number: string;
  company: string;
  companyId: string;
  openCents: number;
  /** Fälligkeit als Text, z. B. „fällig 16.12.“ oder „überfällig seit 12 Tagen“. */
  due: string;
}

interface Row {
  invoiceId: string;
  number: string;
  company: string;
  openCents: number;
  amount: string;
  reason?: string;
}

const METHODS = ["Überweisung", "Lastschrift", "Kartenzahlung", "Bar", "Verrechnung"];

function useAllocation(options: OpenInvoiceOption[]) {
  const [rows, setRows] = useState<Row[]>([]);
  const [note, setNote] = useState<string | null>(null);
  const [suggesting, startSuggest] = useTransition();
  const allocated = rows.reduce((sum, row) => sum + Math.max(0, parseMoney(row.amount) ?? 0), 0);

  const add = (invoiceId: string, availableCents: number | null) => {
    const option = options.find((o) => o.id === invoiceId);
    if (!option || rows.some((r) => r.invoiceId === invoiceId)) return;
    const rest = availableCents === null ? option.openCents : Math.max(0, availableCents - allocated);
    setRows([...rows, { invoiceId, number: option.number, company: option.company, openCents: option.openCents, amount: formatMoneyPlain(Math.min(option.openCents, rest)) }]);
    setNote(null);
  };
  const change = (invoiceId: string, amount: string) => setRows(rows.map((r) => (r.invoiceId === invoiceId ? { ...r, amount } : r)));
  const remove = (invoiceId: string) => setRows(rows.filter((r) => r.invoiceId !== invoiceId));
  const suggest = (input: { amount: string; reference: string; payerName: string; companyId: string }) =>
    startSuggest(async () => {
      const result = await suggestAllocationsAction(input);
      if (!result.ok) {
        setNote(result.error);
        return;
      }
      if (result.suggestions.length === 0) {
        setNote("Kein eindeutiger Vorschlag. Wählen Sie die Rechnung aus der Liste oder buchen Sie den Eingang ohne Zuordnung.");
        return;
      }
      setRows(result.suggestions.map((s) => ({ invoiceId: s.invoiceId, number: s.number, company: s.company, openCents: s.openCents, amount: formatMoneyPlain(s.amountCents), reason: s.reason })));
      setNote(null);
    });
  return { rows, allocated, note, suggesting, add, change, remove, suggest };
}

function AllocationRows({
  state,
  options,
  availableCents,
  onSuggest,
}: {
  state: ReturnType<typeof useAllocation>;
  options: OpenInvoiceOption[];
  /** Betrag, der verteilt werden kann; null, solange kein gültiger Betrag eingegeben ist. */
  availableCents: number | null;
  onSuggest: () => void;
}) {
  const { rows, allocated, note, suggesting } = state;
  const rest = availableCents === null ? null : availableCents - allocated;
  const free = options.filter((o) => !rows.some((r) => r.invoiceId === o.id));
  return (
    <fieldset className="min-w-0">
      <legend className="mb-1 text-sm font-medium text-ink-soft">Zuordnung zu Rechnungen</legend>
      {rows.length === 0 ? (
        <p className="border-y border-line py-2.5 text-sm text-ink-mute">Noch keiner Rechnung zugeordnet. Ohne Zuordnung bleibt der Betrag als offener Zahlungseingang stehen.</p>
      ) : (
        <ul className="border-y border-line">
          {rows.map((row) => {
            const cents = parseMoney(row.amount);
            const invalid = cents === null || cents < 0 || cents > row.openCents;
            return (
              <li key={row.invoiceId} className="grid grid-cols-[minmax(0,1fr)_7.5rem_auto] items-center gap-x-3 border-b border-line py-2 last:border-b-0">
                <div className="min-w-0">
                  <p className="num font-medium text-ink">{row.number}</p>
                  <p className="text-xs text-ink-mute [overflow-wrap:anywhere]">
                    {row.company} · offen <span className="num">{formatMoney(row.openCents)}</span>
                  </p>
                  {row.reason && <p className="text-xs text-cobalt">{row.reason}</p>}
                  {invalid && <p className="text-xs font-medium text-red">{cents !== null && cents > row.openCents ? `Höchstens ${formatMoney(row.openCents)} – mehr ist auf dieser Rechnung nicht offen.` : "Bitte einen Betrag angeben."}</p>}
                </div>
                <input type="hidden" name="allocInvoice[]" value={row.invoiceId} />
                <label className="block">
                  <span className="sr-only">Betrag für {row.number}</span>
                  <input name="allocAmount[]" inputMode="decimal" autoComplete="off" className="input input-sm num text-right" value={row.amount} onChange={(e) => state.change(row.invoiceId, e.target.value)} aria-invalid={invalid || undefined} />
                </label>
                <button type="button" className="btn btn-quiet btn-icon btn-sm" aria-label={`Zuordnung zu ${row.number} entfernen`} onClick={() => state.remove(row.invoiceId)}>
                  <Icon name="close" size={12} />
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {free.length > 0 && (
          <select
            className="input input-sm w-full min-w-0 sm:w-auto sm:max-w-full"
            value=""
            aria-label="Rechnung zur Zuordnung hinzufügen"
            onChange={(e) => {
              state.add(e.target.value, availableCents);
              e.target.value = "";
            }}
          >
            <option value="">Rechnung hinzufügen …</option>
            {free.map((o) => (
              <option key={o.id} value={o.id}>
                {o.number} · {o.company} · offen {formatMoney(o.openCents)} · {o.due}
              </option>
            ))}
          </select>
        )}
        <button type="button" className="btn btn-secondary btn-sm" onClick={onSuggest} disabled={suggesting} aria-busy={suggesting}>
          {suggesting && <Spinner size={12} />}
          Zuordnung vorschlagen
        </button>
      </div>
      {note && (
        <p role="status" className="mt-2 text-sm text-ink-soft">
          {note}
        </p>
      )}
      <dl className="mt-3 text-sm">
        <div className="flex items-baseline justify-between gap-6 py-0.5">
          <dt className="text-ink-mute">Zu verteilen</dt>
          <dd className="num">{availableCents === null ? "–" : formatMoney(availableCents)}</dd>
        </div>
        <div className="flex items-baseline justify-between gap-6 py-0.5">
          <dt className="text-ink-mute">Zugeordnet</dt>
          <dd className="num">{formatMoney(allocated)}</dd>
        </div>
        <div className={`mt-0.5 flex items-baseline justify-between gap-6 border-t border-line pt-1 font-medium ${rest !== null && rest < 0 ? "text-red" : "text-ink"}`}>
          <dt>{rest !== null && rest < 0 ? "Zu viel zugeordnet" : "Rest ohne Zuordnung"}</dt>
          <dd className="num">{rest === null ? "–" : formatMoney(Math.abs(rest))}</dd>
        </div>
      </dl>
      {rest !== null && rest > 0 && rows.length > 0 && <p className="mt-1 text-xs text-ink-mute">Der Rest bleibt als nicht zugeordneter Zahlungseingang stehen und kann später zugeordnet werden.</p>}
    </fieldset>
  );
}

/** Neuer Zahlungseingang: Angaben der Überweisung, darunter die Verteilung auf eine oder mehrere Rechnungen. */
export function PaymentForm({ openInvoices, companies, todayIso, defaultCompanyId }: { openInvoices: OpenInvoiceOption[]; companies: { id: string; name: string }[]; todayIso: string; defaultCompanyId?: string }) {
  const [amount, setAmount] = useState("");
  const [reference, setReference] = useState("");
  const [payerName, setPayerName] = useState("");
  const [companyId, setCompanyId] = useState(defaultCompanyId ?? "");
  const options = companyId ? openInvoices.filter((o) => o.companyId === companyId) : openInvoices;
  const state = useAllocation(openInvoices);
  const cents = parseMoney(amount);
  const available = cents !== null && cents > 0 ? cents : null;

  return (
    <ActionForm action={recordPaymentAction} className="grid grid-cols-1 gap-x-4 gap-y-4 sm:grid-cols-2">
      <Field label="Eingegangen am" name="receivedOn" type="date" defaultValue={todayIso} max={todayIso} required />
      <Field label="Betrag in Euro" name="amount" inputMode="decimal" autoComplete="off" value={amount} onChange={(e) => setAmount(e.target.value)} required placeholder="0,00" data-autofocus />
      <Field label="Verwendungszweck" name="reference" value={reference} onChange={(e) => setReference(e.target.value)} maxLength={300} className="sm:col-span-2" hint="Rechnungsnummern im Verwendungszweck werden für den Vorschlag erkannt." />
      <Field label="Zahler" name="payerName" value={payerName} onChange={(e) => setPayerName(e.target.value)} maxLength={200} />
      <SelectField label="Kunde" name="companyId" value={companyId} onChange={(e) => setCompanyId(e.target.value)}>
        <option value="">Noch nicht zugeordnet</option>
        {companies.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name}
          </option>
        ))}
      </SelectField>
      <SelectField label="Zahlungsart" name="method" defaultValue="Überweisung">
        {METHODS.map((m) => (
          <option key={m} value={m}>
            {m}
          </option>
        ))}
      </SelectField>
      <TextArea label="Interne Notiz" name="note" rows={1} maxLength={1000} />
      <div className="min-w-0 sm:col-span-2">
        <AllocationRows state={state} options={options} availableCents={available} onSuggest={() => state.suggest({ amount, reference, payerName, companyId })} />
      </div>
      <div className="sm:col-span-2">
        <DialogActions>
          <SubmitButton pendingLabel="Bucht …">Zahlungseingang buchen</SubmitButton>
        </DialogActions>
      </div>
    </ActionForm>
  );
}

/** Freien Rest eines bereits gebuchten Zahlungseingangs auf Rechnungen verteilen. */
export function AllocateForm({ payment, openInvoices }: { payment: { id: string; freeCents: number; reference: string; payerName: string; companyId: string | null }; openInvoices: OpenInvoiceOption[] }) {
  const options = payment.companyId ? openInvoices.filter((o) => o.companyId === payment.companyId) : openInvoices;
  const state = useAllocation(openInvoices);
  return (
    <ActionForm action={allocatePaymentAction}>
      <input type="hidden" name="paymentId" value={payment.id} />
      <AllocationRows
        state={state}
        options={options.length ? options : openInvoices}
        availableCents={payment.freeCents}
        onSuggest={() => state.suggest({ amount: formatMoneyPlain(payment.freeCents), reference: payment.reference, payerName: payment.payerName, companyId: payment.companyId ?? "" })}
      />
      <DialogActions>
        <SubmitButton pendingLabel="Ordnet zu …">Zuordnung speichern</SubmitButton>
      </DialogActions>
    </ActionForm>
  );
}
