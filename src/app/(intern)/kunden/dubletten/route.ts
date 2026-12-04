import { NextResponse } from "next/server";
import { companyScope } from "@/lib/access";
import { db } from "@/lib/db";
import { hasPermission, isInternal } from "@/lib/permissions";
import { getSessionUser } from "@/lib/session";
import { findCompanyDuplicates } from "@/server/customers";

// Dublettenhinweis beim Anlegen eines Kunden: liefert ähnliche, für den Benutzer sichtbare Kunden.
// Nur lesend; aufgerufen aus dem Formular „Kunde anlegen“, während getippt wird.
export async function GET(request: Request) {
  const user = await getSessionUser();
  if (!user || !isInternal(user) || !hasPermission(user, "customers.manage")) return NextResponse.json({ hits: [] }, { status: 403 });
  const params = new URL(request.url).searchParams;
  const text = (key: string, max: number) => (params.get(key) ?? "").trim().slice(0, max);
  const hits = await findCompanyDuplicates({ name: text("name", 200), website: text("website", 300), email: text("email", 200) });
  if (hits.length === 0) return NextResponse.json({ hits: [] });
  // Auch der Hinweis folgt dem Zugriffsfilter: Kunden, die der Benutzer nicht sehen darf, werden nicht genannt.
  const visible = new Set((await db.company.findMany({ where: { id: { in: hits.map((h) => h.id) }, ...companyScope(user) }, select: { id: true } })).map((c) => c.id));
  return NextResponse.json({ hits: hits.filter((h) => visible.has(h.id)) }, { headers: { "Cache-Control": "no-store" } });
}
