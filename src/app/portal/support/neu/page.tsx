import type { Metadata } from "next";
import Link from "next/link";
import { Icon } from "@/components/ui/icons";
import { portalOrderScope } from "@/lib/access";
import { db } from "@/lib/db";
import { getAgency } from "@/lib/settings";
import { portalSiteScope } from "@/server/support";
import { getViewer } from "../../data";
import { ReportForm } from "./report-form";

export const metadata: Metadata = { title: "Anliegen melden" };

/** Ein Anliegen melden – auf dem Smartphone in einer Spalte, mit Adresse und Bildschirmfoto. */
export default async function PortalReportPage() {
  const viewer = await getViewer();
  const [sites, orders, agency] = await Promise.all([
    db.managedSite.findMany({ where: portalSiteScope(viewer), select: { id: true, name: true }, orderBy: { name: "asc" } }),
    db.order.findMany({ where: { AND: [portalOrderScope(viewer), { items: { some: { domain: { in: ["WEBSITE", "CARE"] }, status: { not: "CANCELLED" } } } }] }, select: { id: true, number: true, title: true }, orderBy: { number: "desc" } }),
    getAgency(),
  ]);
  return (
    <div className="max-w-2xl">
      <Link href="/portal/support" className="-ml-1 inline-flex h-8 items-center gap-1.5 rounded-sm px-1 text-base text-ink-mute hover:text-ink">
        <Icon name="arrow-left" size={13} />
        Support
      </Link>
      <h1 className="mt-3 text-2xl sm:text-3xl">Anliegen melden</h1>
      <p className="mt-2 text-ink-soft">
        Je genauer die Beschreibung, desto schneller können wir helfen.{agency.phone ? ` Wenn es eilt, erreichen Sie uns auch unter ${agency.phone}.` : ""}
      </p>
      {viewer.preview ? (
        <p className="mt-6 text-ink-mute">In der Vorschau lässt sich kein Anliegen melden.</p>
      ) : (
        <ReportForm sites={sites} orders={orders.map((o) => ({ id: o.id, label: `${o.number} ${o.title}` }))} />
      )}
    </div>
  );
}
