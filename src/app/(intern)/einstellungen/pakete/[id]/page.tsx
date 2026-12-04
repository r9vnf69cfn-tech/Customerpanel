import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { cache } from "react";
import { Dialog } from "@/components/ui/dialog";
import { ActionButton } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { EmptyState, Explain, Pagination, Section, State } from "@/components/ui/page";
import { formatDay, today as todayFn } from "@/lib/dates";
import { db } from "@/lib/db";
import { BILLING_MODE, DOMAIN } from "@/lib/labels";
import { formatMoney, formatPercent, formatQuantity } from "@/lib/money";
import { hrefWith, pageParam, type RawParams } from "@/lib/params";
import { requirePermission } from "@/lib/session";
import { effectiveTiers, parseTiers, priceForQuantity } from "@/server/pricing";
import { ChangeLog, loadLogContext } from "../../leistungen/change-log";
import { DOMAINS } from "../../leistungen/shared";
import { movePackageItemAction, removePackageItemAction } from "../actions";
import { packageInclude, packageView } from "../data";
import { EditPackage, PackageItemForm, PackageMenu, type ServiceChoice } from "../package-ui";

const LOG_SIZE = 10;
const ROW = "xl:grid-cols-[2rem_minmax(0,1fr)_7.5rem_4.5rem_10rem_15.5rem]";

const loadPackage = cache(async (id: string) => {
  const user = await requirePermission("catalog.manage");
  const pkg = await db.package.findUnique({ where: { id }, include: packageInclude });
  if (!pkg) notFound();
  return { user, pkg };
});

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> {
  const { id } = await params;
  const { pkg } = await loadPackage(id);
  return { title: `${pkg.name} – Pakete` };
}

/** Ein Paket: seine Positionen mit Menge, Rabatt, Option und Wahlgruppe – und was es heute kostet. */
export default async function PackagePage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<RawParams> }) {
  const { id } = await params;
  const { user, pkg } = await loadPackage(id);
  const query = await searchParams;
  const page = pageParam(query);
  const today = todayFn();
  const path = `/einstellungen/pakete/${pkg.id}`;
  const archived = !!pkg.archivedAt;
  const view = packageView(pkg, today);
  const inPackage = new Set(pkg.items.map((i) => i.serviceId));

  const [services, logTotal, logEntries] = await Promise.all([
    db.service.findMany({ where: { archivedAt: null }, orderBy: [{ sortOrder: "asc" }, { name: "asc" }], include: { priceVersions: { orderBy: { validFrom: "asc" } } } }),
    db.auditLog.count({ where: { entityType: "Package", entityId: pkg.id } }),
    db.auditLog.findMany({ where: { entityType: "Package", entityId: pkg.id }, orderBy: [{ at: "desc" }, { id: "desc" }], skip: (page - 1) * LOG_SIZE, take: LOG_SIZE }),
  ]);
  const logContext = await loadLogContext(user, logEntries);

  const choiceOf = (service: (typeof services)[number]): ServiceChoice => {
    const version = service.priceVersions.filter((v) => v.validFrom <= today).pop() ?? null;
    return {
      id: service.id,
      name: service.name,
      domain: service.domain,
      unit: service.unit,
      defaultQuantity: formatQuantity(service.defaultQuantityMilli),
      minQuantity: service.minQuantityMilli ? `${formatQuantity(service.minQuantityMilli)} ${service.unit}` : null,
      price: version ? `${formatMoney(priceForQuantity(version, service.defaultQuantityMilli).unitPriceCents)} je ${service.unit}` : null,
      tiered: version ? effectiveTiers(version.unitPriceCents, parseTiers(version.tiers)).length > 0 : false,
      variantGroup: service.variantGroup,
      optionalByDefault: service.optionalByDefault,
    };
  };
  const choices = DOMAINS.map((domain) => ({ domain: DOMAIN[domain], services: services.filter((s) => s.domain === domain && !inPackage.has(s.id)).map(choiceOf) })).filter((g) => g.services.length > 0);
  const choiceById = new Map(pkg.items.map((entry) => [entry.serviceId, choiceOf(entry.service)]));
  const groups = [...new Set([...view.lines.map((l) => l.optionGroup), ...services.map((s) => s.variantGroup)].filter((g): g is string => !!g))].sort((a, b) => a.localeCompare(b, "de"));

  const optionalCount = view.lines.filter((l) => !l.selected).length;
  const hasOneTime = view.lines.some((l) => l.selected && l.billing === "ONE_TIME" && !l.directMedia);
  const hasMonthly = view.lines.some((l) => l.selected && l.billing === "MONTHLY" && !l.directMedia);

  const addDialog = (variant: "primary" | "secondary") =>
    choices.length > 0 ? (
      <Dialog
        trigger={
          <>
            <Icon name="plus" size={13} /> Position hinzufügen
          </>
        }
        triggerClassName={variant === "primary" ? "btn btn-primary btn-sm" : "btn btn-secondary"}
        title="Position hinzufügen"
        description={pkg.name}
      >
        <PackageItemForm packageId={pkg.id} choices={choices} groups={groups} />
      </Dialog>
    ) : null;

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <Link href="/einstellungen/pakete" className="inline-flex items-center gap-1.5 text-sm text-ink-mute hover:text-ink">
          <Icon name="arrow-left" size={12} /> Pakete
        </Link>
        <PackageMenu packageId={pkg.id} name={pkg.name} archived={archived} variant="file" />
      </div>

      <header className="flex flex-wrap items-start justify-between gap-x-8 gap-y-3">
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="label">Paket</span>
            {archived && <State>Archiviert seit {formatDay(pkg.archivedAt)}</State>}
          </p>
          <h1 className="mt-1.5 text-2xl [overflow-wrap:anywhere]">{pkg.name}</h1>
          {pkg.description ? <p className="mt-2 max-w-3xl text-base text-ink-soft [overflow-wrap:anywhere]">{pkg.description}</p> : <p className="mt-2 text-sm text-ink-mute">Ohne Beschreibung.</p>}
        </div>
        <EditPackage packageId={pkg.id} name={pkg.name} description={pkg.description} />
      </header>

      {archived && (
        <div className="notice mt-5">
          <Icon name="archive" className="mt-0.5 flex-none" />
          <p className="min-w-0">Dieses Paket ist archiviert und lässt sich nicht mehr in neue Angebote einfügen. Bestehende Angebote bleiben unverändert. Über „Weitere Aktionen“ stellen Sie es wieder her.</p>
        </div>
      )}

      <div className="mt-8 space-y-12">
        <Section
          title="Positionen"
          description="In dieser Reihenfolge kommen die Leistungen ins Angebot. Menge, Rabatt und Auswahl sind ein Vorschlag – im Angebot lässt sich alles anpassen."
          actions={view.lines.length > 0 ? addDialog("primary") : null}
        >
          {view.lines.length === 0 ? (
            <EmptyState icon="layers" title="Dieses Paket hat noch keine Position." action={addDialog("secondary")}>
              Nehmen Sie die Leistungen auf, die Sie gemeinsam anbieten. Ohne Positionen fügt das Paket nichts in ein Angebot ein.
            </EmptyState>
          ) : (
            <>
              <div className={`hidden gap-x-4 border-b border-line-strong pb-1.5 xl:grid ${ROW}`}>
                <span className="label">Pos.</span>
                <span className="label">Leistung</span>
                <span className="label text-right">Menge</span>
                <span className="label text-right">Rabatt</span>
                <span className="label text-right">Netto heute</span>
                <span className="sr-only">Aktionen</span>
              </div>
              <ol className="border-t border-line-strong xl:border-t-0">
                {view.lines.map((line, index) => {
                  const choice = choiceById.get(line.serviceId);
                  const alternatives = line.optionGroup ? view.lines.filter((l) => l.optionGroup === line.optionGroup).length : 0;
                  return (
                    <li key={line.id} className={`grid grid-cols-[2rem_minmax(0,1fr)] gap-x-4 gap-y-2 border-b border-line py-3 xl:items-start ${ROW}`}>
                      <p className="num pt-px text-sm text-ink-mute">{index + 1}</p>
                      <div className="min-w-0">
                        <p className="[overflow-wrap:anywhere]">
                          <Link href={`/einstellungen/leistungen/${line.serviceId}`} className="font-semibold text-ink hover:underline">
                            {line.name}
                          </Link>
                        </p>
                        <p className="text-sm text-ink-mute">
                          {line.unitPriceCents !== null ? (
                            <>
                              <span className="num">{formatMoney(line.unitPriceCents)}</span> je {line.unit}
                              {line.tiered && " (Staffelpreis)"}
                            </>
                          ) : (
                            <State tone="warn">Heute kein Listenpreis</State>
                          )}{" "}
                          · {BILLING_MODE[line.billing]}
                          {line.directMedia && " · Werbebudget, zahlt der Kunde direkt an die Plattform"}
                        </p>
                        {(line.isOptional || line.optionGroup || line.serviceArchived) && (
                          <p className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-sm text-ink-soft">
                            {line.serviceArchived && <State tone="warn">Leistung archiviert</State>}
                            {line.isOptional && <State tone="open">Optional{line.ownOptional ? "" : " laut Katalog"}</State>}
                            {line.optionGroup && (
                              <span className="[overflow-wrap:anywhere]">
                                Wahlgruppe „{line.optionGroup}“{line.ownGroup ? "" : " laut Katalog"}
                                {alternatives > 1 ? ` · ${alternatives} Alternativen${line.selected ? " · vorgewählt" : ""}` : " · bisher ohne Alternative"}
                              </span>
                            )}
                          </p>
                        )}
                      </div>
                      {/* Schmal: drei Angaben nebeneinander unter der Leistung. Breit: eigene Tabellenspalten. */}
                      <div className="col-start-2 grid grid-cols-3 gap-x-4 xl:contents">
                        <div className="min-w-0 xl:text-right">
                          <p className="text-xs text-ink-mute xl:hidden">Menge</p>
                          <p className="num text-sm text-ink">
                            {formatQuantity(line.quantityMilli)} {line.unit}
                          </p>
                        </div>
                        <div className="min-w-0 xl:text-right">
                          <p className="text-xs text-ink-mute xl:hidden">Rabatt</p>
                          <p className="num text-sm text-ink">{line.discountBp > 0 ? formatPercent(line.discountBp) : <span className="text-ink-faint">–</span>}</p>
                        </div>
                        <div className="min-w-0 text-right">
                          <p className="text-xs text-ink-mute xl:hidden">Netto heute</p>
                          <p className={`num text-sm font-medium xl:text-base ${line.selected ? "text-ink" : "text-ink-mute"}`}>{line.netCents !== null ? formatMoney(line.netCents) : <span className="font-normal text-ink-faint">–</span>}</p>
                          {line.netCents !== null && line.billing === "MONTHLY" && <p className="text-xs text-ink-mute">je Monat</p>}
                          {line.netCents !== null && (line.directMedia || !line.selected) && <p className="text-xs text-ink-mute">{line.directMedia ? "nicht Teil der Rechnung" : "nicht vorgewählt"}</p>}
                        </div>
                      </div>
                      <div className="col-start-2 -ml-1.5 flex flex-wrap items-center gap-1 xl:col-start-auto xl:ml-0 xl:flex-nowrap xl:justify-end">
                        <ActionButton action={movePackageItemAction} fields={{ itemId: line.id, direction: "up" }} className="btn btn-quiet btn-sm btn-icon" disabled={index === 0} ariaLabel={`${line.name} nach oben`} title="Nach oben">
                          <Icon name="chevron-up" size={13} />
                        </ActionButton>
                        <ActionButton action={movePackageItemAction} fields={{ itemId: line.id, direction: "down" }} className="btn btn-quiet btn-sm btn-icon" disabled={index === view.lines.length - 1} ariaLabel={`${line.name} nach unten`} title="Nach unten">
                          <Icon name="chevron-down" size={13} />
                        </ActionButton>
                        <Dialog trigger="Bearbeiten" triggerClassName="btn btn-quiet btn-sm" title="Position bearbeiten" description={line.name}>
                          <PackageItemForm
                            item={{ id: line.id, quantity: formatQuantity(line.quantityMilli), discount: line.discountBp > 0 ? formatPercent(line.discountBp).replace(/\s*%$/, "") : "", isOptional: line.ownOptional, optionGroup: line.ownGroup ?? "" }}
                            service={choice}
                            groups={groups}
                          />
                        </Dialog>
                        <ActionButton action={removePackageItemAction} fields={{ itemId: line.id }} className="btn btn-quiet btn-sm" confirm={`„${line.name}“ aus dem Paket entfernen?\n\nBestehende Angebote bleiben unverändert.`}>
                          Entfernen
                        </ActionButton>
                      </div>
                    </li>
                  );
                })}
              </ol>

              <div className="mt-4 grid gap-x-10 gap-y-4 lg:grid-cols-[minmax(0,1fr)_22rem]">
                <div className="min-w-0 space-y-2">
                  {view.unpriced > 0 && (
                    <div className="notice notice-warn" role="status">
                      <p className="min-w-0">
                        {view.unpriced === 1 ? "Für eine Position gilt" : `Für ${view.unpriced} Positionen gilt`} heute kein Listenpreis. Sie {view.unpriced === 1 ? "fehlt" : "fehlen"} in den Summen und {view.unpriced === 1 ? "käme" : "kämen"} mit 0,00 € ins Angebot.
                      </p>
                    </div>
                  )}
                  <Explain summary="So kommt das Paket ins Angebot">
                    <p>Jede Position wird mit dem Preis eingefügt, der zum Preisstand des Angebots gilt. Ein Kundenpreis hat Vorrang vor dem Listenpreis; eine Mengenstaffel greift nach der Menge.</p>
                    <p className="mt-2">Optionale Positionen sind nicht vorgewählt. In einer Wahlgruppe ist die erste Alternative vorgewählt, sofern sie nicht optional ist. Den Zahlungsplan übernimmt das Angebot von der ersten einmaligen Leistung.</p>
                    <p className="mt-2">Änderungen am Paket wirken auf künftige Angebote. Was bereits in einem Angebot steht, bleibt, wie es ist.</p>
                  </Explain>
                </div>
                <dl className="min-w-0 text-sm">
                  <div className="border-b border-line-strong pb-1">
                    <dt className="label">Vorgewählt im neuen Angebot, zum heutigen Listenpreis</dt>
                  </div>
                  <div className="flex items-baseline justify-between gap-4 border-b border-line py-1.5">
                    <dt className="text-ink-soft">Einmalig netto</dt>
                    <dd className="num font-semibold text-ink">{hasOneTime ? formatMoney(view.totals.oneTime.netCents) : <span className="font-normal text-ink-faint">–</span>}</dd>
                  </div>
                  <div className="flex items-baseline justify-between gap-4 border-b border-line py-1.5">
                    <dt className="text-ink-soft">Monatlich netto</dt>
                    <dd className="num font-semibold text-ink">{hasMonthly ? formatMoney(view.totals.monthly.netCents) : <span className="font-normal text-ink-faint">–</span>}</dd>
                  </div>
                  {view.totals.mediaDirectMonthlyCents > 0 && (
                    <div className="flex items-baseline justify-between gap-4 border-b border-line py-1.5">
                      <dt className="min-w-0 text-ink-soft">
                        Werbebudget monatlich
                        <span className="block text-xs text-ink-mute">Zahlt der Kunde direkt an die Plattform. Nicht Teil der Rechnung.</span>
                      </dt>
                      <dd className="num text-ink">{formatMoney(view.totals.mediaDirectMonthlyCents)}</dd>
                    </div>
                  )}
                  {optionalCount > 0 && <p className="pt-1.5 text-xs text-ink-mute">{optionalCount === 1 ? "Eine Position ist" : `${optionalCount} Positionen sind`} nicht vorgewählt und in den Summen nicht enthalten.</p>}
                </dl>
              </div>
            </>
          )}
        </Section>

        <Section title="Änderungen" description="Wer wann was an diesem Paket geändert hat.">
          {logTotal === 0 ? (
            <p className="text-sm text-ink-mute">Für dieses Paket ist noch keine Änderung protokolliert.</p>
          ) : (
            <>
              <ChangeLog entries={logEntries} context={logContext} />
              <Pagination page={page} pageSize={LOG_SIZE} total={logTotal} hrefFor={(n) => hrefWith(path, query, { seite: n === 1 ? null : n })} />
            </>
          )}
        </Section>
      </div>
    </div>
  );
}
