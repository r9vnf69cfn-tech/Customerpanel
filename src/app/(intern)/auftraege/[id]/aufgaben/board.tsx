"use client";

import Link from "next/link";
import { useOptimistic, useState, useTransition, type DragEvent } from "react";
import { Icon } from "@/components/ui/icons";
import { Menu, menuItemClass } from "@/components/ui/menu";
import { Avatar } from "@/components/ui/person";
import { changeTaskStatus, report } from "./bausteine";

// Board: Spalten nach Zustand. Karten lassen sich mit der Maus ziehen oder – per Tastatur und auf
// dem Smartphone – über das Menü „Verschieben nach …“ bewegen. Beides ruft dieselbe Aktion.

export type BoardStatus = "TODO" | "DOING" | "REVIEW" | "DONE";

export interface BoardCard {
  id: string;
  title: string;
  href: string;
  assignee: string | null;
  /** Frist, bereits formatiert („14.12.“), und relative Angabe. */
  due: string | null;
  dueNote: string | null;
  late: boolean;
  holds: string[];
  checklist: { done: number; total: number };
  milestone: string | null;
  recurrence: string | null;
  canChange: boolean;
  /** Diese Aufgabe ist gerade daneben geöffnet. */
  active: boolean;
}

export interface BoardColumnData {
  status: BoardStatus;
  label: string;
  total: number;
  cards: BoardCard[];
  /** Verweis auf die vollständige Liste, wenn die Spalte nicht alles zeigt. */
  moreHref: string | null;
}

const TARGET_LABEL: Record<BoardStatus, string> = { TODO: "Offen", DOING: "In Arbeit", REVIEW: "In Prüfung", DONE: "Erledigt" };
const MARK: Record<BoardStatus, string> = { TODO: "shadow-[inset_0_0_0_1.5px_var(--color-ink-mute)]", DOING: "bg-cobalt", REVIEW: "bg-amber-mark", DONE: "bg-green" };

interface Move {
  id: string;
  to: BoardStatus;
}

function applyMove(columns: BoardColumnData[], move: Move): BoardColumnData[] {
  const from = columns.find((c) => c.cards.some((card) => card.id === move.id));
  const card = from?.cards.find((c) => c.id === move.id);
  if (!from || !card || from.status === move.to) return columns;
  return columns.map((c) => {
    if (c.status === from.status) return { ...c, total: c.total - 1, cards: c.cards.filter((x) => x.id !== move.id) };
    if (c.status === move.to) return { ...c, total: c.total + 1, cards: [card, ...c.cards] };
    return c;
  });
}

export function TaskBoard({ columns, canMoveAny }: { columns: BoardColumnData[]; canMoveAny: boolean }) {
  const [shown, moveOptimistic] = useOptimistic(columns, applyMove);
  const [pending, startTransition] = useTransition();
  const [dragging, setDragging] = useState<string | null>(null);
  const [over, setOver] = useState<BoardStatus | null>(null);

  const move = (id: string, to: BoardStatus) => {
    startTransition(async () => {
      moveOptimistic({ id, to });
      report(await changeTaskStatus(id, to));
    });
  };

  const statusOf = (id: string) => shown.find((c) => c.cards.some((card) => card.id === id))?.status ?? null;

  const onDrop = (event: DragEvent<HTMLElement>, to: BoardStatus) => {
    event.preventDefault();
    const id = event.dataTransfer.getData("text/plain") || dragging;
    setDragging(null);
    setOver(null);
    if (id && statusOf(id) !== to) move(id, to);
  };

  return (
    <div className="@container" aria-busy={pending}>
      <p className="sr-only" id="board-hilfe">
        Karten lassen sich mit der Maus in eine andere Spalte ziehen. Mit der Tastatur öffnen Sie an der Karte das Menü „Verschieben“ und wählen die Zielspalte.
      </p>
      <div className="grid gap-x-4 gap-y-6 @2xl:grid-cols-2 @5xl:grid-cols-4" aria-describedby="board-hilfe">
        {shown.map((column) => {
          const target = dragging !== null && over === column.status && statusOf(dragging) !== column.status;
          return (
            <section
              key={column.status}
              aria-label={`${column.label}, ${column.total} ${column.total === 1 ? "Aufgabe" : "Aufgaben"}`}
              data-spalte={column.status}
              onDragOver={(event) => {
                if (dragging === null) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = "move";
                if (over !== column.status) setOver(column.status);
              }}
              onDragLeave={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver((current) => (current === column.status ? null : current));
              }}
              onDrop={(event) => onDrop(event, column.status)}
              className={`flex min-w-0 flex-col rounded-sm ${target ? "bg-well outline outline-1 outline-dashed outline-line-input" : ""}`}
            >
              <header className="flex items-baseline gap-2 border-b border-line-strong px-0.5 pb-1.5">
                <span className={`h-[0.4375rem] w-[0.4375rem] flex-none -translate-y-px ${MARK[column.status]}`} aria-hidden="true" />
                <h3 className="text-base font-semibold">{column.label}</h3>
                <span className="num text-sm text-ink-mute">{column.total}</span>
              </header>
              <ul className="flex min-h-16 flex-col gap-2 pt-2">
                {column.cards.map((card) => (
                  <li key={card.id}>
                    <article
                      id={`zeile-${card.id}`}
                      draggable={card.canChange}
                      onDragStart={(event) => {
                        event.dataTransfer.setData("text/plain", card.id);
                        event.dataTransfer.effectAllowed = "move";
                        setDragging(card.id);
                      }}
                      onDragEnd={() => {
                        setDragging(null);
                        setOver(null);
                      }}
                      className={`scroll-mt-20 rounded-sm border bg-sheet px-2.5 py-2 ${card.active ? "border-ink" : "border-line"} ${card.canChange ? "cursor-grab active:cursor-grabbing" : ""} ${dragging === card.id ? "opacity-50" : ""}`}
                    >
                      <div className="flex items-start gap-1.5">
                        <Link href={card.href} scroll={false} draggable={false} aria-current={card.active ? "true" : undefined} className={`min-w-0 flex-1 text-base font-medium [overflow-wrap:anywhere] hover:underline ${column.status === "DONE" ? "text-ink-mute" : "text-ink"}`}>
                          {card.title}
                        </Link>
                        {card.canChange && (
                          <Menu trigger={<Icon name="swap" size={13} />} triggerClassName="btn btn-quiet btn-icon btn-sm -mr-1.5 -mt-1 flex-none" label={`Verschieben: ${card.title}`} width="w-52">
                            <p className="label px-2.5 pb-1 pt-1.5">Verschieben nach</p>
                            {(Object.keys(TARGET_LABEL) as BoardStatus[])
                              .filter((status) => status !== column.status)
                              .map((status) => (
                                <button key={status} type="button" role="menuitem" className={menuItemClass} onClick={() => move(card.id, status)}>
                                  <span className={`h-[0.4375rem] w-[0.4375rem] flex-none ${MARK[status]}`} aria-hidden="true" />
                                  {TARGET_LABEL[status]}
                                </button>
                              ))}
                          </Menu>
                        )}
                      </div>
                      {card.holds.length > 0 && (
                        <p className="mt-1 flex gap-1.5 text-xs text-amber [overflow-wrap:anywhere]">
                          <Icon name="lock" size={11} className="mt-0.5 flex-none" />
                          <span>
                            Wartet auf: {card.holds[0]}
                            {card.holds.length > 1 ? ` und ${card.holds.length - 1} ${card.holds.length === 2 ? "weiterer Grund" : "weitere Gründe"}` : ""}
                          </span>
                        </p>
                      )}
                      <div className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-ink-mute">
                        {card.assignee ? (
                          <span className="inline-flex items-center gap-1.5" title={card.assignee}>
                            <Avatar name={card.assignee} size={18} />
                            <span className="sr-only">Zuständig: {card.assignee}</span>
                          </span>
                        ) : (
                          <span>niemand zuständig</span>
                        )}
                        {card.due && (
                          <span className={`num ${card.late ? "font-semibold text-red" : ""}`}>
                            {card.due}
                            {card.dueNote ? ` · ${card.dueNote}` : ""}
                          </span>
                        )}
                        {card.checklist.total > 0 && (
                          <span className="num inline-flex items-center gap-1" title="Checkliste">
                            <Icon name="check" size={11} />
                            {card.checklist.done}/{card.checklist.total}
                          </span>
                        )}
                        {card.recurrence && (
                          <span className="inline-flex items-center gap-1">
                            <Icon name="refresh" size={11} />
                            {card.recurrence}
                          </span>
                        )}
                      </div>
                      {card.milestone && <p className="mt-1 truncate text-xs text-ink-faint">{card.milestone}</p>}
                    </article>
                  </li>
                ))}
                {column.cards.length === 0 && (
                  <li className="rounded-sm border border-dashed border-line px-2.5 py-3 text-sm text-ink-mute">
                    {column.status === "DONE" ? "Noch nichts erledigt." : column.status === "TODO" ? "Nichts offen." : canMoveAny ? "Leer. Karte hierher ziehen oder über ihr Menü verschieben." : "Leer."}
                  </li>
                )}
              </ul>
              {column.moreHref && column.total > column.cards.length && (
                <Link href={column.moreHref} className="link mt-2 text-sm">
                  Alle <span className="num">{column.total}</span> in der Liste zeigen
                </Link>
              )}
            </section>
          );
        })}
      </div>
    </div>
  );
}
