"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition, type DragEvent } from "react";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionForm, SelectField, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { Menu, menuItemClass } from "@/components/ui/menu";
import { Avatar } from "@/components/ui/person";
import { toast } from "@/components/ui/toast";
import { moveLeadAction, moveLeadFormAction } from "./actions";

export interface BoardCard {
  id: string;
  companyName: string;
  contactName: string;
  services: string[];
  ownerName: string | null;
  nextStep: string | null;
  followUp: { label: string; late: boolean } | null;
  value: { text: string; hint: string } | null;
  since: string;
  duplicates: number;
}

export interface BoardStage {
  id: string;
  name: string;
  kind: "OPEN" | "WON" | "LOST";
}

interface BoardProps {
  /** Offene Phasen mit ihren Anfragen, in der Reihenfolge der Pipeline. */
  columns: { stage: BoardStage; summary: string | null; cards: BoardCard[] }[];
  /** Abschlussphasen – Ziel für „gewonnen“ und „verloren“. */
  closing: BoardStage[];
  lostReasons: { id: string; label: string }[];
  canManage: boolean;
}

/**
 * Pipeline als Spalten. Anfragen lassen sich ziehen; dasselbe leistet das Menü an jeder Karte,
 * damit es auch ohne Maus geht. „Verloren“ fragt nach dem Verlustgrund.
 */
export function PipelineBoard({ columns, closing, lostReasons, canManage }: BoardProps) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [dragId, setDragId] = useState<string | null>(null);
  const [overStage, setOverStage] = useState<string | null>(null);
  const [lostFor, setLostFor] = useState<{ card: BoardCard; stage: BoardStage } | null>(null);
  const stages = [...columns.map((c) => c.stage), ...closing];
  const stageOf = (cardId: string) => columns.find((c) => c.cards.some((card) => card.id === cardId))?.stage.id ?? null;
  const cardOf = (cardId: string) => columns.flatMap((c) => c.cards).find((card) => card.id === cardId) ?? null;

  const move = (card: BoardCard, stage: BoardStage) => {
    if (stageOf(card.id) === stage.id) return;
    if (stage.kind === "LOST") {
      setLostFor({ card, stage });
      return;
    }
    if (stage.kind === "WON" && !window.confirm(`${card.companyName} als gewonnen markieren? Üblicherweise geschieht das mit der Annahme des Angebots.`)) return;
    startTransition(async () => {
      const result = await moveLeadAction({ leadId: card.id, stageId: stage.id, lostNote: null });
      if (!result.ok) toast.error(result.error);
      else {
        if (result.message) toast.ok(result.message);
        router.refresh();
      }
    });
  };

  const dropProps = (stage: BoardStage) =>
    canManage
      ? {
          onDragOver: (event: DragEvent) => {
            if (!dragId) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = "move";
            if (overStage !== stage.id) setOverStage(stage.id);
          },
          onDragLeave: (event: DragEvent) => {
            if (!(event.currentTarget as HTMLElement).contains(event.relatedTarget as Node | null)) setOverStage((current) => (current === stage.id ? null : current));
          },
          onDrop: (event: DragEvent) => {
            event.preventDefault();
            const card = cardOf(event.dataTransfer.getData("text/plain") || dragId || "");
            setDragId(null);
            setOverStage(null);
            if (card) move(card, stage);
          },
        }
      : {};

  return (
    <div aria-busy={pending}>
      <div className="lg:overflow-x-auto lg:pb-3">
        <div className="grid gap-x-4 gap-y-8 lg:grid-flow-col lg:auto-cols-[minmax(16rem,1fr)]">
          {columns.map(({ stage, summary, cards }) => (
            <section key={stage.id} aria-label={`Phase ${stage.name}`} data-stage={stage.id} className={`min-w-0 rounded-md lg:flex lg:min-h-[14rem] lg:flex-col ${overStage === stage.id ? "outline-2 outline-offset-4 outline-cobalt" : ""}`} {...dropProps(stage)}>
              <header className="mb-2 border-b border-line-strong pb-1.5">
                <h2 className="flex items-baseline gap-2 text-base font-semibold">
                  <span className="min-w-0 [overflow-wrap:anywhere]">{stage.name}</span>
                  <span className="num font-normal text-ink-mute">{cards.length}</span>
                </h2>
                <p className="num mt-0.5 min-h-[1.1rem] whitespace-normal text-xs text-ink-mute">{summary}</p>
              </header>
              {cards.length === 0 ? (
                <p className="py-2 text-sm text-ink-faint">Keine Anfrage in dieser Phase.</p>
              ) : (
                <ul className="space-y-2">
                  {cards.map((card) => (
                    <li
                      key={card.id}
                      draggable={canManage}
                      onDragStart={(event) => {
                        event.dataTransfer.setData("text/plain", card.id);
                        event.dataTransfer.effectAllowed = "move";
                        setDragId(card.id);
                      }}
                      onDragEnd={() => {
                        setDragId(null);
                        setOverStage(null);
                      }}
                      data-lead={card.id}
                      className={`rounded-md border border-line bg-sheet px-3 py-2.5 ${canManage ? "lg:cursor-grab" : ""} ${dragId === card.id ? "opacity-50" : ""}`}
                    >
                      <div className="flex items-start gap-1.5">
                        <Link href={`/vertrieb/anfragen/${card.id}`} draggable={false} className="min-w-0 flex-1 font-semibold text-ink [overflow-wrap:anywhere] hover:underline">
                          {card.companyName}
                        </Link>
                        {canManage && (
                          <Menu trigger={<Icon name="more" size={15} />} triggerClassName="btn btn-quiet btn-icon btn-sm -mr-1.5 -mt-1 flex-none" label={`${card.companyName} verschieben`} width="w-56">
                            <p className="label px-2.5 pb-1 pt-1.5">Verschieben nach</p>
                            {stages
                              .filter((s) => s.id !== stage.id)
                              .map((s) => (
                                <button key={s.id} type="button" role="menuitem" className={menuItemClass} onClick={() => move(card, s)}>
                                  {s.kind === "WON" ? <Icon name="check" size={13} className="text-green" /> : s.kind === "LOST" ? <Icon name="close" size={13} className="text-red" /> : <Icon name="arrow-right" size={13} className="text-ink-faint" />}
                                  <span className="min-w-0 [overflow-wrap:anywhere]">{s.name}</span>
                                </button>
                              ))}
                          </Menu>
                        )}
                      </div>
                      <p className="text-sm text-ink-mute [overflow-wrap:anywhere]">{[card.contactName, card.services.join(", ")].filter(Boolean).join(" · ") || "–"}</p>
                      {card.nextStep ? (
                        <p className="mt-1.5 text-sm text-ink [overflow-wrap:anywhere]">
                          {card.nextStep}
                          {card.followUp && <span className={`num block whitespace-normal ${card.followUp.late ? "font-medium text-red" : "text-ink-mute"}`}>{card.followUp.label}</span>}
                        </p>
                      ) : (
                        <p className="mt-1.5 text-sm text-amber">Kein nächster Schritt festgelegt</p>
                      )}
                      {card.duplicates > 0 && (
                        <p className="mt-1.5 flex items-center gap-1.5 text-sm text-amber">
                          <Icon name="copy" size={12} className="flex-none" /> {card.duplicates === 1 ? "Mögliche Dublette" : `${card.duplicates} mögliche Dubletten`}
                        </p>
                      )}
                      <div className="mt-2 flex items-end justify-between gap-2 border-t border-line pt-1.5 text-xs text-ink-mute">
                        <span className="min-w-0">
                          {card.value ? (
                            <>
                              <span className="num block whitespace-normal text-sm text-ink-soft">{card.value.text}</span>
                              <span>{card.value.hint}</span>
                            </>
                          ) : (
                            <span>Wert offen</span>
                          )}
                        </span>
                        <span className="flex flex-none items-center gap-1.5">
                          <span className="num">{card.since}</span>
                          {card.ownerName ? <Avatar name={card.ownerName} size={18} /> : <span title="Niemand verantwortlich" className="text-amber">ohne</span>}
                        </span>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          ))}
        </div>
      </div>

      {canManage && closing.length > 0 && (
        <div className="mt-4 hidden gap-3 lg:flex" aria-label="Abschluss">
          {closing.map((stage) => (
            <div key={stage.id} data-stage={stage.id} className={`flex-1 rounded-md border border-dashed px-3 py-2.5 text-sm ${overStage === stage.id ? (stage.kind === "WON" ? "border-green bg-green-wash text-green" : "border-red bg-red-wash text-red") : "border-line-strong text-ink-mute"}`} {...dropProps(stage)}>
              Hierher ziehen: <span className="font-semibold">{stage.name}</span>
              {stage.kind === "LOST" && " – mit Verlustgrund"}
            </div>
          ))}
        </div>
      )}

      <Dialog open={!!lostFor} onOpenChange={(open) => !open && setLostFor(null)} title="Als verloren markieren" description={lostFor ? `${lostFor.card.companyName} wandert nach „${lostFor.stage.name}“. Der Grund geht in die Auswertung ein.` : undefined}>
        {lostFor && (
          <ActionForm action={moveLeadFormAction} onSuccess={() => setLostFor(null)} className="space-y-4">
            <input type="hidden" name="leadId" value={lostFor.card.id} />
            <input type="hidden" name="stageId" value={lostFor.stage.id} />
            <SelectField label="Verlustgrund" name="lostReasonId" required defaultValue="" data-autofocus>
              <option value="" disabled>
                Bitte wählen
              </option>
              {lostReasons.map((reason) => (
                <option key={reason.id} value={reason.id}>
                  {reason.label}
                </option>
              ))}
            </SelectField>
            <TextArea label="Anmerkung" name="lostNote" rows={2} maxLength={500} hint="Zum Beispiel, wann sich ein neuer Anlauf lohnt." />
            <DialogActions>
              <SubmitButton className="btn btn-danger">Als verloren markieren</SubmitButton>
            </DialogActions>
          </ActionForm>
        )}
      </Dialog>
    </div>
  );
}
