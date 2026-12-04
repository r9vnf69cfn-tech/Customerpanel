import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { FileChip, FileThumb } from "@/components/ui/file-chip";
import { FileInput } from "@/components/ui/file-input";
import { ActionButton, ActionForm, CheckField, Field, SelectField, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { Fact, Section, State } from "@/components/ui/page";
import { formatDay, formatInstant } from "@/lib/dates";
import { PROOF_STATUS } from "@/lib/labels";
import { FIELD_STATUS, FIELD_TYPE, PAGE_ACCEPTANCE, PAGE_CONTENT_STATUS, PAGE_DESIGN_STATUS } from "@/lib/site-labels";
import { loadOrderFile } from "../../../data";
import { acceptPageAction, archivePageAction, enterContentAction, removeFieldAction, reopenPageAction, restorePageAction, reviewContentAction, saveFieldAction, updatePageAction } from "../../actions";
import { loadSitePage, pageHold } from "../../data";

export const metadata: Metadata = { title: "Unterseite" };

const DECISION: Record<string, string> = { PENDING: "Entscheidung offen", APPROVED: "freigegeben", CHANGES_REQUESTED: "Änderung verlangt" };

/** Eine Unterseite: links die Inhalte Feld für Feld mit Rückmeldung, rechts Angaben, Design und Abnahme. */
export default async function SitePageDetail({ params }: { params: Promise<{ id: string; pageId: string }> }) {
  const { id, pageId } = await params;
  const { order, perms } = await loadOrderFile(id);
  const data = await loadSitePage(order.id, pageId);
  if (!data) notFound();
  const { page, fields, files, tree, staff } = data;
  const base = `/auftraege/${order.id}`;
  const canEdit = perms.tasks || perms.manage;
  const archived = page.acceptanceStatus === "DROPPED";
  const hold = pageHold(page);
  const content = PAGE_CONTENT_STATUS[page.contentStatus] ?? PAGE_CONTENT_STATUS.REQUESTED;
  const design = PAGE_DESIGN_STATUS[page.designStatus] ?? PAGE_DESIGN_STATUS.OPEN;
  const acceptance = PAGE_ACCEPTANCE[page.acceptanceStatus] ?? PAGE_ACCEPTANCE.OPEN;
  const byKey = new Map(page.contents.map((c) => [c.fieldKey, c]));
  const isHome = page.path === "/";
  const ownSlug = page.path.split("/").pop() ?? "";
  const possibleParents = tree.filter((r) => r.page.id !== page.id && !r.page.path.startsWith(`${page.path}/`) && r.page.path !== "/");
  const owner = staff.find((u) => u.id === page.ownerUserId) ?? null;
  const hidden = (
    <>
      <input type="hidden" name="orderId" value={order.id} />
      <input type="hidden" name="pageId" value={page.id} />
    </>
  );

  return (
    <div>
      <Link href={`${base}/website`} className="inline-flex items-center gap-1.5 text-sm text-ink-mute hover:text-ink">
        <Icon name="arrow-left" size={12} /> Seiteninventar
      </Link>
      <header className="mb-6 mt-2 flex flex-wrap items-end justify-between gap-x-6 gap-y-2">
        <div className="min-w-0">
          <h2 className="text-xl [overflow-wrap:anywhere]">{page.title}</h2>
          <p className="text-sm text-ink-mute [overflow-wrap:anywhere]">{page.path}</p>
        </div>
        <div className="text-sm">
          <State tone={hold.tone}>{hold.text}</State>
          {hold.side !== "NONE" && <span className="ml-2 text-ink-mute">{hold.side === "CLIENT" ? "wartet auf den Kunden" : "liegt bei uns"}</span>}
        </div>
      </header>

      {archived && (
        <div className="notice notice-warn mb-6 flex flex-wrap items-center justify-between gap-3">
          <span>Diese Seite ist archiviert. Inhalte und Entwürfe bleiben erhalten.</span>
          {perms.manage && (
            <ActionButton action={restorePageAction} fields={{ orderId: order.id, pageId: page.id }} className="btn btn-secondary btn-sm">
              Zurück ins Inventar
            </ActionButton>
          )}
        </div>
      )}

      <div className="grid gap-x-12 gap-y-10 lg:grid-cols-[minmax(0,1fr)_22rem]">
        <Section
          title="Inhalte"
          description={<State tone={content.tone}>{content.label}</State>}
          actions={
            canEdit && !archived ? (
              <Dialog trigger={<><Icon name="plus" size={12} /> Feld ergänzen</>} triggerClassName="btn btn-secondary btn-sm" title="Inhaltsfeld ergänzen" description="Der Kunde sieht das Feld im Portal an dieser Unterseite.">
                <ActionForm action={saveFieldAction} className="grid gap-4">
                  {hidden}
                  <Field label="Bezeichnung" name="label" required maxLength={80} placeholder="z. B. Öffnungszeiten" data-autofocus />
                  <SelectField label="Art" name="type" defaultValue="text">
                    {Object.entries(FIELD_TYPE).map(([value, label]) => (
                      <option key={value} value={value}>{label}</option>
                    ))}
                  </SelectField>
                  <TextArea label="Beispiel" name="example" rows={2} maxLength={600} hint="Zeigt dem Kunden, was gemeint ist." />
                  <CheckField name="required" label="Pflichtfeld" hint="Ohne dieses Feld gilt der Inhalt der Seite nicht als vollständig." />
                  <DialogActions>
                    <SubmitButton>Feld ergänzen</SubmitButton>
                  </DialogActions>
                </ActionForm>
              </Dialog>
            ) : undefined
          }
        >
          {fields.length === 0 ? (
            <p className="rounded-md border border-dashed border-line-strong px-5 py-6 text-sm text-ink-mute">Für diese Seite sind noch keine Inhaltsfelder angelegt. Ergänzen Sie das erste Feld – dann kann der Kunde im Portal liefern.</p>
          ) : (
            <ul className="border-t border-line-strong">
              {fields.map((field) => {
                const c = byKey.get(field.key);
                const has = !!c && (c.value.trim() !== "" || !!c.fileId);
                const status = has ? (c!.status in FIELD_STATUS ? c!.status : "DRAFT") : "EMPTY";
                const state = FIELD_STATUS[status];
                const file = c?.fileId ? files.get(c.fileId) : undefined;
                const reviewable = has && c!.status !== "DRAFT";
                return (
                  <li key={field.key} id={`feld-${field.key}`} className="border-b border-line py-4">
                    <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                      <h3 className="min-w-0 font-semibold [overflow-wrap:anywhere]">
                        {field.label}
                        <span className="ml-2 text-sm font-normal text-ink-mute">
                          {FIELD_TYPE[field.type]}
                          {field.required ? " · Pflicht" : " · freiwillig"}
                        </span>
                      </h3>
                      <State tone={state.tone}>{status === "DRAFT" ? "Zwischenstand, noch nicht gesendet" : state.label}</State>
                    </div>
                    {field.example && <p className="mt-0.5 text-sm text-ink-mute [overflow-wrap:anywhere]">Beispiel: {field.example}</p>}

                    {has ? (
                      <div className={`mt-2 ${status === "DRAFT" ? "opacity-70" : ""}`}>
                        {file && (
                          <div className="flex min-w-0 items-center gap-3">
                            {file.mimeType.startsWith("image/") && <FileThumb file={file} size={56} />}
                            <FileChip file={file} />
                          </div>
                        )}
                        {c!.fileId && !file && <p className="text-sm text-ink-mute">Die Datei ist nicht mehr vorhanden.</p>}
                        {c!.value && <p className="mt-1 max-w-prose whitespace-pre-wrap text-ink [overflow-wrap:anywhere]">{c!.value}</p>}
                        <p className="mt-1 text-xs text-ink-mute">
                          {c!.updatedBy ?? "–"} · <span className="num">{formatInstant(c!.updatedAt)}</span>
                        </p>
                      </div>
                    ) : (
                      <p className="mt-2 text-sm text-ink-mute">Noch nichts geliefert.</p>
                    )}
                    {c?.status === "REVISE" && c.feedback && (
                      <p className="notice notice-warn mt-2 text-sm [overflow-wrap:anywhere]">
                        <span className="font-medium">Unsere Rückmeldung:</span> {c.feedback}
                      </p>
                    )}

                    {canEdit && !archived && (
                      <div className="mt-3 flex flex-wrap items-center gap-1.5">
                        {reviewable && c!.status !== "ACCEPTED" && (
                          <ActionButton action={reviewContentAction} fields={{ orderId: order.id, pageId: page.id, fieldKey: field.key, decision: "ACCEPTED" }} className="btn btn-ok btn-sm">
                            Annehmen
                          </ActionButton>
                        )}
                        {reviewable && (
                          <Dialog trigger="Überarbeitung erbitten" triggerClassName="btn btn-secondary btn-sm" title={`„${field.label}“ zurückgeben`} description="Der Hinweis steht für den Kunden direkt am Feld; er wird per E-Mail benachrichtigt.">
                            <ActionForm action={reviewContentAction} className="grid gap-4">
                              {hidden}
                              <input type="hidden" name="fieldKey" value={field.key} />
                              <input type="hidden" name="decision" value="REVISE" />
                              <TextArea label="Was soll der Kunde ändern?" name="feedback" rows={4} required maxLength={1000} defaultValue={c?.status === "REVISE" ? (c.feedback ?? "") : ""} data-autofocus />
                              <DialogActions>
                                <SubmitButton>Rückmeldung senden</SubmitButton>
                              </DialogActions>
                            </ActionForm>
                          </Dialog>
                        )}
                        <Dialog trigger={has ? "Selbst ändern" : "Selbst eintragen"} triggerClassName="btn btn-quiet btn-sm" title={`„${field.label}“ eintragen`} description="Was die Agentur einträgt, gilt als angenommen.">
                          <ActionForm action={enterContentAction} className="grid gap-4">
                            {hidden}
                            <input type="hidden" name="fieldKey" value={field.key} />
                            {field.type === "image" ? (
                              <>
                                <FileInput name="fileId" label="Bild" accept="image/*" orderId={order.id} category="CONTENT" />
                                <Field label="Bildbeschreibung" name="value" maxLength={300} defaultValue={c?.value ?? ""} hint="Für Suchmaschinen und Vorlesehilfen." />
                              </>
                            ) : field.type === "longtext" ? (
                              <TextArea label={field.label} name="value" rows={8} maxLength={12000} defaultValue={c?.value ?? ""} data-autofocus />
                            ) : (
                              <Field label={field.label} name="value" maxLength={300} defaultValue={c?.value ?? ""} data-autofocus />
                            )}
                            <DialogActions>
                              <SubmitButton>Eintragen</SubmitButton>
                            </DialogActions>
                          </ActionForm>
                        </Dialog>
                        <Dialog trigger={<Icon name="edit" size={12} />} triggerLabel={`Feld ${field.label} bearbeiten`} triggerClassName="btn btn-quiet btn-sm btn-icon" title="Inhaltsfeld bearbeiten">
                          <ActionForm action={saveFieldAction} className="grid gap-4">
                            {hidden}
                            <input type="hidden" name="fieldKey" value={field.key} />
                            <Field label="Bezeichnung" name="label" required maxLength={80} defaultValue={field.label} data-autofocus />
                            <SelectField label="Art" name="type" defaultValue={field.type} hint={has ? "Liegt Inhalt vor, lässt sich die Art nicht mehr ändern." : undefined}>
                              {Object.entries(FIELD_TYPE).map(([value, label]) => (
                                <option key={value} value={value}>{label}</option>
                              ))}
                            </SelectField>
                            <TextArea label="Beispiel" name="example" rows={2} maxLength={600} defaultValue={field.example ?? ""} />
                            <CheckField name="required" label="Pflichtfeld" defaultChecked={field.required} />
                            <DialogActions>
                              <SubmitButton>Speichern</SubmitButton>
                            </DialogActions>
                          </ActionForm>
                        </Dialog>
                        {!has && (
                          <ActionButton action={removeFieldAction} fields={{ orderId: order.id, pageId: page.id, fieldKey: field.key }} className="btn btn-quiet btn-sm btn-icon" confirm={`Feld „${field.label}“ entfernen?`} ariaLabel={`Feld ${field.label} entfernen`} title="Feld entfernen">
                            <Icon name="trash" size={12} />
                          </ActionButton>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          <p className="mt-3 text-sm text-ink-mute">
            Der Kunde liefert im Portal unter <span className="[overflow-wrap:anywhere]">/portal/auftraege/…/inhalte</span> direkt an dieser Unterseite.
          </p>
        </Section>

        <div className="space-y-9">
          <Section title="Angaben">
            {canEdit && !archived ? (
              <ActionForm action={updatePageAction} className="grid gap-3.5">
                {hidden}
                {isHome && <input type="hidden" name="home" value="true" />}
                <Field label="Name" name="title" required maxLength={120} defaultValue={page.title} size="sm" />
                {!isHome && (
                  <div className="grid grid-cols-2 gap-3">
                    <SelectField label="Liegt unter" name="parentId" defaultValue={data.parentId ?? ""} size="sm">
                      <option value="">Oberste Ebene</option>
                      {possibleParents.map((r) => (
                        <option key={r.page.id} value={r.page.id}>
                          {"– ".repeat(r.depth)}
                          {r.page.title}
                        </option>
                      ))}
                    </SelectField>
                    <Field label="Adressteil" name="slug" maxLength={80} defaultValue={ownSlug} size="sm" />
                  </div>
                )}
                <TextArea label="Ziel der Seite" name="goal" rows={2} maxLength={500} defaultValue={page.goal} size="sm" />
                <SelectField label="Verantwortlich" name="ownerUserId" defaultValue={page.ownerUserId ?? ""} size="sm">
                  <option value="">Noch niemand</option>
                  {staff.map((u) => (
                    <option key={u.id} value={u.id}>{u.name}</option>
                  ))}
                </SelectField>
                <Field label="SEO-Titel" name="seoTitle" maxLength={120} defaultValue={page.seoTitle} size="sm" hint="Etwa 50 bis 60 Zeichen." />
                <TextArea label="SEO-Beschreibung" name="seoDescription" rows={2} maxLength={300} defaultValue={page.seoDescription} size="sm" />
                <TextArea label="Interne Notiz" name="notes" rows={2} maxLength={2000} defaultValue={page.notes} size="sm" />
                <div>
                  <SubmitButton className="btn btn-secondary btn-sm">Angaben speichern</SubmitButton>
                </div>
              </ActionForm>
            ) : (
              <dl className="grid gap-3">
                <Fact label="Ziel der Seite">{page.goal || "–"}</Fact>
                <Fact label="Verantwortlich">{owner?.name ?? "–"}</Fact>
                <Fact label="SEO-Titel">{page.seoTitle || "–"}</Fact>
                <Fact label="SEO-Beschreibung">{page.seoDescription || "–"}</Fact>
                <Fact label="Interne Notiz">{page.notes || "–"}</Fact>
              </dl>
            )}
          </Section>

          <Section title="Design" description={<State tone={design.tone}>{design.label}</State>}>
            {page.proofs.length === 0 ? (
              <p className="text-sm text-ink-mute">
                Zu dieser Seite gibt es noch keinen Entwurf. Entwürfe, Versionsvergleich und Korrekturrunden liegen im <Link href={`${base}/freigaben`} className="link">Freigabecenter</Link>.
              </p>
            ) : (
              <ul className="border-t border-line">
                {page.proofs.map((proof) => {
                  const latest = proof.versions[0];
                  const open = proof.versions.flatMap((v) => v.approvalItems).find((i) => i.approvalRequest.status === "OPEN");
                  return (
                    <li key={proof.id} className="border-b border-line py-2.5 text-sm">
                      <Link href={`${base}/freigaben/entwurf/${proof.id}`} className="font-medium text-ink [overflow-wrap:anywhere] hover:underline">
                        {proof.title}
                      </Link>
                      <p className="text-ink-mute">
                        {PROOF_STATUS[proof.status]?.label ?? proof.status}
                        {latest ? ` · Version ${latest.versionNo} vom ${formatDay(latest.createdAt)}` : " · noch keine Version"}
                      </p>
                      {proof.versions.map((v) =>
                        v.approvalItems
                          .filter((i) => i.decision !== "PENDING")
                          .map((i, n) => (
                            <p key={`${v.id}-${n}`} className="text-xs text-ink-mute">
                              Version {v.versionNo}: {DECISION[i.decision] ?? i.decision}
                              {i.decidedByName ? ` durch ${i.decidedByName}` : ""}
                              {i.decidedAt ? `, ${formatDay(i.decidedAt)}` : ""}
                            </p>
                          )),
                      )}
                      {open && (
                        <Link href={`${base}/freigaben/${open.approvalRequest.id}`} className="link text-xs">
                          Offene Freigabe ansehen
                        </Link>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </Section>

          <Section title="Abnahme" description={<State tone={acceptance.tone}>{acceptance.label}</State>}>
            {page.acceptanceStatus === "ACCEPTED" ? (
              <>
                <p className="text-sm text-ink-soft [overflow-wrap:anywhere]">{data.acceptance?.summary ?? `Abgenommen am ${formatDay(page.acceptedAt)}`}{data.acceptance ? ` · ${formatDay(page.acceptedAt)}` : ""}</p>
                {perms.approvals && (
                  <div className="mt-2">
                    <Dialog trigger="Abnahme zurücknehmen" triggerClassName="btn btn-quiet btn-sm" title="Abnahme zurücknehmen">
                      <ActionForm action={reopenPageAction} className="grid gap-4">
                        {hidden}
                        <TextArea label="Grund" name="reason" rows={3} required maxLength={300} data-autofocus />
                        <DialogActions>
                          <SubmitButton className="btn btn-danger">Abnahme zurücknehmen</SubmitButton>
                        </DialogActions>
                      </ActionForm>
                    </Dialog>
                  </div>
                )}
              </>
            ) : archived ? (
              <p className="text-sm text-ink-mute">Archivierte Seiten werden nicht abgenommen.</p>
            ) : (
              <>
                <p className="text-sm text-ink-mute">Die Abnahme hält fest, dass der Kunde die umgesetzte Seite geprüft und angenommen hat.</p>
                {perms.approvals && (
                  <div className="mt-2">
                    <Dialog trigger="Abnahme festhalten" triggerClassName="btn btn-secondary btn-sm" title={`„${page.title}“ abnehmen`} description={page.contentStatus !== "COMPLETE" || page.designStatus !== "APPROVED" ? "Achtung: Inhalt oder Design dieser Seite sind noch nicht abgeschlossen." : undefined}>
                      <ActionForm action={acceptPageAction} className="grid gap-4">
                        {hidden}
                        <Field label="Abgenommen durch" name="acceptedBy" required maxLength={120} placeholder="Name der Person beim Kunden" data-autofocus />
                        <TextArea label="Anmerkung" name="note" rows={2} maxLength={500} hint="Zum Beispiel: telefonisch am 12.01., mit kleiner Textkorrektur." />
                        <DialogActions>
                          <SubmitButton>Abnahme festhalten</SubmitButton>
                        </DialogActions>
                      </ActionForm>
                    </Dialog>
                  </div>
                )}
              </>
            )}
          </Section>

          {perms.manage && !archived && (
            <Section title="Seite archivieren">
              <p className="text-sm text-ink-mute">Nimmt die Seite aus Inventar und Portal. Inhalte und Entwürfe bleiben erhalten.</p>
              <div className="mt-2">
                <Dialog trigger="Seite archivieren" triggerClassName="btn btn-quiet btn-sm" title={`„${page.title}“ archivieren`}>
                  <ActionForm action={archivePageAction} className="grid gap-4">
                    {hidden}
                    <TextArea label="Warum entfällt die Seite?" name="reason" rows={3} required maxLength={300} data-autofocus />
                    <DialogActions>
                      <SubmitButton className="btn btn-danger">Archivieren</SubmitButton>
                    </DialogActions>
                  </ActionForm>
                </Dialog>
              </div>
            </Section>
          )}
        </div>
      </div>
    </div>
  );
}
