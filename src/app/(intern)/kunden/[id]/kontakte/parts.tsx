import { CheckField, Field, SelectField, TextArea } from "@/components/ui/form";

export const RIGHTS = [
  { key: "portalAccess", label: "Portal", long: "Zugang zum Auftrag im Portal", hint: "Ohne Zugang sieht der Kontakt diesen Auftrag im Portal nicht." },
  { key: "canProvideMaterial", label: "Material", long: "Material liefern", hint: "Briefing ausfüllen, Dateien hochladen, Rückfragen beantworten." },
  { key: "canApprove", label: "Freigabe", long: "Ergebnisse freigeben", hint: "Entwürfe freigeben oder Änderungen verlangen." },
  { key: "canApproveBudget", label: "Budget", long: "Budget freigeben", hint: "Angebote, Nachträge und zusätzliches Budget bestätigen." },
  { key: "receivesInvoices", label: "Rechnungen", long: "Rechnungen erhalten", hint: "Rechnungen sehen, herunterladen und per E-Mail bekommen." },
  { key: "seesReports", label: "Berichte", long: "Berichte sehen", hint: "Monatsberichte und Auswertungen." },
] as const;

export type RightKey = (typeof RIGHTS)[number]["key"];
export type RightsRow = Record<RightKey, boolean> & { roleLabel: string | null };

/** Vorgabe für einen neu zugeordneten Kontakt: sieht den Auftrag, liefert Material, sieht Berichte. */
export const DEFAULT_RIGHTS: RightsRow = { roleLabel: null, portalAccess: true, canProvideMaterial: true, canApprove: false, canApproveBudget: false, receivesInvoices: false, seesReports: true };

/** Felder für einen Ansprechpartner – gleich beim Anlegen und beim Bearbeiten. */
export function ContactFields({
  contact,
  loginActive,
}: {
  contact?: { salutation: string | null; firstName: string; lastName: string; position: string | null; email: string | null; phone: string | null; mobile: string | null; responsibilities: string[]; notes: string | null; isPrimary: boolean };
  /** Die E-Mail-Adresse ist die Anmeldung eines aktiven Portalzugangs. */
  loginActive?: boolean;
}) {
  return (
    <>
      <SelectField label="Anrede" name="salutation" defaultValue={contact?.salutation ?? ""} className="sm:col-span-2">
        <option value="">Keine</option>
        <option value="Frau">Frau</option>
        <option value="Herr">Herr</option>
      </SelectField>
      <Field label="Vorname" name="firstName" defaultValue={contact?.firstName ?? ""} maxLength={80} className="sm:col-span-2" autoComplete="off" data-autofocus />
      <Field label="Nachname" name="lastName" defaultValue={contact?.lastName ?? ""} required maxLength={80} className="sm:col-span-2" autoComplete="off" />
      <Field label="Position" name="position" defaultValue={contact?.position ?? ""} maxLength={120} className="sm:col-span-3" placeholder="z. B. Geschäftsführung" />
      <Field
        label="E-Mail"
        name="email"
        type="email"
        defaultValue={contact?.email ?? ""}
        maxLength={200}
        className="sm:col-span-3"
        autoComplete="off"
        readOnly={loginActive}
        hint={loginActive ? "Ist die Anmeldung im Portal. Zum Ändern zuerst den Zugang sperren." : "Wird die Anmeldung im Kundenportal."}
      />
      <Field label="Telefon" name="phone" defaultValue={contact?.phone ?? ""} maxLength={40} className="sm:col-span-3" inputMode="tel" autoComplete="off" />
      <Field label="Mobil" name="mobile" defaultValue={contact?.mobile ?? ""} maxLength={40} className="sm:col-span-3" inputMode="tel" autoComplete="off" />
      <Field label="Zuständig für" name="responsibilities" defaultValue={contact?.responsibilities.join(", ") ?? ""} maxLength={400} className="sm:col-span-6" hint="Mit Komma getrennt, z. B. Marketing, Fotos, Buchhaltung." />
      <TextArea label="Interne Notiz" name="notes" defaultValue={contact?.notes ?? ""} rows={2} maxLength={2000} className="sm:col-span-6" hint="Nur für die Agentur sichtbar. Keine Passwörter." />
      <CheckField label="Hauptansprechpartner" name="isPrimary" defaultChecked={contact?.isPrimary ?? false} disabled={contact?.isPrimary} className="sm:col-span-6" hint={contact?.isPrimary ? "Um das zu ändern, einen anderen Kontakt zum Hauptansprechpartner machen." : "Erste Adresse für Angebote und allgemeine Abstimmung."} />
    </>
  );
}

/** Ankreuzfelder für die Befugnisse eines Kontakts in einem Auftrag. */
export function RightsFields({ rights }: { rights: RightsRow }) {
  return (
    <>
      <Field label="Rolle in diesem Auftrag" name="roleLabel" defaultValue={rights.roleLabel ?? ""} maxLength={80} placeholder="z. B. Projektleitung beim Kunden" hint="Erscheint in der Zuordnung neben dem Namen." />
      <div className="space-y-2.5 border-t border-line pt-3.5">
        {RIGHTS.map((right) => (
          <CheckField key={right.key} name={right.key} label={right.long} hint={right.hint} defaultChecked={rights[right.key]} />
        ))}
      </div>
    </>
  );
}
