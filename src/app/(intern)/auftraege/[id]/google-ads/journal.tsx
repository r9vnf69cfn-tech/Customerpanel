import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionForm, Field, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { EmptyState, Section, State } from "@/components/ui/page";
import { addDays, formatDay, isoDay, relativeDay, toDay } from "@/lib/dates";
import { db } from "@/lib/db";
import { evaluateOptimizationAction, saveOptimizationAction } from "./actions";
import { Ids, type AreaProps } from "./shared";

// Optimierungsjournal: was wurde geändert, mit welcher Erwartung, wann wird ausgewertet und
// was kam heraus. Fällige Auswertungen stehen oben.

type Entry = Awaited<ReturnType<typeof loadJournal>>[number];

async function loadJournal(itemId: string) {
  return db.optimizationEntry.findMany({ where: { orderItemId: itemId }, orderBy: [{ date: "desc" }, { createdAt: "desc" }], take: 200 });
}

function EntryForm({ orderId, itemId, today, entry }: { orderId: string; itemId: string; today: Date; entry?: Entry }) {
  return (
    <ActionForm action={saveOptimizationAction} className="space-y-4">
      <Ids orderId={orderId} itemId={itemId} />
      {entry && <input type="hidden" name="entryId" value={entry.id} />}
      <TextArea label="Was wurde geändert?" name="change" required rows={2} maxLength={1000} defaultValue={entry?.change ?? ""} placeholder="z. B. Gebotsstrategie auf „Conversions maximieren“ umgestellt" data-autofocus />
      <TextArea label="Hypothese" name="hypothesis" rows={2} maxLength={1000} defaultValue={entry?.hypothesis ?? ""} hint="Was soll sich dadurch ändern – und woran ist das zu erkennen?" />
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Geändert am" name="date" type="date" required defaultValue={isoDay(entry?.date ?? today)} max={isoDay(today)} />
        <Field label="Auswerten am" name="evaluateOn" type="date" defaultValue={entry ? isoDay(entry.evaluateOn) : isoDay(addDays(today, 14))} />
      </div>
      <p className="text-sm text-ink-mute">Das Journal dokumentiert Änderungen, die im Werbekonto von Hand vorgenommen wurden. Es löst dort nichts aus.</p>
      <DialogActions>
        <SubmitButton>{entry ? "Eintrag speichern" : "Im Journal festhalten"}</SubmitButton>
      </DialogActions>
    </ActionForm>
  );
}

export async function JournalArea({ orderId, item, today, mayEdit }: AreaProps) {
  const entries = await loadJournal(item.id);
  const isDue = (entry: Entry) => !entry.result && !!entry.evaluateOn && entry.evaluateOn.getTime() <= today.getTime();
  const sorted = [...entries.filter(isDue), ...entries.filter((e) => !isDue(e))];
  const due = entries.filter(isDue).length;
  const create = mayEdit ? (
    <Dialog trigger="Änderung festhalten" triggerClassName={entries.length ? "btn btn-secondary btn-sm" : "btn btn-primary"} title="Änderung im Journal festhalten">
      <EntryForm orderId={orderId} itemId={item.id} today={today} />
    </Dialog>
  ) : null;

  return (
    <Section title="Optimierungsjournal" description={entries.length ? (due ? `${due} ${due === 1 ? "Auswertung ist" : "Auswertungen sind"} fällig.` : "Keine Auswertung fällig.") : undefined} actions={entries.length ? create : undefined}>
      {entries.length === 0 ? (
        <EmptyState icon="note" title="Noch kein Eintrag im Journal" action={create}>
          Halten Sie jede Änderung am Konto mit ihrer Hypothese und einem Auswertungstermin fest. So bleibt nachvollziehbar, was gewirkt hat.
        </EmptyState>
      ) : (
        <ol className="border-t border-line">
          {sorted.map((entry) => {
            const dueNow = isDue(entry);
            return (
              <li key={entry.id} id={`eintrag-${entry.id}`} className="scroll-mt-24 grid gap-x-6 gap-y-2 border-b border-line py-4 md:grid-cols-[7rem_minmax(0,1fr)_auto]">
                <div>
                  <p className="num text-base">{formatDay(entry.date)}</p>
                  {entry.authorLabel && <p className="text-xs text-ink-mute [overflow-wrap:anywhere]">{entry.authorLabel}</p>}
                </div>
                <div className="min-w-0 space-y-2">
                  <p className="whitespace-pre-line font-medium [overflow-wrap:anywhere]">{entry.change}</p>
                  <div>
                    <p className="label">Hypothese</p>
                    <p className="mt-0.5 whitespace-pre-line text-base text-ink-soft [overflow-wrap:anywhere]">{entry.hypothesis || "–"}</p>
                  </div>
                  <div>
                    <p className="label">Ergebnis</p>
                    {entry.result ? (
                      <>
                        <p className="mt-0.5 whitespace-pre-line text-base [overflow-wrap:anywhere]">{entry.result}</p>
                        {entry.evaluatedAt && <p className="text-xs text-ink-mute">Ausgewertet am {formatDay(toDay(entry.evaluatedAt))}</p>}
                      </>
                    ) : dueNow ? (
                      <p className="mt-0.5">
                        <State tone="warn">Auswertung fällig</State> <span className="text-sm text-ink-mute">{relativeDay(entry.evaluateOn, today)}</span>
                      </p>
                    ) : (
                      <p className="mt-0.5 text-base text-ink-mute">{entry.evaluateOn ? `Auswertung am ${formatDay(entry.evaluateOn)} (${relativeDay(entry.evaluateOn, today)})` : "Kein Auswertungstermin gesetzt."}</p>
                    )}
                  </div>
                </div>
                {mayEdit && (
                  <div className="flex flex-wrap items-start gap-1">
                    <Dialog trigger={entry.result ? "Ergebnis ändern" : "Auswertung festhalten"} triggerClassName={`btn btn-sm ${dueNow ? "btn-primary" : entry.result ? "btn-quiet" : "btn-secondary"}`} title="Auswertung festhalten" description={entry.change}>
                      <ActionForm action={evaluateOptimizationAction} className="space-y-4">
                        <Ids orderId={orderId} />
                        <input type="hidden" name="entryId" value={entry.id} />
                        {entry.hypothesis && <p className="text-base text-ink-soft">Hypothese: {entry.hypothesis}</p>}
                        <TextArea label="Ergebnis" name="result" required rows={3} maxLength={1000} defaultValue={entry.result ?? ""} hint="Mit Zeitraum und Quelle der Zahlen, auf die Sie sich stützen." data-autofocus />
                        <DialogActions>
                          <SubmitButton>Auswertung festhalten</SubmitButton>
                        </DialogActions>
                      </ActionForm>
                    </Dialog>
                    <Dialog trigger={<Icon name="edit" size={14} />} triggerClassName="btn btn-quiet btn-icon btn-sm" triggerLabel={`Eintrag vom ${formatDay(entry.date)} bearbeiten`} title="Eintrag bearbeiten">
                      <EntryForm orderId={orderId} itemId={item.id} today={today} entry={entry} />
                    </Dialog>
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      )}
    </Section>
  );
}
