import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import type { Prisma } from "@/generated/prisma/client";
import { FilterBar, FilterReset, FilterSearch, FilterSelect } from "@/components/ui/filter-bar";
import { ActionButton } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { EmptyState, Explain, PageHeader, Pagination, State, type Tone } from "@/components/ui/page";
import { companyScope, orderScope } from "@/lib/access";
import { formatInstant } from "@/lib/dates";
import { db } from "@/lib/db";
import { hrefWith, pageParam, param, type RawParams } from "@/lib/params";
import { hasPermission } from "@/lib/permissions";
import { requireStaff } from "@/lib/session";
import { getAgency } from "@/lib/settings";
import { mailReadiness, outboxScope } from "@/server/settings";
import { redeliverAction } from "./actions";

export const metadata: Metadata = { title: "Testpostfach" };

const PAGE_SIZE = 30;
const PATH = "/einstellungen/testpostfach";

const STATUS: Record<string, { label: string; tone: Tone }> = {
  TEST_CAPTURED: { label: "Zurückgehalten", tone: "open" },
  QUEUED: { label: "Wartet auf Versand", tone: "info" },
  SENDING: { label: "Wird versendet", tone: "info" },
  SENT: { label: "Versendet", tone: "ok" },
  FAILED: { label: "Fehlgeschlagen", tone: "bad" },
};

/** Arten von Nachrichten nach dem Anfang des Vorlagenschlüssels. */
const KINDS: { key: string; prefix: string; label: string }[] = [
  { key: "einladung", prefix: "invitation.", label: "Einladung" },
  { key: "angebot", prefix: "quote.", label: "Angebot" },
  { key: "nachtrag", prefix: "change.", label: "Nachtrag" },
  { key: "briefing", prefix: "briefing.", label: "Briefing" },
  { key: "material", prefix: "material.", label: "Material" },
  { key: "rueckfrage", prefix: "query.", label: "Rückfrage" },
  { key: "freigabe", prefix: "approval.", label: "Freigabe" },
  { key: "rechnung", prefix: "invoice.", label: "Rechnung" },
  { key: "zahlung", prefix: "payment.", label: "Zahlung" },
  { key: "erinnerung", prefix: "reminder.", label: "Zahlungserinnerung" },
  { key: "auftrag", prefix: "order.", label: "Auftrag" },
  { key: "kontingent", prefix: "contingent.", label: "Stundenkontingent" },
];

const kindLabel = (templateKey: string | null) => (templateKey ? (KINDS.find((k) => templateKey.startsWith(k.prefix))?.label ?? "Sonstige Nachricht") : "Ohne Vorlage geschrieben");

/** Text der E-Mail; Adressen werden anklickbar, damit sich Links im Testbetrieb prüfen lassen. */
function MailBody({ text }: { text: string }) {
  const parts = text.split(/(https?:\/\/[^\s<>"]+)/g);
  return (
    <div className="whitespace-pre-wrap text-base leading-relaxed text-ink [overflow-wrap:anywhere]" data-testid="mail-text">
      {parts.map((part, index) =>
        index % 2 === 1 ? (
          <a key={index} href={part} className="link" rel="noreferrer">
            {part}
          </a>
        ) : (
          part
        ),
      )}
    </div>
  );
}

function Line({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-3 py-1">
      <dt className="text-sm text-ink-mute">{label}</dt>
      <dd className="min-w-0 text-base text-ink [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}

/**
 * Testpostfach und Postausgang: alle E-Mails, die die Software geschrieben hat. Im Testbetrieb
 * verlässt keine davon das Haus. Jede Person sieht nur Nachrichten, deren Vorgang sie sehen darf.
 */
export default async function TestMailboxPage({ searchParams }: { searchParams: Promise<RawParams> }) {
  const user = await requireStaff();
  const params = await searchParams;
  const q = param(params, "q");
  const status = Object.keys(STATUS).find((key) => key === param(params, "status"));
  const kind = KINDS.find((k) => k.key === param(params, "art"));
  const selectedId = param(params, "nachricht");
  const page = pageParam(params);

  const [agency, readiness, scope] = await Promise.all([getAgency(), mailReadiness(), outboxScope(user)]);
  const and: Prisma.OutboxMessageWhereInput[] = [scope];
  if (status) and.push({ status });
  if (kind) and.push({ templateKey: { startsWith: kind.prefix } });
  if (q) and.push({ OR: [{ subject: { contains: q, mode: "insensitive" } }, { toEmail: { contains: q, mode: "insensitive" } }, { toName: { contains: q, mode: "insensitive" } }, { bodyText: { contains: q, mode: "insensitive" } }] });
  const where: Prisma.OutboxMessageWhereInput = { AND: and };

  const [total, rows, selected, held] = await Promise.all([
    db.outboxMessage.count({ where }),
    db.outboxMessage.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      select: { id: true, toEmail: true, toName: true, subject: true, status: true, mode: true, createdAt: true, templateKey: true },
    }),
    // Auch die Einzelansicht läuft durch den Zugriffsfilter – die Kennung aus der Adresse genügt nicht.
    selectedId ? db.outboxMessage.findFirst({ where: { AND: [scope, { id: selectedId }] } }) : null,
    db.outboxMessage.count({ where: { AND: [scope, { status: "TEST_CAPTURED" }] } }),
  ]);

  // Bezug der gewählten Nachricht – nur, soweit die Person den Auftrag bzw. Kunden sehen darf.
  const [order, company, author] = selected
    ? await Promise.all([
        selected.orderId ? db.order.findFirst({ where: { AND: [orderScope(user), { id: selected.orderId }] }, select: { id: true, number: true, title: true } }) : null,
        selected.companyId && hasPermission(user, "customers.view") ? db.company.findFirst({ where: { AND: [companyScope(user), { id: selected.companyId }] }, select: { id: true, name: true } }) : null,
        selected.createdById ? db.user.findUnique({ where: { id: selected.createdById }, select: { name: true } }) : null,
      ])
    : [null, null, null];

  const filtered = !!(q || status || kind);
  const managesMail = hasPermission(user, "settings.integrations");
  const listHref = hrefWith(PATH, params, { nachricht: null });

  return (
    <div>
      <PageHeader
        title="Testpostfach"
        description={
          readiness.testMode
            ? "Alle E-Mails, die die Software geschrieben hat. Im Testbetrieb wird keine davon versendet – sie liegen hier zum Nachlesen."
            : "Alle E-Mails, die die Software geschrieben hat – versendete, wartende und fehlgeschlagene, dazu die früher im Testbetrieb zurückgehaltenen."
        }
      />

      <div className={`notice mb-5 ${readiness.testMode ? "notice-warn" : "notice-ok"}`} data-testid="mail-mode">
        <div className="min-w-0">
          <p className="font-semibold text-ink">{readiness.testMode ? "Testbetrieb: Es wird nichts versendet." : "Produktivbetrieb: E-Mails werden an die echten Empfänger versendet."}</p>
          <p className="mt-0.5 text-sm text-ink-soft">
            {readiness.testMode ? (
              <>
                Kunden und Eingeladene erhalten derzeit keine E-Mail. <span className="num">{held.toLocaleString("de-DE")}</span> {held === 1 ? "Nachricht liegt" : "Nachrichten liegen"} zurückgehalten in diesem Postfach.
              </>
            ) : (
              <>Der Versand läuft über den hinterlegten SMTP-Server{readiness.smtp.lastSuccessAt ? <>, zuletzt erfolgreich {formatInstant(readiness.smtp.lastSuccessAt, agency.timezone)}</> : ", bisher ohne bestätigte Zustellung"}.</>
            )}
          </p>
          {readiness.testMode && readiness.missing.length > 0 && (
            <div className="mt-2">
              <Explain summary="Was für echten Versand fehlt">
                <ol className="list-decimal space-y-1 pl-5">
                  {readiness.missing.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ol>
                <p className="mt-2">
                  Zugangsdaten werden hier nicht angezeigt.{" "}
                  {managesMail ? (
                    <Link href="/einstellungen/integrationen" className="link">
                      Zu den Integrationen
                    </Link>
                  ) : (
                    "Den Versand richtet ein, wer Integrationen verwalten darf."
                  )}
                </p>
              </Explain>
            </div>
          )}
        </div>
      </div>

      <FilterBar label="Nachrichten filtern" className="mb-2">
        <FilterSearch placeholder="Betreff, Empfänger oder Text" defaultValue={q} />
        <FilterSelect name="art" label="Art" defaultValue={kind?.key} allLabel="Alle Arten" options={KINDS.map((k) => ({ value: k.key, label: k.label }))} />
        <FilterSelect name="status" label="Zustand" defaultValue={status} allLabel="Alle Zustände" options={Object.entries(STATUS).map(([value, s]) => ({ value, label: s.label }))} />
        <FilterReset href={PATH} active={filtered} />
      </FilterBar>
      <p className="mb-4 text-sm text-ink-mute">
        <span className="num">{total.toLocaleString("de-DE")}</span> {total === 1 ? "Nachricht" : "Nachrichten"}
        {Object.keys(scope).length > 0 && " · Sie sehen nur Nachrichten zu Vorgängen, auf die Sie zugreifen dürfen."}
      </p>

      {selectedId && !selected && <p className="notice notice-warn mb-4">Diese Nachricht gibt es nicht oder sie gehört zu einem Vorgang, den Sie nicht sehen dürfen.</p>}

      {rows.length === 0 && !selected ? (
        filtered ? (
          <EmptyState icon="search" title="Keine Nachricht passt zu dieser Auswahl.">
            Ändern Sie die Suche oder setzen Sie die Filter zurück.
          </EmptyState>
        ) : (
          <EmptyState icon="inbox" title="Noch keine E-Mail geschrieben." action={hasPermission(user, "settings.users") ? <Link href="/einstellungen/benutzer" className="btn btn-secondary">Person einladen</Link> : undefined}>
            Sobald die Software eine E-Mail schreibt – etwa eine Einladung, ein Briefing oder eine Rechnung –, steht sie hier.
          </EmptyState>
        )
      ) : (
        <div className="grid grid-cols-[minmax(0,1fr)] gap-x-8 gap-y-6 lg:grid-cols-[minmax(0,24rem)_minmax(0,1fr)] lg:items-start">
          <div className={`min-w-0 ${selected ? "hidden lg:block" : ""}`}>
            <ul className="border-t border-line-strong" aria-label="Nachrichten">
              {rows.map((row) => {
                const active = row.id === selected?.id;
                const state = STATUS[row.status] ?? { label: row.status, tone: "neutral" as Tone };
                return (
                  <li key={row.id} className="border-b border-line">
                    <Link href={hrefWith(PATH, params, { nachricht: row.id })} scroll={false} aria-current={active ? "true" : undefined} className={`block px-2 py-2.5 hover:bg-ink/[0.025] focus-visible:bg-ink/[0.025] ${active ? "bg-well" : ""}`}>
                      <p className="flex items-baseline justify-between gap-3">
                        <span className="min-w-0 truncate text-sm text-ink-soft">{row.toName ? `${row.toName} · ${row.toEmail}` : row.toEmail}</span>
                        <span className="num flex-none text-xs text-ink-mute">{formatInstant(row.createdAt, agency.timezone)}</span>
                      </p>
                      <p className="mt-0.5 font-medium text-ink [overflow-wrap:anywhere]">{row.subject}</p>
                      <p className="mt-0.5 flex flex-wrap items-center gap-x-3 text-xs text-ink-mute">
                        <span>{kindLabel(row.templateKey)}</span>
                        {row.status !== "TEST_CAPTURED" && <State tone={state.tone}>{state.label}</State>}
                      </p>
                    </Link>
                  </li>
                );
              })}
            </ul>
            <Pagination page={page} pageSize={PAGE_SIZE} total={total} hrefFor={(p) => hrefWith(PATH, params, { seite: p > 1 ? p : null, nachricht: null })} />
          </div>

          {selected ? (
            <article className="min-w-0 lg:sticky lg:top-20" aria-label="Gewählte Nachricht">
              <Link href={listHref} scroll={false} className="-ml-1 mb-3 inline-flex h-8 items-center gap-1.5 rounded-sm px-1 text-base text-ink-mute hover:text-ink lg:hidden">
                <Icon name="arrow-left" size={13} />
                Alle Nachrichten
              </Link>
              <h2 className="text-xl [overflow-wrap:anywhere]">{selected.subject}</h2>
              <dl className="mt-3 border-y border-line py-2">
                <Line label="An">{selected.toName ? `${selected.toName} <${selected.toEmail}>` : selected.toEmail}</Line>
                <Line label="Von">
                  {agency.emailFromName ? `${agency.emailFromName} ` : ""}
                  {agency.emailFromAddress ? `<${agency.emailFromAddress}>` : "–"}
                  <span className="block text-sm text-ink-mute">aktueller Absender der Agentur</span>
                </Line>
                <Line label="Geschrieben">
                  <span className="num">{formatInstant(selected.createdAt, agency.timezone)}</span>
                  {author ? ` · ausgelöst von ${author.name}` : " · automatisch"}
                </Line>
                <Line label="Zustand">
                  {selected.status === "TEST_CAPTURED" ? (
                    <>
                      <State tone="open">Zurückgehalten</State>
                      <span className="block text-sm text-ink-mute">Im Testbetrieb geschrieben und nicht zugestellt.</span>
                    </>
                  ) : (
                    <State tone={STATUS[selected.status]?.tone ?? "neutral"}>{STATUS[selected.status]?.label ?? selected.status}</State>
                  )}
                  {selected.sentAt && <span className="num ml-2 text-sm text-ink-mute">{formatInstant(selected.sentAt, agency.timezone)}</span>}
                  {selected.status === "QUEUED" && selected.scheduledFor && <span className="ml-2 text-sm text-ink-mute">frühestens {formatInstant(selected.scheduledFor, agency.timezone)} (Ruhezeit)</span>}
                  {selected.status === "FAILED" && <span className="block text-sm text-ink-mute">{selected.attempts} {selected.attempts === 1 ? "Versuch" : "Versuche"}. Die technische Ursache steht im Serverprotokoll und unter Integrationen.</span>}
                </Line>
                <Line label="Bezug">
                  {kindLabel(selected.templateKey)}
                  {order && (
                    <>
                      {" · "}
                      <Link href={`/auftraege/${order.id}`} className="link">
                        {order.number} {order.title}
                      </Link>
                    </>
                  )}
                  {company && (
                    <>
                      {" · "}
                      <Link href={`/kunden/${company.id}`} className="link">
                        {company.name}
                      </Link>
                    </>
                  )}
                  {selected.relatedType === "Invoice" && selected.relatedId && hasPermission(user, "finance.view") && (
                    <>
                      {" · "}
                      <Link href={`/finanzen/rechnungen/${selected.relatedId}`} className="link">
                        Rechnung öffnen
                      </Link>
                    </>
                  )}
                </Line>
              </dl>
              <div className="mt-4 border border-line bg-sheet px-4 py-4 sm:px-6">
                <MailBody text={selected.bodyText} />
              </div>
              <div className="mt-4">
                {readiness.testMode ? (
                  <p className="text-sm text-ink-mute">Erneut zustellen ist im Testbetrieb nicht möglich: Es wird nichts versendet. Die Nachricht bleibt hier liegen.</p>
                ) : selected.status === "QUEUED" || selected.status === "SENDING" ? (
                  <p className="text-sm text-ink-mute">Diese Nachricht wartet bereits auf den Versand.</p>
                ) : (
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                    <ActionButton action={redeliverAction} fields={{ id: selected.id }} confirm={`Diese E-Mail jetzt an ${selected.toEmail} senden?`} className="btn btn-secondary">
                      {selected.status === "FAILED" ? "Versand erneut versuchen" : "Erneut zustellen"}
                    </ActionButton>
                    <p className="min-w-0 max-w-md text-sm text-ink-mute">Es wird nur diese E-Mail noch einmal gesendet. Der Vorgang dahinter – Rechnung, Freigabe, Einladung – wird nicht erneut ausgelöst.</p>
                  </div>
                )}
              </div>
            </article>
          ) : (
            <p className="hidden border-t border-line-strong pt-4 text-base text-ink-mute lg:block">Wählen Sie links eine Nachricht, um Text und Bezug zu lesen.</p>
          )}
        </div>
      )}
    </div>
  );
}
