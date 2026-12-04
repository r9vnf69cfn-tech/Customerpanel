"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { stopTimerAction } from "@/app/(intern)/zeiten/actions";
import { ActionButton } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";

/** Laufende Zeitmessung in der Kopfleiste: Dauer, Sprung zur Zeiterfassung, Stoppen und Buchen. */
export function TimerChip({ startedAt, elapsedMinutes, label }: { startedAt: string; elapsedMinutes: number; label: string }) {
  const [minutes, setMinutes] = useState(elapsedMinutes);
  useEffect(() => {
    const id = window.setInterval(() => setMinutes(Math.max(0, Math.floor((Date.now() - new Date(startedAt).getTime()) / 60000))), 15000);
    return () => window.clearInterval(id);
  }, [startedAt]);
  const text = `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}`;
  return (
    <span className="mr-0.5 inline-flex h-7 flex-none items-stretch rounded-sm border border-line-strong bg-sheet" data-timer-chip>
      <Link href="/zeiten" className="flex items-center gap-1.5 rounded-l-sm pl-2 pr-1.5 text-sm hover:bg-well" title={`Zeitmessung läuft: ${label}`} aria-label={`Zeitmessung läuft seit ${text} Stunden: ${label}. Zur Zeiterfassung`}>
        <span className="h-1.5 w-1.5 flex-none rounded-full bg-cobalt" aria-hidden="true" />
        <span className="num font-medium">{text}</span>
      </Link>
      <ActionButton action={stopTimerAction} className="flex items-center rounded-r-sm border-l border-line px-1.5 text-ink-mute hover:bg-well hover:text-ink" title="Zeitmessung stoppen und buchen" ariaLabel="Zeitmessung stoppen und buchen">
        <Icon name="stop" size={12} />
      </ActionButton>
    </span>
  );
}
