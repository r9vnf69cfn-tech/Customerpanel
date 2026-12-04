"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { DialogActions } from "@/components/ui/dialog";
import { ActionForm, CheckField, Field, SelectField, SubmitButton, useFormState } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { COMPANY_STATUS } from "@/lib/labels";
import { createCompanyAction } from "./actions";

interface Hit {
  id: string;
  number: string;
  name: string;
  status: string;
  reasons: string[];
}

/** Prüft nach einer abgelehnten Anlage sofort noch einmal auf ähnliche Kunden (falls der Hinweis noch nicht sichtbar war). */
function RecheckOnError({ onError }: { onError: () => void }) {
  const state = useFormState();
  const failed = !!state.result && !state.result.ok;
  useEffect(() => {
    if (failed) onError();
  }, [failed, onError, state.result]);
  return null;
}

/**
 * „Kunde anlegen“. Während Name, Website oder E-Mail eingegeben werden, sucht das Formular nach
 * Kunden, die es schon gibt. Bei Treffern muss bewusst bestätigt werden, dass ein neuer Kunde
 * gemeint ist – der Server prüft dasselbe noch einmal.
 */
export function NewCompanyForm({ staff, currentUserId }: { staff: { id: string; name: string }[]; currentUserId: string }) {
  const values = useRef({ name: "", website: "", email: "" });
  const timer = useRef<number | undefined>(undefined);
  const request = useRef(0);
  const [hits, setHits] = useState<Hit[]>([]);

  const lookup = useCallback(async () => {
    const { name, website, email } = values.current;
    if (name.trim().length < 3 && !website.trim() && !email.includes("@")) {
      setHits([]);
      return;
    }
    const id = ++request.current;
    try {
      const response = await fetch(`/kunden/dubletten?${new URLSearchParams({ name, website, email })}`, { headers: { accept: "application/json" } });
      if (!response.ok) return;
      const data = (await response.json()) as { hits: Hit[] };
      // Nur die Antwort auf die jüngste Eingabe zählt.
      if (id === request.current) setHits(data.hits);
    } catch {
      /* Ohne Verbindung entfällt der Hinweis; der Server prüft beim Anlegen erneut. */
    }
  }, []);

  const changed = (key: "name" | "website" | "email", value: string) => {
    values.current[key] = value;
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(lookup, 350);
  };

  useEffect(() => () => window.clearTimeout(timer.current), []);

  return (
    <ActionForm action={createCompanyAction} className="grid gap-x-4 gap-y-4 sm:grid-cols-6">
      <RecheckOnError onError={lookup} />
      <Field label="Firma" name="name" required maxLength={160} className="sm:col-span-4" data-autofocus autoComplete="off" onChange={(e) => changed("name", e.target.value)} />
      <Field label="Branche" name="industry" maxLength={120} className="sm:col-span-2" />
      <Field label="Website" name="website" maxLength={300} placeholder="beispiel.example" className="sm:col-span-3" inputMode="url" autoComplete="off" onChange={(e) => changed("website", e.target.value)} />
      <SelectField label="Betreuung durch" name="accountManagerId" defaultValue={staff.some((s) => s.id === currentUserId) ? currentUserId : ""} className="sm:col-span-3">
        <option value="">Noch niemand</option>
        {staff.map((person) => (
          <option key={person.id} value={person.id}>
            {person.name}
          </option>
        ))}
      </SelectField>

      <p className="label border-t border-line pt-3 sm:col-span-6">Erster Ansprechpartner (optional)</p>
      <SelectField label="Anrede" name="contactSalutation" defaultValue="" className="sm:col-span-2">
        <option value="">Keine</option>
        <option value="Frau">Frau</option>
        <option value="Herr">Herr</option>
      </SelectField>
      <Field label="Vorname" name="contactFirstName" maxLength={80} className="sm:col-span-2" autoComplete="off" />
      <Field label="Nachname" name="contactLastName" maxLength={80} className="sm:col-span-2" autoComplete="off" />
      <Field label="E-Mail" name="contactEmail" type="email" maxLength={200} className="sm:col-span-3" autoComplete="off" onChange={(e) => changed("email", e.target.value)} />
      <Field label="Telefon" name="contactPhone" maxLength={40} className="sm:col-span-3" inputMode="tel" autoComplete="off" />

      <p className="label border-t border-line pt-3 sm:col-span-6">Anschrift (optional)</p>
      <Field label="Straße und Hausnummer" name="street" maxLength={160} className="sm:col-span-6" autoComplete="off" hint="Mit Anschrift entstehen Hauptsitz und Rechnungsadresse gleich mit." />
      <Field label="Postleitzahl" name="zip" maxLength={12} className="sm:col-span-2" inputMode="numeric" autoComplete="off" />
      <Field label="Ort" name="city" maxLength={120} className="sm:col-span-4" autoComplete="off" />

      {hits.length > 0 && (
        <div className="notice notice-warn sm:col-span-6" role="status">
          <Icon name="alert" className="mt-0.5 flex-none" />
          <div className="min-w-0 flex-1">
            <p className="font-medium">{hits.length === 1 ? "Diesen Kunden gibt es möglicherweise schon" : "Diese Kunden gibt es möglicherweise schon"}</p>
            <ul className="mt-1.5 space-y-1.5">
              {hits.map((hit) => (
                <li key={hit.id} className="[overflow-wrap:anywhere]">
                  <Link href={`/kunden/${hit.id}`} target="_blank" className="font-medium text-ink underline decoration-line-strong underline-offset-2 hover:decoration-ink">
                    {hit.name}
                  </Link>{" "}
                  <span className="num text-ink-mute">{hit.number}</span>
                  <span className="block text-sm text-ink-soft">
                    {COMPANY_STATUS[hit.status]?.label ?? hit.status} · {hit.reasons.join(", ")}
                  </span>
                </li>
              ))}
            </ul>
            <CheckField name="acceptDuplicates" label="Das ist ein anderer Kunde – trotzdem neu anlegen" className="mt-2.5" />
          </div>
        </div>
      )}

      <div className="sm:col-span-6">
        <DialogActions>
          <SubmitButton pendingLabel="Legt an …">Kunde anlegen</SubmitButton>
        </DialogActions>
      </div>
    </ActionForm>
  );
}
