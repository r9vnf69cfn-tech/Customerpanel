import type { Metadata } from "next";
import { FilterBar, FilterCheck, FilterReset, FilterSelect } from "@/components/ui/filter-bar";
import { EmptyState, Pagination, Section } from "@/components/ui/page";
import { ActivityFeed, type FeedItem } from "@/components/ui/timeline";
import { db } from "@/lib/db";
import { ACTIVITY_TYPE } from "@/lib/labels";
import { hrefWith, pageParam, param, type RawParams } from "@/lib/params";
import type { Prisma } from "@/generated/prisma/client";
import { activityWhere, forViewer, loadCompanyFile } from "../data";

export const metadata: Metadata = { title: "Verlauf" };

const PAGE_SIZE = 40;

export default async function CompanyHistoryPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<RawParams> }) {
  const { id } = await params;
  const query = await searchParams;
  const { company, perms, orders } = await loadCompanyFile(id);
  const base = `/kunden/${company.id}/verlauf`;
  const type = param(query, "art");
  const scope = param(query, "auftrag");
  const clientOnly = param(query, "portal") === "1";
  const page = pageParam(query);
  const orderById = new Map(orders.map((o) => [o.id, o]));

  const where: Prisma.ActivityWhereInput = {
    AND: [
      await activityWhere(id),
      type && type in ACTIVITY_TYPE ? { type: type as Prisma.ActivityWhereInput["type"] } : {},
      scope === "kunde" ? { orderId: null } : scope && orderById.has(scope) ? { orderId: scope } : {},
      clientOnly ? { visibility: "CLIENT" } : {},
    ],
  };
  const [total, activities] = await Promise.all([
    db.activity.count({ where }),
    db.activity.findMany({ where, orderBy: [{ occurredAt: "desc" }, { id: "desc" }], skip: (page - 1) * PAGE_SIZE, take: PAGE_SIZE }),
  ]);
  const feed: FeedItem[] = (await forViewer(id, activities)).map((a) => {
    const order = a.orderId ? orderById.get(a.orderId) : undefined;
    return { ...a, context: order && scope !== order.id ? { label: order.number, href: `/auftraege/${order.id}/verlauf` } : null };
  });
  const filtered = !!(type || scope || clientOnly);

  return (
    <Section title="Verlauf" description={orders.length > 1 ? "Alles, was mit diesem Kunden geschehen ist – über alle Aufträge hinweg." : "Alles, was mit diesem Kunden geschehen ist."}>
      <FilterBar label="Verlauf filtern" className="mb-5">
        <FilterSelect name="art" label="Art" defaultValue={type} allLabel="Alle Arten" options={Object.entries(ACTIVITY_TYPE).map(([value, label]) => ({ value, label }))} />
        {orders.length > 0 && (
          <FilterSelect
            name="auftrag"
            label="Auftrag"
            defaultValue={scope}
            allLabel={perms.full ? "Kunde und alle Aufträge" : "Alle Aufträge"}
            options={[...(perms.full ? [{ value: "kunde", label: "Nur am Kunden festgehalten" }] : []), ...orders.map((o) => ({ value: o.id, label: `${o.number} ${o.title}`.slice(0, 60) }))]}
            className="w-auto max-w-[17rem]"
          />
        )}
        <FilterCheck name="portal" label="nur im Kundenportal Sichtbares" defaultChecked={clientOnly} />
        <FilterReset href={base} active={filtered} />
      </FilterBar>
      {activities.length === 0 && filtered ? (
        <EmptyState icon="history" title="Kein Eintrag passt zu dieser Auswahl.">
          Ändern Sie die Filter oder setzen Sie sie zurück.
        </EmptyState>
      ) : (
        <>
          <ActivityFeed items={feed} empty="Zu diesem Kunden ist noch nichts festgehalten. Einträge entstehen aus der Arbeit an Angeboten und Aufträgen – oder über „Festhalten“ in der Übersicht." />
          <Pagination page={page} pageSize={PAGE_SIZE} total={total} hrefFor={(p) => hrefWith(base, query, { seite: p === 1 ? null : p })} />
        </>
      )}
    </Section>
  );
}
