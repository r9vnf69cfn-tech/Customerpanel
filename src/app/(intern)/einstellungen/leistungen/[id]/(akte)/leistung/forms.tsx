"use client";

import { useId, useState, type ReactNode } from "react";
import { DialogActions } from "@/components/ui/dialog";
import { ActionForm, CheckField, Field, SelectField, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { COST_KIND, DOMAIN, PRICING_MODEL } from "@/lib/labels";
import { saveDeliverableAction, updateServiceAction } from "../../../actions";
import {
  COST_KIND_HINT,
  COST_KINDS,
  DELIVERABLE_KIND_LABEL,
  DELIVERABLE_KINDS,
  DOMAINS,
  MEDIA_PAYER_LABEL,
  MEDIA_PAYERS,
  PRICING,
  UNIT_SUGGESTIONS,
  type BillingKey,
  type CostKindKey,
  type PricingKey,
} from "../../../shared";

export interface MasterValues {
  serviceId: string;
  version: number;
  name: string;
  domain: string;
  description: string;
  exclusions: string;
  unit: string;
  pricingModel: PricingKey;
  billing: BillingKey;
  costKind: CostKindKey;
  mediaPayer: string | null;
  taxRate: string;
  defaultQuantity: string;
  minQuantity: string;
  includedRevisions: number;
  optionalByDefault: boolean;
  variantGroup: string;
  variantLabel: string;
  templateId: string;
}

export interface CostingValues {
  plannedHours: string;
  internalCostRate: string;
  expectedExternalCost: string;
}

function Group({ title, hint, children }: { title: ReactNode; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="grid gap-x-10 gap-y-3 border-t border-line py-6 first:border-t-0 first:pt-0 lg:grid-cols-[13rem_minmax(0,1fr)]">
      <div className="min-w-0">
        <h2 className="text-md">{title}</h2>
        {hint && <p className="mt-0.5 text-sm text-ink-mute">{hint}</p>}
      </div>
      <div className="grid min-w-0 max-w-2xl content-start gap-4 sm:grid-cols-2">{children}</div>
    </div>
  );
}

/**
 * Stammdaten einer Leistung. Ein Formular, ein Speichern: Die Änderung gilt für neue
 * Angebotspositionen; was schon angeboten, beauftragt oder berechnet ist, bleibt, wie es ist.
 */
export function MasterForm({
  values,
  costing,
  templates,
  variantGroups,
  calculation,
}: {
  values: MasterValues;
  /** null: Die Kalkulation ist für diese Person nicht sichtbar. */
  costing: CostingValues | null;
  templates: { id: string; name: string; archived: boolean }[];
  variantGroups: string[];
  /** Auf dem Server gerechnete Vorkalkulation zum gespeicherten Stand. */
  calculation?: ReactNode;
}) {
  const unitList = useId();
  const groupList = useId();
  const [pricing, setPricing] = useState<PricingKey>(values.pricingModel);
  const [costKind, setCostKind] = useState<CostKindKey>(values.costKind);

  return (
    <ActionForm action={updateServiceAction}>
      <input type="hidden" name="serviceId" value={values.serviceId} />
      <input type="hidden" name="version" value={values.version} />

      <div>
        <Group title="Im Angebot" hint="So steht die Leistung als Position im Angebot und später im Auftrag.">
          <Field label="Bezeichnung" name="name" defaultValue={values.name} required maxLength={120} className="sm:col-span-2" />
          <SelectField label="Bereich" name="domain" defaultValue={values.domain} required>
            {DOMAINS.map((d) => (
              <option key={d} value={d}>
                {DOMAIN[d]}
              </option>
            ))}
          </SelectField>
          <Field label="Enthaltene Korrekturrunden" name="includedRevisions" type="number" min={0} max={50} defaultValue={values.includedRevisions} required hint="Weitere Runden sind Mehraufwand." />
          <TextArea label="Leistungsumfang" name="description" defaultValue={values.description} rows={5} maxLength={4000} className="sm:col-span-2" hint="Erscheint als Beschreibung der Position." />
          <TextArea label="Ausschlüsse" name="exclusions" defaultValue={values.exclusions} rows={3} maxLength={2000} className="sm:col-span-2" hint="Erscheint im Angebot unter „Nicht enthalten“." />
        </Group>

        <Group title="Abrechnung" hint="Den Preis selbst ändern Sie unter „Preise“ – mit Datum und Vorschau.">
          <SelectField
            label="Abrechnungsart"
            name="pricingModel"
            value={pricing}
            onChange={(e) => setPricing(e.target.value as PricingKey)}
            hint={pricing === "TIERED" ? "Die Staffeln legen Sie unter „Preis ändern“ fest." : undefined}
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
            <SelectField label="Abrechnung" name="billing" defaultValue={values.billing} required>
              <option value="ONE_TIME">einmalig</option>
              <option value="MONTHLY">monatlich</option>
            </SelectField>
          )}
          <Field label="Einheit" name="unit" defaultValue={values.unit} list={unitList} maxLength={24} required />
          <datalist id={unitList}>
            {UNIT_SUGGESTIONS.map((u) => (
              <option key={u} value={u} />
            ))}
          </datalist>
          <Field label="Steuersatz in %" name="taxRate" defaultValue={values.taxRate} inputMode="decimal" required />
          <Field label="Übliche Menge" name="defaultQuantity" defaultValue={values.defaultQuantity} inputMode="decimal" required hint="Mit dieser Menge kommt die Position ins Angebot." />
          <Field label="Mindestmenge" name="minQuantity" defaultValue={values.minQuantity} inputMode="decimal" hint="Leer: keine Mindestmenge." />
          <SelectField label="Kostenart" name="costKind" value={costKind} onChange={(e) => setCostKind(e.target.value as CostKindKey)} hint={COST_KIND_HINT[costKind]} className={costKind === "MEDIA_BUDGET" ? "" : "sm:col-span-2"} required>
            {COST_KINDS.map((k) => (
              <option key={k} value={k}>
                {COST_KIND[k]}
              </option>
            ))}
          </SelectField>
          {costKind === "MEDIA_BUDGET" && (
            <SelectField label="Wer bezahlt das Werbebudget?" name="mediaPayer" defaultValue={values.mediaPayer ?? "CLIENT_DIRECT"} hint="Zahlt der Kunde direkt, erscheint es in keiner Agenturrechnung." required>
              {MEDIA_PAYERS.map((p) => (
                <option key={p} value={p}>
                  {MEDIA_PAYER_LABEL[p]}
                </option>
              ))}
            </SelectField>
          )}
        </Group>

        <Group title="Auswahl im Angebot" hint="Wie die Position dem Kunden vorgeschlagen wird.">
          <CheckField label="Als optionale Position einfügen" name="optionalByDefault" defaultChecked={values.optionalByDefault} hint="Der Kunde entscheidet im Angebot, ob er sie dazubucht." className="sm:col-span-2" />
          <Field label="Variantengruppe" name="variantGroup" defaultValue={values.variantGroup} list={groupList} maxLength={60} placeholder="zum Beispiel Wartung" hint="Leistungen derselben Gruppe sind Alternativen: Der Kunde wählt genau eine." />
          <datalist id={groupList}>
            {variantGroups.map((g) => (
              <option key={g} value={g} />
            ))}
          </datalist>
          <Field label="Name der Variante" name="variantLabel" defaultValue={values.variantLabel} maxLength={60} placeholder="zum Beispiel Basis" />
        </Group>

        <Group title="Arbeitsvorlage" hint="Was beim Auftragsstart aus dieser Leistung entsteht.">
          <SelectField label="Vorlage" name="templateId" defaultValue={values.templateId} className="sm:col-span-2" hint="Aus der Vorlage entstehen Briefing, Materialanforderungen, Aufgaben und Meilensteine. Laufende Aufträge behalten ihre Vorlagenversion.">
            <option value="">Keine Vorlage</option>
            {templates.map((t) => (
              <option key={t.id} value={t.id} disabled={t.archived && t.id !== values.templateId}>
                {t.name}
                {t.archived ? " (archiviert)" : ""}
              </option>
            ))}
          </SelectField>
        </Group>

        {costing && (
          <Group
            title={
              <span className="inline-flex items-center gap-1.5">
                <Icon name="lock" size={13} className="text-ink-mute" /> Interne Kalkulation
              </span>
            }
            hint="Nur intern. Erscheint weder im Angebot noch im Kundenportal."
          >
            <input type="hidden" name="withCosting" value="on" />
            <Field label="Zeitansatz in Stunden" name="plannedHours" defaultValue={costing.plannedHours} inputMode="decimal" placeholder="zum Beispiel 52" hint="Für die übliche Menge." />
            <Field label="Interner Kostensatz je Stunde in €" name="internalCostRate" defaultValue={costing.internalCostRate} inputMode="decimal" placeholder="0,00" />
            <Field label="Erwartete Fremdkosten in €" name="expectedExternalCost" defaultValue={costing.expectedExternalCost} inputMode="decimal" placeholder="0,00" hint="Zum Beispiel Lizenzen oder Zuarbeit." />
            {calculation && <div className="sm:col-span-2">{calculation}</div>}
          </Group>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-line-strong pt-4">
        <SubmitButton pendingLabel="Speichert …">Leistung speichern</SubmitButton>
        <p className="text-sm text-ink-mute">Gilt für neue Angebote. Bestehende Angebote, Aufträge und Belege behalten ihren Stand.</p>
      </div>
    </ActionForm>
  );
}

export interface DeliverableValues {
  key: string;
  title: string;
  kind: string;
  count?: number;
  perUnit?: boolean;
  unitTitles?: string[];
}

/** Dialoginhalt zum Anlegen oder Ändern eines Liefergegenstands. */
export function DeliverableForm({ serviceId, version, unit, item }: { serviceId: string; version: number; unit: string; item?: DeliverableValues }) {
  const [mode, setMode] = useState<"COUNT" | "PER_UNIT">(item?.perUnit ? "PER_UNIT" : "COUNT");
  return (
    <ActionForm action={saveDeliverableAction} className="grid gap-4 sm:grid-cols-2">
      <input type="hidden" name="serviceId" value={serviceId} />
      <input type="hidden" name="version" value={version} />
      {item && <input type="hidden" name="key" value={item.key} />}
      <Field label="Bezeichnung" name="title" defaultValue={item?.title ?? ""} required maxLength={120} className="sm:col-span-2" placeholder="zum Beispiel Unterseite" data-autofocus />
      <SelectField label="Art" name="kind" defaultValue={item?.kind ?? "OTHER"} className="sm:col-span-2" hint="Aus Unterseiten und Anzeigenmotiven entstehen im Auftrag eigene Arbeitsbereiche mit Entwurf und Freigabe." required>
        {DELIVERABLE_KINDS.map((k) => (
          <option key={k} value={k}>
            {DELIVERABLE_KIND_LABEL[k]}
          </option>
        ))}
      </SelectField>
      <fieldset className="sm:col-span-2">
        <legend className="mb-1.5 text-sm font-medium text-ink-soft">Wie viele entstehen im Auftrag?</legend>
        <div className="space-y-1.5">
          <label className="flex items-center gap-2.5 text-base text-ink">
            <input type="radio" className="check" name="mode" value="COUNT" checked={mode === "COUNT"} onChange={() => setMode("COUNT")} />
            Eine feste Anzahl
          </label>
          <label className="flex items-center gap-2.5 text-base text-ink">
            <input type="radio" className="check" name="mode" value="PER_UNIT" checked={mode === "PER_UNIT"} onChange={() => setMode("PER_UNIT")} />
            Je {unit} der Position eines
          </label>
        </div>
      </fieldset>
      {mode === "COUNT" && (
        <>
          <Field label="Anzahl" name="count" type="number" min={1} max={200} defaultValue={item?.count ?? 1} required />
          <TextArea
            label="Einzeltitel"
            name="unitTitles"
            defaultValue={(item?.unitTitles ?? []).join("\n")}
            rows={6}
            className="sm:col-span-2"
            hint="Ein Titel je Zeile, zum Beispiel Startseite, Leistungen, Kontakt. Fehlende Titel werden durchnummeriert."
          />
        </>
      )}
      <div className="sm:col-span-2">
        <DialogActions>
          <SubmitButton pendingLabel="Speichert …">{item ? "Liefergegenstand speichern" : "Liefergegenstand hinzufügen"}</SubmitButton>
        </DialogActions>
      </div>
    </ActionForm>
  );
}
