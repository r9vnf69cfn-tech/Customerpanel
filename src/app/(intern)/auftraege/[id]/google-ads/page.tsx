import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Icon } from "@/components/ui/icons";
import { param, paramOf, type RawParams } from "@/lib/params";
import { loadOrderFile } from "../data";
import { AnfragenArea } from "./anfragen";
import { BudgetArea } from "./budget";
import { AREA_LABEL, AREAS, LEAD_RANGES, loadAreaCounts, loadContext, type Area } from "./data";
import { JournalArea } from "./journal";
import { MessungArea } from "./messung";
import { PlanArea } from "./plan";
import { areaHref, type AreaProps } from "./shared";
import { StandArea } from "./stand";
import { TexteArea } from "./texte";

export const metadata: Metadata = { title: "Google Ads" };

// Arbeitsbereich Google Ads eines Auftrags. Sieben Bereiche unter einer Adresse
// (`?bereich=`): Stand, Kampagnenplan, Textwerkstatt, Messung, Budget, Journal, Anfragen.
// Die Seite plant und dokumentiert – sie überträgt nichts an Google, veröffentlicht keine
// Anzeigen und gibt kein Budget aus. Dafür gibt es hier bewusst keine Schaltfläche.

export default async function GoogleAdsPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<RawParams> }) {
  const { id } = await params;
  const query = await searchParams;
  const { user, order, perms, today } = await loadOrderFile(id);
  const context = await loadContext(id);
  const item = context.workItem;
  if (!item) notFound();

  const area: Area = paramOf(query, "bereich", AREAS, "stand");
  const counts: Partial<Record<Area, number>> = await loadAreaCounts(item.id, today);
  const open = order.status !== "CANCELLED";
  const props: AreaProps = {
    orderId: id,
    item,
    context,
    today,
    perms,
    mayEdit: perms.tasks && open,
    mayManage: perms.manage && open,
    members: order.members.filter((m) => m.user.active).map((m) => ({ id: m.user.id, name: m.user.name })),
  };

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-end justify-between gap-x-6 gap-y-2">
        <div className="min-w-0">
          <h2 className="text-xl">Google Ads</h2>
          <p className="mt-1 max-w-[46rem] text-base text-ink-soft">
            <Icon name="info" size={13} className="mr-1 inline align-[-2px] text-ink-mute" />
            Planung und Dokumentation. Von hier wird nichts an Google übertragen: keine Anzeige wird veröffentlicht, kein Budget gesetzt oder ausgegeben.
          </p>
        </div>
        <Link href={`/auftraege/${id}/werbedaten?plattform=google`} className="btn btn-secondary btn-sm">
          Werbedaten und CSV-Import
        </Link>
      </div>

      <nav aria-label="Bereiche von Google Ads" className="scrollbar-thin -mx-4 mb-7 overflow-x-auto border-b border-line px-4 sm:mx-0 sm:px-0">
        <ul className="flex min-w-max gap-5">
          {AREAS.map((key) => {
            const count = counts[key] ?? 0;
            return (
              <li key={key}>
                <Link href={areaHref(id, key)} aria-current={key === area ? "page" : undefined} className={`relative -mb-px flex h-9 items-center gap-1.5 border-b-2 text-base transition-colors ${key === area ? "border-ink font-semibold text-ink" : "border-transparent text-ink-mute hover:text-ink"}`}>
                  {AREA_LABEL[key]}
                  {count > 0 && (
                    <span className={`num text-xs font-semibold ${key === "anfragen" ? "text-ink-mute" : "text-amber"}`} title={key === "texte" ? "Texte mit Änderungswunsch" : key === "messung" ? "fehlgeschlagene Prüfungen" : key === "journal" ? "fällige Auswertungen" : "noch nicht bewertete Anfragen"}>
                      {count}
                    </span>
                  )}
                </Link>
              </li>
            );
          })}
        </ul>
      </nav>

      {area === "stand" && <StandArea {...props} />}
      {area === "plan" && <PlanArea {...props} />}
      {area === "texte" && <TexteArea {...props} groupParam={param(query, "gruppe")} userId={user.id} orderOpen={open} />}
      {area === "messung" && <MessungArea {...props} />}
      {area === "budget" && <BudgetArea {...props} />}
      {area === "journal" && <JournalArea {...props} />}
      {area === "anfragen" && <AnfragenArea {...props} range={paramOf(query, "zeitraum", LEAD_RANGES, "30")} />}
    </div>
  );
}
