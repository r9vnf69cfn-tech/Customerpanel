"use client";

import { useRouter } from "next/navigation";
import { useId, useState } from "react";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionForm, Field, SelectField, SubmitButton } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { COST_KIND, DOMAIN, PRICING_MODEL } from "@/lib/labels";
import { createServiceAction } from "./actions";
import { COST_KIND_HINT, COST_KINDS, DOMAINS, MEDIA_PAYER_LABEL, MEDIA_PAYERS, PRICING, UNIT_BY_PRICING, UNIT_SUGGESTIONS, type CostKindKey, type PricingKey } from "./shared";

/** Dialog „Leistung anlegen“: das Nötigste für den Katalog; alles Weitere folgt in der Akte. */
export function CreateService({ today, variant = "primary" }: { today: string; variant?: "primary" | "secondary" }) {
  return (
    <Dialog
      trigger={
        <>
          <Icon name="plus" size={13} /> Leistung anlegen
        </>
      }
      triggerClassName={variant === "primary" ? "btn btn-primary" : "btn btn-secondary"}
      title="Leistung anlegen"
      description="Bezeichnung, Abrechnung und erster Listenpreis. Umfang, Liefergegenstände und Bedingungen ergänzen Sie danach in der Akte."
      wide
    >
      <CreateServiceForm today={today} />
    </Dialog>
  );
}

/** Eigener Baustein, damit jede Öffnung des Dialogs mit leeren Angaben beginnt. */
function CreateServiceForm({ today }: { today: string }) {
  const router = useRouter();
  const listId = useId();
  const [pricing, setPricing] = useState<PricingKey>("FIXED");
  const [costKind, setCostKind] = useState<CostKindKey>("FEE");
  const [unit, setUnit] = useState(UNIT_BY_PRICING.FIXED);
  const [unitEdited, setUnitEdited] = useState(false);

  return (
    <ActionForm
      action={createServiceAction}
      onSuccess={(result) => {
        const href = (result.data as { href?: string } | undefined)?.href;
        if (href) router.push(href);
      }}
      className="grid gap-4 sm:grid-cols-2"
    >
      <Field label="Bezeichnung" name="name" required maxLength={120} className="sm:col-span-2" data-autofocus placeholder="zum Beispiel Landingpage" hint="So erscheint die Leistung als Position im Angebot." />
      <SelectField label="Bereich" name="domain" defaultValue="WEBSITE" required>
        {DOMAINS.map((d) => (
          <option key={d} value={d}>
            {DOMAIN[d]}
          </option>
        ))}
      </SelectField>
      <SelectField label="Kostenart" name="costKind" value={costKind} onChange={(e) => setCostKind(e.target.value as CostKindKey)} hint={COST_KIND_HINT[costKind]} required>
        {COST_KINDS.map((k) => (
          <option key={k} value={k}>
            {COST_KIND[k]}
          </option>
        ))}
      </SelectField>
      {costKind === "MEDIA_BUDGET" && (
        <SelectField label="Wer bezahlt das Werbebudget?" name="mediaPayer" defaultValue="CLIENT_DIRECT" className="sm:col-span-2" hint="Zahlt der Kunde direkt, erscheint das Budget in keiner Agenturrechnung." required>
          {MEDIA_PAYERS.map((p) => (
            <option key={p} value={p}>
              {MEDIA_PAYER_LABEL[p]}
            </option>
          ))}
        </SelectField>
      )}
      <SelectField
        label="Abrechnungsart"
        name="pricingModel"
        value={pricing}
        onChange={(e) => {
          const next = e.target.value as PricingKey;
          setPricing(next);
          if (!unitEdited) setUnit(UNIT_BY_PRICING[next]);
        }}
        hint={pricing === "TIERED" ? "Staffeln legen Sie nach dem Anlegen unter „Preis ändern“ fest." : undefined}
        required
      >
        {PRICING.map((p) => (
          <option key={p} value={p}>
            {PRICING_MODEL[p]}
          </option>
        ))}
      </SelectField>
      {pricing === "MONTHLY" ? (
        <>
          <input type="hidden" name="billing" value="MONTHLY" />
          <SelectField label="Abrechnung" value="MONTHLY" disabled onChange={() => undefined}>
            <option value="MONTHLY">monatlich</option>
          </SelectField>
        </>
      ) : (
        <SelectField label="Abrechnung" name="billing" defaultValue="ONE_TIME" required>
          <option value="ONE_TIME">einmalig</option>
          <option value="MONTHLY">monatlich</option>
        </SelectField>
      )}
      <Field
        label="Einheit"
        name="unit"
        value={unit}
        onChange={(e) => {
          setUnit(e.target.value);
          setUnitEdited(true);
        }}
        list={listId}
        maxLength={24}
        required
      />
      <datalist id={listId}>
        {UNIT_SUGGESTIONS.map((u) => (
          <option key={u} value={u} />
        ))}
      </datalist>
      <Field label="Steuersatz in %" name="taxRate" defaultValue="19" inputMode="decimal" required />
      <Field label={`${pricing === "TIERED" ? "Grundpreis" : "Listenpreis"} netto je ${unit.trim() || "Einheit"} in €`} name="unitPrice" inputMode="decimal" placeholder="0,00" required />
      <Field label="Gültig ab" name="validFrom" type="date" defaultValue={today} min={today} required />
      <div className="sm:col-span-2">
        <DialogActions>
          <SubmitButton pendingLabel="Legt an …">Leistung anlegen</SubmitButton>
        </DialogActions>
      </div>
    </ActionForm>
  );
}
