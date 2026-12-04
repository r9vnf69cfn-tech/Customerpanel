import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Icon } from "@/components/ui/icons";
import { EmptyState, State, type Tone } from "@/components/ui/page";
import { daysBetween, formatDay, today as todayFn } from "@/lib/dates";
import { db } from "@/lib/db";
import { plural } from "@/lib/format";
import { INVOICE_TYPE } from "@/lib/labels";
import { formatMoney } from "@/lib/money";
import { portalInvoiceScope } from "@/app/api/dokumente/rechnung/access";
import { openOf } from "@/app/(intern)/finanzen/lib";
import { getViewer } from "../data";

export const metadata: Metadata = { title: "Rechnungen" };

interface Row {
  status: string;
  type: string;
  dueDate: Date | null;
  grossCents: number;
  paidCents: number;
  creditedCents: number;
}

/** Zustand in den Worten des Kunden. Eine Gutschrift ohne Zahlung heißt nicht „teilweise bezahlt“. */
function stateOf(row: Row, today: Date): { label: string; tone: Tone } {
  if (row.type === "CANCELLATION") return { label: "Stornobeleg", tone: "neutral" };
  if (row.type === "CORRECTION") return { label: row.grossCents < 0 ? "Gutschrift" : "Korrektur", tone: "neutral" };
  if (row.status === "CANCELLED") return { label: "Storniert", tone: "neutral" };
  const open = openOf(row);
  if (open === 0) return { label: row.paidCents === 0 && row.creditedCents > 0 ? "Gutgeschrieben" : "Bezahlt", tone: "ok" };
  const part = row.paidCents > 0 ? "Teilweise bezahlt" : row.creditedCents > 0 ? "Teilweise gutgeschrieben" : null;
  if (row.dueDate && row.dueDate < today) return { label: part ? `${part}, überfällig` : "Überfällig", tone: "bad" };
  return { label: part ?? "Offen", tone: part ? "warn" : "open" };
}

/**
 * Bereitgestellte Belege der eigenen Firma. Nur für Kontakte, die in mindestens einem Auftrag
 * Rechnungen empfangen; welche Belege das sind, entscheidet dieselbe Regel wie beim Download.
 */
export default async function PortalInvoicesPage() {
  const viewer = await getViewer();
  const recipient = await db.orderContact.count({ where: { contactId: viewer.contactId, portalAccess: true, receivesInvoices: true, order: { companyId: viewer.companyId } } });
  if (recipient === 0) notFound();

  const today = todayFn();
  const invoices = await db.invoice.findMany({
    where: portalInvoiceScope(viewer),
    orderBy: [{ issueDate: "desc" }, { number: "desc" }],
    take: 200,
    select: { id: true, number: true, title: true, type: true, status: true, issueDate: true, dueDate: true, grossCents: true, paidCents: true, creditedCents: true, order: { select: { id: true, title: true } }, relatedInvoice: { select: { number: true } } },
  });
  const open = invoices.map((i) => ({ invoice: i, open: openOf(i) })).filter((r) => r.open > 0);
  const openTotal = open.reduce((sum, r) => sum + r.open, 0);
  const overdue = open.filter((r) => r.invoice.dueDate && r.invoice.dueDate < today);
  const nextDue = open.filter((r) => r.invoice.dueDate && r.invoice.dueDate >= today).sort((a, b) => a.invoice.dueDate!.getTime() - b.invoice.dueDate!.getTime())[0];
  const suffix = viewer.preview ? "?als=kunde" : "";

  return (
    <div className="max-w-3xl">
      <Link href="/portal" className="-ml-1 inline-flex h-8 items-center gap-1.5 rounded-sm px-1 text-base text-ink-mute hover:text-ink">
        <Icon name="arrow-left" size={13} />
        Übersicht
      </Link>
      <h1 className="mt-3 text-2xl sm:text-3xl">Rechnungen</h1>

      {invoices.length === 0 ? (
        <div className="mt-6">
          <EmptyState icon="receipt" title="Noch keine Rechnung bereitgestellt">
            Sobald wir Ihnen eine Rechnung bereitstellen, finden Sie sie hier als PDF – und wir benachrichtigen Sie per E-Mail.
          </EmptyState>
        </div>
      ) : (
        <>
          <p className="mt-2 text-md text-ink-soft">
            {openTotal === 0 ? (
              "Alle Rechnungen sind ausgeglichen."
            ) : (
              <>
                Offen {open.length === 1 ? "ist eine Rechnung" : `sind ${open.length} Rechnungen`} über <span className="num font-semibold text-ink">{formatMoney(openTotal)}</span>
                {overdue.length > 0 ? (
                  <>
                    {" "}
                    – <span className="text-red">{overdue.length === 1 ? "eine davon ist" : `${overdue.length} davon sind`} überfällig</span>.
                  </>
                ) : nextDue ? (
                  <>
                    , die nächste ist am <span className="num">{formatDay(nextDue.invoice.dueDate)}</span> fällig.
                  </>
                ) : (
                  "."
                )}
              </>
            )}
          </p>

          <ul className="mt-6 border-t border-line">
            {invoices.map((invoice) => {
              const state = stateOf(invoice, today);
              const rest = openOf(invoice);
              const document = invoice.type === "INVOICE" || invoice.type === "PARTIAL" || invoice.type === "FINAL";
              const late = rest > 0 && invoice.dueDate && invoice.dueDate < today ? daysBetween(invoice.dueDate, today) : 0;
              return (
                <li key={invoice.id} className="border-b border-line py-4">
                  <div className="flex items-start justify-between gap-4">
                    <div className="min-w-0">
                      <p className="font-medium text-ink">
                        <span className="num">{invoice.number}</span>
                        {invoice.type !== "INVOICE" && <span className="font-normal text-ink-soft"> · {INVOICE_TYPE[invoice.type] ?? invoice.type}</span>}
                      </p>
                      <p className="mt-0.5 text-sm text-ink-mute [overflow-wrap:anywhere]">
                        vom <span className="num">{formatDay(invoice.issueDate)}</span>
                        {invoice.order ? ` · ${invoice.order.title}` : ""}
                        {!document && invoice.relatedInvoice?.number ? ` · zu ${invoice.relatedInvoice.number}` : ""}
                      </p>
                    </div>
                    <p className="num flex-none text-right text-md font-semibold text-ink">{formatMoney(invoice.grossCents)}</p>
                  </div>

                  <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-sm sm:grid-cols-[auto_auto_1fr] sm:gap-x-8">
                    <div>
                      <dt className="text-xs text-ink-mute">Offen</dt>
                      <dd className={`num ${rest > 0 ? "font-medium text-ink" : "text-ink-mute"}`}>{document && invoice.status !== "CANCELLED" ? formatMoney(rest) : "–"}</dd>
                    </div>
                    <div>
                      <dt className="text-xs text-ink-mute">Fällig</dt>
                      <dd className={`num ${late > 0 ? "font-medium text-red" : "text-ink"}`}>
                        {document && rest > 0 ? formatDay(invoice.dueDate) : "–"}
                        {late > 0 && <span className="font-normal"> · seit {plural(late, "Tag", "Tagen")}</span>}
                      </dd>
                    </div>
                    <div className="col-span-2 sm:col-span-1 sm:justify-self-end">
                      <dt className="sr-only">Zustand</dt>
                      <dd>
                        <State tone={state.tone}>{state.label}</State>
                        {document && invoice.creditedCents > 0 && <span className="num ml-2 text-xs text-ink-mute">gutgeschrieben {formatMoney(invoice.creditedCents)}</span>}
                        {document && invoice.paidCents > 0 && rest > 0 && <span className="num ml-2 text-xs text-ink-mute">bezahlt {formatMoney(invoice.paidCents)}</span>}
                      </dd>
                    </div>
                  </dl>

                  <div className="mt-3 flex flex-wrap gap-2">
                    <a href={`/api/dokumente/rechnung/${invoice.id}${suffix}`} target="_blank" rel="noreferrer" className="btn btn-secondary min-h-11 sm:min-h-0" aria-label={`${invoice.number} als PDF öffnen`}>
                      <Icon name="file" size={14} /> PDF öffnen
                    </a>
                    <a href={`/api/dokumente/rechnung/${invoice.id}?download=1${viewer.preview ? "&als=kunde" : ""}`} className="btn btn-quiet min-h-11 sm:min-h-0" aria-label={`${invoice.number} herunterladen`}>
                      <Icon name="download" size={14} /> Herunterladen
                    </a>
                  </div>
                </li>
              );
            })}
          </ul>
          <p className="mt-4 text-sm text-ink-mute">Die Bankverbindung und den Verwendungszweck finden Sie auf der jeweiligen Rechnung. Fragen zu einer Rechnung beantwortet Ihre Ansprechperson.</p>
        </>
      )}
    </div>
  );
}
