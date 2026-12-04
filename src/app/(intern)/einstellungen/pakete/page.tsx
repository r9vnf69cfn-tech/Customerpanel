import type { Metadata } from "next";
import Link from "next/link";
import { FilterBar, FilterCheck, FilterReset, FilterSearch } from "@/components/ui/filter-bar";
import { EmptyState, PageHeader, Pagination, State } from "@/components/ui/page";
import { today as todayFn } from "@/lib/dates";
import { db } from "@/lib/db";
import { formatMoney } from "@/lib/money";
import { hrefWith, pageParam, param, type RawParams } from "@/lib/params";
import { requirePermission } from "@/lib/session";
import type { Prisma } from "@/generated/prisma/client";
import { packageInclude, packageView, type PackageLine } from "./data";
import { CreatePackage, PackageMenu } from "./package-ui";

export const metadata: Metadata = { title: "Pakete" };

const PAGE_SIZE = 30;
const ROW = "lg:grid-cols-[minmax(0,1fr)_8.5rem_10.5rem]";

/** „A · B · C oder D“ – Alternativen einer Wahlgruppe stehen mit „oder“ zusammen. */
function names(lines: PackageLine[]): string {
  const parts: string[] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    if (!line.optionGroup) {
      parts.push(line.name);
    } else if (!seen.has(line.optionGroup)) {
      seen.add(line.optionGroup);
      parts.push(
        lines
          .filter((l) => l.optionGroup === line.optionGroup)
          .map((l) => l.name)
          .join(" oder "),
      );
    }
  }
  return parts.join(" · ");
}

/** Pakete: vorbereitete Zusammenstellungen von Leistungen für Angebote. */
export default async function PackagesPage({ searchParams }: { searchParams: Promise<RawParams> }) {
  await requirePermission("catalog.manage");
  const params = await searchParams;
  const q = param(params, "q");
  const withArchived = param(params, "archiv") === "1";
  const page = pageParam(params);
  const today = todayFn();

  const where: Prisma.PackageWhereInput = {
    AND: [
      withArchived ? {} : { archivedAt: null },
      q ? { OR: [{ name: { contains: q, mode: "insensitive" } }, { description: { contains: q, mode: "insensitive" } }, { items: { some: { service: { name: { contains: q, mode: "insensitive" } } } } }] } : {},
    ],
  };
  const [total, packages, archivedCount] = await Promise.all([
    db.package.count({ where }),
    db.package.findMany({ where, orderBy: [{ sortOrder: "asc" }, { name: "asc" }], skip: (page - 1) * PAGE_SIZE, take: PAGE_SIZE, include: packageInclude }),
    db.package.count({ where: { archivedAt: { not: null } } }),
  ]);
  const filtered = !!(q || withArchived);

  return (
    <div>
      <PageHeader
        title="Pakete"
        description="Vorbereitete Zusammenstellungen für Angebote. Ein Paket fügt seine Positionen in einem Schritt ein – mit den Preisen, die zum Preisstand des Angebots gelten."
        actions={<CreatePackage />}
      />

      <FilterBar label="Pakete filtern" className="mb-5">
        <FilterSearch placeholder="Paket oder enthaltene Leistung" defaultValue={q} />
        {(archivedCount > 0 || withArchived) && <FilterCheck name="archiv" label={`Archivierte zeigen (${archivedCount})`} defaultChecked={withArchived} />}
        <FilterReset href="/einstellungen/pakete" active={filtered} />
      </FilterBar>

      {packages.length === 0 ? (
        filtered ? (
          <EmptyState icon="search" title="Kein Paket passt zu dieser Auswahl.">
            Ändern Sie die Suche oder setzen Sie die Filter zurück.
          </EmptyState>
        ) : (
          <EmptyState icon="layers" title="Es gibt noch kein Paket." action={<CreatePackage variant="secondary" />}>
            Fassen Sie Leistungen zusammen, die Sie häufig gemeinsam anbieten – zum Beispiel Website, Betreuung und Wartung als Option. Im Angebot fügen Sie das Paket dann in einem Schritt ein.
          </EmptyState>
        )
      ) : (
        <>
          <div className="hidden grid-cols-[minmax(0,1fr)_1.625rem] gap-x-2 border-b border-line-strong pb-1.5 lg:grid">
            <div className={`grid gap-x-6 ${ROW}`}>
              <span className="label">Paket</span>
              <span className="label text-right">Einmalig netto</span>
              <span className="label text-right">Monatlich netto</span>
            </div>
          </div>
          <ul className="border-t border-line-strong lg:border-t-0">
            {packages.map((pkg) => {
              const view = packageView(pkg, today);
              const archived = !!pkg.archivedAt;
              const fixed = view.lines.filter((l) => !l.isOptional);
              const optional = view.lines.filter((l) => l.isOptional);
              const hasOneTime = view.lines.some((l) => l.selected && l.billing === "ONE_TIME" && !l.directMedia);
              const hasMonthly = view.lines.some((l) => l.selected && l.billing === "MONTHLY" && !l.directMedia);
              return (
                <li key={pkg.id} className="grid grid-cols-[minmax(0,1fr)_1.625rem] items-start gap-x-2 border-b border-line">
                  <Link href={`/einstellungen/pakete/${pkg.id}`} className={`grid gap-x-6 gap-y-1.5 py-3 hover:bg-ink/[0.025] focus-visible:bg-ink/[0.025] ${ROW} ${archived ? "text-ink-mute" : ""}`}>
                    <div className="min-w-0">
                      <p className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
                        <span className={`font-semibold [overflow-wrap:anywhere] ${archived ? "" : "text-ink"}`}>{pkg.name}</span>
                        {archived && <State>Archiviert</State>}
                        {view.lines.length === 0 && <State tone="warn">Noch ohne Positionen</State>}
                        {view.unpriced > 0 && <State tone="warn">{view.unpriced === 1 ? "Eine Position ohne Preis" : `${view.unpriced} Positionen ohne Preis`}</State>}
                      </p>
                      {pkg.description && <p className="line-clamp-2 text-sm text-ink-soft [overflow-wrap:anywhere]">{pkg.description}</p>}
                      {fixed.length > 0 && <p className="mt-1 text-sm text-ink-mute [overflow-wrap:anywhere]">{names(fixed)}</p>}
                      {optional.length > 0 && <p className="text-sm text-ink-mute [overflow-wrap:anywhere]">Optional: {names(optional)}</p>}
                    </div>
                    <div className="flex items-baseline justify-between gap-3 lg:block lg:text-right">
                      <span className="text-sm text-ink-mute lg:hidden">Einmalig netto</span>
                      <span className="num font-medium text-ink">{hasOneTime ? formatMoney(view.totals.oneTime.netCents) : <span className="font-normal text-ink-faint">–</span>}</span>
                    </div>
                    <div className="lg:text-right">
                      <div className="flex items-baseline justify-between gap-3 lg:block">
                        <span className="text-sm text-ink-mute lg:hidden">Monatlich netto</span>
                        <span className="num font-medium text-ink">{hasMonthly ? formatMoney(view.totals.monthly.netCents) : <span className="font-normal text-ink-faint">–</span>}</span>
                      </div>
                      {view.totals.mediaDirectMonthlyCents > 0 && (
                        <p className="text-xs text-ink-mute">
                          zzgl. <span className="num">{formatMoney(view.totals.mediaDirectMonthlyCents)}</span> Werbebudget
                        </p>
                      )}
                    </div>
                  </Link>
                  <div className="pt-2.5">
                    <PackageMenu packageId={pkg.id} name={pkg.name} archived={archived} />
                  </div>
                </li>
              );
            })}
          </ul>
          <p className="mt-3 text-xs text-ink-mute">Summen der vorgewählten Positionen zum heutigen Listenpreis. Optionale Positionen und Werbebudget, das der Kunde direkt an die Plattform zahlt, sind nicht enthalten.</p>
          <Pagination page={page} pageSize={PAGE_SIZE} total={total} hrefFor={(n) => hrefWith("/einstellungen/pakete", params, { seite: n === 1 ? null : n })} />
        </>
      )}
    </div>
  );
}
