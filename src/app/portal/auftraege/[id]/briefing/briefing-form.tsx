"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState, useTransition, type ReactNode } from "react";
import { answerText, fileIds, isAnswered, isVisible, type PortalQuestion, type PortalSection } from "@/components/portal/briefing-logic";
import { FileLink, type PortalFile } from "@/components/portal/file-link";
import { QueryCard, type QueryView } from "@/components/portal/query-card";
import { UPLOAD_HINT, Uploader } from "@/components/portal/uploader";
import { Spinner } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { toast } from "@/components/ui/toast";
import { answerQueryAction, confirmAnswerAction, saveAnswerAction, submitBriefingAction } from "../../../actions";

export interface BriefingAnswerState {
  value: unknown;
  /** Aus einem früheren Auftrag übernommen. */
  prefilled: boolean;
  confirmed: boolean;
  updatedAt: string;
}

export interface BriefingFile extends PortalFile {
  /** Bereits bei einer Materialanforderung eingegangen – lässt sich hier nicht mehr entfernen. */
  delivered: boolean;
}

interface BriefingFormProps {
  briefingId: string;
  orderId: string;
  sections: PortalSection[];
  answers: Record<string, BriefingAnswerState>;
  files: Record<string, BriefingFile>;
  /** Rückfragen je Frage, offene zuerst. */
  queries: Record<string, (QueryView & { canAnswer: boolean })[]>;
  /** Abschnitt, mit dem der Assistent öffnet; `sections.length` ist der Schritt „Prüfen und absenden“. */
  initialStep: number;
  /** Frage, zu der eine Rückfrage geführt hat. */
  focusKey: string | null;
  intro: string;
  /** Vorschau eines internen Benutzers: dieselbe Ansicht, aber nichts lässt sich ändern. */
  readOnly: boolean;
}

type SaveState = "pending" | "saving" | "saved" | "error";

const BACKUP_PREFIX = "shield:briefing:";
const OFFLINE = "Keine Verbindung. Ihre Angabe ist auf diesem Gerät zwischengespeichert und wird gesendet, sobald die Verbindung wieder steht.";
const NOT_SAVED = "Nicht gespeichert. Bitte versuchen Sie es erneut.";

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

function readBackup(briefingId: string): Record<string, { v: unknown; t: number }> {
  try {
    const raw = window.localStorage.getItem(BACKUP_PREFIX + briefingId);
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, { v: unknown; t: number }>) : {};
  } catch {
    return {};
  }
}

function writeBackup(briefingId: string, change: (current: Record<string, { v: unknown; t: number }>) => void) {
  try {
    const current = readBackup(briefingId);
    change(current);
    if (Object.keys(current).length === 0) window.localStorage.removeItem(BACKUP_PREFIX + briefingId);
    else window.localStorage.setItem(BACKUP_PREFIX + briefingId, JSON.stringify(current));
  } catch {
    /* Lokaler Speicher nicht verfügbar – dann gibt es nur das Speichern auf dem Server. */
  }
}

/**
 * Briefing-Assistent: ein Abschnitt je Schritt, jede Antwort wird einzeln gespeichert. Der
 * Kunde kann jederzeit unterbrechen; beim nächsten Öffnen steht er dort, wo noch etwas fehlt.
 * Geht die Verbindung verloren, bleiben die Angaben auf dem Gerät und werden nachgesendet.
 */
export function BriefingForm({ briefingId, orderId, sections, answers, files, queries, initialStep, focusKey, intro, readOnly }: BriefingFormProps) {
  const reviewStep = sections.length;
  const [values, setValues] = useState<Record<string, unknown>>(() => Object.fromEntries(Object.entries(answers).map(([key, a]) => [key, a.value])));
  const [flags, setFlags] = useState<Record<string, { prefilled: boolean; confirmed: boolean }>>(() => Object.fromEntries(Object.entries(answers).map(([key, a]) => [key, { prefilled: a.prefilled, confirmed: a.confirmed }])));
  const [saving, setSaving] = useState<Record<string, SaveState>>({});
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [missing, setMissing] = useState<Record<string, string>>({});
  const [uploaded, setUploaded] = useState<Record<string, BriefingFile>>({});
  const [step, setStep] = useState(Math.min(Math.max(initialStep, 0), reviewStep));
  const [confirming, setConfirming] = useState<string | null>(null);
  const [submitting, startSubmit] = useTransition();
  const [highlight, setHighlight] = useState<string | null>(focusKey);

  const versions = useRef<Record<string, number>>({});
  const timers = useRef<Record<string, number>>({});
  const latest = useRef<Record<string, unknown>>({ ...values });
  const inFlight = useRef<Set<Promise<void>>>(new Set());
  const failed = useRef<Set<string>>(new Set());
  const topRef = useRef<HTMLDivElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const firstRender = useRef(true);

  const questionByKey = useMemo(() => new Map(sections.flatMap((s, index) => s.questions.map((q) => [q.key, { question: q, section: index }] as const))), [sections]);
  const knownFiles = useMemo(() => ({ ...uploaded, ...files }), [uploaded, files]);

  const counts = useCallback((key: string) => isAnswered(values[key]) && (!flags[key]?.prefilled || flags[key]?.confirmed), [values, flags]);

  const progress = useMemo(() => {
    let total = 0;
    let answered = 0;
    const open: { key: string; label: string; section: number }[] = [];
    const perSection = sections.map(() => ({ total: 0, answered: 0, requiredOpen: 0 }));
    sections.forEach((section, index) => {
      for (const q of section.questions) {
        if (!isVisible(q, values)) continue;
        total++;
        perSection[index].total++;
        if (counts(q.key)) {
          answered++;
          perSection[index].answered++;
        } else if (q.required) {
          open.push({ key: q.key, label: q.label, section: index });
          perSection[index].requiredOpen++;
        }
      }
    });
    return { total, answered, open, perSection };
  }, [sections, values, counts]);

  // ── Speichern ────────────────────────────────────────────────────────────

  const persist = useCallback(
    (key: string): Promise<void> => {
      window.clearTimeout(timers.current[key]);
      delete timers.current[key];
      const version = versions.current[key];
      const value = latest.current[key];
      setSaving((s) => ({ ...s, [key]: "saving" }));
      const run = (async () => {
        let result: Awaited<ReturnType<typeof saveAnswerAction>> | null;
        try {
          result = await saveAnswerAction({ briefingId, questionKey: key, value });
        } catch {
          result = null;
        }
        // Inzwischen weitergeschrieben: Der spätere Lauf meldet den Stand.
        if (versions.current[key] !== version) return;
        if (result?.ok) {
          failed.current.delete(key);
          writeBackup(briefingId, (b) => {
            delete b[key];
          });
          setSaving((s) => ({ ...s, [key]: "saved" }));
          setFieldErrors(({ [key]: _gone, ...rest }) => rest);
          setFlags((f) => ({ ...f, [key]: { prefilled: f[key]?.prefilled ?? false, confirmed: true } }));
          // Bei Dateien gilt, was der Server angenommen hat.
          if (questionByKey.get(key)?.question.type === "file" && result.data) {
            latest.current[key] = result.data.value;
            setValues((v) => ({ ...v, [key]: result.data!.value }));
          }
        } else {
          failed.current.add(key);
          setSaving((s) => ({ ...s, [key]: "error" }));
          setFieldErrors((e) => ({ ...e, [key]: result ? (result.fieldErrors?.[key] ?? result.error) : typeof navigator !== "undefined" && !navigator.onLine ? OFFLINE : NOT_SAVED }));
        }
      })();
      inFlight.current.add(run);
      void run.finally(() => inFlight.current.delete(run));
      return run;
    },
    [briefingId, questionByKey],
  );

  const change = useCallback(
    (key: string, value: unknown, when: "now" | "soon") => {
      if (readOnly) return;
      versions.current[key] = (versions.current[key] ?? 0) + 1;
      latest.current[key] = value;
      writeBackup(briefingId, (b) => {
        b[key] = { v: value, t: Date.now() };
      });
      setValues((v) => ({ ...v, [key]: value }));
      setMissing(({ [key]: _gone, ...rest }) => rest);
      window.clearTimeout(timers.current[key]);
      if (when === "now") void persist(key);
      else {
        setSaving((s) => ({ ...s, [key]: "pending" }));
        timers.current[key] = window.setTimeout(() => void persist(key), 900);
      }
    },
    [briefingId, persist, readOnly],
  );

  /** Sendet alles, was noch auf das Speichern wartet, sofort – und wartet auf laufende Übertragungen. */
  const flush = useCallback(async () => {
    for (const key of Object.keys(timers.current)) void persist(key);
    await Promise.all([...inFlight.current]);
  }, [persist]);

  // Beim Öffnen: Angaben nachsenden, die auf diesem Gerät liegen geblieben sind (Verbindung verloren, Seite geschlossen).
  useEffect(() => {
    if (readOnly) return;
    const backup = readBackup(briefingId);
    const restored: string[] = [];
    for (const [key, entry] of Object.entries(backup)) {
      const known = answers[key];
      const stale = known ? new Date(known.updatedAt).getTime() >= entry.t : false;
      if (!questionByKey.has(key) || stale || sameValue(entry.v, known?.value)) {
        writeBackup(briefingId, (b) => {
          delete b[key];
        });
        continue;
      }
      restored.push(key);
    }
    if (restored.length === 0) return;
    // Erst nach dem ersten Anzeigen übernehmen: Die Seite zeigt zunächst den Stand des Servers.
    const timer = window.setTimeout(() => {
      for (const key of restored) change(key, backup[key].v, "now");
      toast.info(restored.length === 1 ? "Eine noch nicht gesendete Angabe von diesem Gerät wurde übernommen." : `${restored.length} noch nicht gesendete Angaben von diesem Gerät wurden übernommen.`);
    }, 0);
    return () => window.clearTimeout(timer);
    // Nur beim ersten Anzeigen – spätere Aktualisierungen der Seite ändern die Eingaben nicht.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Verbindung wieder da: Fehlgeschlagenes erneut senden. Seite wird verlassen: Wartendes sofort senden.
  useEffect(() => {
    if (readOnly) return;
    const retry = () => {
      for (const key of [...failed.current]) void persist(key);
    };
    const leave = () => {
      if (document.visibilityState === "hidden") for (const key of Object.keys(timers.current)) void persist(key);
    };
    window.addEventListener("online", retry);
    document.addEventListener("visibilitychange", leave);
    return () => {
      window.removeEventListener("online", retry);
      document.removeEventListener("visibilitychange", leave);
    };
  }, [persist, readOnly]);

  // ── Schritte ─────────────────────────────────────────────────────────────

  const goTo = useCallback(
    (next: number, focus?: string) => {
      const target = Math.min(Math.max(next, 0), reviewStep);
      for (const key of Object.keys(timers.current)) void persist(key);
      setStep(target);
      setHighlight(focus ?? null);
      const url = new URL(window.location.href);
      url.searchParams.delete("frage");
      url.searchParams.set("abschnitt", target === reviewStep ? "pruefen" : String(target + 1));
      url.hash = "";
      window.history.pushState(null, "", url);
    },
    [persist, reviewStep],
  );

  // Zurück-Taste des Browsers führt zum vorherigen Abschnitt.
  useEffect(() => {
    const onPop = () => {
      const raw = new URL(window.location.href).searchParams.get("abschnitt");
      if (raw === "pruefen") setStep(reviewStep);
      else if (raw && /^\d+$/.test(raw)) setStep(Math.min(Math.max(Number(raw) - 1, 0), reviewStep));
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [reviewStep]);

  // Nach einem Schrittwechsel: an den Anfang des Abschnitts oder zur gesuchten Frage.
  useEffect(() => {
    const first = firstRender.current;
    firstRender.current = false;
    if (highlight) {
      const block = document.getElementById(`frage-${highlight}`);
      if (block) {
        block.scrollIntoView({ block: "start" });
        block.focus({ preventScroll: true });
        return;
      }
    }
    if (first) return;
    topRef.current?.scrollIntoView({ block: "start" });
    headingRef.current?.focus({ preventScroll: true });
  }, [step, highlight]);

  const confirm = (key: string) => {
    if (readOnly || confirming) return;
    setConfirming(key);
    void (async () => {
      let ok = false;
      let error = NOT_SAVED;
      try {
        const result = await confirmAnswerAction({ briefingId, questionKey: key });
        ok = result.ok;
        if (!result.ok) error = result.error;
      } catch {
        error = typeof navigator !== "undefined" && !navigator.onLine ? "Keine Verbindung. Bitte versuchen Sie es gleich noch einmal." : NOT_SAVED;
      }
      setConfirming(null);
      if (ok) {
        setFlags((f) => ({ ...f, [key]: { prefilled: true, confirmed: true } }));
        setSaving((s) => ({ ...s, [key]: "saved" }));
        setMissing(({ [key]: _gone, ...rest }) => rest);
      } else toast.error(error);
    })();
  };

  const submit = () => {
    if (readOnly || submitting) return;
    startSubmit(async () => {
      await flush();
      if (failed.current.size > 0) {
        const key = [...failed.current][0];
        toast.error("Eine Angabe ist noch nicht gespeichert. Bitte prüfen Sie das markierte Feld.");
        goTo(questionByKey.get(key)?.section ?? 0, key);
        return;
      }
      const jumpToMissing = (errors: Record<string, string>) => {
        const firstKey = sections.flatMap((s) => s.questions).find((q) => errors[q.key])?.key;
        setMissing(errors);
        if (firstKey) goTo(questionByKey.get(firstKey)?.section ?? 0, firstKey);
      };
      if (progress.open.length > 0) {
        jumpToMissing(Object.fromEntries(progress.open.map((q) => [q.key, flags[q.key]?.prefilled && isAnswered(values[q.key]) ? "Bitte bestätigen Sie diese Angabe." : "Diese Angabe wird benötigt."])));
        toast.error(progress.open.length === 1 ? "Es fehlt noch eine Pflichtangabe." : `Es fehlen noch ${progress.open.length} Pflichtangaben.`);
        return;
      }
      let result: Awaited<ReturnType<typeof submitBriefingAction>> | null;
      try {
        result = await submitBriefingAction({ briefingId });
      } catch {
        result = null;
      }
      if (!result) {
        toast.error(typeof navigator !== "undefined" && !navigator.onLine ? "Keine Verbindung. Ihre Angaben sind gespeichert – bitte senden Sie das Briefing ab, sobald die Verbindung wieder steht." : "Das Briefing konnte nicht abgesendet werden. Bitte versuchen Sie es erneut.");
      } else if (result.ok) {
        writeBackup(briefingId, (b) => {
          for (const key of Object.keys(b)) delete b[key];
        });
        toast.ok(result.message ?? "Briefing abgesendet.");
        window.scrollTo({ top: 0 });
      } else {
        toast.error(result.error);
        if (result.fieldErrors && Object.keys(result.fieldErrors).length > 0) jumpToMissing(result.fieldErrors);
      }
    });
  };

  const unsaved = Object.values(saving).some((s) => s === "pending" || s === "saving");
  const anyError = Object.values(saving).some((s) => s === "error");
  const section = step < reviewStep ? sections[step] : null;
  const visibleQuestions = section ? section.questions.filter((q) => isVisible(q, values)) : [];

  const stepList = (
    <ol className="border-t border-line">
      {sections.map((s, index) => {
        const p = progress.perSection[index];
        const current = index === step;
        return (
          <li key={s.key} className="border-b border-line">
            <button type="button" onClick={() => goTo(index)} aria-current={current ? "step" : undefined} className={`flex min-h-11 w-full items-start gap-2.5 py-2.5 text-left hover:text-ink ${current ? "font-semibold text-ink" : "text-ink-soft"}`}>
              <span className="num w-5 flex-none text-ink-mute">{index + 1}</span>
              <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{s.title}</span>
              <span className="flex-none text-sm font-normal">
                {p.total === 0 ? null : p.requiredOpen > 0 ? (
                  <span className="text-amber">{p.requiredOpen} offen</span>
                ) : (
                  <span className="inline-flex items-center gap-1 text-green">
                    <Icon name="check" size={12} />
                    <span className="sr-only">vollständig</span>
                  </span>
                )}
              </span>
            </button>
          </li>
        );
      })}
      <li className="border-b border-line">
        <button type="button" onClick={() => goTo(reviewStep)} aria-current={step === reviewStep ? "step" : undefined} className={`flex min-h-11 w-full items-start gap-2.5 py-2.5 text-left hover:text-ink ${step === reviewStep ? "font-semibold text-ink" : "text-ink-soft"}`}>
          <span className="num w-5 flex-none text-ink-mute">{reviewStep + 1}</span>
          <span className="min-w-0 flex-1">Prüfen und absenden</span>
        </button>
      </li>
    </ol>
  );

  return (
    <div ref={topRef} className="scroll-mt-4 lg:grid lg:grid-cols-[15rem_minmax(0,1fr)] lg:gap-x-12">
      {/* Abschnitte: am breiten Bildschirm als Randspalte, auf dem Smartphone aufklappbar unter dem Fortschritt */}
      <nav aria-label="Abschnitte des Briefings" className="hidden lg:block">
        <div className="sticky top-6">
          <p className="label mb-2">Abschnitte</p>
          {stepList}
          <p className="num mt-3 text-sm text-ink-mute">
            {progress.answered} von {progress.total} Fragen beantwortet
          </p>
        </div>
      </nav>

      <div className="min-w-0 max-w-2xl">
        <div className="lg:hidden">
          <div className="flex items-baseline justify-between gap-3 text-sm text-ink-mute">
            <span className="num">
              Schritt {step + 1} von {reviewStep + 1}
            </span>
            <span className="num">
              {progress.answered} von {progress.total} Fragen beantwortet
            </span>
          </div>
          <div className="mt-1.5 flex gap-1" aria-hidden="true">
            {Array.from({ length: reviewStep + 1 }, (_, index) => (
              <span key={index} className={`h-1 flex-1 rounded-xs ${index === step ? "bg-cobalt" : index < reviewStep && progress.perSection[index].total > 0 && progress.perSection[index].requiredOpen === 0 ? "bg-green" : "bg-well-deep"}`} />
            ))}
          </div>
          <details className="group mt-2 text-base">
            <summary className="inline-flex min-h-9 list-none items-center gap-1.5 text-ink-mute hover:text-ink [&::-webkit-details-marker]:hidden">
              <Icon name="chevron-right" size={12} className="transition-transform group-open:rotate-90" />
              <span className="underline decoration-line-strong underline-offset-4">Alle Abschnitte</span>
            </summary>
            <nav aria-label="Abschnitte des Briefings" className="mt-1">
              {stepList}
            </nav>
          </details>
        </div>

        <div className="mt-5 lg:mt-0">
          <h2 ref={headingRef} tabIndex={-1} className="text-xl outline-none [overflow-wrap:anywhere] sm:text-2xl">
            {section ? section.title : "Prüfen und absenden"}
          </h2>
          {section?.description && <p className="mt-1.5 text-ink-soft">{section.description}</p>}
          {step === 0 && (
            <p className="prose-plain mt-1.5 text-sm text-ink-mute">
              {intro ? `${intro} ` : ""}Fragen mit dem Hinweis „freiwillig“ können Sie auslassen, alle anderen Angaben brauchen wir für den Start.
            </p>
          )}
        </div>

        {section ? (
          <div className="mt-2">
            {visibleQuestions.map((q) => (
              <QuestionBlock
                key={q.key}
                question={q}
                value={values[q.key]}
                state={saving[q.key]}
                error={fieldErrors[q.key] ?? missing[q.key]}
                unconfirmed={!!flags[q.key]?.prefilled && !flags[q.key]?.confirmed && isAnswered(values[q.key])}
                confirming={confirming === q.key}
                highlighted={highlight === q.key}
                readOnly={readOnly}
                orderId={orderId}
                files={knownFiles}
                queries={queries[q.key] ?? []}
                onChange={change}
                onBlur={(key) => {
                  if (timers.current[key]) void persist(key);
                }}
                onRetry={(key) => void persist(key)}
                onConfirm={confirm}
                onUploaded={(key, file) => {
                  setUploaded((u) => ({ ...u, [file.id]: { id: file.id, originalName: file.name, mimeType: file.mimeType, sizeBytes: file.sizeBytes, delivered: false } }));
                  change(key, [...fileIds(latest.current[key]), file.id], "now");
                }}
              />
            ))}
            {visibleQuestions.length === 0 && <p className="mt-4 text-ink-mute">In diesem Abschnitt ist nach Ihren bisherigen Angaben nichts auszufüllen.</p>}
          </div>
        ) : (
          <Review sections={sections} values={values} flags={flags} files={knownFiles} open={progress.open} onEdit={goTo} />
        )}

        <div className="mt-6 flex flex-col-reverse gap-2.5 sm:flex-row sm:items-center sm:justify-between">
          {step > 0 ? (
            <button type="button" className="btn btn-secondary btn-lg" onClick={() => goTo(step - 1)}>
              <Icon name="arrow-left" size={14} /> Zurück
            </button>
          ) : (
            <span />
          )}
          {section ? (
            <button type="button" className="btn btn-primary btn-lg" onClick={() => goTo(step + 1)}>
              {step + 1 === reviewStep ? "Weiter zur Prüfung" : "Weiter"} <Icon name="arrow-right" size={14} />
            </button>
          ) : (
            <button type="button" className="btn btn-primary btn-lg" onClick={submit} disabled={readOnly || submitting} aria-disabled={submitting || undefined}>
              {submitting && <Spinner />}
              <span>{submitting ? "Wird abgesendet …" : "Briefing absenden"}</span>
            </button>
          )}
        </div>

        <p className="mt-4 flex items-start gap-2 text-sm text-ink-mute" aria-live="polite">
          {readOnly ? (
            <>
              <Icon name="lock" size={13} className="mt-[3px] flex-none" />
              <span>In der Vorschau lässt sich nichts ausfüllen oder absenden.</span>
            </>
          ) : anyError ? (
            <>
              <Icon name="alert" size={13} className="mt-[3px] flex-none text-red" />
              <span className="text-red">Mindestens eine Angabe ist noch nicht gespeichert – siehe Hinweis am Feld.</span>
            </>
          ) : unsaved ? (
            <>
              <Spinner size={13} />
              <span>Wird gespeichert …</span>
            </>
          ) : (
            <>
              <Icon name="check" size={13} className="mt-[3px] flex-none text-green" />
              <span>
                Alle Angaben sind gespeichert. Sie können jederzeit unterbrechen und später weitermachen.{" "}
                <Link href={`/portal/auftraege/${orderId}`} className="link whitespace-nowrap">
                  Zur Auftragsübersicht
                </Link>
              </span>
            </>
          )}
        </p>
        {!section && !readOnly && <p className="mt-2 text-sm text-ink-mute">Nach dem Absenden prüfen wir Ihre Angaben. Wenn sich später etwas ändert, schreiben Sie uns einfach über „Frage stellen“ in der Auftragsübersicht.</p>}
      </div>
    </div>
  );
}

// ── Eine Frage ──────────────────────────────────────────────────────────────

interface QuestionBlockProps {
  question: PortalQuestion;
  value: unknown;
  state: SaveState | undefined;
  error: string | undefined;
  unconfirmed: boolean;
  confirming: boolean;
  highlighted: boolean;
  readOnly: boolean;
  orderId: string;
  files: Record<string, BriefingFile>;
  queries: (QueryView & { canAnswer: boolean })[];
  onChange: (key: string, value: unknown, when: "now" | "soon") => void;
  onBlur: (key: string) => void;
  onRetry: (key: string) => void;
  onConfirm: (key: string) => void;
  onUploaded: (key: string, file: { id: string; name: string; sizeBytes: number; mimeType: string }) => void;
}

function QuestionBlock({ question: q, value, state, error, unconfirmed, confirming, highlighted, readOnly, orderId, files, queries, onChange, onBlur, onRetry, onConfirm, onUploaded }: QuestionBlockProps) {
  const id = `feld-${q.key}`;
  const describedBy = [q.help || q.example ? `${id}-hilfe` : null, error ? `${id}-fehler` : null].filter(Boolean).join(" ") || undefined;
  const invalid = error ? true : undefined;
  const text = typeof value === "string" ? value : typeof value === "number" ? String(value) : "";
  const grouped = q.type === "yesno" || q.type === "multiselect" || (q.type === "select" && (q.options?.length ?? 0) <= 7);
  const label = (
    <>
      {q.label}
      {!q.required && <span className="ml-2 text-sm font-normal text-ink-mute">freiwillig</span>}
    </>
  );
  const choiceClass = "flex min-h-12 cursor-pointer items-center gap-3 rounded-md border border-line-input bg-white px-3.5 py-2.5 text-md has-[:checked]:border-cobalt has-[:checked]:bg-cobalt-wash has-[:disabled]:cursor-not-allowed has-[:disabled]:bg-well has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-cobalt";

  let control: ReactNode;
  switch (q.type) {
    case "textarea":
      control = <textarea id={id} className="input input-lg" rows={4} maxLength={5000} value={text} disabled={readOnly} aria-describedby={describedBy} aria-invalid={invalid} aria-required={q.required || undefined} onChange={(e) => onChange(q.key, e.target.value, "soon")} onBlur={() => onBlur(q.key)} />;
      break;
    case "text":
    case "url":
    case "number":
    case "date":
      control = (
        <input
          id={id}
          className={`input input-lg ${q.type === "number" || q.type === "date" ? "num" : ""}`}
          type={q.type === "url" ? "url" : q.type === "date" ? "date" : "text"}
          inputMode={q.type === "number" ? "decimal" : q.type === "url" ? "url" : undefined}
          autoCapitalize={q.type === "url" ? "none" : undefined}
          autoCorrect={q.type === "url" ? "off" : undefined}
          placeholder={q.type === "url" ? "https://" : undefined}
          maxLength={q.type === "date" ? undefined : q.type === "number" ? 30 : 500}
          value={text}
          disabled={readOnly}
          aria-describedby={describedBy}
          aria-invalid={invalid}
          aria-required={q.required || undefined}
          onChange={(e) => onChange(q.key, e.target.value, q.type === "date" ? "now" : "soon")}
          onBlur={(e) => {
            // Eine Adresse ohne „https://“ ergänzen wir, statt sie abzulehnen.
            const raw = e.target.value.trim();
            if (q.type === "url" && raw && !/^https?:\/\//i.test(raw) && /^[^\s/]+\.[^\s]+$/.test(raw)) onChange(q.key, `https://${raw}`, "now");
            else onBlur(q.key);
          }}
        />
      );
      break;
    case "select":
      control = grouped ? (
        <div className="grid gap-2 sm:grid-cols-2">
          {(q.options ?? []).map((option) => (
            <label key={option} className={choiceClass}>
              <input type="radio" className="check" name={id} value={option} checked={value === option} disabled={readOnly} onChange={() => onChange(q.key, option, "now")} />
              <span className="min-w-0 [overflow-wrap:anywhere]">{option}</span>
            </label>
          ))}
        </div>
      ) : (
        <select id={id} className="input input-lg" value={typeof value === "string" ? value : ""} disabled={readOnly} aria-describedby={describedBy} aria-invalid={invalid} aria-required={q.required || undefined} onChange={(e) => onChange(q.key, e.target.value || null, "now")}>
          <option value="">Bitte wählen</option>
          {(q.options ?? []).map((option) => (
            <option key={option} value={option}>
              {option}
            </option>
          ))}
        </select>
      );
      break;
    case "yesno": {
      const current = value === true ? "ja" : value === false ? "nein" : typeof value === "string" ? value.toLowerCase() : "";
      control = (
        <div className="grid grid-cols-2 gap-2">
          {(["ja", "nein"] as const).map((option) => (
            <label key={option} className={choiceClass}>
              <input type="radio" className="check" name={id} value={option} checked={current === option} disabled={readOnly} onChange={() => onChange(q.key, option, "now")} />
              <span>{option === "ja" ? "Ja" : "Nein"}</span>
            </label>
          ))}
        </div>
      );
      break;
    }
    case "multiselect": {
      const chosen = Array.isArray(value) ? value.map(String) : [];
      control = (
        <div className="grid gap-2 sm:grid-cols-2">
          {(q.options ?? []).map((option) => (
            <label key={option} className={choiceClass}>
              <input type="checkbox" className="check" value={option} checked={chosen.includes(option)} disabled={readOnly} onChange={(e) => onChange(q.key, e.target.checked ? [...chosen, option] : chosen.filter((c) => c !== option), "now")} />
              <span className="min-w-0 [overflow-wrap:anywhere]">{option}</span>
            </label>
          ))}
        </div>
      );
      break;
    }
    case "file": {
      const ids = fileIds(value);
      const unknown = ids.filter((fileId) => !files[fileId]).length;
      control = (
        <div className="space-y-2.5">
          {ids.length > 0 && (
            <ul aria-label="Hochgeladene Dateien" className="space-y-2">
              {ids
                .filter((fileId) => files[fileId])
                .map((fileId) => {
                  const file = files[fileId];
                  return (
                    <li key={fileId} className="flex items-start gap-1.5">
                      <div className="min-w-0 flex-1">
                        <FileLink file={file} preview={readOnly} meta={file.delivered ? "bei uns eingegangen" : undefined} />
                      </div>
                      {!file.delivered && !readOnly && (
                        <button type="button" className="btn btn-quiet btn-icon mt-1 flex-none" onClick={() => onChange(q.key, ids.filter((other) => other !== fileId), "now")} aria-label={`${file.originalName} entfernen`}>
                          <Icon name="trash" size={14} />
                        </button>
                      )}
                    </li>
                  );
                })}
              {unknown > 0 && <li className="text-sm text-ink-mute">{unknown === 1 ? "Eine weitere Datei liegt uns vor." : `${unknown} weitere Dateien liegen uns vor.`}</li>}
            </ul>
          )}
          <Uploader inputId={id} orderId={orderId} category="BRIEFING" label={ids.length > 0 ? "Weitere Datei hochladen" : "Datei hochladen"} hint={UPLOAD_HINT} disabled={readOnly} invalid={!!error} describedBy={describedBy} hideDone onUploaded={(file) => onUploaded(q.key, file)} />
        </div>
      );
      break;
    }
  }

  const canClear = !q.required && !readOnly && (q.type === "yesno" || (q.type === "select" && grouped)) && isAnswered(value);

  return (
    <div id={`frage-${q.key}`} tabIndex={-1} className={`scroll-mt-4 border-b border-line py-5 outline-none ${highlighted ? "-mx-3 rounded-md border-b-transparent bg-cobalt-wash px-3" : ""}`}>
      {grouped ? (
        <div role={q.type === "multiselect" ? "group" : "radiogroup"} aria-labelledby={`${id}-titel`} aria-describedby={describedBy} aria-required={q.type === "multiselect" ? undefined : q.required || undefined} aria-invalid={q.type === "multiselect" ? undefined : invalid}>
          <p id={`${id}-titel`} className="text-md font-semibold text-ink [overflow-wrap:anywhere]">
            {label}
          </p>
          <QuestionHelp id={id} question={q} />
          <div className="mt-2.5">{control}</div>
        </div>
      ) : (
        <>
          <label htmlFor={id} className="block text-md font-semibold text-ink [overflow-wrap:anywhere]">
            {label}
          </label>
          <QuestionHelp id={id} question={q} />
          <div className="mt-2.5">{control}</div>
        </>
      )}

      {canClear && (
        <button type="button" className="link mt-2 text-sm" onClick={() => onChange(q.key, null, "now")}>
          Auswahl entfernen
        </button>
      )}

      {unconfirmed && (
        <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border border-cobalt-line bg-white px-3 py-2.5">
          <p className="min-w-0 flex-1 basis-48 text-sm text-ink-soft">Diese Angabe kennen wir aus einem früheren Auftrag. Stimmt sie noch? Sonst ändern Sie sie einfach.</p>
          <button type="button" className="btn btn-secondary flex-none" onClick={() => onConfirm(q.key)} disabled={readOnly || confirming}>
            {confirming ? <Spinner /> : <Icon name="check" size={13} />} Stimmt noch
          </button>
        </div>
      )}

      <div className="mt-1.5 min-h-5 text-sm" aria-live="polite">
        {error ? (
          <p id={`${id}-fehler`} className="flex flex-wrap items-center gap-x-3 gap-y-1 font-medium text-red">
            <span className="min-w-0">{error}</span>
            {state === "error" && (
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => onRetry(q.key)}>
                <Icon name="refresh" size={12} /> Erneut speichern
              </button>
            )}
          </p>
        ) : state === "pending" || state === "saving" ? (
          <p className="inline-flex items-center gap-1.5 text-ink-mute">
            <Spinner size={12} /> Wird gespeichert …
          </p>
        ) : state === "saved" ? (
          <p className="inline-flex items-center gap-1.5 text-green">
            <Icon name="check" size={12} /> Gespeichert
          </p>
        ) : null}
      </div>

      {queries.length > 0 && (
        <div className="mt-2 space-y-3">
          {queries.map((query) => (
            <QueryCard key={query.id} query={query} canAnswer={query.canAnswer && !readOnly} answerAction={answerQueryAction} answerHint={q.type === "file" ? undefined : "Wenn sich Ihre Angabe dadurch ändert, passen Sie sie oben einfach an – sie wird automatisch gespeichert."} />
          ))}
        </div>
      )}
    </div>
  );
}

function QuestionHelp({ id, question: q }: { id: string; question: PortalQuestion }) {
  if (!q.help && !q.example && q.sources.length < 2) return null;
  return (
    <div className="mt-1 space-y-0.5 text-base">
      {(q.help || q.example) && (
        <p id={`${id}-hilfe`} className="text-ink-soft [overflow-wrap:anywhere]">
          {q.help}
          {q.help && q.example ? " " : ""}
          {q.example && <span className="text-ink-mute">Beispiel: {q.example}</span>}
        </p>
      )}
      {q.sources.length > 1 && <p className="text-sm text-ink-mute [overflow-wrap:anywhere]">Gilt für {q.sources.join(" und ")} – wir fragen nur einmal.</p>}
    </div>
  );
}

// ── Prüfen und absenden ─────────────────────────────────────────────────────

interface ReviewProps {
  sections: PortalSection[];
  values: Record<string, unknown>;
  flags: Record<string, { prefilled: boolean; confirmed: boolean }>;
  files: Record<string, BriefingFile>;
  open: { key: string; label: string; section: number }[];
  onEdit: (step: number, focus?: string) => void;
}

function Review({ sections, values, flags, files, open, onEdit }: ReviewProps) {
  return (
    <div className="mt-3">
      {open.length > 0 ? (
        <div className="notice notice-warn">
          <Icon name="alert" className="mt-0.5 flex-none" />
          <div className="min-w-0">
            <p className="font-medium">{open.length === 1 ? "Eine Pflichtangabe fehlt noch." : `${open.length} Pflichtangaben fehlen noch.`}</p>
            <ul className="mt-1 space-y-1">
              {open.map((q) => (
                <li key={q.key}>
                  <button type="button" className="link text-left [overflow-wrap:anywhere]" onClick={() => onEdit(q.section, q.key)}>
                    {q.label}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        </div>
      ) : (
        <p className="text-ink-soft">Alle Pflichtangaben sind vollständig. Bitte sehen Sie Ihre Angaben noch einmal durch und senden Sie das Briefing dann ab.</p>
      )}

      {sections.map((section, index) => {
        const visible = section.questions.filter((q) => isVisible(q, values));
        if (visible.length === 0) return null;
        return (
          <section key={section.key} className="mt-6" aria-label={section.title}>
            <div className="flex items-baseline justify-between gap-3 border-b border-line-strong pb-1.5">
              <h3 className="min-w-0 text-md font-semibold [overflow-wrap:anywhere]">{section.title}</h3>
              <button type="button" className="link flex-none text-sm" onClick={() => onEdit(index)}>
                Ändern
              </button>
            </div>
            <dl>
              {visible.map((q) => {
                const value = values[q.key];
                const has = isAnswered(value);
                const pendingConfirm = has && !!flags[q.key]?.prefilled && !flags[q.key]?.confirmed;
                const ids = q.type === "file" ? fileIds(value) : [];
                return (
                  <div key={q.key} className="border-b border-line py-2.5">
                    <dt className="text-sm text-ink-mute [overflow-wrap:anywhere]">{q.label}</dt>
                    <dd className="mt-0.5 min-w-0">
                      {!has ? (
                        q.required ? (
                          <button type="button" className="link font-medium text-red" onClick={() => onEdit(index, q.key)}>
                            Fehlt noch – jetzt ergänzen
                          </button>
                        ) : (
                          <span className="text-ink-faint">Keine Angabe</span>
                        )
                      ) : q.type === "file" ? (
                        <span className="text-ink [overflow-wrap:anywhere]">{ids.map((fileId) => files[fileId]?.originalName).filter(Boolean).join(", ") || (ids.length === 1 ? "1 Datei" : `${ids.length} Dateien`)}</span>
                      ) : (
                        <span className="prose-plain text-ink">{answerText(q, value)}</span>
                      )}
                      {pendingConfirm && (
                        <button type="button" className="link ml-2 text-sm font-medium text-amber" onClick={() => onEdit(index, q.key)}>
                          Bitte bestätigen
                        </button>
                      )}
                    </dd>
                  </div>
                );
              })}
            </dl>
          </section>
        );
      })}
    </div>
  );
}
