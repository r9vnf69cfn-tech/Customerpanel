"use client";

import { useMemo, useState } from "react";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionForm, CheckField, Field, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import type { FormActionFn } from "@/lib/action-types";
import { formatMoney, formatPercent } from "@/lib/money";
import { itemNet, quoteTotals, type CalcItem } from "@/lib/quote-calc";

export interface SheetQuestion {
  id: string;
  author: string;
  body: string;
  askedAt: string;
  answer: string | null;
  answeredAt: string | null;
}

export interface SheetItem extends CalcItem {
  description: string;
  /** Menge, Laufzeit, Korrekturrunden – als kurze Angaben. */
  terms: string[];
  deliverables: string[];
  section: "ONE_TIME" | "MONTHLY" | "MEDIA";
  questions: SheetQuestion[];
}

interface SheetProps {
  versionId: string;
  items: SheetItem[];
  generalQuestions: SheetQuestion[];
  /** OPEN: Auswahl möglich. Sonst zeigt das Blatt die gespeicherte Auswahl. */
  open: boolean;
  /** Der Betrachter darf verbindlich annehmen. */
  mayAccept: boolean;
  /** Fragen sind möglich (offene oder abgelaufene Fassung, keine Vorschau). */
  canAsk: boolean;
  preview: boolean;
  viewerName: string;
  recipient: string | null;
  paymentPlan: { label: string; percentBp: number; when: string }[];
  paymentTermDays: number;
  acceptAction: FormActionFn;
  declineAction: FormActionFn;
  askAction: FormActionFn;
}

const SECTIONS: { key: SheetItem["section"]; title: string; hint: string | null }[] = [
  { key: "ONE_TIME", title: "Einmalige Leistungen", hint: null },
  { key: "MONTHLY", title: "Laufende Leistungen", hint: "Preise je Monat." },
  { key: "MEDIA", title: "Werbebudget", hint: "Das Werbebudget zahlen Sie direkt an die Plattform. Es steht nicht auf unserer Rechnung." },
];

function Questions({ questions }: { questions: SheetQuestion[] }) {
  if (questions.length === 0) return null;
  return (
    <ul className="mt-2.5 space-y-2 border-l-2 border-line-strong pl-3">
      {questions.map((question) => (
        <li key={question.id} className="text-sm">
          <p className="text-ink-mute">
            {question.author} · <span className="num">{question.askedAt}</span>
          </p>
          <p className="whitespace-pre-line text-ink [overflow-wrap:anywhere]">{question.body}</p>
          {question.answer ? (
            <p className="mt-1 whitespace-pre-line text-ink-soft [overflow-wrap:anywhere]">
              <span className="font-medium text-ink">Antwort{question.answeredAt ? ` vom ${question.answeredAt}` : ""}:</span> {question.answer}
            </p>
          ) : (
            <p className="mt-0.5 text-ink-mute">Noch nicht beantwortet.</p>
          )}
        </li>
      ))}
    </ul>
  );
}

/**
 * Das Angebot als Blatt: Positionen mit wählbaren Optionen und Varianten, die Summe rechnet
 * sofort mit. Beim Annehmen gehen Auswahl und angezeigte Beträge an den Server, der nachrechnet.
 */
export function QuoteSheet({ versionId, items, generalQuestions, open, mayAccept, canAsk, preview, viewerName, recipient, paymentPlan, paymentTermDays, acceptAction, declineAction, askAction }: SheetProps) {
  const [chosen, setChosen] = useState<Set<string>>(() => new Set(items.filter((i) => (i.isOptional || i.optionGroup) && i.selected).map((i) => i.id)));
  const [askFor, setAskFor] = useState<{ item: SheetItem | null } | null>(null);

  const isChosen = (item: SheetItem) => (item.isOptional || item.optionGroup ? chosen.has(item.id) : true);
  const current = useMemo(() => items.map((item) => ({ ...item, selected: item.isOptional || item.optionGroup ? chosen.has(item.id) : true })), [items, chosen]);
  const totals = useMemo(() => quoteTotals(current), [current]);
  const groups = useMemo(() => {
    const map = new Map<string, SheetItem[]>();
    for (const item of items) if (item.optionGroup) map.set(item.optionGroup, [...(map.get(item.optionGroup) ?? []), item]);
    return map;
  }, [items]);
  /** Variantengruppen, in denen noch eine Entscheidung fehlt. */
  const missing = [...groups.entries()].filter(([, list]) => !list.every((i) => i.isOptional) && !list.some((i) => chosen.has(i.id))).map(([group]) => group);

  const toggle = (item: SheetItem, on: boolean) =>
    setChosen((set) => {
      const next = new Set(set);
      if (on) next.add(item.id);
      else next.delete(item.id);
      return next;
    });
  const pick = (group: string, itemId: string | null) =>
    setChosen((set) => {
      const next = new Set(set);
      for (const other of groups.get(group) ?? []) next.delete(other.id);
      if (itemId) next.add(itemId);
      return next;
    });

  const hasOneTime = current.some((i) => i.selected && i.section === "ONE_TIME");
  const hasMonthly = current.some((i) => i.selected && i.section === "MONTHLY");
  const hasChoice = items.some((i) => i.isOptional || i.optionGroup);
  const seenGroups = new Set<string>();

  return (
    <div className="space-y-8">
      {open && hasChoice && <p className="text-base text-ink-soft">Einige Positionen können Sie selbst wählen. Die Summe unten rechnet sofort mit.</p>}

      {SECTIONS.map((section) => {
        const list = items.filter((i) => i.section === section.key);
        if (list.length === 0) return null;
        return (
          <section key={section.key} aria-label={section.title}>
            <h2 className="text-lg font-semibold">{section.title}</h2>
            {section.hint && <p className="text-sm text-ink-mute">{section.hint}</p>}
            <ul className="mt-2 border-t border-line-strong">
              {list.map((item) => {
                const on = isChosen(item);
                const group = item.optionGroup ?? null;
                const groupItems = group ? (groups.get(group) ?? []) : [];
                const freeGroup = groupItems.length > 0 && groupItems.every((i) => i.isOptional);
                const firstOfGroup = !!group && !seenGroups.has(group);
                if (group) seenGroups.add(group);
                const selectable = !!group || item.isOptional;
                const inputId = `pos-${item.id}`;
                const price = itemNet(item);
                return (
                  <li key={item.id} data-item={item.id} className={`border-b border-line py-3.5 ${selectable && !on ? "bg-well/40" : ""}`}>
                    {firstOfGroup && (
                      <p className="label mb-2 flex flex-wrap items-center gap-x-3 gap-y-1">
                        <span>
                          Variante: {group} – {freeGroup ? "höchstens eine wählbar" : "bitte eine wählen"}
                        </span>
                        {open && freeGroup && groupItems.some((i) => chosen.has(i.id)) && (
                          <button type="button" className="link normal-case tracking-normal" onClick={() => pick(group!, null)}>
                            Keine davon
                          </button>
                        )}
                      </p>
                    )}
                    <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4">
                      <div className="flex min-w-0 items-start gap-2.5">
                        {selectable && open && (group ? <input id={inputId} type="radio" name={`variante-${group}`} className="check mt-[5px] flex-none rounded-full" checked={on} onChange={() => pick(group, item.id)} /> : <input id={inputId} type="checkbox" className="check mt-[5px] flex-none" checked={on} onChange={(event) => toggle(item, event.target.checked)} />)}
                        <div className="min-w-0">
                          {selectable && !group && <p className="label">Optional</p>}
                          <label htmlFor={selectable && open ? inputId : undefined} className={`block text-md font-semibold [overflow-wrap:anywhere] ${selectable && !on ? "text-ink-soft" : "text-ink"}`}>
                            {item.title}
                          </label>
                          {selectable && !open && <p className={`text-sm ${on ? "text-green" : "text-ink-mute"}`}>{on ? "Gewählt" : "Nicht gewählt"}</p>}
                        </div>
                      </div>
                      <p className={`num pt-px text-right text-md ${selectable && !on ? "text-ink-mute" : "font-semibold text-ink"}`}>
                        {selectable && !on && open ? "+ " : ""}
                        {formatMoney(price)}
                        {item.billing === "MONTHLY" && <span className="block text-xs font-normal text-ink-mute">je Monat</span>}
                      </p>
                    </div>
                    <div className={selectable && open ? "pl-[1.9rem]" : ""}>
                      {item.description && <p className="mt-1 whitespace-pre-line text-base text-ink-soft [overflow-wrap:anywhere]">{item.description}</p>}
                      {item.deliverables.length > 0 && (
                        <ul className="mt-1.5 space-y-0.5 text-sm text-ink-soft">
                          {item.deliverables.map((deliverable, index) => (
                            <li key={index} className="flex gap-2">
                              <Icon name="check" size={12} className="mt-[4px] flex-none text-ink-faint" />
                              <span className="min-w-0 [overflow-wrap:anywhere]">{deliverable}</span>
                            </li>
                          ))}
                        </ul>
                      )}
                      {item.terms.length > 0 && <p className="mt-1.5 text-sm text-ink-mute [overflow-wrap:anywhere]">{item.terms.join(" · ")}</p>}
                      <Questions questions={item.questions} />
                      {canAsk && (
                        <button type="button" className="btn btn-quiet btn-sm -ml-2 mt-1.5" onClick={() => setAskFor({ item })}>
                          <Icon name="message" size={13} /> Frage zu dieser Position
                        </button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}

      <section aria-label="Summe" aria-live="polite" id="summe" className="border-t-2 border-ink pt-3">
        <h2 className="label">{open ? "Summe Ihrer Auswahl" : "Summe"}</h2>
        <dl className="mt-2 space-y-1 text-base">
          {(hasOneTime || !hasMonthly) && (
            <>
              <div className="flex justify-between gap-4">
                <dt className="text-ink-soft">Einmalig netto</dt>
                <dd className="num">{formatMoney(totals.oneTime.netCents)}</dd>
              </div>
              {totals.oneTime.taxGroups.map((group) => (
                <div key={group.taxRateBp} className="flex justify-between gap-4 text-ink-mute">
                  <dt>zzgl. {formatPercent(group.taxRateBp)} Umsatzsteuer</dt>
                  <dd className="num">{formatMoney(group.taxCents)}</dd>
                </div>
              ))}
              <div className="flex justify-between gap-4 text-md font-semibold">
                <dt>Einmalig gesamt</dt>
                <dd className="num" data-total="einmalig">
                  {formatMoney(totals.oneTime.grossCents)}
                </dd>
              </div>
            </>
          )}
          {hasMonthly && (
            <>
              <div className={`flex justify-between gap-4 ${hasOneTime ? "mt-3 border-t border-line pt-3" : ""}`}>
                <dt className="text-ink-soft">Monatlich netto</dt>
                <dd className="num">{formatMoney(totals.monthly.netCents)}</dd>
              </div>
              {totals.monthly.taxGroups.map((group) => (
                <div key={group.taxRateBp} className="flex justify-between gap-4 text-ink-mute">
                  <dt>zzgl. {formatPercent(group.taxRateBp)} Umsatzsteuer</dt>
                  <dd className="num">{formatMoney(group.taxCents)}</dd>
                </div>
              ))}
              <div className="flex justify-between gap-4 text-md font-semibold">
                <dt>Monatlich gesamt</dt>
                <dd className="num" data-total="monatlich">
                  {formatMoney(totals.monthly.grossCents)}
                </dd>
              </div>
            </>
          )}
          {totals.mediaDirectMonthlyCents > 0 && (
            <div className="mt-3 flex justify-between gap-4 border-t border-line pt-3 text-ink-soft">
              <dt className="min-w-0">
                Werbebudget je Monat
                <span className="block text-sm text-ink-mute">Zahlen Sie direkt an die Plattform – nicht in der Summe enthalten.</span>
              </dt>
              <dd className="num">{formatMoney(totals.mediaDirectMonthlyCents)}</dd>
            </div>
          )}
        </dl>
        {(paymentPlan.length > 0 || paymentTermDays > 0) && (
          <p className="mt-3 text-sm text-ink-mute [overflow-wrap:anywhere]">
            {paymentPlan.length > 0 && <>Zahlungsplan für einmalige Leistungen: {paymentPlan.map((step) => (step.when.includes("%") ? step.when : `${formatPercent(step.percentBp)} ${step.when}`)).join(", ")}. </>}
            Zahlungsziel {paymentTermDays} Tage nach Rechnung.
          </p>
        )}
      </section>

      {generalQuestions.length > 0 && (
        <section aria-label="Ihre Fragen zum Angebot">
          <h2 className="text-lg font-semibold">Fragen zum Angebot</h2>
          <Questions questions={generalQuestions} />
        </section>
      )}
      {canAsk && (
        <p>
          <button type="button" className="btn btn-secondary" onClick={() => setAskFor({ item: null })}>
            <Icon name="message" size={14} /> Frage zum Angebot stellen
          </button>
        </p>
      )}

      {open && preview && <p className="notice notice-info">Vorschau: So sieht der Kunde das Angebot. Annehmen, Ablehnen und Fragen sind in der Vorschau gesperrt.</p>}

      {open && !preview && !mayAccept && (
        <p className="notice notice-info">
          Über dieses Angebot entscheidet {recipient ? `${recipient} oder eine Person` : "eine Person"} mit Budgetverantwortung. Sie können es ansehen, das PDF weitergeben und Fragen stellen.
        </p>
      )}

      {open && !preview && mayAccept && (
        <section aria-labelledby="annehmen" id="annahme" className="rounded-md border border-line-strong bg-sheet p-4 sm:p-5">
          <h2 id="annehmen" className="text-lg font-semibold">
            Angebot annehmen
          </h2>
          <p className="mt-1 text-base text-ink-soft">
            Sie bestätigen{hasOneTime || !hasMonthly ? <> einmalig <strong className="num font-semibold text-ink">{formatMoney(totals.oneTime.grossCents)}</strong> einschließlich Umsatzsteuer</> : null}
            {hasMonthly ? (
              <>
                {hasOneTime ? " und" : ""} monatlich <strong className="num font-semibold text-ink">{formatMoney(totals.monthly.grossCents)}</strong> einschließlich Umsatzsteuer
              </>
            ) : null}
            . Mit Ihrer Bestätigung kommt der Auftrag zustande; danach erhalten Sie das Briefing.
          </p>
          {missing.length > 0 && <p className="mt-2 text-sm text-amber">Bitte wählen Sie noch eine Variante: {missing.join(", ")}.</p>}
          <ActionForm action={acceptAction} className="mt-4 space-y-4">
            <input type="hidden" name="versionId" value={versionId} />
            {[...chosen].map((id) => (
              <input key={id} type="hidden" name="selected[]" value={id} />
            ))}
            <input type="hidden" name="shownOneTimeGrossCents" value={totals.oneTime.grossCents} />
            <input type="hidden" name="shownMonthlyNetCents" value={totals.monthly.netCents} />
            <Field label="Ihr Name" name="name" defaultValue={viewerName} required maxLength={120} autoComplete="name" className="max-w-sm" />
            <CheckField name="confirm" required label="Ich nehme das Angebot in dieser Fassung mit der gewählten Auswahl verbindlich an." />
            <SubmitButton className="btn btn-primary btn-lg w-full justify-center sm:w-auto" pendingLabel="Wird bestätigt …" disabled={missing.length > 0}>
              Angebot verbindlich annehmen
            </SubmitButton>
          </ActionForm>
          {/* Eigenes Formular, deshalb außerhalb der Annahme. */}
          <div className="mt-3 border-t border-line pt-3">
            <Dialog trigger="Angebot ablehnen" triggerClassName="btn btn-quiet -ml-2" title="Angebot ablehnen" description="Wir erfahren davon sofort. Wenn Sie mögen, sagen Sie uns kurz, woran es liegt – dann können wir das Angebot anpassen.">
              <ActionForm action={declineAction} className="space-y-4">
                <input type="hidden" name="versionId" value={versionId} />
                <TextArea label="Grund (freiwillig)" name="reason" rows={3} maxLength={1000} data-autofocus />
                <DialogActions>
                  <SubmitButton className="btn btn-danger">Angebot ablehnen</SubmitButton>
                </DialogActions>
              </ActionForm>
            </Dialog>
          </div>
        </section>
      )}

      <Dialog open={!!askFor} onOpenChange={(value) => !value && setAskFor(null)} title={askFor?.item ? "Frage zu dieser Position" : "Frage zum Angebot"} description={askFor?.item ? askFor.item.title : "Wir antworten hier im Angebot und benachrichtigen Sie per E-Mail."}>
        {askFor && (
          <ActionForm action={askAction} onSuccess={() => setAskFor(null)} className="space-y-4">
            <input type="hidden" name="versionId" value={versionId} />
            <input type="hidden" name="itemId" value={askFor.item?.id ?? ""} />
            <TextArea label="Ihre Frage" name="body" rows={4} required maxLength={2000} data-autofocus />
            <DialogActions>
              <SubmitButton className="btn btn-primary">Frage senden</SubmitButton>
            </DialogActions>
          </ActionForm>
        )}
      </Dialog>
    </div>
  );
}
