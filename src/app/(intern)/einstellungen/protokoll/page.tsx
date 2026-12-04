import type { Metadata } from "next";
import type { Prisma } from "@/generated/prisma/client";
import { FilterBar, FilterReset, FilterSearch, FilterSelect } from "@/components/ui/filter-bar";
import { EmptyState, PageHeader, Pagination } from "@/components/ui/page";
import { companyScope, orderScope } from "@/lib/access";
import { addDays, isoDay, parseDay, zonedInstant } from "@/lib/dates";
import { db } from "@/lib/db";
import { hrefWith, pageParam, param, type RawParams } from "@/lib/params";
import { hasPermission } from "@/lib/permissions";
import { requirePermission } from "@/lib/session";
import { getAgency } from "@/lib/settings";
import { areaFilter, AuditEntries, auditScope, AUDIT_AREAS, loadAuditContext, visibleAreas } from "./entries";

export const metadata: Metadata = { title: "Änderungsprotokoll" };

const PAGE_SIZE = 40;
const PATH = "/einstellungen/protokoll";

export default async function AuditPage({ searchParams }: { searchParams: Promise<RawParams> }) {
  const user = await requirePermission("settings.agency", "settings.users");
  const params = await searchParams;
  const agency = await getAgency();
  const q = param(params, "q");
  const areas = visibleAreas(user);
  const areaKey = [...areas.map((a) => a.key), "sonstiges"].find((key) => key === param(params, "bereich"));
  const person = param(params, "person");
  const from = parseDay(param(params, "von"));
  const until = parseDay(param(params, "bis"));
  const companyId = param(params, "kunde");
  const orderText = param(params, "auftrag");
  const page = pageParam(params);
  const seesCompanies = hasPermission(user, "customers.view");

  const [scope, people, companies, matchingOrders] = await Promise.all([
    auditScope(user),
    db.user.findMany({ where: { role: { not: "CLIENT" } }, orderBy: { name: "asc" }, select: { id: true, name: true, active: true } }),
    seesCompanies ? db.company.findMany({ where: companyScope(user), orderBy: { name: "asc" }, select: { id: true, name: true }, take: 500 }) : [],
    orderText
      ? db.order.findMany({
          where: { AND: [orderScope(user), { OR: [{ number: { contains: orderText, mode: "insensitive" } }, { title: { contains: orderText, mode: "insensitive" } }] }] },
          select: { id: true },
          take: 200,
        })
      : null,
  ]);

  const and: Prisma.AuditLogWhereInput[] = [scope];
  const area = areaFilter(areaKey);
  if (area) and.push(area);
  if (person === "system") and.push({ actorUserId: null, actorContactId: null });
  else if (person === "kunden") and.push({ actorContactId: { not: null } });
  else if (person && people.some((p) => p.id === person)) and.push({ actorUserId: person });
  if (from) and.push({ at: { gte: zonedInstant(from, "00:00", agency.timezone) } });
  if (until) and.push({ at: { lt: zonedInstant(addDays(until, 1), "00:00", agency.timezone) } });
  if (companyId) and.push({ companyId: companies.some((c) => c.id === companyId) ? companyId : "-" });
  if (matchingOrders) and.push({ orderId: { in: matchingOrders.map((o) => o.id) } });
  if (q) and.push({ summary: { contains: q, mode: "insensitive" } });
  const where: Prisma.AuditLogWhereInput = { AND: and };

  const [total, rows] = await Promise.all([
    db.auditLog.count({ where }),
    db.auditLog.findMany({ where, orderBy: [{ at: "desc" }, { id: "desc" }], skip: (page - 1) * PAGE_SIZE, take: PAGE_SIZE }),
  ]);
  const context = await loadAuditContext(user, rows);
  const filtered = !!(q || areaKey || person || from || until || companyId || orderText);
  const hiddenAreas = AUDIT_AREAS.filter((a) => !areas.includes(a));

  return (
    <div>
      <PageHeader title="Änderungsprotokoll" description="Wer hat wann was geändert – mit dem vorherigen Wert. Einträge entstehen automatisch und lassen sich weder bearbeiten noch löschen." />

      <FilterBar label="Protokoll filtern" className="mb-2">
        <FilterSearch placeholder="Text im Eintrag" defaultValue={q} />
        <FilterSelect name="bereich" label="Bereich" defaultValue={areaKey} allLabel="Alle Bereiche" options={[...areas.map((a) => ({ value: a.key, label: a.label })), { value: "sonstiges", label: "Sonstiges" }]} />
        <FilterSelect
          name="person"
          label="Person"
          defaultValue={person}
          allLabel="Alle Personen"
          options={[...people.map((p) => ({ value: p.id, label: p.active ? p.name : `${p.name} (deaktiviert)` })), { value: "kunden", label: "Kundenkontakte" }, { value: "system", label: "System und Automationen" }]}
        />
        <label className="flex items-center gap-1.5 text-sm text-ink-mute">
          von
          <input type="date" name="von" defaultValue={from ? isoDay(from) : ""} className="input input-sm w-auto" aria-label="Zeitraum von" />
        </label>
        <label className="flex items-center gap-1.5 text-sm text-ink-mute">
          bis
          <input type="date" name="bis" defaultValue={until ? isoDay(until) : ""} className="input input-sm w-auto" aria-label="Zeitraum bis" />
        </label>
        {seesCompanies && companies.length > 0 && (
          <FilterSelect name="kunde" label="Kunde" defaultValue={companyId} allLabel="Alle Kunden" options={companies.map((c) => ({ value: c.id, label: c.name }))} className="w-auto max-w-[12rem]" />
        )}
        <FilterSearch name="auftrag" placeholder="Auftragsnummer oder Titel" defaultValue={orderText} className="w-full sm:w-52" />
        <FilterReset href={PATH} active={filtered} />
      </FilterBar>
      <p className="mb-4 text-sm text-ink-mute">
        <span className="num">{total.toLocaleString("de-DE")}</span> {total === 1 ? "Eintrag" : "Einträge"}
        {hiddenAreas.length > 0 && <> · Ohne die Bereiche {hiddenAreas.map((a) => a.label).join(", ")} – dafür fehlt Ihrem Konto das Recht.</>}
      </p>

      {rows.length === 0 ? (
        filtered ? (
          <EmptyState icon="search" title="Kein Eintrag passt zu dieser Auswahl.">
            Ändern Sie Zeitraum, Bereich oder Person – oder setzen Sie die Filter zurück.
          </EmptyState>
        ) : (
          <EmptyState icon="history" title="Noch keine Änderungen protokolliert.">
            Sobald jemand Preise, Belege, Rollen oder Einstellungen ändert, steht es hier.
          </EmptyState>
        )
      ) : (
        <>
          <AuditEntries rows={rows} context={context} />
          <Pagination page={page} pageSize={PAGE_SIZE} total={total} hrefFor={(p) => hrefWith(PATH, params, { seite: p > 1 ? p : null })} />
        </>
      )}
    </div>
  );
}
