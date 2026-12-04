"use client";

import { useState } from "react";
import { DialogActions } from "@/components/ui/dialog";
import { ActionForm, Field, SelectField, SubmitButton, TextArea } from "@/components/ui/form";
import type { FormActionFn } from "@/lib/action-types";
import { formatMoney, formatPercent, lineNet, parseMoney, parsePercent, parseQuantity } from "@/lib/money";

export interface LineValues {
  title: string;
  description: string;
  quantity: string;
  unit: string;
  unitPrice: string;
  discount: string;
  taxRateBp: number;
  periodStart: string;
  periodEnd: string;
}

const UNITS = ["Pauschal", "Std.", "Tag", "Stück", "Monat", "Seite"];

/**
 * Felder einer freien Rechnungsposition. Der Nettobetrag wird beim Tippen mit derselben
 * Rundung berechnet wie auf dem Server; gespeichert wird erst mit der Schaltfläche.
 */
export function LineForm({
  action,
  hidden,
  initial,
  taxRates,
  submitLabel,
  allowNegative,
}: {
  action: FormActionFn;
  hidden: Record<string, string>;
  initial: LineValues;
  taxRates: number[];
  submitLabel: string;
  /** Rechnungskorrektur: negative Menge für eine Gutschrift. */
  allowNegative?: boolean;
}) {
  const [quantity, setQuantity] = useState(initial.quantity);
  const [unitPrice, setUnitPrice] = useState(initial.unitPrice);
  const [discount, setDiscount] = useState(initial.discount);
  const quantityMilli = parseQuantity(quantity);
  const unitPriceCents = parseMoney(unitPrice);
  const discountBp = discount.trim() === "" ? 0 : parsePercent(discount);
  const net = quantityMilli !== null && unitPriceCents !== null && discountBp !== null ? lineNet({ quantityMilli, unitPriceCents, discountBp }) : null;
  const rates = taxRates.includes(initial.taxRateBp) ? taxRates : [...taxRates, initial.taxRateBp];

  return (
    <ActionForm action={action} className="grid grid-cols-2 gap-x-4 gap-y-4 sm:grid-cols-6">
      {Object.entries(hidden).map(([name, value]) => (
        <input key={name} type="hidden" name={name} value={value} />
      ))}
      <Field label="Bezeichnung" name="title" defaultValue={initial.title} required maxLength={200} className="col-span-2 sm:col-span-6" data-autofocus />
      <TextArea label="Beschreibung" name="description" defaultValue={initial.description} rows={3} maxLength={4000} className="col-span-2 sm:col-span-6" hint="Erscheint unter der Bezeichnung auf der Rechnung." />
      <Field
        label="Menge"
        name="quantity"
        inputMode="decimal"
        autoComplete="off"
        value={quantity}
        onChange={(e) => setQuantity(e.target.value)}
        required
        className="sm:col-span-2"
        hint={allowNegative ? "Negative Menge für eine Gutschrift." : undefined}
      />
      <Field label="Einheit" name="unit" defaultValue={initial.unit} required maxLength={30} list="rechnung-einheiten" className="sm:col-span-2" />
      <datalist id="rechnung-einheiten">
        {UNITS.map((u) => (
          <option key={u} value={u} />
        ))}
      </datalist>
      <Field label="Einzelpreis netto" name="unitPrice" inputMode="decimal" autoComplete="off" value={unitPrice} onChange={(e) => setUnitPrice(e.target.value)} required className="sm:col-span-2" />
      <Field label="Rabatt in %" name="discount" inputMode="decimal" autoComplete="off" value={discount} onChange={(e) => setDiscount(e.target.value)} className="sm:col-span-2" />
      <SelectField label="Umsatzsteuer" name="taxRate" defaultValue={String(initial.taxRateBp)} className="sm:col-span-2">
        {rates.map((bp) => (
          <option key={bp} value={bp}>
            {formatPercent(bp)}
          </option>
        ))}
      </SelectField>
      <div className="col-span-2 min-w-0 self-end sm:col-span-2">
        <p className="mb-1 text-sm font-medium text-ink-soft">Netto</p>
        <p className="num flex h-[2.125rem] items-center justify-end border-b border-line-strong text-md font-semibold" aria-live="polite">
          {net === null ? "–" : formatMoney(net)}
        </p>
      </div>
      <Field label="Leistung von" name="periodStart" type="date" defaultValue={initial.periodStart} className="sm:col-span-3" />
      <Field label="Leistung bis" name="periodEnd" type="date" defaultValue={initial.periodEnd} className="sm:col-span-3" hint="Leer lassen, wenn kein eigener Zeitraum gilt." />
      <div className="col-span-2 sm:col-span-6">
        <DialogActions>
          <SubmitButton pendingLabel="Speichert …">{submitLabel}</SubmitButton>
        </DialogActions>
      </div>
    </ActionForm>
  );
}
