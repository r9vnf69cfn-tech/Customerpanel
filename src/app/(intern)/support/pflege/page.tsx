import type { Metadata } from "next";
import Link from "next/link";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { FilterBar, FilterReset, FilterSearch } from "@/components/ui/filter-bar";
import { ActionForm, CheckField, Field, SelectField, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { EmptyState, Money, PageHeader, Pagination, Section, State } from "@/components/ui/page";
import { companyScope } from "@/lib/access";
import { addMonths, formatDay, formatDayShort, isoDay, parseDay, relativeDay, today as todayFn } from "@/lib/dates";
import { db } from "@/lib/db";
import type { Prisma } from "@/generated/prisma/client";
import { formatMoneyPlain } from "@/lib/money";
import { hrefWith, pageParam, param, type RawParams } from "@/lib/params";
import { can, requirePermission } from "@/lib/session";
import { MAINTENANCE_STATE, RENEWAL_KINDS, RENEWAL_STATE } from "@/lib/site-labels";
import { maintenanceLog, maintenanceState, RENEWAL_PAYERS, renewalState, siteScope, supportReminders, ticketScope } from "@/server/support";
import { completeRenewalAction, logMaintenanceAction, removeRenewalAction, saveRenewalAction, saveSiteAction } from "../actions";
import { SupportNav } from "../nav";

export const metadata: Metadata = { title: "Pflege" };

const PAGE_SIZE = 10;

interface RenewalRow {
  id: string;
  kind: string;
  name: string;
  provider: string;
  renewsOn: Date;
  costCents: number | null;
  payer: string;
  autoRenew: boolean;
  remindDaysBefore: number;
  notes: string;
  doneAt: Date | null;
}

function RenewalFields({ siteId, renewal, finance }: { siteId: string; renewal?: RenewalRow; finance: boolean }) {
  return (
    <>
      <input type="hidden" name="siteId" value={siteId} />
      {renewal && <input type="hidden" name="renewalId" value={renewal.id} />}
      <SelectField label="Art" name="kind" defaultValue={renewal?.kind ?? "Domain"}>
        {RENEWAL_KINDS.map((k) => (
          <option key={k} value={k}>{k}</option>
        ))}
        {renewal && !(RENEWAL_KINDS as readonly string[]).includes(renewal.kind) && <option value={renewal.kind}>{renewal.kind}</option>}
      </SelectField>
      <Field label="Bezeichnung" name="name" required maxLength={160} defaultValue={renewal?.name ?? ""} placeholder="z. B. firma.example" data-autofocus />
      <Field label="Anbieter" name="provider" maxLength={120} defaultValue={renewal?.provider ?? ""} />
      <Field label="Fällig am" name="renewsOn" type="date" required defaultValue={renewal ? isoDay(renewal.renewsOn) : ""} />
      <SelectField label="Bezahlt" name="payer" defaultValue={renewal?.payer ?? "Kunde"}>
        {RENEWAL_PAYERS.map((p) => (
          <option key={p} value={p}>{p === "Kunde" ? "der Kunde direkt" : "die Agentur"}</option>
        ))}
      </SelectField>
      <Field label="Erinnern (Tage vorher)" name="remindDaysBefore" type="number" min={0} max={365} required defaultValue={renewal?.remindDaysBefore ?? 30} />
      {finance && <Field label="Kosten je Zeitraum (€)" name="cost" inputMode="decimal" defaultValue={renewal?.costCents != null ? formatMoneyPlain(renewal.costCents) : ""} hint="Leer, wenn unbekannt." />}
      <CheckField name="autoRenew" label="Verlängert sich automatisch" defaultChecked={renewal?.autoRenew ?? true} className="self-end pb-1.5" />
      <TextArea label="Notiz" name="notes" rows={2} maxLength={1000} defaultValue={renewal?.notes ?? ""} className="sm:col-span-2" />
    </>
  );
}

/**
 * Pflegeübersicht: oben, was als Nächstes fällig wird (nach Datum), darunter jede betreute
 * Website mit Wartungsrhythmus und ihren Domain-, Hosting- und Lizenzverlängerungen.
 */
export default async function CarePage({ searchParams }: { searchParams: Promise<RawParams> }) {
  const user = await requirePermission("support.manage");
  const params = await searchParams;
  const q = param(params, "q");
  const page = pageParam(params);
  const today = todayFn();
  const finance = can(user, "finance.view");
  const scope = siteScope(user);
  const where: Prisma.ManagedSiteWhereInput = { AND: [scope, q ? { OR: [{ name: { contains: q, mode: "insensitive" } }, { url: { contains: q, mode: "insensitive" } }, { company: { is: { name: { contains: q, mode: "insensitive" } } } }] } : {}] };

  const [total, sites, reminders, companies, contracts, openTickets] = await Promise.all([
    db.managedSite.count({ where }),
    db.managedSite.findMany({
      where,
      orderBy: [{ nextMaintenanceAt: { sort: "asc", nulls: "last" } }, { name: "asc" }],
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      include: {
        company: { select: { id: true, name: true } },
        contract: { select: { id: true, number: true, title: true, orderId: true } },
        renewals: { orderBy: { renewsOn: "asc" } },
        _count: { select: { tickets: { where: { status: { in: ["NEW", "IN_PROGRESS", "WAITING_CUSTOMER"] } } } } },
      },
    }),
    supportReminders(scope, today),
    db.company.findMany({ where: companyScope(user), select: { id: true, name: true }, orderBy: { name: "asc" }, take: 500 }),
    db.contract.findMany({ where: { status: { in: ["ACTIVE", "PAUSED"] }, company: { is: companyScope(user) } }, select: { id: true, number: true, title: true, companyId: true, company: { select: { name: true } } }, orderBy: { number: "asc" }, take: 500 }),
    db.ticket.count({ where: { AND: [ticketScope(user), { status: { in: ["NEW", "IN_PROGRESS", "WAITING_CUSTOMER"] } }] } }),
  ]);
  const logs = await maintenanceLog(sites.map((s) => s.id), 3);
  const inAYear = isoDay(addMonths(today, 12));

  const siteForm = (site?: (typeof sites)[number]) => (
    <ActionForm action={saveSiteAction} className="grid gap-4 sm:grid-cols-2">
      {site ? (
        <input type="hidden" name="siteId" value={site.id} />
      ) : (
        <SelectField label="Kunde" name="companyId" required defaultValue="" className="sm:col-span-2" data-autofocus>
          <option value="">Bitte wählen</option>
          {companies.map((c) => (
            <option key={c.id} value={c.id}>{c.name}</option>
          ))}
        </SelectField>
      )}
      <Field label="Name der Website" name="name" required maxLength={120} defaultValue={site?.name ?? ""} placeholder="z. B. firma.example" />
      <Field label="Adresse" name="url" required maxLength={500} defaultValue={site?.url ?? ""} placeholder="https://www.firma.example" />
      <Field label="System" name="cms" maxLength={80} defaultValue={site?.cms ?? ""} placeholder="z. B. WordPress" />
      <Field label="Hosting bei" name="hostingProvider" maxLength={120} defaultValue={site?.hostingProvider ?? ""} />
      <Field label="Wartung alle … Tage" name="maintenanceIntervalDays" type="number" min={1} max={730} required defaultValue={site?.maintenanceIntervalDays ?? 30} />
      <Field label="Nächste Wartung" name="nextMaintenanceAt" type="date" defaultValue={site?.nextMaintenanceAt ? isoDay(site.nextMaintenanceAt) : ""} />
      <SelectField label="Betreuungsvertrag" name="contractId" defaultValue={site?.contractId ?? ""} className="sm:col-span-2" hint="Enthaltene Wartung aus Tickets läuft gegen das Kontingent dieses Vertrags.">
        <option value="">Kein Vertrag</option>
        {contracts
          .filter((c) => !site || c.companyId === site.companyId)
          .map((c) => (
            <option key={c.id} value={c.id}>
              {c.number} {c.title}{site ? "" : ` · ${c.company.name}`}
            </option>
          ))}
      </SelectField>
      <TextArea label="Notiz" name="notes" rows={2} maxLength={2000} defaultValue={site?.notes ?? ""} className="sm:col-span-2" hint="Keine Passwörter – Zugänge stehen in der Kundenakte." />
      <DialogActions>
        <SubmitButton>{site ? "Speichern" : "In die Pflege aufnehmen"}</SubmitButton>
      </DialogActions>
    </ActionForm>
  );

  return (
    <div>
      <PageHeader
        title="Pflege"
        description="Betreute Websites, ihre Wartungstermine und was sich wann verlängert."
        actions={
          companies.length > 0 ? (
            <Dialog trigger={<><Icon name="plus" size={12} /> Website aufnehmen</>} triggerClassName="btn btn-primary btn-sm" title="Website in die Pflege aufnehmen" wide>
              {siteForm()}
            </Dialog>
          ) : undefined
        }
      />
      <SupportNav openTickets={openTickets} reminders={reminders.length} />

      <Section title="Als Nächstes fällig" description="Wartungen der nächsten sieben Tage und Verlängerungen im Erinnerungszeitraum, nach Datum." className="mb-10">
        {reminders.length === 0 ? (
          <p className="border-y border-line py-4 text-ink-mute">Im Moment steht nichts an.</p>
        ) : (
          <ul className="border-t border-line-strong">
            {reminders.map((r) => (
              <li key={r.key} className="grid gap-x-5 gap-y-0.5 border-b border-line py-2.5 sm:grid-cols-[6.5rem_minmax(0,1fr)_auto] sm:items-baseline">
                <p className={`num text-sm ${r.state === "OVERDUE" ? "font-medium text-red" : "text-ink"}`}>{formatDay(r.day)}</p>
                <div className="min-w-0">
                  <a href={`#website-${r.siteId}`} className="font-medium text-ink [overflow-wrap:anywhere] hover:underline">
                    {r.title}
                  </a>
                  <p className="text-sm text-ink-mute [overflow-wrap:anywhere]">
                    {r.siteName} · {r.companyName} · {r.detail}
                  </p>
                </div>
                <State tone={r.state === "OVERDUE" ? "bad" : "warn"}>{r.state === "OVERDUE" ? relativeDay(r.day, today) : `fällig ${relativeDay(r.day, today)}`}</State>
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section
        title="Betreute Websites"
        actions={
          <FilterBar label="Websites filtern">
            <FilterSearch placeholder="Website oder Kunde" defaultValue={q} />
            <FilterReset href="/support/pflege" active={!!q} />
          </FilterBar>
        }
      >
        {sites.length === 0 ? (
          <EmptyState icon="globe" title={q ? "Keine Website passt zu dieser Suche." : "Noch keine Website in der Pflege."}>
            {q ? "Ändern Sie die Suche oder setzen Sie sie zurück." : "Nehmen Sie die erste Website auf – mit Wartungsrhythmus und den Terminen für Domain, Hosting und Lizenzen."}
          </EmptyState>
        ) : (
          <div className="space-y-10">
            {sites.map((site) => {
              const m = maintenanceState(site, today);
              const mState = MAINTENANCE_STATE[m];
              const open = site.renewals.filter((r) => !r.doneAt);
              const done = site.renewals.filter((r) => r.doneAt).reverse();
              const log = logs.get(site.id) ?? [];
              return (
                <article key={site.id} id={`website-${site.id}`} className="scroll-mt-4 border-t border-line-strong pt-4">
                  <header className="flex flex-wrap items-start justify-between gap-x-6 gap-y-2">
                    <div className="min-w-0">
                      <h3 className="text-lg font-semibold [overflow-wrap:anywhere]">{site.name}</h3>
                      <p className="text-sm text-ink-mute [overflow-wrap:anywhere]">
                        <Link href={`/kunden/${site.company.id}`} className="underline decoration-line-strong underline-offset-4 hover:text-ink">{site.company.name}</Link>
                        {" · "}
                        <a href={site.url} target="_blank" rel="noopener noreferrer" className="hover:text-ink">{site.url.replace(/^https?:\/\//, "").replace(/\/$/, "")}</a>
                        {site.cms ? ` · ${site.cms}` : ""}
                        {site.hostingProvider ? ` · Hosting: ${site.hostingProvider}` : ""}
                      </p>
                      <p className="text-sm text-ink-mute">
                        {site.contract ? (
                          <Link href={`/auftraege/${site.contract.orderId}/betreuung`} className="hover:text-ink">Vertrag {site.contract.number}</Link>
                        ) : (
                          "Kein Betreuungsvertrag"
                        )}
                        {site._count.tickets > 0 && (
                          <>
                            {" · "}
                            <Link href={`/support?q=${encodeURIComponent(site.company.name)}`} className="hover:text-ink">{site._count.tickets === 1 ? "1 offenes Ticket" : `${site._count.tickets} offene Tickets`}</Link>
                          </>
                        )}
                      </p>
                      {site.notes && <p className="mt-1 max-w-prose text-sm text-ink-soft [overflow-wrap:anywhere]">{site.notes}</p>}
                    </div>
                    <Dialog trigger={<><Icon name="edit" size={12} /> Bearbeiten</>} triggerClassName="btn btn-quiet btn-sm" title={`${site.name} bearbeiten`} wide>
                      {siteForm(site)}
                    </Dialog>
                  </header>

                  <div className="mt-4 grid gap-x-10 gap-y-6 lg:grid-cols-[18rem_minmax(0,1fr)]">
                    <div>
                      <h4 className="label mb-1.5">Wartung</h4>
                      <State tone={mState.tone}>{mState.label}</State>
                      <dl className="mt-1.5 space-y-0.5 text-sm">
                        <div className="flex justify-between gap-3"><dt className="text-ink-mute">Nächste</dt><dd className="num">{site.nextMaintenanceAt ? `${formatDay(site.nextMaintenanceAt)} · ${relativeDay(site.nextMaintenanceAt, today)}` : "–"}</dd></div>
                        <div className="flex justify-between gap-3"><dt className="text-ink-mute">Letzte</dt><dd className="num">{formatDay(site.lastMaintenanceAt)}</dd></div>
                        <div className="flex justify-between gap-3"><dt className="text-ink-mute">Rhythmus</dt><dd className="num">alle {site.maintenanceIntervalDays} Tage</dd></div>
                      </dl>
                      <div className="mt-2.5">
                        <Dialog trigger="Wartung protokollieren" triggerClassName="btn btn-secondary btn-sm" title={`Wartung von ${site.name}`} description={`Der nächste Termin wird ${site.maintenanceIntervalDays} Tage nach dem Wartungstag eingetragen.`}>
                          <ActionForm action={logMaintenanceAction} className="grid gap-4">
                            <input type="hidden" name="siteId" value={site.id} />
                            <Field label="Durchgeführt am" name="date" type="date" required defaultValue={isoDay(today)} max={isoDay(today)} data-autofocus />
                            <TextArea label="Was wurde gemacht?" name="note" rows={3} maxLength={600} placeholder="z. B. Updates eingespielt, Sicherung geprüft, Formulare getestet" />
                            <DialogActions>
                              <SubmitButton>Wartung als erledigt protokollieren</SubmitButton>
                            </DialogActions>
                          </ActionForm>
                        </Dialog>
                      </div>
                      {log.length > 0 && (
                        <ul className="mt-3 space-y-1 text-xs text-ink-mute">
                          {log.map((entry) => (
                            <li key={entry.id} className="[overflow-wrap:anywhere]">
                              <span className="num">{formatDayShort(parseDay(entry.date) ?? entry.at)}</span> · {entry.by ?? "–"}
                              {entry.note ? ` · ${entry.note}` : ""}
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>

                    <div className="min-w-0">
                      <div className="mb-1.5 flex items-center justify-between gap-3">
                        <h4 className="label">Verlängerungen</h4>
                        <Dialog trigger={<><Icon name="plus" size={12} /> Verlängerung hinterlegen</>} triggerClassName="btn btn-quiet btn-sm" title={`Verlängerung für ${site.name}`} wide>
                          <ActionForm action={saveRenewalAction} className="grid gap-4 sm:grid-cols-2">
                            <RenewalFields siteId={site.id} finance={finance} />
                            <DialogActions>
                              <SubmitButton>Hinterlegen</SubmitButton>
                            </DialogActions>
                          </ActionForm>
                        </Dialog>
                      </div>
                      {open.length === 0 ? (
                        <p className="border-y border-line py-3 text-sm text-ink-mute">Keine offene Verlängerung hinterlegt.</p>
                      ) : (
                        <ul className="border-t border-line">
                          {open.map((r) => {
                            const s = renewalState(r, today);
                            const rs = RENEWAL_STATE[s];
                            return (
                              <li key={r.id} id={`verlaengerung-${r.id}`} className="grid gap-x-4 gap-y-1 border-b border-line py-2.5 md:grid-cols-[minmax(0,1fr)_7.5rem_auto] md:items-baseline">
                                <div className="min-w-0">
                                  <p className="text-ink [overflow-wrap:anywhere]">
                                    <span className="text-ink-mute">{r.kind}</span> <span className="font-medium">{r.name}</span>
                                  </p>
                                  <p className="text-xs text-ink-mute [overflow-wrap:anywhere]">
                                    {[r.provider || null, `zahlt ${r.payer === "Agentur" ? "die Agentur" : "der Kunde"}`, r.autoRenew ? "automatisch" : "muss aktiv verlängert werden"].filter(Boolean).join(" · ")}
                                    {finance && (
                                      <>
                                        {" · "}
                                        <Money cents={r.costCents} fallback="Kosten unbekannt" />
                                      </>
                                    )}
                                  </p>
                                  {r.notes && <p className="text-xs text-ink-mute [overflow-wrap:anywhere]">{r.notes}</p>}
                                </div>
                                <div className="text-sm">
                                  <p className="num">{formatDay(r.renewsOn)}</p>
                                  <State tone={rs.tone}>{rs.label}</State>
                                </div>
                                <div className="flex flex-wrap items-center gap-1">
                                  <Dialog trigger="Erledigt" triggerClassName="btn btn-secondary btn-sm" title={`${r.kind} ${r.name}`} description="Mit „verlängert bis“ entsteht der Eintrag für den nächsten Termin.">
                                    <ActionForm action={completeRenewalAction} className="grid gap-4">
                                      <input type="hidden" name="renewalId" value={r.id} />
                                      <Field label="Verlängert bis" name="renewedUntil" type="date" defaultValue={isoDay(addMonths(r.renewsOn, 12)) > inAYear ? isoDay(addMonths(r.renewsOn, 12)) : inAYear} hint="Leer lassen, wenn es keinen Folgetermin gibt (z. B. gekündigt)." data-autofocus />
                                      <TextArea label="Notiz" name="note" rows={2} maxLength={600} />
                                      <DialogActions>
                                        <SubmitButton>Als erledigt vermerken</SubmitButton>
                                      </DialogActions>
                                    </ActionForm>
                                  </Dialog>
                                  <Dialog trigger={<Icon name="edit" size={12} />} triggerLabel={`${r.name} bearbeiten`} triggerClassName="btn btn-quiet btn-sm btn-icon" title={`${r.kind} ${r.name}`} wide>
                                    <ActionForm action={saveRenewalAction} className="grid gap-4 sm:grid-cols-2">
                                      <RenewalFields siteId={site.id} renewal={r} finance={finance} />
                                      <DialogActions>
                                        <SubmitButton>Speichern</SubmitButton>
                                      </DialogActions>
                                    </ActionForm>
                                  </Dialog>
                                  <Dialog trigger={<Icon name="trash" size={12} />} triggerLabel={`${r.name} entfernen`} triggerClassName="btn btn-quiet btn-sm btn-icon" title={`${r.name} entfernen`}>
                                    <ActionForm action={removeRenewalAction} className="grid gap-4">
                                      <input type="hidden" name="renewalId" value={r.id} />
                                      <TextArea label="Warum entfällt der Termin?" name="reason" rows={2} required maxLength={300} data-autofocus />
                                      <DialogActions>
                                        <SubmitButton className="btn btn-danger">Entfernen</SubmitButton>
                                      </DialogActions>
                                    </ActionForm>
                                  </Dialog>
                                </div>
                              </li>
                            );
                          })}
                        </ul>
                      )}
                      {done.length > 0 && (
                        <details className="mt-2 text-sm">
                          <summary className="cursor-pointer text-ink-mute hover:text-ink">Erledigt ({done.length})</summary>
                          <ul className="mt-1 space-y-0.5 text-ink-mute">
                            {done.map((r) => (
                              <li key={r.id} className="[overflow-wrap:anywhere]">
                                {r.kind} {r.name} · fällig war <span className="num">{formatDay(r.renewsOn)}</span> · erledigt <span className="num">{formatDay(r.doneAt)}</span>
                              </li>
                            ))}
                          </ul>
                        </details>
                      )}
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
        <Pagination page={page} pageSize={PAGE_SIZE} total={total} hrefFor={(p) => hrefWith("/support/pflege", params, { seite: p === 1 ? null : p })} />
      </Section>
    </div>
  );
}
