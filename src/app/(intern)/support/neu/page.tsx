import type { Metadata } from "next";
import Link from "next/link";
import { Icon } from "@/components/ui/icons";
import { PageHeader } from "@/components/ui/page";
import { companyScope, orderScope } from "@/lib/access";
import { db } from "@/lib/db";
import { param, type RawParams } from "@/lib/params";
import { requirePermission } from "@/lib/session";
import { siteScope } from "@/server/support";
import { NewTicketForm } from "./ticket-form";

export const metadata: Metadata = { title: "Ticket anlegen" };

/** Ticket für einen Kunden anlegen – mit Adresse, Bildschirmfoto, Priorität und Zuständigkeit. */
export default async function NewTicketPage({ searchParams }: { searchParams: Promise<RawParams> }) {
  const user = await requirePermission("support.manage");
  const params = await searchParams;
  const [companies, orders, sites, contacts, staff] = await Promise.all([
    db.company.findMany({ where: companyScope(user), select: { id: true, name: true }, orderBy: { name: "asc" }, take: 500 }),
    db.order.findMany({ where: { AND: [orderScope(user), { status: { in: ["PREPARING", "ACTIVE", "PAUSED", "COMPLETED"] } }] }, select: { id: true, number: true, title: true, companyId: true }, orderBy: { number: "desc" }, take: 1000 }),
    db.managedSite.findMany({ where: siteScope(user), select: { id: true, name: true, companyId: true }, orderBy: { name: "asc" } }),
    db.contact.findMany({ where: { archivedAt: null, company: { is: companyScope(user) } }, select: { id: true, firstName: true, lastName: true, companyId: true }, orderBy: { lastName: "asc" }, take: 2000 }),
    db.user.findMany({ where: { active: true, role: { not: "CLIENT" } }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
  ]);
  const wanted = param(params, "kunde");
  return (
    <div className="max-w-2xl">
      <Link href="/support" className="mb-4 inline-flex items-center gap-1.5 text-sm text-ink-mute hover:text-ink">
        <Icon name="arrow-left" size={12} /> Support
      </Link>
      <PageHeader title="Ticket anlegen" description="Für ein Anliegen, das Sie am Telefon oder per E-Mail erreicht hat. Kunden melden Anliegen sonst selbst im Portal." />
      {companies.length === 0 ? (
        <p className="text-ink-mute">Es gibt noch keinen Kunden, für den Sie ein Ticket anlegen können.</p>
      ) : (
        <NewTicketForm
          companies={companies}
          orders={orders.map((o) => ({ id: o.id, label: `${o.number} ${o.title}`, companyId: o.companyId }))}
          sites={sites.map((s) => ({ id: s.id, label: s.name, companyId: s.companyId }))}
          contacts={contacts.map((c) => ({ id: c.id, label: `${c.firstName} ${c.lastName}`, companyId: c.companyId }))}
          staff={staff}
          defaultCompanyId={companies.some((c) => c.id === wanted) ? wanted! : ""}
          me={user.id}
        />
      )}
    </div>
  );
}
