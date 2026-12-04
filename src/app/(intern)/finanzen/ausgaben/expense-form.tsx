"use client";

import { useRouter } from "next/navigation";
import { useState, type ReactNode } from "react";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { FileInput } from "@/components/ui/file-input";
import { ActionForm, CheckField, Field, SelectField, SubmitButton, TextArea } from "@/components/ui/form";
import { formatMoney, formatMoneyPlain, parseMoney, percentOf } from "@/lib/money";
import { saveExpenseAction } from "./actions";

export interface ExpenseOrderOption {
  id: string;
  label: string;
}

export interface ExpenseValues {
  id: string;
  vendor: string;
  category: string;
  description: string;
  dateIso: string;
  netCents: number;
  taxCents: number;
  vendorInvoiceNo: string;
  orderId: string | null;
  paidOnIso: string;
  rebillable: boolean;
  receipt: { id: string; name: string } | null;
}

const RATES = [
  { bp: 1900, label: "19 %" },
  { bp: 700, label: "7 %" },
  { bp: 0, label: "keine" },
];

/**
 * Formular einer Ausgabe. Netto und Umsatzsteuer werden getrennt erfasst; die Steuer lässt sich
 * mit einem Klick aus dem Netto errechnen, bleibt aber frei – maßgeblich ist der Beleg.
 */
export function ExpenseForm({ orders, categories, passThroughCategory, todayIso, initial, fixedOrderId, defaultOrderId }: { orders: ExpenseOrderOption[]; categories: readonly string[]; passThroughCategory: string; todayIso: string; initial?: ExpenseValues; /** Auftrag vorgegeben (Erfassung aus der Auftragsakte). */ fixedOrderId?: string; /** Vorauswahl, z. B. wenn die Liste nach einem Auftrag gefiltert ist. */ defaultOrderId?: string }) {
  const [net, setNet] = useState(initial ? formatMoneyPlain(initial.netCents) : "");
  const [tax, setTax] = useState(initial ? formatMoneyPlain(initial.taxCents) : "");
  const [category, setCategory] = useState(initial?.category ?? categories[0]);
  const netCents = parseMoney(net);
  const taxCents = tax.trim() === "" ? 0 : parseMoney(tax);
  const gross = netCents !== null && taxCents !== null && netCents > 0 ? netCents + taxCents : null;

  return (
    <ActionForm action={saveExpenseAction} className="space-y-4">
      {initial && <input type="hidden" name="expenseId" value={initial.id} />}
      {fixedOrderId && <input type="hidden" name="orderId" value={fixedOrderId} />}
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Lieferant" name="vendor" required maxLength={200} defaultValue={initial?.vendor} data-autofocus autoComplete="off" />
        <SelectField label="Kategorie" name="category" required value={category} onChange={(e) => setCategory(e.target.value)}>
          {categories.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </SelectField>
      </div>
      {category === passThroughCategory && <p className="notice notice-info text-sm">Ausgelegtes Werbebudget ist ein durchlaufender Posten: Es zählt in die Liquidität, aber nicht in die Fremdkosten und den Deckungsbeitrag des Auftrags.</p>}
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Belegdatum" name="date" type="date" required max={todayIso} defaultValue={initial?.dateIso ?? todayIso} />
        <Field label="Belegnummer des Lieferanten" name="vendorInvoiceNo" maxLength={80} defaultValue={initial?.vendorInvoiceNo} autoComplete="off" />
      </div>
      <div className="grid gap-4 sm:grid-cols-3">
        <Field label="Netto" name="net" required inputMode="decimal" placeholder="0,00" value={net} onChange={(e) => setNet(e.target.value)} autoComplete="off" />
        <div>
          <Field label="Umsatzsteuer" name="tax" inputMode="decimal" placeholder="0,00" value={tax} onChange={(e) => setTax(e.target.value)} autoComplete="off" />
          <div className="mt-1 flex flex-wrap items-center gap-1 text-xs text-ink-mute">
            <span>Aus Netto:</span>
            {RATES.map((rate) => (
              <button key={rate.bp} type="button" className="btn btn-quiet btn-sm" disabled={netCents === null || netCents <= 0} onClick={() => setTax(netCents ? formatMoneyPlain(percentOf(netCents, rate.bp)) : "")}>
                {rate.label}
              </button>
            ))}
          </div>
        </div>
        <div>
          <p className="mb-1 text-sm font-medium text-ink-soft">Brutto</p>
          <p className="num flex h-9 items-center text-md font-semibold" aria-live="polite">
            {gross === null ? <span className="font-normal text-ink-mute">–</span> : formatMoney(gross)}
          </p>
        </div>
      </div>
      {!fixedOrderId && (
        <SelectField label="Auftrag" name="orderId" defaultValue={initial?.orderId ?? defaultOrderId ?? ""} hint="Mit Auftrag zählt die Ausgabe in dessen Fremdkosten. Ohne Auftrag ist sie eine allgemeine Ausgabe der Agentur.">
          <option value="">Ohne Auftrag</option>
          {orders.map((order) => (
            <option key={order.id} value={order.id}>
              {order.label}
            </option>
          ))}
        </SelectField>
      )}
      <TextArea label="Wofür" name="description" rows={2} maxLength={500} defaultValue={initial?.description} />
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Bezahlt am" name="paidOn" type="date" max={todayIso} defaultValue={initial?.paidOnIso} hint="Leer lassen, solange die Rechnung des Lieferanten offen ist." />
        <div className="sm:pt-6">
          <CheckField label="Wird dem Kunden weiterberechnet" name="rebillable" defaultChecked={initial?.rebillable} />
        </div>
      </div>
      <div>
        {initial?.receipt && (
          <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
            <span className="min-w-0 [overflow-wrap:anywhere]">
              Beleg:{" "}
              <a href={`/api/dateien/${initial.receipt.id}`} target="_blank" rel="noreferrer" className="link">
                {initial.receipt.name}
              </a>
            </span>
            <CheckField label="Beleg entfernen" name="removeReceipt" />
          </div>
        )}
        <FileInput name="receiptFileId" label={initial?.receipt ? "Beleg ersetzen" : "Beleg"} accept="application/pdf,image/jpeg,image/png,image/webp" category="RECEIPT" hint="PDF oder Bild der Eingangsrechnung. Sichtbar nur mit Finanzrecht." />
      </div>
      <DialogActions>
        <SubmitButton pendingLabel="Wird gespeichert …">{initial ? "Änderungen speichern" : "Ausgabe erfassen"}</SubmitButton>
      </DialogActions>
    </ActionForm>
  );
}

/** Dialog, der über die Adresse geöffnet wird (z. B. `?bearbeiten=…`). Schließen führt zur Liste zurück. */
export function QueryDialog({ closeHref, title, description, wide, children }: { closeHref: string; title: string; description?: ReactNode; wide?: boolean; children: ReactNode }) {
  const router = useRouter();
  return (
    <Dialog
      open
      title={title}
      description={description}
      wide={wide}
      onOpenChange={(open) => {
        if (!open) router.replace(closeHref, { scroll: false });
      }}
    >
      {children}
    </Dialog>
  );
}
