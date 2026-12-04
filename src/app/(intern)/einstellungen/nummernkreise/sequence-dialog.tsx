"use client";

import { useEffect, useState } from "react";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionForm, CheckField, Field, SubmitButton } from "@/components/ui/form";
import { previewSequenceAction, updateSequenceAction } from "./actions";
import { patternProblem, renderPattern } from "./pattern";

interface Sequence {
  key: string;
  label: string;
  use: string;
  pattern: string;
  nextValue: number;
  yearlyReset: boolean;
  lastIssued: string | null;
}

interface Problem {
  field: string;
  message: string;
}

/** Dialog zum Ändern eines Nummernkreises mit Vorschau der nächsten Nummern und Prüfung auf doppelte Nummern. */
export function SequenceDialog({ sequence, year }: { sequence: Sequence; year: number }) {
  const [open, setOpen] = useState(false);
  const [pattern, setPattern] = useState(sequence.pattern);
  const [next, setNext] = useState(String(sequence.nextValue));
  const [yearlyReset, setYearlyReset] = useState(sequence.yearlyReset);
  // Ergebnis der Serverprüfung, gemerkt zusammen mit der Eingabe, zu der es gehört.
  const [result, setResult] = useState<{ signature: string; problems: Problem[] } | null>(null);

  const value = /^\d{1,7}$/.test(next.trim()) ? Number(next.trim()) : null;
  const localProblem = patternProblem(pattern.trim());

  const signature = `${pattern.trim()}|${value}|${yearlyReset}`;
  const checked = result?.signature === signature;
  const problems = checked && result ? result.problems : [];

  useEffect(() => {
    if (!open) return;
    if (localProblem || value === null || value < 1) return;
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      const answer = await previewSequenceAction({ key: sequence.key, pattern: pattern.trim(), nextValue: value, yearlyReset });
      if (cancelled) return;
      setResult({ signature, problems: answer.ok ? answer.check.problems : [{ field: "pattern", message: answer.error }] });
    }, 300);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, pattern, value, yearlyReset, localProblem, sequence.key, signature]);

  const reset = (isOpen: boolean) => {
    setOpen(isOpen);
    if (isOpen) {
      setPattern(sequence.pattern);
      setNext(String(sequence.nextValue));
      setYearlyReset(sequence.yearlyReset);
      setResult(null);
    }
  };

  const usable = !localProblem && value !== null && value >= 1;
  const blocked = !usable || problems.length > 0;

  return (
    <>
      <button type="button" className="btn btn-secondary btn-sm" onClick={() => reset(true)} aria-haspopup="dialog" aria-label={`Nummernkreis ${sequence.label} ändern`}>
        Ändern
      </button>
      <Dialog open={open} onOpenChange={reset} title={`Nummernkreis „${sequence.label}“ ändern`} description={sequence.use}>
        <ActionForm action={updateSequenceAction} className="grid gap-4">
          <input type="hidden" name="key" value={sequence.key} />
          <input type="hidden" name="expectedPattern" value={sequence.pattern} />
          <input type="hidden" name="expectedNext" value={sequence.nextValue} />
          <Field
            name="pattern"
            label="Muster"
            value={pattern}
            onChange={(e) => setPattern(e.target.value)}
            maxLength={40}
            autoComplete="off"
            spellCheck={false}
            data-autofocus
            hint="{JJJJ} = Jahr, {JJ} = Jahr zweistellig, {0000} = laufende Nummer mit führenden Nullen."
          />
          <Field name="nextValue" label="Nächster Zählerstand" value={next} onChange={(e) => setNext(e.target.value)} inputMode="numeric" maxLength={7} autoComplete="off" hint={sequence.lastIssued ? `Zuletzt vergeben: ${sequence.lastIssued}` : "Mit diesem Muster wurde in diesem Jahr noch keine Nummer vergeben."} />
          <CheckField name="yearlyReset" label="Jedes Jahr neu bei 1 beginnen" checked={yearlyReset} onChange={(e) => setYearlyReset(e.target.checked)} />

          <div className="border-y border-line py-3 text-sm" aria-live="polite">
            <p className="label mb-1">Vorschau</p>
            {usable ? (
              <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-0.5">
                <dt className="text-ink-mute">Nächste Nummer</dt>
                <dd className="num font-semibold text-ink [overflow-wrap:anywhere]">{renderPattern(pattern.trim(), value!, year)}</dd>
                <dt className="text-ink-mute">Danach</dt>
                <dd className="num [overflow-wrap:anywhere]">{renderPattern(pattern.trim(), value! + 1, year)}</dd>
                {yearlyReset && (
                  <>
                    <dt className="text-ink-mute">Ab 1. Januar {year + 1}</dt>
                    <dd className="num [overflow-wrap:anywhere]">{renderPattern(pattern.trim(), 1, year + 1)}</dd>
                  </>
                )}
              </dl>
            ) : (
              <p className="text-ink-mute">{localProblem ?? "Bitte einen Zählerstand ab 1 angeben."}</p>
            )}
          </div>

          {problems.length > 0 && (
            <div role="alert" className="notice notice-bad">
              <div className="min-w-0">
                <p className="font-medium">So würde eine Nummer doppelt vergeben.</p>
                {problems.map((problem) => (
                  <p key={problem.message} className="mt-0.5">
                    {problem.message}
                  </p>
                ))}
              </div>
            </div>
          )}
          {usable && checked && problems.length === 0 && <p className="text-sm text-ink-mute">Geprüft: Mit diesen Angaben entsteht keine doppelte Nummer.</p>}

          <DialogActions>
            <SubmitButton disabled={blocked} pendingLabel="Wird gespeichert …">
              Nummernkreis speichern
            </SubmitButton>
          </DialogActions>
        </ActionForm>
      </Dialog>
    </>
  );
}
