import type { Metadata } from "next";
import Link from "next/link";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { FilterBar, FilterCheck, FilterReset, FilterSearch, FilterSelect, ViewSwitch } from "@/components/ui/filter-bar";
import { ActionButton, ActionForm, CheckField, Field, SelectField, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { EmptyState, PageHeader, Pagination, State } from "@/components/ui/page";
import { Avatar } from "@/components/ui/person";
import { SavedViews } from "@/components/ui/saved-views";
import { formatDay, formatDayShort, isoDay, relativeDay, toDay, today as todayFn } from "@/lib/dates";
import { db } from "@/lib/db";
import { LEAD_STATUS } from "@/lib/labels";
import { formatMoney } from "@/lib/money";
import { hrefWith, pageParam, param, queryString, type RawParams } from "@/lib/params";
import { can, requirePermission } from "@/lib/session";
import { INQUIRY_SERVICES, reconcileWonLeads, type LeadValue } from "@/server/leads";
import { createLeadAction, deleteStageAction, moveStageAction, saveLostReasonAction, saveStageAction } from "./actions";
import { PipelineBoard, type BoardCard } from "./board";
import { getLeadFacets, getLostReasons, getSalesPeople, getStages, leadFilters, loadLeads, STATUS_FILTERS, type LeadRow } from "./data";
import { SalesNav } from "./nav";

export const metadata: Metadata = { title: "Pipeline" };

const PAGE_SIZE = 25;
const BOARD_LIMIT = 200;
const PATH = "/vertrieb";
const DEFAULT_SOURCES = ["Empfehlung", "Telefon", "Anfrageformular", "Messe oder Veranstaltung", "Bestehender Kontakt"];

function valueOf(value: LeadValue): { text: string; hint: string } | null {
  if (value.quote) {
    // Geschützte Leerzeichen: Betrag und Angabe bleiben beim Umbruch zusammen.
    const parts = [value.oneTimeNetCents ? `${formatMoney(value.oneTimeNetCents)}\u00a0einmalig` : null, value.monthlyNetCents ? `${formatMoney(value.monthlyNetCents)}\u00a0mtl.` : null].filter(Boolean);
    // Ein Angebot ohne Positionen hat noch keinen Wert – dann gilt weiter die Schätzung.
    if (parts.length > 0) return { text: parts.join(" + "), hint: value.quote.confirmed ? `bestätigt, ${value.quote.number}` : `laut ${value.quote.number}` };
  }
  if (value.estimateCents !== null) return { text: `ca.\u00a0${formatMoney(value.estimateCents)}`, hint: "geschätzt" };
  return null;
}

/** Summen einer Spalte: Angebotswerte getrennt nach einmalig und monatlich, Schätzungen für sich. */
function columnSummary(rows: LeadRow[]): string | null {
  const quoted = rows.filter((r) => r.value.quote);
  const oneTime = quoted.reduce((sum, r) => sum + (r.value.oneTimeNetCents ?? 0), 0);
  const monthly = quoted.reduce((sum, r) => sum + (r.value.monthlyNetCents ?? 0), 0);
  const estimate = rows.filter((r) => !r.value.quote && r.value.estimateCents !== null).reduce((sum, r) => sum + (r.value.estimateCents ?? 0), 0);
  const parts = [oneTime ? `${formatMoney(oneTime)}\u00a0einmalig` : null, monthly ? `${formatMoney(monthly)}\u00a0mtl.` : null, estimate ? `ca.\u00a0${formatMoney(estimate)}\u00a0geschätzt` : null].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : null;
}

export default async function PipelinePage({ searchParams }: { searchParams: Promise<RawParams> }) {
  const user = await requirePermission("sales.view");
  const params = await searchParams;
  const today = todayFn();
  const mayManage = can(user, "sales.manage");
  // Angenommene Angebote ziehen ihre Anfrage in die Gewonnen-Phase nach (wirkt genau einmal).
  await reconcileWonLeads();

  const filters = leadFilters(params, user.id, today);
  const wanted = param(params, "ansicht") === "liste" ? "liste" : "spalten";
  // Spalten zeigen den offenen Bestand; entschiedene und aussortierte Anfragen stehen in der Liste.
  const view = filters.status === "offen" && !param(params, "phase") ? wanted : "liste";
  const page = pageParam(params);
  const [stages, lostReasons, people, facets, total] = await Promise.all([getStages(), getLostReasons(), getSalesPeople(), getLeadFacets(), db.lead.count({ where: filters.where })]);
  const rows = view === "spalten" ? await loadLeads(filters.where, { take: BOARD_LIMIT, order: "pipeline" }) : await loadLeads(filters.where, { skip: (page - 1) * PAGE_SIZE, take: PAGE_SIZE, order: filters.status === "offen" ? "pipeline" : "recent" });

  const follow = (row: LeadRow) => (row.followUpAt && row.status === "OPEN" ? { label: `${formatDayShort(row.followUpAt)} · ${relativeDay(row.followUpAt, today)}`, late: row.followUpAt < today } : null);
  const card = (row: LeadRow): BoardCard => ({
    id: row.id,
    companyName: row.companyName,
    contactName: row.contactName,
    services: row.services,
    ownerName: row.ownerName,
    nextStep: row.nextStep,
    followUp: follow(row),
    value: valueOf(row.value),
    since: relativeDay(toDay(row.since), today, "since"),
    duplicates: row.duplicates,
  });
  const current = queryString(params);
  const serviceOptions = [...new Set([...INQUIRY_SERVICES.map((s) => s.label), ...facets.services])];
  const sourceOptions = [...new Set([...DEFAULT_SOURCES, ...facets.sources])];
  const activeReasons = lostReasons.filter((r) => r.active);

  return (
    <div>
      <SalesNav />
      <PageHeader
        title="Pipeline"
        description="Jede Anfrage mit Phase, nächstem Schritt und Wiedervorlage."
        actions={
          <>
            <Link href="/vertrieb/leitfaeden" className="btn btn-quiet">
              <Icon name="list" size={14} /> Gesprächsleitfäden
            </Link>
            {mayManage && (
              <Dialog trigger={<><Icon name="sliders" size={14} /> Phasen</>} triggerClassName="btn btn-secondary" title="Phasen und Verlustgründe" description="Phasen lassen sich umbenennen, anlegen und umsortieren. Löschen geht nur, wenn keine Anfrage mehr darin liegt." wide>
                <StageSettings stages={stages} lostReasons={lostReasons} />
              </Dialog>
            )}
            {mayManage && (
              <Dialog trigger={<><Icon name="plus" size={14} /> Anfrage erfassen</>} triggerClassName="btn btn-primary" title="Anfrage erfassen" description="Für Anfragen per Telefon, E-Mail oder im Gespräch. Anfragen über das Formular der Website kommen von selbst." wide>
                <ActionForm action={createLeadAction} draftKey="vertrieb:anfrage-neu" className="grid gap-x-4 gap-y-4 sm:grid-cols-2">
                  <Field label="Firma oder Name" name="companyName" required maxLength={160} data-autofocus />
                  <Field label="Ansprechperson" name="contactName" maxLength={120} />
                  <Field label="E-Mail" name="email" type="email" maxLength={200} />
                  <Field label="Telefon" name="phone" maxLength={60} />
                  <Field label="Website" name="website" maxLength={200} className="sm:col-span-2" />
                  <fieldset className="sm:col-span-2">
                    <legend className="label mb-1.5">Gewünschte Leistungen</legend>
                    <div className="flex flex-wrap gap-x-5 gap-y-1.5">
                      {serviceOptions.map((service) => (
                        <CheckField key={service} name="services[]" value={service} label={service} />
                      ))}
                    </div>
                  </fieldset>
                  <Field label="Herkunft" name="source" required maxLength={80} list="herkunft-vorschlaege" hint="Woher kommt die Anfrage?" />
                  <datalist id="herkunft-vorschlaege">
                    {sourceOptions.map((source) => (
                      <option key={source} value={source} />
                    ))}
                  </datalist>
                  <SelectField label="Verantwortlich" name="ownerId" defaultValue={people.some((p) => p.id === user.id) ? user.id : ""}>
                    <option value="">Noch niemand</option>
                    {people.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </SelectField>
                  <TextArea label="Anliegen" name="message" rows={3} maxLength={4000} className="sm:col-span-2" />
                  <Field label="Nächster Schritt" name="nextStep" maxLength={200} placeholder="z. B. Erstgespräch führen" />
                  <Field label="Wiedervorlage" name="followUpAt" type="date" min={isoDay(today)} />
                  <Field label="Geschätzter Wert (netto)" name="valueCents" inputMode="decimal" placeholder="z. B. 4.800,00" hint="Grobe Schätzung, bis es ein Angebot gibt." />
                  <div className="sm:col-span-2">
                    <DialogActions>
                      <SubmitButton>Anfrage anlegen</SubmitButton>
                    </DialogActions>
                  </div>
                </ActionForm>
              </Dialog>
            )}
          </>
        }
      />

      <div className="mb-5 space-y-3">
        <SavedViews
          scope="vertrieb"
          basePath={PATH}
          userId={user.id}
          currentQuery={current}
          presets={[
            { name: "Offene", query: "" },
            { name: "Meine", query: "verantwortlich=ich" },
            { name: "Wiedervorlage fällig", query: "faellig=1&ansicht=liste" },
            { name: "Gewonnene", query: "status=gewonnen" },
            { name: "Verlorene", query: "status=verloren" },
          ]}
        />
        <div className="flex flex-wrap items-start justify-between gap-3">
          <FilterBar label="Anfragen filtern">
            {wanted === "liste" && <input type="hidden" name="ansicht" value="liste" />}
            <FilterSearch placeholder="Firma, Person oder E-Mail" defaultValue={param(params, "q")} />
            <FilterSelect name="status" label="Zustand" defaultValue={param(params, "status")} allLabel={STATUS_FILTERS.offen} options={Object.entries(STATUS_FILTERS).filter(([value]) => value !== "offen").map(([value, label]) => ({ value, label }))} />
            <FilterSelect name="verantwortlich" label="Verantwortlich" defaultValue={param(params, "verantwortlich")} allLabel="Alle Verantwortlichen" options={[{ value: "ich", label: "Meine Anfragen" }, { value: "niemand", label: "Ohne Verantwortliche" }, ...people.map((p) => ({ value: p.id, label: p.name }))]} />
            <FilterSelect name="herkunft" label="Herkunft" defaultValue={param(params, "herkunft")} allLabel="Jede Herkunft" options={facets.sources.map((s) => ({ value: s, label: s }))} />
            <FilterSelect name="leistung" label="Leistung" defaultValue={param(params, "leistung")} allLabel="Jede Leistung" options={facets.services.map((s) => ({ value: s, label: s }))} />
            <FilterCheck name="faellig" label="Wiedervorlage fällig" defaultChecked={param(params, "faellig") === "1"} />
            {(["von", "bis", "grund", "phase"] as const).map((key) => (param(params, key) ? <input key={key} type="hidden" name={key} value={param(params, key)} /> : null))}
            <FilterReset href={wanted === "liste" ? `${PATH}?ansicht=liste` : PATH} active={filters.active} />
          </FilterBar>
          <ViewSwitch
            items={[
              { href: hrefWith(PATH, params, { ansicht: null, seite: null, status: null, phase: null }), label: "Spalten", icon: "board", active: view === "spalten" },
              { href: hrefWith(PATH, params, { ansicht: "liste", seite: null }), label: "Liste", icon: "list", active: view === "liste" },
            ]}
          />
        </div>
        {(param(params, "von") || param(params, "bis") || param(params, "grund") || param(params, "phase")) && (
          <p className="text-sm text-ink-mute">
            Eingegrenzt
            {param(params, "von") || param(params, "bis") ? ` auf Eingang ${param(params, "von") ? `ab ${formatDay(new Date(`${param(params, "von")}T00:00:00Z`))}` : ""} ${param(params, "bis") ? `bis ${formatDay(new Date(`${param(params, "bis")}T00:00:00Z`))}` : ""}` : ""}
            {param(params, "grund") ? ` · Verlustgrund: ${param(params, "grund") === "ohne" ? "ohne Angabe" : (lostReasons.find((r) => r.id === param(params, "grund"))?.label ?? "–")}` : ""}
            {param(params, "phase") ? ` · Phase: ${stages.find((s) => s.id === param(params, "phase"))?.name ?? "–"}` : ""}.
          </p>
        )}
      </div>

      {total === 0 ? (
        <EmptyState icon="inbox" title={filters.active ? "Keine Anfrage passt zu dieser Auswahl." : "Noch keine offene Anfrage."}>
          {filters.active ? "Ändern Sie die Filter oder setzen Sie sie zurück." : "Anfragen kommen über das Formular Ihrer Website – oder Sie erfassen sie nach einem Anruf selbst."}
          {!filters.active && (
            <span className="mt-2 block">
              <Link href="/anfrage" className="link" target="_blank">
                Anfrageformular öffnen
              </Link>
            </span>
          )}
        </EmptyState>
      ) : view === "spalten" ? (
        <>
          <PipelineBoard
            columns={stages.filter((s) => s.kind === "OPEN").map((stage) => {
              const own = rows.filter((r) => r.stageId === stage.id);
              return { stage: { id: stage.id, name: stage.name, kind: stage.kind }, summary: columnSummary(own), cards: own.map(card) };
            })}
            closing={stages.filter((s) => s.kind !== "OPEN").map((s) => ({ id: s.id, name: s.name, kind: s.kind }))}
            lostReasons={activeReasons.map((r) => ({ id: r.id, label: r.label }))}
            canManage={mayManage}
          />
          {total > rows.length && (
            <p className="mt-4 text-sm text-ink-mute">
              Die Spalten zeigen {rows.length} von {total} Anfragen.{" "}
              <Link href={hrefWith(PATH, params, { ansicht: "liste" })} className="link">
                Alle in der Liste ansehen
              </Link>
            </p>
          )}
        </>
      ) : (
        <>
          <div className="hidden grid-cols-[minmax(0,5fr)_minmax(0,3fr)_minmax(0,4fr)_minmax(0,3fr)_8rem] gap-x-5 border-b border-line-strong pb-1.5 lg:grid">
            <span className="label">Anfrage</span>
            <span className="label">Phase</span>
            <span className="label">Nächster Schritt</span>
            <span className="label">Wert netto</span>
            <span className="label">Verantwortlich</span>
          </div>
          <ul>
            {rows.map((row) => {
              const value = valueOf(row.value);
              const followUp = follow(row);
              const state = LEAD_STATUS[row.status];
              return (
                <li key={row.id} className="border-b border-line">
                  <Link href={`/vertrieb/anfragen/${row.id}`} className="grid gap-x-5 gap-y-1.5 py-3 hover:bg-ink/[0.025] focus-visible:bg-ink/[0.025] lg:grid-cols-[minmax(0,5fr)_minmax(0,3fr)_minmax(0,4fr)_minmax(0,3fr)_8rem] lg:items-baseline">
                    <div className="min-w-0">
                      <p className="font-semibold text-ink [overflow-wrap:anywhere]">{row.companyName}</p>
                      <p className="text-sm text-ink-mute [overflow-wrap:anywhere]">{[row.contactName, row.services.join(", ")].filter(Boolean).join(" · ") || "–"}</p>
                      <p className="text-sm text-ink-mute">
                        <span className="num">Eingang {formatDayShort(toDay(row.createdAt))}</span> · {row.source}
                        {row.duplicates > 0 && <span className="text-amber"> · {row.duplicates === 1 ? "mögliche Dublette" : `${row.duplicates} mögliche Dubletten`}</span>}
                      </p>
                    </div>
                    <div className="min-w-0 text-sm">
                      {row.status === "OPEN" ? <p className="text-ink [overflow-wrap:anywhere]">{row.stageName}</p> : <State tone={state.tone}>{state.label}</State>}
                      <p className="text-ink-mute [overflow-wrap:anywhere]">{row.status === "LOST" ? (row.lostReason ?? "ohne Verlustgrund") : row.status === "OPEN" ? <span className="num">{relativeDay(toDay(row.since), today, "since")}</span> : row.stageName}</p>
                    </div>
                    <div className="min-w-0 text-sm">
                      {row.status !== "OPEN" ? (
                        <span className="text-ink-faint">–</span>
                      ) : row.nextStep ? (
                        <>
                          <p className="text-ink [overflow-wrap:anywhere]">{row.nextStep}</p>
                          {followUp && <p className={`num whitespace-normal ${followUp.late ? "font-medium text-red" : "text-ink-mute"}`}>{followUp.label}</p>}
                        </>
                      ) : (
                        <span className="text-amber">Kein nächster Schritt festgelegt</span>
                      )}
                    </div>
                    <div className="min-w-0 text-sm">
                      {value ? (
                        <>
                          <p className="num whitespace-normal text-ink">{value.text}</p>
                          <p className="text-ink-mute">{value.hint}</p>
                        </>
                      ) : (
                        <span className="text-ink-faint">–</span>
                      )}
                    </div>
                    <div className="flex min-w-0 items-center gap-1.5 text-sm text-ink-soft">
                      {row.ownerName ? (
                        <>
                          <Avatar name={row.ownerName} size={18} />
                          <span className="truncate">{row.ownerName}</span>
                        </>
                      ) : (
                        <span className="text-amber">Niemand</span>
                      )}
                    </div>
                  </Link>
                </li>
              );
            })}
          </ul>
          <Pagination page={page} pageSize={PAGE_SIZE} total={total} hrefFor={(p) => hrefWith(PATH, params, { seite: p })} />
        </>
      )}
    </div>
  );
}

/** Phasen umbenennen, anlegen, sortieren, löschen – und die Liste der Verlustgründe. */
function StageSettings({ stages, lostReasons }: { stages: Awaited<ReturnType<typeof getStages>>; lostReasons: Awaited<ReturnType<typeof getLostReasons>> }) {
  const kindLabel = { OPEN: "offen", WON: "gewonnen", LOST: "verloren" } as const;
  return (
    <div className="space-y-7">
      <section aria-label="Phasen">
        <ul className="border-t border-line">
          {stages.map((stage, index) => (
            <li key={stage.id} className="flex flex-wrap items-end gap-x-2 gap-y-2 border-b border-line py-2.5">
              <ActionForm action={saveStageAction} closeOnSuccess={false} className="flex min-w-0 flex-1 flex-wrap items-end gap-2">
                <input type="hidden" name="stageId" value={stage.id} />
                <Field label={`Phase ${index + 1} · ${kindLabel[stage.kind]}`} name="name" defaultValue={stage.name} required maxLength={60} size="sm" className="min-w-[10rem] flex-1" />
                <Field label="Chance %" name="probabilityPct" type="number" min={0} max={100} defaultValue={stage.probabilityPct} size="sm" className="w-20" />
                <SubmitButton className="btn btn-secondary btn-sm">Speichern</SubmitButton>
              </ActionForm>
              <div className="flex items-center gap-1">
                <ActionButton action={moveStageAction} fields={{ stageId: stage.id, direction: "up" }} className="btn btn-quiet btn-icon btn-sm" ariaLabel={`${stage.name} nach vorn`} disabled={index === 0}>
                  <Icon name="chevron-up" size={14} />
                </ActionButton>
                <ActionButton action={moveStageAction} fields={{ stageId: stage.id, direction: "down" }} className="btn btn-quiet btn-icon btn-sm" ariaLabel={`${stage.name} nach hinten`} disabled={index === stages.length - 1}>
                  <Icon name="chevron-down" size={14} />
                </ActionButton>
                <ActionButton action={deleteStageAction} fields={{ stageId: stage.id }} className="btn btn-quiet btn-icon btn-sm" ariaLabel={`${stage.name} löschen`} confirm={`Phase „${stage.name}“ löschen?`} disabled={stage.leads > 0} title={stage.leads > 0 ? `${stage.leads} Anfragen liegen in dieser Phase` : "Phase löschen"}>
                  <Icon name="trash" size={14} />
                </ActionButton>
              </div>
            </li>
          ))}
        </ul>
        <ActionForm action={saveStageAction} resetOnSuccess closeOnSuccess={false} className="mt-3 flex flex-wrap items-end gap-2">
          <Field label="Neue Phase" name="name" required maxLength={60} size="sm" className="min-w-[10rem] flex-1" placeholder="z. B. Erstgespräch geführt" />
          <SelectField label="Art" name="kind" defaultValue="OPEN" size="sm" className="w-36">
            <option value="OPEN">offen</option>
            <option value="WON">gewonnen</option>
            <option value="LOST">verloren</option>
          </SelectField>
          <SubmitButton className="btn btn-secondary btn-sm">Phase anlegen</SubmitButton>
        </ActionForm>
      </section>

      <section aria-label="Verlustgründe">
        <h3 className="label mb-1.5">Verlustgründe</h3>
        <ul className="border-t border-line">
          {lostReasons.map((reason) => (
            <li key={reason.id} className="flex flex-wrap items-end gap-2 border-b border-line py-2">
              <ActionForm action={saveLostReasonAction} closeOnSuccess={false} className="flex min-w-0 flex-1 items-end gap-2">
                <input type="hidden" name="reasonId" value={reason.id} />
                <Field label={reason.active ? "Verlustgrund" : "Verlustgrund · nicht mehr wählbar"} name="label" defaultValue={reason.label} required maxLength={80} size="sm" className="min-w-0 flex-1" />
                <SubmitButton className="btn btn-secondary btn-sm">Speichern</SubmitButton>
              </ActionForm>
              <ActionButton action={saveLostReasonAction} fields={{ reasonId: reason.id, label: reason.label, active: reason.active ? "false" : "true" }} className="btn btn-quiet btn-sm">
                {reason.active ? "Nicht mehr anbieten" : "Wieder anbieten"}
              </ActionButton>
            </li>
          ))}
        </ul>
        <ActionForm action={saveLostReasonAction} resetOnSuccess closeOnSuccess={false} className="mt-3 flex flex-wrap items-end gap-2">
          <Field label="Neuer Verlustgrund" name="label" required maxLength={80} size="sm" className="min-w-[10rem] flex-1" />
          <SubmitButton className="btn btn-secondary btn-sm">Verlustgrund anlegen</SubmitButton>
        </ActionForm>
      </section>
    </div>
  );
}
