"use client";

import { useRef, useState, useTransition } from "react";
import { ActionForm, Field, SelectField, SubmitButton } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { toast } from "@/components/ui/toast";
import type { FormActionFn } from "@/lib/action-types";

const KINDS = [
  { value: "DECISION", label: "Entscheidung", placeholder: "Was wurde entschieden?" },
  { value: "TASK", label: "Aufgabe", placeholder: "Was ist zu tun?" },
  { value: "COMMITMENT", label: "Zusage", placeholder: "Was haben wir zugesagt?" },
  { value: "NOTE", label: "Notiz", placeholder: "Was soll im Protokoll stehen?" },
] as const;

type Kind = (typeof KINDS)[number]["value"];

/** Hält ein Ergebnis am Gesprächspunkt fest. Bleibt nach dem Speichern offen – in Besprechungen folgt meist gleich das nächste. */
export function OutcomeForm({ action, meetingId, topic, staff, defaultAssigneeId, minDay }: { action: FormActionFn; meetingId: string; topic: string | null; staff: { id: string; name: string }[]; defaultAssigneeId: string; minDay: string }) {
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<Kind>("DECISION");
  const textRef = useRef<HTMLInputElement>(null);

  if (!open) {
    return (
      <button type="button" className="btn btn-quiet btn-sm -ml-2" onClick={() => setOpen(true)}>
        <Icon name="plus" size={12} /> Ergebnis festhalten
      </button>
    );
  }
  const current = KINDS.find((k) => k.value === kind)!;
  const withOwner = kind === "TASK" || kind === "COMMITMENT";
  return (
    <ActionForm action={action} resetOnSuccess closeOnSuccess={false} onSuccess={() => textRef.current?.focus()} className="space-y-2.5 border border-line bg-sheet p-3">
      <input type="hidden" name="meetingId" value={meetingId} />
      <input type="hidden" name="topic" value={topic ?? ""} />
      <input type="hidden" name="kind" value={kind} />
      <div role="group" aria-label="Art des Ergebnisses" className="flex flex-wrap gap-1">
        {KINDS.map((k) => (
          <button key={k.value} type="button" aria-pressed={kind === k.value} onClick={() => { setKind(k.value); textRef.current?.focus(); }} className={`btn btn-sm ${kind === k.value ? "btn-secondary border-ink font-semibold" : "btn-quiet"}`}>
            {k.label}
          </button>
        ))}
      </div>
      <Field ref={textRef} label={current.label} name="text" required maxLength={500} autoComplete="off" autoFocus placeholder={current.placeholder} />
      {withOwner && (
        <div className="grid gap-2.5 sm:grid-cols-2">
          <SelectField label="Zuständig" name="assigneeId" defaultValue={defaultAssigneeId}>
            {kind === "TASK" && <option value="">Noch offen</option>}
            {staff.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </SelectField>
          <Field label={kind === "COMMITMENT" ? "Zugesagt bis" : "Fällig am"} name="dueDate" type="date" min={minDay} required={kind === "COMMITMENT"} />
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <SubmitButton className="btn btn-primary btn-sm">{current.label} festhalten</SubmitButton>
        <button type="button" className="btn btn-quiet btn-sm" onClick={() => setOpen(false)}>
          Schließen
        </button>
      </div>
    </ActionForm>
  );
}

/** Haken „besprochen“ an einem Gesprächspunkt. */
export function AgendaCheck({ action, meetingId, index, done, label }: { action: FormActionFn; meetingId: string; index: number; done: boolean; label: string }) {
  const [pending, startTransition] = useTransition();
  const [checked, setChecked] = useState(done);
  const [seen, setSeen] = useState(done);
  // Der Stand vom Server gewinnt, sobald er sich ändert (z. B. hakt eine Kollegin denselben Punkt ab).
  if (seen !== done) {
    setSeen(done);
    setChecked(done);
  }
  return (
    <input
      type="checkbox"
      className="check"
      checked={checked}
      disabled={pending}
      aria-label={`${label} besprochen`}
      onChange={(event) => {
        const next = event.target.checked;
        setChecked(next);
        const data = new FormData();
        data.set("meetingId", meetingId);
        data.set("index", String(index));
        data.set("done", next ? "true" : "false");
        startTransition(async () => {
          const result = await action(null, data).catch(() => null);
          if (!result || !result.ok) {
            setChecked(!next);
            toast.error(result && !result.ok ? result.error : "Der Haken konnte nicht gespeichert werden. Bitte erneut versuchen.");
          }
        });
      }}
    />
  );
}
