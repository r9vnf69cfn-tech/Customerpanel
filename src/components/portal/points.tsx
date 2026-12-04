import Link from "next/link";
import { Icon, type IconName } from "@/components/ui/icons";
import { daysBetween, formatDay, relativeDay, toDay } from "@/lib/dates";
import type { PortalPoint, PortalPointKind } from "@/server/portal";

const KIND_ICON: Record<PortalPointKind, IconName> = {
  BRIEFING: "list",
  MATERIAL: "upload",
  ACCESS: "key",
  QUERY: "message",
  APPROVAL: "eye",
  CHANGE: "plus",
  QUOTE: "file",
  INVOICE: "receipt",
  CONTENT: "edit",
  SUPPORT: "wrench",
  BUDGET: "timer",
  PRICE: "euro",
};

export interface Timing {
  text: string;
  tone: "bad" | "warn" | "quiet";
}

/** Bis wann ein Punkt erbeten ist – oder seit wann er offen ist. */
export function pointTiming(point: Pick<PortalPoint, "dueDate" | "since" | "kind">, today: Date): Timing | null {
  if (point.dueDate) {
    const diff = daysBetween(today, point.dueDate);
    const verb = point.kind === "INVOICE" ? "Fällig" : point.kind === "QUOTE" ? "Gültig" : "Erbeten";
    if (diff < 0) return { text: point.kind === "QUOTE" ? `Gültig bis ${formatDay(point.dueDate)} – abgelaufen` : `${verb} bis ${formatDay(point.dueDate)} · ${relativeDay(point.dueDate, today)}`, tone: "bad" };
    return { text: `${verb} bis ${formatDay(point.dueDate)} · ${relativeDay(point.dueDate, today)}`, tone: diff <= 3 ? "warn" : "quiet" };
  }
  if (point.since) return { text: `Offen ${relativeDay(toDay(point.since), today, "since")}`, tone: "quiet" };
  return null;
}

export function TimingText({ timing, className }: { timing: Timing | null; className?: string }) {
  if (!timing) return null;
  return <span className={`num whitespace-normal ${timing.tone === "bad" ? "font-medium text-red" : timing.tone === "warn" ? "font-medium text-amber" : "text-ink-mute"} ${className ?? ""}`}>{timing.text}</span>;
}

/**
 * Offene Punkte als Liste: jede Zeile ist ein Satz mit direktem Ziel. Die ganze Zeile ist
 * Schaltfläche – auf dem Smartphone mit dem Daumen gut zu treffen.
 */
export function PointList({ points, today, showOrder, label }: { points: PortalPoint[]; today: Date; showOrder: boolean; label: string }) {
  return (
    <ul aria-label={label} className="border-t border-line">
      {points.map((point) => {
        const timing = pointTiming(point, today);
        const body = (
          <>
            <Icon name={KIND_ICON[point.kind]} size={16} className="mt-[3px] flex-none text-ink-mute" />
            <span className="min-w-0 flex-1">
              <span className="block font-medium text-ink [overflow-wrap:anywhere] group-hover:underline group-hover:decoration-line-strong group-hover:underline-offset-4">{point.title}</span>
              <span className="mt-0.5 block text-sm text-ink-mute">
                {point.waitingFor && <span className="text-ink-soft">Liegt bei {point.waitingFor}</span>}
                {point.waitingFor && (timing || (showOrder && point.orderTitle)) ? " · " : ""}
                {showOrder && point.orderTitle && <span className="[overflow-wrap:anywhere]">{point.orderTitle}</span>}
                {showOrder && point.orderTitle && timing ? " · " : ""}
                <TimingText timing={timing} />
                {point.optional && <span> · freiwillig</span>}
              </span>
            </span>
            {point.href && <Icon name="chevron-right" size={14} className="mt-1 flex-none text-ink-faint group-hover:text-ink" />}
          </>
        );
        return (
          <li key={point.key} className="border-b border-line">
            {point.href ? (
              <Link href={point.href} className="group -mx-2 flex min-h-14 items-start gap-3 rounded-md px-2 py-3 hover:bg-sheet">
                {body}
              </Link>
            ) : (
              <div className="flex min-h-14 items-start gap-3 py-3">{body}</div>
            )}
          </li>
        );
      })}
    </ul>
  );
}
