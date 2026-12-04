"use client";

import { useState } from "react";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionForm, Field, SelectField, SubmitButton, TextArea } from "@/components/ui/form";
import { formatMoney, formatMoneyPlain, parseMoney } from "@/lib/money";
import { proposePriceAction } from "./actions";

interface PeriodInfo {
  start: string;
  label: string;
  priceCents: number;
  invoiced: boolean;
  invoiceNumbers: string[];
}

/**
 * Preisänderung vorschlagen – mit Vorschau: alter und neuer Preis, ab welchem Monat, und was
 * unverändert bleibt (frühere Monate, bereits Abgerechnetes, ausgestellte Belege).
 */
export function PriceChangeDialog({ contractId, months, periods, disabled }: { contractId: string; months: { value: string; label: string; priceCents: number }[]; periods: PeriodInfo[]; disabled?: boolean }) {
  const [effective, setEffective] = useState(months[0]?.value ?? "");
  const [price, setPrice] = useState("");
  const month = months.find((m) => m.value === effective) ?? months[0];
  const newCents = parseMoney(price);
  const unchanged = periods.filter((p) => p.start < effective || p.invoiced);
  const adjusted = periods.filter((p) => p.start >= effective && !p.invoiced);
  const invoices = [...new Set(unchanged.flatMap((p) => p.invoiceNumbers))];
  return (
    <Dialog trigger="Preisänderung vorschlagen" triggerClassName="btn btn-secondary btn-sm" title="Preisänderung vorschlagen" description="Der neue Preis gilt frühestens ab dem nächsten vereinbarten Monat – und erst, wenn die Bestätigung des Kunden dokumentiert ist." wide disabled={disabled}>
      <ActionForm action={proposePriceAction} className="space-y-4">
        <input type="hidden" name="contractId" value={contractId} />
        <div className="grid gap-x-4 gap-y-3 sm:grid-cols-2">
          <Field label="Neuer Preis je Monat (netto)" name="newPrice" required inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)} placeholder={month ? formatMoneyPlain(month.priceCents) : undefined} data-autofocus />
          <SelectField label="Gilt ab" name="effectiveFrom" required value={effective} onChange={(e) => setEffective(e.target.value)}>
            {months.map((m) => (
              <option key={m.value} value={m.value}>
                {m.label}
              </option>
            ))}
          </SelectField>
        </div>
        <TextArea label="Anlass" name="reason" required rows={2} maxLength={500} placeholder="z. B. erweiterter Umfang ab Januar, mit dem Kunden besprochen am …" />
        {month && (
          <div className="rounded-sm border border-line bg-sheet px-3 py-2.5 text-sm" aria-live="polite">
            <p className="label mb-1.5">Vorschau</p>
            <p>
              Bisher <span className="num font-medium">{formatMoney(month.priceCents)}</span>
              {newCents !== null && newCents !== month.priceCents ? (
                <>
                  {" "}
                  → neu <span className="num font-semibold">{formatMoney(newCents)}</span> je Monat ab {month.label}
                  <span className="num text-ink-mute">
                    {" "}
                    ({newCents > month.priceCents ? "+" : "−"}
                    {formatMoney(Math.abs(newCents - month.priceCents))})
                  </span>
                </>
              ) : (
                <span className="text-ink-mute"> je Monat – bitte den neuen Preis eingeben.</span>
              )}
            </p>
            <ul className="mt-2 space-y-1 text-ink-soft">
              <li>
                <span className="font-medium text-ink">Unverändert:</span>{" "}
                {unchanged.length ? `${unchanged[0].label}${unchanged.length > 1 ? ` bis ${unchanged[unchanged.length - 1].label}` : ""} (${unchanged.length} ${unchanged.length === 1 ? "Monat" : "Monate"})` : "keine früheren Monate"}
                {invoices.length ? ` und die ausgestellten Belege ${invoices.join(", ")}` : ""}.
              </li>
              <li>
                <span className="font-medium text-ink">Neuer Preis:</span> {adjusted.length ? `${adjusted.map((p) => p.label).join(", ")} (bereits angelegt, noch nicht abgerechnet) und alle Monate danach` : `alle Monate ab ${month.label}`}.
              </li>
              <li>
                <span className="font-medium text-ink">Andere Kunden und Verträge</span> sind nicht betroffen.
              </li>
            </ul>
          </div>
        )}
        <DialogActions>
          <SubmitButton pendingLabel="Wird gespeichert …">Preisänderung vorschlagen</SubmitButton>
        </DialogActions>
      </ActionForm>
    </Dialog>
  );
}
