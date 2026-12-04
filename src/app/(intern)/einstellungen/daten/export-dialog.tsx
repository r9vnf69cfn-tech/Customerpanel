"use client";

import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionForm, CheckField, SubmitButton } from "@/components/ui/form";
import { createCustomerExportAction } from "./actions";

/** Fragt den Umfang ab und erstellt den Export. Die Datei erscheint danach unter „Erstellte Exporte“. */
export function ExportDialog({ companyId, companyName, triggerClassName = "btn btn-secondary btn-sm", trigger = "Export erstellen" }: { companyId: string; companyName: string; triggerClassName?: string; trigger?: string }) {
  return (
    <Dialog trigger={trigger} triggerClassName={triggerClassName} triggerLabel={`Export für ${companyName} erstellen`} title="Kundenexport erstellen" description={companyName}>
      <ActionForm action={createCustomerExportAction} className="grid gap-4">
        <input type="hidden" name="companyId" value={companyId} />
        <p className="text-sm text-ink-soft">
          Das Archiv enthält Stammdaten, Ansprechpartner, Aufträge, Verlauf, Angebote, Verträge, ausgestellte Belege und Zahlungen als CSV und JSON. Nur Sie können die Datei abrufen; der Export steht im Protokoll.
        </p>
        <CheckField name="files" defaultChecked data-autofocus label="Originaldateien und Beleg-PDFs beilegen" hint="Ohne Haken enthält das Archiv nur die Dateiliste." />
        <CheckField name="internal" label="Interne Notizen, internen Verlauf und interne Dateien einschließen" hint="Nicht für die Übergabe an den Kunden. Kostensätze und Kalkulation sind nie enthalten." />
        <DialogActions>
          <SubmitButton pendingLabel="Export wird erstellt …">Export erstellen</SubmitButton>
        </DialogActions>
      </ActionForm>
    </Dialog>
  );
}
