import type { Metadata } from "next";
import Link from "next/link";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { FilterBar, FilterReset, FilterSelect } from "@/components/ui/filter-bar";
import { ActionForm, Field, SelectField, SubmitButton } from "@/components/ui/form";
import { EmptyState, PageHeader, Pagination, Section, State } from "@/components/ui/page";
import { companyScope, orderScope } from "@/lib/access";
import { formatDay, formatInstant, formatPeriod, isoDay, today as todayFn } from "@/lib/dates";
import { db } from "@/lib/db";
import { hrefWith, pageParam, param, type RawParams } from "@/lib/params";
import { requirePermission } from "@/lib/session";
import { UPDATE_KINDS } from "@/server/client-updates";
import type { Prisma } from "@/generated/prisma/client";
import { prepareUpdateAction } from "../actions";
import { ReportsNav } from "../nav";

export const metadata: Metadata = { title: "Wochen- und Monatsupdates" };

const PAGE_SIZE = 25;

/** Entwürfe und veröffentlichte Kundenupdates über alle Aufträge. */
export default async function UpdatesPage({ searchParams }: { searchParams: Promise<RawParams> }) {
  const user = await requirePermission("reports.clients");
  const params = await searchParams;
  const page = pageParam(params);
  const orderId = param(params, "auftrag");
  const scope: Prisma.ClientUpdateWhereInput = { order: { AND: [orderScope(user), { company: companyScope(user) }] }, ...(orderId ? { orderId } : {}) };
  const select = { id: true, kind: true, title: true, status: true, periodStart: true, periodEnd: true, updatedAt: true, publishedAt: true, order: { select: { id: true, number: true, company: { select: { name: true } } } } } as const;
  const [drafts, publishedTotal, published, orders] = await Promise.all([
    db.clientUpdate.findMany({ where: { ...scope, status: "DRAFT" }, orderBy: { updatedAt: "desc" }, take: 100, select }),
    db.clientUpdate.count({ where: { ...scope, status: "PUBLISHED" } }),
    db.clientUpdate.findMany({ where: { ...scope, status: "PUBLISHED" }, orderBy: { publishedAt: "desc" }, skip: (page - 1) * PAGE_SIZE, take: PAGE_SIZE, select }),
    db.order.findMany({ where: { AND: [orderScope(user), { status: { in: ["PREPARING", "ACTIVE", "PAUSED"] }, company: companyScope(user) }] }, orderBy: { number: "asc" }, select: { id: true, number: true, title: true, company: { select: { name: true } } } }),
  ]);
  const today = todayFn();

  const prepare = (
    <Dialog trigger="Update vorbereiten" triggerClassName="btn btn-primary" title="Update vorbereiten" description="Der Entwurf entsteht aus dem Stand des Auftrags: erledigt, in Arbeit, wartet auf den Kunden, nächste Termine. Sie bearbeiten ihn und veröffentlichen ihn selbst.">
      <ActionForm action={prepareUpdateAction} className="space-y-4">
        <SelectField label="Auftrag" name="orderId" required defaultValue={orderId ?? ""} data-autofocus>
          <option value="" disabled>
            Bitte wählen
          </option>
          {orders.map((o) => (
            <option key={o.id} value={o.id}>
              {o.number} · {o.company.name} – {o.title}
            </option>
          ))}
        </SelectField>
        <div className="grid grid-cols-2 gap-3">
          <SelectField label="Art" name="kind" required defaultValue="WEEKLY">
            <option value="WEEKLY">Wochenupdate</option>
            <option value="MONTHLY">Monatsupdate</option>
          </SelectField>
          <Field label="Stichtag" name="reference" type="date" defaultValue={isoDay(today)} hint="Die Woche bzw. der Monat dieses Tages." />
        </div>
        <DialogActions>
          <SubmitButton pendingLabel="Wird vorbereitet …">Entwurf vorbereiten</SubmitButton>
        </DialogActions>
      </ActionForm>
    </Dialog>
  );

  const row = (u: (typeof drafts)[number]) => (
    <li key={u.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-4 gap-y-0.5 border-b border-line py-2.5">
      <div className="min-w-0">
        <Link href={`/berichte/updates/${u.id}`} className="link font-medium [overflow-wrap:anywhere]">
          {u.title}
        </Link>
        <p className="text-sm text-ink-mute [overflow-wrap:anywhere]">
          {UPDATE_KINDS[u.kind as keyof typeof UPDATE_KINDS] ?? "Update"} · {u.order.company.name} · {u.order.number}
          {u.periodStart && u.periodEnd ? <> · <span className="num">{formatPeriod(u.periodStart, u.periodEnd)}</span></> : null}
        </p>
      </div>
      <span className="text-right text-sm text-ink-mute">
        {u.status === "PUBLISHED" ? <State tone="ok">Veröffentlicht <span className="num">{formatDay(u.publishedAt)}</span></State> : <>zuletzt bearbeitet <span className="num">{formatInstant(u.updatedAt)}</span></>}
      </span>
    </li>
  );

  return (
    <>
      <PageHeader title="Wochen- und Monatsupdates" description="Kurze Zwischenstände für den Kunden – aus den Projektdaten vorbereitet, von Ihnen bearbeitet und bewusst veröffentlicht." actions={orders.length > 0 ? prepare : null} />
      <ReportsNav />
      <FilterBar label="Updates filtern" className="mb-5">
        <FilterSelect name="auftrag" label="Auftrag" defaultValue={orderId} allLabel="Alle Aufträge" className="w-auto max-w-[20rem]" options={orders.map((o) => ({ value: o.id, label: `${o.number} · ${o.company.name}` }))} />
        <FilterReset href="/berichte/updates" active={!!orderId} />
      </FilterBar>

      <Section title="Entwürfe" description="Für den Kunden noch nicht sichtbar.">
        {drafts.length === 0 ? (
          <EmptyState icon="note" title="Kein offener Entwurf" action={orders.length > 0 ? prepare : undefined}>
            Bereiten Sie ein Wochen- oder Monatsupdate vor. Es entsteht aus dem tatsächlichen Stand des Auftrags und bleibt Entwurf, bis Sie es veröffentlichen.
          </EmptyState>
        ) : (
          <ul className="border-t border-line">{drafts.map(row)}</ul>
        )}
      </Section>

      <Section title="Veröffentlicht" className="mt-8">
        {published.length === 0 ? <p className="text-sm text-ink-mute">Noch kein Update veröffentlicht.</p> : <ul className="border-t border-line">{published.map(row)}</ul>}
        <Pagination page={page} pageSize={PAGE_SIZE} total={publishedTotal} hrefFor={(p) => hrefWith("/berichte/updates", params, { seite: p })} />
      </Section>
    </>
  );
}
