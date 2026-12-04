"use client";

import { useMemo, useState } from "react";
import { DialogActions } from "@/components/ui/dialog";
import { ActionForm, Field, SubmitButton, TextArea } from "@/components/ui/form";
import { formatMoney, lineNet } from "@/lib/money";
import { isDirectMedia, normalizeSelection, quoteTotals, type CalcItem } from "@/lib/quote-calc";
import { acceptQuoteAction } from "./actions";

/**
 * Annahme intern festhalten (Telefon, E-Mail, Unterschrift): mit der Auswahl des Kunden, dem
 * Betrag, der daraus folgt, und dem Beleg. Der Server prüft Auswahl und Betrag erneut.
 */
export function AcceptForm({ versionId, items, defaultName, smallBusiness }: { versionId: string; items: CalcItem[]; defaultName: string; smallBusiness: boolean }) {
  const [chosen, setChosen] = useState<Set<string>>(() => new Set(items.filter((i) => i.selected && (i.isOptional || i.optionGroup)).map((i) => i.id)));
  const options = items.filter((i) => i.isOptional && !i.optionGroup);
  const groups = useMemo(() => {
    const map = new Map<string, CalcItem[]>();
    for (const item of items) if (item.optionGroup) map.set(item.optionGroup, [...(map.get(item.optionGroup) ?? []), item]);
    return [...map];
  }, [items]);

  const selection = normalizeSelection(items, [...chosen]);
  const picked = new Set(selection.selectedIds);
  const totals = quoteTotals(items.map((i) => ({ ...i, selected: picked.has(i.id) })));
  const amount = (item: CalcItem) => `${formatMoney(lineNet(item))}${item.billing === "MONTHLY" ? " je Monat" : ""}`;

  const toggle = (id: string, on: boolean) =>
    setChosen((current) => {
      const next = new Set(current);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  const pick = (group: CalcItem[], id: string | null) =>
    setChosen((current) => {
      const next = new Set(current);
      for (const item of group) next.delete(item.id);
      if (id) next.add(id);
      return next;
    });

  return (
    <ActionForm action={acceptQuoteAction} className="space-y-5">
      <input type="hidden" name="versionId" value={versionId} />
      {[...chosen].map((id) => (
        <input key={id} type="hidden" name="selected[]" value={id} />
      ))}
      <input type="hidden" name="shownGross" value={totals.oneTime.grossCents} />
      <input type="hidden" name="shownMonthly" value={totals.monthly.netCents} />

      {(options.length > 0 || groups.length > 0) && (
        <fieldset>
          <legend className="label mb-2">Auswahl des Kunden</legend>
          <div className="space-y-3">
            {groups.map(([name, group]) => {
              const optional = group.every((i) => i.isOptional);
              const current = group.find((i) => chosen.has(i.id))?.id ?? "";
              return (
                <div key={name} role="radiogroup" aria-label={`Variante ${name}`}>
                  <p className="mb-1 text-sm font-medium text-ink-soft">
                    Variante „{name}“ <span className="font-normal text-ink-mute">– {optional ? "optional, höchstens eine" : "genau eine"}</span>
                  </p>
                  <ul className="border-t border-line">
                    {group.map((item) => (
                      <li key={item.id} className="border-b border-line">
                        <label className="flex items-baseline gap-2.5 py-1.5 text-sm">
                          <input type="radio" className="check translate-y-0.5" name={`variante-${name}`} checked={current === item.id} onChange={() => pick(group, item.id)} />
                          <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{item.title}</span>
                          <span className="num flex-none text-ink-soft">{amount(item)}</span>
                        </label>
                      </li>
                    ))}
                    {optional && (
                      <li className="border-b border-line">
                        <label className="flex items-baseline gap-2.5 py-1.5 text-sm text-ink-soft">
                          <input type="radio" className="check translate-y-0.5" name={`variante-${name}`} checked={current === ""} onChange={() => pick(group, null)} />
                          Keine davon
                        </label>
                      </li>
                    )}
                  </ul>
                </div>
              );
            })}
            {options.length > 0 && (
              <div>
                {groups.length > 0 && <p className="mb-1 text-sm font-medium text-ink-soft">Optionale Positionen</p>}
                <ul className="border-t border-line">
                  {options.map((item) => (
                    <li key={item.id} className="border-b border-line">
                      <label className="flex items-baseline gap-2.5 py-1.5 text-sm">
                        <input type="checkbox" className="check translate-y-0.5" checked={chosen.has(item.id)} onChange={(event) => toggle(item.id, event.currentTarget.checked)} />
                        <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{item.title}</span>
                        <span className="num flex-none text-ink-soft">{amount(item)}</span>
                      </label>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </fieldset>
      )}

      <div>
        <p className="label mb-1">Bestätigter Betrag</p>
        {selection.error ? (
          <p className="text-sm font-medium text-amber">{selection.error.replace("Bitte wählen Sie", "Bitte wählen Sie für den Kunden")}</p>
        ) : (
          <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-6 gap-y-0.5 text-sm">
            <dt className="text-ink-soft">Einmalig netto</dt>
            <dd className="num text-right">{formatMoney(totals.oneTime.netCents)}</dd>
            {!smallBusiness && (
              <>
                <dt className="font-semibold text-ink">Einmalig brutto</dt>
                <dd className="num text-right font-semibold">{formatMoney(totals.oneTime.grossCents)}</dd>
              </>
            )}
            {items.some((i) => i.billing === "MONTHLY" && !isDirectMedia(i)) && (
              <>
                <dt className="text-ink-soft">Monatlich netto</dt>
                <dd className="num text-right">{formatMoney(totals.monthly.netCents)}</dd>
              </>
            )}
          </dl>
        )}
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Angenommen von" name="name" required defaultValue={defaultName} maxLength={120} data-autofocus hint="Die Person beim Kunden, die zugesagt hat." />
        <Field label="Beleg" name="method" required maxLength={200} placeholder="z. B. E-Mail vom 04.12.2026" hint="Wie die Zusage vorliegt: E-Mail, Telefonat, Unterschrift." />
        <TextArea label="Notiz" name="note" rows={2} maxLength={1000} className="sm:col-span-2" hint="Optional – steht intern bei der Annahme." />
      </div>
      <p className="text-sm text-ink-mute">Mit der Annahme entsteht der Auftrag mit Leistungen, Lieferplan und Zahlungsplan. Die Fassung und die Auswahl lassen sich danach nicht mehr ändern.</p>
      <DialogActions>
        <SubmitButton pendingLabel="Wird festgehalten …" disabled={!!selection.error}>
          Annahme dokumentieren
        </SubmitButton>
      </DialogActions>
    </ActionForm>
  );
}
