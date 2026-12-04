import Link from "next/link";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionButton, ActionForm, Field, SelectField, SubmitButton } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { EmptyState, Explain, Section, State } from "@/components/ui/page";
import { companyScope } from "@/lib/access";
import { addDays, formatDay, isoDay, toDay } from "@/lib/dates";
import { db } from "@/lib/db";
import { formatMoney, formatQuantity } from "@/lib/money";
import { serviceUsage } from "@/server/catalog";
import { effectiveTiers, parseTiers } from "@/server/pricing";
import { endCustomerPriceAction, removeCustomerPriceAction, setCustomerPriceAction, withdrawPriceAction } from "../../actions";
import { loadService } from "../../data";
import { deltaText } from "../../shared";

const SHOWN_VERSIONS = 8;
const SHOWN_ENDED = 8;

/** Reiter „Preise“: Preisgeschichte, geplante Preise, Kundenpreise und wo die Leistung verwendet wird. */
export default async function ServicePricesPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { user, service, today, current, perms } = await loadService(id);
  const base = `/einstellungen/leistungen/${service.id}`;
  const archived = !!service.archivedAt;

  const [usage, customerRows, customerTotal, companies] = await Promise.all([
    serviceUsage(service.id),
    db.customerPrice.findMany({ where: { serviceId: service.id, company: companyScope(user) }, include: { company: { select: { id: true, name: true } } }, orderBy: [{ validFrom: "desc" }, { createdAt: "desc" }] }),
    db.customerPrice.count({ where: { serviceId: service.id } }),
    db.company.findMany({ where: { AND: [companyScope(user), { archivedAt: null }] }, select: { id: true, name: true }, orderBy: { name: "asc" }, take: 500 }),
  ]);
  const authorIds = [...new Set([...service.priceVersions.map((v) => v.createdById), ...customerRows.map((c) => c.createdById)].filter((x): x is string => !!x))];
  const authors = new Map((authorIds.length ? await db.user.findMany({ where: { id: { in: authorIds } }, select: { id: true, name: true } }) : []).map((u) => [u.id, u.name]));

  // Preisfassungen, die jüngste zuerst; jede gilt bis zum Vortag der nächsten.
  const versions = service.priceVersions.map((v, i, all) => ({
    ...v,
    until: all[i + 1] ? addDays(all[i + 1].validFrom, -1) : null,
    before: all[i - 1] ?? null,
    state: v.validFrom > today ? ("planned" as const) : v.id === current?.id ? ("current" as const) : ("past" as const),
  }));
  const ordered = [...versions].reverse();
  const shown = ordered.slice(0, Math.max(SHOWN_VERSIONS, ordered.findIndex((v) => v.state === "current") + 1));
  const older = ordered.slice(shown.length);

  const running = customerRows.filter((c) => c.validFrom <= today && (!c.validUntil || c.validUntil >= today)).sort((a, b) => a.company.name.localeCompare(b.company.name, "de"));
  const planned = customerRows.filter((c) => c.validFrom > today).sort((a, b) => a.validFrom.getTime() - b.validFrom.getTime());
  const ended = customerRows.filter((c) => c.validUntil && c.validUntil < today);
  const customerList = [...running.map((c) => ({ ...c, state: "running" as const })), ...planned.map((c) => ({ ...c, state: "planned" as const })), ...ended.slice(0, SHOWN_ENDED).map((c) => ({ ...c, state: "ended" as const }))];
  const hiddenCustomers = customerTotal - customerRows.length;

  const versionRow = (v: (typeof versions)[number]) => {
    const tiers = effectiveTiers(v.unitPriceCents, parseTiers(v.tiers));
    const editable = !archived && v.validFrom >= today;
    return (
      <li key={v.id} className={`grid gap-x-6 gap-y-1.5 border-b border-l-[3px] border-b-line py-3 pl-3 pr-1 sm:grid-cols-[11rem_minmax(0,1fr)_auto] sm:items-baseline ${v.state === "current" ? "border-l-cobalt bg-sheet" : "border-l-transparent"}`}>
        <div className="min-w-0">
          <p className="num text-sm text-ink">{v.state === "planned" ? `ab ${formatDay(v.validFrom)}` : v.until ? `${formatDay(v.validFrom)} – ${formatDay(v.until)}` : `seit ${formatDay(v.validFrom)}`}</p>
          {v.state === "current" && <State tone="info">gilt heute{v.until ? ` bis ${formatDay(v.until)}` : ""}</State>}
          {v.state === "planned" && <State tone="open">geplant</State>}
        </div>
        <div className="min-w-0">
          <p className="flex flex-wrap items-baseline gap-x-3">
            <span className={`num font-semibold ${v.state === "past" ? "text-ink-soft" : "text-md text-ink"}`}>{formatMoney(v.unitPriceCents)}</span>
            {v.before && <span className="num text-sm text-ink-mute">{deltaText(v.unitPriceCents, v.before.unitPriceCents)}</span>}
          </p>
          {tiers.length > 0 && (
            <p className="mt-0.5 text-sm text-ink-soft">
              {tiers.map((t) => (
                <span key={t.minQuantityMilli} className="mr-3 inline-block">
                  ab {formatQuantity(t.minQuantityMilli)} {service.unit}: <span className="num">{formatMoney(t.unitPriceCents)}</span>
                </span>
              ))}
            </p>
          )}
          {v.note && <p className="mt-0.5 text-sm text-ink-soft [overflow-wrap:anywhere]">{v.note}</p>}
          <p className="mt-0.5 text-xs text-ink-mute">
            festgelegt am <span className="num">{formatDay(toDay(v.createdAt))}</span>
            {v.createdById && authors.get(v.createdById) ? ` von ${authors.get(v.createdById)}` : ""}
          </p>
        </div>
        {editable && (
          <div className="flex flex-wrap items-center gap-1 sm:justify-end">
            <Link href={`${base}/preis?ab=${isoDay(v.validFrom)}`} className="btn btn-quiet btn-sm">
              Ändern
            </Link>
            {v.state === "planned" && (
              <ActionButton
                action={withdrawPriceAction}
                fields={{ priceVersionId: v.id }}
                className="btn btn-quiet btn-sm"
                confirm={`Den geplanten Preis ab ${formatDay(v.validFrom)} zurücknehmen?\n\nDann gilt an diesem Tag weiter der Preis davor.`}
              >
                Zurücknehmen
              </ActionButton>
            )}
          </div>
        )}
      </li>
    );
  };

  return (
    <div className="grid gap-x-12 gap-y-10 xl:grid-cols-[minmax(0,1fr)_17rem]">
      <div className="min-w-0 space-y-10">
        <Section title="Listenpreis" description="Jeder Preis gilt ab einem Datum. Was schon gegolten hat, bleibt stehen – Angebote, Aufträge und Belege tragen den Preis ihres Stichtags.">
          {versions.length === 0 ? (
            <EmptyState
              icon="euro"
              title="Für diese Leistung ist noch kein Preis festgelegt."
              action={
                archived ? undefined : (
                  <Link href={`${base}/preis`} className="btn btn-secondary">
                    Preis festlegen
                  </Link>
                )
              }
            >
              Ohne Preis erscheint die Leistung im Angebot mit 0,00 € und muss dort von Hand bepreist werden.
            </EmptyState>
          ) : (
            <>
              <ul className="border-t border-line-strong">{shown.map(versionRow)}</ul>
              {older.length > 0 && (
                <details className="group mt-2">
                  <summary className="inline-flex list-none items-center gap-1 text-sm text-ink-mute hover:text-ink [&::-webkit-details-marker]:hidden">
                    <Icon name="chevron-right" size={12} className="transition-transform group-open:rotate-90" />
                    <span className="underline decoration-line-strong underline-offset-2">{older.length === 1 ? "1 älteren Preis zeigen" : `${older.length} ältere Preise zeigen`}</span>
                  </summary>
                  <ul className="mt-2 border-t border-line">{older.map(versionRow)}</ul>
                </details>
              )}
            </>
          )}
        </Section>

        <Section
          title="Kundenpreise"
          description="Ein Kundenpreis hat für neue Angebote dieses Kunden Vorrang vor dem Listenpreis. Im Angebot bleibt sichtbar, dass er vom Listenpreis abweicht."
          actions={
            !archived && (
              <Dialog
                trigger={
                  <>
                    <Icon name="plus" size={13} /> Kundenpreis festlegen
                  </>
                }
                triggerClassName="btn btn-secondary btn-sm"
                title="Kundenpreis festlegen"
                description={`${service.name} – gilt für neue Angebote dieses Kunden. Bestehende Angebote, Aufträge und laufende Verträge ändern sich nicht.`}
              >
                <ActionForm action={setCustomerPriceAction} className="grid gap-4 sm:grid-cols-2">
                  <input type="hidden" name="serviceId" value={service.id} />
                  <SelectField label="Kunde" name="companyId" defaultValue="" required className="sm:col-span-2" data-autofocus>
                    <option value="">Bitte wählen</option>
                    {companies.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </SelectField>
                  <Field
                    label={`Preis netto je ${service.unit} in €`}
                    name="unitPrice"
                    inputMode="decimal"
                    placeholder="0,00"
                    required
                    className="sm:col-span-2"
                    hint={current ? `Listenpreis heute: ${formatMoney(current.unitPriceCents)}` : undefined}
                  />
                  <Field label="Gültig ab" name="validFrom" type="date" defaultValue={isoDay(today)} min={isoDay(today)} required />
                  <Field label="Gültig bis" name="validUntil" type="date" min={isoDay(today)} hint="Leer: bis auf Weiteres." />
                  <Field label="Vermerk" name="note" maxLength={200} className="sm:col-span-2" placeholder="zum Beispiel Rahmenvereinbarung 2027" />
                  <p className="text-xs text-ink-mute sm:col-span-2">Läuft für diesen Kunden bereits ein Kundenpreis, endet er am Tag vor dem neuen Beginn.</p>
                  <div className="sm:col-span-2">
                    <DialogActions>
                      <SubmitButton pendingLabel="Speichert …">Kundenpreis festlegen</SubmitButton>
                    </DialogActions>
                  </div>
                </ActionForm>
              </Dialog>
            )
          }
        >
          {customerList.length === 0 ? (
            <p className="border-t border-line-strong pt-3 text-sm text-ink-mute">
              {hiddenCustomers > 0 ? "Keine Kundenpreise für Kunden, die Sie einsehen dürfen." : "Kein Kunde hat einen abweichenden Preis. Alle Angebote rechnen mit dem Listenpreis."}
            </p>
          ) : (
            <ul className="border-t border-line-strong">
              {customerList.map((c) => (
                <li key={c.id} className={`grid gap-x-6 gap-y-1 border-b border-line py-3 sm:grid-cols-[minmax(0,1fr)_9.5rem_auto] sm:items-baseline ${c.state === "ended" ? "text-ink-mute" : ""}`}>
                  <div className="min-w-0">
                    <p className={`font-medium [overflow-wrap:anywhere] ${c.state === "ended" ? "" : "text-ink"}`}>
                      {perms.customers ? (
                        <Link href={`/kunden/${c.company.id}`} className="underline decoration-line-strong underline-offset-[3px] hover:decoration-ink">
                          {c.company.name}
                        </Link>
                      ) : (
                        c.company.name
                      )}
                    </p>
                    <p className="flex flex-wrap items-baseline gap-x-3 text-sm">
                      {c.state === "running" && <State tone="info">gilt</State>}
                      {c.state === "planned" && <State tone="open">geplant</State>}
                      {c.state === "ended" && <State>beendet</State>}
                      <span className="num text-ink-mute">
                        {c.state === "planned" ? `ab ${formatDay(c.validFrom)}` : c.validUntil ? `${formatDay(c.validFrom)} – ${formatDay(c.validUntil)}` : `seit ${formatDay(c.validFrom)}`}
                        {c.state === "planned" && c.validUntil ? ` bis ${formatDay(c.validUntil)}` : ""}
                      </span>
                    </p>
                    {c.note && <p className="mt-0.5 text-sm text-ink-soft [overflow-wrap:anywhere]">{c.note}</p>}
                    <p className="mt-0.5 text-xs text-ink-mute">
                      festgelegt am <span className="num">{formatDay(toDay(c.createdAt))}</span>
                      {c.createdById && authors.get(c.createdById) ? ` von ${authors.get(c.createdById)}` : ""}
                    </p>
                  </div>
                  <div className="sm:text-right">
                    <p className={`num font-semibold ${c.state === "ended" ? "" : "text-ink"}`}>{formatMoney(c.unitPriceCents)}</p>
                    {current && c.state !== "ended" && <p className="num text-xs text-ink-mute">{deltaText(c.unitPriceCents, current.unitPriceCents)} zur Liste</p>}
                  </div>
                  <div className="flex flex-wrap items-center gap-1 sm:min-w-[6.5rem] sm:justify-end">
                    {c.state === "running" && (
                      <Dialog trigger={c.validUntil ? "Ende ändern" : "Beenden"} triggerClassName="btn btn-quiet btn-sm" title="Kundenpreis beenden" description={`${c.company.name} – danach gilt für neue Angebote wieder der Listenpreis.`}>
                        <ActionForm action={endCustomerPriceAction}>
                          <input type="hidden" name="customerPriceId" value={c.id} />
                          <Field label="Letzter Tag, an dem der Kundenpreis gilt" name="validUntil" type="date" defaultValue={isoDay(c.validUntil && c.validUntil >= today ? c.validUntil : today)} min={isoDay(today)} required data-autofocus />
                          <DialogActions>
                            <SubmitButton pendingLabel="Speichert …">Kundenpreis beenden</SubmitButton>
                          </DialogActions>
                        </ActionForm>
                      </Dialog>
                    )}
                    {c.state === "planned" && (
                      <ActionButton action={removeCustomerPriceAction} fields={{ customerPriceId: c.id }} className="btn btn-quiet btn-sm" confirm={`Den geplanten Kundenpreis für ${c.company.name} ab ${formatDay(c.validFrom)} entfernen?`}>
                        Entfernen
                      </ActionButton>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
          {(ended.length > SHOWN_ENDED || hiddenCustomers > 0) && (
            <p className="mt-2 text-xs text-ink-mute">
              {ended.length > SHOWN_ENDED ? `${ended.length - SHOWN_ENDED} ältere beendete Kundenpreise stehen im Protokoll. ` : ""}
              {hiddenCustomers > 0 ? `${hiddenCustomers} ${hiddenCustomers === 1 ? "Kundenpreis betrifft einen Kunden" : "Kundenpreise betreffen Kunden"}, die Sie nicht einsehen dürfen.` : ""}
            </p>
          )}
        </Section>
      </div>

      <aside className="min-w-0 space-y-6 xl:border-l xl:border-line xl:pl-8">
        <section aria-labelledby="usage-title">
          <h2 id="usage-title" className="label mb-2">
            Verwendung
          </h2>
          <dl className="text-sm">
            {[
              { label: "Offene Entwürfe", value: usage.draftItems, note: "übernehmen neue Preise nur bewusst" },
              { label: "Versandte Angebote", value: usage.sentItems, note: "behalten die versandte Fassung" },
              { label: "Laufende Aufträge", value: usage.runningItems, note: "behalten den vereinbarten Preis" },
              { label: "Laufende Verträge", value: usage.contracts, note: "Preis nur über Vertragsänderung" },
            ].map((row) => (
              <div key={row.label} className="flex items-baseline justify-between gap-4 border-b border-line py-1.5 first:border-t">
                <dt className="min-w-0">
                  <span className="text-ink-soft">{row.label}</span>
                  {row.value > 0 && <span className="block text-xs text-ink-mute">{row.note}</span>}
                </dt>
                <dd className={`num flex-none font-medium ${row.value > 0 ? "text-ink" : "text-ink-faint"}`}>{row.value}</dd>
              </div>
            ))}
          </dl>
          <div className="mt-3 text-sm">
            <p className="text-ink-soft">{usage.packages.length === 0 ? "In keinem Paket enthalten." : usage.packages.length === 1 ? "Enthalten im Paket" : "Enthalten in den Paketen"}</p>
            {usage.packages.length > 0 && (
              <ul className="mt-0.5">
                {usage.packages.map((p) => (
                  <li key={p.id} className="[overflow-wrap:anywhere]">
                    <Link href={`/einstellungen/pakete/${p.id}`} className="link">
                      {p.name}
                    </Link>
                    {p.archivedAt && <span className="text-ink-mute"> (archiviert)</span>}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>

        <Explain summary="So wird der Preis im Angebot ermittelt">
          <ol className="list-decimal space-y-1 pl-4">
            <li>Gilt am Preisstichtag des Angebots ein Kundenpreis, wird er verwendet.</li>
            <li>Sonst der Listenpreis, der am Preisstichtag gilt – bei Staffeln die Stufe, deren Menge erreicht ist.</li>
            <li>Ein von Hand geänderter Preis bleibt als manuelle Abweichung gekennzeichnet.</li>
          </ol>
          <p className="mt-2">Das Angebot speichert den ermittelten Preis in der Position. Spätere Preisänderungen wirken deshalb nie rückwirkend.</p>
        </Explain>
      </aside>
    </div>
  );
}
