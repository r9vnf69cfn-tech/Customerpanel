// Reine Logik des Briefings, die im Browser und auf dem Server gleich laufen muss:
// Sichtbarkeit bedingter Fragen und die Frage, ob eine Angabe als beantwortet gilt.
// Der Server entscheidet verbindlich (`src/server/onboarding.ts`); `tests/portal.test.ts`
// prüft, dass beide Seiten übereinstimmen.

export type PortalQuestionType = "text" | "textarea" | "select" | "multiselect" | "number" | "date" | "yesno" | "url" | "file";

export interface PortalQuestion {
  key: string;
  label: string;
  help?: string;
  example?: string;
  type: PortalQuestionType;
  options?: string[];
  required: boolean;
  dependsOn?: { key: string; equals: string[] };
  /** Leistungen, für die diese Angabe gebraucht wird. */
  sources: string[];
}

export interface PortalSection {
  key: string;
  title: string;
  description?: string;
  questions: PortalQuestion[];
}

export function isAnswered(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

/** Ist eine Frage bei den aktuellen Antworten sichtbar? */
export function isVisible(question: Pick<PortalQuestion, "dependsOn">, answers: ReadonlyMap<string, unknown> | Record<string, unknown>): boolean {
  if (!question.dependsOn) return true;
  const other = answers instanceof Map ? answers.get(question.dependsOn.key) : (answers as Record<string, unknown>)[question.dependsOn.key];
  const values = Array.isArray(other) ? other.map(String) : other === true ? ["ja"] : other === false ? ["nein"] : other === null || other === undefined ? [] : [String(other)];
  return question.dependsOn.equals.some((expected) => values.some((v) => v.toLowerCase() === expected.toLowerCase()));
}

/** Antwort als lesbarer Text (Dateien werden gesondert dargestellt). */
export function answerText(question: Pick<PortalQuestion, "type">, value: unknown): string {
  if (!isAnswered(value)) return "";
  if (question.type === "yesno") return value === true || String(value).toLowerCase() === "ja" ? "Ja" : "Nein";
  if (question.type === "date" && typeof value === "string") {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    return match ? `${match[3]}.${match[2]}.${match[1]}` : value;
  }
  if (question.type === "number" && typeof value === "number") return value.toLocaleString("de-DE");
  if (Array.isArray(value)) return value.map(String).join(", ");
  return String(value);
}

/** Dateikennungen einer Dateiantwort. */
export function fileIds(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : typeof value === "string" && value ? [value] : [];
}
