import Link from "next/link";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionForm, Field, SelectField, SubmitButton, TextArea } from "@/components/ui/form";
import { EmptyState, State } from "@/components/ui/page";
import { orderScope } from "@/lib/access";
import { formatDay, formatInstant } from "@/lib/dates";
import { DOMAIN } from "@/lib/labels";
import { requirePermission } from "@/lib/session";
import { listTemplates, type TemplateRow } from "@/server/templates";
import { createTemplateAction } from "../actions";

const DOMAINS = ["WEBSITE", "GOOGLE_ADS", "META_ADS", "CARE", "CONSULTING", "OTHER"];
const orders = (n: number) => `${n} ${n === 1 ? "Auftrag" : "Aufträge"}`;

function NewTemplate() {
  return (
    <Dialog trigger="Vorlage anlegen" triggerClassName="btn btn-secondary" title="Vorlage anlegen" description="Die Vorlage beginnt als leerer Entwurf. Einer Leistung ordnen Sie sie im Leistungskatalog zu.">
      <ActionForm action={createTemplateAction}>
        <div className="grid gap-4">
          <Field label="Name" name="name" required maxLength={120} data-autofocus placeholder="z. B. Landingpage" />
          <SelectField label="Bereich" name="domain" required defaultValue="OTHER">
            {DOMAINS.map((d) => (
              <option key={d} value={d}>
                {DOMAIN[d] ?? d}
              </option>
            ))}
          </SelectField>
          <TextArea label="Wofür ist die Vorlage gedacht?" name="description" rows={2} maxLength={400} />
        </div>
        <DialogActions>
          <SubmitButton pendingLabel="Wird angelegt …">Vorlage anlegen</SubmitButton>
        </DialogActions>
      </ActionForm>
    </Dialog>
  );
}

function Row({ row }: { row: TemplateRow }) {
  const running = row.orders.filter((o) => o.versionNo !== row.published?.versionNo).reduce((sum, o) => sum + o.running, 0);
  return (
    <li className="grid gap-x-6 gap-y-2 border-t border-line py-4 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1.3fr)_minmax(0,1fr)]">
      <div className="min-w-0">
        <p className="label">{DOMAIN[row.domain] ?? row.domain}</p>
        <h2 className="text-md [overflow-wrap:anywhere]">
          <Link href={`/vorlagen/${row.id}`} className="link">
            {row.name}
          </Link>
        </h2>
        <p className="mt-0.5 text-sm text-ink-mute [overflow-wrap:anywhere]">
          {row.archived ? "Archiviert. " : ""}
          {row.services.length ? `Für: ${row.services.join(", ")}` : "Noch keiner Leistung zugeordnet."}
        </p>
      </div>
      <div className="min-w-0 text-sm">
        {row.published ? (
          <p className="[overflow-wrap:anywhere]">
            <State tone="ok">
              <span>
                Fassung <span className="num">{row.published.versionNo}</span> veröffentlicht
              </span>
            </State>
            <span className="text-ink-mute"> · <span className="num">{formatDay(row.published.at)}</span></span>
            {row.published.note && <span className="block text-ink-mute">{row.published.note}</span>}
          </p>
        ) : (
          <State tone="open">Noch nichts veröffentlicht</State>
        )}
        {row.draft && (
          <p className="mt-1.5 [overflow-wrap:anywhere]">
            <State tone={row.draft.issues ? "warn" : "info"}>
              <span>
                Entwurf für Fassung <span className="num">{row.draft.versionNo}</span>
              </span>
            </State>
            <span className="text-ink-mute">
              {" "}
              · gespeichert {formatInstant(row.draft.at)}
              {row.draft.issues ? ` · ${row.draft.issues} Fehler offen` : ""}
            </span>{" "}
            <Link href={`/vorlagen/${row.id}/veroeffentlichen`} className="link">
              Prüfen und veröffentlichen
            </Link>
          </p>
        )}
      </div>
      <div className="min-w-0 text-sm">
        {row.orders.length === 0 ? (
          <p className="text-ink-mute">Noch kein Auftrag mit dieser Vorlage.</p>
        ) : (
          <ul>
            {row.orders.map((o) => (
              <li key={o.versionNo} className="flex justify-between gap-3">
                <span className="text-ink-mute">
                  Fassung <span className="num">{o.versionNo}</span>
                </span>
                <span className="num">
                  {orders(o.count)}
                  {o.running ? `, ${o.running} laufend` : ""}
                </span>
              </li>
            ))}
          </ul>
        )}
        {running > 0 && (
          <p className="mt-1">
            <Link href={`/vorlagen/${row.id}/auftraege`} className="link">
              Neues auf laufende Aufträge übernehmen
            </Link>
          </p>
        )}
      </div>
    </li>
  );
}

export default async function TemplatesPage() {
  const user = await requirePermission("templates.manage");
  const rows = await listTemplates(orderScope(user));
  return (
    <div>
      <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
        <p className="max-w-2xl text-sm text-ink-mute">
          Je Leistung ein Arbeitsablauf: Briefingfragen, Material, Zugänge, Meilensteine, Aufgaben, Prüflisten und Freigaberegeln. Jeder Auftrag merkt sich die Fassung, mit der er angelegt wurde.
        </p>
        <NewTemplate />
      </div>
      {rows.length === 0 ? (
        <EmptyState icon="layers" title="Noch keine Vorlage" action={<NewTemplate />}>
          Legen Sie die erste Vorlage an und ordnen Sie sie im Leistungskatalog einer Leistung zu.
        </EmptyState>
      ) : (
        <>
          <div className="hidden gap-x-6 pb-1.5 lg:grid lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1.3fr)_minmax(0,1fr)]">
            <span className="label">Vorlage</span>
            <span className="label">Stand</span>
            <span className="label">Aufträge je Fassung</span>
          </div>
          <ul className="border-b border-line">
            {rows.map((row) => (
              <Row key={row.id} row={row} />
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
