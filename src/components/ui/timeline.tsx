import Link from "next/link";
import { Icon } from "@/components/ui/icons";
import { clock, formatDayLong, isoDay, toDay } from "@/lib/dates";
import { ACTIVITY_TYPE } from "@/lib/labels";

export interface FeedItem {
  id: string;
  type: string;
  title: string;
  body: string;
  occurredAt: Date;
  authorLabel: string | null;
  visibility: "INTERNAL" | "CLIENT";
  linkUrl?: string | null;
  linkLabel?: string | null;
  /** Zusatz hinter dem Titel, z. B. der Auftrag in einer kundenweiten Ansicht. */
  context?: { label: string; href: string } | null;
}

/**
 * Verlauf: nach Tagen gegliedert, Uhrzeit und Art links, der Vorgang rechts. Was der Kunde
 * im Portal sieht, ist gekennzeichnet – alles andere ist intern.
 */
export function ActivityFeed({ items, showVisibility = true, empty = "Noch keine Einträge.", compact = false }: { items: FeedItem[]; showVisibility?: boolean; empty?: string; /** Für schmale Spalten: Art über dem Vorgang statt daneben. */ compact?: boolean }) {
  if (items.length === 0) return <p className="text-sm text-ink-mute">{empty}</p>;
  const days = new Map<string, FeedItem[]>();
  for (const item of items) {
    const key = isoDay(toDay(item.occurredAt));
    const list = days.get(key) ?? [];
    list.push(item);
    days.set(key, list);
  }
  return (
    <div className="space-y-5">
      {Array.from(days.entries()).map(([dayKey, entries]) => (
        <section key={dayKey} aria-label={formatDayLong(toDay(entries[0].occurredAt))}>
          <h3 className="label border-b border-line pb-1.5">{formatDayLong(toDay(entries[0].occurredAt))}</h3>
          <ol>
            {entries.map((item) => (
              <li key={item.id} className={`grid grid-cols-[2.75rem_minmax(0,1fr)] gap-x-3 border-b border-line py-2.5 last:border-b-0 ${compact ? "" : "sm:grid-cols-[2.75rem_7.5rem_minmax(0,1fr)]"}`}>
                <time dateTime={item.occurredAt.toISOString()} className="num pt-px text-sm text-ink-mute">
                  {clock(item.occurredAt)}
                </time>
                <span className={`label col-start-2 pt-0.5 ${compact ? "" : "sm:col-start-auto"}`}>{ACTIVITY_TYPE[item.type] ?? item.type}</span>
                <div className={`col-start-2 min-w-0 ${compact ? "" : "sm:col-start-auto"}`}>
                  <p className="text-base text-ink [overflow-wrap:anywhere]">
                    {item.title}
                    {item.context && (
                      <>
                        {" "}
                        <Link href={item.context.href} className="text-ink-mute underline decoration-line-strong underline-offset-2 hover:text-ink">
                          {item.context.label}
                        </Link>
                      </>
                    )}
                  </p>
                  {item.body && <p className="prose-plain mt-0.5 line-clamp-4 text-sm text-ink-soft">{item.body}</p>}
                  <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-ink-mute">
                    {item.authorLabel && <span>{item.authorLabel}</span>}
                    {showVisibility && item.visibility === "CLIENT" && (
                      <span className="inline-flex items-center gap-1 text-cobalt-deep">
                        <Icon name="eye" size={12} /> Im Kundenportal sichtbar
                      </span>
                    )}
                    {item.linkUrl && (
                      <Link href={item.linkUrl} className="link">
                        {item.linkLabel ?? "Öffnen"}
                      </Link>
                    )}
                  </p>
                </div>
              </li>
            ))}
          </ol>
        </section>
      ))}
    </div>
  );
}
