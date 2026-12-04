import Link from "next/link";
import { Icon } from "@/components/ui/icons";
import { Money } from "@/components/ui/page";
import { formatDay } from "@/lib/dates";
import type { Entry, EntryGroup } from "@/server/assistant/context";

const TONE: Record<Entry["tone"], string> = { neutral: "text-ink-mute", ok: "text-green", warn: "text-amber", bad: "text-red", info: "text-cobalt" };

/** Quelle einer Zeile: immer ein Link zu dem Vorgang, aus dem die Angabe stammt. */
export function SourceLink({ href, label }: { href: string; label: string }) {
  return (
    <Link href={href} className="link inline-flex max-w-full items-baseline gap-1 text-sm [overflow-wrap:anywhere]">
      <span>{label}</span>
      <Icon name="arrow-right" size={11} className="flex-none translate-y-px" />
    </Link>
  );
}

/** Eine Gruppe einer Zusammenstellung: Zeilen mit Datum, Aussage, Zustand, Betrag und Quelle. */
export function EntryGroupList({ group, showAmounts }: { group: EntryGroup; showAmounts: boolean }) {
  const hasCents = showAmounts && group.entries.some((e) => e.cents != null);
  return (
    <section aria-labelledby={`gruppe-${group.key}`} className="border-t border-line pt-4">
      <h2 id={`gruppe-${group.key}`} className="flex items-baseline gap-2 text-md">
        {group.title}
        {group.entries.length > 0 && <span className="num text-sm font-normal text-ink-mute">{group.entries.length}</span>}
      </h2>
      {group.entries.length === 0 ? (
        <p className="mt-1.5 text-sm text-ink-mute">{group.empty}</p>
      ) : (
        <ul className="mt-2 divide-y divide-line">
          {group.entries.map((entry) => (
            <li key={entry.id} className={`grid gap-x-5 gap-y-1 py-2.5 sm:grid-cols-[5.5rem_minmax(0,1fr)_minmax(0,13rem)] ${hasCents ? "lg:grid-cols-[5.5rem_minmax(0,1fr)_7rem_minmax(0,13rem)]" : ""}`}>
              <p className={`num text-sm text-ink-mute sm:pt-0.5 ${entry.day ? "" : "hidden sm:block"}`}>{entry.day ? formatDay(entry.day) : <span aria-hidden="true">–</span>}</p>
              <div className="min-w-0">
                <p className="text-base text-ink [overflow-wrap:anywhere]">{entry.text}</p>
                {entry.detail && <p className="mt-0.5 text-sm text-ink-soft [overflow-wrap:anywhere]">{entry.detail}</p>}
                {entry.note && <p className={`mt-0.5 text-sm ${TONE[entry.tone]}`}>{entry.note}</p>}
                {hasCents && entry.cents != null && (
                  <p className="mt-0.5 text-sm text-ink-soft lg:hidden">
                    <Money cents={entry.cents} /> netto
                  </p>
                )}
              </div>
              {hasCents && <p className="hidden text-right text-base lg:block">{entry.cents != null ? <Money cents={entry.cents} /> : <span className="text-ink-faint">–</span>}</p>}
              <p className="min-w-0 sm:text-right">
                <SourceLink href={entry.source.href} label={entry.source.label} />
              </p>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
