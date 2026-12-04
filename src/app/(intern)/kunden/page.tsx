import type { Metadata } from "next";
import Link from "next/link";
import { Dialog } from "@/components/ui/dialog";
import { FilterBar, FilterCheck, FilterReset, FilterSearch, FilterSelect } from "@/components/ui/filter-bar";
import { Icon } from "@/components/ui/icons";
import { EmptyState, PageHeader, Pagination, State } from "@/components/ui/page";
import { Avatar } from "@/components/ui/person";
import { SavedViews } from "@/components/ui/saved-views";
import { companyScope, orderScope } from "@/lib/access";
import { db } from "@/lib/db";
import { COMPANY_STATUS } from "@/lib/labels";
import { hrefWith, pageParam, param, queryString, type RawParams } from "@/lib/params";
import { hasPermission } from "@/lib/permissions";
import { requireStaff } from "@/lib/session";
import { openBlockers } from "@/server/blockers";
import type { Prisma } from "@/generated/prisma/client";
import { NewCompanyForm } from "./new-company";

export const metadata: Metadata = { title: "Kunden" };

const PAGE_SIZE = 25;
const OPEN = ["PREPARING", "ACTIVE", "PAUSED"] as const;

export default async function CustomersPage({ searchParams }: { searchParams: Promise<RawParams> }) {
  const user = await requireStaff();
  const params = await searchParams;
  const q = param(params, "q");
  const status = param(params, "status");
  const manager = param(params, "betreuung");
  const running = param(params, "laufend") === "1";
  const page = pageParam(params);

  const full = hasPermission(user, "customers.view");
  const canManage = full && hasPermission(user, "customers.manage");
  const canSales = full && hasPermission(user, "sales.view");
  const visibleOrders = orderScope(user);
  // Ohne „Kunden ansehen“ zählen nur Ansprechpartner der eigenen Aufträge.
  const contactScope: Prisma.ContactWhereInput = full ? {} : { orderContacts: { some: { order: visibleOrders } } };

  const words = (q ?? "").split(/\s+/).filter(Boolean).slice(0, 5);
  const where: Prisma.CompanyWhereInput = {
    AND: [
      companyScope(user),
      status === "alle" ? {} : status && status in COMPANY_STATUS ? { status: status as Prisma.CompanyWhereInput["status"] } : { archivedAt: null, status: { not: "ARCHIVED" } },
      manager === "ich" ? { accountManagerId: user.id } : manager === "niemand" ? { accountManagerId: null } : manager ? { accountManagerId: manager } : {},
      running ? { orders: { some: { AND: [{ status: { in: [...OPEN] } }, visibleOrders] } } } : {},
      ...words.map(
        (word): Prisma.CompanyWhereInput => ({
          OR: [
            { name: { contains: word, mode: "insensitive" } },
            { legalName: { contains: word, mode: "insensitive" } },
            { number: { contains: word, mode: "insensitive" } },
            { website: { contains: word, mode: "insensitive" } },
            {
              contacts: {
                some: {
                  AND: [contactScope, { OR: [{ firstName: { contains: word, mode: "insensitive" } }, { lastName: { contains: word, mode: "insensitive" } }, { email: { contains: word, mode: "insensitive" } }] }],
                },
              },
            },
          ],
        }),
      ),
    ],
  };

  const [total, companies, managers] = await Promise.all([
    db.company.count({ where }),
    db.company.findMany({
      where,
      orderBy: [{ name: "asc" }, { number: "asc" }],
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      select: {
        id: true,
        number: true,
        name: true,
        status: true,
        industry: true,
        accountManager: { select: { id: true, name: true } },
        locations: { where: { isMain: true }, take: 1, select: { city: true } },
        contacts: {
          where: { AND: [{ archivedAt: null }, contactScope] },
          orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }],
          select: { id: true, firstName: true, lastName: true, position: true },
        },
        orders: {
          where: { AND: [{ status: { in: [...OPEN] } }, visibleOrders] },
          orderBy: { createdAt: "desc" },
          select: { id: true, number: true, title: true },
        },
      },
    }),
    db.user.findMany({ where: { managedCompanies: { some: companyScope(user) } }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
  ]);
  const staff = canManage ? await db.user.findMany({ where: { active: true, role: { in: ["OWNER", "PROJECT_LEAD", "STAFF"] } }, select: { id: true, name: true }, orderBy: { name: "asc" } }) : [];

  // Für Kunden ohne laufenden Auftrag: das jüngste offene Angebot – nur mit Einblick in den Vertrieb.
  const idle = companies.filter((c) => c.orders.length === 0).map((c) => c.id);
  const quotes =
    canSales && idle.length
      ? await db.quote.findMany({ where: { companyId: { in: idle }, status: { in: ["DRAFT", "SENT"] } }, orderBy: { updatedAt: "desc" }, select: { companyId: true, number: true, status: true } })
      : [];

  const orderIds = companies.flatMap((c) => c.orders.map((o) => o.id));
  const blockers = orderIds.length ? await openBlockers(db, { orderIds }) : [];
  const waitingOf = (ids: string[]) => {
    const causes = [...new Map(blockers.filter((b) => ids.includes(b.orderId)).map((b) => [`${b.orderId}|${b.href}`, b])).values()];
    return { agency: causes.filter((b) => b.waitingOn === "AGENCY").length, client: causes.filter((b) => b.waitingOn === "CLIENT").length };
  };

  const current = queryString(params);
  const filtered = !!(q || status || manager || running);

  return (
    <div>
      <PageHeader
        title="Kunden"
        description="Firmen, ihre Ansprechpartner und was mit ihnen gerade läuft."
        actions={
          canManage && (
            <Dialog trigger={<><Icon name="plus" size={13} /> Kunde anlegen</>} triggerClassName="btn btn-primary" title="Kunde anlegen" description="Die Kundennummer wird vergeben. Alles Weitere lässt sich in der Akte ergänzen." wide>
              <NewCompanyForm staff={staff} currentUserId={user.id} />
            </Dialog>
          )
        }
      />
      <div className="mb-4 space-y-3">
        <SavedViews
          scope="kunden"
          basePath="/kunden"
          userId={user.id}
          currentQuery={current}
          presets={[
            { name: "Kunden und Interessenten", query: "" },
            { name: "Von mir betreut", query: "betreuung=ich" },
            { name: "Mit laufendem Auftrag", query: "laufend=1" },
            { name: "Archiviert", query: "status=ARCHIVED" },
            { name: "Alle", query: "status=alle" },
          ]}
        />
        <FilterBar label="Kunden filtern">
          <FilterSearch placeholder="Firma, Nummer oder Ansprechpartner" defaultValue={q} />
          <FilterSelect name="status" label="Zustand" defaultValue={status} allLabel="Nicht archiviert" options={[...Object.entries(COMPANY_STATUS).map(([value, s]) => ({ value, label: s.label })), { value: "alle", label: "Alle Zustände" }]} />
          <FilterSelect
            name="betreuung"
            label="Betreuung durch"
            defaultValue={manager}
            allLabel="Alle Betreuenden"
            options={[{ value: "ich", label: "Von mir betreut" }, ...managers.filter((m) => m.id !== user.id).map((m) => ({ value: m.id, label: m.name })), { value: "niemand", label: "Niemand zugeordnet" }]}
          />
          <FilterCheck name="laufend" label="mit laufendem Auftrag" defaultChecked={running} />
          <FilterReset href="/kunden" active={filtered} />
        </FilterBar>
      </div>

      {companies.length === 0 ? (
        <EmptyState icon="building" title={filtered ? "Kein Kunde passt zu dieser Auswahl." : "Noch kein Kunde angelegt."}>
          {filtered
            ? "Ändern Sie die Filter oder setzen Sie sie zurück."
            : canManage
              ? "Legen Sie den ersten Kunden über „Kunde anlegen“ an – Angebote und Aufträge hängen später an seiner Akte."
              : "Sie sehen hier die Kunden der Aufträge, denen Sie zugeordnet sind."}
        </EmptyState>
      ) : (
        <>
          <div className="hidden grid-cols-[minmax(0,5fr)_minmax(0,3fr)_minmax(0,4fr)_11rem_10rem] gap-x-5 border-b border-line-strong pb-1.5 lg:grid">
            <span className="label">Kunde</span>
            <span className="label">Ansprechpartner</span>
            <span className="label">Läuft gerade</span>
            <span className="label">Wer wartet</span>
            <span className="label">Betreuung durch</span>
          </div>
          <ul>
            {companies.map((company) => {
              const state = COMPANY_STATUS[company.status];
              const contact = company.contacts[0];
              const waiting = waitingOf(company.orders.map((o) => o.id));
              const quote = quotes.find((entry) => entry.companyId === company.id);
              return (
                <li key={company.id} className="border-b border-line">
                  <Link
                    href={`/kunden/${company.id}`}
                    className="grid gap-x-5 gap-y-1.5 py-3 hover:bg-ink/[0.025] focus-visible:bg-ink/[0.025] lg:grid-cols-[minmax(0,5fr)_minmax(0,3fr)_minmax(0,4fr)_11rem_10rem] lg:items-baseline"
                  >
                    <div className="min-w-0">
                      <p className="flex flex-wrap items-baseline gap-x-2.5">
                        <span className="label num flex-none">{company.number}</span>
                        {company.status !== "ACTIVE" && <State tone={state.tone}>{state.label}</State>}
                      </p>
                      <p className="mt-0.5 font-semibold text-ink [overflow-wrap:anywhere]">{company.name}</p>
                      {(company.industry || company.locations[0]?.city) && <p className="text-sm text-ink-mute [overflow-wrap:anywhere]">{[company.industry, company.locations[0]?.city].filter(Boolean).join(" · ")}</p>}
                    </div>
                    <div className="min-w-0 text-sm">
                      {contact ? (
                        <>
                          <p className="text-ink [overflow-wrap:anywhere]">
                            {contact.firstName} {contact.lastName}
                          </p>
                          <p className="text-ink-mute [overflow-wrap:anywhere]">
                            {[contact.position, company.contacts.length > 1 ? `+ ${company.contacts.length - 1} ${company.contacts.length === 2 ? "weiterer" : "weitere"}` : null].filter(Boolean).join(" · ")}
                          </p>
                        </>
                      ) : (
                        <p className="text-ink-mute">Kein Ansprechpartner</p>
                      )}
                    </div>
                    <div className="min-w-0 text-sm">
                      {company.orders.slice(0, 2).map((order) => (
                        <p key={order.id} className="text-ink [overflow-wrap:anywhere]">
                          <span className="num text-ink-mute">{order.number}</span> {order.title}
                        </p>
                      ))}
                      {company.orders.length > 2 && <p className="text-ink-mute">+ {company.orders.length - 2} weitere Aufträge</p>}
                      {company.orders.length === 0 &&
                        (quote ? (
                          <p className="text-ink-soft">
                            Angebot <span className="num">{quote.number}</span> {quote.status === "DRAFT" ? "im Entwurf" : "beim Kunden"}
                          </p>
                        ) : (
                          <p className="text-ink-mute">Kein laufender Auftrag</p>
                        ))}
                    </div>
                    <div className="flex flex-wrap gap-x-3 text-sm lg:block">
                      {waiting.agency > 0 && <State tone="info">Kunde wartet auf uns · {waiting.agency}</State>}
                      {waiting.client > 0 && <State tone="warn" className="lg:mt-0.5 lg:flex">Wir warten · {waiting.client}</State>}
                      {waiting.agency + waiting.client === 0 && <span className="hidden text-ink-mute lg:inline">{company.orders.length > 0 ? "niemand" : "–"}</span>}
                    </div>
                    <div className="min-w-0 text-sm">
                      {company.accountManager ? (
                        <span className="inline-flex min-w-0 items-center gap-1.5 text-ink-soft">
                          <Avatar name={company.accountManager.name} size={16} />
                          <span className="truncate">{company.accountManager.name}</span>
                        </span>
                      ) : (
                        <span className="text-ink-mute">
                          <span className="lg:hidden">Betreuung: </span>niemand
                        </span>
                      )}
                    </div>
                  </Link>
                </li>
              );
            })}
          </ul>
          <Pagination page={page} pageSize={PAGE_SIZE} total={total} hrefFor={(p) => hrefWith("/kunden", params, { seite: p === 1 ? null : p })} />
        </>
      )}
    </div>
  );
}
