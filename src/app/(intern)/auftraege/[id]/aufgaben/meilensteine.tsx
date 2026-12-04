import Link from "next/link";
import { ActionButton } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { Section, State } from "@/components/ui/page";
import { clock, formatDay, formatDayWeekday, relativeDay, toDay } from "@/lib/dates";
import { completeMilestoneAction, reopenMilestoneAction } from "./actions";
import { slipWords } from "./anzeige";

// Randspalte der Liste: die Meilensteine des Auftrags mit Termin, ursprünglichem Termin,
// Stand der Aufgaben und – für die Auftragsführung – „erreicht“, „wieder öffnen“ und „verschieben“.

export interface MilestoneItem {
  id: string;
  title: string;
  plannedDate: Date | null;
  baselineDate: Date | null;
  status: string;
  doneAt: Date | null;
  customerVisible: boolean;
  open: number;
  done: number;
  /** Was den Meilenstein aufhält (Material, Zugänge, Freigaben). */
  risks: string[];
}

interface Props {
  milestones: MilestoneItem[];
  meetings: { id: string; title: string; scheduledAt: Date; customerVisible: boolean }[];
  today: Date;
  canLead: boolean;
  filterHref: (milestoneId: string) => string;
  shiftHref: (milestoneId: string) => string;
  activeId: string | null;
}

export function MilestoneRail({ milestones, meetings, today, canLead, filterHref, shiftHref, activeId }: Props) {
  const planned = milestones.filter((m) => m.status === "PLANNED");
  const reached = milestones.filter((m) => m.status === "DONE");
  return (
    <>
      <Section title="Meilensteine" description={planned.length ? "Geplanter Termin, ursprünglicher Termin und Stand der Aufgaben." : undefined}>
        {milestones.length === 0 ? (
          <p className="text-sm text-ink-mute">Für diesen Auftrag sind keine Meilensteine geplant.</p>
        ) : (
          <>
            {planned.length === 0 ? (
              <p className="border-y border-line py-2.5 text-sm text-ink-mute">Alle Meilensteine sind erreicht.</p>
            ) : (
              <ol className="border-y border-line">
                {planned.map((m) => {
                  const late = !!m.plannedDate && m.plannedDate < today;
                  const slip = m.plannedDate && m.baselineDate ? slipWords(m.baselineDate, m.plannedDate) : null;
                  const holdsBack = [m.open > 0 ? `${m.open} ${m.open === 1 ? "Aufgabe ist" : "Aufgaben sind"} noch offen` : null, ...m.risks].filter(Boolean);
                  return (
                    <li key={m.id} className={`relative border-b border-line py-3 last:border-b-0 ${m.id === activeId ? "bg-sheet before:absolute before:-left-2 before:top-0 before:h-full before:w-0.5 before:bg-cobalt" : ""}`}>
                      <div className="flex items-baseline justify-between gap-3">
                        <span className={`num text-sm ${late ? "font-semibold text-red" : "text-ink"}`}>{m.plannedDate ? formatDay(m.plannedDate) : "ohne Termin"}</span>
                        {m.plannedDate && (late ? <State tone="bad">{relativeDay(m.plannedDate, today)}</State> : m.risks.length > 0 ? <State tone="warn">gefährdet</State> : <State tone="open">{relativeDay(m.plannedDate, today)}</State>)}
                      </div>
                      <Link href={filterHref(m.id)} scroll={false} className="mt-0.5 block font-medium text-ink [overflow-wrap:anywhere] hover:underline">
                        {m.title}
                      </Link>
                      {slip && (
                        <p className="mt-0.5 text-xs text-ink-mute">
                          ursprünglich <span className="num">{formatDay(m.baselineDate)}</span> · {slip}
                        </p>
                      )}
                      <p className="mt-0.5 text-xs text-ink-mute">
                        <span className="num">
                          {m.done} von {m.open + m.done}
                        </span>{" "}
                        Aufgaben erledigt · {m.customerVisible ? "Kunde sieht den Termin" : "intern"}
                      </p>
                      {m.risks.length > 0 && <p className="mt-0.5 text-xs text-amber [overflow-wrap:anywhere]">Gefährdet: {m.risks.join("; ")}</p>}
                      {canLead && (
                        <div className="mt-2 flex flex-wrap gap-1.5">
                          <ActionButton
                            action={completeMilestoneAction}
                            fields={{ milestoneId: m.id, force: holdsBack.length > 0 ? "1" : null }}
                            className="btn btn-secondary btn-sm"
                            confirm={holdsBack.length > 0 ? `„${m.title}“ als erreicht markieren?\n\n${holdsBack.map((line) => `– ${line}`).join("\n")}\n\nDaran geknüpfte Zahlungsschritte werden abrechenbar.` : undefined}
                          >
                            <Icon name="check" size={12} /> Meilenstein erreicht
                          </ActionButton>
                          {m.plannedDate && (
                            <Link href={shiftHref(m.id)} className="btn btn-quiet btn-sm">
                              <Icon name="calendar" size={12} /> Termin verschieben
                            </Link>
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ol>
            )}
            {reached.length > 0 && (
              <details className="group mt-2 text-sm">
                <summary className="inline-flex cursor-pointer list-none items-center gap-1 text-ink-mute hover:text-ink [&::-webkit-details-marker]:hidden">
                  <Icon name="chevron-right" size={12} className="transition-transform group-open:rotate-90" />
                  <span>
                    <span className="num">{reached.length}</span> {reached.length === 1 ? "Meilenstein" : "Meilensteine"} erreicht
                  </span>
                </summary>
                <ol className="mt-1.5 border-y border-line">
                  {reached.map((m) => (
                    <li key={m.id} className="grid grid-cols-[4.75rem_minmax(0,1fr)] items-baseline gap-x-3 border-b border-line py-2 last:border-b-0">
                      <span className="num text-sm text-ink-mute">{formatDay(m.doneAt ? toDay(m.doneAt) : m.plannedDate)}</span>
                      <div className="min-w-0">
                        <Link href={filterHref(m.id)} scroll={false} className="text-ink-soft [overflow-wrap:anywhere] hover:underline">
                          {m.title}
                        </Link>
                        {canLead && (
                          <ActionButton action={reopenMilestoneAction} fields={{ milestoneId: m.id }} className="link mt-0.5 block text-left text-xs" confirm={`„${m.title}“ wieder öffnen? Noch nicht berechnete Zahlungsschritte gelten dann wieder als geplant.`}>
                            wieder öffnen
                          </ActionButton>
                        )}
                      </div>
                    </li>
                  ))}
                </ol>
              </details>
            )}
          </>
        )}
      </Section>

      {meetings.length > 0 && (
        <Section title="Besprechungen">
          <ul className="border-y border-line">
            {meetings.map((meeting) => (
              <li key={meeting.id} className="grid grid-cols-[4.75rem_minmax(0,1fr)] gap-x-3 border-b border-line py-2 last:border-b-0">
                <span className="num text-sm text-ink">
                  {formatDayWeekday(toDay(meeting.scheduledAt))}
                  <span className="block text-xs text-ink-mute">{clock(meeting.scheduledAt)} Uhr</span>
                </span>
                <div className="min-w-0">
                  <Link href={`/kalender/termin/${meeting.id}`} className="text-ink [overflow-wrap:anywhere] hover:underline">
                    {meeting.title}
                  </Link>
                  <p className="text-xs text-ink-mute">{meeting.customerVisible ? "Kunde sieht den Termin" : "intern"}</p>
                </div>
              </li>
            ))}
          </ul>
        </Section>
      )}
    </>
  );
}
