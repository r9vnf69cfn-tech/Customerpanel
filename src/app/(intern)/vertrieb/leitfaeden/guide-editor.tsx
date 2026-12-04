"use client";

import { useRef, useState } from "react";
import { ActionForm, Field, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import type { FormActionFn } from "@/lib/action-types";

export interface EditorQuestion {
  /** Stabile Kennung bestehender Fragen; neue Fragen haben noch keine. */
  key: string | null;
  label: string;
  type: "text" | "textarea" | "select";
  /** Antwortmöglichkeiten, eine je Zeile. */
  options: string;
  factKey: string;
}

interface Row extends EditorQuestion {
  uid: number;
}

const TYPES: { value: EditorQuestion["type"]; label: string }[] = [
  { value: "textarea", label: "Freitext, mehrzeilig" },
  { value: "text", label: "Kurze Antwort" },
  { value: "select", label: "Auswahl" },
];

/**
 * Fragen eines Leitfadens bearbeiten: Wortlaut, Antwortart, Reihenfolge und – wenn die Antwort
 * in die Kundenakte gehen soll – die zugehörige gemeinsame Angabe.
 */
export function GuideEditor({ action, guideId, name, description, questions, facts }: { action: FormActionFn; guideId: string | null; name: string; description: string; questions: EditorQuestion[]; facts: { key: string; label: string }[] }) {
  const counter = useRef(questions.length);
  const [rows, setRows] = useState<Row[]>(() => (questions.length > 0 ? questions : [{ key: null, label: "", type: "textarea" as const, options: "", factKey: "" }]).map((q, uid) => ({ ...q, uid })));
  const patch = (uid: number, change: Partial<Row>) => setRows((list) => list.map((row) => (row.uid === uid ? { ...row, ...change } : row)));
  const shift = (index: number, by: number) =>
    setRows((list) => {
      const target = index + by;
      if (target < 0 || target >= list.length) return list;
      const next = [...list];
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
  const add = () => {
    counter.current += 1;
    setRows((list) => [...list, { uid: counter.current, key: null, label: "", type: "textarea", options: "", factKey: "" }]);
  };
  const payload = JSON.stringify(
    rows
      .filter((row) => row.label.trim())
      .map((row) => ({ key: row.key, label: row.label.trim(), type: row.type, options: row.type === "select" ? row.options.split(/\r?\n/).map((o) => o.trim()).filter(Boolean) : undefined, factKey: row.factKey || null })),
  );
  const used = new Set(rows.map((row) => row.factKey).filter(Boolean));

  return (
    <ActionForm action={action} className="space-y-6">
      {guideId && <input type="hidden" name="guideId" value={guideId} />}
      <input type="hidden" name="questions" value={payload} />
      <div className="grid gap-x-4 gap-y-4 sm:grid-cols-2">
        <Field label="Name" name="name" defaultValue={name} required maxLength={100} placeholder="z. B. Erstgespräch Website" />
        <TextArea label="Wofür ist der Leitfaden?" name="description" defaultValue={description} rows={1} maxLength={500} />
      </div>

      <fieldset>
        <legend className="mb-2 text-md font-semibold">Fragen</legend>
        <ol className="border-t border-line">
          {rows.map((row, index) => (
            <li key={row.uid} className="grid gap-x-4 gap-y-3 border-b border-line py-4 sm:grid-cols-[1.5rem_minmax(0,1fr)_auto]">
              <span className="num hidden pt-7 text-ink-mute sm:block">{index + 1}.</span>
              <div className="grid min-w-0 gap-x-4 gap-y-3 sm:grid-cols-2">
                <label className="block sm:col-span-2">
                  <span className="label mb-1 block">
                    <span className="sm:hidden">{index + 1}. </span>Frage
                  </span>
                  <input className="input" value={row.label} maxLength={200} onChange={(event) => patch(row.uid, { label: event.target.value })} placeholder="Was möchten Sie erfahren?" />
                </label>
                <label className="block">
                  <span className="label mb-1 block">Antwort</span>
                  <select className="input" value={row.type} onChange={(event) => patch(row.uid, { type: event.target.value as EditorQuestion["type"] })}>
                    {TYPES.map((type) => (
                      <option key={type.value} value={type.value}>
                        {type.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="block">
                  <span className="label mb-1 block">Übernahme in die Kundenakte</span>
                  <select className="input" value={row.factKey} onChange={(event) => patch(row.uid, { factKey: event.target.value })}>
                    <option value="">Bleibt im Gesprächsprotokoll</option>
                    {row.factKey && !facts.some((f) => f.key === row.factKey) && <option value={row.factKey}>{row.factKey}</option>}
                    {facts.map((fact) => (
                      <option key={fact.key} value={fact.key} disabled={used.has(fact.key) && row.factKey !== fact.key}>
                        {fact.label}
                      </option>
                    ))}
                  </select>
                </label>
                {row.type === "select" && (
                  <label className="block sm:col-span-2">
                    <span className="label mb-1 block">Antwortmöglichkeiten, eine je Zeile</span>
                    <textarea className="input" rows={3} value={row.options} onChange={(event) => patch(row.uid, { options: event.target.value })} />
                  </label>
                )}
              </div>
              <div className="flex items-start gap-1 sm:pt-6">
                <button type="button" className="btn btn-quiet btn-icon btn-sm" aria-label={`Frage ${index + 1} nach oben`} disabled={index === 0} onClick={() => shift(index, -1)}>
                  <Icon name="chevron-up" size={14} />
                </button>
                <button type="button" className="btn btn-quiet btn-icon btn-sm" aria-label={`Frage ${index + 1} nach unten`} disabled={index === rows.length - 1} onClick={() => shift(index, 1)}>
                  <Icon name="chevron-down" size={14} />
                </button>
                <button type="button" className="btn btn-quiet btn-icon btn-sm" aria-label={`Frage ${index + 1} entfernen`} disabled={rows.length === 1} onClick={() => setRows((list) => list.filter((r) => r.uid !== row.uid))}>
                  <Icon name="trash" size={14} />
                </button>
              </div>
            </li>
          ))}
        </ol>
        <button type="button" className="btn btn-secondary btn-sm mt-3" onClick={add}>
          <Icon name="plus" size={13} /> Frage hinzufügen
        </button>
      </fieldset>

      <div className="flex flex-wrap items-center gap-3 border-t border-line pt-4">
        <SubmitButton>{guideId ? "Leitfaden speichern" : "Leitfaden anlegen"}</SubmitButton>
        <span className="text-sm text-ink-mute">Bestehende Fragen behalten ihre Kennung, auch wenn Sie den Wortlaut ändern.</span>
      </div>
    </ActionForm>
  );
}
