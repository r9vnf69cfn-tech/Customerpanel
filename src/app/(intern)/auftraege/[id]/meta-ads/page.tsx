import type { Metadata } from "next";
import Link from "next/link";
import { CONNECTION, lookup } from "@/components/ads/labels";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { FilterBar, FilterCheck, FilterReset, FilterSelect, ViewSwitch } from "@/components/ui/filter-bar";
import { ActionButton, ActionForm, Field, SelectField, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { EmptyState, Meter, Money, Section, State } from "@/components/ui/page";
import { EARLY_STAGES, FORMATS, formatOf, PIPELINE, VARIANT_DIMENSIONS, variantValues, type PipelineStage } from "@/lib/creative-pipeline";
import { addDays, formatDay, formatInstant, isoDay } from "@/lib/dates";
import { plural } from "@/lib/format";
import { ACCESS_STATUS, CREATIVE_STAGE } from "@/lib/labels";
import { hrefWith, param, paramOf, type RawParams } from "@/lib/params";
import { approvalCandidates, type CreativeView, type PackagePhase } from "@/server/creatives";
import { attachProofAction, createCreativeAction, ensurePackageAction, requestApprovalAction, setPlanAction } from "./actions";
import { loadMetaAds, loadMetaOverview, moveOptions } from "./data";
import { CreativeFields, MotifMedia, SlotMarks } from "./parts";
import { MoveMenu, Pipeline, type PipelineCard } from "./pipeline";

export const metadata: Metadata = { title: "Meta Ads" };

// Arbeitsbereich Meta Ads: oben, was den Bestand an Motiven gefährdet, daneben Konto, Zugang,
// Budget und Honorar; darunter das Aufgabenpaket und die Motive selbst – nach Station gruppiert
// oder als Liste der Varianten. Die Seite plant und dokumentiert; sie schaltet nichts.

const VIEWS = ["stationen", "liste"] as const;

const STAGE_HINT: Partial<Record<PipelineStage, string>> = {
  EDIT: "Der Kunde verlangt eine Änderung.",
  INTERNAL_REVIEW: "Fassung liegt vor, noch nicht beim Kunden.",
  CLIENT_APPROVAL: "Der Kunde entscheidet im Freigabecenter.",
  APPROVED: "Freigegeben, noch nicht eingesetzt.",
  LIVE: "Im Werbekonto eingerichtet – hier vermerkt.",
};

const PHASE_TONE = { done: "ok", open: "info", empty: "open" } as const;

function cardNote(c: CreativeView, today: Date, warnDays: number): PipelineCard["note"] {
  if (c.rightsExpired) return { text: `Nutzungsrechte abgelaufen am ${formatDay(c.rightsEnd)}`, tone: "bad" };
  const pending = c.slots.find((s) => s.pending)?.pending;
  if (pending) return { text: pending.dueDate ? `Antwort erbeten bis ${formatDay(pending.dueDate)}` : "Liegt dem Kunden vor", tone: pending.dueDate && pending.dueDate < today ? "bad" : "warn" };
  if (c.rightsEnd && c.rightsDaysLeft !== null && c.rightsDaysLeft <= warnDays) return { text: `Nutzungsrechte bis ${formatDay(c.rightsEnd)}`, tone: "warn" };
  if (c.dueDate && (EARLY_STAGES.includes(c.stage) || c.stage === "INTERNAL_REVIEW")) return { text: `Fällig am ${formatDay(c.dueDate)}`, tone: c.dueDate < today ? "bad" : "neutral" };
  return null;
}

function Phase({ phase, base }: { phase: PackagePhase; base: string }) {
  const next = phase.tasks.find((t) => t.status !== "DONE") ?? null;
  return (
    <li className="min-w-0 border-t-2 pt-2" style={{ borderColor: phase.state === "done" ? "var(--color-green)" : phase.state === "open" ? "var(--color-cobalt)" : "var(--color-line-strong)" }}>
      <p className="text-base font-semibold">{phase.label}</p>
      <p className="mt-0.5 text-sm">
        <State tone={PHASE_TONE[phase.state]}>{phase.total ? (phase.done === phase.total ? "erledigt" : `${phase.done} von ${phase.total} erledigt`) : phase.state === "done" ? "erledigt" : "keine Aufgabe"}</State>
      </p>
      {phase.fact && <p className={`mt-0.5 text-xs ${phase.fact.tone === "bad" ? "text-red" : phase.fact.tone === "warn" ? "text-amber" : "text-ink-mute"}`}>{phase.fact.text}</p>}
      {next && (
        <p className="mt-1 text-xs text-ink-mute [overflow-wrap:anywhere]">
          <Link href={`${base}/aufgaben?aufgabe=${next.id}#aufgabe-${next.id}`} className="link">
            {next.title}
          </Link>
          {next.dueDate ? <span className="num"> · {formatDay(next.dueDate)}</span> : null}
          {next.assignee ? ` · ${next.assignee}` : ""}
        </p>
      )}
    </li>
  );
}

export default async function MetaAdsPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<RawParams> }) {
  const { id } = await params;
  const raw = await searchParams;
  const { order, today, home, creatives, team, rights, supply, perms } = await loadMetaAds(id);
  const { context, accounts, phases, loose, contracts } = await loadMetaOverview(id);

  const base = `/auftraege/${order.id}`;
  const here = `${base}/meta-ads`;
  const view = paramOf(raw, "ansicht", VIEWS, "stationen");
  const withArchive = param(raw, "archiv") === "1";
  const active = creatives.filter((c) => c.stage !== "ARCHIVED");
  const archived = creatives.length - active.length;

  // Varianten: je Merkmal die vorhandenen Werte; gefiltert wird über die Adresse.
  const dimensions = VARIANT_DIMENSIONS.map((d) => ({ ...d, values: [...new Set(creatives.flatMap((c) => variantValues(c, d.key)))].sort((a, b) => a.localeCompare(b, "de")), chosen: param(raw, d.param) ?? "" }));
  const filtered = dimensions.some((d) => d.chosen);
  const shown = (withArchive ? creatives : active).filter((c) => dimensions.every((d) => !d.chosen || variantValues(c, d.key).includes(d.chosen)));
  const suggestions = Object.fromEntries(dimensions.filter((d) => d.key !== "format").map((d) => [d.key, d.values]));

  const candidates = approvalCandidates(creatives);
  const pending = [...new Map(creatives.flatMap((c) => c.slots.filter((s) => s.pending).map((s) => [s.pending!.requestId, s.pending!] as const))).values()];
  const missingFormats = active.flatMap((c) => c.slots.filter((s) => s.state === "MISSING").map((s) => ({ code: c.code, id: c.id, format: formatOf(s.key).label })));
  const nameOf = new Map(team.map((p) => [p.id, p.name]));
  const cards: PipelineCard[] = shown.map((c) => ({
    id: c.id,
    code: c.code,
    title: c.title,
    hook: c.hook,
    stage: c.stage,
    href: `${here}/motive/${c.id}`,
    cover: c.cover ? { id: c.cover.id, originalName: c.cover.originalName, mimeType: c.cover.mimeType } : null,
    slots: c.slots.map((s) => ({ key: s.key, state: s.state })),
    note: cardNote(c, today, home.plan.rightsWarnDays),
    assignee: c.assigneeId ? (nameOf.get(c.assigneeId) ?? null) : null,
    targets: moveOptions(c, rights),
  }));
  const stages = PIPELINE.filter((s) => s !== "ARCHIVED" || withArchive).map((s) => ({ key: s, label: CREATIVE_STAGE[s]?.label ?? s, hint: STAGE_HINT[s] ?? null }));

  const grant = context.grants[0] ?? null;
  const emptyPhases = phases.filter((p) => p.total === 0 && p.state !== "done");
  const bestand = supply.plan.minReady > 0 ? `${supply.ready} von mindestens ${supply.plan.minReady} Motiven einsatzbereit` : `${plural(supply.ready, "Motiv", "Motive")} einsatzbereit`;

  return (
    <div className="space-y-9">
      {supply.alerts.length > 0 && (
        <ul className="space-y-2" aria-label="Hinweise zu Bestand und Nutzungsrechten">
          {supply.alerts.map((alert) => (
            <li key={alert.key} className={`notice ${alert.tone === "bad" ? "notice-bad" : "notice-warn"}`}>
              <div className="min-w-0">
                <p className="font-semibold">{alert.title}</p>
                <p className="mt-0.5">
                  {alert.detail}{" "}
                  {alert.creativeId && (
                    <Link href={`${here}/motive/${alert.creativeId}`} className="underline underline-offset-2">
                      Motiv öffnen
                    </Link>
                  )}
                </p>
              </div>
            </li>
          ))}
        </ul>
      )}

      <div className="grid gap-x-12 gap-y-7 lg:grid-cols-[minmax(0,1fr)_22rem]">
        <section aria-label="Bestand an Motiven" className="min-w-0">
          <p className="label">Materialnachschub</p>
          <p className="statement mt-1.5 text-3xl">{bestand}</p>
          {supply.plan.minReady > 0 && (
            <div className="mt-3 max-w-md">
              <Meter value={supply.ready} max={supply.plan.minReady} tone={supply.shortfall ? (supply.ready === 0 ? "bad" : "warn") : "ok"} label="Einsatzbereite Motive gegenüber der Mindestzahl" />
            </div>
          )}
          <p className="mt-3 text-base text-ink-soft">
            <span className="num">{supply.atClient}</span> beim Kunden · <span className="num">{supply.inWork}</span> in Arbeit
            {missingFormats.length > 0 && (
              <>
                {" "}
                · <span className="text-red">{plural(missingFormats.length, "geplantes Format fehlt", "geplante Formate fehlen")}</span>
              </>
            )}
          </p>
          {pending.map((p) => (
            <p key={p.requestId} className="mt-1 text-base">
              <Link href={`${base}/freigaben/${p.requestId}`} className="link">
                Freigabe „{p.title}“ ansehen
              </Link>
              {p.dueDate && <span className="text-ink-mute"> · Antwort erbeten bis <span className="num">{formatDay(p.dueDate)}</span></span>}
            </p>
          ))}
          <div className="mt-4 flex flex-wrap items-center gap-2">
            {rights.work && home.creativeItem && (
              <Dialog trigger={<><Icon name="plus" size={13} /> Motiv anlegen</>} triggerClassName="btn btn-primary" title="Neues Motiv" description="Das Motiv beginnt als Idee. Motive über den verkauften Umfang hinaus sind als zusätzlich erkennbar." wide>
                <ActionForm action={createCreativeAction}>
                  <input type="hidden" name="orderId" value={order.id} />
                  <CreativeFields team={team} contracts={contracts} suggestions={suggestions} />
                  <DialogActions>
                    <SubmitButton pendingLabel="Legt an …">Motiv anlegen</SubmitButton>
                  </DialogActions>
                </ActionForm>
              </Dialog>
            )}
            {rights.approve && candidates.length > 0 && (
              <Dialog trigger={<><Icon name="send" size={13} /> Zur Freigabe vorlegen</>} title="Motive dem Kunden vorlegen" description="Der Kunde entscheidet jedes Format einzeln im Freigabecenter. Eine Änderung verlangt einen Kommentar." wide>
                <ActionForm action={requestApprovalAction} className="space-y-4">
                  <input type="hidden" name="orderId" value={order.id} />
                  <fieldset>
                    <legend className="mb-1.5 text-sm font-medium text-ink-soft">Neue Fassungen</legend>
                    <ul className="divide-y divide-line border-y border-line">
                      {candidates.map((c) => (
                        <li key={c.creativeId}>
                          <label className="flex items-start gap-2.5 py-2 text-base">
                            <input type="checkbox" className="check mt-0.5" name="creativeIds[]" value={c.creativeId} defaultChecked />
                            <span className="min-w-0">
                              <span className="num text-ink-mute">{c.code}</span> {c.title}
                              <span className="block text-sm text-ink-mute">
                                {c.versions.map((v) => `${formatOf(v.format).label} Fassung ${v.versionNo}`).join(", ")}
                                {c.missing.length > 0 && <span className="text-red"> · fehlt noch: {c.missing.map((m) => formatOf(m).label).join(", ")}</span>}
                              </span>
                            </span>
                          </label>
                        </li>
                      ))}
                    </ul>
                  </fieldset>
                  <Field label="Titel der Freigabe" name="title" maxLength={160} placeholder={candidates.length === 1 ? `Motiv ${candidates[0].code}: ${candidates[0].title}` : plural(candidates.length, "Anzeigenmotiv", "Anzeigenmotive")} data-autofocus />
                  <TextArea label="Nachricht an den Kunden" name="message" rows={3} maxLength={2000} />
                  <Field label="Antwort erbeten bis" name="dueDate" type="date" defaultValue={isoDay(addDays(today, 5))} min={isoDay(today)} />
                  <DialogActions>
                    <SubmitButton pendingLabel="Legt vor …">Dem Kunden vorlegen</SubmitButton>
                  </DialogActions>
                </ActionForm>
              </Dialog>
            )}
            {rights.release && home.creativeItem && (
              <Dialog trigger="Nachschub planen" triggerClassName="btn btn-quiet" title="Materialnachschub planen" description="Ab wann die Akte auf zu wenige einsatzbereite Motive und auslaufende Nutzungsrechte hinweist.">
                <ActionForm action={setPlanAction} className="space-y-4">
                  <input type="hidden" name="orderId" value={order.id} />
                  <Field label="Mindestzahl einsatzbereiter Motive" name="minReady" type="number" min={0} max={50} defaultValue={home.plan.minReady} required hint="0 schaltet den Hinweis ab." data-autofocus />
                  <Field label="Hinweis vor Ablauf der Nutzungsrechte (Tage)" name="rightsWarnDays" type="number" min={1} max={365} defaultValue={home.plan.rightsWarnDays} required />
                  <DialogActions>
                    <SubmitButton pendingLabel="Speichert …">Planung speichern</SubmitButton>
                  </DialogActions>
                </ActionForm>
              </Dialog>
            )}
          </div>
        </section>

        <aside aria-label="Konto, Budget und Honorar" className="min-w-0">
          <dl className="divide-y divide-line border-y border-line text-base">
            <div className="py-2.5">
              <dt className="label">Werbekonto</dt>
              <dd className="mt-1">
                {accounts.length === 0 ? (
                  <span className="text-ink-mute">Noch kein Konto zugeordnet.</span>
                ) : (
                  <ul className="space-y-1">
                    {accounts.map((a) => (
                      <li key={a.id} className="[overflow-wrap:anywhere]">
                        {a.name} {a.externalId && <span className="num text-ink-mute">{a.externalId}</span>}
                        <span className="block text-sm">
                          <State tone={lookup(CONNECTION, a.connection).tone}>{lookup(CONNECTION, a.connection).label}</State>
                          <span className="text-ink-mute"> · {a.lastDate ? <>Daten bis <span className="num">{formatDay(a.lastDate)}</span></> : "noch keine Daten"}</span>
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
                <Link href={`${base}/werbedaten?plattform=meta`} className="link mt-1 inline-block text-sm">
                  {accounts.length ? "Werbedaten und Import" : "Konto zuordnen und Daten pflegen"}
                </Link>
              </dd>
            </div>
            <div className="py-2.5">
              <dt className="label">Zugang</dt>
              <dd className="mt-1">
                {grant ? (
                  <>
                    <State tone={ACCESS_STATUS[grant.status]?.tone ?? "neutral"}>{ACCESS_STATUS[grant.status]?.label ?? grant.status}</State>
                    <span className="block text-sm text-ink-mute [overflow-wrap:anywhere]">
                      {grant.label}
                      {grant.externalId ? <> · <span className="num">{grant.externalId}</span></> : null}
                      {grant.lastCheckedAt ? <> · geprüft am <span className="num">{formatInstant(grant.lastCheckedAt)}</span></> : " · noch nicht geprüft"}
                    </span>
                  </>
                ) : (
                  <span className="text-ink-mute">Für diesen Auftrag ist kein Zugang angefordert.</span>
                )}
                {perms.customers && grant && (
                  <Link href={`/kunden/${order.companyId}/zugaenge#zugang-${grant.id}`} className="link mt-1 inline-block text-sm">
                    Zugang in der Kundenakte
                  </Link>
                )}
              </dd>
            </div>
            <div className="py-2.5">
              <dt className="label">Werbebudget</dt>
              <dd className="mt-1">
                {context.mediaItems.length === 0 ? (
                  <span className="text-ink-mute">Kein Werbebudget vereinbart.</span>
                ) : (
                  context.mediaItems.map((item) => (
                    <p key={item.id}>
                      <Money cents={item.netCents} />
                      {item.billing === "MONTHLY" ? " im Monat" : ""}
                      <span className="block text-sm text-ink-mute">{item.mediaPayer === "VIA_AGENCY" ? "Läuft über die Agentur und wird weiterberechnet." : "Zahlt der Kunde direkt an Meta – kein Agenturumsatz."}</span>
                    </p>
                  ))
                )}
              </dd>
            </div>
            {rights.fees && (
              <div className="py-2.5">
                <dt className="label">Agenturhonorar</dt>
                <dd className="mt-1 space-y-0.5">
                  {context.feeItems.map((item) => (
                    <p key={item.id} className="flex items-baseline justify-between gap-3">
                      <span className="min-w-0 [overflow-wrap:anywhere]">{item.title}</span>
                      <span className="flex-none">
                        <Money cents={item.netCents} />
                        {item.billing === "MONTHLY" ? <span className="text-sm text-ink-mute"> / Monat</span> : null}
                      </span>
                    </p>
                  ))}
                  <Link href={`${base}/finanzen`} className="link inline-block text-sm">
                    Finanzen des Auftrags
                  </Link>
                </dd>
              </div>
            )}
          </dl>
        </aside>
      </div>

      <Section
        title="Aufgabenpaket"
        description="Von der Materialprüfung bis zur Auswertung – was erledigt ist und was als Nächstes ansteht."
        actions={
          rights.work && emptyPhases.length > 0 ? (
            <ActionButton action={ensurePackageAction} fields={{ orderId: order.id }} className="btn btn-secondary btn-sm" title={`Ergänzt je eine Aufgabe für: ${emptyPhases.map((p) => p.label).join(", ")}`}>
              Fehlende Aufgaben ergänzen
            </ActionButton>
          ) : undefined
        }
      >
        <ol className="grid grid-cols-2 gap-x-5 gap-y-5 sm:grid-cols-3 lg:grid-cols-6">
          {phases.map((phase) => (
            <Phase key={phase.key} phase={phase} base={base} />
          ))}
        </ol>
      </Section>

      <Section
        id="motive"
        title="Motive"
        description={view === "stationen" ? (rights.work ? "Nach Station gruppiert. Ziehen Sie ein Motiv in eine andere Zeile oder führen Sie es über sein Menü weiter." : "Nach Station gruppiert.") : "Varianten nach Hook, Botschaft, Angebot, Handlungsaufforderung, Zielgruppe und Format."}
        actions={
          <ViewSwitch
            items={[
              { href: hrefWith(here, raw, { ansicht: null }), label: "Stationen", icon: "layers", active: view === "stationen" },
              { href: hrefWith(here, raw, { ansicht: "liste" }), label: "Varianten", icon: "list", active: view === "liste" },
            ]}
          />
        }
      >
        {creatives.length > 0 && (
          <FilterBar label="Varianten filtern" className="mb-3">
            {dimensions
              .filter((d) => d.values.length > 0)
              .map((d) => (
                <FilterSelect key={d.key} name={d.param} label={d.label} defaultValue={d.chosen} allLabel={`${d.label}: alle`} options={d.values.map((v) => ({ value: v, label: v.length > 42 ? `${v.slice(0, 40)}…` : v }))} />
              ))}
            {archived > 0 && <FilterCheck name="archiv" label={`Archiv zeigen (${archived})`} defaultChecked={withArchive} />}
            {view === "liste" && <input type="hidden" name="ansicht" value="liste" />}
            <FilterReset href={hrefWith(here, {}, { ansicht: view === "liste" ? "liste" : null })} active={filtered || withArchive} />
          </FilterBar>
        )}

        {creatives.length === 0 ? (
          <EmptyState icon="image" title="Noch kein Motiv">
            Legen Sie das erste Motiv als Idee an. Hook, Botschaft und Zielgruppe lassen sich später ergänzen.
          </EmptyState>
        ) : shown.length === 0 ? (
          <EmptyState icon="filter" title="Keine Variante passt zu diesem Filter" action={<Link href={here} className="btn btn-secondary">Filter zurücksetzen</Link>} />
        ) : view === "stationen" ? (
          <Pipeline orderId={order.id} stages={stages} cards={cards} canMove={rights.work} />
        ) : (
          <div>
            <div className="hidden grid-cols-[15rem_repeat(5,minmax(0,1fr))_2rem] gap-x-4 border-b border-line pb-1.5 lg:grid" aria-hidden="true">
              <span className="label">Motiv</span>
              {VARIANT_DIMENSIONS.filter((d) => d.key !== "format").map((d) => (
                <span key={d.key} className="label">
                  {d.label}
                </span>
              ))}
            </div>
            <ul className="divide-y divide-line border-b border-line">
              {shown.map((c) => {
                const card = cards.find((k) => k.id === c.id)!;
                const stage = CREATIVE_STAGE[c.stage];
                return (
                  <li key={c.id} data-variante={c.code} className="grid gap-x-4 gap-y-2 py-3 lg:grid-cols-[15rem_repeat(5,minmax(0,1fr))_2rem]">
                    <div className="flex min-w-0 gap-3">
                      <Link href={card.href} className="w-14 flex-none" aria-label={`Motiv ${c.code} öffnen`}>
                        <MotifMedia file={c.cover} empty="–" plain />
                      </Link>
                      <div className="min-w-0">
                        <Link href={card.href} className="font-semibold hover:underline [overflow-wrap:anywhere]">
                          <span className="num mr-1.5 font-normal text-ink-mute">{c.code}</span>
                          {c.title}
                        </Link>
                        <p className="text-sm">
                          <State tone={stage?.tone ?? "neutral"}>{stage?.label ?? c.stage}</State>
                          {!c.agreed && <span className="text-ink-mute"> · zusätzlich</span>}
                        </p>
                        <SlotMarks slots={card.slots} className="mt-1" />
                      </div>
                    </div>
                    {VARIANT_DIMENSIONS.filter((d) => d.key !== "format").map((d) => (
                      <p key={d.key} className="min-w-0 text-base [overflow-wrap:anywhere]">
                        <span className="label mr-2 lg:hidden">{d.label}</span>
                        {c[d.key as "hook" | "message" | "offer" | "cta" | "audience"] || <span className="text-ink-faint">–</span>}
                      </p>
                    ))}
                    <div className="justify-self-start lg:justify-self-end">{rights.work && <MoveMenu orderId={order.id} creativeId={c.id} code={c.code} targets={card.targets} href={card.href} quiet />}</div>
                  </li>
                );
              })}
            </ul>
          </div>
        )}

        {loose.length > 0 && (
          <div className="mt-6">
            <h3 className="label mb-1.5">Entwürfe ohne Motiv</h3>
            <ul className="divide-y divide-line border-y border-line">
              {loose.map((proof) => (
                <li key={proof.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-2">
                  <div className="flex min-w-0 items-center gap-3">
                    <div className="w-9 flex-none">
                      <MotifMedia file={proof.file} ratio="9:16" empty="–" plain />
                    </div>
                    <p className="min-w-0 text-base [overflow-wrap:anywhere]">
                      {proof.title}
                      <span className="block text-sm text-ink-mute">
                        {proof.placement ?? "ohne Format"}
                        {proof.versionNo ? ` · Fassung ${proof.versionNo}` : " · noch keine Fassung"}
                      </span>
                    </p>
                  </div>
                  {rights.work && active.length > 0 && (
                    <Dialog trigger="Einem Motiv zuordnen" triggerClassName="btn btn-secondary btn-sm" title="Entwurf einem Motiv zuordnen" description={`„${proof.title}“ wird damit ein Format des gewählten Motivs und mit ihm geprüft und freigegeben.`}>
                      <ActionForm action={attachProofAction} className="space-y-4">
                        <input type="hidden" name="orderId" value={order.id} />
                        <input type="hidden" name="proofId" value={proof.id} />
                        <SelectField label="Motiv" name="creativeId" required data-autofocus>
                          {active.map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.code} {c.title}
                            </option>
                          ))}
                        </SelectField>
                        <SelectField label="Format" name="format" defaultValue={proof.format ?? "FEED"} required>
                          {FORMATS.map((f) => (
                            <option key={f.key} value={f.key}>
                              {f.label} {f.ratio}
                            </option>
                          ))}
                        </SelectField>
                        <DialogActions>
                          <SubmitButton pendingLabel="Ordnet zu …">Entwurf zuordnen</SubmitButton>
                        </DialogActions>
                      </ActionForm>
                    </Dialog>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}
      </Section>
    </div>
  );
}
