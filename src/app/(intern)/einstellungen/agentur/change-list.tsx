import type { AgencyChange } from "@/server/settings";

/** Änderungen des Entwurfs gegenüber dem veröffentlichten Stand: Angabe, vorher, neu. */
export function ChangeList({ changes }: { changes: AgencyChange[] }) {
  return (
    <div className="text-sm">
      <div className="hidden gap-x-5 pb-1 sm:grid sm:grid-cols-[11rem_minmax(0,1fr)_minmax(0,1fr)]">
        <span className="label">Angabe</span>
        <span className="label">Veröffentlicht</span>
        <span className="label">Entwurf</span>
      </div>
      <ul className="border-b border-line">
        {changes.map((change) => (
          <li key={change.key} className="grid grid-cols-2 gap-x-5 border-t border-line py-1.5 sm:grid-cols-[11rem_minmax(0,1fr)_minmax(0,1fr)]">
            <p className="col-span-2 text-ink-mute [overflow-wrap:anywhere] sm:col-span-1">{change.label}</p>
            <p className="min-w-0 whitespace-pre-line text-ink-soft [overflow-wrap:anywhere]">
              <span className="mr-1.5 text-xs text-ink-faint sm:hidden">bisher</span>
              {change.before}
            </p>
            <p className="min-w-0 whitespace-pre-line text-ink [overflow-wrap:anywhere]">
              <span className="mr-1.5 text-xs text-ink-faint sm:hidden">neu</span>
              {change.after}
            </p>
          </li>
        ))}
      </ul>
    </div>
  );
}
