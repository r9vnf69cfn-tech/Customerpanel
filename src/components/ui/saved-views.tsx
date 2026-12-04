import Link from "next/link";
import { deleteViewAction, saveViewAction } from "@/app/(intern)/_gemeinsam/ansichten";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionButton, ActionForm, Field, SubmitButton } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { db } from "@/lib/db";

export interface ViewPreset {
  name: string;
  /** Filterparameter ohne Fragezeichen, z. B. "status=ACTIVE&meine=1". */
  query: string;
}

/**
 * Zeile mit Ansichten eines Bereichs: feste Vorgaben und die persönlich gespeicherten.
 * Die aktuelle Filterung lässt sich unter einem Namen ablegen.
 */
export async function SavedViews({ scope, basePath, userId, currentQuery, presets = [] }: { scope: string; basePath: string; userId: string; currentQuery: string; presets?: ViewPreset[] }) {
  const saved = await db.savedView.findMany({ where: { userId, scope }, orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }] });
  const known = [...presets.map((p) => p.query), ...saved.map((s) => s.query)];
  const canSave = currentQuery !== "" && !known.includes(currentQuery);
  const pill = (active: boolean) =>
    `inline-flex h-[1.625rem] items-center rounded-sm px-2 text-sm ${active ? "bg-ink font-medium text-paper" : "text-ink-soft hover:bg-well hover:text-ink"}`;
  return (
    <nav aria-label="Ansichten" className="scrollbar-thin -mx-4 flex items-center gap-1 overflow-x-auto px-4 sm:mx-0 sm:flex-wrap sm:px-0">
      {presets.map((preset) => (
        <Link key={preset.name} href={preset.query ? `${basePath}?${preset.query}` : basePath} className={`whitespace-nowrap ${pill(currentQuery === preset.query)}`} aria-current={currentQuery === preset.query ? "true" : undefined}>
          {preset.name}
        </Link>
      ))}
      {saved.map((view) => (
        <span key={view.id} className="inline-flex items-center whitespace-nowrap">
          <Link href={view.query ? `${basePath}?${view.query}` : basePath} className={pill(currentQuery === view.query)} aria-current={currentQuery === view.query ? "true" : undefined}>
            {view.name}
          </Link>
          {currentQuery === view.query && (
            <ActionButton action={deleteViewAction} fields={{ id: view.id }} className="btn btn-quiet btn-icon btn-sm" ariaLabel={`Ansicht „${view.name}“ entfernen`} title="Ansicht entfernen" confirm={`Ansicht „${view.name}“ entfernen?`}>
              <Icon name="close" size={11} />
            </ActionButton>
          )}
        </span>
      ))}
      {canSave && (
        <Dialog trigger={<><Icon name="save" size={12} /> Ansicht speichern</>} triggerClassName="btn btn-quiet btn-sm whitespace-nowrap" title="Ansicht speichern" description="Die aktuelle Filterung erscheint künftig als eigene Ansicht – nur für Sie.">
          <ActionForm action={saveViewAction}>
            <input type="hidden" name="scope" value={scope} />
            <input type="hidden" name="query" value={currentQuery} />
            <Field label="Name der Ansicht" name="name" required maxLength={60} data-autofocus placeholder="z. B. Meine überfälligen" />
            <DialogActions>
              <SubmitButton pendingLabel="Speichert …">Ansicht speichern</SubmitButton>
            </DialogActions>
          </ActionForm>
        </Dialog>
      )}
    </nav>
  );
}
