import { DialogActions } from "@/components/ui/dialog";
import { ActionForm, CheckField, Field, SelectField, SubmitButton, TextArea } from "@/components/ui/form";
import type { FormActionFn } from "@/lib/action-types";

export interface MeetingFormValues {
  meetingId?: string;
  title: string;
  day: string;
  time: string;
  duration: number;
  location: string;
  userIds: string[];
  contactIds: string[];
  agenda: string[];
  customerVisible: boolean;
  ownerUserId?: string | null;
}

const DURATIONS = [15, 30, 45, 60, 90, 120, 180, 240];

/** Formular für „Besprechung planen“ und „Besprechung ändern“. */
export function MeetingForm({
  action,
  values,
  staff,
  contacts,
  targets,
  defaultTarget,
  submit,
}: {
  action: FormActionFn;
  values: MeetingFormValues;
  staff: { id: string; name: string }[];
  /** Kontakte des Kunden – nur beim Ändern, wenn der Bezug feststeht. */
  contacts?: { id: string; name: string; position: string | null }[];
  /** Auswahl des Bezugs – nur beim Planen. */
  targets?: { orders: { id: string; label: string }[]; companies: { id: string; label: string }[] };
  defaultTarget?: string;
  submit: string;
}) {
  const durations = DURATIONS.includes(values.duration) ? DURATIONS : [...DURATIONS, values.duration].sort((a, b) => a - b);
  return (
    <ActionForm action={action} className="space-y-4">
      {values.meetingId && <input type="hidden" name="meetingId" value={values.meetingId} />}
      <Field label="Titel" name="title" required maxLength={160} defaultValue={values.title} autoComplete="off" data-autofocus />
      {targets && (
        <SelectField label="Auftrag oder Kunde" name="target" defaultValue={defaultTarget ?? ""} hint="Ohne Bezug bleibt die Besprechung intern.">
          <option value="">Ohne Bezug (intern)</option>
          {targets.orders.length > 0 && (
            <optgroup label="Aufträge">
              {targets.orders.map((o) => (
                <option key={o.id} value={`o:${o.id}`}>
                  {o.label}
                </option>
              ))}
            </optgroup>
          )}
          {targets.companies.length > 0 && (
            <optgroup label="Kunden">
              {targets.companies.map((c) => (
                <option key={c.id} value={`c:${c.id}`}>
                  {c.label}
                </option>
              ))}
            </optgroup>
          )}
        </SelectField>
      )}
      <div className="grid gap-4 sm:grid-cols-3">
        <Field label="Datum" name="day" type="date" required defaultValue={values.day} />
        <Field label="Uhrzeit" name="time" type="time" required defaultValue={values.time} step={300} />
        <SelectField label="Dauer" name="duration" defaultValue={String(values.duration)}>
          {durations.map((d) => (
            <option key={d} value={d}>
              {d < 60 ? `${d} Minuten` : d % 60 === 0 ? `${d / 60} ${d === 60 ? "Stunde" : "Stunden"}` : `${Math.floor(d / 60)} Std. ${d % 60} Min.`}
            </option>
          ))}
        </SelectField>
      </div>
      <Field label="Ort" name="location" maxLength={200} defaultValue={values.location} placeholder="Videotermin, vor Ort, Telefon" autoComplete="off" />
      {contacts && contacts.length > 0 && (
        <fieldset>
          <legend className="mb-1.5 text-sm font-medium text-ink-soft">Teilnehmende des Kunden</legend>
          <div className="grid gap-x-6 gap-y-1.5 sm:grid-cols-2">
            {contacts.map((c) => (
              <CheckField key={c.id} label={c.name} hint={c.position ?? undefined} name="contactIds[]" value={c.id} defaultChecked={values.contactIds.includes(c.id)} />
            ))}
          </div>
        </fieldset>
      )}
      <fieldset>
        <legend className="mb-1.5 text-sm font-medium text-ink-soft">Teilnehmende der Agentur</legend>
        <div className="grid gap-x-6 gap-y-1.5 sm:grid-cols-2">
          {staff.map((u) => (
            <CheckField key={u.id} label={u.name} name="userIds[]" value={u.id} defaultChecked={values.userIds.includes(u.id)} />
          ))}
        </div>
      </fieldset>
      {values.meetingId && (
        <SelectField label="Verantwortlich" name="ownerUserId" defaultValue={values.ownerUserId ?? ""}>
          {staff.map((u) => (
            <option key={u.id} value={u.id}>
              {u.name}
            </option>
          ))}
        </SelectField>
      )}
      <TextArea label="Gesprächspunkte" name="agenda" rows={4} defaultValue={values.agenda.join("\n")} hint="Ein Punkt je Zeile." />
      <CheckField label="Im Kundenportal als Termin zeigen" hint="Titel, Zeit und Ort – ohne Gesprächspunkte. Nur bei Besprechungen mit Auftrag oder Kunde." name="customerVisible" defaultChecked={values.customerVisible} />
      <DialogActions>
        <SubmitButton>{submit}</SubmitButton>
      </DialogActions>
    </ActionForm>
  );
}
