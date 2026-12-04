"use client";

import Link from "next/link";
import { useState, useTransition } from "react";
import { ActionForm, Field, Spinner, SubmitButton } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import type { ActionResult, FormActionFn } from "@/lib/action-types";

interface Suggestion {
  id: string;
  kind: "TASK" | "CHANGE";
  title: string;
  origin: string;
  dueDate: string | null;
  reason: string;
  customerSide: boolean;
}

interface Adopted {
  kind: string;
  label: string;
  href: string;
}

type SuggestFn = (input: { orderId: string; notes: string }) => Promise<ActionResult<{ suggestions: Suggestion[]; ignored: number }>>;

/**
 * Notizen einfügen, Vorschläge prüfen, einzeln übernehmen. Die Vorschläge leben nur in diesem
 * Fenster: Gespeichert wird erst, was mit „Als Aufgabe anlegen“ oder „Als Nachtrag vorbereiten“
 * übernommen wird.
 */
export function NotesWorkbench({ orderId, orderLabel, suggest, adopt, canTask, canChange }: { orderId: string; orderLabel: string; suggest: SuggestFn; adopt: FormActionFn; canTask: boolean; canChange: boolean }) {
  const [notes, setNotes] = useState("");
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ suggestions: Suggestion[]; ignored: number } | null>(null);
  const [dismissed, setDismissed] = useState<Set<string>>(new Set());
  const [adopted, setAdopted] = useState<Record<string, Adopted>>({});

  const run = () => {
    setError(null);
    if (!notes.trim()) {
      setError("Bitte zuerst Notizen einfügen.");
      return;
    }
    startTransition(async () => {
      const response = await suggest({ orderId, notes });
      if (!response.ok) {
        setError(response.error);
        return;
      }
      setResult(response.data ?? { suggestions: [], ignored: 0 });
      setDismissed(new Set());
      setAdopted({});
    });
  };

  const visible = (result?.suggestions ?? []).filter((s) => !dismissed.has(s.id));
  const openCount = visible.filter((s) => !adopted[s.id]).length;

  return (
    <div className="grid gap-x-10 gap-y-6 xl:grid-cols-[minmax(0,26rem)_minmax(0,1fr)]">
      <div>
        <label htmlFor="assistent-notizen" className="label">
          Gesprächsnotizen zu {orderLabel}
        </label>
        <textarea
          id="assistent-notizen"
          className="input mt-1.5 min-h-56 w-full"
          rows={10}
          maxLength={20000}
          value={notes}
          onChange={(event) => setNotes(event.target.value)}
          placeholder={"Ein Punkt je Zeile, zum Beispiel:\nTexte für die Leistungsseite bis 12.12. schicken\nKunde möchte zusätzlich eine Karriere-Seite"}
          data-autofocus
        />
        <p className="mt-1 text-sm text-ink-mute">Die Notizen werden nicht gespeichert und verlassen den Server nicht. Erkannt werden Sätze mit Handlungsverb oder Frist (Aufgabe) und Hinweise wie „zusätzlich“ oder „nicht im Angebot“ (Nachtrag).</p>
        {error && (
          <p role="alert" className="mt-2 text-sm text-red">
            {error}
          </p>
        )}
        <button type="button" className="btn btn-primary mt-3" onClick={run} disabled={pending}>
          {pending && <Spinner />} {result ? "Vorschläge neu erstellen" : "Vorschläge erstellen"}
        </button>
      </div>

      <div className="min-w-0" aria-live="polite">
        {!result ? (
          <p className="text-sm text-ink-mute xl:pt-6">Hier erscheinen die Vorschläge. Es wird nichts angelegt, bevor Sie einen Vorschlag einzeln übernehmen.</p>
        ) : visible.length === 0 ? (
          <p className="text-sm text-ink-soft xl:pt-6">{result.suggestions.length === 0 ? "In den Notizen wurde nichts erkannt, das nach Aufgabe oder Nachtrag klingt. Es wurde nichts angelegt." : "Alle Vorschläge sind verworfen. Es wurde nichts weiter angelegt."}</p>
        ) : (
          <>
            <p className="text-sm text-ink-mute">
              <span className="num">{openCount}</span> {openCount === 1 ? "Vorschlag" : "Vorschläge"} offen
              {result.ignored > 0 && (
                <>
                  {" · "}
                  <span className="num">{result.ignored}</span> {result.ignored === 1 ? "Satz" : "Sätze"} ohne Vorschlag
                </>
              )}
            </p>
            <ul className="mt-2 divide-y divide-line border-y border-line">
              {visible.map((s) => {
                const done = adopted[s.id];
                return (
                  <li key={s.id} className="py-3.5" data-vorschlag={s.id}>
                    <p className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-sm">
                      <span className="label">{s.kind === "CHANGE" ? "Nachtrag?" : "Aufgabe"}</span>
                      <span className="text-ink-mute [overflow-wrap:anywhere]">{s.reason}</span>
                      {s.customerSide && <span className="text-ink-mute">· liegt beim Kunden</span>}
                    </p>
                    {done ? (
                      <div className="mt-1.5">
                        <p className="text-base text-ink [overflow-wrap:anywhere]">{s.title}</p>
                        <p className="mt-1 flex flex-wrap items-center gap-x-3 text-sm text-green">
                          <span className="inline-flex items-center gap-1">
                            <Icon name="check" size={12} /> {done.kind === "nachtrag" ? "Als Entwurf vorbereitet" : "Angelegt"}
                          </span>
                          <Link href={done.href} className="link">
                            {done.label}
                          </Link>
                        </p>
                      </div>
                    ) : (
                      <ActionForm action={adopt} className="mt-2 grid gap-3 sm:grid-cols-[minmax(0,1fr)_10.5rem]" onSuccess={(r) => setAdopted((current) => ({ ...current, [s.id]: r.data as Adopted }))}>
                        <input type="hidden" name="orderId" value={orderId} />
                        <input type="hidden" name="origin" value={s.origin} />
                        <Field label="Titel" name="title" defaultValue={s.title} required maxLength={200} size="sm" />
                        <Field label="Frist (nur Aufgabe)" name="dueDate" type="date" defaultValue={s.dueDate ?? ""} size="sm" />
                        <div className="flex flex-wrap items-center gap-2 sm:col-span-2">
                          {canTask && (
                            <SubmitButton name="als" value="aufgabe" className={`btn btn-sm ${s.kind === "TASK" ? "btn-primary" : "btn-secondary"}`} pendingLabel="Legt an …">
                              Als Aufgabe anlegen
                            </SubmitButton>
                          )}
                          {canChange && (
                            <SubmitButton name="als" value="nachtrag" className={`btn btn-sm ${s.kind === "CHANGE" ? "btn-primary" : "btn-secondary"}`} pendingLabel="Bereitet vor …">
                              Als Nachtrag vorbereiten
                            </SubmitButton>
                          )}
                          <button type="button" className="btn btn-quiet btn-sm" onClick={() => setDismissed((current) => new Set(current).add(s.id))}>
                            Verwerfen
                          </button>
                          {!canTask && !canChange && <span className="text-sm text-ink-mute">Zum Übernehmen fehlt Ihnen das Recht, Aufgaben oder Aufträge zu bearbeiten.</span>}
                        </div>
                      </ActionForm>
                    )}
                  </li>
                );
              })}
            </ul>
            <p className="mt-2 text-sm text-ink-mute">Aufgaben entstehen intern und ohne zuständige Person. Ein Nachtrag entsteht als Entwurf ohne Preis – angeboten wird er erst im Umfang des Auftrags.</p>
          </>
        )}
      </div>
    </div>
  );
}
