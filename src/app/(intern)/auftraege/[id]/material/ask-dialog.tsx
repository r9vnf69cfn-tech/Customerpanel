import type { ReactNode } from "react";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionForm, Field, SelectField, SubmitButton, TextArea } from "@/components/ui/form";
import { askQueryAction } from "./actions";

export interface AskOptions {
  orderId: string;
  /** Kontakte des Auftrags; ohne Portalzugang können sie dort nicht antworten. */
  contacts: { id: string; name: string; role: string | null; portal: boolean }[];
  team: { id: string; name: string }[];
  materials: { id: string; title: string }[];
  tasks: { id: string; title: string }[];
  items: { id: string; title: string }[];
  testMode: boolean;
}

/**
 * „Rückfrage stellen“: an einen Kontakt des Kunden oder an eine Kollegin, mit Frist und Bezug.
 * Mit `briefing` bezieht sie sich auf genau eine Briefingantwort – im Portal öffnet der Verweis
 * dieses Feld.
 */
export function AskDialog({
  options,
  trigger,
  triggerClassName = "btn btn-quiet btn-sm",
  title = "Rückfrage stellen",
  subject,
  defaultTo,
  defaultRef,
  briefing,
}: {
  options: AskOptions;
  trigger: ReactNode;
  triggerClassName?: string;
  title?: string;
  subject?: string;
  defaultTo?: string;
  defaultRef?: string;
  briefing?: { briefingId: string; questionKey: string; label: string };
}) {
  const firstContact = options.contacts.find((c) => c.portal);
  return (
    <Dialog trigger={trigger} triggerClassName={triggerClassName} title={title} description={briefing ? `Zur Briefingantwort „${briefing.label}“` : "Der Empfänger sieht Frage, Frist und Bezug und antwortet an derselben Stelle."} wide>
      <ActionForm action={askQueryAction} className="grid gap-4 sm:grid-cols-2" resetOnSuccess>
        <input type="hidden" name="orderId" value={options.orderId} />
        {briefing && (
          <>
            <input type="hidden" name="briefingId" value={briefing.briefingId} />
            <input type="hidden" name="questionKey" value={briefing.questionKey} />
          </>
        )}
        <SelectField label="An wen" name="to" required defaultValue={defaultTo ?? (firstContact ? `k:${firstContact.id}` : "")}>
          {!defaultTo && !firstContact && <option value="">Bitte wählen</option>}
          {options.contacts.length > 0 && (
            <optgroup label="Beim Kunden">
              {options.contacts.map((c) => (
                <option key={c.id} value={`k:${c.id}`} disabled={!c.portal}>
                  {c.name}
                  {c.role ? ` – ${c.role}` : ""}
                  {c.portal ? "" : " (kein Portalzugang)"}
                </option>
              ))}
            </optgroup>
          )}
          {options.team.length > 0 && (
            <optgroup label="In der Agentur">
              {options.team.map((u) => (
                <option key={u.id} value={`u:${u.id}`}>
                  {u.name}
                </option>
              ))}
            </optgroup>
          )}
        </SelectField>
        <Field label="Antwort bis" name="dueDate" type="date" hint="Erscheint zum Termin in „Heute“." />
        <Field label="Betreff" name="subject" required maxLength={160} defaultValue={subject} className="sm:col-span-2" data-autofocus />
        <TextArea label="Frage" name="body" required rows={4} maxLength={4000} className="sm:col-span-2" />
        {!briefing && (
          <SelectField label="Bezug" name="ref" defaultValue={defaultRef ?? ""}>
            <option value="">Ohne Bezug</option>
            {options.materials.length > 0 && (
              <optgroup label="Material">
                {options.materials.map((m) => (
                  <option key={m.id} value={`m:${m.id}`}>
                    {m.title}
                  </option>
                ))}
              </optgroup>
            )}
            {options.items.length > 0 && (
              <optgroup label="Leistung">
                {options.items.map((i) => (
                  <option key={i.id} value={`i:${i.id}`}>
                    {i.title}
                  </option>
                ))}
              </optgroup>
            )}
            {options.tasks.length > 0 && (
              <optgroup label="Aufgabe (nur intern sichtbar)">
                {options.tasks.map((t) => (
                  <option key={t.id} value={`t:${t.id}`}>
                    {t.title}
                  </option>
                ))}
              </optgroup>
            )}
          </SelectField>
        )}
        {options.tasks.length > 0 && (
          <SelectField label="Wartet auf die Antwort" name="blocksTaskId" defaultValue="" hint="Die Aufgabe gilt als blockiert, bis die Rückfrage beantwortet ist." className={briefing ? "sm:col-span-2" : undefined}>
            <option value="">Keine Aufgabe</option>
            {options.tasks.map((t) => (
              <option key={t.id} value={t.id}>
                {t.title}
              </option>
            ))}
          </SelectField>
        )}
        <p className="text-xs text-ink-mute sm:col-span-2">
          Kontakte des Kunden erhalten die Rückfrage per E-Mail und im Portal{options.testMode ? " – im Testbetrieb landet die Nachricht im Testpostfach" : ""}. Rückfragen an Kolleginnen und Kollegen bleiben intern.
        </p>
        <div className="sm:col-span-2">
          <DialogActions>
            <SubmitButton pendingLabel="Wird gestellt …">Rückfrage stellen</SubmitButton>
          </DialogActions>
        </div>
      </ActionForm>
    </Dialog>
  );
}
