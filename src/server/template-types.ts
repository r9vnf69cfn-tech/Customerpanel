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
    /** Enthaltene Korrekturrunden. Wird beim Veröffentlichen zur Vorgabe der verknüpften Leistungen; leer = Vorgabe der Leistung bleibt. */
    includedRevisions?: number | null;
    /** Wer beim Kunden freigibt: alle Kontakte mit Freigabebefugnis (Vorgabe) oder nur der Hauptansprechpartner. */
    approver?: "AUTHORIZED" | "PRIMARY";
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

// ── Bearbeitung von Vorlagen: Prüfung mit Fundstelle und Vergleich zweier Fassungen ─────────

export const APPROVER_LABELS: Record<NonNullable<TemplateDefinition["approval"]["approver"]>, string> = {
  AUTHORIZED: "Alle Kontakte mit Freigabebefugnis",
  PRIMARY: "Nur der Hauptansprechpartner",
};

export const TASK_ROLE_LABELS: Record<TaskDef["role"], string> = {
  LEAD: "Verantwortliche Person des Auftrags",
  UNASSIGNED: "Wird im Auftrag zugewiesen",
};

/** Zugangsarten, die eine Vorlage anfordern kann (Kennungen wie im Datenmodell). */
export const ACCESS_KIND_LABELS: Record<string, string> = {
  GOOGLE_ADS: "Google-Ads-Konto",
  META_BUSINESS: "Meta Business Manager",
  META_AD_ACCOUNT: "Meta-Werbekonto",
  GA4: "Google Analytics",
  GTM: "Google Tag Manager",
  SEARCH_CONSOLE: "Google Search Console",
  DOMAIN: "Domainverwaltung",
  HOSTING: "Hosting",
  CMS: "Redaktionssystem",
  OTHER: "Sonstiger Zugang",
};

export interface TemplateIssue {
  /** Fundstelle, z. B. "briefing.0.questions.2.key", "tasks.3.dependsOn" oder "approval.reminderDays". */
  path: string;
  message: string;
}

const KEY_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const FACT_PATTERN = /^[a-z0-9][a-z0-9_.-]{0,59}$/;

/** Macht aus einem Titel eine Kennung, die in `taken` noch nicht vorkommt. */
export function makeKey(title: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  const base =
    title
      .toLowerCase()
      .replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue").replace(/ß/g, "ss")
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 30) || "eintrag";
  let key = base;
  for (let n = 2; used.has(key); n++) key = `${base}_${n}`;
  return key;
}

/**
 * Prüft eine Vorlage und nennt zu jedem Fehler das Feld. Ein Entwurf darf Fehler enthalten;
 * veröffentlicht wird nur eine Fassung ohne Befund.
 */
export function templateIssues(def: TemplateDefinition): TemplateIssue[] {
  const issues: TemplateIssue[] = [];
  const add = (path: string, message: string) => issues.push({ path, message });
  const keys = (rows: { key: string }[], prefix: (i: number) => string, what: string) => {
    const seen = new Map<string, number>();
    rows.forEach((row, i) => {
      if (!row.key) add(`${prefix(i)}.key`, "Kennung fehlt.");
      else if (!KEY_PATTERN.test(row.key)) add(`${prefix(i)}.key`, "Nur Kleinbuchstaben, Ziffern, _ und -, höchstens 40 Zeichen.");
      else if (seen.has(row.key)) add(`${prefix(i)}.key`, `Die Kennung „${row.key}“ gibt es bei ${what} schon.`);
      else seen.set(row.key, i);
    });
  };

  keys(def.briefing, (i) => `briefing.${i}`, "den Abschnitten");
  const flat = def.briefing.flatMap((s, si) => s.questions.map((q, qi) => ({ q, path: `briefing.${si}.questions.${qi}` })));
  const questionSeen = new Map<string, string>();
  const factSeen = new Set<string>();
  const byQuestionKey = new Map(flat.map((f) => [f.q.key, f.q]));
  def.briefing.forEach((s, si) => {
    if (!s.title.trim()) add(`briefing.${si}.title`, "Der Abschnitt braucht eine Überschrift.");
  });
  for (const { q, path } of flat) {
    if (!q.key) add(`${path}.key`, "Kennung fehlt.");
    else if (!KEY_PATTERN.test(q.key)) add(`${path}.key`, "Nur Kleinbuchstaben, Ziffern, _ und -, höchstens 40 Zeichen.");
    else if (questionSeen.has(q.key)) add(`${path}.key`, `Die Kennung „${q.key}“ trägt schon eine andere Frage.`);
    else questionSeen.set(q.key, path);
    if (!q.label.trim()) add(`${path}.label`, "Die Frage braucht einen Text.");
    if (q.factKey) {
      if (!FACT_PATTERN.test(q.factKey)) add(`${path}.factKey`, "Nur Kleinbuchstaben, Ziffern, Punkt, _ und -, zum Beispiel brand.logo.");
      else if (factSeen.has(q.factKey)) add(`${path}.factKey`, `Die fachliche Kennung „${q.factKey}“ ist in dieser Vorlage schon vergeben.`);
      factSeen.add(q.factKey);
    }
    if (q.type === "select" || q.type === "multiselect") {
      const options = (q.options ?? []).map((o) => o.trim()).filter(Boolean);
      if (options.length < 2) add(`${path}.options`, "Mindestens zwei Auswahlmöglichkeiten, je Zeile eine.");
      else if (new Set(options.map((o) => o.toLowerCase())).size !== options.length) add(`${path}.options`, "Eine Auswahlmöglichkeit kommt doppelt vor.");
    }
    if (q.dependsOn) {
      const other = byQuestionKey.get(q.dependsOn.key);
      if (q.dependsOn.key === q.key) add(`${path}.dependsOn`, "Eine Frage kann nicht von sich selbst abhängen.");
      else if (!other) add(`${path}.dependsOn`, `Die Frage „${q.dependsOn.key}“, von der diese abhängt, gibt es nicht (mehr).`);
      else if (other.type === "file" || other.type === "textarea") add(`${path}.dependsOn`, "Abhängig machen lässt sich nur von Auswahl-, Ja/Nein-, Zahl- oder kurzen Textfragen.");
      else if (q.dependsOn.equals.filter((v) => v.trim()).length === 0) add(`${path}.dependsOn`, "Bitte angeben, bei welcher Antwort die Frage erscheint.");
      else if ((other.type === "select" || other.type === "multiselect") && q.dependsOn.equals.some((v) => !(other.options ?? []).some((o) => o.toLowerCase() === v.toLowerCase()))) {
        add(`${path}.dependsOn`, "Die Bedingung nennt eine Antwort, die die andere Frage nicht anbietet.");
      } else if (other.type === "yesno" && q.dependsOn.equals.some((v) => !["ja", "nein"].includes(v.toLowerCase()))) add(`${path}.dependsOn`, "Bei einer Ja/Nein-Frage ist die Bedingung „ja“ oder „nein“.");
    }
  }
  // Fragen, die sich gegenseitig bedingen, würden nie erscheinen.
  for (const { q, path } of flat) {
    const trail = new Set<string>([q.key]);
    let current = q.dependsOn ? byQuestionKey.get(q.dependsOn.key) : undefined;
    while (current && current.key !== q.key && !trail.has(current.key)) {
      trail.add(current.key);
      current = current.dependsOn ? byQuestionKey.get(current.dependsOn.key) : undefined;
    }
    if (current && current.key === q.key && q.dependsOn && q.dependsOn.key !== q.key) add(`${path}.dependsOn`, "Diese Frage und ihre Bedingung hängen im Kreis voneinander ab.");
  }

  keys(def.milestones, (i) => `milestones.${i}`, "den Meilensteinen");
  const milestoneKeys = new Set(def.milestones.map((m) => m.key));
  def.milestones.forEach((m, i) => {
    if (!m.title.trim()) add(`milestones.${i}.title`, "Der Meilenstein braucht einen Namen.");
    if (!Number.isInteger(m.offsetDays) || m.offsetDays < 0 || m.offsetDays > 730) add(`milestones.${i}.offsetDays`, "Arbeitstage nach Auftragsstart: 0 bis 730.");
  });

  keys(def.materials, (i) => `materials.${i}`, "dem Material");
  const materialKeys = new Set(def.materials.map((m) => m.key));
  def.materials.forEach((m, i) => {
    if (!m.title.trim()) add(`materials.${i}.title`, "Bitte benennen, was der Kunde liefern soll.");
    if (m.milestoneKey && !milestoneKeys.has(m.milestoneKey)) add(`materials.${i}.milestoneKey`, "Diesen Meilenstein gibt es nicht (mehr).");
    if (m.factKey && !FACT_PATTERN.test(m.factKey)) add(`materials.${i}.factKey`, "Nur Kleinbuchstaben, Ziffern, Punkt, _ und -, zum Beispiel brand.logo.");
    if (m.neededOffsetDays !== undefined && (!Number.isInteger(m.neededOffsetDays) || m.neededOffsetDays < 0 || m.neededOffsetDays > 730)) add(`materials.${i}.neededOffsetDays`, "Arbeitstage nach Auftragsstart: 0 bis 730.");
  });

  const accessSeen = new Set<string>();
  def.access.forEach((a, i) => {
    if (!a.kind) add(`access.${i}.kind`, "Bitte die Art des Zugangs wählen.");
    else if (accessSeen.has(a.kind)) add(`access.${i}.kind`, "Diese Art von Zugang wird schon angefordert.");
    accessSeen.add(a.kind);
    if (!a.label.trim()) add(`access.${i}.label`, "Bitte benennen, welcher Zugang gebraucht wird.");
  });

  keys(def.tasks, (i) => `tasks.${i}`, "den Aufgaben");
  const taskByKey = new Map(def.tasks.map((t) => [t.key, t]));
  def.tasks.forEach((t, i) => {
    const path = `tasks.${i}`;
    if (!t.title.trim()) add(`${path}.title`, "Die Aufgabe braucht einen Titel.");
    if (!Number.isInteger(t.offsetDays) || t.offsetDays < 0 || t.offsetDays > 730) add(`${path}.offsetDays`, "Arbeitstage nach Auftragsstart: 0 bis 730.");
    if (t.estimateMinutes !== undefined && (!Number.isInteger(t.estimateMinutes) || t.estimateMinutes < 0 || t.estimateMinutes > 60000)) add(`${path}.estimateMinutes`, "Zeitansatz zwischen 0 und 1.000 Stunden.");
    if (t.milestoneKey && !milestoneKeys.has(t.milestoneKey)) add(`${path}.milestoneKey`, "Diesen Meilenstein gibt es nicht (mehr).");
    const deps = t.dependsOn ?? [];
    if (deps.includes(t.key)) add(`${path}.dependsOn`, "Eine Aufgabe kann nicht auf sich selbst warten.");
    else if (deps.some((d) => !taskByKey.has(d))) add(`${path}.dependsOn`, "Eine Vorgängeraufgabe gibt es nicht (mehr).");
    else {
      // Kreis: führt ein Weg über die Vorgänger zurück zu dieser Aufgabe?
      const stack = [...deps];
      const seen = new Set<string>();
      let cycle = false;
      while (stack.length && !cycle) {
        const key = stack.pop()!;
        if (key === t.key) cycle = true;
        else if (!seen.has(key)) {
          seen.add(key);
          stack.push(...(taskByKey.get(key)?.dependsOn ?? []));
        }
      }
      if (cycle) add(`${path}.dependsOn`, "Die Vorgänger führen im Kreis zu dieser Aufgabe zurück.");
    }
    if ((t.blockedByMaterial ?? []).some((m) => !materialKeys.has(m))) add(`${path}.blockedByMaterial`, "Dieses Material fordert die Vorlage nicht (mehr) an.");
    if ((t.blockedByAccess ?? []).some((a) => !accessSeen.has(a))) add(`${path}.blockedByAccess`, "Diesen Zugang fordert die Vorlage nicht (mehr) an.");
    if (t.needsBriefing && flat.length === 0) add(`${path}.needsBriefing`, "Die Vorlage hat keine Briefingfragen, auf die die Aufgabe warten könnte.");
  });

  keys(def.checklists, (i) => `checklists.${i}`, "den Prüflisten");
  def.checklists.forEach((list, i) => {
    if (!list.title.trim()) add(`checklists.${i}.title`, "Die Prüfliste braucht einen Namen.");
    keys(list.items, (j) => `checklists.${i}.items.${j}`, "den Punkten dieser Liste");
    list.items.forEach((item, j) => {
      if (!item.title.trim()) add(`checklists.${i}.items.${j}.title`, "Der Prüfpunkt braucht einen Text.");
    });
  });

  if (!Number.isInteger(def.approval.reminderDays) || def.approval.reminderDays < 1 || def.approval.reminderDays > 60) add("approval.reminderDays", "Zwischen 1 und 60 Tagen.");
  const revisions = def.approval.includedRevisions;
  if (revisions !== undefined && revisions !== null && (!Number.isInteger(revisions) || revisions < 0 || revisions > 50)) add("approval.includedRevisions", "Zwischen 0 und 50 Korrekturrunden.");
  return issues;
}

export interface DiffEntry {
  key: string;
  title: string;
  /** Bei geänderten Einträgen: was sich geändert hat, in Worten. */
  details?: string[];
}
export interface DiffGroup {
  area: "briefing" | "materials" | "access" | "milestones" | "tasks" | "checklists" | "approval";
  label: string;
  added: DiffEntry[];
  removed: DiffEntry[];
  changed: DiffEntry[];
}

function listDiff<T>(before: T[], after: T[], keyOf: (row: T) => string, titleOf: (row: T) => string, facts: (row: T) => Record<string, string>): Pick<DiffGroup, "added" | "removed" | "changed"> {
  const old = new Map(before.map((row) => [keyOf(row), row]));
  const now = new Map(after.map((row) => [keyOf(row), row]));
  const added = after.filter((row) => !old.has(keyOf(row))).map((row) => ({ key: keyOf(row), title: titleOf(row) }));
  const removed = before.filter((row) => !now.has(keyOf(row))).map((row) => ({ key: keyOf(row), title: titleOf(row) }));
  const changed: DiffEntry[] = [];
  for (const row of after) {
    const prev = old.get(keyOf(row));
    if (!prev) continue;
    const a = facts(prev);
    const b = facts(row);
    const details = Object.keys(b).filter((name) => a[name] !== b[name]).map((name) => `${name}: ${a[name] || "–"} → ${b[name] || "–"}`);
    if (details.length) changed.push({ key: keyOf(row), title: titleOf(row), details });
  }
  const orderBefore = before.map(keyOf).filter((k) => now.has(k)).join("|");
  const orderAfter = after.map(keyOf).filter((k) => old.has(k)).join("|");
  if (orderBefore !== orderAfter) changed.push({ key: "#reihenfolge", title: "Reihenfolge geändert" });
  return { added, removed, changed };
}

const yes = (v: unknown) => (v ? "ja" : "nein");
const hours = (minutes: number | undefined) => (minutes === undefined ? "" : `${(minutes / 60).toLocaleString("de-DE", { maximumFractionDigits: 2 })} Std.`);

/** Was sich zwischen zwei Fassungen einer Vorlage ändert – nur Bereiche mit Unterschied. */
export function diffTemplates(before: TemplateDefinition, after: TemplateDefinition): DiffGroup[] {
  const questions = (def: TemplateDefinition) => def.briefing.flatMap((s) => s.questions.map((q) => ({ ...q, section: s.title })));
  const groups: DiffGroup[] = [
    {
      area: "briefing",
      label: "Briefingfragen",
      ...listDiff(questions(before), questions(after), (q) => q.key, (q) => q.label, (q) => ({
        Frage: q.label,
        Abschnitt: q.section,
        Feldtyp: QUESTION_TYPE_LABELS[q.type] ?? q.type,
        Pflicht: yes(q.required),
        Auswahl: (q.options ?? []).join(", "),
        Bedingung: q.dependsOn ? `${q.dependsOn.key} = ${q.dependsOn.equals.join(" oder ")}` : "",
        Hilfetext: q.help ?? "",
        Beispiel: q.example ?? "",
        "Fachliche Kennung": q.factKey ?? "",
      })),
    },
    {
      area: "materials",
      label: "Material",
      ...listDiff(before.materials, after.materials, (m) => m.key, (m) => m.title, (m) => ({
        Titel: m.title,
        Beschreibung: m.description ?? "",
        Pflicht: yes(m.required),
        Meilenstein: m.milestoneKey ?? "",
        "Fällig nach": m.neededOffsetDays === undefined ? "" : `${m.neededOffsetDays} Arbeitstagen`,
        "Fachliche Kennung": m.factKey ?? "",
      })),
    },
    {
      area: "access",
      label: "Zugänge",
      ...listDiff(before.access, after.access, (a) => a.kind, (a) => a.label, (a) => ({ Bezeichnung: a.label, Pflicht: yes(a.required) })),
    },
    {
      area: "milestones",
      label: "Meilensteine",
      ...listDiff(before.milestones, after.milestones, (m) => m.key, (m) => m.title, (m) => ({ Name: m.title, Termin: `${m.offsetDays} Arbeitstage nach Start`, "Für Kunden sichtbar": yes(m.customerVisible) })),
    },
    {
      area: "tasks",
      label: "Aufgaben",
      ...listDiff(before.tasks, after.tasks, (t) => t.key, (t) => t.title, (t) => ({
        Titel: t.title,
        Beschreibung: t.description ?? "",
        Zuständig: TASK_ROLE_LABELS[t.role] ?? t.role,
        Frist: `${t.offsetDays} Arbeitstage nach Start`,
        Zeitansatz: hours(t.estimateMinutes),
        Meilenstein: t.milestoneKey ?? "",
        Vorgänger: (t.dependsOn ?? []).join(", "),
        "Wartet auf Material": (t.blockedByMaterial ?? []).join(", "),
        "Wartet auf Zugang": (t.blockedByAccess ?? []).join(", "),
        "Wartet auf Briefing": yes(t.needsBriefing),
        Prüfpunkte: (t.checklist ?? []).join(" · "),
        "Für Kunden sichtbar": yes(t.customerVisible),
      })),
    },
    {
      area: "checklists",
      label: "Prüflisten",
      ...listDiff(
        before.checklists.flatMap((l) => l.items.map((i) => ({ key: `${l.key}/${i.key}`, title: `${l.title}: ${i.title}` }))),
        after.checklists.flatMap((l) => l.items.map((i) => ({ key: `${l.key}/${i.key}`, title: `${l.title}: ${i.title}` }))),
        (i) => i.key,
        (i) => i.title,
        (i) => ({ Text: i.title }),
      ),
    },
  ];
  const approvalFacts = (def: TemplateDefinition) => ({
    "Enthaltene Korrekturrunden": def.approval.includedRevisions === undefined || def.approval.includedRevisions === null ? "" : String(def.approval.includedRevisions),
    "Freigabe durch": APPROVER_LABELS[def.approval.approver ?? "AUTHORIZED"],
    "Erinnerung an offene Freigaben": `nach ${def.approval.reminderDays} Tagen`,
    "Hinweis bei der Freigabe": def.approval.note,
    "Einleitung im Kundenportal": def.portalIntro,
  });
  const a = approvalFacts(before);
  const b = approvalFacts(after);
  const details = (Object.keys(b) as (keyof typeof b)[]).filter((name) => a[name] !== b[name]).map((name) => `${name}: ${a[name] || "–"} → ${b[name] || "–"}`);
  groups.push({ area: "approval", label: "Freigabe und Fristen", added: [], removed: [], changed: details.length ? [{ key: "approval", title: "Freigaberegeln", details }] : [] });
  return groups.filter((g) => g.added.length + g.removed.length + g.changed.length > 0);
}
