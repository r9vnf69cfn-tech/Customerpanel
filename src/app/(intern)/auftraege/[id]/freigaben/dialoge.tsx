"use client";

import { useState, type ReactNode } from "react";
import { VERSION_STATE, VIEWPORTS, type VersionStateKey } from "@/components/proof/state";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { FileInput } from "@/components/ui/file-input";
import { ActionForm, Field, SelectField, SubmitButton, TextArea, useFormState } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { State } from "@/components/ui/page";
import { addVersionAction, commentToTaskAction, createProofAction, recordDecisionAction, requestApprovalAction } from "./actions";
import type { Approver, TargetGroup } from "./data";

const ACCEPT = "image/png,image/jpeg,image/webp,image/gif,image/svg+xml,application/pdf,video/mp4,video/webm,video/quicktime";

/** Woraus die Version besteht: eine Datei (Bild, PDF, Video) oder die Adresse einer Vorschau. */
function SourceFields({ orderId }: { orderId: string }) {
  const [source, setSource] = useState<"file" | "url">("file");
  const { fieldError } = useFormState();
  const fileError = fieldError("fileId");
  return (
    <div className="grid gap-3 sm:col-span-2">
      <fieldset>
        <legend className="mb-1 text-sm font-medium text-ink-soft">Der Entwurf ist</legend>
        <div className="flex flex-wrap gap-x-5 gap-y-1.5">
          <label className="flex items-center gap-2">
            <input type="radio" className="check" name="source" value="file" checked={source === "file"} onChange={() => setSource("file")} />
            <span>eine Datei (Bild, PDF, Video)</span>
          </label>
          <label className="flex items-center gap-2">
            <input type="radio" className="check" name="source" value="url" checked={source === "url"} onChange={() => setSource("url")} />
            <span>eine Vorschau-Adresse</span>
          </label>
        </div>
      </fieldset>
      {source === "file" ? (
        <div>
          <FileInput name="fileId" label="Datei" accept={ACCEPT} orderId={orderId} category="DESIGN" size="lg" required hint="PNG, JPG, WebP, GIF, SVG, PDF, MP4, WebM oder MOV bis 50 MB. Die Datei bleibt intern, bis Sie sie zur Freigabe vorlegen." />
          {fileError && <p className="mt-1 text-xs font-medium text-red">{fileError}</p>}
        </div>
      ) : (
        <Field label="Adresse der Vorschau" name="url" inputMode="url" placeholder="https://vorschau.beispiel.de/startseite" required hint="Der Kunde öffnet die Adresse in einem neuen Fenster." />
      )}
      <SelectField label="Ansichtsgröße" name="viewport" defaultValue="" hint="Optional – bei Webseiten: für welche Bildschirmgröße der Entwurf gilt." className="sm:max-w-xs">
        <option value="">Keine Angabe</option>
        {VIEWPORTS.map((v) => (
          <option key={v} value={v}>
            {v}
          </option>
        ))}
      </SelectField>
      <TextArea label="Hinweis zur Version" name="note" rows={2} maxLength={1000} hint="Was ist neu, worauf soll geachtet werden? Der Kunde liest den Hinweis, sobald Sie die Version vorlegen." />
    </div>
  );
}

export function CreateProofDialog({ orderId, targets, trigger = "Ergebnis anlegen", triggerClassName = "btn btn-secondary" }: { orderId: string; targets: TargetGroup[]; trigger?: ReactNode; triggerClassName?: string }) {
  return (
    <Dialog trigger={trigger} triggerClassName={triggerClassName} title="Ergebnis anlegen" description="Ein Ergebnis ist das, worüber der Kunde entscheidet – ein Entwurf, ein Motiv, ein Dokument. Es beginnt mit Version 1." wide>
      <ActionForm action={createProofAction} className="grid gap-4 sm:grid-cols-2">
        <input type="hidden" name="orderId" value={orderId} />
        <Field label="Titel" name="title" required maxLength={160} placeholder="z. B. Design der Startseite" data-autofocus />
        <SelectField label="Gehört zu" name="target" defaultValue="" hint="Korrekturrunden werden je Leistung gezählt.">
          <option value="">Keiner Leistung zugeordnet</option>
          {targets.map((group) => (
            <optgroup key={group.itemId} label={group.itemTitle}>
              <option value={`item:${group.itemId}`}>{group.deliverables.length ? "Leistung allgemein" : group.itemTitle}</option>
              {group.deliverables.map((d) => (
                <option key={d.id} value={`deliverable:${d.id}`}>
                  {d.title}
                </option>
              ))}
            </optgroup>
          ))}
        </SelectField>
        <SourceFields orderId={orderId} />
        <Field label="Format oder Platzierung" name="placement" maxLength={120} placeholder="z. B. Feed 1080 × 1080" className="sm:col-span-2" hint="Optional – hilft bei mehreren Motiven." />
        <div className="sm:col-span-2">
          <DialogActions>
            <SubmitButton pendingLabel="Wird angelegt …">Ergebnis anlegen</SubmitButton>
          </DialogActions>
        </div>
      </ActionForm>
    </Dialog>
  );
}

export function AddVersionDialog({ orderId, proofId, proofTitle, nextNo, origin, trigger, triggerClassName = "btn btn-secondary btn-sm" }: { orderId: string; proofId: string; proofTitle: string; nextNo: number; origin: "liste" | "tisch"; trigger?: ReactNode; triggerClassName?: string }) {
  return (
    <Dialog
      trigger={trigger ?? `Version ${nextNo} hochladen`}
      triggerClassName={triggerClassName}
      title={`Version ${nextNo} hochladen`}
      description={`„${proofTitle}“ – frühere Versionen und ihre Kommentare bleiben erhalten. Die neue Version braucht eine eigene Freigabe.`}
      wide
    >
      <ActionForm action={addVersionAction} className="grid gap-4 sm:grid-cols-2">
        <input type="hidden" name="orderId" value={orderId} />
        <input type="hidden" name="proofId" value={proofId} />
        <input type="hidden" name="origin" value={origin} />
        <SourceFields orderId={orderId} />
        <div className="sm:col-span-2">
          <DialogActions>
            <SubmitButton pendingLabel="Wird hochgeladen …">Version {nextNo} hochladen</SubmitButton>
          </DialogActions>
        </div>
      </ActionForm>
    </Dialog>
  );
}

export interface PresentOption {
  versionId: string;
  title: string;
  versionNo: number;
  state: VersionStateKey;
}

/** „Zur Freigabe vorlegen“: ein Ergebnis oder mehrere als Sammelfreigabe – der Kunde entscheidet jedes einzeln. */
export function PresentDialog({
  orderId,
  options,
  preselected,
  approvers,
  milestones,
  minDate,
  trigger = "Zur Freigabe vorlegen",
  triggerClassName = "btn btn-primary",
}: {
  orderId: string;
  options: PresentOption[];
  /** Vorausgewählte Versionen; ohne Angabe ist nichts angehakt. */
  preselected?: string[];
  approvers: Approver[];
  milestones: { id: string; title: string; date: string | null }[];
  /** Frühestes Datum der Frist (heute), als ISO-Tag. */
  minDate: string;
  trigger?: ReactNode;
  triggerClassName?: string;
}) {
  const single = preselected?.length === 1 ? options.find((o) => o.versionId === preselected[0]) : undefined;
  const defaultTitle = single ? (single.versionNo > 1 ? `${single.title} – Version ${single.versionNo}` : single.title) : "";
  return (
    <Dialog trigger={trigger} triggerClassName={triggerClassName} title="Zur Freigabe vorlegen" description="Der Kunde sieht die gewählten Versionen im Portal und entscheidet jedes Ergebnis einzeln." wide disabled={options.length === 0}>
      <ActionForm action={requestApprovalAction} className="grid gap-4 sm:grid-cols-2">
        <input type="hidden" name="orderId" value={orderId} />
        <fieldset className="sm:col-span-2">
          <legend className="mb-1 text-sm font-medium text-ink-soft">{options.length === 1 ? "Ergebnis" : "Ergebnisse dieser Freigabe"}</legend>
          <ul className="divide-y divide-line rounded-sm border border-line bg-white">
            {options.map((option) => (
              <li key={option.versionId}>
                <label className="flex cursor-pointer items-center gap-3 px-3 py-2">
                  <input type="checkbox" className="check" name="versionIds[]" value={option.versionId} defaultChecked={preselected ? preselected.includes(option.versionId) : false} />
                  <span className="min-w-0 flex-1">
                    <span className="block font-medium text-ink [overflow-wrap:anywhere]">{option.title}</span>
                    <span className="num text-xs text-ink-mute">Version {option.versionNo}</span>
                  </span>
                  <State tone={VERSION_STATE[option.state].tone} className="flex-none">
                    {VERSION_STATE[option.state].label}
                  </State>
                </label>
              </li>
            ))}
          </ul>
        </fieldset>
        <Field label="Titel der Freigabe" name="title" required maxLength={160} defaultValue={defaultTitle} placeholder="z. B. Vier Anzeigenmotive" className="sm:col-span-2" hint="So heißt die Freigabe beim Kunden." data-autofocus />
        <Field label="Entscheidung bis" name="dueDate" type="date" min={minDate} hint="Optional. Die Frist steht in der E-Mail und im Portal." />
        <SelectField label="Darauf wartet" name="milestoneId" defaultValue="" hint="Optional. Der Meilenstein gilt als blockiert, bis entschieden ist.">
          <option value="">Kein Meilenstein</option>
          {milestones.map((m) => (
            <option key={m.id} value={m.id}>
              {m.title}
              {m.date ? ` · ${m.date}` : ""}
            </option>
          ))}
        </SelectField>
        <TextArea label="Nachricht an den Kunden" name="message" rows={3} maxLength={2000} className="sm:col-span-2" hint="Optional. Steht über den Entwürfen und in der E-Mail." />
        <div className="sm:col-span-2">
          <p className="mb-1 text-sm font-medium text-ink-soft">Entscheidet</p>
          {approvers.length === 0 ? (
            <p className="notice notice-warn">
              <Icon name="alert" className="mt-0.5 flex-none" />
              <span>Für diesen Auftrag darf noch kein Kontakt freigeben. Legen Sie in der Auftragsakte unter „Kontakte“ fest, wer Freigaben erteilt.</span>
            </p>
          ) : (
            <ul className="space-y-0.5 text-base">
              {approvers.map((a) => (
                <li key={`${a.name}-${a.email}`} className="flex flex-wrap items-baseline gap-x-2">
                  <span className="text-ink">{a.name}</span>
                  {a.email ? <span className="text-sm text-ink-mute [overflow-wrap:anywhere]">{a.email}</span> : <span className="text-sm text-amber">keine E-Mail-Adresse hinterlegt</span>}
                  {!a.hasLogin && <span className="text-sm text-amber">noch kein Portalzugang</span>}
                </li>
              ))}
            </ul>
          )}
        </div>
        <div className="sm:col-span-2">
          <DialogActions>
            <SubmitButton pendingLabel="Wird vorgelegt …" disabled={approvers.length === 0}>
              Zur Freigabe vorlegen
            </SubmitButton>
          </DialogActions>
        </div>
      </ActionForm>
    </Dialog>
  );
}

/** Aus einem Kommentar eine Aufgabe machen: wer sie übernimmt und bis wann. */
export function CommentTaskDialog({ orderId, commentId, mark, team, minDate }: { orderId: string; commentId: string; mark: string; team: { id: string; name: string }[]; minDate: string }) {
  return (
    <Dialog trigger="In Aufgabe umwandeln" triggerClassName="btn btn-quiet btn-sm" title={`Kommentar ${mark} in eine Aufgabe umwandeln`} description="Die Aufgabe übernimmt den Text des Kommentars und verweist auf ihn.">
      <ActionForm action={commentToTaskAction} className="grid gap-4 sm:grid-cols-2">
        <input type="hidden" name="orderId" value={orderId} />
        <input type="hidden" name="commentId" value={commentId} />
        <SelectField label="Zuständig" name="assigneeId" defaultValue="" data-autofocus>
          <option value="">Noch niemand</option>
          {team.map((person) => (
            <option key={person.id} value={person.id}>
              {person.name}
            </option>
          ))}
        </SelectField>
        <Field label="Fällig am" name="dueDate" type="date" min={minDate} />
        <div className="sm:col-span-2">
          <DialogActions>
            <SubmitButton pendingLabel="Wird angelegt …">Aufgabe anlegen</SubmitButton>
          </DialogActions>
        </div>
      </ActionForm>
    </Dialog>
  );
}

/** Eine Entscheidung festhalten, die der Kunde am Telefon, per E-Mail oder im Termin mitgeteilt hat. */
export function RecordDecisionDialog({ orderId, itemId, lockVersion, proofTitle, versionNo }: { orderId: string; itemId: string; lockVersion: number; proofTitle: string; versionNo: number }) {
  return (
    <Dialog
      trigger="Entscheidung festhalten"
      triggerClassName="btn btn-quiet btn-sm -ml-2"
      title="Entscheidung des Kunden festhalten"
      description={`„${proofTitle}“, Version ${versionNo} – wenn der Kunde nicht im Portal entschieden hat. Im Verlauf steht, wer die Entscheidung eingetragen hat und auf welchem Weg sie kam.`}
    >
      <ActionForm action={recordDecisionAction} className="grid gap-4">
        <input type="hidden" name="orderId" value={orderId} />
        <input type="hidden" name="itemId" value={itemId} />
        <input type="hidden" name="version" value={lockVersion} />
        <fieldset>
          <legend className="mb-1 text-sm font-medium text-ink-soft">Der Kunde hat</legend>
          <div className="flex flex-wrap gap-x-5 gap-y-1.5">
            <label className="flex items-center gap-2">
              <input type="radio" className="check" name="decision" value="APPROVED" data-autofocus />
              <span>freigegeben</span>
            </label>
            <label className="flex items-center gap-2">
              <input type="radio" className="check" name="decision" value="CHANGES_REQUESTED" />
              <span>eine Änderung verlangt</span>
            </label>
          </div>
        </fieldset>
        <SelectField label="Mitgeteilt per" name="method" defaultValue="Telefon">
          <option value="Telefon">Telefon</option>
          <option value="E-Mail">E-Mail</option>
          <option value="Besprechung">Besprechung</option>
        </SelectField>
        <TextArea label="Kommentar" name="comment" rows={3} maxLength={4000} hint="Bei einem Änderungswunsch erforderlich: Was soll geändert werden?" />
        <DialogActions>
          <SubmitButton pendingLabel="Wird gespeichert …">Entscheidung festhalten</SubmitButton>
        </DialogActions>
      </ActionForm>
    </Dialog>
  );
}
