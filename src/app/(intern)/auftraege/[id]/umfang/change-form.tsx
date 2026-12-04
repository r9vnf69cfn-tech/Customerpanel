"use client";

import Link from "next/link";
import { useState } from "react";
import { ActionForm, Field, SelectField, SubmitButton, TextArea } from "@/components/ui/form";
import type { FormActionFn } from "@/lib/action-types";
import { formatMoney, formatMoneyPlain, formatQuantity, lineNet, parseMoney, parseQuantity } from "@/lib/money";

export interface ServiceOption {
  id: string;
  name: string;
  domain: string;
  unit: string;
  /** Preis für diesen Kunden zum heutigen Tag; null, wenn keiner gilt. */
  unitPriceCents: number | null;
  priceNote: string | null;
  plannedMinutes: number | null;
  deliverableKind: string;
}

export interface ChangeFormValues {
  title: string;
  customerWish: string;
  agreedScope: string;
  addition: string;
  serviceId: string;
  domain: string;
  quantityMilli: number;
  unit: string;
  unitPriceCents: number;
  extraHours: string;
  scheduleImpactDays: number;
  deliverableTitles: string[];
  deliverableKind: string;
}

const DOMAINS: [string, string][] = [
  ["WEBSITE", "Website"],
  ["GOOGLE_ADS", "Google Ads"],
  ["META_ADS", "Meta Ads"],
  ["CARE", "Wartung und Support"],
  ["CONSULTING", "Beratung"],
  ["OTHER", "Sonstiges"],
];

/**
 * Formular eines Nachtrags. Links steht, was bisher vereinbart ist, rechts, was hinzukommt –
 * darunter Aufwand, Preis und Terminfolge. Die Wahl einer Katalogleistung übernimmt Einheit,
 * Preis des Kunden und Bereich; alles bleibt änderbar.
 */
export function ChangeForm({
  action,
  hidden,
  values,
  services,
  scopeByDomain,
  taxRatePercent,
  cancelHref,
  submitLabel,
  sourceLabel,
}: {
  action: FormActionFn;
  hidden: Record<string, string | number>;
  values: ChangeFormValues;
  services: ServiceOption[];
  /** Vereinbarter Umfang je Bereich – als Vorschlag für die linke Spalte. */
  scopeByDomain: Record<string, string>;
  taxRatePercent: number;
  cancelHref: string;
  submitLabel: string;
  sourceLabel?: string | null;
}) {
  const [serviceId, setServiceId] = useState(values.serviceId);
  const [domain, setDomain] = useState(values.domain);
  const [unit, setUnit] = useState(values.unit);
  const [quantity, setQuantity] = useState(formatQuantity(values.quantityMilli));
  const [price, setPrice] = useState(formatMoneyPlain(values.unitPriceCents));
  const [hours, setHours] = useState(values.extraHours);
  const [kind, setKind] = useState(values.deliverableKind);
  const [scope, setScope] = useState(values.agreedScope);
  const [scopeTouched, setScopeTouched] = useState(values.agreedScope !== (scopeByDomain[values.domain] ?? ""));

  const pickService = (id: string) => {
    setServiceId(id);
    const service = services.find((s) => s.id === id);
    if (!service) return;
    setUnit(service.unit);
    if (service.unitPriceCents !== null) setPrice(formatMoneyPlain(service.unitPriceCents));
    if (service.plannedMinutes && !hours) setHours(formatQuantity(Math.round((service.plannedMinutes * 1000) / 60)));
    setKind(service.deliverableKind);
    pickDomain(service.domain);
  };
  const pickDomain = (next: string) => {
    setDomain(next);
    if (!scopeTouched) setScope(scopeByDomain[next] ?? "");
  };

  const quantityMilli = parseQuantity(quantity);
  const priceCents = parseMoney(price);
  const net = quantityMilli !== null && quantityMilli > 0 && priceCents !== null && priceCents >= 0 ? lineNet({ quantityMilli, unitPriceCents: priceCents, discountBp: 0 }) : null;
  const gross = net === null ? null : net + Math.round((net * taxRatePercent) / 100);
  const picked = services.find((s) => s.id === serviceId);

  return (
    <ActionForm action={action} closeOnSuccess={false} className="space-y-6">
      {Object.entries(hidden).map(([name, value]) => (
        <input key={name} type="hidden" name={name} value={value} />
      ))}
      <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_14rem]">
        <Field label="Titel des Nachtrags" name="title" defaultValue={values.title} required maxLength={160} data-autofocus hint={sourceLabel ? `Aus: ${sourceLabel}` : "So erscheint er im Auftrag und auf der Rechnung."} />
        <SelectField label="Bereich" name="domain" value={domain} onChange={(e) => pickDomain(e.target.value)}>
          {DOMAINS.map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </SelectField>
      </div>
      <TextArea label="Wunsch des Kunden" name="customerWish" defaultValue={values.customerWish} rows={2} maxLength={4000} hint="Möglichst in den Worten des Kunden." />

      <div className="grid gap-px overflow-hidden rounded-md border border-line bg-line md:grid-cols-2">
        <div className="bg-sheet p-4">
          <TextArea
            label="Bisher vereinbart"
            name="agreedScope"
            value={scope}
            onChange={(e) => {
              setScope(e.target.value);
              setScopeTouched(true);
            }}
            rows={5}
            maxLength={4000}
            hint="Vorschlag aus dem Auftrag. Der Kunde sieht diesen Text neben der Ergänzung."
          />
        </div>
        <div className="bg-sheet p-4">
          <TextArea label="Gewünschte Ergänzung" name="addition" defaultValue={values.addition} rows={5} maxLength={4000} hint="Was genau zusätzlich geleistet wird – und was nicht." />
        </div>
      </div>

      <fieldset className="grid gap-4 sm:grid-cols-2 lg:grid-cols-[minmax(0,1.6fr)_6rem_7rem_8rem]">
        <legend className="label mb-2">Preis</legend>
        <SelectField label="Leistung aus dem Katalog" name="serviceId" value={serviceId} onChange={(e) => pickService(e.target.value)} hint={picked?.priceNote ?? "Ohne Auswahl gilt der eingetragene Preis."} className="sm:col-span-2 lg:col-span-1">
          <option value="">Freie Position</option>
          {services.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
              {s.unitPriceCents !== null ? ` · ${formatMoney(s.unitPriceCents)}` : ""}
            </option>
          ))}
        </SelectField>
        <Field label="Menge" name="quantity" value={quantity} onChange={(e) => setQuantity(e.target.value)} required inputMode="decimal" className="[&_input]:text-right" />
        <Field label="Einheit" name="unit" value={unit} onChange={(e) => setUnit(e.target.value)} required maxLength={40} />
        <Field label="Einzelpreis netto in €" name="unitPrice" value={price} onChange={(e) => setPrice(e.target.value)} required inputMode="decimal" className="[&_input]:text-right" />
        <p className="num text-right text-base sm:col-span-2 lg:col-span-4" aria-live="polite">
          {net === null ? (
            <span className="text-ink-mute">Menge und Preis ergeben den Nachtragswert.</span>
          ) : (
            <>
              <span className="text-ink-mute">Nachtragswert </span>
              <span className="font-semibold text-ink">{formatMoney(net)} netto</span>
              <span className="text-ink-mute"> · {formatMoney(gross)} brutto</span>
            </>
          )}
        </p>
      </fieldset>

      <fieldset className="grid gap-4 sm:grid-cols-2">
        <legend className="label mb-2">Aufwand und Termin</legend>
        <Field label="Mehraufwand in Stunden" name="extraHours" value={hours} onChange={(e) => setHours(e.target.value)} inputMode="decimal" placeholder="z. B. 5 oder 4:30" hint="Fließt in die Auslastung ein, sobald der Nachtrag bestätigt ist." />
        <Field label="Terminverschiebung in Werktagen" name="scheduleImpactDays" type="number" min={0} max={250} defaultValue={values.scheduleImpactDays} required hint="0, wenn der Zieltermin hält. Offene Meilensteine der Leistung rücken entsprechend." />
      </fieldset>

      <fieldset className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_14rem]">
        <legend className="label mb-2">Was zusätzlich geliefert wird</legend>
        <TextArea label="Liefergegenstände" name="deliverableTitles" defaultValue={values.deliverableTitles.join("\n")} rows={3} hint="Eine Zeile je Ergebnis, zum Beispiel „Karriere“. Jedes wird einzeln freigegeben." />
        <SelectField label="Art" name="deliverableKind" value={kind} onChange={(e) => setKind(e.target.value)} hint="Unterseiten erscheinen im Seitenplan der Website.">
          <option value="PAGE">Unterseite</option>
          <option value="CREATIVE">Anzeigenmotiv</option>
          <option value="OTHER">Sonstiges Ergebnis</option>
        </SelectField>
      </fieldset>

      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line pt-4">
        <Link href={cancelHref} className="btn btn-quiet" scroll={false}>
          Abbrechen
        </Link>
        <SubmitButton pendingLabel="Speichert …">{submitLabel}</SubmitButton>
      </div>
    </ActionForm>
  );
}
