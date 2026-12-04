import Link from "next/link";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionButton, ActionForm, SubmitButton } from "@/components/ui/form";
import { formatInstant } from "@/lib/dates";
import type { AgencyState } from "@/server/settings";
import { discardDraftAction, publishDraftAction } from "./actions";
import { ChangeList } from "./change-list";

/** Hinweis auf einen offenen Entwurf mit den Schritten Vorschau, Veröffentlichen und Verwerfen. */
export function DraftBar({ state }: { state: AgencyState }) {
  if (state.changes.length === 0) return null;
  const n = state.changes.length;
  const count = `${n} ${n === 1 ? "Änderung" : "Änderungen"}`;
  return (
    <div className="notice notice-info mb-5 flex-col sm:flex-row sm:items-center sm:justify-between" role="status">
      <div className="min-w-0">
        <p className="font-medium text-ink">Entwurf mit {count} – noch nicht veröffentlicht</p>
        <p>
          {state.draft && (
            <>
              Zuletzt gespeichert {state.draft.by ? `von ${state.draft.by} ` : ""}am {formatInstant(state.draft.at)}.{" "}
            </>
          )}
          Belege, E-Mails und Kundenportal verwenden weiter den veröffentlichten Stand.
        </p>
      </div>
      <div className="flex flex-none flex-wrap items-center gap-2">
        <Link href="/einstellungen/agentur/vorschau" className="btn btn-secondary btn-sm">
          Vorschau ansehen
        </Link>
        <Dialog
          trigger="Veröffentlichen …"
          triggerClassName="btn btn-primary btn-sm"
          title="Entwurf veröffentlichen"
          description="Ab der Veröffentlichung gelten die neuen Angaben für neue Belege, E-Mails und das Kundenportal. Bereits ausgestellte Belege bleiben, wie sie sind."
          wide
        >
          <ChangeList changes={state.changes} />
          <ActionForm action={publishDraftAction}>
            <input type="hidden" name="version" value={state.version} />
            <input type="hidden" name="draftStamp" value={state.draftStamp} />
            <DialogActions>
              <SubmitButton pendingLabel="Wird veröffentlicht …" data-autofocus>
                {count} veröffentlichen
              </SubmitButton>
            </DialogActions>
          </ActionForm>
        </Dialog>
        <ActionButton action={discardDraftAction} confirm="Entwurf verwerfen? Die noch nicht veröffentlichten Änderungen gehen verloren." className="btn btn-quiet btn-sm">
          Entwurf verwerfen
        </ActionButton>
      </div>
    </div>
  );
}
