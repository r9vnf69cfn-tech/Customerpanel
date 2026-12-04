"use client";

import Link from "next/link";
import { useState, useTransition } from "react";
import { Spinner } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import type { ActionResult } from "@/lib/action-types";

interface SummaryData {
  text: string;
  provider: string;
  sources: { label: string; href: string }[];
}

type SummarizeFn = (input: { topic: "versprechen" | "gespraech"; orderId?: string; companyId?: string }) => Promise<ActionResult<SummaryData>>;

/**
 * Optionale Zusammenfassung in Worten. Ohne eingerichteten Anbieter steht hier nur, dass die
 * Funktion nicht eingerichtet ist – es gibt keine Schaltfläche und keinen Aufruf.
 */
export function AiSummary({ configured, action, topic, orderId, companyId, settingsHref }: { configured: boolean; action: SummarizeFn; topic: "versprechen" | "gespraech"; orderId?: string; companyId?: string; settingsHref?: string | null }) {
  const [pending, startTransition] = useTransition();
  const [summary, setSummary] = useState<SummaryData | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (!configured) {
    return (
      <section aria-label="KI-Zusammenfassung" className="border-t border-line pt-4">
        <h2 className="text-md">Zusammenfassung in Worten</h2>
        <p className="mt-1.5 max-w-2xl text-sm text-ink-mute">
          Nicht eingerichtet. Es ist kein KI-Anbieter hinterlegt; die Liste oben entsteht nach festen Regeln aus den Vorgängen und ist vollständig.
          {settingsHref && (
            <>
              {" "}
              <Link href={settingsHref} className="link">
                Stand der Anbindungen ansehen
              </Link>
            </>
          )}
        </p>
      </section>
    );
  }

  const run = () => {
    setError(null);
    startTransition(async () => {
      const result = await action({ topic, orderId, companyId });
      if (result.ok && result.data) setSummary(result.data);
      else setError(result.ok ? "Es kam kein Text zurück." : result.error);
    });
  };

  return (
    <section aria-label="KI-Zusammenfassung" className="border-t border-line pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-md">Zusammenfassung in Worten</h2>
        <button type="button" className="btn btn-secondary btn-sm" onClick={run} disabled={pending}>
          {pending ? <Spinner size={13} /> : <Icon name="sparkle" size={13} />} {summary ? "Neu zusammenfassen" : "Liste zusammenfassen lassen"}
        </button>
      </div>
      <p className="mt-1.5 max-w-2xl text-sm text-ink-mute">Der Anbieter erhält genau die Zeilen dieser Liste – nichts, was Sie hier nicht sehen. Der Text löst keine Aktion aus.</p>
      {error && (
        <p role="alert" className="notice notice-bad mt-3 text-sm">
          {error}
        </p>
      )}
      {summary && (
        <div className="mt-3 rounded-md border border-line bg-sheet p-4" aria-live="polite">
          <p className="label">KI-Text · {summary.provider} · nicht geprüft</p>
          <p className="mt-2 max-w-3xl whitespace-pre-wrap text-base text-ink [overflow-wrap:anywhere]">{summary.text}</p>
          <p className="label mt-4">Quellen</p>
          <ol className="mt-1 grid gap-x-6 gap-y-0.5 text-sm sm:grid-cols-2">
            {summary.sources.map((source, index) => (
              <li key={index} className="flex min-w-0 gap-2">
                <span className="num flex-none text-ink-mute">[{index + 1}]</span>
                <Link href={source.href} className="link min-w-0 [overflow-wrap:anywhere]">
                  {source.label}
                </Link>
              </li>
            ))}
          </ol>
        </div>
      )}
    </section>
  );
}
