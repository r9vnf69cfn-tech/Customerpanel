import Link from "next/link";
import type { ReactNode } from "react";
import { Icon } from "@/components/ui/icons";
import { HashTarget } from "@/components/portal/hash-target";
import { NavTabs, type TabItem } from "@/components/ui/nav-tabs";
import { db } from "@/lib/db";
import { getOrder, getOrderPoints } from "../../data";

/**
 * Kopf eines Auftrags im Kundenportal mit stabilen Adressen für Übersicht, Briefing und Material.
 * `getOrder` prüft bei jedem Aufruf, ob der Betrachter diesen Auftrag sehen darf.
 */
export default async function PortalOrderLayout({ children, params }: { children: ReactNode; params: Promise<{ id: string }> }) {
  const { id } = await params;
  const order = await getOrder(id);
  const [points, briefing, materialCount, accessCount, contractCount] = await Promise.all([
    getOrderPoints(order.id),
    db.briefing.findFirst({ where: { orderId: order.id, status: { not: "DRAFT" } }, select: { id: true } }),
    db.materialRequest.count({ where: { orderId: order.id } }),
    db.accessGrant.count({ where: { orderId: order.id, status: { not: "NOT_REQUESTED" } } }),
    db.contract.count({ where: { orderId: order.id, status: { not: "DRAFT" } } }),
  ]);
  const base = `/portal/auftraege/${order.id}`;
  const onBriefing = points.mine.filter((p) => p.href?.startsWith(`${base}/briefing`)).length;
  const onMaterial = points.mine.filter((p) => p.href?.startsWith(`${base}/material`)).length;
  const tabs: TabItem[] = [{ href: base, label: "Übersicht", exact: true }];
  if (briefing) tabs.push({ href: `${base}/briefing`, label: "Briefing", count: onBriefing, tone: "warn" });
  if (materialCount + accessCount > 0) tabs.push({ href: `${base}/material`, label: accessCount > 0 ? "Material und Zugänge" : "Material", count: onMaterial, tone: "warn" });
  if (contractCount > 0) tabs.push({ href: `${base}/betreuung`, label: "Betreuung" });
  // Rückmeldung zur Anfragequalität: nur bei Aufträgen mit betreuter Werbung.
  const adItems = await db.orderItem.count({ where: { orderId: order.id, domain: { in: ["GOOGLE_ADS", "META_ADS"] }, costKind: "FEE", status: { not: "CANCELLED" } } });
  if (adItems > 0) tabs.push({ href: `${base}/anfragen`, label: "Anfragen", count: await db.leadFeedback.count({ where: { quality: "OPEN", orderItem: { orderId: order.id, status: { not: "CANCELLED" } } } }), tone: "warn" });

  // Unterseiten einer Website, für die der Kunde Inhalte liefert (Reiter „Inhalte“).
  const sitePages = await db.sitePage.findMany({ where: { orderItem: { orderId: order.id, domain: "WEBSITE", status: { not: "CANCELLED" } }, acceptanceStatus: { not: "DROPPED" } }, select: { contentStatus: true } });
  if (sitePages.length > 0) tabs.push({ href: `${base}/inhalte`, label: "Inhalte", count: sitePages.filter((p) => p.contentStatus === "REQUESTED" || p.contentStatus === "PARTIAL" || p.contentStatus === "REVISION").length, tone: "warn" });

  return (
    <div>
      <Link href="/portal" className="-ml-1 inline-flex h-8 items-center gap-1.5 rounded-sm px-1 text-base text-ink-mute hover:text-ink">
        <Icon name="arrow-left" size={13} />
        Übersicht
      </Link>
      <header className="mb-1 mt-3">
        <p className="label">
          Auftrag <span className="num">{order.number}</span>
        </p>
        <h1 className="mt-1 text-2xl [overflow-wrap:anywhere] sm:text-3xl">{order.title}</h1>
      </header>
      {tabs.length > 1 && (
        <div className="mt-3">
          <NavTabs items={tabs} label="Bereiche des Auftrags" />
        </div>
      )}
      <div className="pt-7">{children}</div>
      <HashTarget />
    </div>
  );
}
