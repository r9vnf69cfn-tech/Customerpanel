"use client";

import { useState } from "react";
import { ActionForm, CheckField, Field, SubmitButton } from "@/components/ui/form";
import { acceptInvitationAction } from "./actions";

/**
 * Passwort festlegen. Die E-Mail-Adresse steht als nicht änderbares Anmeldefeld im Formular,
 * damit ein Passwortmanager beides zusammen ablegt.
 */
export function AcceptForm({ token, email, minLength, maxLength }: { token: string; email: string; minLength: number; maxLength: number }) {
  const [visible, setVisible] = useState(false);
  const type = visible ? "text" : "password";

  return (
    <ActionForm action={acceptInvitationAction} className="grid gap-4" closeOnSuccess={false}>
      <input type="hidden" name="token" value={token} />
      <Field label="E-Mail-Adresse" name="email" type="email" size="lg" value={email} readOnly autoComplete="username" hint="Damit melden Sie sich künftig an." />
      <Field
        label="Passwort festlegen"
        name="password"
        type={type}
        size="lg"
        required
        minLength={minLength}
        maxLength={maxLength}
        autoComplete="new-password"
        autoFocus
        hint={`Mindestens ${minLength} Zeichen. Ein längerer Satz ist sicherer als ein kurzes Wort mit Sonderzeichen.`}
      />
      <Field label="Passwort wiederholen" name="passwordRepeat" type={type} size="lg" required maxLength={maxLength} autoComplete="new-password" />
      <CheckField label="Passwort anzeigen" checked={visible} onChange={(event) => setVisible(event.target.checked)} />
      <SubmitButton className="btn btn-primary btn-lg" pendingLabel="Richtet den Zugang ein …">
        Passwort festlegen und anmelden
      </SubmitButton>
    </ActionForm>
  );
}
