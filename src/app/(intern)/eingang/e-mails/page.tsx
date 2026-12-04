import type { Metadata } from "next";
import Link from "next/link";
import { ActionButton, ActionForm, SelectField, SubmitButton } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { EmptyState, PageHeader, Pagination, State, type Tone } from "@/components/ui/page";
import { orderScope } from "@/lib/access";
import { formatInstant } from "@/lib/dates";
import { db } from "@/lib/db";
import { hrefWith, pageParam, param, paramOf, type RawParams } from "@/lib/params";
import { hasPermission } from "@/lib/permissions";
import { requireStaff } from "@/lib/session";
import { getAgency } from "@/lib/settings";
import { inboundScopeFor, parseCandidates } from "@/server/inbound";
import type { Prisma } from "@/generated/prisma/client";
import { assignEmailAction, discardEmailAction, restoreEmailAction } from "./actions";

export const metadata: Metadata = { title: "Eingegangene E-Mails" };

const PAGE_SIZE = 20;
const PATH = "/eingang/e-mails";
const FILTERS = ["pruefen", "zugeordnet", "verworfen"] as const;
const FILTER_STATUS: Record<(typeof FILTERS)[number], string> = { pruefen: "NEEDS_REVIEW", zugeordnet: "ASSIGNED", verworfen: "DISCARDED" };
const FILTER_LABEL: Record<(typeof FILTERS)[number], string> = { pruefen: "Zu prüfen", zugeordnet: "Zugeordnet", verworfen: "Verworfen" };
const STATUS: Record<string, { label: string; tone: Tone }> = { NEEDS_REVIEW: { label: "zu prüfen", tone: "warn" }, ASSIGNED: { label: "zugeordnet", tone: "ok" }, DISCARDED: { label: "verworfen", tone: "open" } };

export default async function InboundEmailsPage({ searchParams }: { searchParams: Promise<RawParams> }) {
  const user = await requireStaff();
  const params = await searchParams;
  const filter = paramOf(params, "zustand", FILTERS, "pruefen");
  const page = pageParam(params);
  const single = param(params, "mail");
  const [scope, agency] = await Promise.all([inboundScopeFor(user), getAgency()]);
  // Ein Verweis aus dem Verlauf (?mail=…) zeigt genau diese E-Mail – gleich in welchem Zustand.
  const where: Prisma.InboundEmailWhereInput = { AND: [scope, single ? { id: single } : { status: FILTER_STATUS[filter] }] };
  const [total, emails, counts, orders] = await Promise.all([
    db.inboundEmail.count({ where }),
    db.inboundEmail.findMany({ where, orderBy: { receivedAt: "desc" }, skip: (page - 1) * PAGE_SIZE, take: PAGE_SIZE, include: { order: { select: { id: true, number: true, title: true, company: { select: { name: true } } } } } }),
    db.inboundEmail.groupBy({ by: ["status"], where: scope, _count: { _all: true } }),
    db.order.findMany({ where: { AND: [orderScope(user), { status: { in: ["PREPARING", "ACTIVE", "PAUSED"] } }] }, orderBy: { createdAt: "desc" }, take: 80, select: { id: true, number: true, title: true, companyId: true, company: { select: { name: true } } } }),
  ]);
  const companyIds = [...new Set(emails.map((e) => e.companyId).filter((id): id is string => !!id))];
  const companies = companyIds.length && hasPermission(user, "customers.view") ? await db.company.findMany({ where: { id: { in: companyIds } }, select: { id: true, name: true } }) : [];
  const allowedOrderIds = new Set(orders.map((o) => o.id));
  const countOf = (status: string) => counts.find((c) => c.status === status)?._count._all ?? 0;
  const short = (name: string) => (name.length > 36 ? `${name.slice(0, 35)}…` : name);

  return (
    <div className="max-w-4xl">
      <PageHeader
        eyebrow={
          <Link href="/eingang" className="inline-flex items-center gap-1 hover:text-ink">
            <Icon name="chevron-left" size={12} /> Eingang
          </Link>
        }
        title="Eingegangene E-Mails"
        description="Antworten von Kunden, die per E-Mail kamen. Was sich eindeutig einem Auftrag zuordnen ließ, steht bereits in dessen Verlauf. Alles andere ordnen Sie hier zu oder verwerfen es."
      />

      <nav aria-label="Zustand" className="mb-4 flex flex-wrap gap-1 border-b border-line pb-3">
        {FILTERS.map((f) => (
          <Link key={f} href={hrefWith(PATH, {}, { zustand: f === "pruefen" ? null : f })} className={`btn btn-sm ${!single && f === filter ? "btn-secondary" : "btn-quiet"}`} aria-current={!single && f === filter ? "page" : undefined}>
            {FILTER_LABEL[f]} <span className="num text-ink-mute">{countOf(FILTER_STATUS[f])}</span>
          </Link>
        ))}
        {single && (
          <Link href={PATH} className="btn btn-quiet btn-sm">
            <Icon name="close" size={12} /> Einzelansicht verlassen
          </Link>
        )}
      </nav>

      {emails.length === 0 ? (
        single ? (
          <EmptyState icon="mail" title="Diese E-Mail ist nicht einsehbar" action={<Link href={PATH} className="btn btn-secondary btn-sm">Alle E-Mails ansehen</Link>}>
            Sie wurde nicht gefunden oder gehört zu einem Auftrag außerhalb Ihres Zugriffs.
          </EmptyState>
        ) : filter === "pruefen" ? (
          <EmptyState icon="check" title="Nichts zuzuordnen" action={hasPermission(user, "settings.integrations") ? <Link href="/einstellungen/integrationen#eingehend" className="btn btn-secondary btn-sm">Empfang einrichten</Link> : undefined}>
            {countOf("ASSIGNED") + countOf("DISCARDED") === 0 ? "Es ist noch keine E-Mail eingegangen. Eingehende E-Mails stellt Ihr Postfach-Anbieter per Webhook zu." : "Alle eingegangenen E-Mails sind zugeordnet oder verworfen."}
          </EmptyState>
        ) : (
          <EmptyState icon="mail" title={filter === "zugeordnet" ? "Noch keine E-Mail zugeordnet" : "Nichts verworfen"}>
            {filter === "zugeordnet" ? "Zugeordnete E-Mails stehen zusätzlich im Verlauf des Auftrags." : "Verworfene E-Mails bleiben hier einsehbar und lassen sich zurückholen."}
          </EmptyState>
        )
      ) : (
        <ul className="border-t border-line-strong">
          {emails.map((email) => {
            const status = STATUS[email.status] ?? { label: email.status, tone: "neutral" as Tone };
            const candidates = parseCandidates(email.candidates).filter((c) => allowedOrderIds.has(c.orderId));
            const company = companies.find((c) => c.id === email.companyId);
            const long = email.bodyText.length > 320;
            return (
              <li key={email.id} id={`mail-${email.id}`} className="border-b border-line py-4">
                <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5">
                  <p className="min-w-0 text-sm text-ink-soft [overflow-wrap:anywhere]">
                    <span className="font-medium text-ink">{email.fromName ?? email.fromEmail}</span>
                    {email.fromName && <span className="ml-1.5 text-ink-mute">{email.fromEmail}</span>}
                    {company && (
                      <>
                        {" · "}
                        <Link href={`/kunden/${company.id}`} className="link">
                          {company.name}
                        </Link>
                      </>
                    )}
                  </p>
                  <p className="num text-sm text-ink-mute">{formatInstant(email.receivedAt, agency.timezone)}</p>
                </div>
                <h2 className="mt-1 text-md [overflow-wrap:anywhere]">{email.subject}</h2>
                {long ? (
                  <details className="group mt-1 text-base text-ink-soft">
                    <summary className="list-none [&::-webkit-details-marker]:hidden">
                      <span className="whitespace-pre-line [overflow-wrap:anywhere] group-open:hidden">{email.bodyText.slice(0, 300)}… </span>
                      <span className="link text-sm group-open:hidden">Ganz lesen</span>
                      <span className="link hidden text-sm group-open:inline">Kürzen</span>
                    </summary>
                    <p className="mt-1 whitespace-pre-line [overflow-wrap:anywhere]">{email.bodyText}</p>
                  </details>
                ) : (
                  <p className="mt-1 whitespace-pre-line text-base text-ink-soft [overflow-wrap:anywhere]">{email.bodyText || "(kein Text)"}</p>
                )}

                <div className="mt-3 border-l-2 border-line-strong pl-3">
                  <p className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-sm text-ink-soft">
                    <State tone={status.tone}>{status.label}</State>
                    {email.status === "ASSIGNED" && email.order ? (
                      <span className="min-w-0 [overflow-wrap:anywhere]">
                        <Link href={email.activityId ? `/auftraege/${email.order.id}/verlauf#eintrag-${email.activityId}` : `/auftraege/${email.order.id}`} className="link">
                          {email.order.number}
                        </Link>{" "}
                        · {email.order.company.name}
                        {!email.assignedById && email.reason ? ` – ${email.reason}` : ""}
                      </span>
                    ) : (
                      <span className="min-w-0 [overflow-wrap:anywhere]">{email.reason}</span>
                    )}
                  </p>

                  {email.status === "NEEDS_REVIEW" && (
                    <div className="mt-3 space-y-3">
                      {candidates.length > 0 && (
                        <ul className="space-y-1.5">
                          {candidates.map((c) => (
                            <li key={c.orderId} className="flex flex-wrap items-center gap-x-3 gap-y-1">
                              <ActionButton action={assignEmailAction} fields={{ id: email.id, orderId: c.orderId }} className="btn btn-secondary btn-sm">
                                {c.number} zuordnen
                              </ActionButton>
                              <span className="min-w-0 text-sm text-ink-soft [overflow-wrap:anywhere]">
                                {c.company} · {c.title} <span className="text-ink-mute">({c.why})</span>
                              </span>
                            </li>
                          ))}
                        </ul>
                      )}
                      <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-2">
                        {orders.length > 0 ? (
                          <ActionForm action={assignEmailAction} className="flex min-w-0 flex-1 flex-wrap items-end gap-2">
                            <input type="hidden" name="id" value={email.id} />
                            <SelectField name="orderId" label={candidates.length ? "Anderer Auftrag" : "Auftrag"} size="sm" className="min-w-0 flex-1 basis-56 sm:max-w-sm" defaultValue="" required>
                              <option value="" disabled>
                                Auftrag wählen …
                              </option>
                              {orders.map((o) => (
                                <option key={o.id} value={o.id}>
                                  {o.number} · {short(o.company.name)}
                                </option>
                              ))}
                            </SelectField>
                            <SubmitButton className="btn btn-secondary btn-sm" pendingLabel="Wird zugeordnet …">
                              Zuordnen
                            </SubmitButton>
                          </ActionForm>
                        ) : (
                          <p className="text-sm text-ink-mute">Es gibt keinen laufenden Auftrag, dem Sie die E-Mail zuordnen könnten.</p>
                        )}
                        <ActionButton action={discardEmailAction} fields={{ id: email.id }} className="btn btn-quiet btn-sm">
                          Verwerfen
                        </ActionButton>
                      </div>
                    </div>
                  )}
                  {email.status === "DISCARDED" && (
                    <div className="mt-2">
                      <ActionButton action={restoreEmailAction} fields={{ id: email.id }} className="btn btn-quiet btn-sm">
                        Wieder prüfen
                      </ActionButton>
                    </div>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {!single && <Pagination page={page} pageSize={PAGE_SIZE} total={total} hrefFor={(p) => hrefWith(PATH, params, { seite: p })} />}
    </div>
  );
}
