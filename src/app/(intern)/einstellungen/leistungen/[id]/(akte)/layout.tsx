import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { Icon } from "@/components/ui/icons";
import { NavTabs, type TabItem } from "@/components/ui/nav-tabs";
import { State } from "@/components/ui/page";
import { formatDay } from "@/lib/dates";
import { COST_KIND, DOMAIN } from "@/lib/labels";
import { formatMoney } from "@/lib/money";
import { loadService } from "../../data";
import { ServiceMenu } from "../../service-menu";
import { billingLabel } from "../../shared";

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> {
  const { id } = await params;
  const { service } = await loadService(id);
  return { title: `${service.name} – Leistungskatalog` };
}

/** Rahmen der Leistungsakte: Was wird angeboten, was kostet es heute, was ist geplant. */
export default async function ServiceFileLayout({ children, params }: { children: ReactNode; params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { service, current, upcoming } = await loadService(id);
  const base = `/einstellungen/leistungen/${service.id}`;
  const archived = !!service.archivedAt;
  const next = upcoming[0] ?? null;
  const hasTerms = service.billing === "ONE_TIME" || service.costKind === "FEE";

  const tabs: TabItem[] = [
    { href: base, label: "Preise", exact: true },
    { href: `${base}/leistung`, label: "Leistung" },
    ...(hasTerms ? [{ href: `${base}/bedingungen`, label: service.billing === "ONE_TIME" ? "Zahlungsplan" : "Vertragsbedingungen" }] : []),
    { href: `${base}/protokoll`, label: "Protokoll" },
  ];

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <Link href="/einstellungen/leistungen" className="inline-flex items-center gap-1.5 text-sm text-ink-mute hover:text-ink">
          <Icon name="arrow-left" size={12} /> Leistungskatalog
        </Link>
        <ServiceMenu serviceId={service.id} name={service.name} archived={archived} variant="file" />
      </div>

      <header className="grid gap-x-10 gap-y-5 md:grid-cols-[minmax(0,1fr)_auto]">
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="label">{DOMAIN[service.domain]}</span>
            <span className="label">{billingLabel(service.pricingModel, service.billing)}</span>
            {service.costKind !== "FEE" && <span className="label">{COST_KIND[service.costKind]}</span>}
            {archived && <State>Archiviert seit {formatDay(service.archivedAt)}</State>}
          </p>
          <h1 className="mt-1.5 text-2xl [overflow-wrap:anywhere]">{service.name}</h1>
          {service.variantGroup && service.variantLabel && (
            <p className="mt-0.5 text-md text-ink-soft [overflow-wrap:anywhere]">
              Variante „{service.variantLabel}“ in der Gruppe „{service.variantGroup}“
            </p>
          )}
          {service.description && <p className="mt-2 line-clamp-3 max-w-3xl text-base text-ink-soft [overflow-wrap:anywhere]">{service.description}</p>}
        </div>

        <div className="min-w-0 md:border-l md:border-line md:pl-8">
          <p className="label">Listenpreis heute</p>
          {current ? (
            <>
              <p className="num mt-0.5 text-3xl font-semibold text-ink">{formatMoney(current.unitPriceCents)}</p>
              <p className="text-sm text-ink-mute">
                netto je {service.unit} · <span className="num">seit {formatDay(current.validFrom)}</span>
              </p>
            </>
          ) : (
            <p className="mt-1">
              <State tone="warn">Heute gilt kein Preis</State>
            </p>
          )}
          {next && (
            <p className="mt-1.5 text-sm text-ink-soft">
              <span className="num">ab {formatDay(next.validFrom)}:</span> <span className="num font-medium text-ink">{formatMoney(next.unitPriceCents)}</span>
            </p>
          )}
          {!archived && (
            <Link href={`${base}/preis`} className="btn btn-primary mt-3">
              Preis ändern
            </Link>
          )}
        </div>
      </header>

      {archived && (
        <div className="notice mt-5">
          <Icon name="archive" className="mt-0.5 flex-none" />
          <p className="min-w-0">
            Diese Leistung ist archiviert. Sie lässt sich nicht mehr in neue Angebote einfügen; bestehende Angebote, Aufträge und Belege bleiben lesbar. Über „Weitere Aktionen“ stellen Sie sie wieder her.
          </p>
        </div>
      )}

      <div className="mt-5">
        <NavTabs items={tabs} label="Bereiche der Leistung" />
      </div>
      <div className="pt-6">{children}</div>
    </div>
  );
}
