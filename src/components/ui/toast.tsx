"use client";

import { useSyncExternalStore } from "react";
import { Icon } from "@/components/ui/icons";

interface Toast {
  id: number;
  tone: "ok" | "bad" | "info";
  message: string;
}

let toasts: Toast[] = [];
let nextId = 1;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

function push(tone: Toast["tone"], message: string) {
  const id = nextId++;
  toasts = [...toasts.slice(-3), { id, tone, message }];
  emit();
  window.setTimeout(() => dismiss(id), tone === "bad" ? 9000 : 4500);
}

function dismiss(id: number) {
  toasts = toasts.filter((t) => t.id !== id);
  emit();
}

export const toast = {
  ok: (message: string) => push("ok", message),
  error: (message: string) => push("bad", message),
  info: (message: string) => push("info", message),
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const EMPTY: Toast[] = [];

/** Rückmeldungen zu Aktionen. Erfolg erscheint kurz, Fehler bleiben länger stehen. */
export function Toaster() {
  const items = useSyncExternalStore(subscribe, () => toasts, () => EMPTY);
  return (
    <div
      className="pointer-events-none fixed inset-x-0 bottom-0 z-[100] flex flex-col items-center gap-2 p-4 sm:items-end"
      style={{ paddingBottom: "calc(1rem + env(safe-area-inset-bottom, 0px))" }}
    >
      <div aria-live="polite" role="status" className="flex w-full max-w-sm flex-col gap-2">
        {items.map((t) => (
          <div
            key={t.id}
            className="pointer-events-auto flex animate-rise items-start gap-2.5 rounded-md border border-ink bg-ink px-3.5 py-2.5 text-sm text-paper shadow-overlay"
          >
            <span
              className={`mt-[5px] h-[7px] w-[7px] flex-none ${t.tone === "ok" ? "bg-[#6fd19d]" : t.tone === "bad" ? "bg-[#ff8a7a]" : "bg-[#8fa5f0]"}`}
              aria-hidden="true"
            />
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
              {t.tone === "bad" && <span className="sr-only">Fehler: </span>}
              {t.message}
            </span>
            <button type="button" onClick={() => dismiss(t.id)} className="-mr-1 flex-none rounded-sm p-0.5 text-ink-faint hover:text-paper" aria-label="Meldung schließen">
              <Icon name="close" size={14} />
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}
