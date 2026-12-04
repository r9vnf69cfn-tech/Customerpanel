import type { Metadata } from "next";
import Link from "next/link";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionButton, ActionForm, Field, SelectField, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { EmptyState, Section, State } from "@/components/ui/page";
import { Avatar } from "@/components/ui/person";
import { formatDay, formatDayShort, isoDay, relativeDay } from "@/lib/dates";
import { plural } from "@/lib/format";
import { param, type RawParams } from "@/lib/params";
import { PAGE_ACCEPTANCE, PAGE_CONTENT_STATUS, PAGE_DESIGN_STATUS } from "@/lib/site-labels";
import { loadOrderFile } from "../data";
import { createPageAction, movePageAction, planStageAction, restorePageAction, stageDoneAction } from "./actions";
import { loadWebsite } from "./data";

export const metadata: Metadata = { title: "Website" };

/**
 * Reiter „Website“: die Abschnitte des Projekts als Zeitleiste, darunter das Seiteninventar –
 * je Unterseite auf einen Blick, woran sie gerade hängt und bei wem der nächste Schritt liegt.
 */
export default async function OrderWebsitePage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<RawParams> }) {
  const { id } = await params;
  const showArchive = param(await searchParams, "archiv") === "1";
  const { order, perms, today } = await loadOrderFile(id);
  const site = await loadWebsite(order.id, showArchive);
  const base = `/auftraege/${order.id}`;
  if (!site) {
    return (
      <EmptyState icon="globe" title="Dieser Auftrag enthält keine Website-Leistung" action={<Link href={`${base}/umfang`} className="btn btn-secondary">Umfang ansehen</Link>}>
        Seiteninventar, Inhalte und Launch-Prüfliste entstehen mit einer vereinbarten Website-Leistung.
      </EmptyState>
    );
  }
  const { item, rows, readiness, stages, revisions, staff } = site;
  const canEdit = perms.tasks || perms.manage;
  const nameOf = new Map(staff.map((u) => [u.id, u.name]));
  const withUs = rows.filter((r) => r.hold.side === "AGENCY").length;
  const withClient = rows.filter((r) => r.hold.side === "CLIENT").length;
  const accepted = rows.filter((r) => r.page.acceptanceStatus === "ACCEPTED").length;
  const currentStage = stages.find((s) => !s.done) ?? null;
  const roundsLeft = revisions.included - revisions.used;

  return (
    <div className="space-y-10">
      <Section title="Abschnitte" description={`${item.title} · ${currentStage ? `aktuell: ${currentStage.title}` : "alle Abschnitte erreicht"}`}>
        <ol className="grid border-t border-line-strong sm:grid-cols-2 lg:grid-cols-7">
          {stages.map((stage, index) => {
            const current = stage.key === currentStage?.key;
            const date = stage.milestone?.plannedDate ?? null;
            const late = !stage.done && !!date && date < today;
            return (
              <li key={stage.key} className={`relative flex min-w-0 items-start gap-3 border-b border-line py-3 lg:block lg:border-b-0 lg:border-r lg:px-3 lg:first:pl-0 lg:last:border-r-0 lg:last:pr-0 ${current ? "lg:-mt-px lg:border-t-2 lg:border-t-cobalt" : ""}`}>
                <div className="min-w-0 flex-1">
                  <p className="label flex items-center gap-1.5">
                    <span className="num">{index + 1}</span>
                    {stage.done ? <Icon name="check" size={11} className="text-green" aria-label="erreicht" /> : current ? <span className="text-cobalt">läuft</span> : null}
                  </p>
                  <p className={`mt-0.5 font-semibold ${stage.done ? "text-ink-mute" : "text-ink"}`}>{stage.title}</p>
                  <p className={`num text-sm ${late ? "font-medium text-red" : "text-ink-mute"}`}>
                    {stage.done ? `erreicht ${formatDayShort(stage.milestone?.doneAt ?? null, "")}`.trim() : date ? `${formatDayShort(date)} · ${relativeDay(date, today)}` : "kein Termin"}
                  </p>
                  {stage.signal && <p className="mt-1 text-xs text-ink-mute [overflow-wrap:anywhere]">{stage.signal}</p>}
                </div>
                {perms.manage && (
                  <div className="flex-none lg:mt-1.5">
                    <Dialog trigger={<Icon name="edit" size={12} />} triggerLabel={`Abschnitt ${stage.title} bearbeiten`} triggerClassName="btn btn-quiet btn-sm btn-icon" title={`Abschnitt „${stage.title}“`} description={stage.signal ?? undefined}>
                      {stage.done ? (
                        <div className="space-y-4">
                          <p className="text-ink-soft">Erreicht am {formatDay(stage.milestone?.doneAt ?? null)}.</p>
                          <DialogActions>
                            <ActionButton action={stageDoneAction} fields={{ orderId: order.id, orderItemId: item.id, stage: stage.key, done: false }} className="btn btn-secondary">
                              Wieder öffnen
                            </ActionButton>
                          </DialogActions>
                        </div>
                      ) : (
                        <div className="space-y-5">
                          <ActionForm action={planStageAction} className="flex flex-wrap items-end gap-3">
                            <input type="hidden" name="orderId" value={order.id} />
                            <input type="hidden" name="orderItemId" value={item.id} />
                            <input type="hidden" name="stage" value={stage.key} />
                            <Field label="Geplant für" name="plannedDate" type="date" defaultValue={date ? isoDay(date) : ""} className="w-44" data-autofocus />
                            <SubmitButton className="btn btn-secondary">Termin speichern</SubmitButton>
                          </ActionForm>
                          <div className="rule pt-4">
                            {stage.key === "launch" && !readiness.release ? (
                              <p className="text-sm text-ink-mute">
                                Der Launch gilt erst als erreicht, wenn er über die <Link href={`${base}/website/launch`} className="link">Prüfliste</Link> freigegeben ist.
                              </p>
                            ) : (
                              <ActionButton action={stageDoneAction} fields={{ orderId: order.id, orderItemId: item.id, stage: stage.key, done: true }} className="btn btn-primary">
                                „{stage.title}“ als erreicht vermerken
                              </ActionButton>
                            )}
                          </div>
                        </div>
                      )}
                    </Dialog>
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      </Section>

      <Section
        title="Seiteninventar"
        description={
          rows.length === 0
            ? undefined
            : [plural(rows.length, "Seite", "Seiten"), withUs > 0 ? `${withUs} bei uns` : null, withClient > 0 ? `${withClient} ${withClient === 1 ? "wartet" : "warten"} auf den Kunden` : null, `${accepted} abgenommen`].filter(Boolean).join(" · ")
        }
        actions={
          <>
            {site.archivedCount > 0 && (
              <Link href={showArchive ? `${base}/website` : `${base}/website?archiv=1`} className="btn btn-quiet btn-sm">
                {showArchive ? "Archivierte ausblenden" : `Archivierte zeigen (${site.archivedCount})`}
              </Link>
            )}
            {canEdit && (
              <Dialog trigger={<><Icon name="plus" size={12} /> Seite anlegen</>} triggerClassName="btn btn-secondary btn-sm" title="Unterseite anlegen" description="Die Seite übernimmt die Inhaltsfelder der Vorlage. Zusätzliche Seiten mit Aufwand gehören in einen Nachtrag.">
                <ActionForm action={createPageAction} className="grid gap-4 sm:grid-cols-2">
                  <input type="hidden" name="orderId" value={order.id} />
                  <input type="hidden" name="orderItemId" value={item.id} />
                  <Field label="Name der Seite" name="title" required maxLength={120} placeholder="z. B. Gartenpflege" className="sm:col-span-2" data-autofocus />
                  <SelectField label="Liegt unter" name="parentId" defaultValue="">
                    <option value="">Oberste Ebene</option>
                    {rows.map((r) => (
                      <option key={r.page.id} value={r.page.id}>
                        {"– ".repeat(r.depth)}
                        {r.page.title}
                      </option>
                    ))}
                  </SelectField>
                  <Field label="Adressteil" name="slug" maxLength={80} placeholder="aus dem Namen" hint="Leer lassen: wird aus dem Namen gebildet." />
                  <TextArea label="Ziel der Seite" name="goal" rows={2} maxLength={500} className="sm:col-span-2" hint="Was soll ein Besucher hier tun oder erfahren?" />
                  <SelectField label="Verantwortlich" name="ownerUserId" defaultValue="" className="sm:col-span-2">
                    <option value="">Noch niemand</option>
                    {staff.map((u) => (
                      <option key={u.id} value={u.id}>
                        {u.name}
                      </option>
                    ))}
                  </SelectField>
                  <DialogActions>
                    <SubmitButton>Seite anlegen</SubmitButton>
                  </DialogActions>
                </ActionForm>
              </Dialog>
            )}
          </>
        }
      >
        {rows.length === 0 ? (
          <EmptyState icon="layers" title="Noch keine Seite im Inventar">
            Legen Sie die erste Unterseite an – daraus entsteht die Sitemap, an der Inhalte, Design und Abnahme hängen.
          </EmptyState>
        ) : (
          <>
            <div className="hidden grid-cols-[minmax(0,5fr)_minmax(0,4fr)_minmax(0,3fr)_minmax(0,3fr)_minmax(0,3fr)_minmax(0,3fr)_3.5rem] gap-x-4 border-b border-line-strong pb-1.5 lg:grid">
              <span className="label">Seite</span>
              <span className="label">Hängt an</span>
              <span className="label">Inhalt</span>
              <span className="label">Design</span>
              <span className="label">Abnahme</span>
              <span className="label">Verantwortlich</span>
              <span className="sr-only">Reihenfolge</span>
            </div>
            <ul>
              {rows.map(({ page, depth, first, last, fields, hold }) => {
                const content = PAGE_CONTENT_STATUS[page.contentStatus] ?? PAGE_CONTENT_STATUS.REQUESTED;
                const design = PAGE_DESIGN_STATUS[page.designStatus] ?? PAGE_DESIGN_STATUS.OPEN;
                const acceptance = PAGE_ACCEPTANCE[page.acceptanceStatus] ?? PAGE_ACCEPTANCE.OPEN;
                const filled = fields.filter((f) => page.contents.some((c) => c.fieldKey === f.key && (c.value.trim() !== "" || c.fileId))).length;
                const proof = page.proofs[0];
                const owner = page.ownerUserId ? nameOf.get(page.ownerUserId) : null;
                return (
                  <li key={page.id} id={`seite-${page.id}`} className="grid gap-x-4 gap-y-1.5 border-b border-line py-3 lg:grid-cols-[minmax(0,5fr)_minmax(0,4fr)_minmax(0,3fr)_minmax(0,3fr)_minmax(0,3fr)_minmax(0,3fr)_3.5rem] lg:items-baseline">
                    <div className="min-w-0" style={{ paddingLeft: `${Math.min(depth, 4) * 1.125}rem` }}>
                      <Link href={`${base}/website/seite/${page.id}`} className="font-semibold text-ink [overflow-wrap:anywhere] hover:underline hover:decoration-line-strong hover:underline-offset-4">
                        {depth > 0 && <span className="mr-1 text-ink-faint" aria-hidden="true">└</span>}
                        {page.title}
                      </Link>
                      <p className="num text-sm text-ink-mute [overflow-wrap:anywhere]" style={{ whiteSpace: "normal" }}>{page.path}</p>
                      {page.goal && <p className="mt-0.5 hidden text-sm text-ink-mute [overflow-wrap:anywhere] xl:block">{page.goal}</p>}
                    </div>
                    <div className="min-w-0 text-sm">
                      <State tone={hold.tone}>{hold.text}</State>
                      {hold.side !== "NONE" && <p className="text-xs text-ink-mute">{hold.side === "CLIENT" ? "wartet auf den Kunden" : "liegt bei uns"}</p>}
                    </div>
                    <div className="min-w-0 text-sm">
                      <span className="mr-1 text-ink-mute lg:hidden">Inhalt:</span>
                      <State tone={content.tone}>{content.label}</State>
                      {fields.length > 0 && <span className="num ml-1 text-xs text-ink-mute lg:ml-0 lg:block">{filled} von {fields.length} Feldern</span>}
                    </div>
                    <div className="min-w-0 text-sm">
                      <span className="mr-1 text-ink-mute lg:hidden">Design:</span>
                      <State tone={design.tone}>{design.label.replace(/^Design /, "").replace(/^./, (c) => c.toUpperCase())}</State>
                      {proof && (
                        <Link href={`${base}/freigaben/entwurf/${proof.id}`} className="link ml-1 text-xs lg:ml-0 lg:block">
                          Entwurf{proof.versions[0] ? ` · Version ${proof.versions[0].versionNo}` : ""}
                        </Link>
                      )}
                    </div>
                    <div className="min-w-0 text-sm">
                      <span className="mr-1 text-ink-mute lg:hidden">Abnahme:</span>
                      <State tone={acceptance.tone}>{acceptance.label}</State>
                      {page.acceptedAt && <span className="num ml-1 text-xs text-ink-mute lg:ml-0 lg:block">{formatDayShort(page.acceptedAt)}</span>}
                    </div>
                    <div className="flex min-w-0 items-center gap-1.5 text-sm text-ink-soft">
                      {owner ? (
                        <>
                          <Avatar name={owner} size={16} />
                          <span className="min-w-0 [overflow-wrap:anywhere]">{owner}</span>
                        </>
                      ) : (
                        <span className="text-ink-mute">niemand</span>
                      )}
                    </div>
                    {canEdit && (
                      <div className="flex gap-0.5 lg:justify-end">
                        <ActionButton action={movePageAction} fields={{ orderId: order.id, pageId: page.id, direction: "up" }} className="btn btn-quiet btn-sm btn-icon" disabled={first} ariaLabel={`${page.title} nach oben`} title="Nach oben">
                          <Icon name="chevron-up" size={12} />
                        </ActionButton>
                        <ActionButton action={movePageAction} fields={{ orderId: order.id, pageId: page.id, direction: "down" }} className="btn btn-quiet btn-sm btn-icon" disabled={last} ariaLabel={`${page.title} nach unten`} title="Nach unten">
                          <Icon name="chevron-down" size={12} />
                        </ActionButton>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          </>
        )}
        {showArchive && site.archived.length > 0 && (
          <div className="mt-6">
            <h3 className="label mb-1">Archiviert</h3>
            <ul className="border-t border-line">
              {site.archived.map((page) => (
                <li key={page.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-b border-line py-2.5">
                  <div className="min-w-0">
                    <Link href={`${base}/website/seite/${page.id}`} className="text-ink-soft [overflow-wrap:anywhere] hover:underline">
                      {page.title}
                    </Link>
                    <span className="ml-2 text-sm text-ink-mute [overflow-wrap:anywhere]">{page.path}</span>
                  </div>
                  {perms.manage && (
                    <ActionButton action={restorePageAction} fields={{ orderId: order.id, pageId: page.id }} className="btn btn-secondary btn-sm">
                      Zurück ins Inventar
                    </ActionButton>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}
      </Section>

      <div className="grid gap-x-10 gap-y-8 lg:grid-cols-3">
        <Section title="Korrekturrunden">
          <p className="text-ink-soft">
            <span className="num font-semibold text-ink">{revisions.used}</span> von <span className="num font-semibold text-ink">{revisions.included}</span> vereinbarten {revisions.included === 1 ? "Runde" : "Runden"} verbraucht.
          </p>
          <p className="mt-1 text-sm text-ink-mute">
            {revisions.exceeded
              ? "Das vereinbarte Maß ist überschritten – weitere Änderungen gehören in einen Nachtrag."
              : revisions.openRound
                ? `Runde ${revisions.openRound.number} läuft (${plural(revisions.openRound.comments, "Kommentar", "Kommentare")}). Weitere Änderungswünsche gehören zu ihr.`
                : roundsLeft > 0
                  ? `Noch ${plural(roundsLeft, "Runde", "Runden")} frei. Kulanzrunden zählen nicht mit.`
                  : "Alle vereinbarten Runden sind verbraucht. Der nächste Änderungswunsch geht über das Vereinbarte hinaus."}
          </p>
          <p className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-sm">
            <Link href={`${base}/freigaben`} className="link">Entwürfe und Runden im Freigabecenter</Link>
            {(revisions.exceeded || (roundsLeft <= 0 && !revisions.openRound)) && <Link href={`${base}/umfang`} className="link">Nachtrag anlegen</Link>}
          </p>
        </Section>
        <Section title="Launch">
          {readiness.release ? (
            <State tone="ok">Freigegeben am {formatDay(readiness.release.at)}{readiness.release.by ? ` durch ${readiness.release.by}` : ""}</State>
          ) : readiness.total === 0 ? (
            <p className="text-ink-soft">Noch keine Prüfliste.</p>
          ) : (
            <p className="text-ink-soft">
              <span className="num font-semibold text-ink">{readiness.passed + readiness.notApplicable}</span> von <span className="num font-semibold text-ink">{readiness.total}</span> Prüfpunkten erledigt
              {readiness.failed > 0 && <span className="text-red"> · {readiness.failed} nicht bestanden</span>}.
            </p>
          )}
          {!readiness.release && readiness.missing.length > 0 && <p className="mt-1 text-sm text-ink-mute [overflow-wrap:anywhere]">Offen: {readiness.missing.slice(0, 3).join("; ")}{readiness.missing.length > 3 ? ` und ${readiness.missing.length - 3} weitere` : ""}.</p>}
          <p className="mt-2 text-sm">
            <Link href={`${base}/website/launch`} className="link">Launch-Prüfliste öffnen</Link>
          </p>
        </Section>
        <Section title="Übergabe">
          <p className="text-ink-soft">Dateien, Anleitungen, Schulungsvideos, Zuständigkeiten und die Wartungsvereinbarung stehen im Übergabepaket des Auftrags.</p>
          <p className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-sm">
            <Link href={`${base}/abschluss`} className="link">Übergabepaket im Abschluss</Link>
            <Link href="/support/pflege" className="link">Pflegeübersicht</Link>
          </p>
        </Section>
      </div>
    </div>
  );
}
