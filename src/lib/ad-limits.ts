// Grenzen der Werbeplattformen – die einzige Stelle, an der sie stehen. Textwerkstatt,
// Serverprüfung und Vorschau lesen ausschließlich von hier. Ändert eine Plattform ihre Grenzen,
// genügt die Anpassung in dieser Datei.

export interface TextLimit {
  /** Bezeichnung in der Oberfläche. */
  label: string;
  maxChars: number;
  /** Mindest- und Höchstzahl der Einträge je Anzeige. */
  min: number;
  max: number;
}

/** Responsive Suchanzeigen bei Google Ads. */
export const GOOGLE_SEARCH_LIMITS = {
  headline: { label: "Anzeigentitel", maxChars: 30, min: 3, max: 15 } satisfies TextLimit,
  description: { label: "Beschreibung", maxChars: 90, min: 2, max: 4 } satisfies TextLimit,
  path: { label: "Pfad", maxChars: 15, min: 0, max: 2 } satisfies TextLimit,
  keyword: { maxChars: 80, maxWords: 10 },
  finalUrl: { maxChars: 2048 },
} as const;

/** Anzeigen bei Meta (Feed). Längere Texte werden abgeschnitten, nicht abgelehnt. */
export const META_FEED_LIMITS = {
  primaryText: { label: "Primärer Text", maxChars: 125, min: 1, max: 5 } satisfies TextLimit,
  headline: { label: "Überschrift", maxChars: 40, min: 1, max: 5 } satisfies TextLimit,
  description: { label: "Beschreibung", maxChars: 30, min: 0, max: 5 } satisfies TextLimit,
} as const;

/** Stand, zu dem die Grenzen zuletzt gegen die Angaben der Plattformen geprüft wurden. */
export const AD_LIMITS_CHECKED = "November 2026";

/** Zeichen so zählen, wie ein Mensch sie sieht (Umlaute und Emojis zählen einfach). */
export function charCount(text: string): number {
  return [...text.trim()].length;
}

export interface CopyDraft {
  headlines: string[];
  descriptions: string[];
  path1: string;
  path2: string;
  finalUrl: string;
}

export interface CopyProblem {
  /** Feld im Formular, z. B. `headlines.2`, `path1`, `finalUrl` oder `headlines` für die Anzahl. */
  field: string;
  message: string;
}

export function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

/**
 * Prüft einen Anzeigentext gegen die Grenzen. `complete` verlangt zusätzlich die Mindestzahl an
 * Titeln und Beschreibungen sowie eine Zielseite – so, wie es vor einer Kundenfreigabe nötig ist.
 */
export function checkGoogleCopy(copy: CopyDraft, options: { complete?: boolean } = {}): CopyProblem[] {
  const L = GOOGLE_SEARCH_LIMITS;
  const problems: CopyProblem[] = [];
  const headlines = copy.headlines.map((h) => h.trim());
  const descriptions = copy.descriptions.map((d) => d.trim());
  headlines.forEach((h, i) => {
    if (charCount(h) > L.headline.maxChars) problems.push({ field: `headlines.${i}`, message: `${L.headline.label} ${i + 1} ist ${charCount(h) - L.headline.maxChars} Zeichen zu lang (höchstens ${L.headline.maxChars}).` });
  });
  descriptions.forEach((d, i) => {
    if (charCount(d) > L.description.maxChars) problems.push({ field: `descriptions.${i}`, message: `${L.description.label} ${i + 1} ist ${charCount(d) - L.description.maxChars} Zeichen zu lang (höchstens ${L.description.maxChars}).` });
  });
  const filledHeadlines = headlines.filter(Boolean);
  const filledDescriptions = descriptions.filter(Boolean);
  if (filledHeadlines.length > L.headline.max) problems.push({ field: "headlines", message: `Höchstens ${L.headline.max} ${L.headline.label}.` });
  if (filledDescriptions.length > L.description.max) problems.push({ field: "descriptions", message: `Höchstens ${L.description.max} Beschreibungen.` });
  const doubled = filledHeadlines.find((h, i) => filledHeadlines.findIndex((x) => x.toLowerCase() === h.toLowerCase()) !== i);
  if (doubled) problems.push({ field: "headlines", message: `Der Titel „${doubled}“ kommt doppelt vor.` });
  for (const key of ["path1", "path2"] as const) {
    const value = copy[key].trim();
    if (charCount(value) > L.path.maxChars) problems.push({ field: key, message: `Der Pfad ist ${charCount(value) - L.path.maxChars} Zeichen zu lang (höchstens ${L.path.maxChars}).` });
    if (/[\s/]/.test(value)) problems.push({ field: key, message: "Ein Pfad enthält weder Leerzeichen noch Schrägstriche." });
  }
  if (copy.path2.trim() && !copy.path1.trim()) problems.push({ field: "path1", message: "Bitte zuerst den ersten Pfad füllen." });
  const url = copy.finalUrl.trim();
  if (url && !isHttpUrl(url)) problems.push({ field: "finalUrl", message: "Bitte eine vollständige Adresse angeben, zum Beispiel https://www.beispiel.example/leistungen." });
  if (charCount(url) > L.finalUrl.maxChars) problems.push({ field: "finalUrl", message: "Die Adresse ist zu lang." });
  if (options.complete) {
    if (filledHeadlines.length < L.headline.min) problems.push({ field: "headlines", message: `Es fehlen ${L.headline.min - filledHeadlines.length} ${L.headline.label} (mindestens ${L.headline.min}).` });
    if (filledDescriptions.length < L.description.min) problems.push({ field: "descriptions", message: `Es fehlen ${L.description.min - filledDescriptions.length} Beschreibungen (mindestens ${L.description.min}).` });
    if (!url) problems.push({ field: "finalUrl", message: "Die Zielseite fehlt." });
  }
  return problems;
}

export type KeywordMatch = "BROAD" | "PHRASE" | "EXACT";

export interface Keyword {
  text: string;
  match: KeywordMatch;
}

export const KEYWORD_MATCH_LABEL: Record<KeywordMatch, string> = { BROAD: "weitgehend passend", PHRASE: "Wortgruppe", EXACT: "genau passend" };

/** Schreibweise wie im Werbekonto: "wortgruppe", [genau], sonst weitgehend passend. */
export function formatKeyword(keyword: Keyword): string {
  return keyword.match === "EXACT" ? `[${keyword.text}]` : keyword.match === "PHRASE" ? `"${keyword.text}"` : keyword.text;
}

/** Liest eine Zeile der Keywordliste. Liefert null für leere Zeilen und einen Fehlertext, wenn die Zeile nicht passt. */
export function parseKeywordLine(line: string): Keyword | { error: string } | null {
  const raw = line.trim();
  if (!raw) return null;
  let match: KeywordMatch = "BROAD";
  let text = raw;
  const exact = /^\[(.+)\]$/.exec(raw);
  const phrase = /^["„“](.+)["“”]$/.exec(raw);
  if (exact) {
    match = "EXACT";
    text = exact[1];
  } else if (phrase) {
    match = "PHRASE";
    text = phrase[1];
  }
  text = text.trim().replace(/\s+/g, " ").toLowerCase();
  if (!text) return null;
  if (/[!@%^*=;~`<>{}|]/.test(text)) return { error: `„${raw}“ enthält Zeichen, die in Keywords nicht erlaubt sind.` };
  if (charCount(text) > GOOGLE_SEARCH_LIMITS.keyword.maxChars) return { error: `„${text.slice(0, 30)}…“ ist länger als ${GOOGLE_SEARCH_LIMITS.keyword.maxChars} Zeichen.` };
  if (text.split(" ").length > GOOGLE_SEARCH_LIMITS.keyword.maxWords) return { error: `„${text.slice(0, 30)}…“ hat mehr als ${GOOGLE_SEARCH_LIMITS.keyword.maxWords} Wörter.` };
  return { text, match };
}

export function parseKeywords(raw: unknown): Keyword[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const e = entry as Record<string, unknown>;
    if (typeof e.text !== "string" || !e.text.trim()) return [];
    const match: KeywordMatch = e.match === "EXACT" || e.match === "PHRASE" ? e.match : "BROAD";
    return [{ text: e.text, match }];
  });
}
