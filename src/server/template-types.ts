// Aufbau einer Arbeitsablauf-Vorlage. Eine Vorlage gehört zu einer Leistung und beschreibt,
// was aus dem Verkauf dieser Leistung entsteht: Briefingfragen, Material, Zugänge,
// Meilensteine, Aufgaben, Prüflisten und Freigaberegeln. Jede veröffentlichte Fassung ist
// unveränderlich; Aufträge merken sich die Fassung, mit der sie angelegt wurden.

export type QuestionType = "text" | "textarea" | "select" | "multiselect" | "number" | "date" | "yesno" | "url" | "file";

export const QUESTION_TYPE_LABELS: Record<QuestionType, string> = {
  text: "Kurzer Text",
  textarea: "Längerer Text",
  select: "Auswahl (eine)",
  multiselect: "Auswahl (mehrere)",
  number: "Zahl",
  date: "Datum",
  yesno: "Ja / Nein",
  url: "Internetadresse",
  file: "Datei-Upload",
};

export interface BriefingQuestion {
  key: string;
  /** Stabile fachliche Kennung. Fragen mit gleicher Kennung werden je Kunde nur einmal gestellt. */
  factKey?: string;
  label: string;
  help?: string;
  example?: string;
  type: QuestionType;
  options?: string[];
  required: boolean;
  /** Frage nur zeigen, wenn eine andere Frage einen bestimmten Wert hat. */
  dependsOn?: { key: string; equals: string[] };
}

export interface BriefingSection {
  key: string;
  title: string;
  description?: string;
  questions: BriefingQuestion[];
}

export interface MaterialDef {
  key: string;
  title: string;
  description?: string;
  required: boolean;
  /** Meilenstein, für den das Material gebraucht wird. */
  milestoneKey?: string;
  factKey?: string;
  /** Tage nach Auftragsstart, bis zu denen das Material vorliegen soll. */
  neededOffsetDays?: number;
}

export interface AccessDef {
  kind: string;
  label: string;
  required: boolean;
}

export interface MilestoneDef {
  key: string;
  title: string;
  /** Arbeitstage nach Auftragsstart. */
  offsetDays: number;
  customerVisible: boolean;
}

export interface TaskDef {
  key: string;
  title: string;
  description?: string;
  /** Wer übernimmt: Verantwortliche des Auftrags oder später zuzuweisen. */
  role: "LEAD" | "UNASSIGNED";
  offsetDays: number;
  estimateMinutes?: number;
  milestoneKey?: string;
  dependsOn?: string[];
  /** Material, ohne das die Aufgabe nicht begonnen werden kann. */
  blockedByMaterial?: string[];
  /** Zugänge, ohne die die Aufgabe nicht begonnen werden kann. */
  blockedByAccess?: string[];
  /** Aufgabe wartet auf das abgesendete Briefing. */
  needsBriefing?: boolean;
  checklist?: string[];
  customerVisible?: boolean;
}

export interface ChecklistDef {
  key: string;
  title: string;
  items: { key: string; title: string }[];
}

export interface RecurringTaskDef {
  key: string;
  title: string;
  /** Tag im Abrechnungszeitraum (1 = erster Tag). */
  dayOfPeriod: number;
  estimateMinutes?: number;
  checklist?: string[];
}

export interface ContentFieldDef {
  key: string;
  label: string;
  type: "text" | "longtext" | "image";
  example?: string;
  required: boolean;
}

export interface TemplateDefinition {
  briefing: BriefingSection[];
  materials: MaterialDef[];
  access: AccessDef[];
  milestones: MilestoneDef[];
  tasks: TaskDef[];
  checklists: ChecklistDef[];
  recurringTasks: RecurringTaskDef[];
  /** Standardfelder, die der Kunde je Unterseite liefert (Website). */
  pageFields: ContentFieldDef[];
  approval: {
    /** Tage bis zur Erinnerung an eine offene Freigabe. */
    reminderDays: number;
    /** Hinweistext, den der Kunde bei der Freigabe sieht. */
    note: string;
  };
  portalIntro: string;
}

export const EMPTY_TEMPLATE: TemplateDefinition = {
  briefing: [],
  materials: [],
  access: [],
  milestones: [],
  tasks: [],
  checklists: [],
  recurringTasks: [],
  pageFields: [],
  approval: { reminderDays: 2, note: "" },
  portalIntro: "",
};

/** Liest eine gespeicherte Definition und ergänzt fehlende Abschnitte. */
export function parseTemplate(raw: unknown): TemplateDefinition {
  const value = (raw && typeof raw === "object" ? raw : {}) as Partial<TemplateDefinition>;
  return {
    briefing: Array.isArray(value.briefing) ? value.briefing : [],
    materials: Array.isArray(value.materials) ? value.materials : [],
    access: Array.isArray(value.access) ? value.access : [],
    milestones: Array.isArray(value.milestones) ? value.milestones : [],
    tasks: Array.isArray(value.tasks) ? value.tasks : [],
    checklists: Array.isArray(value.checklists) ? value.checklists : [],
    recurringTasks: Array.isArray(value.recurringTasks) ? value.recurringTasks : [],
    pageFields: Array.isArray(value.pageFields) ? value.pageFields : [],
    approval: { ...EMPTY_TEMPLATE.approval, ...(value.approval ?? {}) },
    portalIntro: typeof value.portalIntro === "string" ? value.portalIntro : "",
  };
}

/** Prüft eine Vorlage auf Widersprüche, bevor sie veröffentlicht wird. */
export function validateTemplate(def: TemplateDefinition): string[] {
  const problems: string[] = [];
  const dup = (keys: string[], what: string) => {
    const seen = new Set<string>();
    for (const k of keys) {
      if (!k) problems.push(`${what}: Ein Eintrag hat keine Kennung.`);
      else if (seen.has(k)) problems.push(`${what}: Die Kennung „${k}“ kommt mehrfach vor.`);
      seen.add(k);
    }
  };
  const questions = def.briefing.flatMap((s) => s.questions);
  dup(def.briefing.map((s) => s.key), "Briefingabschnitte");
  dup(questions.map((q) => q.key), "Briefingfragen");
  dup(def.materials.map((m) => m.key), "Material");
  dup(def.milestones.map((m) => m.key), "Meilensteine");
  dup(def.tasks.map((t) => t.key), "Aufgaben");
  const questionKeys = new Set(questions.map((q) => q.key));
  const milestoneKeys = new Set(def.milestones.map((m) => m.key));
  const materialKeys = new Set(def.materials.map((m) => m.key));
  const taskKeys = new Set(def.tasks.map((t) => t.key));
  const accessKinds = new Set(def.access.map((a) => a.kind));
  for (const q of questions) {
    if (!q.label.trim()) problems.push(`Briefingfrage „${q.key}“ hat keinen Text.`);
    if ((q.type === "select" || q.type === "multiselect") && (!q.options || q.options.length < 2)) {
      problems.push(`Briefingfrage „${q.label}“ braucht mindestens zwei Auswahlmöglichkeiten.`);
    }
    if (q.dependsOn && !questionKeys.has(q.dependsOn.key)) problems.push(`Briefingfrage „${q.label}“ hängt von einer unbekannten Frage ab.`);
    if (q.dependsOn && q.dependsOn.key === q.key) problems.push(`Briefingfrage „${q.label}“ hängt von sich selbst ab.`);
  }
  for (const m of def.materials) {
    if (m.milestoneKey && !milestoneKeys.has(m.milestoneKey)) problems.push(`Material „${m.title}“ verweist auf einen unbekannten Meilenstein.`);
  }
  for (const t of def.tasks) {
    if (!t.title.trim()) problems.push(`Aufgabe „${t.key}“ hat keinen Titel.`);
    if (t.milestoneKey && !milestoneKeys.has(t.milestoneKey)) problems.push(`Aufgabe „${t.title}“ verweist auf einen unbekannten Meilenstein.`);
    for (const d of t.dependsOn ?? []) if (!taskKeys.has(d)) problems.push(`Aufgabe „${t.title}“ hängt von einer unbekannten Aufgabe ab.`);
    for (const m of t.blockedByMaterial ?? []) if (!materialKeys.has(m)) problems.push(`Aufgabe „${t.title}“ wartet auf unbekanntes Material.`);
    for (const a of t.blockedByAccess ?? []) if (!accessKinds.has(a)) problems.push(`Aufgabe „${t.title}“ wartet auf einen Zugang, der in der Vorlage nicht angefordert wird.`);
  }
  // Zirkuläre Abhängigkeiten zwischen Aufgaben
  const visiting = new Set<string>();
  const done = new Set<string>();
  const byKey = new Map(def.tasks.map((t) => [t.key, t]));
  const visit = (key: string): boolean => {
    if (done.has(key)) return false;
    if (visiting.has(key)) return true;
    visiting.add(key);
    for (const d of byKey.get(key)?.dependsOn ?? []) if (visit(d)) return true;
    visiting.delete(key);
    done.add(key);
    return false;
  };
  if (def.tasks.some((t) => visit(t.key))) problems.push("Aufgaben hängen im Kreis voneinander ab.");
  return [...new Set(problems)];
}

export interface DeliverableDef {
  key: string;
  title: string;
  kind: string;
  /** Feste Anzahl gleichartiger Liefergegenstände (z. B. sechs Unterseiten). */
  count?: number;
  /** true: je Mengeneinheit ein Liefergegenstand (z. B. je zusätzlicher Unterseite). */
  perUnit?: boolean;
  /** Vorgeschlagene Titel für die einzelnen Einheiten. */
  unitTitles?: string[];
}

export function parseDeliverables(raw: unknown): DeliverableDef[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((d): d is DeliverableDef => !!d && typeof d === "object" && typeof (d as DeliverableDef).title === "string");
}

export interface PaymentPlanStep {
  label: string;
  percentBp: number;
  /** ORDER_START: bei Auftragsstart · MILESTONE: bei erreichtem Meilenstein · DATE: Tage nach Start · COMPLETION: bei Abschluss */
  trigger: "ORDER_START" | "MILESTONE" | "DATE" | "COMPLETION";
  milestoneKey?: string;
  offsetDays?: number;
}

export function parsePaymentPlan(raw: unknown): PaymentPlanStep[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((s): s is PaymentPlanStep => !!s && typeof s === "object" && Number.isInteger((s as PaymentPlanStep).percentBp));
}

/** Prüft, ob ein Zahlungsplan vollständig ist. */
export function validatePaymentPlan(steps: PaymentPlanStep[]): string | null {
  if (steps.length === 0) return null;
  const total = steps.reduce((sum, s) => sum + s.percentBp, 0);
  if (total !== 10000) return `Der Zahlungsplan ergibt ${total / 100} % statt 100 %.`;
  if (steps.some((s) => s.percentBp <= 0)) return "Jeder Schritt des Zahlungsplans braucht einen Anteil über 0 %.";
  if (steps.some((s) => s.trigger === "MILESTONE" && !s.milestoneKey)) return "Ein Schritt des Zahlungsplans verweist auf keinen Meilenstein.";
  return null;
}

export const DEFAULT_PAYMENT_PLAN: PaymentPlanStep[] = [{ label: "Rechnung bei Abschluss", percentBp: 10000, trigger: "COMPLETION" }];
