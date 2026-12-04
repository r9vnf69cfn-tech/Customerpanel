"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState, useTransition, type ReactNode } from "react";
import { Spinner } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { toast } from "@/components/ui/toast";
import { ACCESS_KIND } from "@/lib/labels";
import {
  APPROVER_LABELS,
  QUESTION_TYPE_LABELS,
  TASK_ROLE_LABELS,
  makeKey,
  templateIssues,
  type BriefingQuestion,
  type MaterialDef,
  type QuestionType,
  type TaskDef,
  type TemplateDefinition,
} from "@/server/template-types";
import { saveTemplateDraftAction } from "../actions";

// Editor einer Arbeitsablauf-Vorlage. Gearbeitet wird im Browser an einer Kopie; „Entwurf
// speichern“ schreibt sie als Entwurf der nächsten Fassung. Geprüft wird laufend mit derselben
// Funktion wie auf dem Server – Fehler stehen am Feld und als Zahl am Bereich.

type Area = "briefing" | "materials" | "access" | "milestones" | "tasks" | "checklists" | "approval";
const AREAS: { key: Area; label: string }[] = [
  { key: "briefing", label: "Briefing" },
  { key: "materials", label: "Material" },
  { key: "access", label: "Zugänge" },
  { key: "milestones", label: "Meilensteine" },
  { key: "tasks", label: "Aufgaben" },
  { key: "checklists", label: "Prüflisten" },
  { key: "approval", label: "Freigabe und Fristen" },
];

interface EditorProps {
  templateId: string;
  initial: TemplateDefinition;
  /** Fassung des Entwurfs, auf der die Bearbeitung aufsetzt; null = es gibt noch keinen Entwurf. */
  draftVersion: number | null;
  /** Kennungen der veröffentlichten Fassung – sie bleiben stabil. */
  publishedKeys: string[];
  services: { name: string; includedRevisions: number }[];
}

type Errors = Map<string, string>;

function L({ label, error, hint, children, className }: { label: string; error?: string; hint?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <label className={`block min-w-0 ${className ?? ""}`}>
      <span className="mb-1 block text-sm font-medium text-ink-soft">{label}</span>
      {children}
      {error ? (
        <span role="alert" className="mt-1 block text-xs font-medium text-red">
          {error}
        </span>
      ) : hint ? (
        <span className="mt-1 block text-xs text-ink-mute">{hint}</span>
      ) : null}
    </label>
  );
}

function Check({ label, checked, onChange, hint }: { label: string; checked: boolean; onChange: (v: boolean) => void; hint?: string }) {
  return (
    <label className="flex min-w-0 items-start gap-2.5">
      <input type="checkbox" className="check mt-[3px]" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span className="min-w-0 text-base text-ink">
        {label}
        {hint && <span className="block text-xs text-ink-mute">{hint}</span>}
      </span>
    </label>
  );
}

function Num({ value, onChange, invalid, placeholder }: { value: number | undefined | null; onChange: (v: number | undefined) => void; invalid?: boolean; placeholder?: string }) {
  return (
    <input
      className="input num"
      inputMode="numeric"
      placeholder={placeholder}
      aria-invalid={invalid || undefined}
      value={value === undefined || value === null || Number.isNaN(value) ? "" : String(value)}
      onChange={(e) => {
        const raw = e.target.value.replace(/[^\d]/g, "");
        onChange(raw === "" ? undefined : Number(raw));
      }}
    />
  );
}

/** Auswahl mehrerer Einträge als Liste von Kästchen. */
function Picks({ label, options, value, onChange, error, empty }: { label: string; options: { key: string; label: string }[]; value: string[]; onChange: (v: string[]) => void; error?: string; empty: string }) {
  const unknown = value.filter((v) => !options.some((o) => o.key === v));
  return (
    <fieldset className="min-w-0">
      <legend className="mb-1 text-sm font-medium text-ink-soft">{label}</legend>
      {options.length === 0 && unknown.length === 0 ? (
        <p className="text-sm text-ink-mute">{empty}</p>
      ) : (
        <div className="scrollbar-thin max-h-40 space-y-1 overflow-y-auto rounded-sm border border-line bg-sheet px-2.5 py-2">
          {options.map((o) => (
            <label key={o.key} className="flex items-start gap-2 text-sm">
              <input type="checkbox" className="check mt-[2px]" checked={value.includes(o.key)} onChange={(e) => onChange(e.target.checked ? [...value, o.key] : value.filter((v) => v !== o.key))} />
              <span className="min-w-0 [overflow-wrap:anywhere]">{o.label}</span>
            </label>
          ))}
          {unknown.map((key) => (
            <label key={key} className="flex items-start gap-2 text-sm text-red">
              <input type="checkbox" className="check mt-[2px]" checked onChange={() => onChange(value.filter((v) => v !== key))} />
              <span className="min-w-0 [overflow-wrap:anywhere]">{key} (gibt es nicht mehr)</span>
            </label>
          ))}
        </div>
      )}
      {error && (
        <p role="alert" className="mt-1 text-xs font-medium text-red">
          {error}
        </p>
      )}
    </fieldset>
  );
}

function KeyField({ value, locked, error, onChange }: { value: string; locked: boolean; error?: string; onChange: (v: string) => void }) {
  return (
    <L label="Kennung" error={error} hint={locked ? "Veröffentlicht – bleibt stabil, damit bestehende Aufträge zugeordnet bleiben." : "Wird aus dem Titel gebildet; Kleinbuchstaben, Ziffern, _ und -."}>
      <input className="input font-mono text-sm" value={value} readOnly={locked} aria-invalid={error ? true : undefined} onChange={(e) => onChange(e.target.value.toLowerCase())} />
    </L>
  );
}

interface RowsProps<T> {
  items: T[];
  onChange: (items: T[]) => void;
  /** Fundstelle der Liste, z. B. "tasks" – Zeile i hat "tasks.i". */
  path: string;
  errors: Errors;
  noun: string;
  summary: (item: T, index: number) => { title: string; meta?: ReactNode };
  body?: (item: T, index: number, set: (patch: Partial<T>) => void) => ReactNode;
  /** Einzeilige Bearbeitung statt aufklappbarer Zeile. */
  inline?: (item: T, index: number, set: (patch: Partial<T>) => void) => ReactNode;
  create: () => T;
  addLabel: string;
  empty: string;
  onRemove?: (item: T) => void;
}

/** Sortierbare Liste: Ziehen am Griff oder ↑/↓ (auch Alt+Pfeil auf dem Griff). */
function Rows<T>({ items, onChange, path, errors, noun, summary, body, inline, create, addLabel, empty, onRemove }: RowsProps<T>) {
  const [open, setOpen] = useState<number | null>(null);
  const [drag, setDrag] = useState<number | null>(null);
  const [over, setOver] = useState<number | null>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const move = (from: number, to: number) => {
    if (to < 0 || to >= items.length || from === to) return;
    const next = [...items];
    const [row] = next.splice(from, 1);
    next.splice(to, 0, row);
    onChange(next);
    setOpen((o) => (o === from ? to : o === null ? null : from < o && to >= o ? o - 1 : from > o && to <= o ? o + 1 : o));
    requestAnimationFrame(() => listRef.current?.querySelector<HTMLButtonElement>(`[data-grip="${to}"]`)?.focus());
  };
  const rowErrors = (index: number) => [...errors.keys()].filter((p) => p.startsWith(`${path}.${index}.`)).length;
  return (
    <div>
      {items.length === 0 ? (
        <p className="border-y border-line py-4 text-sm text-ink-mute">{empty}</p>
      ) : (
        <ul ref={listRef} className="border-b border-line">
          {items.map((item, index) => {
            const s = summary(item, index);
            const isOpen = open === index;
            const set = (patch: Partial<T>) => onChange(items.map((row, i) => (i === index ? { ...row, ...patch } : row)));
            const bad = rowErrors(index);
            return (
              <li
                key={index}
                className={`border-t border-line ${over === index && drag !== null && drag !== index ? "bg-cobalt-wash" : ""} ${drag === index ? "opacity-50" : ""}`}
                onDragOver={(e) => {
                  if (drag === null) return;
                  e.preventDefault();
                  setOver(index);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  if (drag !== null) move(drag, index);
                  setDrag(null);
                  setOver(null);
                }}
              >
                <div className="flex items-center gap-1 py-1.5">
                  <button
                    type="button"
                    data-grip={index}
                    draggable
                    onDragStart={(e) => {
                      setDrag(index);
                      e.dataTransfer.effectAllowed = "move";
                      e.dataTransfer.setData("text/plain", String(index));
                    }}
                    onDragEnd={() => {
                      setDrag(null);
                      setOver(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.altKey && e.key === "ArrowUp") {
                        e.preventDefault();
                        move(index, index - 1);
                      } else if (e.altKey && e.key === "ArrowDown") {
                        e.preventDefault();
                        move(index, index + 1);
                      }
                    }}
                    className="btn btn-quiet btn-icon btn-sm flex-none cursor-grab text-ink-faint"
                    aria-label={`${noun} ${index + 1} verschieben: ziehen oder Alt mit Pfeiltaste`}
                    title="Ziehen oder Alt + Pfeiltaste"
                  >
                    <Icon name="grip" size={14} />
                  </button>
                  {inline ? (
                    <div className="min-w-0 flex-1">{inline(item, index, set)}</div>
                  ) : (
                    <button type="button" className="flex min-w-0 flex-1 items-baseline gap-x-3 py-1 text-left" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : index)}>
                      <span className={`min-w-0 flex-1 [overflow-wrap:anywhere] ${s.title.trim() ? "text-ink" : "text-ink-faint"} ${isOpen ? "font-semibold" : ""}`}>{s.title.trim() || "(ohne Titel)"}</span>
                      {s.meta && <span className="hidden flex-none text-sm text-ink-mute sm:inline">{s.meta}</span>}
                      {bad > 0 && <span className="flex-none text-xs font-semibold text-red">{bad === 1 ? "1 Fehler" : `${bad} Fehler`}</span>}
                    </button>
                  )}
                  <button type="button" className="btn btn-quiet btn-icon btn-sm flex-none" onClick={() => move(index, index - 1)} disabled={index === 0} aria-label={`${noun} ${index + 1} nach oben`}>
                    <Icon name="chevron-up" size={14} />
                  </button>
                  <button type="button" className="btn btn-quiet btn-icon btn-sm flex-none" onClick={() => move(index, index + 1)} disabled={index === items.length - 1} aria-label={`${noun} ${index + 1} nach unten`}>
                    <Icon name="chevron-down" size={14} />
                  </button>
                  <button
                    type="button"
                    className="btn btn-quiet btn-icon btn-sm flex-none"
                    aria-label={`${noun} ${index + 1} entfernen`}
                    onClick={() => {
                      onRemove?.(item);
                      onChange(items.filter((_, i) => i !== index));
                      setOpen((o) => (o === index ? null : o !== null && o > index ? o - 1 : o));
                    }}
                  >
                    <Icon name="trash" size={14} />
                  </button>
                </div>
                {!inline && isOpen && body && <div className="mb-3 ml-1 border-l-2 border-line-strong pb-1 pl-3 sm:ml-8 sm:pl-4">{body(item, index, set)}</div>}
              </li>
            );
          })}
        </ul>
      )}
      <button
        type="button"
        className="btn btn-secondary btn-sm mt-3"
        onClick={() => {
          onChange([...items, create()]);
          setOpen(items.length);
        }}
      >
        <Icon name="plus" size={14} />
        {addLabel}
      </button>
    </div>
  );
}

const lines = (value: string) => value.split("\n");
const cleanLines = (rows: string[] | undefined) => (rows ?? []).join("\n");
const hoursText = (minutes: number | undefined) => (minutes === undefined ? "" : (minutes / 60).toLocaleString("de-DE", { maximumFractionDigits: 2, useGrouping: false }));

export function TemplateEditor({ templateId, initial, draftVersion, publishedKeys, services }: EditorProps) {
  const [def, setDef] = useState<TemplateDefinition>(initial);
  const [version, setVersion] = useState<number | null>(draftVersion);
  const [dirty, setDirty] = useState(false);
  const [area, setArea] = useState<Area>("briefing");
  const [pending, startTransition] = useTransition();
  // Wird der Entwurf an anderer Stelle verworfen oder veröffentlicht, setzt die nächste Speicherung neu auf.
  const [seenDraft, setSeenDraft] = useState(draftVersion);
  if (seenDraft !== draftVersion) {
    setSeenDraft(draftVersion);
    if (draftVersion === null && version !== null) {
      setVersion(null);
      if (!dirty) setDef(initial);
    }
  }
  const published = useMemo(() => new Set(publishedKeys), [publishedKeys]);
  // In dieser Sitzung angelegte Einträge: Ihre Kennung bleibt änderbar, auch wenn sie (noch) mit einer veröffentlichten kollidiert.
  const [created, setCreated] = useState<Set<string>>(new Set());
  // Kennungen, die noch dem Titel folgen (neu angelegte Einträge).
  const auto = useRef(new Set<string>());

  const issues = useMemo(() => templateIssues(def), [def]);
  const errors: Errors = useMemo(() => {
    const map = new Map<string, string>();
    for (const issue of issues) if (!map.has(issue.path)) map.set(issue.path, issue.message);
    return map;
  }, [issues]);
  const areaErrors = (key: Area) => issues.filter((i) => i.path.startsWith(`${key}.`)).length;

  const change = (patch: Partial<TemplateDefinition>) => {
    setDef((d) => ({ ...d, ...patch }));
    setDirty(true);
  };

  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  const save = () => {
    startTransition(async () => {
      const result = await saveTemplateDraftAction({ templateId, version, definition: def });
      if (!result.ok) {
        toast.error(result.error);
        return;
      }
      setVersion(result.data?.lockVersion ?? null);
      setDirty(false);
      if (result.message) (result.data?.issues.length ? toast.info : toast.ok)(result.message);
    });
  };

  // ── Kennungen: neue folgen dem Titel; Verweise wandern mit ────────────────
  const allQuestions = def.briefing.flatMap((s) => s.questions);
  const taken = (kind: "question" | "material" | "milestone" | "task" | "section" | "checklist"): string[] =>
    kind === "question" ? allQuestions.map((q) => q.key) : kind === "material" ? def.materials.map((m) => m.key) : kind === "milestone" ? def.milestones.map((m) => m.key) : kind === "task" ? def.tasks.map((t) => t.key) : kind === "section" ? def.briefing.map((s) => s.key) : def.checklists.map((c) => c.key);
  const fresh = (kind: Parameters<typeof taken>[0], title: string) => {
    const key = makeKey(title, taken(kind));
    auto.current.add(`${kind}:${key}`);
    setCreated((c) => new Set(c).add(`${kind}:${key}`));
    return key;
  };
  type Keyed = { key: string };
  /** Benennt genau diesen Eintrag um. Verweise wandern nur mit, wenn die alte Kennung eindeutig war. */
  const rename = (kind: "question" | "material" | "milestone" | "task", target: Keyed, to: string) => {
    const from = target.key;
    if (from === to) return;
    const unique = taken(kind).filter((k) => k === from).length === 1;
    setDirty(true);
    setCreated((c) => {
      if (!c.has(`${kind}:${from}`)) return c;
      const next = new Set(c);
      next.delete(`${kind}:${from}`);
      next.add(`${kind}:${to}`);
      return next;
    });
    setDef((d) => {
      const ref = (key: string | undefined) => unique && key === from;
      const swap = (list: string[] | undefined) => (list && unique ? list.map((k) => (k === from ? to : k)) : list);
      const own = <T extends Keyed>(row: T): T => (row === target ? { ...row, key: to } : row);
      if (kind === "question") {
        return { ...d, briefing: d.briefing.map((s) => ({ ...s, questions: s.questions.map((q) => ({ ...own(q), ...(q.dependsOn && ref(q.dependsOn.key) ? { dependsOn: { ...q.dependsOn, key: to } } : {}) })) })) };
      }
      if (kind === "material") return { ...d, materials: d.materials.map(own), tasks: d.tasks.map((t) => ({ ...t, ...(t.blockedByMaterial ? { blockedByMaterial: swap(t.blockedByMaterial) } : {}) })) };
      if (kind === "milestone") {
        return {
          ...d,
          milestones: d.milestones.map(own),
          materials: d.materials.map((m) => (ref(m.milestoneKey) ? { ...m, milestoneKey: to } : m)),
          tasks: d.tasks.map((t) => (ref(t.milestoneKey) ? { ...t, milestoneKey: to } : t)),
        };
      }
      return { ...d, tasks: d.tasks.map((t) => ({ ...own(t), ...(t.dependsOn ? { dependsOn: swap(t.dependsOn) } : {}) })) };
    });
  };
  /** Beim Verlassen des Titelfelds: Kennung eines neuen Eintrags an den Titel anpassen. */
  const follow = (kind: "question" | "material" | "milestone" | "task", target: Keyed, title: string) => {
    const key = target.key;
    if (!auto.current.has(`${kind}:${key}`) || !title.trim()) return;
    const others = taken(kind);
    others.splice(others.indexOf(key), 1);
    const next = makeKey(title, others);
    if (next === key) return;
    auto.current.delete(`${kind}:${key}`);
    auto.current.add(`${kind}:${next}`);
    rename(kind, target, next);
  };
  const manualKey = (kind: "question" | "material" | "milestone" | "task", target: Keyed, to: string) => {
    auto.current.delete(`${kind}:${target.key}`);
    rename(kind, target, to);
  };

  const locked = {
    has: (id: string) => {
      if (!published.has(id) || created.has(id)) return false;
      const [kind, key] = [id.slice(0, id.indexOf(":")) as "question" | "material" | "milestone" | "task", id.slice(id.indexOf(":") + 1)];
      return taken(kind).filter((k) => k === key).length === 1;
    },
  };
  const milestoneOptions = def.milestones.map((m) => ({ key: m.key, label: m.title || m.key }));
  const e = (path: string) => errors.get(path);

  // ── Bereiche ───────────────────────────────────────────────────────────────
  const questionBody = (si: number, q: BriefingQuestion, qi: number, set: (patch: Partial<BriefingQuestion>) => void) => {
    const path = `briefing.${si}.questions.${qi}`;
    const others = allQuestions.filter((o) => o.key !== q.key && o.type !== "file" && o.type !== "textarea");
    const parent = q.dependsOn ? allQuestions.find((o) => o.key === q.dependsOn!.key) : undefined;
    const choice = q.type === "select" || q.type === "multiselect";
    const setDepends = (key: string) => {
      if (!key) {
        const { dependsOn: _drop, ...rest } = q;
        void _drop;
        setDef((d) => ({ ...d, briefing: d.briefing.map((s, i) => (i === si ? { ...s, questions: s.questions.map((x, j) => (j === qi ? rest : x)) } : s)) }));
        setDirty(true);
        return;
      }
      const target = allQuestions.find((o) => o.key === key);
      set({ dependsOn: { key, equals: target?.type === "yesno" ? ["ja"] : [] } });
    };
    return (
      <div className="grid gap-x-5 gap-y-3.5 sm:grid-cols-2">
        <L label="Frage" error={e(`${path}.label`)} className="sm:col-span-2">
          <input className="input" value={q.label} aria-invalid={e(`${path}.label`) ? true : undefined} onChange={(ev) => set({ label: ev.target.value })} onBlur={() => follow("question", q, q.label)} />
        </L>
        <L label="Feldtyp">
          <select className="input" value={q.type} onChange={(ev) => set({ type: ev.target.value as QuestionType })}>
            {(Object.keys(QUESTION_TYPE_LABELS) as QuestionType[]).map((t) => (
              <option key={t} value={t}>
                {QUESTION_TYPE_LABELS[t]}
              </option>
            ))}
          </select>
        </L>
        <div className="self-end pb-1.5">
          <Check label="Pflichtfeld" checked={q.required} onChange={(v) => set({ required: v })} hint="Ohne Antwort lässt sich das Briefing nicht absenden." />
        </div>
        {choice && (
          <L label="Auswahlmöglichkeiten" error={e(`${path}.options`)} hint="Je Zeile eine." className="sm:col-span-2">
            <textarea className="input" rows={Math.max(3, (q.options ?? []).length + 1)} value={cleanLines(q.options)} aria-invalid={e(`${path}.options`) ? true : undefined} onChange={(ev) => set({ options: lines(ev.target.value) })} />
          </L>
        )}
        <L label="Hilfetext" hint="Steht im Portal unter der Frage.">
          <textarea className="input" rows={2} value={q.help ?? ""} onChange={(ev) => set({ help: ev.target.value })} />
        </L>
        <L label="Beispiel" hint="Erscheint als Beispielantwort.">
          <textarea className="input" rows={2} value={q.example ?? ""} onChange={(ev) => set({ example: ev.target.value })} />
        </L>
        <L label="Nur zeigen, wenn …" error={e(`${path}.dependsOn`)}>
          <select className="input" value={q.dependsOn?.key ?? ""} aria-invalid={e(`${path}.dependsOn`) ? true : undefined} onChange={(ev) => setDepends(ev.target.value)}>
            <option value="">Immer zeigen</option>
            {q.dependsOn && !parent && <option value={q.dependsOn.key}>{q.dependsOn.key} (gibt es nicht mehr)</option>}
            {others.map((o) => (
              <option key={o.key} value={o.key}>
                {o.label || o.key}
              </option>
            ))}
          </select>
        </L>
        {q.dependsOn &&
          (parent?.type === "yesno" ? (
            <L label="… die Antwort lautet">
              <select className="input" value={(q.dependsOn.equals[0] ?? "ja").toLowerCase()} onChange={(ev) => set({ dependsOn: { key: q.dependsOn!.key, equals: [ev.target.value] } })}>
                <option value="ja">Ja</option>
                <option value="nein">Nein</option>
              </select>
            </L>
          ) : parent && (parent.type === "select" || parent.type === "multiselect") ? (
            <Picks
              label="… eine dieser Antworten gewählt ist"
              options={(parent.options ?? []).filter((o) => o.trim()).map((o) => ({ key: o.trim(), label: o.trim() }))}
              value={q.dependsOn.equals}
              onChange={(v) => set({ dependsOn: { key: q.dependsOn!.key, equals: v } })}
              empty="Die andere Frage hat noch keine Auswahlmöglichkeiten."
            />
          ) : (
            <L label="… die Antwort lautet" hint="Mehrere mögliche Antworten mit Komma trennen.">
              <input className="input" value={q.dependsOn.equals.join(", ")} onChange={(ev) => set({ dependsOn: { key: q.dependsOn!.key, equals: ev.target.value.split(",").map((v) => v.trimStart()) } })} />
            </L>
          ))}
        <L label="Fachliche Kennung (gemeinsame Frage)" error={e(`${path}.factKey`)} hint="Gleiche Kennung in mehreren Vorlagen: Die Frage wird je Kunde nur einmal gestellt und bei Folgeaufträgen zur Bestätigung vorbelegt. Beispiel: company.opening_hours">
          <input className="input font-mono text-sm" value={q.factKey ?? ""} aria-invalid={e(`${path}.factKey`) ? true : undefined} onChange={(ev) => set({ factKey: ev.target.value.trim().toLowerCase() || undefined })} />
        </L>
        <KeyField value={q.key} locked={locked.has(`question:${q.key}`)} error={e(`${path}.key`)} onChange={(v) => manualKey("question", q, v)} />
      </div>
    );
  };

  const briefing = (
    <div className="space-y-8">
      {def.briefing.length === 0 && <p className="border-y border-line py-4 text-sm text-ink-mute">Diese Vorlage stellt dem Kunden noch keine Fragen. Legen Sie einen Abschnitt an, zum Beispiel „Unternehmen“.</p>}
      {def.briefing.map((section, si) => {
        const setSection = (patch: Partial<typeof section>) => change({ briefing: def.briefing.map((s, i) => (i === si ? { ...s, ...patch } : s)) });
        const moveSection = (to: number) => {
          if (to < 0 || to >= def.briefing.length) return;
          const next = [...def.briefing];
          const [row] = next.splice(si, 1);
          next.splice(to, 0, row);
          change({ briefing: next });
        };
        return (
          <section key={si} aria-label={`Abschnitt ${si + 1}`}>
            <div className="mb-1 flex items-end gap-1 border-b border-line-strong pb-2">
              <L label={`Abschnitt ${si + 1}`} error={e(`briefing.${si}.title`) ?? e(`briefing.${si}.key`)} className="flex-1">
                <input className="input font-semibold" value={section.title} aria-invalid={e(`briefing.${si}.title`) ? true : undefined} onChange={(ev) => setSection({ title: ev.target.value })} />
              </L>
              <button type="button" className="btn btn-quiet btn-icon flex-none" onClick={() => moveSection(si - 1)} disabled={si === 0} aria-label={`Abschnitt ${si + 1} nach oben`}>
                <Icon name="chevron-up" size={14} />
              </button>
              <button type="button" className="btn btn-quiet btn-icon flex-none" onClick={() => moveSection(si + 1)} disabled={si === def.briefing.length - 1} aria-label={`Abschnitt ${si + 1} nach unten`}>
                <Icon name="chevron-down" size={14} />
              </button>
              <button
                type="button"
                className="btn btn-quiet btn-icon flex-none"
                aria-label={`Abschnitt ${si + 1} entfernen`}
                onClick={() => {
                  if (section.questions.length && !window.confirm(`Abschnitt „${section.title}“ mit ${section.questions.length} Fragen aus dem Entwurf entfernen?`)) return;
                  change({ briefing: def.briefing.filter((_, i) => i !== si) });
                }}
              >
                <Icon name="trash" size={14} />
              </button>
            </div>
            <input className="input input-sm mb-1 mt-1.5" placeholder="Einleitung des Abschnitts (optional)" aria-label={`Einleitung von Abschnitt ${si + 1}`} value={section.description ?? ""} onChange={(ev) => setSection({ description: ev.target.value })} />
            <Rows<BriefingQuestion>
              items={section.questions}
              onChange={(questions) => setSection({ questions })}
              path={`briefing.${si}.questions`}
              errors={errors}
              noun="Frage"
              summary={(q) => ({ title: q.label, meta: `${QUESTION_TYPE_LABELS[q.type] ?? q.type}${q.required ? " · Pflicht" : ""}${q.dependsOn ? " · bedingt" : ""}${q.factKey ? " · gemeinsam" : ""}` })}
              body={(q, qi, set) => questionBody(si, q, qi, set)}
              create={() => ({ key: fresh("question", "Neue Frage"), label: "", type: "text", required: false })}
              addLabel="Frage hinzufügen"
              empty="Dieser Abschnitt hat noch keine Fragen."
            />
          </section>
        );
      })}
      <button type="button" className="btn btn-secondary" onClick={() => change({ briefing: [...def.briefing, { key: makeKey(`abschnitt ${def.briefing.length + 1}`, taken("section")), title: "", questions: [] }] })}>
        <Icon name="plus" size={14} />
        Abschnitt hinzufügen
      </button>
    </div>
  );

  const materials = (
    <Rows<MaterialDef>
      items={def.materials}
      onChange={(rows) => change({ materials: rows })}
      path="materials"
      errors={errors}
      noun="Material"
      summary={(m) => ({ title: m.title, meta: `${m.required ? "Pflicht" : "freiwillig"}${m.milestoneKey ? ` · für ${def.milestones.find((x) => x.key === m.milestoneKey)?.title ?? m.milestoneKey}` : ""}` })}
      body={(m, i, set) => (
        <div className="grid gap-x-5 gap-y-3.5 sm:grid-cols-2">
          <L label="Was soll der Kunde liefern?" error={e(`materials.${i}.title`)} className="sm:col-span-2">
            <input className="input" value={m.title} aria-invalid={e(`materials.${i}.title`) ? true : undefined} onChange={(ev) => set({ title: ev.target.value })} onBlur={() => follow("material", m, m.title)} />
          </L>
          <L label="Hinweis für den Kunden" className="sm:col-span-2">
            <textarea className="input" rows={2} value={m.description ?? ""} onChange={(ev) => set({ description: ev.target.value })} />
          </L>
          <L label="Gebraucht für Meilenstein" error={e(`materials.${i}.milestoneKey`)} hint="Pflichtmaterial hält diesen Meilenstein auf, solange es fehlt.">
            <select className="input" value={m.milestoneKey ?? ""} onChange={(ev) => set({ milestoneKey: ev.target.value || undefined })}>
              <option value="">Kein Meilenstein</option>
              {m.milestoneKey && !milestoneOptions.some((o) => o.key === m.milestoneKey) && <option value={m.milestoneKey}>{m.milestoneKey} (gibt es nicht mehr)</option>}
              {milestoneOptions.map((o) => (
                <option key={o.key} value={o.key}>
                  {o.label}
                </option>
              ))}
            </select>
          </L>
          <L label="Fällig nach (Arbeitstage ab Start)" error={e(`materials.${i}.neededOffsetDays`)} hint="Leer: fünf Arbeitstage vor dem Meilenstein.">
            <Num value={m.neededOffsetDays} onChange={(v) => set({ neededOffsetDays: v })} invalid={!!e(`materials.${i}.neededOffsetDays`)} />
          </L>
          <div className="sm:col-span-2">
            <Check label="Pflichtmaterial" checked={m.required} onChange={(v) => set({ required: v })} />
          </div>
          <L label="Fachliche Kennung (gemeinsames Material)" error={e(`materials.${i}.factKey`)} hint="Gleiche Kennung in mehreren Vorlagen: wird je Auftrag nur einmal angefordert. Beispiel: brand.logo">
            <input className="input font-mono text-sm" value={m.factKey ?? ""} onChange={(ev) => set({ factKey: ev.target.value.trim().toLowerCase() || undefined })} />
          </L>
          <KeyField value={m.key} locked={locked.has(`material:${m.key}`)} error={e(`materials.${i}.key`)} onChange={(v) => manualKey("material", m, v)} />
        </div>
      )}
      create={() => ({ key: fresh("material", "Neues Material"), title: "", required: true })}
      addLabel="Material hinzufügen"
      empty="Diese Vorlage fordert kein Material an."
    />
  );

  const access = (
    <Rows
      items={def.access}
      onChange={(rows) => change({ access: rows })}
      path="access"
      errors={errors}
      noun="Zugang"
      summary={(a) => ({ title: a.label, meta: `${ACCESS_KIND[a.kind] ?? a.kind}${a.required ? " · Pflicht" : " · freiwillig"}` })}
      body={(a, i, set) => (
        <div className="grid gap-x-5 gap-y-3.5 sm:grid-cols-2">
          <L label="Art des Zugangs" error={e(`access.${i}.kind`)}>
            <select className="input" value={a.kind} aria-invalid={e(`access.${i}.kind`) ? true : undefined} onChange={(ev) => set({ kind: ev.target.value })}>
              {Object.entries(ACCESS_KIND).map(([kind, label]) => (
                <option key={kind} value={kind}>
                  {label}
                </option>
              ))}
            </select>
          </L>
          <L label="Bezeichnung für den Kunden" error={e(`access.${i}.label`)}>
            <input className="input" value={a.label} aria-invalid={e(`access.${i}.label`) ? true : undefined} onChange={(ev) => set({ label: ev.target.value })} />
          </L>
          <div className="sm:col-span-2">
            <Check label="Pflicht" checked={a.required} onChange={(v) => set({ required: v })} hint="Passwörter werden nie abgefragt – der Kunde lädt die Agentur in sein Konto ein." />
          </div>
        </div>
      )}
      create={() => ({ kind: Object.keys(ACCESS_KIND).find((k) => !def.access.some((a) => a.kind === k)) ?? "OTHER", label: "", required: true })}
      addLabel="Zugang hinzufügen"
      empty="Diese Vorlage fordert keine Zugänge an."
    />
  );

  const milestones = (
    <Rows
      items={def.milestones}
      onChange={(rows) => change({ milestones: rows })}
      path="milestones"
      errors={errors}
      noun="Meilenstein"
      summary={(m) => ({ title: m.title, meta: <span className="num">Tag {m.offsetDays}{m.customerVisible ? " · im Portal" : " · intern"}</span> })}
      body={(m, i, set) => (
        <div className="grid gap-x-5 gap-y-3.5 sm:grid-cols-2">
          <L label="Name" error={e(`milestones.${i}.title`)}>
            <input className="input" value={m.title} aria-invalid={e(`milestones.${i}.title`) ? true : undefined} onChange={(ev) => set({ title: ev.target.value })} onBlur={() => follow("milestone", m, m.title)} />
          </L>
          <L label="Arbeitstage nach Auftragsstart" error={e(`milestones.${i}.offsetDays`)}>
            <Num value={m.offsetDays} onChange={(v) => set({ offsetDays: v ?? NaN })} invalid={!!e(`milestones.${i}.offsetDays`)} />
          </L>
          <Check label="Für Kunden im Portal sichtbar" checked={m.customerVisible} onChange={(v) => set({ customerVisible: v })} />
          <KeyField value={m.key} locked={locked.has(`milestone:${m.key}`)} error={e(`milestones.${i}.key`)} onChange={(v) => manualKey("milestone", m, v)} />
        </div>
      )}
      create={() => ({ key: fresh("milestone", "Neuer Meilenstein"), title: "", offsetDays: (def.milestones.at(-1)?.offsetDays ?? 0) + 5, customerVisible: true })}
      addLabel="Meilenstein hinzufügen"
      empty="Diese Vorlage hat keine Meilensteine. Ohne Meilensteine gibt es keinen Zieltermin."
    />
  );

  const tasks = (
    <Rows<TaskDef>
      items={def.tasks}
      onChange={(rows) => change({ tasks: rows })}
      path="tasks"
      errors={errors}
      noun="Aufgabe"
      summary={(t) => ({
        title: t.title,
        meta: (
          <span className="num">
            Tag {t.offsetDays}
            {t.estimateMinutes !== undefined ? ` · ${hoursText(t.estimateMinutes)} Std.` : ""}
            {(t.dependsOn?.length ?? 0) > 0 ? ` · nach ${t.dependsOn!.length}` : ""}
          </span>
        ),
      })}
      body={(t, i, set) => (
        <div className="grid gap-x-5 gap-y-3.5 sm:grid-cols-2">
          <L label="Titel" error={e(`tasks.${i}.title`)} className="sm:col-span-2">
            <input className="input" value={t.title} aria-invalid={e(`tasks.${i}.title`) ? true : undefined} onChange={(ev) => set({ title: ev.target.value })} onBlur={() => follow("task", t, t.title)} />
          </L>
          <L label="Beschreibung" className="sm:col-span-2">
            <textarea className="input" rows={2} value={t.description ?? ""} onChange={(ev) => set({ description: ev.target.value })} />
          </L>
          <L label="Zuständig">
            <select className="input" value={t.role} onChange={(ev) => set({ role: ev.target.value as TaskDef["role"] })}>
              {(Object.keys(TASK_ROLE_LABELS) as TaskDef["role"][]).map((role) => (
                <option key={role} value={role}>
                  {TASK_ROLE_LABELS[role]}
                </option>
              ))}
            </select>
          </L>
          <L label="Meilenstein" error={e(`tasks.${i}.milestoneKey`)}>
            <select className="input" value={t.milestoneKey ?? ""} aria-invalid={e(`tasks.${i}.milestoneKey`) ? true : undefined} onChange={(ev) => set({ milestoneKey: ev.target.value || undefined })}>
              <option value="">Kein Meilenstein</option>
              {t.milestoneKey && !milestoneOptions.some((o) => o.key === t.milestoneKey) && <option value={t.milestoneKey}>{t.milestoneKey} (gibt es nicht mehr)</option>}
              {milestoneOptions.map((o) => (
                <option key={o.key} value={o.key}>
                  {o.label}
                </option>
              ))}
            </select>
          </L>
          <L label="Fällig nach (Arbeitstage ab Start)" error={e(`tasks.${i}.offsetDays`)}>
            <Num value={t.offsetDays} onChange={(v) => set({ offsetDays: v ?? NaN })} invalid={!!e(`tasks.${i}.offsetDays`)} />
          </L>
          <L label="Zeitansatz in Stunden" error={e(`tasks.${i}.estimateMinutes`)} hint="Zum Beispiel 1,5. Leer: kein Ansatz.">
            <input
              className="input num"
              inputMode="decimal"
              key={`${t.key}:${t.estimateMinutes ?? ""}`}
              defaultValue={hoursText(t.estimateMinutes)}
              aria-invalid={e(`tasks.${i}.estimateMinutes`) ? true : undefined}
              onBlur={(ev) => {
                const raw = ev.target.value.trim().replace(",", ".");
                const value = raw === "" ? undefined : Number(raw);
                set({ estimateMinutes: value === undefined ? undefined : Number.isFinite(value) ? Math.round(value * 60) : NaN });
              }}
            />
          </L>
          <Picks label="Erst nach diesen Aufgaben" options={def.tasks.filter((o) => o.key !== t.key).map((o) => ({ key: o.key, label: o.title || o.key }))} value={t.dependsOn ?? []} onChange={(v) => set({ dependsOn: v })} error={e(`tasks.${i}.dependsOn`)} empty="Es gibt noch keine andere Aufgabe." />
          <div className="space-y-3.5">
            <Picks label="Wartet auf Material" options={def.materials.map((m) => ({ key: m.key, label: m.title || m.key }))} value={t.blockedByMaterial ?? []} onChange={(v) => set({ blockedByMaterial: v })} error={e(`tasks.${i}.blockedByMaterial`)} empty="Die Vorlage fordert kein Material an." />
            <Picks label="Wartet auf Zugang" options={def.access.map((a) => ({ key: a.kind, label: a.label || ACCESS_KIND[a.kind] || a.kind }))} value={t.blockedByAccess ?? []} onChange={(v) => set({ blockedByAccess: v })} error={e(`tasks.${i}.blockedByAccess`)} empty="Die Vorlage fordert keine Zugänge an." />
          </div>
          <L label="Prüfpunkte der Aufgabe" hint="Je Zeile einer." className="sm:col-span-2">
            <textarea className="input" rows={Math.max(2, (t.checklist ?? []).length + 1)} value={cleanLines(t.checklist)} onChange={(ev) => set({ checklist: lines(ev.target.value) })} />
          </L>
          <div className="space-y-2">
            <Check label="Wartet auf das abgesendete Briefing" checked={!!t.needsBriefing} onChange={(v) => set({ needsBriefing: v })} />
            {e(`tasks.${i}.needsBriefing`) && <p className="text-xs font-medium text-red">{e(`tasks.${i}.needsBriefing`)}</p>}
            <Check label="Für Kunden im Portal sichtbar" checked={!!t.customerVisible} onChange={(v) => set({ customerVisible: v })} />
          </div>
          <KeyField value={t.key} locked={locked.has(`task:${t.key}`)} error={e(`tasks.${i}.key`)} onChange={(v) => manualKey("task", t, v)} />
        </div>
      )}
      create={() => ({ key: fresh("task", "Neue Aufgabe"), title: "", role: "UNASSIGNED", offsetDays: def.tasks.at(-1)?.offsetDays ?? 0 })}
      addLabel="Aufgabe hinzufügen"
      empty="Diese Vorlage erzeugt keine Aufgaben."
    />
  );

  const checklists = (
    <div className="space-y-8">
      {def.checklists.length === 0 && <p className="border-y border-line py-4 text-sm text-ink-mute">Keine Prüfliste. Prüflisten werden je Leistung im Auftrag abgehakt, zum Beispiel vor dem Launch.</p>}
      {def.checklists.map((list, li) => {
        const setList = (patch: Partial<typeof list>) => change({ checklists: def.checklists.map((c, i) => (i === li ? { ...c, ...patch } : c)) });
        return (
          <section key={li} aria-label={`Prüfliste ${li + 1}`}>
            <div className="mb-1 flex items-end gap-1 border-b border-line-strong pb-2">
              <L label={`Prüfliste ${li + 1}`} error={e(`checklists.${li}.title`) ?? e(`checklists.${li}.key`)} className="flex-1">
                <input className="input font-semibold" value={list.title} aria-invalid={e(`checklists.${li}.title`) ? true : undefined} onChange={(ev) => setList({ title: ev.target.value })} />
              </L>
              <button
                type="button"
                className="btn btn-quiet btn-icon flex-none"
                aria-label={`Prüfliste ${li + 1} entfernen`}
                onClick={() => {
                  if (list.items.length && !window.confirm(`Prüfliste „${list.title}“ mit ${list.items.length} Punkten aus dem Entwurf entfernen?`)) return;
                  change({ checklists: def.checklists.filter((_, i) => i !== li) });
                }}
              >
                <Icon name="trash" size={14} />
              </button>
            </div>
            <Rows
              items={list.items}
              onChange={(items) => setList({ items })}
              path={`checklists.${li}.items`}
              errors={errors}
              noun="Prüfpunkt"
              summary={(item) => ({ title: item.title })}
              inline={(item, ii, set) => (
                <>
                  <input className="input input-sm" aria-label={`Prüfpunkt ${ii + 1}`} value={item.title} aria-invalid={e(`checklists.${li}.items.${ii}.title`) ? true : undefined} onChange={(ev) => set({ title: ev.target.value })} />
                  {(e(`checklists.${li}.items.${ii}.title`) ?? e(`checklists.${li}.items.${ii}.key`)) && <p className="mt-0.5 text-xs font-medium text-red">{e(`checklists.${li}.items.${ii}.title`) ?? e(`checklists.${li}.items.${ii}.key`)}</p>}
                </>
              )}
              create={() => ({ key: makeKey(`punkt ${list.items.length + 1}`, list.items.map((x) => x.key)), title: "" })}
              addLabel="Prüfpunkt hinzufügen"
              empty="Diese Liste hat noch keine Punkte."
            />
          </section>
        );
      })}
      <button type="button" className="btn btn-secondary" onClick={() => change({ checklists: [...def.checklists, { key: makeKey(`liste ${def.checklists.length + 1}`, taken("checklist")), title: "", items: [] }] })}>
        <Icon name="plus" size={14} />
        Prüfliste hinzufügen
      </button>
    </div>
  );

  const setApproval = (patch: Partial<TemplateDefinition["approval"]>) => change({ approval: { ...def.approval, ...patch } });
  const approval = (
    <div className="grid max-w-3xl gap-x-5 gap-y-4 sm:grid-cols-2">
      <L
        label="Enthaltene Korrekturrunden"
        error={e("approval.includedRevisions")}
        hint={
          services.length
            ? `Leer: Es gilt die Vorgabe der Leistung (${services.map((s) => `${s.name}: ${s.includedRevisions}`).join("; ")}). Mit Zahl: wird beim Veröffentlichen zur Vorgabe dieser Leistungen für neue Angebote und Aufträge.`
            : "Wirkt, sobald die Vorlage einer Leistung zugeordnet ist."
        }
      >
        <Num value={def.approval.includedRevisions} onChange={(v) => setApproval({ includedRevisions: v })} invalid={!!e("approval.includedRevisions")} placeholder="Vorgabe der Leistung" />
      </L>
      <L label="Wer gibt beim Kunden frei?" hint="Gilt beim Anlegen eines Auftrags; im Auftrag lässt sich die Befugnis je Kontakt ändern.">
        <select className="input" value={def.approval.approver ?? "AUTHORIZED"} onChange={(ev) => setApproval({ approver: ev.target.value as "AUTHORIZED" | "PRIMARY" })}>
          {(Object.keys(APPROVER_LABELS) as (keyof typeof APPROVER_LABELS)[]).map((key) => (
            <option key={key} value={key}>
              {APPROVER_LABELS[key]}
            </option>
          ))}
        </select>
      </L>
      <L label="Erinnerung an offene Freigaben nach (Tagen)" error={e("approval.reminderDays")} hint="Frist, nach der an eine unbeantwortete Freigabe erinnert werden soll.">
        <Num value={def.approval.reminderDays} onChange={(v) => setApproval({ reminderDays: v ?? NaN })} invalid={!!e("approval.reminderDays")} />
      </L>
      <div />
      <L label="Hinweis für den Kunden bei der Freigabe" className="sm:col-span-2">
        <textarea className="input" rows={3} value={def.approval.note} onChange={(ev) => setApproval({ note: ev.target.value })} />
      </L>
      <L label="Einleitung zur Leistung im Kundenportal" className="sm:col-span-2">
        <textarea className="input" rows={3} value={def.portalIntro} onChange={(ev) => change({ portalIntro: ev.target.value })} />
      </L>
    </div>
  );

  const panels: Record<Area, ReactNode> = { briefing, materials, access, milestones, tasks, checklists, approval };
  const counts: Record<Area, number | null> = { briefing: allQuestions.length, materials: def.materials.length, access: def.access.length, milestones: def.milestones.length, tasks: def.tasks.length, checklists: def.checklists.reduce((n, c) => n + c.items.length, 0), approval: null };
  const first = issues[0];
  const firstArea = first ? (first.path.split(".")[0] as Area) : null;

  return (
    <div className="grid gap-x-10 gap-y-5 lg:grid-cols-[13rem_minmax(0,1fr)]">
      <nav aria-label="Bereiche der Vorlage" className="scrollbar-thin -mx-4 overflow-x-auto px-4 lg:mx-0 lg:overflow-visible lg:px-0">
        <ul className="flex min-w-max gap-1 lg:sticky lg:top-20 lg:min-w-0 lg:flex-col lg:gap-0">
          {AREAS.map((a) => {
            const bad = areaErrors(a.key);
            const active = area === a.key;
            return (
              <li key={a.key}>
                <button
                  type="button"
                  aria-current={active ? "true" : undefined}
                  onClick={() => setArea(a.key)}
                  className={`flex w-full items-baseline justify-between gap-3 border-b-2 px-1 py-2 text-left text-base lg:border-b-0 lg:border-l-2 lg:px-3 lg:py-1.5 ${active ? "border-cobalt font-semibold text-ink" : "border-transparent text-ink-mute hover:text-ink"}`}
                >
                  <span>{a.label}</span>
                  <span className={`num text-xs ${bad ? "font-semibold text-red" : "text-ink-faint"}`}>{bad ? (bad === 1 ? "1 Fehler" : `${bad} Fehler`) : (counts[a.key] ?? "")}</span>
                </button>
              </li>
            );
          })}
        </ul>
      </nav>

      <div className="min-w-0">
        <h2 className="mb-3 text-md">{AREAS.find((a) => a.key === area)?.label}</h2>
        {panels[area]}

        <div className="sticky bottom-0 z-20 -mx-4 mt-9 flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-line-strong bg-paper px-4 py-3 sm:mx-0 sm:px-0">
          <button type="button" className="btn btn-primary" onClick={save} disabled={pending || !dirty} aria-disabled={pending || undefined}>
            {pending && <Spinner />}
            <span>{pending ? "Wird gespeichert …" : "Entwurf speichern"}</span>
          </button>
          {!dirty && version !== null && (
            <Link href={`/vorlagen/${templateId}/testen`} className="btn btn-secondary">
              Entwurf testen
            </Link>
          )}
          <p className="min-w-0 flex-1 basis-56 text-sm text-ink-mute" role="status">
            {issues.length > 0 ? (
              <>
                <span className="font-medium text-red">{issues.length === 1 ? "1 Fehler" : `${issues.length} Fehler`}</span> – zuerst: {first.message}{" "}
                {firstArea && firstArea !== area && (
                  <button type="button" className="link" onClick={() => setArea(firstArea)}>
                    Zum Bereich {AREAS.find((a) => a.key === firstArea)?.label}
                  </button>
                )}
              </>
            ) : dirty ? (
              "Ungespeicherte Änderungen. Speichern veröffentlicht nichts."
            ) : version !== null ? (
              "Entwurf gespeichert. Veröffentlicht wird er erst unter „Veröffentlichen“."
            ) : (
              "Keine Änderungen gegenüber der veröffentlichten Fassung."
            )}
          </p>
        </div>
      </div>
    </div>
  );
}
