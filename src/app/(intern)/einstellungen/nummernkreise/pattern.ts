// Vorschau eines Nummernmusters im Browser. Entspricht `renderNumber` und `validatePattern`
// aus `@/lib/numbering` (dort serverseitig); geprüft und gespeichert wird immer auf dem Server.

export function renderPattern(pattern: string, value: number, year: number): string {
  return pattern
    .replace(/\{JJJJ\}/g, String(year))
    .replace(/\{JJ\}/g, String(year).slice(2))
    .replace(/\{(0+)\}/g, (_, zeros: string) => String(value).padStart(zeros.length, "0"));
}

export function patternProblem(pattern: string): string | null {
  const counters = pattern.match(/\{0+\}/g) ?? [];
  if (counters.length !== 1) return "Das Muster braucht genau einen Zähler, zum Beispiel {0000}.";
  if (/[{}]/.test(pattern.replace(/\{JJJJ\}|\{JJ\}|\{0+\}/g, ""))) return "Unbekannter Platzhalter. Erlaubt sind {JJJJ}, {JJ} und {0000}.";
  if (pattern.length > 40) return "Das Muster ist zu lang.";
  return null;
}
