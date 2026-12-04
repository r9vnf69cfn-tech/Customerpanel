"use client";

import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useRef, useTransition, type ReactNode } from "react";
import { Icon } from "@/components/ui/icons";
import { Spinner } from "@/components/ui/form";

/**
 * Filterleiste, deren Zustand vollständig in der Adresse liegt: Ansichten lassen sich
 * teilen, speichern und mit „Zurück“ verlassen. Auswahlfelder wirken sofort, Texteingaben
 * nach einer kurzen Pause. Die Seitenzahl wird bei jeder Änderung zurückgesetzt.
 */
export function FilterBar({ children, label = "Filter", className }: { children: ReactNode; label?: string; className?: string }) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [pending, startTransition] = useTransition();
  const formRef = useRef<HTMLFormElement>(null);
  const timer = useRef<number | undefined>(undefined);

  const apply = useCallback(
    (immediate: boolean) => {
      const form = formRef.current;
      if (!form) return;
      const run = () => {
        const qs = new URLSearchParams();
        for (const [key, value] of new FormData(form).entries()) {
          if (typeof value === "string" && value.trim()) qs.append(key, value.trim());
        }
        // Parameter, die nicht aus der Leiste stammen (z. B. die Darstellung), bleiben erhalten.
        const own = new Set(Array.from(form.elements).map((el) => (el as HTMLInputElement).name).filter(Boolean));
        for (const [key, value] of searchParams.entries()) {
          if (!own.has(key) && key !== "seite" && !qs.has(key)) qs.set(key, value);
        }
        const query = qs.toString();
        startTransition(() => router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false }));
      };
      window.clearTimeout(timer.current);
      if (immediate) run();
      else timer.current = window.setTimeout(run, 280);
    },
    [pathname, router, searchParams],
  );

  // Wechselt die Adresse von außen (gespeicherte Ansicht, „Zurück“), folgen die Felder –
  // außer dem Feld, in dem gerade getippt wird.
  useEffect(() => {
    const form = formRef.current;
    if (!form) return;
    for (const el of Array.from(form.elements)) {
      if (!(el instanceof HTMLInputElement || el instanceof HTMLSelectElement) || !el.name || el === document.activeElement) continue;
      const wanted = searchParams.get(el.name) ?? "";
      if (el instanceof HTMLInputElement && el.type === "checkbox") el.checked = wanted === el.value;
      else if (el.value !== wanted) el.value = wanted;
    }
  }, [searchParams]);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  return (
    <form
      ref={formRef}
      role="search"
      aria-label={label}
      className={`flex flex-wrap items-center gap-2 ${className ?? ""}`}
      onSubmit={(event) => {
        event.preventDefault();
        apply(true);
      }}
      onChange={(event) => {
        const target = event.target;
        apply(!(target instanceof HTMLInputElement && (target.type === "search" || target.type === "text")));
      }}
    >
      {children}
      <span className="flex h-7 w-4 items-center text-ink-mute" aria-live="polite">
        {pending && <Spinner size={13} />}
        <span className="sr-only">{pending ? "Liste wird aktualisiert" : ""}</span>
      </span>
    </form>
  );
}

export function FilterSearch({ name = "q", placeholder = "Suchen", defaultValue, label, className = "w-full sm:w-64" }: { name?: string; placeholder?: string; defaultValue?: string; label?: string; className?: string }) {
  return (
    <label className={`relative block ${className}`}>
      <span className="sr-only">{label ?? placeholder}</span>
      <Icon name="search" size={14} className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-ink-faint" />
      <input type="search" name={name} defaultValue={defaultValue} placeholder={placeholder} autoComplete="off" className="input input-sm pl-7" />
    </label>
  );
}

export function FilterSelect({
  name,
  label,
  defaultValue,
  options,
  allLabel,
  className = "w-auto max-w-[14rem]",
}: {
  name: string;
  label: string;
  defaultValue?: string;
  options: { value: string; label: string }[];
  /** Beschriftung der Auswahl „kein Filter“, z. B. „Alle Zustände“. */
  allLabel?: string;
  className?: string;
}) {
  return (
    <label className="block">
      <span className="sr-only">{label}</span>
      <select name={name} defaultValue={defaultValue ?? ""} className={`input input-sm ${className}`}>
        {allLabel !== undefined && <option value="">{allLabel}</option>}
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </label>
  );
}

export function FilterCheck({ name, label, value = "1", defaultChecked }: { name: string; label: string; value?: string; defaultChecked?: boolean }) {
  return (
    <label className="flex h-7 items-center gap-2 text-sm text-ink-soft">
      <input type="checkbox" name={name} value={value} defaultChecked={defaultChecked} className="check" />
      {label}
    </label>
  );
}

/** Erscheint nur, wenn Filter gesetzt sind. */
export function FilterReset({ href, active }: { href: string; active: boolean }) {
  if (!active) return null;
  return (
    <Link href={href} className="btn btn-quiet btn-sm" scroll={false}>
      <Icon name="close" size={12} /> Filter zurücksetzen
    </Link>
  );
}

/** Umschalter zwischen Darstellungen (Liste, Tafel, Kalender) als Verweise mit stabiler Adresse. */
export function ViewSwitch({ items, label = "Darstellung" }: { items: { href: string; label: string; icon: Parameters<typeof Icon>[0]["name"]; active: boolean }[]; label?: string }) {
  return (
    <div role="group" aria-label={label} className="inline-flex overflow-hidden rounded-sm border border-line-strong bg-white">
      {items.map((item) => (
        <Link
          key={item.href}
          href={item.href}
          scroll={false}
          aria-current={item.active ? "true" : undefined}
          className={`flex h-[1.625rem] items-center gap-1.5 border-r border-line-strong px-2 text-xs font-medium last:border-r-0 ${item.active ? "bg-ink text-paper" : "text-ink-soft hover:bg-well"}`}
        >
          <Icon name={item.icon} size={13} />
          {item.label}
        </Link>
      ))}
    </div>
  );
}
