import { Signet, Wordmark } from "@/components/ui/brand";
import { ActionButton, ActionForm, CheckField, Field, SelectField, SubmitButton, TextArea } from "@/components/ui/form";
import { Fact, Section } from "@/components/ui/page";
import { formatDay, today } from "@/lib/dates";
import { fileUrl } from "@/lib/files";
import { requirePermission } from "@/lib/session";
import { AGENCY_FIELDS, AGENCY_GROUPS, type AgencyChange, type AgencyField, type AgencyState, type FlatValue } from "@/server/settings";
import { removeLogoAction, saveDraftAction, uploadLogoAction } from "./actions";
import { getAgencyState } from "./data";

function formatSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / 1024 / 1024).toLocaleString("de-DE", { maximumFractionDigits: 1 })} MB`;
}

function LogoSection({ state }: { state: AgencyState }) {
  const logo = state.logo.current;
  return (
    <Section id="logo" title="Logo" description="Steht im Briefkopf der Belege, in der Kopfleiste, im Kundenportal und auf der Anmeldeseite. PNG oder JPG, höchstens 2 MB." className="scroll-mt-20">
      <div className="flex flex-wrap items-start gap-x-8 gap-y-4">
        <div className="flex h-20 w-56 flex-none items-center justify-center border border-line bg-white p-3">
          {logo ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={fileUrl(logo.id)} alt={state.logo.changed ? "Logo im Entwurf" : "Veröffentlichtes Logo"} className="max-h-full max-w-full object-contain" />
          ) : (
            <span className="inline-flex items-center gap-2">
              <Signet size={20} />
              <Wordmark name={state.preview.name} className="text-md" />
            </span>
          )}
        </div>
        <div className="min-w-0 flex-1 basis-64 space-y-3">
          <p className="text-sm text-ink-soft [overflow-wrap:anywhere]">
            {logo ? `${logo.name} · ${formatSize(logo.sizeBytes)}` : "Kein Logo hinterlegt – Belege zeigen Signet und Wortmarke."}
            {state.logo.changed && (
              <span className="block text-ink-mute">Im Entwurf geändert. Bereits ausgestellte Belege behalten ihr bisheriges Logo.</span>
            )}
          </p>
          <ActionForm action={uploadLogoAction} resetOnSuccess className="flex flex-wrap items-end gap-x-3 gap-y-2">
            <label className="block min-w-0">
              <span className="label mb-1 block">Neue Datei</span>
              <input
                type="file"
                name="logo"
                accept="image/png,image/jpeg"
                required
                className="block w-full max-w-xs text-sm text-ink-soft file:mr-3 file:cursor-pointer file:rounded-sm file:border file:border-solid file:border-line-strong file:bg-sheet file:px-3 file:py-1.5 file:text-sm file:text-ink"
              />
            </label>
            <SubmitButton className="btn btn-secondary" pendingLabel="Wird hochgeladen …">
              Logo in den Entwurf übernehmen
            </SubmitButton>
          </ActionForm>
          {logo && (
            <ActionButton action={removeLogoAction} confirm="Logo aus dem Entwurf entfernen? Belege zeigen danach wieder Signet und Wortmarke." className="btn btn-quiet btn-sm">
              Logo entfernen
            </ActionButton>
          )}
        </div>
      </div>
    </Section>
  );
}

function AgencyInput({ field, value, change }: { field: AgencyField; value: FlatValue; change?: AgencyChange }) {
  const note = change ? (field.kind === "multiline" ? "Im Entwurf geändert." : `Im Entwurf geändert – veröffentlicht ist: ${change.before}`) : null;
  const hint = [field.hint, field.placeholders ? `Platzhalter: ${field.placeholders.map((p) => `{${p}}`).join(", ")}.` : null, note].filter(Boolean).join(" ") || undefined;
  const label = field.unit ? `${field.label} (${field.unit})` : field.kind === "percent" ? `${field.label} (in %)` : field.label;
  if (field.kind === "bool") return <CheckField name={field.key} label={field.label} hint={hint} defaultChecked={value === true} className="sm:col-span-2" />;
  if (field.kind === "choice") {
    return (
      <SelectField name={field.key} label={label} hint={hint} defaultValue={String(value ?? "")} required={field.required}>
        {field.options?.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </SelectField>
    );
  }
  if (field.kind === "multiline") {
    return <TextArea name={field.key} label={label} hint={hint} rows={field.rows ?? 3} defaultValue={String(value ?? "")} maxLength={field.max} className="sm:col-span-2" />;
  }
  const shown = field.kind === "percent" ? String(Number(value ?? 0) / 100).replace(".", ",") : String(value ?? "");
  return (
    <Field
      name={field.key}
      label={label}
      hint={hint}
      defaultValue={shown}
      required={field.required}
      maxLength={field.kind === "int" || field.kind === "percent" ? 8 : field.max}
      type={field.kind === "email" ? "email" : "text"}
      inputMode={field.kind === "int" ? "numeric" : field.kind === "percent" ? "decimal" : undefined}
      autoComplete="off"
    />
  );
}

export default async function AgencyPage() {
  await requirePermission("settings.agency");
  const state = await getAgencyState();
  const changes = new Map(state.changes.map((c) => [c.key, c]));
  return (
    <div className="max-w-4xl">
      <nav aria-label="Abschnitte" className="mb-7 flex flex-wrap gap-x-4 gap-y-1 text-sm">
        <a href="#logo" className="link">
          Logo
        </a>
        {AGENCY_GROUPS.map((group) => (
          <a key={group.key} href={`#${group.key}`} className="link">
            {group.title}
          </a>
        ))}
      </nav>

      <LogoSection state={state} />

      <ActionForm key={`${state.version}:${state.draftStamp}`} action={saveDraftAction}>
        <input type="hidden" name="version" value={state.version} />
        <input type="hidden" name="draftStamp" value={state.draftStamp} />
        {AGENCY_GROUPS.map((group) => (
          <Section key={group.key} id={group.key} title={group.title} description={group.description} className="mt-9 scroll-mt-20 border-t border-line-strong pt-5">
            <div className="grid gap-x-5 gap-y-4 sm:grid-cols-2">
              {AGENCY_FIELDS.filter((field) => field.group === group.key).map((field) => (
                <AgencyInput key={field.key} field={field} value={state.values[field.key] ?? null} change={changes.get(field.key)} />
              ))}
              {group.key === "formats" && (
                <>
                  <Fact label="Währung">
                    Euro (EUR)
                    <span className="block text-sm text-ink-mute">Fest eingestellt: Belege, Überweisungscode und E-Rechnung rechnen in Euro.</span>
                  </Fact>
                  <Fact label="Datumsformat">
                    TT.MM.JJJJ – heute: <span className="num">{formatDay(today(state.preview.timezone))}</span>
                    <span className="block text-sm text-ink-mute">Fest eingestellt: Oberfläche, Belege und E-Mails schreiben Tage einheitlich in dieser Form.</span>
                  </Fact>
                </>
              )}
            </div>
          </Section>
        ))}
        <div className="sticky bottom-0 z-20 -mx-4 mt-9 flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-line-strong bg-paper px-4 py-3 sm:mx-0 sm:px-0">
          <SubmitButton pendingLabel="Wird gespeichert …">Entwurf speichern</SubmitButton>
          <p className="min-w-0 flex-1 basis-56 text-sm text-ink-mute">Speichern veröffentlicht nichts. Sie sehen den Entwurf danach in der Vorschau und entscheiden dort über die Veröffentlichung.</p>
        </div>
      </ActionForm>
    </div>
  );
}
