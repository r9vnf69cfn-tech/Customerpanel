"use client";

import { useState } from "react";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionForm, Field, SelectField, SubmitButton } from "@/components/ui/form";
import { inviteAction } from "./actions";

interface RoleOption {
  value: string;
  label: string;
  description: string;
}

/** Einladung einer internen Person. Freelancer brauchen den Auftrag, für den sie freigeschaltet werden. */
export function InviteDialog({ roles, orders, days, variant = "primary" }: { roles: RoleOption[]; orders: { id: string; label: string }[]; days: number; variant?: "primary" | "secondary" }) {
  const [role, setRole] = useState("STAFF");
  const selected = roles.find((r) => r.value === role);
  return (
    <Dialog
      trigger="Person einladen"
      triggerClassName={`btn btn-${variant}`}
      title="Person einladen"
      description={`Die Person erhält eine E-Mail mit einem Link und legt darüber ihr Passwort fest. Der Link gilt ${days} ${days === 1 ? "Tag" : "Tage"} und nur einmal.`}
    >
      <ActionForm action={inviteAction} className="grid gap-4">
        <Field name="name" label="Name" required maxLength={80} autoComplete="off" data-autofocus />
        <Field name="email" label="E-Mail-Adresse" type="email" required maxLength={120} autoComplete="off" />
        <SelectField name="role" label="Rolle" value={role} onChange={(e) => setRole(e.target.value)} hint={selected?.description}>
          {roles.map((r) => (
            <option key={r.value} value={r.value}>
              {r.label}
            </option>
          ))}
        </SelectField>
        {role === "FREELANCER" && (
          <SelectField name="orderId" label="Freigeschalteter Auftrag" required defaultValue="" hint="Freelancer sehen ausschließlich diesen Auftrag – keine anderen Kunden, keine Finanzzahlen.">
            <option value="" disabled>
              Bitte wählen
            </option>
            {orders.map((order) => (
              <option key={order.id} value={order.id}>
                {order.label}
              </option>
            ))}
          </SelectField>
        )}
        <DialogActions>
          <SubmitButton pendingLabel="Wird gesendet …">Einladung senden</SubmitButton>
        </DialogActions>
      </ActionForm>
    </Dialog>
  );
}
