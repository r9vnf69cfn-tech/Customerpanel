"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect, useOptimistic, useRef, useState, useTransition, type ReactNode } from "react";
import { useDialog } from "@/components/ui/dialog";
import { ActionForm, Spinner, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { toast } from "@/components/ui/toast";
import type { ActionResult, FormActionFn } from "@/lib/action-types";
import { applyShiftAction, removeChecklistAction, setTaskStatusAction, toggleChecklistAction } from "./actions";

// Kleine Browserbausteine des Aufgabenreiters: abhaken, Zustand wechseln, Checkliste, Verschiebung.

export type MovableStatus = "TODO" | "DOING" | "REVIEW" | "DONE" | "CANCELLED";

const VERB: Record<MovableStatus, string> = { TODO: "wieder öffnen", DOING: "beginnen", REVIEW: "zur Prüfung geben", DONE: "erledigen", CANCELLED: "entfallen lassen" };

async function send(action: FormActionFn, fields: Record<string, string>): Promise<ActionResult | undefined> {
  const formData = new FormData();
  for (const [key, value] of Object.entries(fields)) formData.set(key, value);
  try {
    return await action(null, formData);
  } catch (error) {
    // Weiterleitungen des Frameworks dürfen nicht abgefangen werden.
    if (error && typeof error === "object" && "digest" in error && String((error as { digest: unknown }).digest).startsWith("NEXT_")) throw error;
    return { ok: false, error: typeof navigator !== "undefined" && !navigator.onLine ? "Keine Verbindung zum Server. Bitte prüfen Sie die Verbindung und versuchen Sie es erneut." : "Die Aktion konnte nicht übertragen werden. Bitte versuchen Sie es erneut." };
  }
}

/**
 * Wechselt den Zustand einer Aufgabe. Wartet sie noch auf etwas, nennt der Server den Grund;
 * erst nach ausdrücklicher Bestätigung wird sie trotzdem begonnen oder erledigt.
 * Liefert `null`, wenn die Person die Rückfrage abbricht.
 */
export async function changeTaskStatus(taskId: string, status: MovableStatus): Promise<ActionResult | null> {
  let result = await send(setTaskStatusAction, { taskId, status });
  if (result && !result.ok && result.fieldErrors?.holds) {
    const reasons = result.fieldErrors.holds.split("\n").map((line) => `– ${line}`).join("\n");
    if (!window.confirm(`Diese Aufgabe wartet noch:\n\n${reasons}\n\nTrotzdem ${VERB[status]}? Das wird im Protokoll festgehalten.`)) return null;
    result = await send(setTaskStatusAction, { taskId, status, force: "1" });
  }
  return result ?? null;
}

export function report(result: ActionResult | null) {
  if (!result) return;
  if (result.ok) {
    if (result.message) toast.ok(result.message);
  } else if (result.error) toast.error(result.error);
}

/** Schaltfläche für einen Zustandswechsel („Beginnen“, „Erledigen“, „Wieder öffnen“). */
export function StatusButton({ taskId, status, children, className = "btn btn-secondary", confirm, title }: { taskId: string; status: MovableStatus; children: ReactNode; className?: string; confirm?: string; title?: string }) {
  const [pending, startTransition] = useTransition();
  const run = () => {
    if (pending) return;
    if (confirm && !window.confirm(confirm)) return;
    startTransition(async () => report(await changeTaskStatus(taskId, status)));
  };
  return (
    <button type="button" className={className} onClick={run} disabled={pending} aria-busy={pending} title={title}>
      {pending && <Spinner />}
      {children}
    </button>
  );
}

/** Abhaken direkt in der Zeile: erledigt eine offene Aufgabe oder öffnet eine erledigte wieder. */
export function TaskCheck({ taskId, title, done, disabled, disabledReason }: { taskId: string; title: string; done: boolean; disabled?: boolean; disabledReason?: string }) {
  const [pending, startTransition] = useTransition();
  const [shown, setShown] = useOptimistic(done);
  const toggle = () => {
    if (pending || disabled) return;
    startTransition(async () => {
      setShown(!done);
      report(await changeTaskStatus(taskId, done ? "TODO" : "DONE"));
    });
  };
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={shown}
      aria-label={shown ? `Erledigt – wieder öffnen: ${title}` : `Als erledigt abhaken: ${title}`}
      title={disabled ? disabledReason : shown ? "Wieder öffnen" : "Als erledigt abhaken"}
      aria-disabled={disabled || undefined}
      aria-busy={pending}
      onClick={toggle}
      className={`flex h-[1.125rem] w-[1.125rem] flex-none items-center justify-center rounded-xs border transition-colors ${
        shown ? "border-green bg-green text-white" : disabled ? "border-line-strong bg-well" : "border-line-input bg-white hover:border-ink"
      } ${disabled ? "cursor-not-allowed" : ""}`}
    >
      {shown && <Icon name="check" size={12} />}
    </button>
  );
}

/** Punkt einer Checkliste: abhaken und – wer darf – entfernen. */
export function ChecklistItem({ taskId, entry, canChange }: { taskId: string; entry: { id: string; text: string; done: boolean }; canChange: boolean }) {
  const [pending, startTransition] = useTransition();
  const [checked, setChecked] = useOptimistic(entry.done);
  const toggle = (next: boolean) => {
    startTransition(async () => {
      setChecked(next);
      report((await send(toggleChecklistAction, { taskId, entryId: entry.id, done: next ? "1" : "" })) ?? null);
    });
  };
  const remove = () => {
    startTransition(async () => report((await send(removeChecklistAction, { taskId, entryId: entry.id })) ?? null));
  };
  return (
    <li className="group flex items-start gap-2.5 py-1">
      <input type="checkbox" className="check mt-[3px]" checked={checked} disabled={!canChange} onChange={(event) => toggle(event.target.checked)} aria-label={entry.text} />
      <span className={`min-w-0 flex-1 text-base [overflow-wrap:anywhere] ${checked ? "text-ink-mute line-through decoration-line-strong" : "text-ink"}`}>{entry.text}</span>
      {canChange && (
        <button type="button" className="btn btn-quiet btn-icon btn-sm -my-0.5 flex-none text-ink-faint hover:text-ink" onClick={remove} disabled={pending} aria-label={`Punkt entfernen: ${entry.text}`} title="Punkt entfernen">
          <Icon name="close" size={11} />
        </button>
      )}
    </li>
  );
}

/**
 * Fuß des Dialogs „Aufgabe anlegen“: anlegen und schließen oder anlegen und gleich die nächste
 * erfassen. Das Formular bleibt dann offen und leer, der Fokus steht wieder im Titel.
 */
export function CreateTaskForm({ action, children }: { action: FormActionFn; children: ReactNode }) {
  const dialog = useDialog();
  const [count, setCount] = useState(0);
  const fieldsRef = useRef<HTMLDivElement>(null);
  return (
    <ActionForm
      action={action}
      resetOnSuccess
      closeOnSuccess={false}
      onSuccess={(result) => {
        const again = (result.data as { again?: boolean } | undefined)?.again;
        if (again) {
          setCount((n) => n + 1);
          fieldsRef.current?.querySelector<HTMLElement>("[data-autofocus]")?.focus();
        } else dialog?.close();
      }}
    >
      <div ref={fieldsRef}>{children}</div>
      <div className="mt-5 flex flex-wrap items-center justify-end gap-2 border-t border-line pt-4">
        {count > 0 && (
          <p className="mr-auto text-sm text-ink-mute" role="status">
            <span className="num">{count}</span> {count === 1 ? "Aufgabe" : "Aufgaben"} in diesem Durchgang angelegt.
          </p>
        )}
        <button type="button" className="btn btn-quiet" onClick={() => dialog?.close()}>
          {count > 0 ? "Fertig" : "Abbrechen"}
        </button>
        <SubmitButton name="weiter" value="1" className="btn btn-secondary" pendingLabel="Legt an …">
          Anlegen und weitere erfassen
        </SubmitButton>
        <SubmitButton pendingLabel="Legt an …">Aufgabe anlegen</SubmitButton>
      </div>
    </ActionForm>
  );
}

/**
 * Auf schmalen Bildschirmen ersetzt die geöffnete Aufgabe die Liste. Damit sie nach dem Öffnen
 * nicht oberhalb des sichtbaren Bereichs liegt, rückt die Seite an ihren Anfang.
 */
export function RevealOnOpen({ targetId, watch }: { targetId: string; watch: string }) {
  useEffect(() => {
    const el = document.getElementById(targetId);
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.top < 0 || rect.top > window.innerHeight * 0.6) el.scrollIntoView({ block: "start" });
  }, [targetId, watch]);
  return null;
}

/**
 * Eingabe der Verschiebung: neuer Termin oder Werktage. Beides liegt in der Adresse; die Vorschau
 * darunter rechnet der Server bei jeder Änderung neu. Hier wird nichts gespeichert.
 */
export function ShiftControls({ days, date }: { days: number | null; date: string }) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [pending, startTransition] = useTransition();
  const timer = useRef<number | undefined>(undefined);
  const dayRef = useRef<HTMLInputElement>(null);
  const dateRef = useRef<HTMLInputElement>(null);

  // Rechnet der Server um (z. B. Datum am Wochenende → nächster Werktag), folgen die Felder.
  useEffect(() => {
    if (dayRef.current && document.activeElement !== dayRef.current) dayRef.current.value = days === null ? "" : String(days);
    if (dateRef.current && document.activeElement !== dateRef.current) dateRef.current.value = date;
  }, [days, date]);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const go = (patch: { tage?: string; auf?: string }, immediate: boolean) => {
    const run = () => {
      const qs = new URLSearchParams(searchParams.toString());
      qs.delete("tage");
      qs.delete("auf");
      if (patch.tage) qs.set("tage", patch.tage);
      if (patch.auf) qs.set("auf", patch.auf);
      startTransition(() => router.replace(`${pathname}?${qs.toString()}`, { scroll: false }));
    };
    window.clearTimeout(timer.current);
    if (immediate) run();
    else timer.current = window.setTimeout(run, 350);
  };
  const step = (delta: number) => go({ tage: String((days ?? 0) + delta) }, true);

  return (
    <div className="flex flex-wrap items-end gap-x-6 gap-y-3" role="group" aria-label="Verschiebung wählen">
      <label className="block">
        <span className="mb-1 block text-sm font-medium text-ink-soft">Neuer Termin</span>
        <input ref={dateRef} type="date" className="input num w-[10.5rem]" defaultValue={date} onChange={(event) => event.target.value && go({ auf: event.target.value }, false)} />
      </label>
      <div>
        <span className="mb-1 block text-sm font-medium text-ink-soft" id="verschiebung-werktage">
          oder um Werktage <span className="font-normal text-ink-mute">(+ später, − früher)</span>
        </span>
        <div className="flex items-center gap-1">
          <button type="button" className="btn btn-secondary btn-icon" onClick={() => step(-1)} aria-label="Einen Werktag früher">
            −
          </button>
          <input
            ref={dayRef}
            type="text"
            inputMode="numeric"
            aria-labelledby="verschiebung-werktage"
            className="input num w-[4.5rem] text-center"
            defaultValue={days === null ? "" : String(days)}
            placeholder="0"
            onChange={(event) => {
              const value = event.target.value.trim().replace("−", "-");
              if (/^-?\d{1,3}$/.test(value) && Number(value) !== 0) go({ tage: value }, false);
            }}
          />
          <button type="button" className="btn btn-secondary btn-icon" onClick={() => step(1)} aria-label="Einen Werktag später">
            +
          </button>
          <button type="button" className="btn btn-quiet btn-sm" onClick={() => step(5)}>
            +1 Woche
          </button>
        </div>
      </div>
      <span className="flex h-8 w-4 items-center text-ink-mute" aria-live="polite">
        {pending && <Spinner size={13} />}
        <span className="sr-only">{pending ? "Vorschau wird berechnet" : ""}</span>
      </span>
    </div>
  );
}

/** Übernimmt die gezeigte Verschiebung – erst jetzt ändern sich Termine. Danach zurück zu den Aufgaben. */
export function ShiftApplyForm({ orderId, subject, days, stand, backHref, cancelLabel = "Verwerfen" }: { orderId: string; subject: string; days: number; stand: string; backHref: string; cancelLabel?: string }) {
  const router = useRouter();
  return (
    <ActionForm action={applyShiftAction} onSuccess={() => router.push(backHref)}>
      <input type="hidden" name="orderId" value={orderId} />
      <input type="hidden" name="subject" value={subject} />
      <input type="hidden" name="days" value={days} />
      <input type="hidden" name="stand" value={stand} />
      <TextArea label="Grund der Verschiebung" name="reason" required rows={2} maxLength={500} hint="Steht im Verlauf des Auftrags und in der Benachrichtigung an die betroffenen Personen." placeholder="z. B. Texte des Kunden kommen eine Woche später" />
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <SubmitButton pendingLabel="Übernimmt …">Verschiebung übernehmen</SubmitButton>
        <button type="button" className="btn btn-quiet" onClick={() => router.push(backHref)}>
          {cancelLabel}
        </button>
      </div>
    </ActionForm>
  );
}
