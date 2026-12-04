import Link from "next/link";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { FileInput } from "@/components/ui/file-input";
import { ActionButton, ActionForm, Field, SelectField, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { State } from "@/components/ui/page";
import { clock, formatDay, toDay } from "@/lib/dates";
import { fileKind, formatFileSize } from "@/lib/format";
import { FILE_CATEGORY, MATERIAL_STATUS } from "@/lib/labels";
import { ALLOWED_TYPES } from "@/lib/storage";
import { GRANT_MAX_DAYS, GRANT_MAX_DOWNLOADS, UPLOAD_CATEGORIES, type GrantState } from "@/server/files";
import { deleteFileAction, newVersionAction, publishFileAction, revokeGrantAction, unpublishFileAction, updateFileAction } from "./actions";
import { isPublished, type FileDetail, type FileDoc, type FileRow } from "./data";
import { GrantDialog } from "./grant-dialog";

const GRANT_STATE: Record<GrantState, { label: string; tone: "ok" | "neutral" | "bad" }> = {
  ACTIVE: { label: "Gültig", tone: "ok" },
  EXPIRED: { label: "Abgelaufen", tone: "neutral" },
  USED_UP: { label: "Aufgebraucht", tone: "neutral" },
  REVOKED: { label: "Widerrufen", tone: "neutral" },
};

const fileUrl = (id: string, download = false) => `/api/dateien/${id}${download ? "?download=1" : ""}`;

function Preview({ file }: { file: FileRow }) {
  const kind = fileKind(file.mimeType);
  if (kind === "image") {
    return (
      <a href={fileUrl(file.id)} target="_blank" rel="noopener" className="block border border-line bg-well" title="In voller Größe öffnen">
        {/* Private Datei aus der geprüften Route – bewusst ohne Bildoptimierung. */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={fileUrl(file.id)} alt={`Vorschau von ${file.originalName}`} className="mx-auto max-h-[26rem] w-auto max-w-full object-contain" />
      </a>
    );
  }
  if (kind === "pdf") {
    return (
      <div className="border border-line bg-well">
        <iframe src={`${fileUrl(file.id)}#view=FitH&toolbar=0`} title={`Vorschau von ${file.originalName}`} className="block h-[26rem] w-full" loading="lazy" />
      </div>
    );
  }
  if (kind === "video") {
    return (
      <div className="border border-line bg-ink">
        <video src={fileUrl(file.id)} controls preload="metadata" className="mx-auto block max-h-[26rem] w-full" />
      </div>
    );
  }
  return (
    <div className="flex items-center gap-3 border border-line bg-well px-4 py-5 text-sm text-ink-mute">
      <Icon name="file" size={20} className="flex-none" />
      <span>Für diesen Dateityp gibt es keine Vorschau. Öffnen Sie die Datei oder laden Sie sie herunter.</span>
    </div>
  );
}

function when(date: Date) {
  return (
    <span className="num">
      {formatDay(toDay(date))}, {clock(date)}
    </span>
  );
}

export interface DetailRights {
  /** Veröffentlichen, Zurücknehmen, Downloadlinks (`portal.publish`). */
  publish: boolean;
  /** Umbenennen, Ablage, Notiz. */
  edit: boolean;
  remove: boolean;
}

export function FileDetailPanel({ orderId, doc, detail, rights, closeHref }: { orderId: string; doc: FileDoc; detail: FileDetail; rights: DetailRights; closeHref: string }) {
  const file = doc.current;
  const base = `/auftraege/${orderId}`;
  const typeLabel = ALLOWED_TYPES[file.mimeType]?.label ?? file.mimeType;
  const managed = doc.kind === "work" || doc.kind === "material";
  const published = doc.published;
  const olderPublished = published && published.file.id !== file.id ? published : null;
  const publishedBy = published?.file.publishedById ? (detail.userName.get(published.file.publishedById) ?? null) : null;
  const versioned = doc.kind === "work";
  const versionLabel = doc.versions.length > 1 || doc.versionNo > 1 ? `Version ${doc.versionNo}` : null;
  const fields = { orderId, fileId: file.id };
  const activeGrants = detail.grants.filter((g) => g.state === "ACTIVE").length;

  return (
    <aside aria-label={`Datei ${file.originalName}`} className="min-w-0 xl:sticky xl:top-28 xl:max-h-[calc(100vh-8rem)] xl:self-start xl:overflow-y-auto xl:pr-1">
      <div className="flex items-start justify-between gap-3 border-b border-line-strong pb-2">
        <div className="min-w-0">
          <h2 className="text-md font-medium text-ink [overflow-wrap:anywhere]">{file.originalName}</h2>
          <p className="mt-0.5 text-sm text-ink-mute">
            {FILE_CATEGORY[file.category] ?? file.category}
            {versionLabel ? ` · ${versionLabel}` : ""} · <span className="num">{formatFileSize(file.sizeBytes)}</span> · {typeLabel}
          </p>
        </div>
        <Link href={closeHref} scroll={false} className="btn btn-quiet btn-icon btn-sm flex-none" aria-label="Datei schließen">
          <Icon name="close" size={13} />
        </Link>
      </div>

      <div className="mt-3">
        <Preview file={file} />
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        <a href={fileUrl(file.id)} target="_blank" rel="noopener" className="btn btn-secondary btn-sm">
          <Icon name="external" size={13} /> In neuem Tab öffnen
        </a>
        <a href={fileUrl(file.id, true)} className="btn btn-secondary btn-sm">
          <Icon name="download" size={13} /> Herunterladen
        </a>
        {versioned && (
          <Dialog trigger={<><Icon name="upload" size={13} /> Neue Version</>} triggerClassName="btn btn-secondary btn-sm" title={`Neue Version: ${file.originalName}`} description={`Die neue Fassung wird Version ${doc.versions[0].no + 1}. Frühere Fassungen bleiben abrufbar.`}>
            <ActionForm action={newVersionAction} className="space-y-4">
              <input type="hidden" name="orderId" value={orderId} />
              <input type="hidden" name="fileId" value={file.id} />
              <FileInput name="newFileId" label="Neue Fassung" required orderId={orderId} category="ATTACHMENT" hint={`Gleicher Dateityp wie bisher (${typeLabel}). Die Datei erhält den Namen der bisherigen Fassung.`} />
              <TextArea label="Was hat sich geändert?" name="note" rows={2} maxLength={500} />
              {published && <p className="text-sm text-ink-mute">Der Kunde sieht weiterhin Version {published.no}, bis Sie die neue Fassung bewusst veröffentlichen.</p>}
              <DialogActions>
                <SubmitButton pendingLabel="Wird abgelegt …">Als neue Version ablegen</SubmitButton>
              </DialogActions>
            </ActionForm>
          </Dialog>
        )}
        {managed && rights.edit && (
          <Dialog trigger={<><Icon name="edit" size={13} /> Umbenennen</>} triggerClassName="btn btn-quiet btn-sm" title="Datei bearbeiten">
            <ActionForm action={updateFileAction} className="space-y-4">
              <input type="hidden" name="orderId" value={orderId} />
              <input type="hidden" name="fileId" value={file.id} />
              <Field label="Dateiname" name="name" required maxLength={180} defaultValue={file.originalName} data-autofocus hint="Die Endung bleibt erhalten." />
              {doc.kind === "work" && (
                <SelectField label="Ablage" name="category" defaultValue={file.category}>
                  {UPLOAD_CATEGORIES.map((category) => (
                    <option key={category} value={category}>
                      {FILE_CATEGORY[category] ?? category}
                    </option>
                  ))}
                </SelectField>
              )}
              <TextArea label="Notiz" name="note" rows={2} maxLength={500} defaultValue={file.note ?? ""} hint="Nur intern sichtbar." />
              {doc.versions.length > 1 && <p className="text-sm text-ink-mute">Name und Ablage gelten für diese Fassung. Frühere Fassungen behalten ihren Namen und werden dadurch zu einer eigenen Datei.</p>}
              <DialogActions>
                <SubmitButton pendingLabel="Speichert …">Speichern</SubmitButton>
              </DialogActions>
            </ActionForm>
          </Dialog>
        )}
        {managed && rights.remove && (
          <ActionButton
            action={deleteFileAction}
            fields={fields}
            className="btn btn-quiet btn-sm text-red"
            confirm={`„${file.originalName}“${versionLabel ? ` (${versionLabel})` : ""} löschen?${isPublished(file) ? " Der Kunde sieht die Datei dann nicht mehr." : ""}${activeGrants > 0 ? " Gültige Downloadlinks werden widerrufen." : ""}`}
          >
            <Icon name="trash" size={13} /> Löschen
          </ActionButton>
        )}
      </div>

      {/* Sichtbarkeit: intern ist der Normalfall, veröffentlicht wird bewusst. */}
      <section className="mt-5" aria-label="Sichtbarkeit">
        <h3 className="label border-b border-line pb-1.5">Sichtbarkeit</h3>
        {doc.kind === "proof" ? (
          <p className="mt-2 text-sm text-ink-soft">
            Diese Datei gehört zum Entwurf „{file.proofVersions[0]?.proof.title ?? file.originalName}“. Der Kunde sieht sie, sobald sie in einer Freigabe vorgelegt wird.{" "}
            {file.proofVersions[0] && (
              <Link href={`${base}/freigaben/entwurf/${file.proofVersions[0].proof.id}`} className="link">
                Zum Entwurf
              </Link>
            )}
          </p>
        ) : doc.kind === "record" ? (
          <p className="mt-2 text-sm text-ink-soft">Die Auftragsbestätigung ist ein Beleg des Auftrags. {isPublished(file) ? "Der Kunde findet sie im Portal bei seinem Auftrag." : "Sie ist nur intern sichtbar."}</p>
        ) : (
          <>
            <div className="mt-2 flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
              <div className="min-w-0 text-sm">
                {published ? (
                  <>
                    <p className="flex items-center gap-1.5 font-medium text-cobalt-deep">
                      <Icon name="eye" size={14} className="flex-none" /> Für den Kunden sichtbar{olderPublished ? ` – Version ${olderPublished.no}` : ""}
                    </p>
                    <p className="mt-0.5 text-ink-mute">
                      Veröffentlicht am {published.file.publishedAt && when(published.file.publishedAt)}
                      {publishedBy ? ` von ${publishedBy}` : ""}. Die Kontakte des Auftrags sehen die Datei im Portal.
                    </p>
                  </>
                ) : (
                  <>
                    <p className="flex items-center gap-1.5 font-medium text-ink">
                      <Icon name="lock" size={14} className="flex-none text-ink-mute" /> Intern
                    </p>
                    <p className="mt-0.5 text-ink-mute">{file.uploadedByContactId ? "Vom Kunden hochgeladen: Wer die Datei geliefert hat, sieht sie weiterhin; andere Kontakte nicht." : "Der Kunde sieht diese Datei nicht."}</p>
                  </>
                )}
              </div>
              {rights.publish && (
                <div className="flex flex-wrap gap-1.5">
                  {!isPublished(file) && (
                    <ActionButton
                      action={publishFileAction}
                      fields={fields}
                      className="btn btn-primary btn-sm"
                      confirm={olderPublished ? `Version ${doc.versionNo} von „${file.originalName}“ veröffentlichen? Sie ersetzt für den Kunden Version ${olderPublished.no}.` : `„${file.originalName}“ für den Kunden veröffentlichen? Alle Kontakte dieses Auftrags mit Portalzugang können die Datei dann ansehen und herunterladen.`}
                    >
                      <Icon name="eye" size={13} /> {olderPublished ? `Version ${doc.versionNo} veröffentlichen` : "Für Kunden veröffentlichen"}
                    </ActionButton>
                  )}
                  {published && (
                    <ActionButton action={unpublishFileAction} fields={{ orderId, fileId: published.file.id }} className="btn btn-secondary btn-sm" confirm={`Veröffentlichung von „${published.file.originalName}“ zurücknehmen? Der Kunde sieht die Datei dann nicht mehr im Portal.`}>
                      <Icon name="eye-off" size={13} /> Veröffentlichung zurücknehmen
                    </ActionButton>
                  )}
                </div>
              )}
            </div>
            {olderPublished && (
              <p className="notice notice-warn mt-2">
                <Icon name="alert" className="mt-0.5 flex-none" />
                <span>
                  Der Kunde sieht noch Version {olderPublished.no}. Version {doc.versionNo} ist intern.
                </span>
              </p>
            )}
            {!rights.publish && <p className="mt-2 text-xs text-ink-mute">Veröffentlichen und Zurücknehmen ist der Projektleitung vorbehalten.</p>}
          </>
        )}
      </section>

      <section className="mt-5" aria-label="Angaben zur Datei">
        <h3 className="label border-b border-line pb-1.5">Angaben</h3>
        <dl className="mt-2 grid grid-cols-[8rem_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-sm">
          <dt className="text-ink-mute">Hochgeladen</dt>
          <dd className="text-ink-soft [overflow-wrap:anywhere]">
            {file.uploaderLabel ?? "–"}, {when(file.createdAt)}
          </dd>
          {file.materialRequest && (
            <>
              <dt className="text-ink-mute">Anforderung</dt>
              <dd className="min-w-0 text-ink-soft">
                <Link href={`${base}/material#material-${file.materialRequest.id}`} className="link [overflow-wrap:anywhere]">
                  {file.materialRequest.title}
                </Link>{" "}
                <State tone={MATERIAL_STATUS[file.materialRequest.status]?.tone}>{MATERIAL_STATUS[file.materialRequest.status]?.label ?? file.materialRequest.status}</State>
              </dd>
            </>
          )}
          {file.note && (
            <>
              <dt className="text-ink-mute">Notiz</dt>
              <dd className="prose-plain text-ink-soft [overflow-wrap:anywhere]">{file.note}</dd>
            </>
          )}
        </dl>
      </section>

      {doc.versions.length > 1 && (
        <section className="mt-5" aria-label="Versionen">
          <h3 className="label border-b border-line pb-1.5">Versionen</h3>
          <ul>
            {doc.versions.map((v) => (
              <li key={v.file.id} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 border-b border-line py-1.5 text-sm">
                <span className="min-w-0">
                  <span className={`num ${v.file.id === file.id ? "font-medium text-ink" : "text-ink-soft"}`}>Version {v.no}</span>
                  {v.file.id === file.id && <span className="text-ink-mute"> · aktuell</span>}
                  {isPublished(v.file) && (
                    <span className="ml-2 inline-flex items-center gap-1 text-cobalt-deep">
                      <Icon name="eye" size={12} /> sieht der Kunde
                    </span>
                  )}
                  <span className="block text-xs text-ink-mute [overflow-wrap:anywhere]">
                    {v.file.uploaderLabel ?? "–"}, {when(v.file.createdAt)} · <span className="num">{formatFileSize(v.file.sizeBytes)}</span>
                    {v.file.note ? ` · ${v.file.note}` : ""}
                  </span>
                </span>
                <span className="flex flex-none items-center gap-3">
                  <a href={fileUrl(v.file.id)} target="_blank" rel="noopener" className="link">
                    Öffnen
                  </a>
                  <a href={fileUrl(v.file.id, true)} className="link" aria-label={`Version ${v.no} herunterladen`}>
                    Laden
                  </a>
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {doc.kind !== "record" && (rights.publish || detail.grants.length > 0) && (
        <section className="mt-5" aria-label="Downloadlinks">
          <div className="flex flex-wrap items-end justify-between gap-2 border-b border-line pb-1.5">
            <h3 className="label">Downloadlinks</h3>
            {rights.publish && <GrantDialog orderId={orderId} fileId={file.id} fileName={file.originalName} maxDays={GRANT_MAX_DAYS} maxDownloads={GRANT_MAX_DOWNLOADS} />}
          </div>
          {detail.grants.length === 0 ? (
            <p className="mt-2 text-sm text-ink-mute">Kein Downloadlink. Ein Link gibt genau diese Fassung an jemanden ohne Portalzugang weiter – mit Ablauf, begrenzten Abrufen und jederzeit widerrufbar.</p>
          ) : (
            <ul>
              {detail.grants.map((g) => (
                <li key={g.id} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 border-b border-line py-1.5 text-sm">
                  <span className="min-w-0">
                    <State tone={GRANT_STATE[g.state].tone}>{GRANT_STATE[g.state].label}</State>
                    <span className="ml-2 text-ink-soft">
                      <span className="num">
                        {g.usedCount} von {g.maxDownloads}
                      </span>{" "}
                      Abrufen
                    </span>
                    <span className="block text-xs text-ink-mute [overflow-wrap:anywhere]">
                      {g.state === "REVOKED" && g.revokedAt ? <>widerrufen am {when(g.revokedAt)}</> : <>{g.state === "EXPIRED" ? "abgelaufen am" : "gültig bis"} {when(g.expiresAt)}</>} · erstellt von {g.createdBy ?? "–"} am <span className="num">{formatDay(toDay(g.createdAt))}</span>
                      {doc.versions.length > 1 ? ` · Version ${g.versionNo}` : ""}
                    </span>
                  </span>
                  {rights.publish && g.state === "ACTIVE" && (
                    <ActionButton action={revokeGrantAction} fields={{ orderId, grantId: g.id }} className="btn btn-quiet btn-sm" confirm="Downloadlink widerrufen? Er lässt sich danach nicht mehr abrufen.">
                      Widerrufen
                    </ActionButton>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {detail.log.length > 0 && (
        <section className="mt-5" aria-label="Protokoll">
          <h3 className="label border-b border-line pb-1.5">Protokoll</h3>
          <ul>
            {detail.log.map((entry) => (
              <li key={entry.id} className="border-b border-line py-1.5 text-sm">
                <span className="text-ink-soft [overflow-wrap:anywhere]">{entry.summary}</span>
                <span className="block text-xs text-ink-mute">
                  {entry.actorLabel ?? "System"}, {when(entry.at)}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </aside>
  );
}
