"use client";

import { useState } from "react";
import { isVisible, type PortalSection } from "@/components/portal/briefing-logic";

/**
 * Das Briefing, wie es der Kunde im Portal ausfüllt – zum Ausprobieren. Bedingte Fragen
 * erscheinen, sobald die Bedingung erfüllt ist. Gespeichert wird nichts.
 */
export function BriefingPreview({ sections, intro }: { sections: PortalSection[]; intro: string }) {
  const [answers, setAnswers] = useState<Record<string, unknown>>({});
  const set = (key: string, value: unknown) => setAnswers((a) => ({ ...a, [key]: value }));
  const all = sections.flatMap((s) => s.questions);
  const hidden = all.filter((q) => !isVisible(q, answers)).length;
  return (
    <div className="panel mx-auto max-w-md p-4 sm:p-5" aria-label="Vorschau des Briefings im Kundenportal">
      <p className="label mb-1">Kundenportal · Briefing</p>
      {intro && <p className="mb-4 text-sm text-ink-mute">{intro}</p>}
      {sections.map((section) => {
        const visible = section.questions.filter((q) => isVisible(q, answers));
        if (visible.length === 0) return null;
        return (
          <section key={section.key} className="mb-6 last:mb-0">
            <h3 className="text-md">{section.title}</h3>
            {section.description && <p className="mt-0.5 text-sm text-ink-mute">{section.description}</p>}
            <div className="mt-3 space-y-4">
              {visible.map((q) => {
                const value = answers[q.key];
                const id = `vorschau-${q.key}`;
                return (
                  <div key={q.key} className="min-w-0">
                    <label htmlFor={id} className="mb-1 block text-base font-medium text-ink [overflow-wrap:anywhere]">
                      {q.label}
                      {q.required ? <span className="text-ink-faint"> *</span> : <span className="text-sm font-normal text-ink-faint"> (freiwillig)</span>}
                    </label>
                    {q.type === "textarea" ? (
                      <textarea id={id} className="input" rows={3} placeholder={q.example} value={(value as string) ?? ""} onChange={(e) => set(q.key, e.target.value)} />
                    ) : q.type === "select" ? (
                      <select id={id} className="input" value={(value as string) ?? ""} onChange={(e) => set(q.key, e.target.value)}>
                        <option value="">Bitte wählen</option>
                        {(q.options ?? []).map((o) => (
                          <option key={o} value={o}>
                            {o}
                          </option>
                        ))}
                      </select>
                    ) : q.type === "multiselect" ? (
                      <div id={id} className="space-y-1.5">
                        {(q.options ?? []).map((o) => {
                          const list = Array.isArray(value) ? (value as string[]) : [];
                          return (
                            <label key={o} className="flex items-start gap-2.5 text-base">
                              <input type="checkbox" className="check mt-[3px]" checked={list.includes(o)} onChange={(e) => set(q.key, e.target.checked ? [...list, o] : list.filter((v) => v !== o))} />
                              <span className="min-w-0 [overflow-wrap:anywhere]">{o}</span>
                            </label>
                          );
                        })}
                      </div>
                    ) : q.type === "yesno" ? (
                      <div id={id} className="flex gap-5" role="radiogroup" aria-label={q.label}>
                        {[
                          { label: "Ja", v: true },
                          { label: "Nein", v: false },
                        ].map((o) => (
                          <label key={o.label} className="flex items-center gap-2 text-base">
                            <input type="radio" className="check" name={id} checked={value === o.v} onChange={() => set(q.key, o.v)} />
                            {o.label}
                          </label>
                        ))}
                      </div>
                    ) : q.type === "file" ? (
                      <p id={id} className="rounded-sm border border-dashed border-line-strong px-3 py-3 text-sm text-ink-mute">
                        Hier lädt der Kunde Dateien hoch (in der Vorschau nicht aktiv).
                      </p>
                    ) : (
                      <input
                        id={id}
                        className="input"
                        type={q.type === "date" ? "date" : q.type === "url" ? "url" : "text"}
                        inputMode={q.type === "number" ? "decimal" : undefined}
                        placeholder={q.example}
                        value={(value as string) ?? ""}
                        onChange={(e) => set(q.key, e.target.value)}
                      />
                    )}
                    {q.help && <p className="mt-1 text-sm text-ink-mute [overflow-wrap:anywhere]">{q.help}</p>}
                    {q.example && (q.type === "select" || q.type === "multiselect" || q.type === "yesno" || q.type === "file" || q.type === "date") && <p className="mt-1 text-sm text-ink-mute">Beispiel: {q.example}</p>}
                    {q.sources.length > 1 && <p className="mt-1 text-xs text-ink-faint">Gebraucht für: {q.sources.join(", ")}</p>}
                  </div>
                );
              })}
            </div>
          </section>
        );
      })}
      <p className="mt-5 border-t border-line pt-3 text-xs text-ink-mute">
        {all.length - hidden} von {all.length} Fragen sichtbar.{hidden > 0 ? ` ${hidden === 1 ? "Eine weitere erscheint" : `${hidden} weitere erscheinen`} abhängig von den Antworten – probieren Sie es aus.` : ""} Die Vorschau speichert nichts.
      </p>
    </div>
  );
}
