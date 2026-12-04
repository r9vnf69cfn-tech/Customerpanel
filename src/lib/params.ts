// Hilfen für Adressparameter (Filter, Suche, Seitenzahl). Auf dem Server und im Browser nutzbar.

export type RawParams = Record<string, string | string[] | undefined>;

/** Einzelner Parameter, leere Werte gelten als nicht gesetzt. */
export function param(params: RawParams, key: string): string | undefined {
  const value = params[key];
  const single = Array.isArray(value) ? value[0] : value;
  const trimmed = single?.trim();
  return trimmed ? trimmed : undefined;
}

/** Parameter aus einer festen Auswahl; alles andere fällt auf den Standard zurück. */
export function paramOf<T extends string>(params: RawParams, key: string, allowed: readonly T[], fallback: T): T {
  const value = param(params, key);
  return value && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

export function pageParam(params: RawParams, key = "seite"): number {
  const n = Number(param(params, key));
  return Number.isInteger(n) && n > 0 && n < 100000 ? n : 1;
}

/** Baut eine Adresse aus den aktuellen Parametern und einer Änderung. `null` entfernt einen Parameter. */
export function hrefWith(pathname: string, params: RawParams, patch: Record<string, string | number | null | undefined> = {}): string {
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    const single = Array.isArray(value) ? value[0] : value;
    if (single && !(key in patch)) qs.set(key, single);
  }
  for (const [key, value] of Object.entries(patch)) {
    if (value !== null && value !== undefined && value !== "") qs.set(key, String(value));
  }
  const query = qs.toString();
  return query ? `${pathname}?${query}` : pathname;
}

/** Die Filterparameter als stabile Zeichenkette (ohne Seitenzahl) – für gespeicherte Ansichten. */
export function queryString(params: RawParams, ignore: string[] = ["seite"]): string {
  const qs = new URLSearchParams();
  for (const key of Object.keys(params).sort()) {
    if (ignore.includes(key)) continue;
    const value = param(params, key);
    if (value) qs.set(key, value);
  }
  return qs.toString();
}
