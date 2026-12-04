"use client";

import { useState } from "react";
import { useFormState } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { formatMoney, parsePercent, percentOf, splitByShares } from "@/lib/money";

export interface PlanStepInput {
  label: string;
  percentBp: number;
  trigger: "ORDER_START" | "MILESTONE" | "DATE" | "COMPLETION";
  milestoneKey?: string;
  offsetDays?: number;
}

interface Row {
  id: number;
  label: string;
  percent: string;
  trigger: PlanStepInput["trigger"];
  milestone: string;
  offset: string;
}

const plain = new Intl.NumberFormat("de-DE", { maximumFractionDigits: 2 });

/**
 * Zahlungsplan der einmaligen Leistungen. Teil des Konditionen-Formulars: Die Zeilen werden als
 * Listenfelder mitgesendet und auf dem Server geprüft (Summe 100 %).
 */
export function PaymentPlanEditor({ initial, milestones, oneTimeNetCents }: { initial: PlanStepInput[]; milestones: { key: string; title: string }[]; oneTimeNetCents: number }) {
  const { fieldError } = useFormState();
  const [rows, setRows] = useState<Row[]>(() =>
    initial.map((step, index) => ({
      id: index,
      label: step.label,
      percent: plain.format(step.percentBp / 100),
      trigger: step.trigger,
      milestone: step.milestoneKey ?? "",
      offset: step.offsetDays === undefined ? "" : String(step.offsetDays),
    })),
  );
  const [nextId, setNextId] = useState(initial.length);
  const update = (id: number, patch: Partial<Row>) => setRows((current) => current.map((row) => (row.id === id ? { ...row, ...patch } : row)));

  const shares = rows.map((row) => parsePercent(row.percent));
  const total = shares.reduce<number>((sum, bp) => sum + (bp ?? 0), 0);
  const complete = rows.length === 0 || (total === 10000 && shares.every((bp) => bp !== null && bp > 0));
  // Beträge wie im Dokument: Der letzte Schritt erhält den Rundungsrest.
  const amounts = rows.length > 0 && complete && oneTimeNetCents > 0 ? splitByShares(oneTimeNetCents, shares as number[]) : shares.map((bp) => (bp !== null && bp > 0 && oneTimeNetCents > 0 ? percentOf(oneTimeNetCents, bp) : null));
  const error = fieldError("paymentPlan");
  // Meilensteine, auf die ein vorhandener Schritt verweist, bleiben wählbar, auch wenn die Leistung dazu fehlt.
  const known = new Set(milestones.map((m) => m.key));
  const extra = [...new Set(rows.map((row) => row.milestone).filter((key) => key && !known.has(key)))];

  const add = () => {
    const rest = Math.max(0, 10000 - total);
    setRows((current) => [...current, { id: nextId, label: current.length === 0 ? "Anzahlung" : "Schlussrechnung", percent: rest > 0 ? plain.format(rest / 100) : "", trigger: current.length === 0 ? "ORDER_START" : "COMPLETION", milestone: "", offset: "" }]);
    setNextId((id) => id + 1);
  };

  return (
    <div>
      {rows.length === 0 ? (
        <p className="text-sm text-ink-mute">Kein Zahlungsplan: Die einmaligen Leistungen werden nach Abschluss in einer Rechnung abgerechnet.</p>
      ) : (
        <>
          <div className="hidden grid-cols-[minmax(0,1fr)_5rem_minmax(0,15rem)_7.75rem_1.75rem] gap-x-2 border-b border-line-strong pb-1.5 md:grid" aria-hidden="true">
            <span className="label">Schritt</span>
            <span className="label text-right">Anteil %</span>
            <span className="label">Fällig</span>
            <span className="label text-right">Netto</span>
            <span />
          </div>
          <ul>
            {rows.map((row, index) => {
              const bp = shares[index];
              return (
                <li key={row.id} className="grid grid-cols-[minmax(0,1fr)_5rem_1.75rem] items-start gap-x-2 gap-y-2 border-b border-line py-2 md:grid-cols-[minmax(0,1fr)_5rem_minmax(0,15rem)_7.75rem_1.75rem]">
                  <label className="block min-w-0">
                    <span className="sr-only">Bezeichnung des Schritts {index + 1}</span>
                    <input name="planLabel[]" className="input input-sm" value={row.label} onChange={(event) => update(row.id, { label: event.currentTarget.value })} maxLength={80} placeholder="z. B. Anzahlung" />
                  </label>
                  <label className="block">
                    <span className="sr-only">Anteil des Schritts {index + 1} in Prozent</span>
                    <input name="planPercent[]" className="input input-sm num text-right" inputMode="decimal" value={row.percent} onChange={(event) => update(row.id, { percent: event.currentTarget.value })} aria-invalid={row.percent.trim() !== "" && (bp === null || bp <= 0 || bp > 10000) ? true : undefined} placeholder="%" />
                  </label>
                  <div className="col-span-3 col-start-1 row-start-2 grid min-w-0 gap-2 sm:grid-cols-2 md:col-span-1 md:col-start-3 md:row-start-1 md:grid-cols-1">
                    <label className="block min-w-0">
                      <span className="sr-only">Fälligkeit des Schritts {index + 1}</span>
                      <select name="planTrigger[]" className="input input-sm" value={row.trigger} onChange={(event) => update(row.id, { trigger: event.currentTarget.value as Row["trigger"] })}>
                        <option value="ORDER_START">bei Auftragsstart</option>
                        <option value="MILESTONE" disabled={milestones.length + extra.length === 0}>
                          bei erreichtem Meilenstein
                        </option>
                        <option value="DATE">Tage nach Auftragsstart</option>
                        <option value="COMPLETION">nach Abschluss</option>
                      </select>
                    </label>
                    {row.trigger === "MILESTONE" ? (
                      <label className="block min-w-0">
                        <span className="sr-only">Meilenstein des Schritts {index + 1}</span>
                        <select name="planMilestone[]" className="input input-sm" value={row.milestone} onChange={(event) => update(row.id, { milestone: event.currentTarget.value })}>
                          <option value="">Meilenstein wählen …</option>
                          {milestones.map((m) => (
                            <option key={m.key} value={m.key}>
                              {m.title}
                            </option>
                          ))}
                          {extra.map((key) => (
                            <option key={key} value={key}>
                              {key} (nicht in den Leistungen dieses Angebots)
                            </option>
                          ))}
                        </select>
                      </label>
                    ) : (
                      <input type="hidden" name="planMilestone[]" value="" />
                    )}
                    {row.trigger === "DATE" ? (
                      <label className="flex min-w-0 items-center gap-2 text-sm text-ink-soft">
                        <input name="planOffset[]" className="input input-sm num w-16 text-right" inputMode="numeric" value={row.offset} onChange={(event) => update(row.id, { offset: event.currentTarget.value })} aria-label={`Tage nach Auftragsstart, Schritt ${index + 1}`} />
                        Tage nach Start
                      </label>
                    ) : (
                      <input type="hidden" name="planOffset[]" value="" />
                    )}
                  </div>
                  <p className="num col-span-3 col-start-1 row-start-3 text-right text-sm text-ink md:col-span-1 md:col-start-4 md:row-start-1 md:pt-1">
                    <span className="font-normal text-ink-mute md:hidden">Netto </span>
                    {formatMoney(amounts[index])}
                  </p>
                  <button
                    type="button"
                    className="btn btn-quiet btn-icon btn-sm col-start-3 row-start-1 md:col-start-5"
                    aria-label={`Schritt ${index + 1} entfernen`}
                    title="Schritt entfernen"
                    onClick={() => setRows((current) => current.filter((r) => r.id !== row.id))}
                  >
                    <Icon name="close" size={12} />
                  </button>
                </li>
              );
            })}
          </ul>
          <p className={`mt-2 text-sm ${complete ? "text-ink-mute" : "font-medium text-amber"}`} role="status">
            Summe der Anteile: <span className="num">{plain.format(total / 100)} %</span>
            {!complete && (total < 10000 ? ` – es fehlen ${plain.format((10000 - total) / 100)} %` : total > 10000 ? ` – ${plain.format((total - 10000) / 100)} % zu viel` : " – jeder Schritt braucht einen Anteil über 0 %")}
            {oneTimeNetCents > 0 && <span className="text-ink-mute"> · bezogen auf {formatMoney(oneTimeNetCents)} netto einmalig (aktuelle Vorauswahl)</span>}
          </p>
        </>
      )}
      {error && <p className="mt-1 text-xs font-medium text-red">{error}</p>}
      <button type="button" className="btn btn-secondary btn-sm mt-3" onClick={add}>
        <Icon name="plus" size={14} /> Zahlungsschritt hinzufügen
      </button>
    </div>
  );
}
