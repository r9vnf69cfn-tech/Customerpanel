import { companyScope, orderScope } from "@/lib/access";
import { db } from "@/lib/db";
import { hasPermission, isInternal } from "@/lib/permissions";
import { getSessionUser } from "@/lib/session";
import { openCents } from "@/server/billing";
import { EXPENSE_CATEGORIES } from "@/server/expenses";
import { ACTIVITY_TYPES, TIME_KIND_LABELS } from "@/server/time";

// Auswahllisten der Schnellerfassung – nur, was der Benutzer sehen und buchen darf.
export async function GET(request: Request) {
  const user = await getSessionUser();
  if (!user) return Response.json({ error: "Nicht angemeldet." }, { status: 401 });
  if (!isInternal(user)) return Response.json({ error: "Kein Zugriff." }, { status: 403 });
  const canAssign = hasPermission(user, "tasks.manage");
  const canBook = hasPermission(user, "finance.finalize");
  // Der Auftrag, in dem gerade gearbeitet wird, steht auch dann zur Wahl, wenn er schon abgeschlossen ist.
  const current = new URL(request.url).searchParams.get("auftrag")?.slice(0, 64) || null;
  const [orders, companies, people, invoices] = await Promise.all([
    db.order.findMany({
      where: { AND: [orderScope(user), { OR: [{ status: { in: ["PREPARING", "ACTIVE", "PAUSED"] } }, ...(current ? [{ id: current }] : [])] }] },
      orderBy: { number: "desc" },
      take: 250,
      select: { id: true, number: true, title: true, company: { select: { name: true } } },
    }),
    db.company.findMany({ where: { AND: [companyScope(user), { archivedAt: null }] }, orderBy: { name: "asc" }, take: 400, select: { id: true, name: true } }),
    canAssign ? db.user.findMany({ where: { active: true, role: { not: "CLIENT" } }, orderBy: { name: "asc" }, select: { id: true, name: true } }) : Promise.resolve([{ id: user.id, name: user.name }]),
    canBook
      ? db.invoice.findMany({
          where: { status: { in: ["ISSUED", "PARTIALLY_PAID"] }, type: { not: "CANCELLATION" } },
          orderBy: { dueDate: "asc" },
          take: 250,
          select: { id: true, number: true, grossCents: true, paidCents: true, creditedCents: true, status: true, type: true, company: { select: { name: true } } },
        })
      : Promise.resolve([]),
  ]);
  return Response.json(
    {
      orders: orders.map((o) => ({ id: o.id, label: `${o.number} · ${o.company.name} – ${o.title}` })),
      companies: companies.map((c) => ({ id: c.id, label: c.name })),
      people,
      invoices: invoices.map((i) => ({ id: i.id, label: `${i.number} · ${i.company.name}`, openCents: openCents(i) })).filter((i) => i.openCents > 0),
      timeKinds: (Object.keys(TIME_KIND_LABELS) as (keyof typeof TIME_KIND_LABELS)[]).map((value) => ({ value, label: TIME_KIND_LABELS[value] })),
      activityTypes: ACTIVITY_TYPES,
      expenseCategories: EXPENSE_CATEGORIES,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
