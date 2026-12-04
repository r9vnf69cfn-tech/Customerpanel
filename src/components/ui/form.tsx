"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  useTransition,
  type ComponentProps,
  type FormEvent,
  type ReactNode,
} from "react";
import type { ActionResult, FormActionFn } from "@/lib/action-types";
import { useDialog } from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icons";
import { toast } from "@/components/ui/toast";

interface FormContextValue {
  pending: boolean;
  result: ActionResult | null;
  fieldError: (name: string | undefined) => string | undefined;
}

const FormContext = createContext<FormContextValue>({ pending: false, result: null, fieldError: () => undefined });

export function useFormState() {
  return useContext(FormContext);
}

const OFFLINE_MESSAGE = "Keine Verbindung zum Server. Ihre Eingaben bleiben erhalten – bitte prüfen Sie die Verbindung und versuchen Sie es erneut.";

interface ActionFormProps extends Omit<ComponentProps<"form">, "action" | "onSubmit"> {
  action: FormActionFn;
  children: ReactNode;
  /** Nach Erfolg das Formular leeren. */
  resetOnSuccess?: boolean;
  /** Nach Erfolg den umgebenden Dialog schließen (Standard: ja). */
  closeOnSuccess?: boolean;
  onSuccess?: (result: Extract<ActionResult, { ok: true }>) => void;
  /** Rückfrage vor dem Absenden. */
  confirm?: string;
  /** Schlüssel, unter dem unfertige Eingaben lokal zwischengespeichert werden. */
  draftKey?: string;
  /** Fehlermeldung nicht im Formular anzeigen (nur als Hinweis unten rechts). */
  errorAsToast?: boolean;
}

/**
 * Formular für Serveraktionen. Zeigt Feldfehler am Feld, eine Sammelmeldung im Formular,
 * hält Eingaben bei Fehlern und Verbindungsabbrüchen und meldet Erfolg dezent.
 */
export function ActionForm({ action, children, resetOnSuccess, closeOnSuccess = true, onSuccess, confirm, draftKey, errorAsToast, ...rest }: ActionFormProps) {
  const [result, setResult] = useState<ActionResult | null>(null);
  const [pending, startTransition] = useTransition();
  const formRef = useRef<HTMLFormElement>(null);
  const dialog = useDialog();

  // Zwischenspeichern unfertiger Eingaben im Browser
  useEffect(() => {
    if (!draftKey || !formRef.current) return;
    const form = formRef.current;
    const storageKey = `shield:entwurf:${draftKey}`;
    try {
      const raw = window.localStorage.getItem(storageKey);
      if (raw) {
        const values = JSON.parse(raw) as Record<string, string>;
        let restored = false;
        for (const [name, value] of Object.entries(values)) {
          const el = form.elements.namedItem(name);
          if (el instanceof HTMLInputElement && el.type === "checkbox") {
            el.checked = value === "on";
            restored = true;
          } else if ((el instanceof HTMLInputElement && el.type !== "file" && el.type !== "hidden") || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
            if (el.value !== value) {
              el.value = value;
              restored = true;
            }
          }
        }
        if (restored) toast.info("Ihr zwischengespeicherter Entwurf wurde wiederhergestellt.");
      }
    } catch {
      /* Lokaler Speicher nicht verfügbar */
    }
    let timer: number | undefined;
    const save = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        const values: Record<string, string> = {};
        for (const el of Array.from(form.elements)) {
          if (el instanceof HTMLInputElement && el.type === "checkbox" && el.name) values[el.name] = el.checked ? "on" : "";
          else if ((el instanceof HTMLInputElement && !["file", "hidden", "password"].includes(el.type)) || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
            if (el.name) values[el.name] = el.value;
          }
        }
        try {
          window.localStorage.setItem(storageKey, JSON.stringify(values));
        } catch {
          /* ignorieren */
        }
      }, 400);
    };
    form.addEventListener("input", save);
    return () => {
      form.removeEventListener("input", save);
      window.clearTimeout(timer);
    };
  }, [draftKey]);

  const submit = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      if (pending) return;
      if (confirm && !window.confirm(confirm)) return;
      const form = event.currentTarget;
      const submitter = (event.nativeEvent as SubmitEvent).submitter;
      const formData = new FormData(form, submitter instanceof HTMLElement ? submitter : undefined);
      startTransition(async () => {
        let next: ActionResult;
        try {
          next = await action(null, formData);
        } catch (error) {
          // Weiterleitungen des Frameworks dürfen nicht abgefangen werden.
          if (error && typeof error === "object" && "digest" in error && String((error as { digest: unknown }).digest).startsWith("NEXT_")) throw error;
          next = { ok: false, error: typeof navigator !== "undefined" && !navigator.onLine ? OFFLINE_MESSAGE : "Die Aktion konnte nicht übertragen werden. Ihre Eingaben bleiben erhalten – bitte versuchen Sie es erneut." };
        }
        // Bei einer Weiterleitung liefert die Aktion kein Ergebnis.
        if (!next) return;
        setResult(next);
        if (next.ok) {
          if (next.message) toast.ok(next.message);
          if (draftKey) {
            try {
              window.localStorage.removeItem(`shield:entwurf:${draftKey}`);
            } catch {
              /* ignorieren */
            }
          }
          if (resetOnSuccess) form.reset();
          onSuccess?.(next);
          if (closeOnSuccess) dialog?.close();
        } else {
          if (errorAsToast) toast.error(next.error);
          const firstInvalid = next.fieldErrors ? Object.keys(next.fieldErrors)[0] : undefined;
          if (firstInvalid) {
            const el = form.elements.namedItem(firstInvalid);
            if (el instanceof HTMLElement) el.focus();
          }
        }
      });
    },
    [action, pending, confirm, draftKey, resetOnSuccess, onSuccess, closeOnSuccess, dialog, errorAsToast],
  );

  const fieldError = useCallback(
    (name: string | undefined) => (name && result && !result.ok ? result.fieldErrors?.[name] : undefined),
    [result],
  );

  return (
    <FormContext.Provider value={{ pending, result, fieldError }}>
      <form ref={formRef} onSubmit={submit} noValidate aria-busy={pending} {...rest}>
        {children}
        {!errorAsToast && result && !result.ok && <FormAlert result={result} />}
      </form>
    </FormContext.Provider>
  );
}

function FormAlert({ result }: { result: Extract<ActionResult, { ok: false }> }) {
  return (
    <div role="alert" className="notice notice-bad col-span-full mt-3">
      <Icon name="alert" className="mt-0.5 flex-none" />
      <div className="min-w-0">
        <p className="font-medium">{result.conflict ? "Gleichzeitige Bearbeitung" : result.error}</p>
        {result.conflict && <p className="mt-0.5">{result.error}</p>}
        {result.conflict && (
          <button type="button" className="link mt-1" onClick={() => window.location.reload()}>
            Aktuellen Stand laden
          </button>
        )}
      </div>
    </div>
  );
}

// ── Felder ──────────────────────────────────────────────────────────────────

interface FieldShellProps {
  label: ReactNode;
  name?: string;
  hint?: ReactNode;
  required?: boolean;
  className?: string;
  children: (props: { id: string; "aria-describedby"?: string; "aria-invalid"?: true }) => ReactNode;
}

/** Beschriftung, Hinweis und Fehlermeldung um ein Eingabeelement. */
export function FieldShell({ label, name, hint, required, className, children }: FieldShellProps) {
  const id = useId();
  const { fieldError } = useFormState();
  const error = fieldError(name);
  const describedBy = [hint ? `${id}-hint` : null, error ? `${id}-error` : null].filter(Boolean).join(" ") || undefined;
  return (
    <div className={`min-w-0 ${className ?? ""}`}>
      <label htmlFor={id} className="mb-1 flex items-baseline gap-1 text-sm font-medium text-ink-soft">
        <span>{label}</span>
        {required ? <span className="text-ink-faint" aria-hidden="true">*</span> : null}
      </label>
      {children({ id, "aria-describedby": describedBy, "aria-invalid": error ? true : undefined })}
      {hint && !error && (
        <p id={`${id}-hint`} className="mt-1 text-xs text-ink-mute">
          {hint}
        </p>
      )}
      {error && (
        <p id={`${id}-error`} className="mt-1 text-xs font-medium text-red">
          {error}
        </p>
      )}
    </div>
  );
}

type BaseFieldProps = { label: ReactNode; hint?: ReactNode; className?: string; size?: "sm" | "md" | "lg" };

const sizeClass = (size?: "sm" | "md" | "lg") => (size === "sm" ? "input input-sm" : size === "lg" ? "input input-lg" : "input");

export function Field({ label, hint, className, size, ...input }: BaseFieldProps & Omit<ComponentProps<"input">, "size" | "className">) {
  return (
    <FieldShell label={label} name={input.name} hint={hint} required={input.required} className={className}>
      {(a11y) => <input {...input} {...a11y} aria-required={input.required || undefined} className={`${sizeClass(size)} ${input.type === "number" || input.inputMode === "decimal" ? "num" : ""}`} />}
    </FieldShell>
  );
}

export function TextArea({ label, hint, className, size, ...input }: BaseFieldProps & Omit<ComponentProps<"textarea">, "className">) {
  return (
    <FieldShell label={label} name={input.name} hint={hint} required={input.required} className={className}>
      {(a11y) => <textarea rows={3} {...input} {...a11y} aria-required={input.required || undefined} className={sizeClass(size)} />}
    </FieldShell>
  );
}

export function SelectField({ label, hint, className, size, children, ...input }: BaseFieldProps & Omit<ComponentProps<"select">, "size" | "className">) {
  return (
    <FieldShell label={label} name={input.name} hint={hint} required={input.required} className={className}>
      {(a11y) => (
        <select {...input} {...a11y} aria-required={input.required || undefined} className={sizeClass(size)}>
          {children}
        </select>
      )}
    </FieldShell>
  );
}

export function CheckField({ label, hint, className, ...input }: { label: ReactNode; hint?: ReactNode; className?: string } & Omit<ComponentProps<"input">, "className" | "type">) {
  const id = useId();
  return (
    <div className={`flex items-start gap-2.5 ${className ?? ""}`}>
      <input id={id} type="checkbox" {...input} className="check mt-[3px]" aria-describedby={hint ? `${id}-hint` : undefined} />
      <div className="min-w-0">
        <label htmlFor={id} className="text-base text-ink">
          {label}
        </label>
        {hint && (
          <p id={`${id}-hint`} className="text-xs text-ink-mute">
            {hint}
          </p>
        )}
      </div>
    </div>
  );
}

/** Sendet das Formular; zeigt währenddessen den Arbeitszustand. */
export function SubmitButton({ children, className = "btn btn-primary", pendingLabel, ...rest }: ComponentProps<"button"> & { pendingLabel?: string }) {
  const { pending } = useFormState();
  return (
    <button type="submit" {...rest} className={className} disabled={pending || rest.disabled} aria-disabled={pending || undefined}>
      {pending && <Spinner />}
      <span>{pending && pendingLabel ? pendingLabel : children}</span>
    </button>
  );
}

export function Spinner({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" className="animate-spin" aria-hidden="true">
      <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeOpacity="0.25" strokeWidth="2" />
      <path d="M8 2a6 6 0 0 1 6 6" fill="none" stroke="currentColor" strokeWidth="2" />
    </svg>
  );
}

/**
 * Einzelne Schaltfläche, die eine Serveraktion mit festen Werten auslöst
 * (zum Beispiel „Als geprüft markieren“).
 */
export function ActionButton({
  action,
  fields,
  children,
  className = "btn btn-secondary",
  confirm,
  title,
  disabled,
  ariaLabel,
}: {
  action: FormActionFn;
  fields?: Record<string, string | number | boolean | null | undefined>;
  children: ReactNode;
  className?: string;
  confirm?: string;
  title?: string;
  disabled?: boolean;
  ariaLabel?: string;
}) {
  const [pending, startTransition] = useTransition();
  const run = () => {
    if (pending) return;
    if (confirm && !window.confirm(confirm)) return;
    const formData = new FormData();
    for (const [key, value] of Object.entries(fields ?? {})) {
      if (value !== null && value !== undefined) formData.set(key, String(value));
    }
    startTransition(async () => {
      let result: ActionResult;
      try {
        result = await action(null, formData);
      } catch (error) {
        if (error && typeof error === "object" && "digest" in error && String((error as { digest: unknown }).digest).startsWith("NEXT_")) throw error;
        result = { ok: false, error: typeof navigator !== "undefined" && !navigator.onLine ? OFFLINE_MESSAGE : "Die Aktion konnte nicht übertragen werden. Bitte versuchen Sie es erneut." };
      }
      if (!result) return;
      if (result.ok) {
        if (result.message) toast.ok(result.message);
      } else {
        toast.error(result.error);
      }
    });
  };
  return (
    <button type="button" className={className} onClick={run} disabled={pending || disabled} aria-busy={pending} title={title} aria-label={ariaLabel}>
      {pending && <Spinner />}
      {children}
    </button>
  );
}
