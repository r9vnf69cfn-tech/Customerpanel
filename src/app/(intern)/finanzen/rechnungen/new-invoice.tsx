"use client";

import { useState } from "react";
import { DialogActions } from "@/components/ui/dialog";
import { ActionForm, SelectField, SubmitButton } from "@/components/ui/form";
import { createFreeDraftAction } from "../actions";

export interface NewInvoiceCompany {
  id: string;
  name: string;
  number: string;
  orders: { id: string; number: string; title: string }[];
}

/** Freie Rechnung ohne abrechenbare Position: Kunde wählen, auf Wunsch einem Auftrag zuordnen. */
export function NewInvoiceForm({ companies }: { companies: NewInvoiceCompany[] }) {
  const [companyId, setCompanyId] = useState("");
  const orders = companies.find((c) => c.id === companyId)?.orders ?? [];
  return (
    <ActionForm action={createFreeDraftAction} className="grid gap-4">
      <SelectField label="Kunde" name="companyId" required value={companyId} onChange={(e) => setCompanyId(e.target.value)} data-autofocus>
        <option value="">Bitte wählen …</option>
        {companies.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name} ({c.number})
          </option>
        ))}
      </SelectField>
      <SelectField
        key={companyId}
        label="Auftrag"
        name="orderId"
        defaultValue=""
        disabled={!companyId || orders.length === 0}
        hint={!companyId ? "Erst den Kunden wählen." : orders.length === 0 ? "Für diesen Kunden gibt es keinen Auftrag – die Rechnung bleibt ohne Auftragsbezug." : "Mit Auftrag erscheint die Rechnung in dessen Akte und zählt zu dessen Umsatz."}
      >
        <option value="">Ohne Bezug zu einem Auftrag</option>
        {orders.map((o) => (
          <option key={o.id} value={o.id}>
            {o.number} · {o.title}
          </option>
        ))}
      </SelectField>
      <p className="text-sm text-ink-mute">Es entsteht ein leerer Entwurf. Vereinbarte Leistungen rechnen Sie besser über „Rechnung vorbereiten“ in der Übersicht ab – dann bleibt der Bezug zum Auftrag erhalten.</p>
      <DialogActions>
        <SubmitButton pendingLabel="Legt an …">Entwurf anlegen</SubmitButton>
      </DialogActions>
    </ActionForm>
  );
}
