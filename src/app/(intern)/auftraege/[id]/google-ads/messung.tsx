import Link from "next/link";
import { CHECK_RESULT, lookup } from "@/components/ads/labels";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionButton, ActionForm, CheckField, Field, SelectField, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { EmptyState, Explain, Section, State } from "@/components/ui/page";
import { addDays, formatDay, formatInstant, isoDay, toDay } from "@/lib/dates";
import { TASK_STATUS } from "@/lib/labels";
import { CHECK_KINDS } from "@/server/ads";
import { recordCheckAction, removeCheckAction, saveCheckAction } from "./actions";
import { loadChecks } from "./data";
import { Ids, type AreaProps } from "./shared";

// Prüfprotokoll der Conversion-Messung: Anrufe, Formulare, Käufe, Terminbuchungen – wer hat
// wann mit welchem Ergebnis geprüft, und welche Aufgabe folgt daraus.

type Check = Awaited<ReturnType<typeof loadChecks>>[number];

function CheckForm({ orderId, itemId, check }: { orderId: string; itemId: string; check?: Check }) {
  return (
    <ActionForm action={saveCheckAction} className="space-y-4">
      <Ids orderId={orderId} itemId={itemId} />
      {check && <input type="hidden" name="checkId" value={check.id} />}
      <SelectField label="Art" name="kind" defaultValue={check?.kind ?? CHECK_KINDS[0]} data-autofocus>
        {CHECK_KINDS.map((kind) => (
          <option key={kind}>{kind}</option>
        ))}
      </SelectField>
      <Field label="Was wird geprüft?" name="name" required maxLength={160} defaultValue={check?.name ?? ""} placeholder="z. B. Kontaktformular auf /kontakt löst die Conversion „Anfrage“ aus" />
      <TextArea label="Hinweise zur Prüfung" name="notes" rows={2} maxLength={1000} defaultValue={check?.notes ?? ""} />
      <DialogActions>
        <SubmitButton>{check ? "Prüfung speichern" : "Prüfung aufnehmen"}</SubmitButton>
      </DialogActions>
    </ActionForm>
  );
}

export async function MessungArea({ orderId, item, today, mayEdit, members }: AreaProps) {
  const checks = await loadChecks(orderId, item.id);
  const create = mayEdit ? (
    <Dialog trigger="Prüfung aufnehmen" triggerClassName={checks.length ? "btn btn-secondary btn-sm" : "btn btn-primary"} title="Prüfung ins Protokoll aufnehmen">
      <CheckForm orderId={orderId} itemId={item.id} />
    </Dialog>
  ) : null;
  const failed = checks.filter((c) => c.result === "FAILED").length;
  const open = checks.filter((c) => c.result === "OPEN").length;

  return (
    <Section
      title="Prüfprotokoll der Messung"
      description={checks.length ? `${checks.length - failed - open} von ${checks.length} Prüfungen bestanden${failed ? `, ${failed} fehlgeschlagen` : ""}${open ? `, ${open} offen` : ""}. Geprüft wird von Hand – das Protokoll hält fest, wer es wann getan hat.` : undefined}
      actions={checks.length ? create : undefined}
    >
      {checks.length === 0 ? (
        <EmptyState icon="check" title="Noch keine Prüfung im Protokoll" action={create}>
          Nehmen Sie jede Conversion auf, die gemessen werden soll: Anrufe, Formulare, Käufe, Terminbuchungen. Vor dem Start wird jede einmal ausgelöst und geprüft.
        </EmptyState>
      ) : (
        <ul className="border-t border-line">
          {checks.map((check) => {
            const result = lookup(CHECK_RESULT, check.result);
            return (
              <li key={check.id} id={`pruefung-${check.id}`} className="scroll-mt-24 grid gap-x-6 gap-y-2 border-b border-line py-4 md:grid-cols-[8rem_minmax(0,1fr)_auto]">
                <p className="label md:pt-0.5">{check.kind}</p>
                <div className="min-w-0">
                  <p className="font-medium [overflow-wrap:anywhere]">{check.name}</p>
                  <p className="mt-1 flex flex-wrap items-baseline gap-x-3 gap-y-1">
                    <State tone={result.tone}>{result.label}</State>
                    {check.checkedAt && (
                      <span className="text-sm text-ink-mute">
                        geprüft am <span className="num">{formatDay(toDay(check.checkedAt))}</span>
                        {check.checkedByLabel ? ` von ${check.checkedByLabel}` : ""}
                      </span>
                    )}
                  </p>
                  {check.notes && <p className="mt-1.5 whitespace-pre-line text-base text-ink-soft [overflow-wrap:anywhere]">{check.notes}</p>}
                  {check.followUpTask && (
                    <p className="mt-1.5 text-sm">
                      <span className="text-ink-mute">Folgeaufgabe: </span>
                      <Link href={`/auftraege/${orderId}/aufgaben?aufgabe=${check.followUpTask.id}#aufgabe-${check.followUpTask.id}`} className="link [overflow-wrap:anywhere]">
                        {check.followUpTask.title}
                      </Link>
                      <span className="text-ink-mute">
                        {" "}
                        · {TASK_STATUS[check.followUpTask.status]?.label ?? check.followUpTask.status}
                        {check.followUpTask.assignee ? ` · ${check.followUpTask.assignee.name}` : ""}
                        {check.followUpTask.dueDate ? ` · bis ${formatDay(check.followUpTask.dueDate)}` : ""}
                      </span>
                    </p>
                  )}
                  {check.history.length > 1 && (
                    <div className="mt-2">
                      <Explain summary={`Frühere Prüfungen (${check.history.length})`}>
                        <ul className="space-y-1">
                          {check.history.map((entry) => (
                            <li key={entry.id}>
                              <span className="num text-ink-mute">{formatInstant(entry.at)}</span> · {entry.summary}
                              {entry.actorLabel ? ` (${entry.actorLabel})` : ""}
                            </li>
                          ))}
                        </ul>
                      </Explain>
                    </div>
                  )}
                </div>
                {mayEdit && (
                  <div className="flex flex-wrap items-start gap-1">
                    <Dialog trigger="Ergebnis festhalten" triggerClassName="btn btn-secondary btn-sm" triggerLabel={`Ergebnis für „${check.name}“ festhalten`} title="Ergebnis der Prüfung" description={check.name}>
                      <ActionForm action={recordCheckAction} className="space-y-4">
                        <Ids orderId={orderId} />
                        <input type="hidden" name="checkId" value={check.id} />
                        <div className="grid gap-4 sm:grid-cols-2">
                          <SelectField label="Ergebnis" name="result" defaultValue={check.result === "OPEN" ? "OK" : check.result} data-autofocus>
                            <option value="OK">funktioniert</option>
                            <option value="FAILED">fehlgeschlagen</option>
                            <option value="OPEN">noch nicht geprüft</option>
                          </SelectField>
                          <Field label="Geprüft am" name="checkedAt" type="date" required defaultValue={isoDay(today)} max={isoDay(today)} />
                        </div>
                        <TextArea label="Beobachtung" name="notes" rows={3} maxLength={1000} defaultValue={check.notes} hint="Was wurde ausgelöst, was kam im Konto an?" />
                        <fieldset className="space-y-3 border-t border-line pt-3">
                          <CheckField name="followUp" label="Folgeaufgabe anlegen" hint="Zum Beispiel, wenn die Messung nicht funktioniert. Je Prüfung entsteht höchstens eine offene Folgeaufgabe." defaultChecked={false} />
                          <Field label="Aufgabe" name="followTitle" maxLength={160} placeholder={`Messung reparieren: ${check.name}`.slice(0, 120)} />
                          <div className="grid gap-4 sm:grid-cols-2">
                            <SelectField label="Zuständig" name="followAssignee" defaultValue="">
                              <option value="">noch offen</option>
                              {members.map((member) => (
                                <option key={member.id} value={member.id}>
                                  {member.name}
                                </option>
                              ))}
                            </SelectField>
                            <Field label="Fällig am" name="followDue" type="date" defaultValue={isoDay(addDays(today, 3))} min={isoDay(today)} />
                          </div>
                        </fieldset>
                        <DialogActions>
                          <SubmitButton>Ergebnis festhalten</SubmitButton>
                        </DialogActions>
                      </ActionForm>
                    </Dialog>
                    <Dialog trigger={<Icon name="edit" size={14} />} triggerClassName="btn btn-quiet btn-icon btn-sm" triggerLabel={`Prüfung „${check.name}“ bearbeiten`} title="Prüfung bearbeiten">
                      <CheckForm orderId={orderId} itemId={item.id} check={check} />
                    </Dialog>
                    <ActionButton action={removeCheckAction} fields={{ orderId, checkId: check.id }} className="btn btn-quiet btn-icon btn-sm" confirm={`Prüfung „${check.name}“ aus dem Protokoll entfernen?`} ariaLabel={`Prüfung „${check.name}“ entfernen`}>
                      <Icon name="trash" size={14} />
                    </ActionButton>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </Section>
  );
}
