"use client";

import Link from "next/link";
import { useState } from "react";
import { FileInput } from "@/components/ui/file-input";
import { ActionForm, Field, SelectField, SubmitButton, TextArea } from "@/components/ui/form";
import { TICKET_PRIORITY } from "@/lib/labels";
import { createTicketAction } from "../actions";

interface Option {
  id: string;
  label: string;
  companyId: string;
}

/** Formular für ein neues Ticket. Auftrag, Website und Kontakt richten sich nach dem gewählten Kunden. */
export function NewTicketForm({ companies, orders, sites, contacts, staff, defaultCompanyId, me }: { companies: { id: string; name: string }[]; orders: Option[]; sites: Option[]; contacts: Option[]; staff: { id: string; name: string }[]; defaultCompanyId: string; me: string }) {
  const [companyId, setCompanyId] = useState(defaultCompanyId);
  const [orderId, setOrderId] = useState("");
  const of = (list: Option[]) => list.filter((o) => o.companyId === companyId);
  const companyOrders = of(orders);
  const companySites = of(sites);
  const companyContacts = of(contacts);
  return (
    <ActionForm action={createTicketAction} className="grid gap-4 sm:grid-cols-2">
      <SelectField
        label="Kunde"
        name="companyId"
        required
        value={companyId}
        onChange={(e) => {
          setCompanyId(e.target.value);
          setOrderId("");
        }}
        className="sm:col-span-2"
      >
        <option value="">Bitte wählen</option>
        {companies.map((c) => (
          <option key={c.id} value={c.id}>{c.name}</option>
        ))}
      </SelectField>
      <Field label="Anliegen in einer Zeile" name="title" required maxLength={160} placeholder="z. B. Kontaktformular sendet nicht" className="sm:col-span-2" />
      <TextArea label="Beschreibung" name="description" rows={5} maxLength={5000} className="sm:col-span-2" hint="Was wurde beobachtet, was wird erwartet?" />
      <Field label="Betroffene Adresse" name="url" maxLength={500} placeholder="www.firma.example/kontakt" inputMode="url" className="sm:col-span-2" />
      <SelectField label="Betreute Website" name="managedSiteId" defaultValue="" key={`site-${companyId}`} disabled={!companyId} hint={companyId && companySites.length === 0 ? "Für diesen Kunden ist keine Website in der Pflege." : undefined}>
        <option value="">Keine</option>
        {companySites.map((s) => (
          <option key={s.id} value={s.id}>{s.label}</option>
        ))}
      </SelectField>
      <SelectField label="Auftrag" name="orderId" value={orderId} onChange={(e) => setOrderId(e.target.value)} disabled={!companyId} hint="Leer: der Auftrag der betreuten Website.">
        <option value="">Kein Auftrag gewählt</option>
        {companyOrders.map((o) => (
          <option key={o.id} value={o.id}>{o.label}</option>
        ))}
      </SelectField>
      <SelectField label="Gemeldet von" name="reporterContactId" defaultValue="" key={`contact-${companyId}`} disabled={!companyId} hint="An diese Person gehen Antworten per E-Mail.">
        <option value="">Niemand bestimmtes</option>
        {companyContacts.map((c) => (
          <option key={c.id} value={c.id}>{c.label}</option>
        ))}
      </SelectField>
      <SelectField label="Priorität" name="priority" defaultValue="NORMAL">
        {Object.entries(TICKET_PRIORITY).map(([value, p]) => (
          <option key={value} value={value}>{p.label}</option>
        ))}
      </SelectField>
      <SelectField label="Zuständig" name="assigneeId" defaultValue={me} className="sm:col-span-2">
        <option value="">Noch niemand</option>
        {staff.map((u) => (
          <option key={u.id} value={u.id}>{u.name}</option>
        ))}
      </SelectField>
      {companyId && (
        <div className="sm:col-span-2">
          <FileInput key={`${companyId}-${orderId}`} name="screenshotFileId" label="Bildschirmfoto" accept="image/*,application/pdf" hint="Bild oder PDF. Wird am Ticket abgelegt." {...(orderId ? { orderId } : { companyId })} category="SCREENSHOT" />
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2 sm:col-span-2">
        <SubmitButton>Ticket anlegen</SubmitButton>
        <Link href="/support" className="btn btn-quiet">Abbrechen</Link>
      </div>
    </ActionForm>
  );
}
