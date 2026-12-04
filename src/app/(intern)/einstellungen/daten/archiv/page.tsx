import Link from "next/link";
import { ActionButton } from "@/components/ui/form";
import { Section } from "@/components/ui/page";
import { companyScope, orderScope } from "@/lib/access";
import { formatDay } from "@/lib/dates";
import { db } from "@/lib/db";
import { labelOf, ORDER_STATUS } from "@/lib/labels";
import { requirePermission } from "@/lib/session";
import { archiveCompanyAction, archiveOrderAction, restoreCompanyAction, restoreOrderAction } from "../actions";

const LIMIT = 50;
const ROW = "sm:grid-cols-[7.5rem_minmax(0,1fr)_10rem_auto]";

export default async function ArchivePage() {
  const user = await requirePermission("data.export", "settings.agency");
  const [readyOrders, archivedOrders, readyCompanies, archivedCompanies] = await Promise.all([
    db.order.findMany({ where: { AND: [orderScope(user), { archivedAt: null, status: { in: ["COMPLETED", "CANCELLED"] } }] }, orderBy: { updatedAt: "asc" }, take: LIMIT, select: { id: true, number: true, title: true, status: true, completedAt: true, updatedAt: true, company: { select: { name: true } } } }),
    db.order.findMany({ where: { AND: [orderScope(user), { archivedAt: { not: null } }] }, orderBy: { archivedAt: "desc" }, take: LIMIT, select: { id: true, number: true, title: true, status: true, archivedAt: true, company: { select: { name: true } } } }),
    // Kunden ohne laufenden Auftrag und ohne laufenden Vertrag, die schon einmal Kunde waren.
    db.company.findMany({
      where: { AND: [companyScope(user), { archivedAt: null, orders: { some: {}, none: { status: { in: ["PREPARING", "ACTIVE", "PAUSED"] } } } }] },
      orderBy: { name: "asc" },
      take: LIMIT,
      select: { id: true, number: true, name: true, offboardingAt: true, _count: { select: { orders: true } } },
    }),
    db.company.findMany({ where: { AND: [companyScope(user), { archivedAt: { not: null } }] }, orderBy: { archivedAt: "desc" }, take: LIMIT, select: { id: true, number: true, name: true, archivedAt: true, deleteAfter: true } }),
  ]);

  return (
    <div className="grid gap-10">
      <p className="max-w-3xl text-sm text-ink-soft">
        Archivieren blendet aus den Arbeitslisten aus und löscht nichts. Akte, Dateien und Belege bleiben über Suche und direkte Adresse erreichbar und lassen sich jederzeit zurückholen.
      </p>

      <Section title="Aufträge" description="Abgeschlossene und stornierte Aufträge lassen sich archivieren.">
        {readyOrders.length === 0 && archivedOrders.length === 0 ? (
          <p className="border-t border-line py-4 text-sm text-ink-mute">Es gibt keinen abgeschlossenen oder stornierten Auftrag. Laufende Aufträge schließen Sie in der Auftragsakte ab.</p>
        ) : (
          <ul className="border-t border-line-strong">
            {readyOrders.map((order) => (
              <li key={order.id} className={`grid items-baseline gap-x-5 gap-y-1 border-b border-line py-2.5 ${ROW}`}>
                <Link href={`/auftraege/${order.id}`} className="num text-sm text-ink-mute hover:text-cobalt">
                  {order.number}
                </Link>
                <div className="min-w-0">
                  <p className="font-semibold text-ink [overflow-wrap:anywhere]">{order.title}</p>
                  <p className="text-sm text-ink-mute [overflow-wrap:anywhere]">{order.company.name}</p>
                </div>
                <span className="text-sm text-ink-mute">
                  {labelOf(ORDER_STATUS, order.status)} <span className="num">{formatDay(order.completedAt ?? order.updatedAt)}</span>
                </span>
                <div className="sm:text-right">
                  <ActionButton action={archiveOrderAction} fields={{ orderId: order.id }} className="btn btn-secondary btn-sm" ariaLabel={`${order.number} archivieren`}>
                    Archivieren
                  </ActionButton>
                </div>
              </li>
            ))}
            {archivedOrders.map((order) => (
              <li key={order.id} className={`grid items-baseline gap-x-5 gap-y-1 border-b border-line py-2.5 ${ROW}`}>
                <Link href={`/auftraege/${order.id}`} className="num text-sm text-ink-mute hover:text-cobalt">
                  {order.number}
                </Link>
                <div className="min-w-0">
                  <p className="text-ink-soft [overflow-wrap:anywhere]">{order.title}</p>
                  <p className="text-sm text-ink-mute [overflow-wrap:anywhere]">{order.company.name}</p>
                </div>
                <span className="text-sm text-ink-mute">
                  archiviert <span className="num">{formatDay(order.archivedAt)}</span>
                </span>
                <div className="sm:text-right">
                  <ActionButton action={restoreOrderAction} fields={{ orderId: order.id }} className="btn btn-quiet btn-sm" ariaLabel={`${order.number} zurückholen`}>
                    Zurückholen
                  </ActionButton>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section title="Kunden" description="Ein Kunde lässt sich archivieren, sobald kein Auftrag mehr läuft. Für das geordnete Ende einer Zusammenarbeit gibt es das Offboarding.">
        {readyCompanies.length === 0 && archivedCompanies.length === 0 ? (
          <p className="border-t border-line py-4 text-sm text-ink-mute">Alle Kunden haben laufende Aufträge oder noch keinen Auftrag – hier gibt es nichts zu archivieren.</p>
        ) : (
          <ul className="border-t border-line-strong">
            {readyCompanies.map((company) => (
              <li key={company.id} className={`grid items-baseline gap-x-5 gap-y-1 border-b border-line py-2.5 ${ROW}`}>
                <span className="num text-sm text-ink-mute">{company.number}</span>
                <div className="min-w-0">
                  <Link href={`/kunden/${company.id}`} className="font-semibold text-ink hover:text-cobalt [overflow-wrap:anywhere]">
                    {company.name}
                  </Link>
                  <p className="text-sm text-ink-mute">
                    kein laufender Auftrag · <span className="num">{company._count.orders}</span> {company._count.orders === 1 ? "Auftrag" : "Aufträge"} insgesamt
                  </p>
                </div>
                <span className="text-sm text-ink-mute">{company.offboardingAt ? "Offboarding läuft" : ""}</span>
                <div className="sm:text-right">
                  <ActionButton action={archiveCompanyAction} fields={{ companyId: company.id }} className="btn btn-secondary btn-sm" ariaLabel={`${company.name} archivieren`}>
                    Archivieren
                  </ActionButton>
                </div>
              </li>
            ))}
            {archivedCompanies.map((company) => (
              <li key={company.id} className={`grid items-baseline gap-x-5 gap-y-1 border-b border-line py-2.5 ${ROW}`}>
                <span className="num text-sm text-ink-mute">{company.number}</span>
                <div className="min-w-0">
                  <Link href={`/kunden/${company.id}`} className="text-ink-soft hover:text-cobalt [overflow-wrap:anywhere]">
                    {company.name}
                  </Link>
                  {company.deleteAfter && (
                    <p className="text-sm text-ink-mute">
                      Aufbewahrung bis <span className="num">{formatDay(new Date(company.deleteAfter.getTime() - 86400000))}</span>
                    </p>
                  )}
                </div>
                <span className="text-sm text-ink-mute">
                  archiviert <span className="num">{formatDay(company.archivedAt)}</span>
                </span>
                <div className="sm:text-right">
                  <ActionButton action={restoreCompanyAction} fields={{ companyId: company.id }} className="btn btn-quiet btn-sm" ariaLabel={`${company.name} zurückholen`}>
                    Zurückholen
                  </ActionButton>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Section>
    </div>
  );
}
