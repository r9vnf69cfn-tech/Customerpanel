import type { Metadata } from "next";
import Link from "next/link";
import { FilterBar, FilterCheck, FilterReset, FilterSearch, FilterSelect } from "@/components/ui/filter-bar";
import { EmptyState, PageHeader, Pagination, State } from "@/components/ui/page";
import { formatDay, isoDay, today as todayFn } from "@/lib/dates";
import { db } from "@/lib/db";
import { COST_KIND, DOMAIN } from "@/lib/labels";
import { formatMoney, formatQuantity } from "@/lib/money";
import { hrefWith, pageParam, param, type RawParams } from "@/lib/params";
import { requirePermission } from "@/lib/session";
import { effectiveTiers, parseTiers } from "@/server/pricing";
import type { Prisma } from "@/generated/prisma/client";
import { CreateService } from "./create-service";
import { ServiceMenu } from "./service-menu";
import { billingLabel, DOMAINS } from "./shared";

export const metadata: Metadata = { title: "Leistungskatalog" };

const PAGE_SIZE = 50;
const ROW = "lg:grid-cols-[minmax(0,1fr)_9.5rem_4.5rem_8rem_11.5rem]";

export default async function CatalogPage({ searchParams }: { searchParams: Promise<RawParams> }) {
  await requirePermission("catalog.manage");
  const params = await searchParams;
  const q = param(params, "q");
  const domainParam = param(params, "bereich");
  const domain = DOMAINS.find((d) => d === domainParam);
  const withArchived = param(params, "archiv") === "1";
  const page = pageParam(params);
  const today = todayFn();

  const where: Prisma.ServiceWhereInput = {
    AND: [
      withArchived ? {} : { archivedAt: null },
      domain ? { domain } : {},
      q ? { OR: [{ name: { contains: q, mode: "insensitive" } }, { description: { contains: q, mode: "insensitive" } }, { variantGroup: { contains: q, mode: "insensitive" } }] } : {},
    ],
  };
  const [total, services, archivedCount] = await Promise.all([
    db.service.count({ where }),
    db.service.findMany({
      where,
      orderBy: [{ domain: "asc" }, { sortOrder: "asc" }, { name: "asc" }],
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      include: { priceVersions: { orderBy: { validFrom: "asc" } } },
    }),
    db.service.count({ where: { archivedAt: { not: null } } }),
  ]);

  const groups = DOMAINS.map((key) => ({ key, items: services.filter((s) => s.domain === key) })).filter((g) => g.items.length > 0);
  const filtered = !!(q || domain || withArchived);

  return (
    <div>
      <PageHeader
        title="Leistungskatalog"
        description="Was Sie anbieten und zu welchem Preis. Änderungen gelten für neue Angebote – bestehende Angebote, Aufträge und Belege behalten ihren Stand."
        actions={<CreateService today={isoDay(today)} />}
      />

      <FilterBar label="Leistungen filtern" className="mb-5">
        <FilterSearch placeholder="Bezeichnung oder Beschreibung" defaultValue={q} />
        <FilterSelect name="bereich" label="Bereich" defaultValue={domain} allLabel="Alle Bereiche" options={DOMAINS.map((d) => ({ value: d, label: DOMAIN[d] }))} />
        {(archivedCount > 0 || withArchived) && <FilterCheck name="archiv" label={`Archivierte zeigen (${archivedCount})`} defaultChecked={withArchived} />}
        <FilterReset href="/einstellungen/leistungen" active={filtered} />
      </FilterBar>

      {services.length === 0 ? (
        filtered ? (
          <EmptyState icon="search" title="Keine Leistung passt zu dieser Auswahl.">
            Ändern Sie die Suche oder setzen Sie die Filter zurück.
          </EmptyState>
        ) : (
          <EmptyState icon="layers" title="Der Katalog ist noch leer." action={<CreateService today={isoDay(today)} variant="secondary" />}>
            Legen Sie Ihre erste Leistung an – mit Einheit, Abrechnungsart und Listenpreis. Angebote greifen danach auf den Katalog zu.
          </EmptyState>
        )
      ) : (
        <>
          <div className="hidden grid-cols-[minmax(0,1fr)_1.625rem] gap-x-2 border-b border-line-strong pb-1.5 lg:grid">
            <div className={`grid gap-x-5 ${ROW}`}>
              <span className="label">Leistung</span>
              <span className="label">Abrechnung</span>
              <span className="label">Einheit</span>
              <span className="label text-right">Listenpreis netto</span>
              <span className="label">Nächster Preis</span>
            </div>
          </div>

          {groups.map((group, index) => (
            <section key={group.key} aria-label={DOMAIN[group.key]} className={index > 0 ? "mt-6 lg:mt-0" : ""}>
              <h2 className="flex items-baseline gap-2 border-b border-line-strong pb-1.5 text-md lg:border-line lg:pt-5">
                {DOMAIN[group.key]}
                <span className="num text-xs font-normal text-ink-mute">{group.items.length}</span>
              </h2>
              <ul>
                {group.items.map((service) => {
                  const current = service.priceVersions.filter((v) => v.validFrom <= today).pop() ?? null;
                  const next = service.priceVersions.find((v) => v.validFrom > today) ?? null;
                  const tiers = current ? effectiveTiers(current.unitPriceCents, parseTiers(current.tiers)) : [];
                  const archived = !!service.archivedAt;
                  const facts = [
                    service.variantGroup && service.variantLabel ? `${service.variantGroup}: ${service.variantLabel}` : null,
                    service.costKind === "FEE" ? null : service.costKind === "MEDIA_BUDGET" ? `Werbebudget, ${service.mediaPayer === "VIA_AGENCY" ? "über die Agentur" : "zahlt der Kunde direkt"}` : COST_KIND[service.costKind],
                    service.optionalByDefault ? "optional" : null,
                    service.minQuantityMilli ? `mind. ${formatQuantity(service.minQuantityMilli)} ${service.unit}` : null,
                    tiers.length ? `Staffel ab ${tiers.map((t) => formatQuantity(t.minQuantityMilli)).join(", ")} ${service.unit}` : null,
                  ].filter(Boolean);
                  return (
                    <li key={service.id} className="grid grid-cols-[minmax(0,1fr)_1.625rem] items-start gap-x-2 border-b border-line">
                      <Link
                        href={`/einstellungen/leistungen/${service.id}`}
                        className={`grid gap-x-5 gap-y-0.5 py-2.5 hover:bg-ink/[0.025] focus-visible:bg-ink/[0.025] lg:items-baseline ${ROW} ${archived ? "text-ink-mute" : ""}`}
                      >
                        <div className="min-w-0">
                          <p className={`font-semibold [overflow-wrap:anywhere] ${archived ? "" : "text-ink"}`}>{service.name}</p>
                          {(facts.length > 0 || archived) && (
                            <p className="flex flex-wrap items-baseline gap-x-2 text-sm text-ink-mute">
                              {archived && <State>Archiviert seit {formatDay(service.archivedAt)}</State>}
                              {facts.length > 0 && <span className="[overflow-wrap:anywhere]">{facts.join(" · ")}</span>}
                            </p>
                          )}
                        </div>
                        <p className="text-sm text-ink-soft">
                          {billingLabel(service.pricingModel, service.billing)}
                          <span className="lg:hidden"> · je {service.unit}</span>
                        </p>
                        <p className="hidden text-sm text-ink-soft [overflow-wrap:anywhere] lg:block">{service.unit}</p>
                        <div className="flex flex-wrap items-baseline gap-x-2 lg:block lg:text-right">
                          {current ? (
                            <>
                              <p className="num font-medium text-ink">{formatMoney(current.unitPriceCents)}</p>
                              <p className="num text-xs text-ink-mute">seit {formatDay(current.validFrom)}</p>
                            </>
                          ) : (
                            <State tone="warn">Heute kein Preis</State>
                          )}
                        </div>
                        <p className="text-sm">
                          {next ? (
                            <>
                              <span className="num text-ink">{formatMoney(next.unitPriceCents)}</span>
                              <span className="num text-ink-mute"> ab {formatDay(next.validFrom)}</span>
                            </>
                          ) : (
                            <span className="hidden text-ink-faint lg:inline">–</span>
                          )}
                        </p>
                      </Link>
                      <div className="pt-2">
                        <ServiceMenu serviceId={service.id} name={service.name} archived={archived} />
                      </div>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
          <Pagination page={page} pageSize={PAGE_SIZE} total={total} hrefFor={(p) => hrefWith("/einstellungen/leistungen", params, { seite: p === 1 ? null : p })} />
        </>
      )}
    </div>
  );
}
