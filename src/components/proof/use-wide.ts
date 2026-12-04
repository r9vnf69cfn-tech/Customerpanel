"use client";

import { useSyncExternalStore } from "react";

const QUERY = "(min-width: 1024px)";

function subscribe(onChange: () => void) {
  const media = window.matchMedia(QUERY);
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
}

/**
 * Ob genug Breite für Entwurf und Kommentarspalte nebeneinander da ist (ab 1024 px). Bis der
 * Browser es weiß, gilt `assume` – in der Agenturoberfläche breit, im Portal schmal.
 */
export function useWide(assume: boolean): boolean {
  return useSyncExternalStore(
    subscribe,
    () => window.matchMedia(QUERY).matches,
    () => assume,
  );
}
