import Link from "next/link";
import { Icon } from "@/components/ui/icons";
import { formatDayShort, relativeDay } from "@/lib/dates";

/** Form von `OpenBlocker` aus `@/server/blockers`, ergänzt um den Auftrag für übergreifende Listen. */
export interface WaitingItem {
  id: string;
  kind: "MATERIAL" | "ACCESS" | "QUERY" | "APPROVAL" | "BRIEFING";
  reason: string;
  since: Date;
  waitingOn: "CLIENT" | "AGENCY";
  taskTitle: string | null;
  milestoneTitle: string | null;
  milestoneDate: Date | null;
  href: string;
  order?: { label: string; href: string } | null;
  /** Wer beim Kunden zuständig ist, falls bekannt. */
  contact?: string | null;
}

const ACTION: Record<WaitingItem["kind"], Record<WaitingItem["waitingOn"], string>> = {
  MATERIAL: { CLIENT: "Material ansehen", AGENCY: "Material prüfen" },
  ACCESS: { CLIENT: "Zugang ansehen", AGENCY: "Zugang klären" },
  QUERY: { CLIENT: "Rückfrage ansehen", AGENCY: "Rückfrage beantworten" },
  APPROVAL: { CLIENT: "Freigabe ansehen", AGENCY: "Änderung umsetzen" },
  BRIEFING: { CLIENT: "Briefing ansehen", AGENCY: "Briefing senden" },
};

/** Mehrere Blockierungen mit derselben Ursache werden zu einer Zeile: eine Ursache, mehrere Betroffene. */
function mergeByCause(items: WaitingItem[]) {
  const map = new Map<string, { item: WaitingItem; tasks: string[]; milestones: string[] }>();
  for (const item of items) {
    const key = `${item.href}|${item.reason}`;
    const entry = map.get(key) ?? { item, tasks: [], milestones: [] };
    if (item.taskTitle && !entry.tasks.includes(item.taskTitle)) entry.tasks.push(item.taskTitle);
    const milestone = item.milestoneTitle ? `${item.milestoneTitle}${item.milestoneDate ? ` am ${formatDayShort(item.milestoneDate)}` : ""}` : null;
    if (milestone && !entry.milestones.includes(milestone)) entry.milestones.push(milestone);
    if (item.since < entry.item.since) entry.item = { ...entry.item, since: item.since };
    map.set(key, entry);
  }
  return Array.from(map.values())
    .map(({ item, tasks, milestones }) => ({ item, blocked: [...tasks, ...milestones.filter((m) => !tasks.some((t) => m.startsWith(t)))] }))
    .sort((a, b) => a.item.since.getTime() - b.item.since.getTime());
}

function Group({ title, items, today, tone }: { title: string; items: WaitingItem[]; today: Date; tone: "client" | "agency" }) {
  const rows = mergeByCause(items);
  if (rows.length === 0) return null;
  return (
    <div>
      <h3 className="label flex items-center gap-2 border-b border-line-strong pb-1.5">
        <span className={`inline-block h-[7px] w-[7px] ${tone === "agency" ? "bg-cobalt" : "bg-amber-mark"}`} aria-hidden="true" />
        {title}
        <span className="num font-normal text-ink-faint">{rows.length}</span>
      </h3>
      <ul>
        {rows.map(({ item, blocked }) => (
          <li key={item.id} className="grid grid-cols-1 gap-x-4 gap-y-0.5 border-b border-line py-2.5 last:border-b-0 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-baseline">
            <div className="min-w-0">
              <p className="text-base text-ink [overflow-wrap:anywhere]">
                {item.reason}
                <span className="num ml-2 whitespace-nowrap text-sm text-ink-mute">{relativeDay(item.since, today, "since")}</span>
              </p>
              <p className="mt-0.5 text-sm text-ink-mute [overflow-wrap:anywhere]">
                {item.order && (
                  <>
                    <Link href={item.order.href} className="text-ink-soft underline decoration-line-strong underline-offset-2 hover:text-ink">
                      {item.order.label}
                    </Link>
                    {(blocked.length > 0 || item.contact) && " · "}
                  </>
                )}
                {blocked.length > 0 && <>hält auf: {blocked.join(", ")}</>}
                {item.contact && (
                  <>
                    {blocked.length > 0 && " · "}
                    zuständig: {item.contact}
                  </>
                )}
              </p>
            </div>
            <Link href={item.href} className="link inline-flex items-center gap-1 justify-self-start whitespace-nowrap text-sm sm:justify-self-end">
              {ACTION[item.kind][item.waitingOn]} <Icon name="arrow-right" size={12} />
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * „Wer wartet auf wen?“ – getrennt nach der Seite, die am Zug ist, mit Grund, Dauer,
 * Betroffenem und dem direkten Weg zur Ursache.
 */
export function WaitingList({ items, today, empty, stacked = false }: { items: WaitingItem[]; today: Date; empty?: string; /** Für schmale Spalten: beide Gruppen untereinander. */ stacked?: boolean }) {
  const onAgency = items.filter((i) => i.waitingOn === "AGENCY");
  const onClient = items.filter((i) => i.waitingOn === "CLIENT");
  if (items.length === 0) return <p className="text-sm text-ink-mute">{empty ?? "Niemand wartet – nichts ist blockiert."}</p>;
  return (
    <div className={`grid gap-x-10 gap-y-6 ${!stacked && onAgency.length > 0 && onClient.length > 0 ? "lg:grid-cols-2" : ""}`}>
      <Group title="Der Kunde wartet auf uns" items={onAgency} today={today} tone="agency" />
      <Group title="Wir warten auf den Kunden" items={onClient} today={today} tone="client" />
    </div>
  );
}
