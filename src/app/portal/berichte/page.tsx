import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Icon } from "@/components/ui/icons";
import { EmptyState } from "@/components/ui/page";
import { formatDay, formatPeriod } from "@/lib/dates";
import { db } from "@/lib/db";
import { portalReportScope, portalUpdateScope } from "@/server/reports";
import { getViewer } from "../data";

export const metadata: Metadata = { title: "Berichte" };

/**
 * Veröffentlichte Berichte und Updates der eigenen Firma – nur für Kontakte, die in mindestens
 * einem Auftrag Berichte sehen dürfen (dieselbe Regel wie beim einzelnen Bericht und beim PDF).
 */
export default async function PortalReportsPage() {
  const viewer = await getViewer();
  const reader = await db.orderContact.count({ where: { contactId: viewer.contactId, portalAccess: true, seesReports: true, order: { companyId: viewer.companyId, status: { not: "CANCELLED" } } } });
  if (reader === 0) notFound();
  const [reports, updates] = await Promise.all([
    db.report.findMany({ where: portalReportScope(viewer), orderBy: [{ periodStart: "desc" }, { publishedAt: "desc" }], take: 100, select: { id: true, title: true, periodStart: true, periodEnd: true, publishedAt: true, order: { select: { title: true } } } }),
    db.clientUpdate.findMany({ where: portalUpdateScope(viewer), orderBy: { publishedAt: "desc" }, take: 30, select: { id: true, title: true, body: true, publishedAt: true, order: { select: { id: true, title: true } } } }),
  ]);

  return (
    <div className="max-w-3xl">
      <Link href="/portal" className="-ml-1 inline-flex h-8 items-center gap-1.5 rounded-sm px-1 text-base text-ink-mute hover:text-ink">
        <Icon name="arrow-left" size={13} />
        Übersicht
      </Link>
      <h1 className="mt-3 text-2xl sm:text-3xl">Berichte</h1>
      <p className="mt-2 text-md text-ink-soft">Was wir im Zeitraum getan haben, was die Zahlen zeigen und was als Nächstes ansteht.</p>

      <section className="mt-6" aria-labelledby="berichte-liste">
        <h2 id="berichte-liste" className="sr-only">
          Berichte
        </h2>
        {reports.length === 0 ? (
          <EmptyState icon="chart" title="Noch kein Bericht veröffentlicht">
            Sobald wir einen Bericht für Sie bereitstellen, finden Sie ihn hier – und wir benachrichtigen Sie per E-Mail.
          </EmptyState>
        ) : (
          <ul className="border-t border-line">
            {reports.map((r) => (
              <li key={r.id} className="border-b border-line">
                <Link href={`/portal/berichte/${r.id}`} className="group flex items-center justify-between gap-3 py-3.5">
                  <span className="min-w-0">
                    <span className="block text-md font-medium text-ink group-hover:text-cobalt [overflow-wrap:anywhere]">{r.title}</span>
                    <span className="mt-0.5 block text-sm text-ink-mute [overflow-wrap:anywhere]">
                      <span className="num">{formatPeriod(r.periodStart, r.periodEnd)}</span>
                      {r.publishedAt ? <> · veröffentlicht <span className="num">{formatDay(r.publishedAt)}</span></> : null}
                    </span>
                  </span>
                  <Icon name="chevron-right" size={16} className="flex-none text-ink-faint group-hover:text-cobalt" />
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>

      {updates.length > 0 && (
        <section className="mt-10" aria-labelledby="updates-liste">
          <h2 id="updates-liste" className="text-lg">
            Zwischenstände
          </h2>
          <ul className="mt-2 border-t border-line">
            {updates.map((u) => (
              <li key={u.id} className="border-b border-line py-3">
                <details className="group">
                  <summary className="flex cursor-pointer list-none items-start justify-between gap-3 [&::-webkit-details-marker]:hidden">
                    <span className="min-w-0">
                      <span className="block text-md font-medium [overflow-wrap:anywhere]">{u.title}</span>
                      <span className="num mt-0.5 block text-sm text-ink-mute">{formatDay(u.publishedAt)}</span>
                    </span>
                    <Icon name="chevron-down" size={16} className="mt-1 flex-none text-ink-faint transition-transform group-open:rotate-180" />
                  </summary>
                  <p className="mt-2 whitespace-pre-line text-base text-ink-soft [overflow-wrap:anywhere]">{u.body}</p>
                  <Link href={`/portal/auftraege/${u.order.id}`} className="link mt-2 inline-block text-base">
                    Zum Auftrag „{u.order.title}“
                  </Link>
                </details>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
