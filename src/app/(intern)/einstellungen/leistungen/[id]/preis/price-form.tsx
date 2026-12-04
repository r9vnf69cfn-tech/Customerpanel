"use client";

import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState, useTransition, type FormEvent, type ReactNode } from "react";
import { ActionForm, Spinner, SubmitButton } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { changePriceAction } from "../../actions";

export interface PriceFormValues {
  price: string;
  from: string;
  note: string;
  tiers: { quantity: string; price: string }[];
}

const serialize = (v: PriceFormValues) => JSON.stringify([v.price.trim(), v.from, v.note.trim(), v.tiers.filter((t) => t.quantity.trim() || t.price.trim()).map((t) => [t.quantity.trim(), t.price.trim()])]);

/**
 * Erster Schritt der Preisänderung: Preis, Datum und Staffeln eingeben und die Auswirkung
 * prüfen. Die Angaben stehen in der Adresse; die Vorschau darunter (`children`) entsteht auf
 * dem Server. Werden die Angaben danach geändert, ist die Vorschau gesperrt, bis sie neu
 * geprüft wurde – festgelegt wird immer genau das, was die Vorschau zeigt.
 */
export function PriceForm({
  path,
  unit,
  showTiers,
  minDate,
  initial,
  errors,
  previewKey,
  children,
}: {
  path: string;
  unit: string;
  showTiers: boolean;
  minDate: string;
  initial: PriceFormValues;
  errors: { preis?: string; ab?: string; staffel?: string };
  /** Ändert sich, sobald der Server eine neue Vorschau geliefert hat. */
  previewKey: string | null;
  children?: ReactNode;
}) {
  const router = useRouter();
  const ids = useId();
  const [pending, startTransition] = useTransition();
  const [values, setValues] = useState<PriceFormValues>(initial);
  const [rowIds, setRowIds] = useState<number[]>(() => initial.tiers.map((_, i) => i));
  const nextRowId = useRef(initial.tiers.length);
  const submitted = useRef(false);
  const previewRef = useRef<HTMLDivElement>(null);

  const dirty = serialize(values) !== serialize(initial);
  const hasPreview = previewKey !== null;

  // Nach „Auswirkung prüfen“ zur Vorschau führen – auch für Tastatur und Bildschirmleser.
  useEffect(() => {
    if (!submitted.current || !previewKey || !previewRef.current) return;
    submitted.current = false;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    previewRef.current.focus({ preventScroll: true });
    previewRef.current.scrollIntoView({ block: "start", behavior: reduced ? "auto" : "smooth" });
  }, [previewKey]);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;
    const qs = new URLSearchParams();
    qs.set("pruefen", "1");
    if (values.price.trim()) qs.set("preis", values.price.trim());
    if (values.from) qs.set("ab", values.from);
    if (values.note.trim()) qs.set("vermerk", values.note.trim());
    for (const tier of values.tiers) {
      if (!tier.quantity.trim() && !tier.price.trim()) continue;
      qs.append("menge", tier.quantity.trim());
      qs.append("staffelpreis", tier.price.trim());
    }
    submitted.current = true;
    startTransition(() => router.push(`${path}?${qs.toString()}`, { scroll: false }));
  };

  const setTier = (index: number, patch: Partial<PriceFormValues["tiers"][number]>) => setValues((v) => ({ ...v, tiers: v.tiers.map((t, i) => (i === index ? { ...t, ...patch } : t)) }));
  const addTier = () => {
    setValues((v) => ({ ...v, tiers: [...v.tiers, { quantity: "", price: "" }] }));
    setRowIds((r) => [...r, nextRowId.current++]);
  };
  const removeTier = (index: number) => {
    setValues((v) => ({ ...v, tiers: v.tiers.filter((_, i) => i !== index) }));
    setRowIds((r) => r.filter((_, i) => i !== index));
  };

  const label = "mb-1 flex items-baseline gap-1 text-sm font-medium text-ink-soft";
  const error = (id: string, message?: string) =>
    message ? (
      <p id={id} className="mt-1 text-xs font-medium text-red">
        {message}
      </p>
    ) : null;

  return (
    <>
      <form onSubmit={submit} noValidate aria-busy={pending} aria-label="Neuen Preis eingeben">
        <div className="grid gap-4 sm:grid-cols-[minmax(0,15rem)_11rem_minmax(0,1fr)]">
          <div className="min-w-0">
            <label htmlFor={`${ids}-preis`} className={label}>
              {showTiers ? "Grundpreis" : "Neuer Listenpreis"} netto je {unit} in €
            </label>
            <input
              id={`${ids}-preis`}
              className="input input-lg num"
              inputMode="decimal"
              autoComplete="off"
              placeholder="0,00"
              value={values.price}
              onChange={(e) => setValues((v) => ({ ...v, price: e.target.value }))}
              aria-invalid={errors.preis ? true : undefined}
              aria-describedby={errors.preis ? `${ids}-preis-error` : undefined}
              data-autofocus
            />
            {error(`${ids}-preis-error`, errors.preis)}
          </div>
          <div className="min-w-0">
            <label htmlFor={`${ids}-ab`} className={label}>
              Gültig ab
            </label>
            <input
              id={`${ids}-ab`}
              type="date"
              className="input input-lg num"
              min={minDate}
              value={values.from}
              onChange={(e) => setValues((v) => ({ ...v, from: e.target.value }))}
              aria-invalid={errors.ab ? true : undefined}
              aria-describedby={errors.ab ? `${ids}-ab-error` : undefined}
            />
            {error(`${ids}-ab-error`, errors.ab)}
          </div>
          <div className="min-w-0">
            <label htmlFor={`${ids}-vermerk`} className={label}>
              Vermerk <span className="font-normal text-ink-mute">(freiwillig)</span>
            </label>
            <input id={`${ids}-vermerk`} className="input input-lg" maxLength={200} placeholder="zum Beispiel Preisliste 2027" value={values.note} onChange={(e) => setValues((v) => ({ ...v, note: e.target.value }))} />
          </div>
        </div>

        {showTiers && (
          <fieldset className="mt-5">
            <legend className={label}>Staffeln</legend>
            <p className="mb-2 max-w-2xl text-xs text-ink-mute">Ab der angegebenen Menge gilt der Staffelpreis je {unit}. Darunter gilt der Grundpreis.</p>
            {values.tiers.length > 0 && (
              <ul className="space-y-2">
                {values.tiers.map((tier, index) => (
                  <li key={rowIds[index]} className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="text-sm text-ink-soft">ab</span>
                    <input className="input num w-20" inputMode="decimal" autoComplete="off" aria-label={`Staffel ${index + 1}: ab Menge`} placeholder="4" value={tier.quantity} onChange={(e) => setTier(index, { quantity: e.target.value })} />
                    <span className="text-sm text-ink-soft">{unit} je</span>
                    <input className="input num w-28" inputMode="decimal" autoComplete="off" aria-label={`Staffel ${index + 1}: Preis in Euro`} placeholder="0,00" value={tier.price} onChange={(e) => setTier(index, { price: e.target.value })} />
                    <span className="text-sm text-ink-soft">€</span>
                    <button type="button" className="btn btn-quiet btn-icon" onClick={() => removeTier(index)} aria-label={`Staffel ${index + 1} entfernen`}>
                      <Icon name="close" size={14} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {error(`${ids}-staffel-error`, errors.staffel)}
            <button type="button" className="btn btn-quiet btn-sm -ml-2 mt-2" onClick={addTier}>
              <Icon name="plus" size={12} /> Staffel hinzufügen
            </button>
          </fieldset>
        )}

        <div className="mt-5 flex flex-wrap items-center gap-x-4 gap-y-2">
          <button type="submit" className={hasPreview && !dirty ? "btn btn-secondary" : "btn btn-primary"} disabled={pending} aria-disabled={pending || undefined}>
            {pending && <Spinner />}
            <span>{pending ? "Prüft …" : hasPreview ? "Auswirkung neu prüfen" : "Auswirkung prüfen"}</span>
          </button>
          {!hasPreview && <p className="text-sm text-ink-mute">Es wird noch nichts gespeichert.</p>}
        </div>
      </form>

      {hasPreview && dirty && (
        <p className="notice notice-warn mt-6" role="status">
          <Icon name="alert" className="mt-0.5 flex-none" />
          <span>Sie haben die Angaben geändert. Prüfen Sie die Auswirkung neu, bevor Sie den Preis festlegen.</span>
        </p>
      )}
      {children && (
        <div ref={previewRef} tabIndex={-1} inert={dirty || pending} className={`scroll-mt-20 outline-none transition-opacity ${dirty || pending ? "opacity-40" : ""}`}>
          {children}
        </div>
      )}
    </>
  );
}

/** Zweiter Schritt: genau den geprüften Preis festlegen. */
export function ConfirmPrice({ serviceId, values, label }: { serviceId: string; values: PriceFormValues; label: string }) {
  const router = useRouter();
  return (
    <ActionForm
      action={changePriceAction}
      onSuccess={(result) => {
        const href = (result.data as { href?: string } | undefined)?.href;
        if (href) router.push(href);
      }}
    >
      <input type="hidden" name="serviceId" value={serviceId} />
      <input type="hidden" name="unitPrice" value={values.price} />
      <input type="hidden" name="validFrom" value={values.from} />
      <input type="hidden" name="note" value={values.note} />
      {values.tiers.map((tier, index) => (
        <span key={index}>
          <input type="hidden" name="tierQuantity[]" value={tier.quantity} />
          <input type="hidden" name="tierPrice[]" value={tier.price} />
        </span>
      ))}
      <SubmitButton className="btn btn-primary btn-lg" pendingLabel="Legt fest …">
        {label}
      </SubmitButton>
    </ActionForm>
  );
}
