import Link from "next/link";
import { accessIdLabel, accessSteps } from "@/components/portal/wording";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionButton, ActionForm, CheckField, Field, SelectField, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { EmptyState, Explain, Section, State } from "@/components/ui/page";
import { formatDay, toDay } from "@/lib/dates";
import { plural } from "@/lib/format";
import { ACCESS_KIND, ACCESS_STATUS } from "@/lib/labels";
import { stepAccessAction, updateAccessAction } from "./actions";
import type { MaterialPageData } from "./data";
import { TARGET_ROW, type ContactOption } from "./material-list";

type Grant = MaterialPageData["grants"][number];

/** Der naheliegende nächste Schritt je Stand – ein Klick, ohne die übrigen Angaben anzufassen. */
const NEXT_STEP: Record<string, { label: string; status: string; checked?: boolean; primary?: boolean } | undefined> = {
  NOT_REQUESTED: { label: "Beim Kunden anfragen", status: "REQUESTED", primary: true },
  REQUESTED: { label: "Einladung ist eingegangen", status: "INVITED" },
  INVITED: { label: "Zugriff geprüft – besteht", status: "ACTIVE", checked: true, primary: true },
  ACTIVE: { label: "Heute erneut geprüft", status: "ACTIVE", checked: true },
  PROBLEM: { label: "Zugriff besteht wieder", status: "ACTIVE", checked: true, primary: true },
  REVOKED: { label: "Erneut anfragen", status: "REQUESTED" },
};

/** Wer ist am Zug: wir (Kobalt) oder der Kunde (Bernstein)? */
function accent(g: Grant): string {
  if (g.status === "REQUESTED") return "border-l-amber-mark";
  if (g.status === "INVITED" || g.status === "PROBLEM" || (g.status === "NOT_REQUESTED" && g.required)) return "border-l-cobalt";
  return "border-l-transparent";
}

function AccessRow({ g, data, contacts, canEdit }: { g: Grant; data: MaterialPageData; contacts: ContactOption[]; canEdit: boolean }) {
  const status = ACCESS_STATUS[g.status];
  const held = data.held.get(`ACCESS:${g.id}`) ?? [];
  const responsible = g.responsibleContactId ? (data.contactName.get(g.responsibleContactId) ?? null) : null;
  const checkedBy = g.lastCheckedById ? (data.userName.get(g.lastCheckedById) ?? null) : null;
  const idLabel = accessIdLabel(g.kind);
  const steps = accessSteps(g.kind, data.agency.email);
  const next = NEXT_STEP[g.status];

  return (
    <li id={`zugang-${g.id}`} className={`${TARGET_ROW} ${accent(g)}`}>
      <div className="grid gap-x-6 gap-y-3 lg:grid-cols-[minmax(0,1fr)_18rem]">
        <div className="min-w-0">
          <p className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <span className="text-md font-medium text-ink [overflow-wrap:anywhere]">{g.label}</span>
            <State tone={status.tone}>{status.label}</State>
            {!g.required && <span className="text-xs text-ink-mute">optional</span>}
          </p>
          <dl className="mt-2 grid grid-cols-2 gap-x-6 gap-y-2 text-sm md:grid-cols-4">
            <div className="min-w-0">
              <dt className="label">System</dt>
              <dd className="mt-0.5 text-ink-soft">{ACCESS_KIND[g.kind] ?? g.kind}</dd>
            </div>
            <div className="min-w-0">
              <dt className="label">Inhaber des Kontos</dt>
              <dd className="mt-0.5 text-ink-soft [overflow-wrap:anywhere]">{g.ownerLabel ?? "–"}</dd>
            </div>
            <div className="min-w-0">
              <dt className="label">Zuständig beim Kunden</dt>
              <dd className="mt-0.5 text-ink-soft [overflow-wrap:anywhere]">{responsible ?? "–"}</dd>
            </div>
            <div className="min-w-0">
              <dt className="label">Zuletzt geprüft</dt>
              <dd className="mt-0.5 text-ink-soft">
                {g.lastCheckedAt ? (
                  <>
                    <span className="num">{formatDay(toDay(g.lastCheckedAt))}</span>
                    {checkedBy ? ` · ${checkedBy}` : ""}
                  </>
                ) : (
                  "noch nie"
                )}
              </dd>
            </div>
          </dl>
          <p className="mt-2 flex flex-wrap gap-x-4 gap-y-0.5 text-sm text-ink-mute">
            {g.requestedAt && (
              <span>
                Angefragt am <span className="num">{formatDay(toDay(g.requestedAt))}</span>
              </span>
            )}
            {g.externalId && (
              <span className="[overflow-wrap:anywhere]">
                {idLabel?.label ?? "Kennung"}: <span className="num text-ink-soft">{g.externalId}</span>
              </span>
            )}
            {g.orderItem && <span className="[overflow-wrap:anywhere]">Für: {g.orderItem.title}</span>}
          </p>
          {held.length > 0 && <p className="mt-1 text-sm text-amber [overflow-wrap:anywhere]">Hält auf: {held.join(", ")}</p>}
          {g.notes && <p className="prose-plain mt-2 border-l-2 border-line-strong pl-3 text-sm text-ink-soft">{g.notes}</p>}
          {g.status !== "ACTIVE" && g.status !== "REVOKED" && (
            <div className="mt-2">
              <Explain summary="Anleitung, die der Kunde im Portal sieht">
                <ol className="list-decimal space-y-1 pl-5">
                  {steps.map((step) => (
                    <li key={step}>{step}</li>
                  ))}
                </ol>
                <p className="mt-2 text-ink-mute">Der Zugriff entsteht über eine Einladung an die Agentur. Ein Passwort wird nicht gebraucht und nicht abgefragt.</p>
              </Explain>
            </div>
          )}
        </div>

        {canEdit && (
          <div className="flex flex-wrap content-start items-center gap-1.5 lg:justify-end">
            {next && (
              <ActionButton action={stepAccessAction} fields={{ orderId: g.orderId ?? "", accessGrantId: g.id, status: next.status, checked: next.checked ? "on" : "" }} className={next.primary && g.required ? "btn btn-primary btn-sm" : "btn btn-secondary btn-sm"}>
                {next.label}
              </ActionButton>
            )}
            {(g.status === "ACTIVE" || g.status === "INVITED") && (
              <ActionButton action={stepAccessAction} fields={{ orderId: g.orderId ?? "", accessGrantId: g.id, status: "PROBLEM", checked: "on" }} className="btn btn-quiet btn-sm" confirm={`Zugriff auf „${g.label}“ als gestört festhalten? Arbeit, die davon abhängt, gilt dann als blockiert.`}>
                Zugriff gestört
              </ActionButton>
            )}
            <Dialog trigger="Stand ändern" triggerClassName="btn btn-quiet btn-sm" title={`Zugang: ${g.label}`} description="Einladungs- und Prüfstand festhalten. Passwörter werden hier nicht gespeichert." wide>
              <ActionForm action={updateAccessAction} className="grid gap-4 sm:grid-cols-2">
                <input type="hidden" name="orderId" value={g.orderId ?? ""} />
                <input type="hidden" name="accessGrantId" value={g.id} />
                <SelectField label="Stand" name="status" defaultValue={g.status} data-autofocus>
                  {Object.entries(ACCESS_STATUS).map(([key, value]) => (
                    <option key={key} value={key}>
                      {value.label}
                    </option>
                  ))}
                </SelectField>
                <SelectField label="Zuständig beim Kunden" name="responsibleContactId" defaultValue={g.responsibleContactId ?? ""}>
                  <option value="">Niemand festgelegt</option>
                  {g.responsibleContactId && !contacts.some((c) => c.id === g.responsibleContactId) && <option value={g.responsibleContactId}>{responsible ?? "Bisheriger Kontakt"} (nicht am Auftrag beteiligt)</option>}
                  {contacts.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                      {c.role ? ` – ${c.role}` : ""}
                    </option>
                  ))}
                </SelectField>
                <Field label="Inhaber des Kontos" name="ownerLabel" maxLength={160} defaultValue={g.ownerLabel ?? ""} hint="Wem gehört das Konto: dem Kunden, einer früheren Agentur, einem Dienstleister?" />
                <Field label={idLabel?.label ?? "Kennung des Kontos"} name="externalId" maxLength={120} defaultValue={g.externalId ?? ""} hint={idLabel ? `z. B. ${idLabel.example}` : "Kontonummer, Domain oder Benutzername – kein Passwort."} />
                <TextArea label="Vermerk" name="notes" rows={3} maxLength={2000} defaultValue={g.notes ?? ""} className="sm:col-span-2" hint="Was wurde vereinbart, was fehlt noch? Bitte keine Passwörter – der Zugriff läuft über eine Einladung an die Agentur." />
                <CheckField name="checked" label="Zugriff gerade geprüft" hint="Hält Tag und Person der Prüfung fest." className="sm:col-span-2" />
                <div className="sm:col-span-2">
                  <DialogActions>
                    <SubmitButton pendingLabel="Speichert …">Stand speichern</SubmitButton>
                  </DialogActions>
                </div>
              </ActionForm>
            </Dialog>
          </div>
        )}
      </div>
    </li>
  );
}

export function AccessSection({ data, contacts, canEdit, companyId, canSeeCustomer }: { data: MaterialPageData; contacts: ContactOption[]; canEdit: boolean; companyId: string; canSeeCustomer: boolean }) {
  const waiting = data.grants.filter((g) => g.status === "REQUESTED").length;
  const ours = data.grants.filter((g) => g.status === "INVITED" || g.status === "PROBLEM" || (g.status === "NOT_REQUESTED" && g.required)).length;
  const parts: string[] = [];
  if (ours > 0) parts.push(`${plural(ours, "Zugang wartet", "Zugänge warten")} auf uns`);
  if (waiting > 0) parts.push(`${plural(waiting, "Zugang liegt", "Zugänge liegen")} beim Kunden`);
  const description = data.grants.length === 0 ? undefined : parts.length === 0 ? "Kein Zugang wartet auf einen nächsten Schritt." : `${parts.join(", ")}.`;
  return (
    <Section
      id="zugaenge"
      className="scroll-mt-28"
      title="Zugänge"
      description={description}
      actions={
        canSeeCustomer ? (
          <Link href={`/kunden/${companyId}/zugaenge`} className="btn btn-quiet btn-sm">
            Alle Zugänge des Kunden <Icon name="arrow-right" size={12} />
          </Link>
        ) : undefined
      }
    >
      {data.grants.length === 0 ? (
        <EmptyState icon="key" title="Für diesen Auftrag wird kein Zugang gebraucht.">
          Zugänge entstehen aus den Leistungen des Auftrags. Braucht eine Leistung später doch ein Konto des Kunden, legen Sie den Zugang in der Kundenakte an.
        </EmptyState>
      ) : (
        <ul>
          {data.grants.map((g) => (
            <AccessRow key={g.id} g={g} data={data} contacts={contacts} canEdit={canEdit} />
          ))}
        </ul>
      )}
    </Section>
  );
}
