import { formatDay, formatDayWeekday } from "@/lib/dates";

export interface DateRow {
  key: string;
  kind: "MEETING" | "MILESTONE";
  title: string;
  day: Date;
  time: string | null;
  durationMinutes: number | null;
  location: string | null;
  baseline: Date | null;
  orderTitle?: string | null;
}

/** Termine und geplante Meilensteine untereinander: Datum links in tabellarischen Ziffern. */
export function DateList({ dates, label }: { dates: DateRow[]; label: string }) {
  return (
    <ul aria-label={label} className="border-t border-line">
      {dates.map((d) => (
        <li key={d.key} className="grid grid-cols-[5.25rem_minmax(0,1fr)] gap-x-3 border-b border-line py-2.5">
          <div className="num text-base text-ink-soft">
            <span className="block">{formatDayWeekday(d.day)}</span>
            {d.time && <span className="block text-sm text-ink-mute">{d.time} Uhr</span>}
          </div>
          <div className="min-w-0">
            <p className="font-medium text-ink [overflow-wrap:anywhere]">{d.title}</p>
            <p className="text-sm text-ink-mute [overflow-wrap:anywhere]">
              {d.kind === "MEETING" ? [d.location, d.durationMinutes ? `${d.durationMinutes} Minuten` : null].filter(Boolean).join(" · ") || "Termin" : "Geplanter Meilenstein"}
              {d.baseline && <span className="num whitespace-normal"> · ursprünglich {formatDay(d.baseline)}</span>}
              {d.orderTitle && <span> · {d.orderTitle}</span>}
            </p>
          </div>
        </li>
      ))}
    </ul>
  );
}
