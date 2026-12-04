import Link from "next/link";
import { Icon } from "@/components/ui/icons";
import { State } from "@/components/ui/page";
import { relativeDay, toDay } from "@/lib/dates";
import { plural } from "@/lib/format";
import { loadOrderFile } from "../data";
import { AccessSection } from "./access-list";
import { AnchorFocus } from "./anchor-focus";
import type { AskOptions } from "./ask-dialog";
import { BriefingSection } from "./briefing";
import { loadMaterialPage } from "./data";
import { MaterialSection, type ContactOption } from "./material-list";
import { QuerySection } from "./queries";

/**
 * Reiter „Material“: alles, was wir vom Kunden brauchen, bevor und während wir arbeiten –
 * Material, Zugänge, Briefing und Rückfragen – und was davon welche Leistung aufhält.
 */
export default async function OrderMaterialPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { order, perms, today } = await loadOrderFile(id);
  const data = await loadMaterialPage(order.id, order.company.id);
  const base = `/auftraege/${order.id}`;
  const canEdit = perms.manage || perms.tasks;

  const contacts: ContactOption[] = order.contacts
    .filter((c) => !c.contact.archivedAt)
    .map((c) => ({
      id: c.contact.id,
      name: `${c.contact.firstName} ${c.contact.lastName}`,
      role: c.roleLabel ?? c.contact.position ?? null,
      portal: c.portalAccess && !!c.contact.email,
      material: c.canProvideMaterial,
    }));
  const team = [...new Map([...(order.leadUser ? [order.leadUser] : []), ...order.members.filter((m) => m.user.active).map((m) => m.user)].map((u) => [u.id, { id: u.id, name: u.name }])).values()];
  const ask: AskOptions = {
    orderId: order.id,
    contacts,
    team,
    materials: data.materials.filter((m) => m.status !== "NOT_AVAILABLE").map((m) => ({ id: m.id, title: m.title })),
    tasks: data.tasks,
    items: order.items.filter((i) => i.costKind === "FEE" && i.status !== "CANCELLED").map((i) => ({ id: i.id, title: i.title })),
    testMode: data.agency.testMode,
  };

  // Verweise auf diese Seite bleiben Sprünge innerhalb der Seite, damit das Ziel hervorgehoben wird.
  const local = (href: string) => (href.startsWith(`${base}/material#`) ? href.slice(href.indexOf("#")) : href);
  const waitingItems = data.readiness.filter((r) => !r.ready);
  const jump = [
    { href: "#material", label: "Material", count: data.materials.filter((m) => m.status !== "CHECKED" && m.status !== "NOT_AVAILABLE").length },
    { href: "#zugaenge", label: "Zugänge", count: data.grants.filter((g) => g.status !== "ACTIVE" && g.status !== "REVOKED" && (g.required || g.status !== "NOT_REQUESTED")).length },
    { href: "#briefing", label: "Briefing", count: data.briefings.filter((b) => b.briefing.status !== "REVIEWED").length },
    { href: "#rueckfragen", label: "Rückfragen", count: data.queries.filter((q) => q.status !== "CLOSED").length },
  ];

  return (
    <div className="grid gap-x-10 gap-y-8 xl:grid-cols-[minmax(0,1fr)_19rem]">
      <aside className="xl:order-2 xl:sticky xl:top-28 xl:self-start" aria-label="Startbereitschaft">
        <h2 className="label border-b border-line-strong pb-1.5">Startbereitschaft je Leistung</h2>
        {data.readiness.length === 0 ? (
          <p className="py-3 text-sm text-ink-mute">Dieser Auftrag hat keine Leistung, an der gearbeitet wird.</p>
        ) : (
          <ul>
            {data.readiness.map((r) => (
              <li key={r.orderItemId} className="border-b border-line py-2.5">
                <p className="flex items-baseline justify-between gap-3">
                  <span className="min-w-0 text-base text-ink [overflow-wrap:anywhere]">{r.title}</span>
                  <State tone={r.ready ? "ok" : "warn"} className="flex-none">
                    {r.ready ? "Kann starten" : "Wartet"}
                  </State>
                </p>
                {r.missing.length > 0 && (
                  <ul className="mt-1 space-y-0.5">
                    {r.missing.map((m) => (
                      <li key={m.href} className="text-sm">
                        <a href={local(m.href)} className="link [overflow-wrap:anywhere]">
                          {m.reason}
                        </a>{" "}
                        <span className="text-ink-mute">{relativeDay(toDay(m.since), today, "since")}</span>
                      </li>
                    ))}
                  </ul>
                )}
                {!r.ready && (
                  <p className="mt-1 text-sm text-ink-mute">
                    {r.unblockedTasks > 0 ? `${plural(r.blockedTasks, "Aufgabe wartet", "Aufgaben warten")} darauf, ${r.unblockedTasks === 1 ? "eine kann" : `${r.unblockedTasks} können`} trotzdem beginnen.` : r.blockedTasks > 0 ? `${plural(r.blockedTasks, "Aufgabe wartet", "Aufgaben warten")} darauf.` : "Betrifft die Leistung als Ganzes."}
                  </p>
                )}
              </li>
            ))}
          </ul>
        )}
        {data.readiness.length > 0 && (
          <p className="mt-2 text-sm text-ink-mute">
            {waitingItems.length === 0 ? "Nichts hält die Arbeit auf." : "Ein fehlender Punkt hält nur auf, was von ihm abhängt – alles andere kann beginnen."}
          </p>
        )}
        <nav aria-label="Abschnitte dieser Seite" className="mt-5 hidden xl:block">
          <ul className="border-t border-line">
            {jump.map((j) => (
              <li key={j.href} className="border-b border-line">
                <a href={j.href} className="flex items-baseline justify-between gap-3 py-1.5 text-sm text-ink-soft hover:text-ink">
                  {j.label}
                  <span className="num text-ink-mute">{j.count > 0 ? `${j.count} offen` : "–"}</span>
                </a>
              </li>
            ))}
          </ul>
          {canEdit && (
            <Link href={`${base}/aufgaben`} className="mt-3 inline-flex items-center gap-1.5 text-sm text-ink-mute hover:text-ink">
              Zu den Aufgaben <Icon name="arrow-right" size={12} />
            </Link>
          )}
        </nav>
      </aside>

      <div className="min-w-0 space-y-10 xl:order-1">
        <MaterialSection orderId={order.id} data={data} contacts={contacts} ask={ask} milestones={order.milestones.filter((m) => m.status === "PLANNED").map((m) => ({ id: m.id, title: m.title, plannedDate: m.plannedDate }))} canEdit={canEdit} today={today} />
        <AccessSection data={data} contacts={contacts} canEdit={canEdit} companyId={order.company.id} canSeeCustomer={perms.customers} />
        <BriefingSection data={data} contacts={contacts} ask={ask} canEdit={canEdit} />
        <QuerySection data={data} ask={ask} canEdit={canEdit} today={today} />
      </div>
      <AnchorFocus />
    </div>
  );
}
