"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useTransition, type ReactNode } from "react";

/**
 * Auswahl des Auftragsassistenten. Der Zustand liegt vollständig in der Adresse: Jede Änderung
 * an einem Feld mit `data-auto` lädt die Vorschau neu, ohne etwas zu speichern. Ohne JavaScript
 * bleibt es ein gewöhnliches Formular mit der Schaltfläche „Vorschau aktualisieren“.
 */
export function PlanForm({ children, className }: { children: ReactNode; className?: string }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const formRef = useRef<HTMLFormElement>(null);
  const focusId = useRef<string | null>(null);

  const apply = useCallback(() => {
    const form = formRef.current;
    if (!form) return;
    const qs = new URLSearchParams();
    for (const [key, value] of new FormData(form).entries()) {
      if (typeof value === "string" && value.trim()) qs.append(key, value.trim());
    }
    const active = document.activeElement;
    focusId.current = active instanceof HTMLElement && form.contains(active) && active.id ? active.id : null;
    startTransition(() => router.replace(`/auftraege/neu?${qs.toString()}`, { scroll: false }));
  }, [router]);

  // Natives „change“: Textfelder melden sich erst beim Verlassen, Auswahlfelder sofort.
  useEffect(() => {
    const form = formRef.current;
    if (!form) return;
    const onChange = (event: Event) => {
      if (event.target instanceof HTMLElement && event.target.matches("[data-auto]")) apply();
    };
    form.addEventListener("change", onChange);
    return () => form.removeEventListener("change", onChange);
  }, [apply]);

  // Wird das bediente Feld beim Neuladen ersetzt, bekommt sein Nachfolger den Fokus zurück.
  useEffect(() => {
    if (pending || !focusId.current) return;
    const id = focusId.current;
    focusId.current = null;
    if (!document.activeElement || document.activeElement === document.body) document.getElementById(id)?.focus();
  }, [pending]);

  return (
    <form
      ref={formRef}
      method="get"
      action="/auftraege/neu"
      className={className}
      aria-busy={pending}
      onSubmit={(event) => {
        event.preventDefault();
        apply();
      }}
    >
      {children}
      <div className="mt-6 flex items-center gap-3">
        <button type="submit" className="btn btn-secondary btn-sm" disabled={pending}>
          {pending ? "Aktualisiert …" : "Vorschau aktualisieren"}
        </button>
        <p className="text-xs text-ink-mute" role="status">
          {pending ? "Die Vorschau wird neu berechnet." : "Gespeichert wird erst mit „Auftrag anlegen“."}
        </p>
      </div>
    </form>
  );
}
