import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { portalFileUrl } from "@/components/portal/file-link";
import { ActionForm, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { State } from "@/components/ui/page";
import { formatDay, formatInstant } from "@/lib/dates";
import { db } from "@/lib/db";
import { getAgency } from "@/lib/settings";
import { portalTicketScope, ticketThread } from "@/server/support";
import { getViewer } from "../../data";
import { replyTicketAction } from "../actions";
import { PORTAL_TICKET_STATE } from "../wording";

export const metadata: Metadata = { title: "Anliegen" };

/**
 * Ein Anliegen aus Sicht des Kunden: Stand, die eigene Meldung und das Gespräch. Interne Notizen,
 * Einordnung und Zeiten erscheinen hier nicht.
 */
export default async function PortalTicketPage({ params }: { params: Promise<{ ticketId: string }> }) {
  const { ticketId } = await params;
  const viewer = await getViewer();
  const ticket = await db.ticket.findFirst({
    where: { AND: [{ id: ticketId }, portalTicketScope(viewer)] },
    select: { id: true, number: true, title: true, description: true, url: true, status: true, createdAt: true, companyId: true, reporterLabel: true, screenshotFileId: true, managedSite: { select: { name: true } } },
  });
  if (!ticket) notFound();
  const [thread, agency, screenshot] = await Promise.all([
    ticketThread(ticket, { clientOnly: true }),
    getAgency(),
    ticket.screenshotFileId
      ? db.fileAsset.findFirst({ where: { id: ticket.screenshotFileId, deletedAt: null, OR: [{ uploadedByContactId: viewer.contactId }, { visibility: "CLIENT", publishedAt: { not: null } }] }, select: { id: true, originalName: true } })
      : null,
  ]);
  const state = PORTAL_TICKET_STATE[ticket.status] ?? PORTAL_TICKET_STATE.NEW;
  const messages = thread.filter((e) => e.kind === "reply" || e.kind === "customer");
  const closed = ticket.status === "CLOSED";

  return (
    <div className="max-w-2xl">
      <Link href="/portal/support" className="-ml-1 inline-flex h-8 items-center gap-1.5 rounded-sm px-1 text-base text-ink-mute hover:text-ink">
        <Icon name="arrow-left" size={13} />
        Support
      </Link>
      <header className="mt-3">
        <p className="label">
          Anliegen <span className="num">{ticket.number}</span>
        </p>
        <h1 className="mt-1 text-2xl [overflow-wrap:anywhere] sm:text-3xl">{ticket.title}</h1>
        <p className="mt-2">
          <State tone={state.tone}>{state.label}</State>
        </p>
        <p className="mt-1 text-sm text-ink-mute [overflow-wrap:anywhere]">
          Gemeldet am <span className="num">{formatDay(ticket.createdAt)}</span>
          {ticket.reporterLabel ? ` von ${ticket.reporterLabel}` : ""}
          {ticket.managedSite ? ` · ${ticket.managedSite.name}` : ""}
        </p>
      </header>

      <section aria-label="Ihre Meldung" className="mt-6 border-y border-line py-5">
        {ticket.description && <p className="whitespace-pre-wrap text-ink [overflow-wrap:anywhere]">{ticket.description}</p>}
        {ticket.url && (
          <p className="mt-3 text-base">
            <span className="text-ink-mute">Betroffene Seite: </span>
            <a href={ticket.url} target="_blank" rel="noopener noreferrer" className="link [overflow-wrap:anywhere]">
              {ticket.url}
            </a>
          </p>
        )}
        {screenshot && (
          <a href={portalFileUrl(screenshot.id, viewer.preview)} target="_blank" rel="noopener" className="mt-3 flex min-h-11 items-center gap-2.5 rounded-md border border-line bg-white px-3 py-2 hover:border-ink-mute">
            <Icon name="image" size={15} className="flex-none text-ink-mute" />
            <span className="min-w-0 font-medium [overflow-wrap:anywhere]">{screenshot.originalName}</span>
          </a>
        )}
      </section>

      <section aria-labelledby="gespraech-titel" className="mt-8">
        <h2 id="gespraech-titel" className="mb-1 text-lg">
          Nachrichten
        </h2>
        {messages.length === 0 ? (
          <p className="border-y border-line py-4 text-ink-mute">Noch keine Antwort. Wir melden uns, sobald wir uns Ihr Anliegen angesehen haben.</p>
        ) : (
          <ol className="border-t border-line">
            {messages.map((m) => (
              <li key={m.id} className={`border-b border-line py-4 ${m.byCustomer ? "" : "border-l-2 border-l-cobalt pl-3"}`}>
                <p className="flex flex-wrap items-baseline gap-x-2 text-sm">
                  <span className="font-medium text-ink">{m.byCustomer ? (m.author ?? "Sie") : `${m.author ?? agency.name} · ${agency.name}`}</span>
                  <span className="num text-ink-mute">{formatInstant(m.at)}</span>
                </p>
                <p className="mt-1 whitespace-pre-wrap text-ink [overflow-wrap:anywhere]">{m.body}</p>
              </li>
            ))}
          </ol>
        )}

        {closed ? (
          <p className="mt-5 text-ink-mute">
            Dieses Anliegen ist abgeschlossen. Ist noch etwas offen, <Link href="/portal/support/neu" className="link">melden Sie bitte ein neues Anliegen</Link>.
          </p>
        ) : viewer.preview ? (
          <p className="mt-5 text-sm text-ink-mute">In der Vorschau lässt sich nicht antworten.</p>
        ) : (
          <ActionForm action={replyTicketAction} resetOnSuccess className="mt-5 grid gap-3">
            <input type="hidden" name="ticketId" value={ticket.id} />
            <TextArea label="Ihre Nachricht" name="body" rows={4} required maxLength={5000} size="lg" hint={ticket.status === "RESOLVED" ? "Wenn Sie antworten, sehen wir uns das Anliegen noch einmal an." : undefined} />
            <div>
              <SubmitButton className="btn btn-primary btn-lg w-full sm:w-auto" pendingLabel="Wird gesendet …">
                Nachricht senden
              </SubmitButton>
            </div>
          </ActionForm>
        )}
      </section>
    </div>
  );
}
