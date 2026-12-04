"use client";

import Link from "next/link";
import { useState, useTransition } from "react";
import { Spinner } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { Menu, menuItemClass } from "@/components/ui/menu";
import { toast } from "@/components/ui/toast";
import type { FormatKey, SlotState } from "@/lib/creative-pipeline";
import { moveCreativeAction } from "./actions";
import { MotifMedia, SlotMarks } from "./parts";

export interface PipelineCard {
  id: string;
  code: string;
  title: string;
  hook: string;
  stage: string;
  href: string;
  cover: { id: string; originalName: string; mimeType: string } | null;
  slots: { key: FormatKey; state: SlotState }[];
  note: { text: string; tone: "warn" | "bad" | "neutral" } | null;
  assignee: string | null;
  targets: { to: string; label: string }[];
}

function useMove(orderId: string) {
  const [, startTransition] = useTransition();
  // Gesperrt ist nur, solange die Aktion selbst läuft – nicht während die Ansicht danach neu lädt.
  const [moving, setMoving] = useState<string | null>(null);
  const move = (creativeId: string, to: string) => {
    if (moving) return;
    const data = new FormData();
    data.set("orderId", orderId);
    data.set("creativeId", creativeId);
    data.set("to", to);
    setMoving(creativeId);
    startTransition(async () => {
      try {
        const result = await moveCreativeAction(null, data);
        if (result.ok) {
          if (result.message) toast.ok(result.message);
        } else toast.error(result.error);
      } catch {
        toast.error("Die Aktion konnte nicht übertragen werden. Bitte versuchen Sie es erneut.");
      } finally {
        setMoving(null);
      }
    });
  };
  return { move, moving };
}

/** Menü „Weiterführen“: dieselben Schritte wie das Ziehen, erreichbar mit Tastatur. */
export function MoveMenu({ orderId, creativeId, code, targets, href, quiet }: { orderId: string; creativeId: string; code: string; targets: { to: string; label: string }[]; href: string; quiet?: boolean }) {
  const { move, moving } = useMove(orderId);
  return (
    <Menu trigger={moving ? <Spinner size={13} /> : quiet ? <Icon name="more" size={14} /> : <>Weiterführen <Icon name="more" size={13} /></>} triggerClassName={quiet ? "btn btn-quiet btn-sm btn-icon" : "btn btn-secondary btn-sm"} label={`Motiv ${code} weiterführen`} width="w-64">
      {targets.map((t) => (
        <button key={t.to} type="button" role="menuitem" className={menuItemClass} onClick={() => move(creativeId, t.to)}>
          {t.label}
        </button>
      ))}
      {targets.length === 0 && <p className="px-2.5 py-1.5 text-sm text-ink-mute">Der nächste Schritt geschieht nicht von Hand.</p>}
      <Link href={href} role="menuitem" className={`${menuItemClass} ${targets.length ? "mt-1 border-t border-line pt-2" : ""}`}>
        Motiv öffnen
      </Link>
    </Menu>
  );
}

/**
 * Motive nach Station gruppiert. Jede Station ist eine Zeile; ein Motiv lässt sich mit der Maus in
 * eine andere Zeile ziehen oder über sein Menü weiterführen. Ob der Schritt erlaubt ist,
 * entscheidet der Server – ein abgelehnter Schritt nennt den Grund.
 */
export function Pipeline({ orderId, stages, cards, canMove }: { orderId: string; stages: { key: string; label: string; hint: string | null }[]; cards: PipelineCard[]; canMove: boolean }) {
  const { move, moving } = useMove(orderId);
  const [dragged, setDragged] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const source = cards.find((c) => c.id === dragged) ?? null;

  return (
    <ol className="border-b border-line">
      {stages.map((stage) => {
        const own = cards.filter((c) => c.stage === stage.key);
        const droppable = !!source && source.stage !== stage.key;
        return (
          <li
            key={stage.key}
            data-stage={stage.key}
            onDragOver={(event) => {
              if (!droppable) return;
              event.preventDefault();
              if (over !== stage.key) setOver(stage.key);
            }}
            onDragLeave={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver((v) => (v === stage.key ? null : v));
            }}
            onDrop={(event) => {
              event.preventDefault();
              setOver(null);
              setDragged(null);
              if (source && source.stage !== stage.key) move(source.id, stage.key);
            }}
            className={`grid gap-x-6 gap-y-2 border-t border-line sm:grid-cols-[9.5rem_minmax(0,1fr)] ${own.length ? "py-4" : "py-2"} ${over === stage.key && droppable ? "bg-cobalt-wash" : ""}`}
          >
            <div className="flex items-baseline gap-2 sm:block">
              <h3 className={`text-base ${own.length ? "font-semibold text-ink" : "text-ink-mute"}`}>
                {stage.label} {own.length > 0 && <span className="num ml-1 font-normal text-ink-mute">{own.length}</span>}
              </h3>
              {own.length > 0 && stage.hint && <p className="text-xs text-ink-mute sm:mt-0.5">{stage.hint}</p>}
            </div>
            {own.length === 0 ? (
              <p className="hidden text-sm text-ink-faint sm:block" aria-hidden="true">
                –
              </p>
            ) : (
              <ul className="grid grid-cols-2 gap-x-4 gap-y-5 sm:flex sm:flex-wrap">
                {own.map((card) => (
                  <li
                    key={card.id}
                    data-motiv={card.code}
                    draggable={canMove}
                    onDragStart={(event) => {
                      event.dataTransfer.setData("text/plain", card.id);
                      event.dataTransfer.effectAllowed = "move";
                      setDragged(card.id);
                    }}
                    onDragEnd={() => {
                      setDragged(null);
                      setOver(null);
                    }}
                    className={`min-w-0 sm:w-44 ${canMove ? "cursor-grab active:cursor-grabbing" : ""} ${dragged === card.id || moving === card.id ? "opacity-50" : ""}`}
                  >
                    <Link href={card.href} draggable={false} className="block" aria-label={`Motiv ${card.code} öffnen: ${card.title}`}>
                      <MotifMedia file={card.cover} />
                    </Link>
                    <div className="mt-2 flex items-start justify-between gap-1">
                      <Link href={card.href} draggable={false} className="min-w-0 text-base font-semibold leading-snug text-ink hover:underline [overflow-wrap:anywhere]">
                        <span className="num mr-1.5 font-normal text-ink-mute">{card.code}</span>
                        {card.title}
                      </Link>
                      {canMove && <MoveMenu orderId={orderId} creativeId={card.id} code={card.code} targets={card.targets} href={card.href} quiet />}
                    </div>
                    {card.hook && <p className="mt-0.5 line-clamp-2 text-sm text-ink-soft [overflow-wrap:anywhere]">{card.hook}</p>}
                    <SlotMarks slots={card.slots} className="mt-1.5" />
                    {card.note && <p className={`mt-1 text-xs ${card.note.tone === "bad" ? "text-red" : card.note.tone === "warn" ? "text-amber" : "text-ink-mute"}`}>{card.note.text}</p>}
                    {card.assignee && <p className="mt-1 text-xs text-ink-mute">{card.assignee}</p>}
                  </li>
                ))}
              </ul>
            )}
          </li>
        );
      })}
    </ol>
  );
}
