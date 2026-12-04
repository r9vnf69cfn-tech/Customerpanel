import "server-only";
import { companyScope, orderScope } from "@/lib/access";
import { redactText } from "@/lib/activity-view";
import { formatDay, toDay } from "@/lib/dates";
import { db } from "@/lib/db";
import { ORDER_STATUS } from "@/lib/labels";
import { formatMoney } from "@/lib/money";
import { hasPermission } from "@/lib/permissions";
import type { SessionUser } from "@/lib/session";
import type { Prisma } from "@/generated/prisma/client";

// Globale Suche.
//
// Jede Gruppe wird mit genau dem Zugriffsfilter abgefragt, der auch für die jeweilige Seite
// gilt: Aufträge über `orderScope`, Kunden über `companyScope`, Angebote nur mit Vertriebsrecht,
// Rechnungen nur mit Finanzrecht. Was jemand nicht öffnen darf, taucht auch nicht als Treffer auf.

export interface SearchHit {
  id: string;
  title: string;
  sub: string;
  href: string;
}

export interface SearchGroup {
  key: "kunden" | "kontakte" | "auftraege" | "angebote" | "rechnungen" | "dateien" | "entscheidungen";
  label: string;
  hits: SearchHit[];
  /** Es gibt mehr Treffer als angezeigt. */
  more: boolean;
}

const FINANCE_FILES = ["INVOICE_PDF", "EINVOICE", "RECEIPT", "EXPORT"];

export async function searchAll(user: SessionUser, rawQuery: string, limit = 5): Promise<SearchGroup[]> {
  const q = rawQuery.trim().slice(0, 80);
  if (q.length < 2 || user.role === "CLIENT") return [];
  const contains = { contains: q, mode: "insensitive" as const };
  const take = limit + 1;
  const companies = companyScope(user);
  const orders = orderScope(user);
  const sales = hasPermission(user, "sales.view");
  const finance = hasPermission(user, "finance.view");

  const fileAccess: Prisma.FileAssetWhereInput = {
    deletedAt: null,
    originalName: contains,
    // Angebots-PDF und Auftragsbestätigung nennen Preise: nur mit Vertriebs- oder Finanzrecht.
    category: { notIn: [...FINANCE_FILES, "AGENCY_LOGO", ...(sales || finance ? [] : ["QUOTE_PDF", "ORDER_CONFIRMATION"])] },
    OR: [{ order: { is: orders } }, { orderId: null, company: { is: companies } }],
  };

  const [companyRows, contactRows, orderRows, quoteRows, invoiceRows, fileRows, decisionRows] = await Promise.all([
    db.company.findMany({
      where: { AND: [companies, { OR: [{ name: contains }, { legalName: contains }, { number: contains }, { website: contains }] }] },
      orderBy: { name: "asc" },
      take,
      select: { id: true, name: true, number: true, industry: true, archivedAt: true },
    }),
    db.contact.findMany({
      where: { company: companies, OR: [{ firstName: contains }, { lastName: contains }, { email: contains }, ...(q.includes(" ") ? [{ AND: [{ firstName: { contains: q.split(/\s+/)[0], mode: "insensitive" as const } }, { lastName: { contains: q.split(/\s+/).slice(1).join(" "), mode: "insensitive" as const } }] }] : [])] },
      orderBy: [{ lastName: "asc" }, { firstName: "asc" }],
      take,
      select: { id: true, firstName: true, lastName: true, position: true, email: true, company: { select: { id: true, name: true } } },
    }),
    db.order.findMany({
      where: { AND: [orders, { OR: [{ number: contains }, { title: contains }, { promisedOutcome: contains }, { company: { name: contains } }] }] },
      orderBy: { number: "desc" },
      take,
      select: { id: true, number: true, title: true, status: true, company: { select: { name: true } } },
    }),
    sales
      ? db.quote.findMany({
          where: { company: companies, OR: [{ number: contains }, { title: contains }, { company: { name: contains } }] },
          orderBy: { number: "desc" },
          take,
          select: { id: true, number: true, title: true, company: { select: { name: true } } },
        })
      : Promise.resolve([]),
    finance
      ? db.invoice.findMany({
          where: { number: { not: null }, company: companies, OR: [{ number: contains }, { company: { name: contains } }, { title: contains }] },
          orderBy: { issueDate: "desc" },
          take,
          select: { id: true, number: true, grossCents: true, issueDate: true, company: { select: { name: true } } },
        })
      : Promise.resolve([]),
    db.fileAsset.findMany({
      where: fileAccess,
      orderBy: { createdAt: "desc" },
      take,
      select: { id: true, originalName: true, createdAt: true, orderId: true, order: { select: { number: true } }, company: { select: { id: true, name: true } } },
    }),
    db.activity.findMany({
      where: { type: "DECISION", AND: [{ OR: [{ title: contains }, { body: contains }] }, { OR: [{ order: { is: orders } }, { orderId: null, company: { is: companies } }] }] },
      orderBy: { occurredAt: "desc" },
      take,
      select: { id: true, title: true, occurredAt: true, orderId: true, order: { select: { number: true } }, company: { select: { id: true, name: true } } },
    }),
  ]);

  const group = <T,>(key: SearchGroup["key"], label: string, rows: T[], map: (row: T) => SearchHit): SearchGroup => ({ key, label, hits: rows.slice(0, limit).map(map), more: rows.length > limit });
  const groups: SearchGroup[] = [
    group("kunden", "Kunden", companyRows, (c) => ({ id: c.id, title: c.name, sub: [c.number, c.industry, c.archivedAt ? "archiviert" : null].filter(Boolean).join(" · "), href: `/kunden/${c.id}` })),
    group("kontakte", "Ansprechpartner", contactRows, (c) => ({ id: c.id, title: `${c.firstName} ${c.lastName}`, sub: [c.position, c.company.name].filter(Boolean).join(" · "), href: `/kunden/${c.company.id}/kontakte` })),
    group("auftraege", "Aufträge", orderRows, (o) => ({ id: o.id, title: o.title, sub: `${o.number} · ${o.company.name} · ${ORDER_STATUS[o.status].label}`, href: `/auftraege/${o.id}` })),
    group("angebote", "Angebote", quoteRows, (o) => ({ id: o.id, title: o.title, sub: `${o.number} · ${o.company.name}`, href: `/vertrieb/angebote/${o.id}` })),
    group("rechnungen", "Rechnungen", invoiceRows, (i) => ({ id: i.id, title: i.number ?? "Rechnung", sub: `${i.company.name} · ${formatDay(i.issueDate)} · ${formatMoney(i.grossCents)}`, href: `/finanzen/rechnungen/${i.id}` })),
    group("dateien", "Dateien", fileRows, (f) => ({ id: f.id, title: f.originalName, sub: [f.order?.number, f.company?.name, formatDay(toDay(f.createdAt))].filter(Boolean).join(" · "), href: f.orderId ? `/auftraege/${f.orderId}/dateien?datei=${f.id}` : f.company ? `/kunden/${f.company.id}` : `/api/dateien/${f.id}` })),
    group("entscheidungen", "Entscheidungen", decisionRows, (d) => ({ id: d.id, title: redactText(user, d.title), sub: [d.order?.number, d.company?.name, formatDay(toDay(d.occurredAt))].filter(Boolean).join(" · "), href: d.orderId ? `/auftraege/${d.orderId}/verlauf` : d.company ? `/kunden/${d.company.id}/verlauf` : "/heute" })),
  ];
  return groups.filter((g) => g.hits.length > 0);
}
