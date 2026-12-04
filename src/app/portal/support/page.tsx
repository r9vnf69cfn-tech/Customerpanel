import type { Metadata } from "next";
import Link from "next/link";
import { Icon } from "@/components/ui/icons";
import { State } from "@/components/ui/page";
import { formatDay } from "@/lib/dates";
import { db } from "@/lib/db";
import { portalTicketScope } from "@/server/support";
import { getViewer } from "../data";
import { PORTAL_TICKET_STATE } from "./wording";

export const metadata: Metadata = { title: "Support" };

const RANK: Record<string, number> = { WAITING_CUSTOMER: 0, NEW: 1, IN_PROGRESS: 1, RESOLVED: 2, CLOSED: 3 };

/** Anliegen des Kunden: oben der Weg, etwas zu melden, darunter der Stand der bisherigen Anliegen. */
export default async function PortalSupportPage() {
  const viewer = await getViewer();
  const tickets = await db.ticket.findMany({
    where: portalTicketScope(viewer),
    orderBy: { updatedAt: "desc" },
    take: 100,
    select: { id: true, number: true, title: true, status: true, createdAt: true, reporterLabel: true, reporterContactId: true, managedSite: { select: { name: true } } },
  });
  const sorted = [...tickets].sort((a, b) => (RANK[a.status] ?? 1) - (RANK[b.status] ?? 1));
  const waiting = tickets.filter((t) => t.status === "WAITING_CUSTOMER").length;

  return (
    <div className="max-w-2xl">
      <h1 className="text-2xl sm:text-3xl">Support</h1>
      <p className="mt-2 text-ink-soft">
        {waiting > 0
          ? waiting === 1
            ? "Zu einem Anliegen warten wir auf Ihre Antwort."
            : `Zu ${waiting} Anliegen warten wir auf Ihre Antwort.`
          : "Etwas an Ihrer Website funktioniert nicht oder soll geändert werden? Schreiben Sie es uns – am besten mit der Adresse der Seite und einem Bildschirmfoto."}
      </p>
      {viewer.preview ? (
        <p className="mt-4 text-sm text-ink-mute">In der Vorschau lässt sich kein Anliegen melden.</p>
      ) : (
        <Link href="/portal/support/neu" className="btn btn-primary btn-lg mt-5 w-full sm:w-auto">
          <Icon name="plus" size={14} /> Anliegen melden
        </Link>
      )}

      <section aria-labelledby="anliegen-titel" className="mt-10">
        <h2 id="anliegen-titel" className="mb-1 text-lg">
          Ihre Anliegen
        </h2>
        {sorted.length === 0 ? (
          <p className="border-y border-line py-5 text-ink-mute">Sie haben noch kein Anliegen gemeldet.</p>
        ) : (
          <ul className="border-t border-line">
            {sorted.map((t) => {
              const state = PORTAL_TICKET_STATE[t.status] ?? PORTAL_TICKET_STATE.NEW;
              return (
                <li key={t.id} className="border-b border-line">
                  <Link href={`/portal/support/${t.id}`} className="flex min-h-14 items-start gap-3 py-3.5 hover:bg-ink/[0.025]">
                    <span className="min-w-0 flex-1">
                      <span className="block font-semibold text-ink [overflow-wrap:anywhere]">{t.title}</span>
                      <span className="block text-sm text-ink-mute [overflow-wrap:anywhere]">
                        <span className="num">{t.number}</span> · gemeldet am <span className="num">{formatDay(t.createdAt)}</span>
                        {t.reporterContactId !== viewer.contactId && t.reporterLabel ? ` von ${t.reporterLabel}` : ""}
                        {t.managedSite ? ` · ${t.managedSite.name}` : ""}
                      </span>
                      <State tone={state.tone} className="mt-1">{state.label}</State>
                    </span>
                    <Icon name="chevron-right" size={14} className="mt-1.5 flex-none text-ink-faint" />
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
