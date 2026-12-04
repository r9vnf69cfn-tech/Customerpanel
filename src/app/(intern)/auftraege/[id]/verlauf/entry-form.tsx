"use client";

import { useState } from "react";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionForm, Field, SelectField, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { addEntryAction } from "./actions";

const TYPES: { value: string; label: string; title: string; body: string }[] = [
  { value: "NOTE", label: "Notiz", title: "Worum geht es?", body: "Notiz" },
  { value: "CALL", label: "Telefonat", title: "Mit wem, worüber?", body: "Was wurde besprochen?" },
  { value: "MEETING", label: "Besprechung", title: "Welche Besprechung?", body: "Ergebnisse" },
  { value: "DECISION", label: "Entscheidung", title: "Was wurde entschieden?", body: "Begründung, wer hat entschieden?" },
  { value: "COMMITMENT", label: "Zusage", title: "Was ist zugesagt?", body: "Einzelheiten" },
  { value: "CUSTOMER_REQUEST", label: "Kundenwunsch", title: "Was wünscht sich der Kunde?", body: "Einzelheiten, Anlass" },
];

/**
 * „Eintrag schreiben“: Notiz, Telefonat, Besprechung, Entscheidung, Zusage oder Kundenwunsch.
 * Eine Zusage braucht Termin und Zuständigen. Neue Einträge sind intern.
 */
export function EntryDialog({ orderId, team, selfId, defaultDue }: { orderId: string; team: { id: string; name: string }[]; selfId: string; defaultDue: string }) {
  const [type, setType] = useState("NOTE");
  const current = TYPES.find((t) => t.value === type) ?? TYPES[0];
  return (
    <Dialog trigger={<><Icon name="plus" size={12} /> Eintrag schreiben</>} triggerClassName="btn btn-primary btn-sm" title="Eintrag schreiben" description="Neue Einträge sind intern. Für den Kunden sichtbar wird ein Eintrag nur, wenn Sie ihn danach bewusst freigeben." wide onOpenChange={(open) => !open && setType("NOTE")}>
      <ActionForm action={addEntryAction} className="grid gap-4 sm:grid-cols-2">
        <input type="hidden" name="orderId" value={orderId} />
        <SelectField label="Art" name="type" value={type} onChange={(event) => setType(event.target.value)} className="sm:col-span-2">
          {TYPES.map((t) => (
            <option key={t.value} value={t.value}>
              {t.label}
            </option>
          ))}
        </SelectField>
        <Field label={current.title} name="title" required maxLength={200} className="sm:col-span-2" data-autofocus />
        <TextArea label={current.body} name="body" rows={5} maxLength={4000} className="sm:col-span-2" />
        {type === "COMMITMENT" && (
          <>
            <Field label="Zugesagt bis" name="dueDate" type="date" required defaultValue={defaultDue} hint="Erscheint zum Termin in „Heute“." />
            <SelectField label="Zuständig" name="ownerUserId" defaultValue={selfId}>
              {team.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.name}
                </option>
              ))}
            </SelectField>
          </>
        )}
        {type === "CUSTOMER_REQUEST" && <p className="text-sm text-ink-mute sm:col-span-2">Aus einem Kundenwunsch lässt sich danach ein Nachtrag anlegen – der Wunsch bleibt damit verknüpft.</p>}
        <div className="sm:col-span-2">
          <DialogActions>
            <SubmitButton pendingLabel="Speichert …">{type === "COMMITMENT" ? "Zusage festhalten" : "Im Verlauf festhalten"}</SubmitButton>
          </DialogActions>
        </div>
      </ActionForm>
    </Dialog>
  );
}
