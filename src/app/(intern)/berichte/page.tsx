import type { Metadata } from "next";
import Link from "next/link";
import { forbidden, redirect } from "next/navigation";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { FilterBar, FilterReset, FilterSearch, FilterSelect } from "@/components/ui/filter-bar";
import { ActionForm, Field, SelectField, SubmitButton } from "@/components/ui/form";
import { EmptyState, PageHeader, Pagination, State } from "@/components/ui/page";
import { companyScope, orderScope } from "@/lib/access";
import { addMonths, endOfMonth, formatDay, formatPeriod, isoDay, startOfMonth, today as todayFn } from "@/lib/dates";
import { db } from "@/lib/db";
import { hrefWith, pageParam, param, type RawParams } from "@/lib/params";
import { can, requireStaff } from "@/lib/session";
import { REPORT_STATUS, reportScope } from "@/server/reports";
import type { Prisma } from "@/generated/prisma/client";
import { createReportAction } from "./actions";
import { ReportsNav } from "./nav";

export const metadata: Metadata = { title: "Kundenberichte" };

const PAGE_SIZE = 25;
const STATUS: Record<string, string> = { entwurf: "DRAFT", veroeffentlicht: "PUBLISHED" };

/** Kundenberichte je Kunde, Auftrag und Zeitraum – Entwürfe und veröffentlichte. */
export default async function ReportsPage({ searchParams }: { searchParams: Promise<RawParams> }) {
  const user = await requireStaff();
  if (!can(user, "reports.clients")) {
    if (can(user, "reports.agency")) redirect("/berichte/agentur");
    forbidden();
  }
  const params = await searchParams;
  const page = pageParam(params);
  const q = param(params, "q")?.trim();
  const status = STATUS[param(params, "zustand") ?? ""];
  const company = param(params, "kunde");
  const where: Prisma.ReportWhereInput = { AND: [reportScope(user), status ? { status } : {}, company ? { companyId: company } : {}, q ? { title: { contains: q, mode: "insensitive" } } : {}] };
  const today = todayFn();
  const lastMonth = addMonths(startOfMonth(today), -1);
  const [total, reports, companies, orders] = await Promise.all([
    db.report.count({ where }),
    db.report.findMany({
      where,
      orderBy: [{ periodStart: "desc" }, { title: "asc" }],
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      select: { id: true, title: true, status: true, periodStart: true, periodEnd: true, publishedAt: true, updatedAt: true, company: { select: { id: true, name: true } }, order: { select: { number: true } }, contractPeriod: { select: { id: true } } },
    }),
    db.company.findMany({ where: { AND: [companyScope(user), { reports: { some: reportScope(user) } }] }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
    db.order.findMany({ where: { AND: [orderScope(user), { status: { not: "CANCELLED" }, company: companyScope(user) }] }, orderBy: { number: "asc" }, select: { id: true, number: true, title: true, company: { select: { name: true } } } }),
  ]);
  const active = !!(q || status || company);

  const create = (
    <Dialog trigger="Bericht anlegen" triggerClassName="btn btn-primary" title="Bericht anlegen" description="Der Bericht entsteht als Entwurf. Der Kunde sieht ihn erst, wenn Sie ihn veröffentlichen.">
      <ActionForm action={createReportAction} className="space-y-4">
        <SelectField label="Auftrag" name="orderId" required defaultValue="" data-autofocus>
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
          <Field label="Zeitraum von" name="periodStart" type="date" required defaultValue={isoDay(lastMonth)} />
          <Field label="bis" name="periodEnd" type="date" required defaultValue={isoDay(endOfMonth(lastMonth))} />
        </div>
        <Field label="Titel" name="title" maxLength={200} hint="Leer lassen: Auftrag und Zeitraum bilden den Titel." />
        <DialogActions>
          <SubmitButton pendingLabel="Wird angelegt …">Entwurf anlegen</SubmitButton>
        </DialogActions>
      </ActionForm>
    </Dialog>
  );

  return (
    <>
      <PageHeader title="Kundenberichte" description="Je Kunde und Zeitraum ein Bericht: Ziel, Kennzahlen mit Quelle und Datenstand, geleistete Arbeit, nächste Schritte. Für jeden Betreuungsmonat liegt der Entwurf bereits bereit." actions={orders.length > 0 ? create : null} />
      <ReportsNav />
      <FilterBar label="Berichte filtern" className="mb-4">
        <FilterSearch placeholder="Titel suchen" defaultValue={q} />
        <FilterSelect name="zustand" label="Zustand" defaultValue={param(params, "zustand")} allLabel="Alle Zustände" options={[{ value: "entwurf", label: "Entwurf" }, { value: "veroeffentlicht", label: "Veröffentlicht" }]} />
        <FilterSelect name="kunde" label="Kunde" defaultValue={company} allLabel="Alle Kunden" options={companies.map((c) => ({ value: c.id, label: c.name }))} />
        <FilterReset href="/berichte" active={active} />
      </FilterBar>

      {reports.length === 0 ? (
        <EmptyState icon="chart" title={active ? "Kein Bericht passt zu diesen Filtern" : "Noch kein Bericht"} action={active ? <Link href="/berichte" className="btn btn-secondary btn-sm">Filter zurücksetzen</Link> : orders.length > 0 ? create : undefined}>
          {active ? "Ändern Sie die Auswahl oder setzen Sie die Filter zurück." : "Legen Sie den ersten Bericht für einen Auftrag und einen Zeitraum an. Er bleibt Entwurf, bis Sie ihn veröffentlichen."}
        </EmptyState>
      ) : (
        <ul className="border-t border-line">
          {reports.map((r) => (
            <li key={r.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-4 gap-y-0.5 border-b border-line py-2.5 sm:grid-cols-[minmax(0,1fr)_13rem_9rem]">
              <div className="min-w-0">
                <Link href={`/berichte/${r.id}`} className="link font-medium [overflow-wrap:anywhere]">
                  {r.title}
                </Link>
                <p className="text-sm text-ink-mute [overflow-wrap:anywhere]">
                  {r.company.name}
                  {r.order ? ` · ${r.order.number}` : ""}
                  {r.contractPeriod ? " · Betreuungsmonat" : ""}
                </p>
              </div>
              <span className="num col-start-1 text-sm text-ink-soft sm:col-start-2">{formatPeriod(r.periodStart, r.periodEnd)}</span>
              <span className="col-start-2 row-start-1 text-right sm:col-start-3 sm:text-left">
                <State tone={r.status === "PUBLISHED" ? "ok" : "open"}>{REPORT_STATUS[r.status] ?? r.status}</State>
                {r.publishedAt && <span className="num block text-xs text-ink-mute">{formatDay(r.publishedAt)}</span>}
              </span>
            </li>
          ))}
        </ul>
      )}
      <Pagination page={page} pageSize={PAGE_SIZE} total={total} hrefFor={(p) => hrefWith("/berichte", params, { seite: p })} />
    </>
  );
}
