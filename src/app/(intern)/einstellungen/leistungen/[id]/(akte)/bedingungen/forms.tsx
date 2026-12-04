"use client";

import { useRef, useState } from "react";
import { ActionForm, CheckField, Field, SelectField, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { formatMoney, parsePercent, splitByShares } from "@/lib/money";
import { saveContractDefaultsAction, savePaymentPlanAction } from "../../../actions";
import { PLAN_TRIGGER_LABEL, PLAN_TRIGGERS } from "../../../shared";

type Trigger = (typeof PLAN_TRIGGERS)[number];

export interface PlanRow {
  label: string;
  percent: string;
  trigger: Trigger;
  milestoneKey: string;
  offsetDays: string;
}

const percentText = new Intl.NumberFormat("de-DE", { maximumFractionDigits: 2 });
const COLS = "md:grid-cols-[minmax(0,1fr)_5rem_15rem_6.5rem_2rem]";

/**
 * Zahlungsplan einer einmalig abgerechneten Leistung. Die Anteile müssen zusammen 100 % ergeben;
 * daneben steht, was das beim heutigen Listenpreis in Euro bedeutet.
 */
export function PaymentPlanEditor({
  serviceId,
  version,
  initial,
  milestones,
  listPriceCents,
}: {
  serviceId: string;
  version: number;
  initial: PlanRow[];
  milestones: { key: string; title: string }[];
  /** Heutiger Listenpreis für die übliche Menge – nur als Rechenbeispiel. */
  listPriceCents: number | null;
}) {
  const [rows, setRows] = useState<(PlanRow & { id: number })[]>(() => initial.map((r, i) => ({ ...r, id: i })));
  const nextId = useRef(initial.length);
  const add = (row: PlanRow) => setRows((list) => [...list, { ...row, id: nextId.current++ }]);
  const patch = (id: number, change: Partial<PlanRow>) => setRows((list) => list.map((r) => (r.id === id ? { ...r, ...change } : r)));
  const remove = (id: number) => setRows((list) => list.filter((r) => r.id !== id));

  const shares = rows.map((r) => parsePercent(r.percent));
  const complete = shares.every((s): s is number => s !== null && s > 0);
  const total = shares.reduce<number>((sum, s) => sum + (s ?? 0), 0);
  const balanced = complete && total === 10000;
  const amounts = balanced && listPriceCents !== null ? splitByShares(listPriceCents, shares as number[]) : null;

  return (
    <ActionForm action={savePaymentPlanAction}>
      <input type="hidden" name="serviceId" value={serviceId} />
      <input type="hidden" name="version" value={version} />

      {rows.length === 0 ? (
        <div className="rounded-md border border-dashed border-line-strong px-5 py-5">
          <p className="font-medium text-ink">Kein Zahlungsplan festgelegt.</p>
          <p className="mt-0.5 max-w-xl text-sm text-ink-mute">Neue Angebote mit dieser Leistung sehen dann eine Rechnung bei Abschluss vor. Im einzelnen Angebot lässt sich das jederzeit anpassen.</p>
          <div className="mt-3 flex flex-wrap gap-2">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => {
                add({ label: "Anzahlung 30 %", percent: "30", trigger: "ORDER_START", milestoneKey: "", offsetDays: "" });
                add({ label: "Schlussrechnung 70 %", percent: "70", trigger: "COMPLETION", milestoneKey: "", offsetDays: "" });
              }}
            >
              Anzahlung und Schlussrechnung vorschlagen
            </button>
            <button type="button" className="btn btn-quiet" onClick={() => add({ label: "", percent: "", trigger: "ORDER_START", milestoneKey: "", offsetDays: "" })}>
              <Icon name="plus" size={13} /> Eigenen Schritt anlegen
            </button>
          </div>
        </div>
      ) : (
        <>
          <div className={`hidden gap-x-3 border-b border-line-strong pb-1.5 md:grid ${COLS}`}>
            <span className="label">Bezeichnung</span>
            <span className="label">Anteil in %</span>
            <span className="label">Fällig</span>
            <span className="label text-right">Beispiel</span>
          </div>
          <ul className="border-t border-line-strong md:border-t-0">
            {rows.map((row, index) => (
              <li key={row.id} className={`grid grid-cols-[minmax(0,1fr)_5rem] gap-x-3 gap-y-2 border-b border-line py-2.5 md:items-start ${COLS}`}>
                <input className="input" name="label[]" aria-label={`Schritt ${index + 1}: Bezeichnung auf der Rechnung`} placeholder="zum Beispiel Anzahlung 30 %" maxLength={120} value={row.label} onChange={(e) => patch(row.id, { label: e.target.value })} />
                <input className="input num" name="percent[]" aria-label={`Schritt ${index + 1}: Anteil in Prozent`} inputMode="decimal" placeholder="30" value={row.percent} onChange={(e) => patch(row.id, { percent: e.target.value })} />
                <div className="col-span-2 grid min-w-0 gap-2 md:col-span-1">
                  <select className="input" name="trigger[]" aria-label={`Schritt ${index + 1}: fällig`} value={row.trigger} onChange={(e) => patch(row.id, { trigger: e.target.value as Trigger })}>
                    {PLAN_TRIGGERS.map((t) => (
                      <option key={t} value={t} disabled={t === "MILESTONE" && milestones.length === 0}>
                        {PLAN_TRIGGER_LABEL[t]}
                      </option>
                    ))}
                  </select>
                  {/* Jede Zeile sendet alle fünf Angaben, damit die Listen auf dem Server zusammenpassen. */}
                  {row.trigger === "MILESTONE" ? (
                    <>
                      <select className="input" name="milestoneKey[]" aria-label={`Schritt ${index + 1}: Meilenstein`} value={row.milestoneKey} onChange={(e) => patch(row.id, { milestoneKey: e.target.value })}>
                        <option value="">Meilenstein wählen</option>
                        {milestones.map((m) => (
                          <option key={m.key} value={m.key}>
                            {m.title}
                          </option>
                        ))}
                      </select>
                      <input type="hidden" name="offsetDays[]" value="" />
                    </>
                  ) : row.trigger === "DATE" ? (
                    <>
                      <input type="hidden" name="milestoneKey[]" value="" />
                      <label className="flex items-center gap-2">
                        <input className="input num w-20" name="offsetDays[]" aria-label={`Schritt ${index + 1}: Tage nach Auftragsstart`} inputMode="numeric" placeholder="30" value={row.offsetDays} onChange={(e) => patch(row.id, { offsetDays: e.target.value })} />
                        <span className="text-sm text-ink-mute">Tage nach dem Start</span>
                      </label>
                    </>
                  ) : (
                    <>
                      <input type="hidden" name="milestoneKey[]" value="" />
                      <input type="hidden" name="offsetDays[]" value="" />
                    </>
                  )}
                </div>
                <p className="num self-center text-sm text-ink-soft md:self-start md:text-right md:leading-[2.125rem]">
                  <span className="mr-1.5 text-ink-mute md:hidden">Beispiel:</span>
                  {amounts ? formatMoney(amounts[index]) : <span className="text-ink-faint">–</span>}
                </p>
                <button type="button" className="btn btn-quiet btn-icon justify-self-end" onClick={() => remove(row.id)} aria-label={`Schritt ${index + 1} entfernen`}>
                  <Icon name="close" size={14} />
                </button>
              </li>
            ))}
          </ul>
          <div className="mt-2 flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
            <button type="button" className="btn btn-quiet btn-sm -ml-2" onClick={() => add({ label: "", percent: "", trigger: "COMPLETION", milestoneKey: "", offsetDays: "" })}>
              <Icon name="plus" size={12} /> Schritt hinzufügen
            </button>
            <p className={`state ${balanced ? "state-ok" : "state-warn"}`} role="status">
              {balanced ? "Die Anteile ergeben 100 %." : complete ? `Die Anteile ergeben ${percentText.format(total / 100)} % statt 100 %.` : "Jeder Schritt braucht einen Anteil über 0 %."}
            </p>
          </div>
          {listPriceCents !== null && <p className="mt-1 text-xs text-ink-mute">Beispiel: gerechnet mit dem heutigen Listenpreis von {formatMoney(listPriceCents)}.</p>}
        </>
      )}

      <div className="mt-5 flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-line-strong pt-4">
        <SubmitButton pendingLabel="Speichert …">Zahlungsplan speichern</SubmitButton>
        <p className="text-sm text-ink-mute">Gilt für neue Angebote. Bestehende Angebote und Aufträge behalten ihren Zahlungsplan.</p>
      </div>
    </ActionForm>
  );
}

export interface ContractValues {
  serviceId: string;
  version: number;
  defaultTermMonths: string;
  minTermMonths: number;
  renewalMonths: number;
  noticeDays: number;
  billInAdvance: boolean;
  includedHours: string;
  rolloverPolicy: "EXPIRE" | "CARRY_OVER";
  rolloverMaxHours: string;
  overagePolicy: "APPROVAL" | "BILL" | "GOODWILL";
  overageRate: string;
  portalDisplay: "HOURS" | "PERCENT" | "HIDDEN";
  includedServices: string;
}

function Group({ title, hint, children }: { title: string; hint?: string; children: React.ReactNode }) {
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

function Choice<T extends string>({ legend, name, value, onChange, options }: { legend: string; name: string; value: T; onChange: (value: T) => void; options: { value: T; label: string }[] }) {
  return (
    <fieldset className="min-w-0">
      <legend className="mb-1.5 text-sm font-medium text-ink-soft">{legend}</legend>
      <div className="space-y-1.5">
        {options.map((option) => (
          <label key={option.value} className="flex items-start gap-2.5 text-base text-ink">
            <input type="radio" className="check mt-0.5 flex-none" name={name} value={option.value} checked={value === option.value} onChange={() => onChange(option.value)} />
            {option.label}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

/** Bedingungen, mit denen neue Betreuungsverträge dieser Leistung beginnen. */
export function ContractDefaultsForm({ values }: { values: ContractValues }) {
  const [rollover, setRollover] = useState(values.rolloverPolicy);
  const [overage, setOverage] = useState(values.overagePolicy);
  return (
    <ActionForm action={saveContractDefaultsAction}>
      <input type="hidden" name="serviceId" value={values.serviceId} />
      <input type="hidden" name="version" value={values.version} />
      <div>
        <Group title="Laufzeit und Kündigung" hint="Wie lange der Vertrag läuft und wie er endet.">
          <Field label="Laufzeit im Angebot in Monaten" name="defaultTermMonths" type="number" min={1} max={120} defaultValue={values.defaultTermMonths} hint="Vorschlag für neue Angebote. Leer: unbefristet." />
          <Field label="Mindestlaufzeit in Monaten" name="minTermMonths" type="number" min={0} max={120} defaultValue={values.minTermMonths} required />
          <Field label="Verlängerung um Monate" name="renewalMonths" type="number" min={1} max={60} defaultValue={values.renewalMonths} required hint="Nach der Mindestlaufzeit verlängert sich der Vertrag jeweils um diese Zeit." />
          <Field label="Kündigungsfrist in Tagen" name="noticeDays" type="number" min={0} max={730} defaultValue={values.noticeDays} required />
          <CheckField label="Im Voraus abrechnen" name="billInAdvance" defaultChecked={values.billInAdvance} hint="Die Rechnung entsteht zu Beginn des Monats. Sonst nach seinem Ende." className="sm:col-span-2" />
        </Group>

        <Group title="Stundenkontingent" hint="Was im Monatspreis an Zeit enthalten ist und was mit dem Rest geschieht.">
          <Field label="Enthaltene Stunden je Monat" name="includedHours" defaultValue={values.includedHours} inputMode="decimal" placeholder="zum Beispiel 5" hint="Leer: kein Kontingent." />
          <SelectField label="Kontingent im Kundenportal" name="portalDisplay" defaultValue={values.portalDisplay} required>
            <option value="HOURS">in Stunden zeigen</option>
            <option value="PERCENT">in Prozent zeigen</option>
            <option value="HIDDEN">nicht zeigen</option>
          </SelectField>
          <div className="grid gap-4 sm:col-span-2 sm:grid-cols-2">
            <Choice
              legend="Nicht genutzte Zeit"
              name="rolloverPolicy"
              value={rollover}
              onChange={setRollover}
              options={[
                { value: "EXPIRE", label: "verfällt am Monatsende" },
                { value: "CARRY_OVER", label: "wird in den Folgemonat übertragen" },
              ]}
            />
            {rollover === "CARRY_OVER" && <Field label="Höchstens übertragbare Stunden" name="rolloverMaxHours" defaultValue={values.rolloverMaxHours} inputMode="decimal" hint="Leer: ohne Obergrenze." />}
          </div>
          <div className="grid gap-4 sm:col-span-2 sm:grid-cols-2">
            <Choice
              legend="Mehraufwand über dem Kontingent"
              name="overagePolicy"
              value={overage}
              onChange={setOverage}
              options={[
                { value: "APPROVAL", label: "nur nach Freigabe durch den Kunden" },
                { value: "BILL", label: "wird ohne Rückfrage berechnet" },
                { value: "GOODWILL", label: "wird nicht berechnet (Kulanz)" },
              ]}
            />
            {overage !== "GOODWILL" && <Field label="Stundensatz für Mehraufwand in €" name="overageRate" defaultValue={values.overageRate} inputMode="decimal" placeholder="0,00" />}
          </div>
        </Group>

        <Group title="Enthaltene Leistungen" hint="Erscheint im Angebot bei den Vertragsbedingungen und im Kundenportal.">
          <TextArea label="Was der Monatspreis umfasst" name="includedServices" defaultValue={values.includedServices} rows={4} maxLength={2000} className="sm:col-span-2" />
        </Group>
      </div>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-line-strong pt-4">
        <SubmitButton pendingLabel="Speichert …">Vertragsbedingungen speichern</SubmitButton>
        <p className="text-sm text-ink-mute">Gilt für neue Verträge. Laufende Verträge ändern Sie in der Auftragsakte unter „Betreuung“.</p>
      </div>
    </ActionForm>
  );
}
