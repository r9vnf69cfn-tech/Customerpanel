"use client";

import { useState } from "react";
import { DialogActions } from "@/components/ui/dialog";
import { ActionForm, Field, SelectField, SubmitButton, TextArea } from "@/components/ui/form";
import { setFactAction } from "../actions";

export interface FactOption {
  key: string;
  label: string;
  type: string;
  options: string[];
}

/**
 * Eine gemeinsame Angabe nachtragen oder ändern. Zur Wahl stehen nur Angaben, die eine
 * veröffentlichte Briefingvorlage unter fester Kennung führt – nur die findet ein Briefing wieder.
 */
export function FactForm({ companyId, known, current }: { companyId: string; known: FactOption[]; current?: { key: string; label: string; value: string } }) {
  const [key, setKey] = useState(current?.key ?? known[0]?.key ?? "");
  const fact = known.find((entry) => entry.key === key);
  const options = fact?.options ?? [];
  const single = fact?.type === "text" || fact?.type === "url";

  return (
    <ActionForm action={setFactAction} className="space-y-4" resetOnSuccess={!current}>
      <input type="hidden" name="companyId" value={companyId} />
      {current ? (
        <input type="hidden" name="key" value={current.key} />
      ) : (
        <SelectField label="Angabe" name="key" value={key} onChange={(event) => setKey(event.target.value)} data-autofocus hint="Fragen, die Briefings unter fester Kennung stellen.">
          {known.map((entry) => (
            <option key={entry.key} value={entry.key}>
              {entry.label}
            </option>
          ))}
        </SelectField>
      )}
      {options.length > 0 ? (
        <SelectField key={key} label={current ? current.label : "Antwort"} name="value" defaultValue={current && options.includes(current.value) ? current.value : options[0]} data-autofocus={current ? true : undefined}>
          {options.map((option) => (
            <option key={option} value={option}>
              {option}
            </option>
          ))}
        </SelectField>
      ) : single ? (
        <Field key={key} label={current ? current.label : "Antwort"} name="value" defaultValue={current?.value ?? ""} required maxLength={500} inputMode={fact?.type === "url" ? "url" : undefined} data-autofocus={current ? true : undefined} />
      ) : (
        <TextArea key={key} label={current ? current.label : "Antwort"} name="value" defaultValue={current?.value ?? ""} required rows={5} maxLength={4000} data-autofocus={current ? true : undefined} />
      )}
      <p className="text-sm text-ink-mute">Die Angabe gilt danach als von der Agentur bestätigt. Das nächste Briefing zeigt sie dem Kunden zur Bestätigung, statt erneut zu fragen.</p>
      <DialogActions>
        <SubmitButton pendingLabel="Speichert …">{current ? "Angabe speichern" : "Angabe nachtragen"}</SubmitButton>
      </DialogActions>
    </ActionForm>
  );
}
