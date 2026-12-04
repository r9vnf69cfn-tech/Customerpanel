import Link from "next/link";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { FileThumb } from "@/components/ui/file-chip";
import { FileInput } from "@/components/ui/file-input";
import { FilterBar, FilterCheck, FilterReset, FilterSearch, FilterSelect } from "@/components/ui/filter-bar";
import { ActionForm, SelectField, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { EmptyState, Pagination } from "@/components/ui/page";
import { formatDay, toDay } from "@/lib/dates";
import { formatFileSize, plural } from "@/lib/format";
import { FILE_CATEGORY } from "@/lib/labels";
import { hrefWith, pageParam, param, type RawParams } from "@/lib/params";
import { hasPermission } from "@/lib/permissions";
import { UPLOAD_CATEGORIES } from "@/server/files";
import { loadOrderFile } from "../data";
import { uploadFilesAction } from "./actions";
import { FILES_PAGE_SIZE, loadFileDetail, loadFilesPage, type FileDoc } from "./data";
import { FileDetailPanel } from "./detail";

/** Was der Kunde von dieser Datei sieht – in einer Zeile. */
function Visibility({ doc }: { doc: FileDoc }) {
  if (doc.kind === "proof") return <span className="text-ink-mute">über Freigabe</span>;
  if (doc.published) {
    return (
      <span className="inline-flex items-center gap-1.5 text-cobalt-deep">
        <Icon name="eye" size={13} className="flex-none" />
        {doc.published.file.id === doc.current.id ? "Für Kunden sichtbar" : `Kunde sieht Version ${doc.published.no}`}
      </span>
    );
  }
  if (doc.current.uploadedByContactId) return <span className="text-ink-mute">Intern · vom Kunden geliefert</span>;
  return <span className="text-ink-mute">Intern</span>;
}

/** Zweite Zeile: woher die Datei stammt und wozu sie gehört. */
function origin(doc: FileDoc): string {
  const file = doc.current;
  if (doc.kind === "proof" && file.proofVersions[0]) return `Entwurf „${file.proofVersions[0].proof.title}“, Version ${file.proofVersions[0].versionNo}`;
  if (file.materialRequest) return `Zur Anforderung „${file.materialRequest.title}“`;
  return FILE_CATEGORY[file.category] ?? file.category;
}

/**
 * Reiter „Dateien“: die Ablage des Auftrags. Alles ist intern, bis jemand eine Datei bewusst
 * veröffentlicht. Belege (Rechnungen, Angebote) gehören nicht hierher und werden nicht geladen.
 */
export default async function OrderFilesPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<RawParams> }) {
  const { id } = await params;
  const raw = await searchParams;
  const { user, order, perms } = await loadOrderFile(id);
  const base = `/auftraege/${order.id}/dateien`;

  const q = param(raw, "q") ?? "";
  const category = param(raw, "kategorie") ?? "";
  const clientOnly = param(raw, "sichtbar") === "1";
  const selectedId = param(raw, "datei") ?? null;
  // Die Auftragsbestätigung nennt Preise – sie erscheint nur mit Finanz- oder Vertriebsrecht.
  const withConfirmation = perms.finance || hasPermission(user, "sales.view");
  const data = await loadFilesPage(order.id, { q, category, clientOnly, page: pageParam(raw), selectedId }, { withConfirmation });
  const detail = data.selected ? await loadFileDetail(order.id, data.selected) : null;

  const filtered = !!(q || category || clientOnly);
  const href = (patch: Record<string, string | number | null>) => hrefWith(base, raw, patch);
  const categories = [...data.categoryCounts.entries()]
    .map(([value, count]) => ({ value, label: `${FILE_CATEGORY[value] ?? value} (${count})` }))
    .sort((a, b) => a.label.localeCompare(b.label, "de"));
  const uploadDefault = (UPLOAD_CATEGORIES as readonly string[]).includes(category) ? category : "DOCUMENT";
  const selected = data.selected;

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
        <FilterBar label="Dateien filtern">
          <FilterSearch placeholder="Name, Notiz, Person" label="Dateien durchsuchen" defaultValue={q} />
          <FilterSelect name="kategorie" label="Ablage" defaultValue={category} options={categories} allLabel="Alle Ablagen" />
          <FilterCheck name="sichtbar" label="Für Kunden sichtbar" defaultChecked={clientOnly} />
          <FilterReset href={selectedId ? `${base}?datei=${selectedId}` : base} active={filtered} />
        </FilterBar>
        <Dialog trigger={<><Icon name="upload" size={13} /> Dateien hochladen</>} triggerClassName="btn btn-primary btn-sm" title="Dateien hochladen" description="Hochgeladene Dateien sind intern. Der Kunde sieht eine Datei erst, wenn Sie sie bewusst veröffentlichen.">
          <ActionForm action={uploadFilesAction} className="space-y-4">
            <input type="hidden" name="orderId" value={order.id} />
            <SelectField label="Ablage" name="category" defaultValue={uploadDefault}>
              {UPLOAD_CATEGORIES.map((value) => (
                <option key={value} value={value}>
                  {FILE_CATEGORY[value] ?? value}
                </option>
              ))}
            </SelectField>
            <FileInput name="fileIds" label="Dateien" multiple required orderId={order.id} category="ATTACHMENT" hint="Bilder, PDF, Office-Dateien, Videos, ZIP – bis 50 MB je Datei. Schlägt eine Übertragung fehl, lässt sie sich einzeln wiederholen." />
            <TextArea label="Notiz" name="note" rows={2} maxLength={500} hint="Nur intern sichtbar." />
            <p className="text-sm text-ink-mute">Trägt eine Datei den Namen einer vorhandenen Datei derselben Ablage, wird sie deren neue Version. Material des Kunden legen Sie im Reiter „Material“ zur passenden Anforderung.</p>
            <DialogActions>
              <SubmitButton pendingLabel="Wird abgelegt …">Dateien ablegen</SubmitButton>
            </DialogActions>
          </ActionForm>
        </Dialog>
      </div>

      {data.missing && (
        <p className="notice notice-warn mb-4" role="status">
          <Icon name="alert" className="mt-0.5 flex-none" />
          <span>
            Diese Datei gibt es in diesem Auftrag nicht (mehr).{" "}
            <Link href={href({ datei: null })} className="link" scroll={false}>
              Hinweis schließen
            </Link>
          </span>
        </p>
      )}

      <div className={selected ? "grid gap-x-8 gap-y-6 xl:grid-cols-[minmax(0,1fr)_27rem]" : undefined}>
        {selected && detail && (
          <div className="min-w-0 xl:order-2">
            <FileDetailPanel
              orderId={order.id}
              doc={selected}
              detail={detail}
              closeHref={href({ datei: null })}
              rights={{
                publish: perms.publish,
                edit: perms.manage || perms.tasks || selected.current.uploadedByUserId === user.id,
                remove: perms.manage || selected.current.uploadedByUserId === user.id,
              }}
            />
          </div>
        )}

        <div className="min-w-0 xl:order-1">
          <p className="mb-2 text-sm text-ink-mute">
            {filtered ? `${plural(data.total, "Datei", "Dateien")} von ${data.all}` : plural(data.all, "Datei", "Dateien")}
            {data.all > 0 && <> · {data.publishedCount === 0 ? "keine für den Kunden sichtbar" : `${data.publishedCount} für den Kunden sichtbar`}</>}
          </p>
          {data.total === 0 ? (
            filtered ? (
              <EmptyState icon="search" title="Keine Datei passt zu diesen Filtern." action={<Link href={base} className="btn btn-secondary btn-sm">Filter zurücksetzen</Link>} />
            ) : (
              <EmptyState icon="folder" title="In diesem Auftrag liegt noch keine Datei.">
                Legen Sie Entwürfe, Inhalte und Dokumente hier ab. Sie bleiben intern, bis Sie eine Datei für den Kunden veröffentlichen.
              </EmptyState>
            )
          ) : (
            <ul className="border-t border-line-strong">
              {data.docs.map((doc) => {
                const file = doc.current;
                const active = selected?.current.id === file.id;
                const versionLabel = doc.versions.length > 1 || doc.versionNo > 1 ? `Version ${doc.versionNo}` : null;
                return (
                  <li key={file.id} className={`grid grid-cols-[2.75rem_minmax(0,1fr)] items-start gap-x-3 gap-y-1 border-b border-line py-2.5 pr-1 sm:items-center ${selected ? "" : "lg:grid-cols-[2.75rem_minmax(0,1fr)_13rem_9.5rem]"} ${active ? "bg-cobalt-wash/50 outline outline-1 -outline-offset-1 outline-cobalt-line" : ""}`}>
                    <FileThumb file={file} size={44} />
                    <div className="min-w-0">
                      <Link href={href({ datei: file.id })} scroll={false} className="text-base font-medium text-ink hover:underline [overflow-wrap:anywhere]" aria-current={active ? "true" : undefined}>
                        {file.originalName}
                      </Link>
                      {versionLabel && <span className="num ml-2 text-xs text-ink-mute">{versionLabel}</span>}
                      <p className="text-sm text-ink-mute [overflow-wrap:anywhere]">{origin(doc)}</p>
                      <p className={`mt-0.5 flex flex-wrap gap-x-3 text-sm ${selected ? "" : "lg:hidden"}`}>
                        <Visibility doc={doc} />
                        <span className="text-ink-mute">
                          {file.uploaderLabel ?? "–"}, <span className="num">{formatDay(toDay(file.createdAt))}</span> · <span className="num">{formatFileSize(file.sizeBytes)}</span>
                        </span>
                      </p>
                    </div>
                    {!selected && (
                      <>
                        <p className="hidden text-sm lg:block">
                          <Visibility doc={doc} />
                        </p>
                        <p className="hidden text-sm text-ink-mute lg:block">
                          <span className="block truncate">{file.uploaderLabel ?? "–"}</span>
                          <span className="num">{formatDay(toDay(file.createdAt))}</span> · <span className="num">{formatFileSize(file.sizeBytes)}</span>
                        </p>
                      </>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          <Pagination page={data.page} pageSize={FILES_PAGE_SIZE} total={data.total} hrefFor={(page) => href({ seite: page === 1 ? null : page })} />
          {data.all > 0 && (
            <p className="mt-4 max-w-2xl text-sm text-ink-mute">
              Rechnungen und Angebote stehen nicht in der Ablage{perms.finance ? <> – sie finden sich im Reiter „Finanzen“</> : null}. Entwürfe gehen über eine Freigabe zum Kunden.
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
