import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ImportWizard } from "@/components/ads/import-wizard";
import { CONNECTION, formatCount, lookup } from "@/components/ads/labels";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { FilterBar, FilterReset, FilterSelect } from "@/components/ui/filter-bar";
import { ActionButton, ActionForm, Field, SelectField, SubmitButton } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { EmptyState, Explain, Money, Pagination, Section, State } from "@/components/ui/page";
import { daysBetween, formatDay, formatInstant, isoDay } from "@/lib/dates";
import { ACCESS_STATUS } from "@/lib/labels";
import { formatMoneyPlain } from "@/lib/money";
import { hrefWith, pageParam, param, paramOf, type RawParams } from "@/lib/params";
import { IMPORT_FIELDS, PLATFORM_LABEL, PLATFORM_SLUG, platformFromParam, SOURCE_LABEL, type AccountStatus, type AdsPlatform, type ImportIssue } from "@/server/ads-data";
import { loadOrderFile } from "../data";
import { addAccountAction, commitImportAction, deleteMetricAction, inspectImportAction, saveMetricAction, unlinkAccountAction } from "./actions";
import { loadWerbedaten, PAGE_SIZE, RANGE_LABEL, RANGES } from "./data";

export const metadata: Metadata = { title: "Werbedaten" };

// Werbedaten eines Auftrags: Kontozuordnung, ehrlicher Verbindungsstand, Tageswerte je Kampagne,
// Pflege von Hand und CSV-Import. Es gibt keine Verbindung zu den Werbekonten – was hier steht,
// wurde importiert oder eingetragen, und genau das sagt die Seite.

interface MetricDefaults {
  date: Date;
  entityLabel: string | null;
  impressions: number | null;
  clicks: number | null;
  costCents: number | null;
  conversions: number | null;
  conversionValueCents: number | null;
  reach: number | null;
}

function MetricForm({ orderId, orderItemId, accounts, accountId, today, platform, campaigns, row }: { orderId: string; orderItemId: string; accounts: AccountStatus[]; accountId?: string; today: Date; platform: AdsPlatform; campaigns: string[]; row?: MetricDefaults }) {
  const listId = `kampagnen-${row ? isoDay(row.date) : "neu"}`;
  return (
    <ActionForm action={saveMetricAction} className="space-y-4">
      <input type="hidden" name="orderId" value={orderId} />
      <input type="hidden" name="orderItemId" value={orderItemId} />
      {accounts.length > 1 && !row ? (
        <SelectField label="Konto" name="accountId" defaultValue={accountId ?? accounts[0].id}>
          {accounts.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
              {a.externalId ? ` (${a.externalId})` : ""}
            </option>
          ))}
        </SelectField>
      ) : (
        <input type="hidden" name="accountId" value={accountId ?? accounts[0].id} />
      )}
      {row ? (
        <>
          <input type="hidden" name="date" value={isoDay(row.date)} />
          <input type="hidden" name="entityLabel" value={row.entityLabel ?? ""} />
          <p className="text-base">
            <span className="num">{formatDay(row.date)}</span> · {row.entityLabel ?? "Konto gesamt"}
          </p>
        </>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Tag" name="date" type="date" required defaultValue={isoDay(today)} max={isoDay(today)} data-autofocus />
          <Field label="Kampagne" name="entityLabel" list={listId} maxLength={120} hint="Leer lassen für Werte des ganzen Kontos." autoComplete="off" />
          <datalist id={listId}>
            {campaigns.map((c) => (
              <option key={c} value={c} />
            ))}
          </datalist>
        </div>
      )}
      <div className="grid grid-cols-2 gap-4 sm:grid-cols-3">
        <Field label="Impressionen" name="impressions" inputMode="numeric" defaultValue={row?.impressions ?? ""} />
        <Field label="Klicks" name="clicks" inputMode="numeric" defaultValue={row?.clicks ?? ""} />
        <Field label="Kosten in €" name="cost" inputMode="decimal" defaultValue={formatMoneyPlain(row?.costCents)} />
        <Field label="Conversions" name="conversions" inputMode="numeric" defaultValue={row?.conversions ?? ""} />
        <Field label="Conversion-Wert in €" name="conversionValue" inputMode="decimal" defaultValue={formatMoneyPlain(row?.conversionValueCents)} />
        {platform === "META_ADS" && <Field label="Reichweite" name="reach" inputMode="numeric" defaultValue={row?.reach ?? ""} />}
      </div>
      <p className="text-sm text-ink-mute">Leere Felder bleiben unbekannt. Tragen Sie 0 nur ein, wenn der Wert wirklich 0 war. Der Eintrag wird als „von Hand gepflegt“ gekennzeichnet.</p>
      <DialogActions>
        <SubmitButton>{row ? "Werte berichtigen" : "Tageswert eintragen"}</SubmitButton>
      </DialogActions>
    </ActionForm>
  );
}

function standText(account: AccountStatus, today: Date): string {
  const sources = account.sources.map((s) => SOURCE_LABEL[s] ?? s).join(" und ");
  if (!account.lastDate) return "Für dieses Konto liegen noch keine Daten vor. Sie entstehen durch CSV-Import oder Pflege von Hand.";
  const behind = daysBetween(account.lastDate, today);
  return `Die Daten stammen aus ${sources === "CSV-Import" ? "dem CSV-Import" : sources === "von Hand gepflegt" ? "der Pflege von Hand" : "CSV-Import und Pflege von Hand"}; letzter Stand ${formatDay(account.lastDate)}${behind === 0 ? " (heute)" : behind === 1 ? " (gestern)" : ` (vor ${behind} Tagen)`}.`;
}

export default async function WerbedatenPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<RawParams> }) {
  const { id } = await params;
  const query = await searchParams;
  const { order, perms, today } = await loadOrderFile(id);
  const fee = order.items.filter((i) => i.costKind === "FEE" && i.status !== "CANCELLED");
  const available = (["GOOGLE_ADS", "META_ADS"] as const).filter((p) => fee.some((i) => i.domain === p));
  if (!available.length) notFound();
  const platform = platformFromParam(param(query, "plattform")) ?? available[0];
  if (!available.includes(platform)) notFound();

  const range = paramOf(query, "zeitraum", RANGES, "30");
  const campaignParam = param(query, "kampagne");
  const page = pageParam(query);
  const data = await loadWerbedaten(id, platform, today, { range, campaign: campaignParam === undefined ? null : campaignParam === "-" ? "" : campaignParam, page });
  const { context, status, alerts, rows, total, totals, batches } = data;
  const item = context.workItem;
  if (!item) notFound();

  const base = `/auftraege/${id}/werbedaten`;
  const label = PLATFORM_LABEL[platform];
  const open = order.status !== "CANCELLED";
  const mayEdit = perms.tasks && open;
  const mayLink = perms.manage && open;
  const grant = context.grants.find((g) => g.required) ?? context.grants[0] ?? null;
  const campaignNames = data.campaignOptions.filter((c) => c.value !== "-").map((c) => c.label);
  const filtered = range !== "30" || campaignParam !== undefined;
  const accountOf = (accountId: string | null) => status.find((s) => s.id === accountId);

  const linkAccount = mayLink ? (
    <Dialog trigger="Konto zuordnen" triggerClassName={status.length ? "btn btn-secondary btn-sm" : "btn btn-primary"} title={`${label}-Konto zuordnen`} description="Festgehalten wird, zu welchem Werbekonto die Daten gehören. Eine Verbindung zum Konto entsteht dadurch nicht.">
      <ActionForm action={addAccountAction} className="space-y-4">
        <input type="hidden" name="orderId" value={id} />
        <input type="hidden" name="orderItemId" value={item.id} />
        <input type="hidden" name="platform" value={platform} />
        <Field label="Name des Kontos" name="name" required maxLength={120} defaultValue={order.company.name} data-autofocus />
        <Field label={platform === "GOOGLE_ADS" ? "Kundennummer" : "Kontonummer"} name="externalId" maxLength={40} placeholder={platform === "GOOGLE_ADS" ? "123-456-7890" : "act_1234567890"} hint="Steht im Werbekonto oben rechts. Zugangsdaten werden hier nicht hinterlegt." />
        <DialogActions>
          <SubmitButton>Konto zuordnen</SubmitButton>
        </DialogActions>
      </ActionForm>
    </Dialog>
  ) : null;

  return (
    <div>
      <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <Link href={`/auftraege/${id}/${PLATFORM_SLUG[platform]}-ads`} className="link inline-flex items-center gap-1 text-sm">
            <Icon name="arrow-left" size={12} /> Zurück zu {label}
          </Link>
          <h2 className="mt-1 text-xl">Werbedaten · {label}</h2>
        </div>
        {available.length > 1 && (
          <nav aria-label="Plattform" className="flex gap-1">
            {available.map((p) => (
              <Link key={p} href={`${base}?plattform=${PLATFORM_SLUG[p]}`} aria-current={p === platform ? "page" : undefined} className={`btn btn-sm ${p === platform ? "btn-secondary font-semibold" : "btn-quiet"}`}>
                {PLATFORM_LABEL[p]}
              </Link>
            ))}
          </nav>
        )}
      </div>

      {status.length === 0 ? (
        <EmptyState icon="link" title="Noch kein Werbekonto zugeordnet" action={linkAccount}>
          Ohne zugeordnetes Konto gibt es keine Werbedaten. {mayLink ? "Ordnen Sie zuerst das Konto zu; danach lassen sich Daten importieren oder von Hand eintragen." : "Die Projektleitung ordnet das Konto zu."} Eine direkte Verbindung zu {label} gibt es in dieser Anwendung nicht.
        </EmptyState>
      ) : (
        <div className="grid gap-x-10 gap-y-8 lg:grid-cols-[minmax(0,1fr)_19rem]">
          <div className="min-w-0 space-y-8">
            <div className="space-y-2">
              {status.map((account) => (
                <p key={account.id} className="notice">
                  <strong className="font-semibold">{account.connection === "NOT_CONNECTED" ? "Nicht verbunden." : `${lookup(CONNECTION, account.connection).label}.`}</strong> {status.length > 1 ? `${account.name}: ` : ""}
                  {standText(account, today)}
                </p>
              ))}
            </div>

            <Section title="Hinweise" description="Aus den vorhandenen Daten abgeleitet – mit Quelle, Zeitraum und Datenstand.">
              {alerts.length === 0 ? (
                <p className="text-base text-ink-mute">Keine Auffälligkeiten in den vorhandenen Daten.</p>
              ) : (
                <ul className="divide-y divide-line border-y border-line">
                  {alerts.map((alert) => (
                    <li key={alert.key} className="py-3">
                      <State tone={alert.tone}>{alert.title}</State>
                      <p className="mt-1 text-base text-ink-soft">{alert.detail}</p>
                      <p className="mt-1 text-xs text-ink-mute">
                        Quelle: {alert.source}
                        {alert.period ? ` · Zeitraum: ${alert.period}` : ""}
                        {alert.compare ? ` · Vergleich: ${alert.compare}` : ""}
                        {alert.dataAsOf ? ` · ${alert.dataAsOf}` : ""}
                      </p>
                    </li>
                  ))}
                </ul>
              )}
            </Section>

            <Section
              title="Daten"
              description="Je Tag und Kampagne. Ein Strich bedeutet: kein Wert bekannt – nicht 0."
              actions={
                mayEdit ? (
                  <>
                    <Dialog trigger="Tageswert eintragen" triggerClassName="btn btn-secondary btn-sm" title="Tageswert eintragen" description="Für einen Tag ohne Import oder zur Korrektur einzelner Werte.">
                      <MetricForm orderId={id} orderItemId={item.id} accounts={status} today={today} platform={platform} campaigns={campaignNames} />
                    </Dialog>
                    <Dialog trigger="CSV importieren" triggerClassName="btn btn-primary btn-sm" title="CSV importieren" description="Erst prüfen, dann übernehmen. Ein wiederholter Import legt nichts doppelt an." wide>
                      <ImportWizard orderId={id} orderItemId={item.id} accounts={status.map((a) => ({ id: a.id, name: a.name, externalId: a.externalId }))} fields={IMPORT_FIELDS.filter((f) => platform === "META_ADS" || f.key !== "reach").map((f) => ({ key: f.key, label: f.label, required: f.required, hint: f.hint }))} inspect={inspectImportAction} commit={commitImportAction} />
                    </Dialog>
                  </>
                ) : undefined
              }
            >
              <FilterBar label="Werbedaten filtern" className="mb-3">
                {param(query, "plattform") && <input type="hidden" name="plattform" value={PLATFORM_SLUG[platform]} />}
                <FilterSelect name="zeitraum" label="Zeitraum" defaultValue={range} options={RANGES.map((r) => ({ value: r, label: RANGE_LABEL[r] }))} />
                {data.campaignOptions.length > 1 && <FilterSelect name="kampagne" label="Kampagne" defaultValue={campaignParam} options={data.campaignOptions} allLabel="Alle Kampagnen" />}
                <FilterReset href={hrefWith(base, { plattform: param(query, "plattform") })} active={filtered} />
              </FilterBar>

              <dl className="mb-4 flex flex-wrap gap-x-8 gap-y-2 border-y border-line py-3">
                <div>
                  <dt className="label">Zeitraum</dt>
                  <dd className="num mt-0.5 text-base">
                    {formatDay(data.from)} – {formatDay(data.to)}
                  </dd>
                </div>
                <div>
                  <dt className="label">Kosten</dt>
                  <dd className="mt-0.5 text-base">
                    <Money cents={totals.costCents} />
                  </dd>
                </div>
                <div>
                  <dt className="label">Klicks</dt>
                  <dd className="num mt-0.5 text-base">{formatCount(totals.clicks)}</dd>
                </div>
                <div>
                  <dt className="label">Impressionen</dt>
                  <dd className="num mt-0.5 text-base">{formatCount(totals.impressions)}</dd>
                </div>
                <div>
                  <dt className="label">Conversions</dt>
                  <dd className="mt-0.5 text-base">
                    <span className="num">{formatCount(totals.conversions)}</span>
                    {totals.conversions !== null && totals.conversionMissingDays > 0 && <span className="text-ink-mute"> bekannt</span>}
                  </dd>
                </div>
                {(totals.missingDays.length > 0 || totals.conversionMissingDays > 0) && totals.daysWithData > 0 && (
                  <div className="basis-full text-sm text-amber">
                    {totals.missingDays.length > 0 && (
                      <span>
                        Für {totals.missingDays.length} von {totals.days} Tagen liegen keine Daten vor.{" "}
                      </span>
                    )}
                    {totals.conversionMissingDays > 0 && <span>An {totals.conversionMissingDays} {totals.conversionMissingDays === 1 ? "Tag ist" : "Tagen ist"} der Conversion-Wert unbekannt; die Summe enthält nur bekannte Tage.</span>}
                  </div>
                )}
              </dl>

              {rows.length === 0 ? (
                <EmptyState icon="chart" title={total === 0 && !filtered ? "Für die letzten 30 Tage liegen keine Daten vor" : "Keine Daten für diese Auswahl"}>
                  {mayEdit ? "Importieren Sie einen Bericht als CSV oder tragen Sie einzelne Tageswerte von Hand ein." : "Sobald Daten importiert oder eingetragen sind, erscheinen sie hier."}
                </EmptyState>
              ) : (
                <div className="scrollbar-thin overflow-x-auto">
                  <table className="tbl min-w-[46rem]">
                    <thead>
                      <tr>
                        <th>Tag</th>
                        <th>Kampagne</th>
                        <th className="text-right">Impr.</th>
                        <th className="text-right">Klicks</th>
                        <th className="text-right">Kosten</th>
                        <th className="text-right">Conv.</th>
                        {platform === "META_ADS" && <th className="text-right">Reichweite</th>}
                        <th>Quelle</th>
                        {mayEdit && <th className="w-20" aria-label="Aktionen" />}
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((row) => (
                        <tr key={row.id}>
                          <td className="num">{formatDay(row.date)}</td>
                          <td className="[overflow-wrap:anywhere]">
                            {row.entityLabel ?? (row.entityKey ? row.entityKey : <span className="text-ink-mute">Konto gesamt</span>)}
                            {status.length > 1 && <span className="block text-xs text-ink-mute">{accountOf(row.adsAccountId)?.name}</span>}
                          </td>
                          <td className="num text-right">{formatCount(row.impressions)}</td>
                          <td className="num text-right">{formatCount(row.clicks)}</td>
                          <td className="text-right">
                            <Money cents={row.costCents} />
                          </td>
                          <td className="num text-right">{formatCount(row.conversions)}</td>
                          {platform === "META_ADS" && <td className="num text-right">{formatCount(row.reach)}</td>}
                          <td className="text-sm text-ink-mute">{SOURCE_LABEL[row.source] ?? row.source}</td>
                          {mayEdit && (
                            <td>
                              <div className="flex justify-end gap-0.5">
                                <Dialog trigger={<Icon name="edit" size={14} />} triggerClassName="btn btn-quiet btn-icon btn-sm" triggerLabel={`Werte vom ${formatDay(row.date)} berichtigen`} title="Werte berichtigen">
                                  <MetricForm orderId={id} orderItemId={item.id} accounts={status} accountId={row.adsAccountId ?? undefined} today={today} platform={platform} campaigns={campaignNames} row={row} />
                                </Dialog>
                                <ActionButton action={deleteMetricAction} fields={{ orderId: id, orderItemId: item.id, accountId: row.adsAccountId, metricId: row.id }} className="btn btn-quiet btn-icon btn-sm" confirm={`Eintrag vom ${formatDay(row.date)} entfernen? Der Tag gilt danach wieder als „ohne Daten“.`} ariaLabel={`Eintrag vom ${formatDay(row.date)} entfernen`}>
                                  <Icon name="trash" size={14} />
                                </ActionButton>
                              </div>
                            </td>
                          )}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              <Pagination page={page} pageSize={PAGE_SIZE} total={total} hrefFor={(p) => hrefWith(base, query, { seite: p === 1 ? null : p })} />
            </Section>
          </div>

          <aside className="min-w-0 space-y-8">
            <Section title="Konto und Zugang" actions={linkAccount}>
              <ul className="divide-y divide-line border-y border-line">
                {status.map((account) => (
                  <li key={account.id} className="py-3">
                    <p className="font-medium [overflow-wrap:anywhere]">{account.name}</p>
                    <p className="num text-sm text-ink-mute">{account.externalId ?? "ohne Kontonummer"}</p>
                    <p className="mt-1.5">
                      <State tone={lookup(CONNECTION, account.connection).tone}>{lookup(CONNECTION, account.connection).label}</State>
                    </p>
                    <p className="mt-1 text-sm text-ink-mute">
                      {account.rows > 0 ? (
                        <>
                          <span className="num">{formatCount(account.rows)}</span> Tageswerte, <span className="num">{formatDay(account.firstDate)}</span> bis <span className="num">{formatDay(account.lastDate)}</span>
                        </>
                      ) : (
                        "Noch keine Daten"
                      )}
                    </p>
                    {mayLink && (
                      <ActionButton action={unlinkAccountAction} fields={{ orderId: id, orderItemId: item.id, accountId: account.id }} className="btn btn-quiet btn-sm -ml-2 mt-1" confirm={`Zuordnung von „${account.name}“ lösen? Die Daten bleiben beim Kunden erhalten, erscheinen aber nicht mehr in diesem Auftrag.`}>
                        Zuordnung lösen
                      </ActionButton>
                    )}
                  </li>
                ))}
              </ul>
              <div className="mt-4">
                <p className="label">Zugang der Agentur zum Konto</p>
                {grant ? (
                  <>
                    <p className="mt-1">
                      <State tone={ACCESS_STATUS[grant.status]?.tone ?? "neutral"}>{ACCESS_STATUS[grant.status]?.label ?? grant.status}</State>
                    </p>
                    <p className="mt-1 text-sm text-ink-mute">{grant.lastCheckedAt ? `Zuletzt geprüft am ${formatDay(grant.lastCheckedAt)}.` : "Noch nicht geprüft."} Der Zugang sagt, ob die Agentur im Konto arbeiten kann – nicht, ob Daten automatisch übertragen werden.</p>
                  </>
                ) : (
                  <p className="mt-1 text-sm text-amber">In der Zugangsübersicht ist kein Zugang zum Werbekonto hinterlegt.</p>
                )}
                {perms.customers && (
                  <Link href={`/kunden/${order.company.id}/zugaenge`} className="link mt-1 inline-block text-sm">
                    Zugänge des Kunden öffnen
                  </Link>
                )}
              </div>
            </Section>

            <Section title="Letzte Importe">
              {batches.length === 0 ? (
                <p className="text-sm text-ink-mute">Noch kein Import.</p>
              ) : (
                <ul className="divide-y divide-line border-y border-line">
                  {batches.map((batch) => {
                    const errors = (Array.isArray(batch.errors) ? batch.errors : []) as unknown as ImportIssue[];
                    return (
                      <li key={batch.id} className="py-3">
                        <p className="font-medium [overflow-wrap:anywhere]">{batch.fileName}</p>
                        <p className="text-sm text-ink-mute">
                          {formatInstant(batch.committedAt ?? batch.createdAt)}
                          {batch.createdBy ? ` · ${batch.createdBy}` : ""}
                          {status.length > 1 ? ` · ${accountOf(batch.scopeKey)?.name ?? ""}` : ""}
                        </p>
                        <p className="mt-1 text-sm">
                          <span className="num">{batch.rowsImported}</span> übernommen · <span className="num">{batch.rowsSkipped}</span> unverändert{batch.rowsFailed > 0 && (
                            <>
                              {" "}
                              · <span className="num text-red">{batch.rowsFailed} fehlerhaft</span>
                            </>
                          )}
                        </p>
                        {errors.length > 0 && (
                          <div className="mt-1.5">
                            <Explain summary="Fehlerbericht ansehen">
                              <ul className="space-y-0.5">
                                {errors.slice(0, 30).map((issue) => (
                                  <li key={issue.line}>
                                    <span className="num text-ink-mute">Zeile {issue.line}:</span> {issue.message}
                                  </li>
                                ))}
                              </ul>
                            </Explain>
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </Section>
          </aside>
        </div>
      )}
    </div>
  );
}
