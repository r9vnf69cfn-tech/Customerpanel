"use client";

import { useState } from "react";
import { ActionForm, CheckField, Field, SelectField, SubmitButton, TextArea, useFormState } from "@/components/ui/form";
import type { FormActionFn } from "@/lib/action-types";

interface ServiceOption {
  key: string;
  label: string;
  hint: string;
  questions: { key: string; label: string; type: "select" | "text"; options?: string[] }[];
}

function ServiceError() {
  const { fieldError } = useFormState();
  const error = fieldError("services");
  return error ? <p className="mt-1.5 text-sm text-red">{error}</p> : null;
}

/** Anfrageformular: gewählte Leistungen blenden ihre Folgefragen ein. */
export function InquiryForm({ action, services, budgets, starts, origins, formToken, agencyName }: { action: FormActionFn; services: ServiceOption[]; budgets: string[]; starts: string[]; origins: string[]; formToken: string; agencyName: string }) {
  const [chosen, setChosen] = useState<string[]>([]);
  const toggle = (key: string, on: boolean) => setChosen((list) => (on ? [...new Set([...list, key])] : list.filter((k) => k !== key)));

  return (
    <ActionForm action={action} className="space-y-9">
      <input type="hidden" name="t" value={formToken} />
      {/* Für Menschen unsichtbar; füllt es jemand aus, war es ein Programm. */}
      <div aria-hidden="true" className="absolute -left-[200vw] h-0 w-0 overflow-hidden">
        <label>
          Ihre Homepage (bitte leer lassen)
          <input type="text" name="homepage" tabIndex={-1} autoComplete="off" />
        </label>
      </div>

      <fieldset>
        <legend className="text-lg font-semibold">Worum geht es?</legend>
        <p className="mt-0.5 text-base text-ink-mute">Mehrere Leistungen sind möglich. Zu jeder stellen wir zwei, drei kurze Fragen.</p>
        <ul className="mt-4 border-t border-line">
          {services.map((service) => {
            const on = chosen.includes(service.key);
            return (
              <li key={service.key} className="border-b border-line py-3">
                <CheckField name="services[]" value={service.key} checked={on} onChange={(event) => toggle(service.key, event.target.checked)} label={<span className="text-md font-medium text-ink">{service.label}</span>} hint={service.hint} />
                {on && (
                  <div className="mt-3 grid gap-x-4 gap-y-3 pl-7 sm:grid-cols-2">
                    {service.questions.map((question) =>
                      question.type === "select" ? (
                        <SelectField key={question.key} label={question.label} name={`q:${question.key}`} defaultValue="">
                          <option value="">Bitte wählen</option>
                          {(question.options ?? []).map((option) => (
                            <option key={option} value={option}>
                              {option}
                            </option>
                          ))}
                        </SelectField>
                      ) : (
                        <Field key={question.key} label={question.label} name={`q:${question.key}`} maxLength={300} className="sm:col-span-2" />
                      ),
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
        <ServiceError />
      </fieldset>

      <fieldset>
        <legend className="text-lg font-semibold">Rahmen</legend>
        <div className="mt-4 grid gap-x-4 gap-y-4 sm:grid-cols-2">
          <SelectField label="Budgetrahmen" name="budgetRange" defaultValue="">
            <option value="">Bitte wählen</option>
            {budgets.map((budget) => (
              <option key={budget} value={budget}>
                {budget}
              </option>
            ))}
          </SelectField>
          <SelectField label="Gewünschter Start" name="desiredStart" defaultValue="">
            <option value="">Bitte wählen</option>
            {starts.map((start) => (
              <option key={start} value={start}>
                {start}
              </option>
            ))}
          </SelectField>
          <TextArea label="Ihr Anliegen in eigenen Worten" name="message" rows={4} maxLength={4000} className="sm:col-span-2" hint="Was soll sich ändern? Was haben Sie bisher versucht?" />
        </div>
      </fieldset>

      <fieldset>
        <legend className="text-lg font-semibold">Wie erreichen wir Sie?</legend>
        <div className="mt-4 grid gap-x-4 gap-y-4 sm:grid-cols-2">
          <Field label="Firma" name="companyName" required maxLength={160} autoComplete="organization" />
          <Field label="Ihr Name" name="contactName" required maxLength={120} autoComplete="name" />
          <Field label="E-Mail" name="email" type="email" required maxLength={200} autoComplete="email" />
          <Field label="Telefon" name="phone" type="tel" maxLength={60} autoComplete="tel" />
          <Field label="Website" name="website" maxLength={200} placeholder="falls vorhanden" autoComplete="url" />
          <SelectField label="Wie sind Sie auf uns aufmerksam geworden?" name="origin" defaultValue="">
            <option value="">Bitte wählen</option>
            {origins.map((origin) => (
              <option key={origin} value={origin}>
                {origin}
              </option>
            ))}
          </SelectField>
        </div>
      </fieldset>

      <div className="border-t border-line pt-5">
        <CheckField name="consent" required label={`Ich bin einverstanden, dass ${agencyName} meine Angaben speichert, um diese Anfrage zu bearbeiten und mich dazu zu kontaktieren.`} hint="Wir verwenden Ihre Angaben nur für diese Anfrage. Sie erhalten keine Werbung." />
        <div className="mt-5 flex flex-wrap items-center gap-x-4 gap-y-2">
          <SubmitButton className="btn btn-primary btn-lg" pendingLabel="Wird gesendet …">
            Anfrage senden
          </SubmitButton>
          <span className="text-sm text-ink-mute">Wir melden uns innerhalb von zwei Werktagen.</span>
        </div>
      </div>
    </ActionForm>
  );
}
