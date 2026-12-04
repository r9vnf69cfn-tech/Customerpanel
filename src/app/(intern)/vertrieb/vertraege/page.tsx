import type { Metadata } from "next";
import Link from "next/link";
import { FilterBar, FilterReset, FilterSearch, FilterSelect } from "@/components/ui/filter-bar";
import { EmptyState, Money, PageHeader, Pagination, Section, State } from "@/components/ui/page";
import { orderScope } from "@/lib/access";
import { formatDay, formatMonth, relativeDay, today as todayFn } from "@/lib/dates";
import { db } from "@/lib/db";
import { plural } from "@/lib/format";
import { CONTRACT_STATUS, labelOf, toneOf } from "@/lib/labels";
import { formatDuration } from "@/lib/money";
import { hrefWith, pageParam, param, type RawParams } from "@/lib/params";
import { can, requirePermission } from "@/lib/session";
import { contractPriceAt, contractReminders, contractTerm } from "@/server/contracts";
import type { Prisma } from "@/generated/prisma/client";
import { SalesNav } from "../nav";

export const metadata: Metadata = { title: "Verträge" };

// Vertragsverwaltung: alle laufenden Verträge mit Laufzeit, Fristen, offenen Preisänderungen und
// Pausen. Sichtbar ist, was `orderScope` erlaubt; Beträge nur mit „Finanzen ansehen“. Alle Termine
// ergeben sich aus den Vertragsdaten (`contractTerm`, `contractReminders`).

const PAGE_SIZE = 25;
const STATES = ["ACTIVE", "PAUSED", "TERMINATED", "ENDED"] as const;
const MARKS = [
  { value: "preis", label: "Preisänderung offen" },
  { value: "pause", label: "Mit Pause" },
  { value: "ende", label: "Ende steht fest" },
];
const REMINDER_LIMIT = 12;

export default async function ContractsPage({ searchParams }: { searchParams: Promise<RawParams> }) {
  const user = await requirePermission("sales.view", "finance.view");
  const params = await searchParams;
  const finance = can(user, "finance.view");
  const now = todayFn();
  const q = param(params, "q");
  const status = param(params, "status");
  const mark = param(params, "merkmal");
  const page = pageParam(params);

  const scope: Prisma.ContractWhereInput = { order: orderScope(user) };
  const where: Prisma.ContractWhereInput = {
    AND: [
      scope,
      status === "alle" ? {} : status && (STATES as readonly string[]).includes(status) ? { status: status as (typeof STATES)[number] } : { status: { in: ["ACTIVE", "PAUSED"] } },
      mark === "preis" ? { priceChanges: { some: { status: "PROPOSED" } } } : mark === "pause" ? { pauses: { some: { toDate: { gte: now } } } } : mark === "ende" ? { endDate: { not: null } } : {},
      q ? { OR: [{ number: { contains: q, mode: "insensitive" } }, { title: { contains: q, mode: "insensitive" } }, { company: { name: { contains: q, mode: "insensitive" } } }, { order: { is: { ...orderScope(user), number: { contains: q, mode: "insensitive" } } } }] } : {},
    ],
  };
  const include = {
    company: { select: { name: true } },
    order: { select: { id: true, number: true } },
    priceChanges: { orderBy: { effectiveFrom: "asc" } },
    pauses: { orderBy: { fromDate: "asc" } },
  } satisfies Prisma.ContractInclude;

  const [total, contracts, running] = await Promise.all([
    db.contract.count({ where }),
    db.contract.findMany({ where, include, orderBy: [{ company: { name: "asc" } }, { number: "asc" }], skip: (page - 1) * PAGE_SIZE, take: PAGE_SIZE }),
    // Termine: aus allen laufenden Verträgen im Zugriff, unabhängig vom Filter der Liste.
    db.contract.findMany({ where: { ...scope, status: { in: ["ACTIVE", "PAUSED"] } }, include, orderBy: { number: "asc" }, take: 500 }),
  ]);
  const responsibleIds = [...new Set(contracts.map((c) => c.responsibleUserId).filter((v): v is string => !!v))];
  const people = responsibleIds.length ? await db.user.findMany({ where: { id: { in: responsibleIds } }, select: { id: true, name: true } }) : [];
  const nameOf = new Map(people.map((p) => [p.id, p.name]));

  const reminders = running
    .flatMap((c) => contractReminders(c, now).map((r) => ({ ...r, contract: c })))
    .filter((r) => r.due)
    .sort((a, b) => a.date.getTime() - b.date.getTime());
  const filtered = !!(q || status || mark);
  const hrefOf = (c: { id: string; order: { id: string } }) => `/auftraege/${c.order.id}/betreuung?vertrag=${c.id}`;

  return (
    <div>
      <SalesNav />
      <PageHeader title="Verträge" description="Laufende Betreuungsverträge mit Laufzeit, Fristen, Pausen und Preisänderungen. Bearbeitet wird ein Vertrag im Reiter „Betreuung“ seines Auftrags." />

      <div className="grid gap-x-10 gap-y-9 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="min-w-0">
          <FilterBar label="Verträge filtern" className="mb-4">
            <FilterSearch placeholder="Vertrag, Kunde oder Auftrag" defaultValue={q} label="Verträge durchsuchen" />
            <FilterSelect name="status" label="Stand" defaultValue={status} allLabel="Laufende" options={[...STATES.map((s) => ({ value: s as string, label: labelOf(CONTRACT_STATUS, s) })), { value: "alle", label: "Alle Verträge" }]} />
            <FilterSelect name="merkmal" label="Merkmal" defaultValue={mark} allLabel="Alle Merkmale" options={MARKS} />
            <FilterReset href="/vertrieb/vertraege" active={filtered} />
          </FilterBar>

          {contracts.length === 0 ? (
            <EmptyState
              title={filtered ? "Kein Vertrag passt zu dieser Auswahl" : "Noch kein laufender Vertrag"}
              action={
                filtered ? (
                  <Link href="/vertrieb/vertraege" className="btn btn-secondary btn-sm">
                    Filter zurücksetzen
                  </Link>
                ) : can(user, "sales.view") ? (
                  <Link href="/vertrieb/angebote" className="btn btn-secondary btn-sm">
                    Angebote öffnen
                  </Link>
                ) : undefined
              }
            >
              {filtered ? "Ändern Sie Suche oder Filter." : "Ein Vertrag entsteht, wenn ein Angebot mit einer laufenden Leistung angenommen wird."}
            </EmptyState>
          ) : (
            <ul className="divide-y divide-line border-y border-line">
              {contracts.map((c) => {
                const term = contractTerm(c, now);
                const live = c.status === "ACTIVE" || c.status === "PAUSED";
                const openChange = c.priceChanges.find((p) => p.status === "PROPOSED");
                const upcoming = c.priceChanges.find((p) => p.status === "CONFIRMED" && p.effectiveFrom > now);
                const pause = c.pauses.find((p) => p.toDate >= now);
                return (
                  <li key={c.id} className="grid gap-x-6 gap-y-2 py-3.5 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] xl:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)_minmax(0,1fr)_7rem]">
                    <div className="min-w-0">
                      <Link href={hrefOf(c)} className="link font-medium [overflow-wrap:anywhere]">
                        {c.title}
                      </Link>
                      <p className="text-base [overflow-wrap:anywhere]">{c.company.name}</p>
                      <p className="mt-0.5 flex flex-wrap items-center gap-x-2.5 text-sm text-ink-mute">
                        <span className="num">{c.number}</span>
                        <span className="num">{c.order.number}</span>
                        <State tone={toneOf(CONTRACT_STATUS, c.status)}>{labelOf(CONTRACT_STATUS, c.status)}</State>
                      </p>
                    </div>
                    <dl className="min-w-0 space-y-0.5 text-sm">
                      <div>
                        <dt className="inline text-ink-mute">Laufzeit </dt>
                        <dd className="inline">
                          <span className="num">{formatDay(c.startDate)}</span> – {c.endDate ? <span className="num">{formatDay(c.endDate)}</span> : "unbefristet"}
                        </dd>
                      </div>
                      <div>
                        <dt className="inline text-ink-mute">Mindestlaufzeit </dt>
                        <dd className="inline">
                          {term.minTermEnd ? (
                            <>
                              {plural(c.minTermMonths, "Monat", "Monate")}, bis <span className="num">{formatDay(term.minTermEnd)}</span>
                            </>
                          ) : (
                            "keine"
                          )}
                        </dd>
                      </div>
                      <div>
                        <dt className="inline text-ink-mute">Kündigungsfrist </dt>
                        <dd className="inline">{plural(c.noticeDays, "Tag", "Tage")}</dd>
                      </div>
                      <div>
                        <dt className="inline text-ink-mute">Zuständig </dt>
                        <dd className="inline">{(c.responsibleUserId && nameOf.get(c.responsibleUserId)) || "–"}</dd>
                      </div>
                    </dl>
                    <dl className="min-w-0 space-y-0.5 text-sm">
                      {live && !c.endDate ? (
                        <>
                          <div>
                            <dt className="inline text-ink-mute">Frühestes Ende </dt>
                            <dd className="num inline">{formatDay(term.earliestEnd)}</dd>
                          </div>
                          <div>
                            <dt className="inline text-ink-mute">Verlängerung </dt>
                            <dd className="inline">
                              {term.monthly ? (
                                "Monat für Monat"
                              ) : (
                                <>
                                  <span className="num">{formatDay(term.nextRenewal)}</span> um {plural(term.renewalMonths, "Monat", "Monate")}
                                </>
                              )}
                            </dd>
                          </div>
                        </>
                      ) : (
                        <div>
                          <dt className="inline text-ink-mute">Ende </dt>
                          <dd className="num inline">{formatDay(c.endDate)}</dd>
                        </div>
                      )}
                      {openChange && (
                        <div className="text-amber">
                          Preisänderung ab {formatMonth(openChange.effectiveFrom)} wartet auf Bestätigung
                          {finance && (
                            <>
                              {" "}
                              (<Money cents={openChange.newPriceCents} />)
                            </>
                          )}
                        </div>
                      )}
                      {upcoming && (
                        <div>
                          <span className="text-ink-mute">Neuer Preis ab </span>
                          {formatMonth(upcoming.effectiveFrom)}
                          {finance && (
                            <>
                              : <Money cents={upcoming.newPriceCents} />
                            </>
                          )}
                        </div>
                      )}
                      {pause && (
                        <div className={pause.fromDate <= now ? "text-amber" : ""}>
                          Pause <span className="num">{formatDay(pause.fromDate)}</span> – <span className="num">{formatDay(pause.toDate)}</span>
                        </div>
                      )}
                    </dl>
                    <div className="min-w-0 text-sm sm:col-span-2 xl:col-span-1 xl:text-right">
                      {finance && (
                        <p className="text-base">
                          <Money cents={contractPriceAt(c, now)} /> <span className="text-sm text-ink-mute xl:block">netto je Monat</span>
                        </p>
                      )}
                      <p className="text-ink-mute">{c.includedMinutes !== null ? <>Kontingent <span className="num">{formatDuration(c.includedMinutes)}</span></> : "ohne Kontingent"}</p>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
          <Pagination page={page} pageSize={PAGE_SIZE} total={total} hrefFor={(p) => hrefWith("/vertrieb/vertraege", params, { seite: p === 1 ? null : p })} />
        </div>

        <aside className="min-w-0">
          <Section title="Anstehende Termine" description="Fristende, Verlängerung, Vertragsende, Pausen und Preisänderungen – im Erinnerungsfenster des jeweiligen Vertrags.">
            {reminders.length === 0 ? (
              <p className="border-y border-line py-3 text-sm text-ink-mute">{running.length === 0 ? "Es läuft kein Vertrag." : "Zurzeit steht nichts an. Verträge, die Monat für Monat weiterlaufen, brauchen keine Erinnerung."}</p>
            ) : (
              <ul className="divide-y divide-line border-y border-line">
                {reminders.slice(0, REMINDER_LIMIT).map((r, i) => (
                  <li key={`${r.contract.id}-${r.kind}-${i}`} className="py-2.5">
                    <p className="text-base">
                      <span className="num">{formatDay(r.date)}</span> <span className="text-sm text-ink-mute">{relativeDay(r.date, now)}</span>
                    </p>
                    <p className="font-medium">{r.title}</p>
                    <Link href={hrefOf(r.contract)} className="link text-sm [overflow-wrap:anywhere]">
                      {r.contract.company.name} · {r.contract.title}
                    </Link>
                    <p className="mt-0.5 text-sm text-ink-mute [overflow-wrap:anywhere]">{r.detail}</p>
                  </li>
                ))}
              </ul>
            )}
            {reminders.length > REMINDER_LIMIT && <p className="mt-2 text-sm text-ink-mute">und {reminders.length - REMINDER_LIMIT} weitere Termine.</p>}
          </Section>
        </aside>
      </div>
    </div>
  );
}
