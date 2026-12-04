import Link from "next/link";
import { formatDay, toDay } from "@/lib/dates";
import { mentionsBudget, portalLink } from "./links";

export interface HistoryRow {
  id: string;
  title: string;
  body: string;
  occurredAt: Date;
  authorUserId: string | null;
  authorContactId: string | null;
  authorLabel: string | null;
  linkUrl: string | null;
  linkLabel: string | null;
  orderTitle?: string | null;
}

/**
 * Verlauf aus Sicht des Kunden: nur veröffentlichte Einträge. Urheber ist eine Person (Kontakt
 * oder Teammitglied) – Einträge von Regeln und Zeitgebern erscheinen unter dem Namen der Agentur.
 */
export function HistoryList({ rows, agencyName, canApproveBudget, preview, compact }: { rows: HistoryRow[]; agencyName: string; canApproveBudget: boolean; preview: boolean; compact?: boolean }) {
  return (
    <ol className="border-t border-line">
      {rows.map((row) => {
        const link = portalLink(row.linkUrl, row.linkLabel, { canApproveBudget, preview });
        const author = row.authorContactId || row.authorUserId ? row.authorLabel : agencyName;
        const body = !compact && row.body && (canApproveBudget || !mentionsBudget(row.linkUrl)) ? row.body : "";
        return (
          <li key={row.id} className="grid grid-cols-[5.25rem_minmax(0,1fr)] gap-x-3 border-b border-line py-2.5">
            <time dateTime={row.occurredAt.toISOString()} className="num text-base text-ink-mute">
              {formatDay(toDay(row.occurredAt))}
            </time>
            <div className="min-w-0">
              <p className="text-ink [overflow-wrap:anywhere]">{row.title}</p>
              {body && <p className="prose-plain mt-0.5 line-clamp-4 text-sm text-ink-soft">{body}</p>}
              <p className="mt-0.5 text-sm text-ink-mute [overflow-wrap:anywhere]">
                {[author, row.orderTitle].filter(Boolean).join(" · ")}
                {link && (
                  <>
                    {author || row.orderTitle ? " · " : ""}
                    {link.file ? (
                      <a href={link.href} target="_blank" rel="noopener" className="link">
                        {link.label}
                      </a>
                    ) : (
                      <Link href={link.href} className="link">
                        {link.label}
                      </Link>
                    )}
                  </>
                )}
              </p>
            </div>
          </li>
        );
      })}
    </ol>
  );
}
