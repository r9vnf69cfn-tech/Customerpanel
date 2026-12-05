import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { FileInput } from "@/components/ui/file-input";
import { ActionButton, ActionForm, Field, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { Money, Section, State } from "@/components/ui/page";
import { FORMATS, formatOf, SLOT_LABEL, VARIANT_DIMENSIONS } from "@/lib/creative-pipeline";
import { formatDay, formatInstant, formatPeriod } from "@/lib/dates";
import { CREATIVE_STAGE } from "@/lib/labels";
import { SOURCE_LABEL } from "@/server/ads-data";
import type { SlotView } from "@/server/creatives";
import { attachProofAction, deleteResultAction, restoreCreativeAction, saveEvaluationAction, saveResultAction, updateCreativeAction, uploadVersionAction } from "../../actions";
import { loadMetaAds, loadMetaOverview, moveOptions } from "../../data";
import { count, CreativeFields, MotifMedia, ResultFields, rightsText } from "../../parts";
import { MoveMenu } from "../../pipeline";

export const metadata: Metadata = { title: "Motiv" };

// Prüftisch eines Motivs: Feed, Story und Reel nebeneinander, jeweils mit der tatsächlichen
// Fassung, ihrem Stand und der letzten Entscheidung des Kunden. Darunter die Merkmale der
// Variante, die Nutzungsrechte und die Ergebnisse aus dem Einsatz.

const DECISION: Record<string, { label: string; tone: "ok" | "bad" }> = { APPROVED: { label: "freigegeben", tone: "ok" }, CHANGES_REQUESTED: { label: "Änderung verlangt", tone: "bad" } };

export default async function CreativePage({ params }: { params: Promise<{ id: string; creativeId: string }> }) {
  const { id, creativeId } = await params;
  const { order, today, creatives, team, rights, supply } = await loadMetaAds(id);
  const creative = creatives.find((c) => c.id === creativeId);
  if (!creative) notFound();
  const { loose, contracts } = await loadMetaOverview(id);

  const base = `/auftraege/${order.id}`;
  const here = `${base}/meta-ads`;
  const stage = CREATIVE_STAGE[creative.stage];
  const archived = creative.stage === "ARCHIVED";
  const targets = moveOptions(creative, rights);
  const rightsInfo = rightsText(creative);
  const alerts = supply.alerts.filter((a) => a.creativeId === creative.id);
  const results = creative.results;
  const assignee = team.find((p) => p.id === creative.assigneeId)?.name ?? null;
  const canEdit = rights.work && !archived;
  const showEvaluation = creative.stage === "LIVE" || creative.stage === "EVALUATION" || !!creative.evaluation;

  const slotBody = (slot: SlotView) => {
    const format = formatOf(slot.key);
    const state = SLOT_LABEL[slot.state];
    const fitting = loose.filter((p) => p.format === slot.key || p.format === null);
    return (
      <li key={slot.key} id={`format-${slot.key.toLowerCase()}`} className="flex min-w-0 gap-4 sm:block">
        <div className="w-28 flex-none sm:w-auto">
          <div className={`sm:mx-auto ${format.ratio === "9:16" ? "sm:max-w-[13.5rem]" : "sm:max-w-[24rem]"}`}>
            <MotifMedia file={slot.version?.file ?? null} ratio={format.ratio} controls empty={slot.state === "UNPLANNED" ? "Nicht geplant" : slot.version ? "Datei nicht mehr vorhanden" : `${format.label} fehlt`} className={slot.state === "MISSING" ? "border-red-line text-red" : ""} />
          </div>
        </div>
        <div className="min-w-0 flex-1 sm:mt-3">
          <h3 className="flex flex-wrap items-baseline gap-x-2 text-base font-semibold">
            {format.label} <span className="num text-sm font-normal text-ink-mute">{format.ratio}</span>
          </h3>
          <p className="mt-0.5 text-sm">
            <State tone={state.tone}>{state.label}</State>
          </p>
          {slot.version && (
            <p className="mt-1 text-sm text-ink-mute [overflow-wrap:anywhere]">
              Fassung <span className="num">{slot.version.versionNo}</span> vom <span className="num">{formatInstant(slot.version.createdAt)}</span>
              {slot.version.note ? ` · ${slot.version.note}` : ""}
            </p>
          )}
          {slot.pending && (
            <p className="mt-1 text-sm">
              <Link href={`${base}/freigaben/${slot.pending.requestId}`} className="link">
                Liegt dem Kunden vor: „{slot.pending.title}“
              </Link>
              {slot.pending.dueDate && <span className="text-ink-mute"> · bis <span className="num">{formatDay(slot.pending.dueDate)}</span></span>}
            </p>
          )}
          {slot.lastDecision && DECISION[slot.lastDecision.decision] && (
            <div className="mt-1 text-sm">
              <p>
                <span className={slot.lastDecision.decision === "APPROVED" ? "text-green" : "text-red"}>Fassung {slot.lastDecision.versionNo} {DECISION[slot.lastDecision.decision].label}</span>
                <span className="text-ink-mute">
                  {slot.lastDecision.by ? ` von ${slot.lastDecision.by}` : ""}
                  {slot.lastDecision.at ? <> am <span className="num">{formatInstant(slot.lastDecision.at)}</span></> : null}
                </span>
              </p>
              {slot.lastDecision.comment && <p className="mt-0.5 border-l-2 border-line-strong pl-2 text-ink-soft [overflow-wrap:anywhere]">{slot.lastDecision.comment}</p>}
              <Link href={`${base}/freigaben/${slot.lastDecision.requestId}`} className="link">
                Entscheidung im Freigabecenter
              </Link>
            </div>
          )}
          {slot.state === "APPROVED" && slot.version && slot.lastDecision && slot.lastDecision.versionNo !== slot.version.versionNo && <p className="mt-1 text-sm text-amber">Die neueste Fassung ist noch nicht freigegeben.</p>}
          {canEdit && !slot.pending && (
            <div className="mt-2 flex flex-wrap gap-2">
              <Dialog trigger={<><Icon name="upload" size={13} /> {slot.version ? "Neue Fassung hochladen" : "Fassung hochladen"}</>} triggerClassName="btn btn-secondary btn-sm" title={`${format.label} ${format.ratio}: ${slot.version ? `Fassung ${slot.version.versionNo + 1}` : "erste Fassung"}`} description="Die Fassung liegt danach intern vor. Jede neue Fassung braucht eine eigene Freigabe des Kunden.">
                <ActionForm action={uploadVersionAction} className="space-y-4">
                  <input type="hidden" name="orderId" value={order.id} />
                  <input type="hidden" name="creativeId" value={creative.id} />
                  <input type="hidden" name="format" value={slot.key} />
                  <FileInput name="fileId" label={slot.key === "REEL" ? "Video" : "Bild oder Video"} accept={slot.key === "REEL" ? "video/mp4,video/webm,video/quicktime" : "image/png,image/jpeg,image/webp,video/mp4,video/webm,video/quicktime"} orderId={order.id} category="DESIGN" required hint={`Seitenverhältnis ${format.ratio}.`} />
                  <Field label="Was ist neu?" name="note" maxLength={500} data-autofocus />
                  <DialogActions>
                    <SubmitButton pendingLabel="Legt ab …">Fassung ablegen</SubmitButton>
                  </DialogActions>
                </ActionForm>
              </Dialog>
              {!slot.proofId &&
                fitting.map((proof) => (
                  <ActionButton key={proof.id} action={attachProofAction} fields={{ orderId: order.id, creativeId: creative.id, proofId: proof.id, format: slot.key }} className="btn btn-quiet btn-sm h-auto min-h-8 max-w-full justify-start py-1.5 text-left leading-snug whitespace-normal [overflow-wrap:anywhere]" confirm={`„${proof.title}“ diesem Motiv als ${format.label} zuordnen?`}>
                    Vorhandenen Entwurf zuordnen: {proof.title}
                  </ActionButton>
                ))}
            </div>
          )}
        </div>
      </li>
    );
  };

  return (
    <div className="space-y-9">
      <div>
        <Link href={here} className="inline-flex items-center gap-1.5 text-sm text-ink-mute hover:text-ink">
          <Icon name="arrow-left" size={12} /> Alle Motive
        </Link>
        <div className="mt-2 flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
          <div className="min-w-0">
            <p className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span className="label num">Motiv {creative.code}</span>
              <State tone={stage?.tone ?? "neutral"}>{stage?.label ?? creative.stage}</State>
              <span className="label">{creative.agreed ? "Vereinbarter Umfang" : "Zusätzlich zum Umfang"}</span>
            </p>
            <h2 className="mt-1 text-xl [overflow-wrap:anywhere]">{creative.title}</h2>
            {creative.hook && <p className="mt-0.5 text-base text-ink-soft [overflow-wrap:anywhere]">{creative.hook}</p>}
          </div>
          {rights.work && (
            <div className="flex flex-wrap items-center gap-2">
              {archived && rights.release && (
                <ActionButton action={restoreCreativeAction} fields={{ orderId: order.id, creativeId: creative.id }}>
                  Aus dem Archiv zurückholen
                </ActionButton>
              )}
              {canEdit && (
                <Dialog trigger={<><Icon name="edit" size={13} /> Motiv bearbeiten</>} title={`Motiv ${creative.code} bearbeiten`} wide>
                  <ActionForm action={updateCreativeAction}>
                    <input type="hidden" name="orderId" value={order.id} />
                    <input type="hidden" name="creativeId" value={creative.id} />
                    <CreativeFields creative={creative} team={team} contracts={contracts} />
                    <DialogActions>
                      <SubmitButton pendingLabel="Speichert …">Motiv speichern</SubmitButton>
                    </DialogActions>
                  </ActionForm>
                </Dialog>
              )}
              {!archived && <MoveMenu orderId={order.id} creativeId={creative.id} code={creative.code} targets={targets} href={here} />}
            </div>
          )}
        </div>
        {alerts.map((alert) => (
          <div key={alert.key} className={`notice mt-4 ${alert.tone === "bad" ? "notice-bad" : "notice-warn"}`}>
            <div className="min-w-0">
              <p className="font-semibold">{alert.title}</p>
              <p className="mt-0.5">{alert.detail}</p>
            </div>
          </div>
        ))}
      </div>

      <Section title="Formate" description="Feed, Story und Reel gemeinsam prüfen. Der Kunde entscheidet jedes Format einzeln.">
        <ul className="grid gap-x-8 gap-y-7 border-y border-line py-5 sm:grid-cols-3 sm:items-start">{creative.slots.map(slotBody)}</ul>
      </Section>

      <div className="grid gap-x-12 gap-y-9 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <Section title="Variante">
          <dl className="divide-y divide-line border-y border-line">
            {VARIANT_DIMENSIONS.map((d) => {
              const value = d.key === "format" ? creative.slots.filter((s) => s.planned).map((s) => FORMATS.find((f) => f.key === s.key)!.label).join(", ") : creative[d.key];
              return (
                <div key={d.key} className="grid gap-x-4 py-2 sm:grid-cols-[11rem_minmax(0,1fr)]">
                  <dt className="label pt-0.5">{d.label}</dt>
                  <dd className="text-base [overflow-wrap:anywhere]">
                    {value ? (
                      d.key === "format" ? (
                        value
                      ) : (
                        <Link href={`${here}?ansicht=liste&${d.param}=${encodeURIComponent(value)}`} className="hover:underline" title="Varianten mit diesem Merkmal zeigen">
                          {value}
                        </Link>
                      )
                    ) : (
                      <span className="text-ink-faint">–</span>
                    )}
                  </dd>
                </div>
              );
            })}
          </dl>
          {creative.script && (
            <div className="mt-4">
              <h3 className="label mb-1">Skript</h3>
              <p className="whitespace-pre-line text-base [overflow-wrap:anywhere]">{creative.script}</p>
            </div>
          )}
          {creative.notes && (
            <div className="mt-4">
              <h3 className="label mb-1">Interne Notiz</h3>
              <p className="whitespace-pre-line text-base text-ink-soft [overflow-wrap:anywhere]">{creative.notes}</p>
            </div>
          )}
        </Section>

        <Section title="Zuständigkeit und Rechte">
          <dl className="divide-y divide-line border-y border-line text-base">
            <div className="py-2">
              <dt className="label">Zuständig</dt>
              <dd className="mt-0.5">{assignee ?? <span className="text-ink-faint">–</span>}{creative.dueDate ? <span className="text-ink-mute"> · fällig <span className="num">{formatDay(creative.dueDate)}</span></span> : null}</dd>
            </div>
            <div className="py-2">
              <dt className="label">Nutzungsrechte</dt>
              <dd className={`mt-0.5 ${rightsInfo.tone === "bad" ? "text-red" : rightsInfo.tone === "warn" ? "text-amber" : ""}`}>{rightsInfo.text}</dd>
            </div>
            <div className="py-2">
              <dt className="label">Creator, Produktion</dt>
              <dd className="mt-0.5 [overflow-wrap:anywhere]">
                {creative.creatorContract ? (
                  <>
                    <Link href={`${here}/creator#vertrag-${creative.creatorContract.id}`} className="link">
                      {creative.creatorContract.name}
                    </Link>
                    <span className="text-ink-mute"> · {creative.creatorContract.kind}</span>
                    {creative.creatorContract.usageScope && <span className="block text-sm text-ink-mute">{creative.creatorContract.usageScope}</span>}
                  </>
                ) : (
                  <span className="text-ink-faint">–</span>
                )}
              </dd>
            </div>
          </dl>
        </Section>
      </div>

      <Section
        id="ergebnisse"
        title="Ergebnisse"
        description="Kosten und Auslieferung dieses Motivs je Zeitraum – mit Quelle und Datenstand."
        actions={
          canEdit || (rights.work && archived) ? (
            <Dialog trigger={<><Icon name="plus" size={13} /> Ergebnis eintragen</>} triggerClassName="btn btn-secondary btn-sm" title={`Ergebnis zu Motiv ${creative.code}`} description="Werte aus dem Werbekonto für einen abgeschlossenen Zeitraum.">
              <ActionForm action={saveResultAction}>
                <input type="hidden" name="orderId" value={order.id} />
                <input type="hidden" name="creativeId" value={creative.id} />
                <ResultFields today={today} />
                <DialogActions>
                  <SubmitButton pendingLabel="Trägt ein …">Ergebnis eintragen</SubmitButton>
                </DialogActions>
              </ActionForm>
            </Dialog>
          ) : undefined
        }
      >
        {!results ? (
          <p className="border-y border-line py-4 text-base text-ink-mute">Für dieses Motiv sind noch keine Ergebnisse eingetragen. Solange nichts gepflegt ist, bleibt hier nichts stehen – auch keine Null.</p>
        ) : (
          <>
            <p className="mb-2 text-sm text-ink-mute">
              Zeitraum <span className="num">{formatPeriod(results.from, results.to)}</span> · Quelle: {results.sources.map((s) => SOURCE_LABEL[s] ?? s).join(", ")} · Datenstand <span className="num">{formatInstant(results.dataAsOf)}</span>
            </p>
            <div className="scrollbar-thin relative overflow-x-auto border-y border-line">
              <table className="tbl min-w-[46rem]">
                <thead>
                  <tr>
                    <th>Zeitraum</th>
                    <th className="text-right">Kosten</th>
                    <th className="text-right">Impressionen</th>
                    <th className="text-right">Reichweite</th>
                    <th className="text-right">Klicks</th>
                    <th className="text-right">Conversions</th>
                    <th className="text-right">Conversion-Wert</th>
                    <th>Quelle</th>
                    <th>
                      <span className="sr-only">Aktionen</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {results.rows.map((row) => (
                    <tr key={row.id}>
                      <td className="num">{formatPeriod(row.from, row.to)}</td>
                      <td className="text-right"><Money cents={row.costCents} /></td>
                      <td className="num text-right">{count(row.impressions)}</td>
                      <td className="num text-right">{count(row.reach)}</td>
                      <td className="num text-right">{count(row.clicks)}</td>
                      <td className="num text-right">{count(row.conversions)}</td>
                      <td className="text-right"><Money cents={row.conversionValueCents} /></td>
                      <td className="text-sm text-ink-mute">{SOURCE_LABEL[row.source] ?? row.source}</td>
                      <td className="text-right">
                        {rights.work && row.manual && (
                          <span className="inline-flex gap-1">
                            <Dialog trigger={<Icon name="edit" size={13} />} triggerLabel={`Ergebnis ${formatPeriod(row.from, row.to)} berichtigen`} triggerClassName="btn btn-quiet btn-sm btn-icon" title="Ergebnis berichtigen">
                              <ActionForm action={saveResultAction}>
                                <input type="hidden" name="orderId" value={order.id} />
                                <input type="hidden" name="creativeId" value={creative.id} />
                                <input type="hidden" name="metricId" value={row.id} />
                                <ResultFields row={row} today={today} />
                                <DialogActions>
                                  <SubmitButton pendingLabel="Speichert …">Ergebnis berichtigen</SubmitButton>
                                </DialogActions>
                              </ActionForm>
                            </Dialog>
                            <ActionButton action={deleteResultAction} fields={{ orderId: order.id, creativeId: creative.id, metricId: row.id }} className="btn btn-quiet btn-sm btn-icon" ariaLabel={`Ergebnis ${formatPeriod(row.from, row.to)} entfernen`} confirm="Dieses Ergebnis entfernen?">
                              <Icon name="trash" size={13} />
                            </ActionButton>
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
                {results.rows.length > 1 && (
                  <tfoot>
                    <tr className="font-semibold">
                      <td>Gesamt</td>
                      <td className="text-right"><Money cents={results.costCents} /></td>
                      <td className="num text-right">{count(results.impressions)}</td>
                      <td className="num text-right" title="Reichweite verschiedener Zeiträume lässt sich nicht addieren.">–</td>
                      <td className="num text-right">{count(results.clicks)}</td>
                      <td className="num text-right">{count(results.conversions)}</td>
                      <td className="text-right"><Money cents={results.conversionValueCents} /></td>
                      <td colSpan={2} className="text-sm font-normal text-ink-mute">Reichweite nicht addierbar</td>
                    </tr>
                  </tfoot>
                )}
              </table>
            </div>
          </>
        )}
      </Section>

      {showEvaluation && (
        <Section title="Auswertung" description="Was hat das Motiv im Einsatz gezeigt? Die Auswertung ist Voraussetzung für das Archivieren.">
          {rights.work && !archived ? (
            <ActionForm action={saveEvaluationAction} className="max-w-2xl space-y-3">
              <input type="hidden" name="orderId" value={order.id} />
              <input type="hidden" name="creativeId" value={creative.id} />
              <TextArea label="Erkenntnis" name="evaluation" defaultValue={creative.evaluation ?? ""} rows={4} maxLength={4000} required />
              <SubmitButton className="btn btn-secondary" pendingLabel="Speichert …">Auswertung festhalten</SubmitButton>
            </ActionForm>
          ) : (
            <p className="max-w-2xl whitespace-pre-line text-base [overflow-wrap:anywhere]">{creative.evaluation}</p>
          )}
        </Section>
      )}
    </div>
  );
}
