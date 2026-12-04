import type { Metadata } from "next";
import Link from "next/link";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionButton, ActionForm, CheckField, Field, SelectField, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { Explain, Section, State } from "@/components/ui/page";
import { formatDay, toDay } from "@/lib/dates";
import { db } from "@/lib/db";
import { plural } from "@/lib/format";
import { BILLABLE_STATUS, BILLING_MODE, CHANGE_STATUS, DELIVERABLE_STATUS, DOMAIN, ORDER_ITEM_STATUS } from "@/lib/labels";
import { formatDuration, formatMoney, formatQuantity } from "@/lib/money";
import { param, type RawParams } from "@/lib/params";
import { agreedScopeText, changePrefillFromActivity, changeSources, changeViews, offerProblems, scheduleImpactPreview, type ScheduleShift } from "@/server/changes";
import { itemAcceptanceIssues, orderLedger } from "@/server/order-admin";
import { resolvePrice } from "@/server/pricing";
import { parseDeliverables } from "@/server/template-types";
import { loadOrderFile } from "../data";
import { acceptItemAction, applyChangeAction, confirmChangeAction, createChangeAction, declineChangeAction, offerChangeAction, updateChangeAction, withdrawChangeAction } from "./actions";
import { ChangeForm, type ChangeFormValues, type ServiceOption } from "./change-form";

export const metadata: Metadata = { title: "Umfang" };

// Umfang eines Auftrags: was vereinbart ist – und je Leistung getrennt, was davon geliefert,
// abgenommen, abrechenbar, berechnet und bezahlt ist. Nachträge stehen darunter; erst mit
// dokumentierter Bestätigung werden sie Leistung und abrechenbar.

const DOMAIN_KEYS = ["WEBSITE", "GOOGLE_ADS", "META_ADS", "CARE", "CONSULTING", "OTHER"] as const;
const CHANGE_ORDER = ["OFFERED", "DRAFT", "CONFIRMED", "DECLINED", "WITHDRAWN"];

function kindOf(raw: unknown): string {
  const kind = parseDeliverables(raw)[0]?.kind;
  return kind === "PAGE" || kind === "CREATIVE" ? kind : "OTHER";
}

/** Trennt den Absatz „Nicht enthalten: …“ vom Leistungstext, damit er nicht doppelt erscheint. */
function splitExclusions(description: string, exclusions: string | null | undefined): { text: string; excluded: string } {
  const at = description.search(/(^|\n)\s*Nicht enthalten:/);
  if (at < 0) return { text: description, excluded: exclusions ?? "" };
  return { text: description.slice(0, at).trim(), excluded: description.slice(at).replace(/^\s*Nicht enthalten:\s*/, "").trim() };
}

function Cell({ step, label, value, note, tone }: { step: number; label: string; value: string; note?: string | null; tone?: "warn" | "ok" }) {
  return (
    <div className="min-w-0 bg-sheet px-3 py-2.5">
      <dt className="label flex items-center gap-1.5">
        <span className="num text-ink-faint">{step}</span> {label}
      </dt>
      <dd className="num mt-0.5 text-base font-semibold text-ink">{value}</dd>
      {note && <dd className={`mt-0.5 text-xs [overflow-wrap:anywhere] ${tone === "warn" ? "text-amber" : tone === "ok" ? "text-green" : "text-ink-mute"}`}>{note}</dd>}
    </div>
  );
}

function Shifts({ shifts, days }: { shifts: ScheduleShift[]; days: number }) {
  if (days <= 0) return <span>Der Zieltermin hält.</span>;
  return (
    <>
      <span className="num">+ {plural(days, "Werktag", "Werktage")}</span>
      {shifts.length > 0 && (
        <span className="mt-0.5 block text-xs text-ink-mute">
          {shifts.map((s) => `${s.title}: ${formatDay(s.from)} → ${formatDay(s.to)}`).join(" · ")}
        </span>
      )}
    </>
  );
}

export default async function OrderScopePage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<RawParams> }) {
  const { id } = await params;
  const sp = await searchParams;
  const { order, perms, today } = await loadOrderFile(id);
  const base = `/auftraege/${order.id}/umfang`;
  const open = order.status === "PREPARING" || order.status === "ACTIVE" || order.status === "PAUSED";
  const mayManage = perms.manage && open;
  const selected = param(sp, "nachtrag");

  const [items, ledger, changes, views, quote] = await Promise.all([
    db.orderItem.findMany({
      where: { orderId: id },
      orderBy: { sortOrder: "asc" },
      include: {
        deliverables: { orderBy: { sortOrder: "asc" }, select: { id: true, title: true, status: true } },
        service: { select: { exclusions: true } },
        templateVersion: { select: { versionNo: true, template: { select: { name: true } } } },
        contract: { select: { id: true, number: true, status: true } },
      },
    }),
    orderLedger(db, id),
    db.changeRequest.findMany({ where: { orderId: id }, orderBy: { createdAt: "asc" } }),
    changeViews(db, id),
    order.quoteVersionId ? db.quoteVersion.findUnique({ where: { id: order.quoteVersionId }, select: { versionNo: true, acceptedAt: true, acceptedByName: true, quote: { select: { id: true, number: true } } } }) : null,
  ]);

  const live = items.filter((i) => i.status !== "CANCELLED");
  const services = live.filter((i) => i.costKind !== "MEDIA_BUDGET");
  const media = live.filter((i) => i.costKind === "MEDIA_BUDGET");
  const cancelled = items.filter((i) => i.status === "CANCELLED");
  const oneTime = services.filter((i) => i.billing === "ONE_TIME");
  const originalCents = oneTime.filter((i) => !i.sourceChangeRequestId).reduce((sum, i) => sum + i.netCents, 0);
  const changeCents = oneTime.filter((i) => i.sourceChangeRequestId).reduce((sum, i) => sum + i.netCents, 0);
  const monthlyCents = services.filter((i) => i.billing === "MONTHLY").reduce((sum, i) => sum + i.netCents, 0);
  const changeNumber = new Map(changes.map((c) => [c.id, c.number]));
  const viewOf = new Map(views.map((v) => [v.id, v]));

  const sorted = [...changes].sort((a, b) => CHANGE_ORDER.indexOf(a.status) - CHANGE_ORDER.indexOf(b.status) || a.createdAt.getTime() - b.createdAt.getTime());
  const active = sorted.filter((c) => c.status === "DRAFT" || c.status === "OFFERED" || c.status === "CONFIRMED");
  const closed = sorted.filter((c) => c.status === "DECLINED" || c.status === "WITHDRAWN");
  const editing = mayManage ? (changes.find((c) => c.id === selected && c.status === "DRAFT") ?? null) : null;
  const creating = mayManage && selected === "neu";

  const [sources, shiftsOf, issuesOf] = await Promise.all([
    changeSources(db, changes),
    Promise.all(active.filter((c) => c.status !== "CONFIRMED" && c.scheduleImpactDays > 0).map(async (c) => [c.id, await scheduleImpactPreview(db, c)] as const)).then((rows) => new Map(rows)),
    mayManage ? Promise.all(oneTime.filter((i) => i.status !== "ACCEPTED").map(async (i) => [i.id, await itemAcceptanceIssues(db, i.id)] as const)).then((rows) => new Map(rows)) : Promise.resolve(new Map<string, string[]>()),
  ]);

  // Nur wenn ein Nachtrag angelegt oder bearbeitet wird: Katalog mit den heutigen Preisen dieses Kunden.
  let form: { options: ServiceOption[]; scopeByDomain: Record<string, string>; values: ChangeFormValues; sourceLabel: string | null; wish: string | null } | null = null;
  if (creating || editing) {
    const catalog = await db.service.findMany({ where: { archivedAt: null, costKind: { not: "MEDIA_BUDGET" }, billing: "ONE_TIME" }, orderBy: [{ sortOrder: "asc" }, { name: "asc" }], select: { id: true, name: true, domain: true, unit: true, plannedMinutes: true, deliverables: true } });
    const [prices, scopes, prefill] = await Promise.all([
      Promise.all(catalog.map((s) => resolvePrice(db, { serviceId: s.id, companyId: order.companyId, date: today }))),
      Promise.all(DOMAIN_KEYS.map(async (d) => [d, await agreedScopeText(db, id, d)] as const)),
      creating && param(sp, "wunsch") ? changePrefillFromActivity(db, id, param(sp, "wunsch")!) : null,
    ]);
    const options: ServiceOption[] = catalog.map((s, i) => ({
      id: s.id,
      name: s.name,
      domain: s.domain,
      unit: s.unit,
      unitPriceCents: prices[i].unitPriceCents,
      priceNote: prices[i].unitPriceCents === null ? "Für diese Leistung gilt heute kein Preis." : `${prices[i].source === "CUSTOMER" ? "Kundenpreis" : "Listenpreis"}${prices[i].validFrom ? ` seit ${formatDay(prices[i].validFrom)}` : ""} – als Vorschlag übernommen.`,
      plannedMinutes: s.plannedMinutes,
      deliverableKind: kindOf(s.deliverables),
    }));
    const scopeByDomain = Object.fromEntries(scopes);
    const firstDomain = oneTime.find((i) => !i.sourceChangeRequestId)?.domain ?? services[0]?.domain ?? "OTHER";
    form = {
      options,
      scopeByDomain,
      sourceLabel: prefill?.sourceLabel ?? (editing ? (sources.get(editing.id)?.label ?? null) : null),
      wish: prefill?.sourceId ?? null,
      values: editing
        ? {
            title: editing.title,
            customerWish: editing.customerWish,
            agreedScope: editing.agreedScope,
            addition: editing.addition,
            serviceId: editing.serviceId && options.some((o) => o.id === editing.serviceId) ? editing.serviceId : "",
            domain: editing.domain,
            quantityMilli: editing.quantityMilli,
            unit: editing.unit,
            unitPriceCents: editing.unitPriceCents,
            extraHours: editing.extraMinutes ? formatQuantity(Math.round((editing.extraMinutes * 1000) / 60)) : "",
            scheduleImpactDays: editing.scheduleImpactDays,
            deliverableTitles: editing.deliverableTitles,
            deliverableKind: editing.deliverableKind,
          }
        : { title: prefill?.title ?? "", customerWish: prefill?.customerWish ?? "", agreedScope: scopeByDomain[firstDomain] ?? "", addition: "", serviceId: "", domain: firstDomain, quantityMilli: 1000, unit: "Pauschal", unitPriceCents: 0, extraHours: "", scheduleImpactDays: 0, deliverableTitles: [], deliverableKind: "OTHER" },
    };
  }

  const deciders = order.contacts.filter((c) => c.portalAccess && c.canApproveBudget && !c.contact.archivedAt).map((c) => `${c.contact.firstName} ${c.contact.lastName}`);

  return (
    <div className="max-w-6xl space-y-12">
      <Section
        title="Vereinbarte Leistungen"
        description={
          quote ? (
            <>
              Grundlage: Angebot{" "}
              {perms.finance ? (
                <Link href={`/vertrieb/angebote/${quote.quote.id}`} className="link">
                  {quote.quote.number}
                </Link>
              ) : (
                quote.quote.number
              )}
              , Fassung {quote.versionNo}
              {quote.acceptedAt ? `, angenommen am ${formatDay(toDay(quote.acceptedAt))}${quote.acceptedByName ? ` von ${quote.acceptedByName}` : ""}` : ""}.
            </>
          ) : (
            "Ohne Angebot angelegt."
          )
        }
        actions={
          perms.finance && (
            <p className="text-sm text-ink-mute sm:text-right">
              {originalCents + changeCents > 0 && (
                <>
                  <span className="num text-ink">{formatMoney(originalCents + changeCents)}</span> einmalig
                  {changeCents > 0 && (
                    <>
                      {" "}
                      (davon <span className="num">{formatMoney(changeCents)}</span> aus Nachträgen)
                    </>
                  )}
                </>
              )}
              {originalCents + changeCents > 0 && monthlyCents > 0 && " · "}
              {monthlyCents > 0 && (
                <>
                  <span className="num text-ink">{formatMoney(monthlyCents)}</span> monatlich
                </>
              )}
              <span className="block text-xs">netto, ohne Werbebudget</span>
            </p>
          )
        }
      >
        {services.length === 0 ? (
          <p className="border-y border-line py-6 text-sm text-ink-mute">In diesem Auftrag ist keine Leistung vereinbart.</p>
        ) : (
          <div className="space-y-5">
            {services.map((item) => {
              const row = ledger.get(item.id);
              const status = ORDER_ITEM_STATUS[item.status];
              const monthly = item.billing === "MONTHLY";
              const issues = issuesOf.get(item.id) ?? [];
              const accepted = item.status === "ACCEPTED";
              const origin = item.sourceChangeRequestId ? `Nachtrag ${changeNumber.get(item.sourceChangeRequestId) ?? ""}` : item.sourceQuoteItemId && quote ? `Angebot ${quote.quote.number}, Fassung ${quote.versionNo}` : "Auftragsassistent";
              const total = row?.deliverablesTotal ?? 0;
              const { text, excluded } = splitExclusions(item.description, item.service?.exclusions);
              return (
                <article key={item.id} id={`leistung-${item.id}`} className="scroll-mt-28 overflow-hidden rounded-md border border-line bg-sheet">
                  <header className="flex flex-wrap items-start justify-between gap-x-6 gap-y-2 px-4 pb-3 pt-3.5">
                    <div className="min-w-0">
                      <h3 className="text-md [overflow-wrap:anywhere]">
                        {item.quantityMilli !== 1000 && <span className="num">{formatQuantity(item.quantityMilli)} × </span>}
                        {item.title}
                      </h3>
                      <p className="mt-0.5 text-xs text-ink-mute">
                        {DOMAIN[item.domain]} · {BILLING_MODE[item.billing]}
                        {item.costKind === "THIRD_PARTY" ? " · Fremdkosten" : ""} · aus {item.sourceChangeRequestId ? <a href={`#nachtrag-${item.sourceChangeRequestId}`} className="underline decoration-line-strong underline-offset-2 hover:text-ink">{origin}</a> : origin}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-3">
                      <State tone={status.tone}>{status.label}</State>
                      {mayManage && !monthly && !accepted && (
                        <Dialog trigger="Leistung abnehmen" triggerClassName="btn btn-secondary btn-sm" title={`„${item.title}“ abnehmen`} description="Mit der Abnahme werden die bei Abschluss fälligen Positionen des Zahlungsplans abrechenbar.">
                          <ActionForm action={acceptItemAction} className="space-y-4">
                            <input type="hidden" name="orderItemId" value={item.id} />
                            {issues.length > 0 ? (
                              <div className="notice notice-warn">
                                <p className="font-medium">Noch offen:</p>
                                <ul className="mt-1 list-disc space-y-0.5 pl-5">
                                  {issues.map((issue) => (
                                    <li key={issue}>{issue}</li>
                                  ))}
                                </ul>
                              </div>
                            ) : (
                              <p className="notice notice-ok">Alle Ergebnisse sind freigegeben, nichts ist offen.</p>
                            )}
                            {issues.length > 0 && <CheckField name="force" label="Trotz offener Punkte abnehmen" hint="Die offenen Punkte werden im Verlauf festgehalten." />}
                            <Field label="Abgenommen durch" name="acceptedByName" maxLength={120} placeholder="Name beim Kunden" data-autofocus />
                            <TextArea label="Anmerkung" name="note" rows={2} maxLength={1000} />
                            <DialogActions>
                              <SubmitButton pendingLabel="Nimmt ab …">Leistung abnehmen</SubmitButton>
                            </DialogActions>
                          </ActionForm>
                        </Dialog>
                      )}
                    </div>
                  </header>

                  <dl className={`grid grid-cols-2 gap-px border-y border-line bg-line ${perms.finance ? "sm:grid-cols-3 lg:grid-cols-6" : "sm:grid-cols-3"}`}>
                    <Cell step={1} label="Vereinbart" value={perms.finance ? formatMoney(item.netCents) : `${formatQuantity(item.quantityMilli)} ${item.unit}`} note={perms.finance ? (monthly ? `je Monat · ${formatQuantity(item.quantityMilli)} ${item.unit}` : `${formatQuantity(item.quantityMilli)} ${item.unit}${item.discountBp ? ` · ${item.discountBp / 100} % Nachlass` : ""}`) : monthly ? "je Monat" : null} />
                    <Cell step={2} label="Geliefert" value={monthly ? "laufend" : total ? `${row!.deliverablesPresented} von ${total}` : "–"} note={monthly ? (item.contract ? `Vertrag ${item.contract.number}` : null) : total ? "Ergebnisse vorgelegt" : "keine einzelnen Ergebnisse"} />
                    <Cell
                      step={3}
                      label="Abgenommen"
                      value={monthly ? "–" : accepted ? formatDay(item.endDate) : total ? `${row!.deliverablesApproved} von ${total}` : "offen"}
                      note={monthly ? "endet über den Vertrag" : accepted ? "Leistung abgenommen" : total ? "Ergebnisse freigegeben" : "Leistung nicht abgenommen"}
                      tone={accepted ? "ok" : undefined}
                    />
                    {perms.finance && (
                      <>
                        <Cell step={4} label="Abrechenbar" value={formatMoney(row?.readyCents ?? 0)} note={row && row.plannedCents > 0 ? `${formatMoney(row.plannedCents)} noch nicht fällig` : null} tone={row && row.readyCents > 0 ? "warn" : undefined} />
                        <Cell step={5} label="Berechnet" value={formatMoney(row?.invoicedCents ?? 0)} note={monthly ? "bisher" : null} />
                        <Cell step={6} label="Bezahlt" value={formatMoney(row?.paidCents ?? 0)} note={row && row.invoicedCents - row.paidCents > 0 ? `${formatMoney(row.invoicedCents - row.paidCents)} offen` : null} />
                      </>
                    )}
                  </dl>

                  <div className="grid gap-x-8 gap-y-4 px-4 py-3.5 md:grid-cols-[minmax(0,1fr)_minmax(0,18rem)]">
                    <div className="min-w-0">
                      {text && <p className="max-w-prose whitespace-pre-line text-sm text-ink-soft [overflow-wrap:anywhere]">{text}</p>}
                      {item.deliverables.length > 0 && (
                        <>
                          <p className="label mt-3 first:mt-0">Liefergegenstände</p>
                          <ul className="mt-1 grid gap-x-6 sm:grid-cols-2">
                            {item.deliverables.map((d) => {
                              const ds = DELIVERABLE_STATUS[d.status];
                              return (
                                <li key={d.id} className="flex items-baseline justify-between gap-3 border-b border-line py-1.5 text-sm">
                                  <span className="min-w-0 text-ink [overflow-wrap:anywhere]">{d.title}</span>
                                  <State tone={ds.tone} className="flex-none text-xs">
                                    {ds.label}
                                  </State>
                                </li>
                              );
                            })}
                          </ul>
                        </>
                      )}
                    </div>
                    <dl className="min-w-0 space-y-2.5 text-sm">
                      {!monthly && (
                        <div>
                          <dt className="label">Korrekturrunden</dt>
                          <dd className="mt-0.5 text-ink">
                            {item.includedRevisions > 0 ? (
                              <>
                                <span className="num">{item.includedRevisions}</span> enthalten, <span className={`num ${row && row.revisionsUsed > item.includedRevisions ? "font-medium text-red" : ""}`}>{row?.revisionsUsed ?? 0}</span> verbraucht
                              </>
                            ) : (
                              <span className="text-ink-mute">keine enthalten</span>
                            )}
                          </dd>
                        </div>
                      )}
                      {excluded && (
                        <div>
                          <dt className="label">Nicht enthalten</dt>
                          <dd className="mt-0.5 whitespace-pre-line text-ink-soft [overflow-wrap:anywhere]">{excluded}</dd>
                        </div>
                      )}
                      {monthly && item.contract && (
                        <div>
                          <dt className="label">Laufzeit und Kontingent</dt>
                          <dd className="mt-0.5">
                            <Link href={`/auftraege/${order.id}/betreuung`} className="link">
                              Vertrag {item.contract.number} ansehen
                            </Link>
                          </dd>
                        </div>
                      )}
                      {item.templateVersion && (
                        <div>
                          <dt className="label">Arbeitsablauf</dt>
                          <dd className="mt-0.5 text-ink-soft">
                            Vorlage „{item.templateVersion.template.name}“, Fassung <span className="num">{item.templateVersion.versionNo}</span>
                          </dd>
                        </div>
                      )}
                    </dl>
                  </div>
                </article>
              );
            })}
          </div>
        )}
        {perms.finance && services.length > 0 && (
          <div className="mt-3">
            <Explain summary="So sind die sechs Stände zu lesen">
              Vereinbart ist der Nettowert der Leistung. Geliefert zählt die Ergebnisse, die dem Kunden vorgelegt wurden, abgenommen die freigegebenen – oder das Datum der Abnahme der ganzen Leistung. Abrechenbar ist, was laut Zahlungsplan fällig, aber noch auf keiner ausgestellten Rechnung steht. Bezahlt verteilt eingegangene Zahlungen anteilig auf die Positionen der jeweiligen Rechnung.
            </Explain>
          </div>
        )}
        {cancelled.length > 0 && <p className="mt-3 text-sm text-ink-mute">Entfallen: {cancelled.map((i) => i.title).join(", ")}.</p>}
      </Section>

      {media.length > 0 && (
        <Section title="Werbebudget" description="Kein Honorar der Agentur – erscheint weder im Auftragswert noch im Agenturumsatz.">
          <ul className="border-y border-line">
            {media.map((m) => (
              <li key={m.id} className="grid gap-x-6 gap-y-1 border-b border-line py-2.5 last:border-b-0 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-baseline">
                <div className="min-w-0">
                  <p className="text-ink [overflow-wrap:anywhere]">{m.title}</p>
                  <p className="text-xs text-ink-mute">{m.mediaPayer === "VIA_AGENCY" ? "Wird über die Agentur bezahlt und als durchlaufender Posten weiterberechnet." : "Zahlt der Kunde direkt an die Plattform. Steht auf keiner Rechnung der Agentur."}</p>
                </div>
                {perms.finance ? (
                  <p className="num text-base text-ink">
                    {formatMoney(m.netCents)} <span className="text-sm text-ink-mute">{BILLING_MODE[m.billing]}, geplant</span>
                  </p>
                ) : (
                  <p className="text-sm text-ink-mute">{BILLING_MODE[m.billing]}, geplant</p>
                )}
              </li>
            ))}
          </ul>
        </Section>
      )}

      <Section
        id="nachtraege"
        className="scroll-mt-28"
        title="Nachträge"
        description="Was über den vereinbarten Umfang hinausgeht. Erst mit dokumentierter Bestätigung wird ein Nachtrag Leistung des Auftrags und abrechenbar."
        actions={
          mayManage && !creating ? (
            <Link href={`${base}?nachtrag=neu#nachtrag-neu`} className="btn btn-secondary btn-sm">
              <Icon name="plus" size={12} /> Nachtrag anlegen
            </Link>
          ) : null
        }
      >
        {creating && form && (
          <div id="nachtrag-neu" className="mb-6 scroll-mt-28 rounded-md border border-cobalt-line bg-paper p-4 sm:p-5">
            <h3 className="mb-4 text-md">Neuer Nachtrag</h3>
            <ChangeForm action={createChangeAction} hidden={{ orderId: order.id, ...(form.wish ? { wunsch: form.wish } : {}) }} values={form.values} services={form.options} scopeByDomain={form.scopeByDomain} taxRatePercent={19} cancelHref={`${base}#nachtraege`} submitLabel="Als Entwurf anlegen" sourceLabel={form.sourceLabel} />
          </div>
        )}

        {changes.length === 0 && !creating ? (
          <p className="border-y border-line py-6 text-sm text-ink-mute">
            Zu diesem Auftrag gibt es keinen Nachtrag.{mayManage ? " Wünscht der Kunde mehr als vereinbart, legen Sie hier einen an – oder direkt aus einem Kundenwunsch im Verlauf." : ""}
            {!open && perms.manage ? " Der Auftrag ist beendet; für weitere Wünsche legen Sie einen Folgeauftrag an." : ""}
          </p>
        ) : (
          <div className="space-y-5">
            {active.map((c) => {
              const view = viewOf.get(c.id)!;
              const status = CHANGE_STATUS[c.status];
              const source = sources.get(c.id);
              const problems = c.status === "DRAFT" ? offerProblems(c) : [];
              const shifts = shiftsOf.get(c.id) ?? [];
              const billable = view.billableStatus ? BILLABLE_STATUS[view.billableStatus] : null;
              if (editing?.id === c.id && form) {
                return (
                  <div key={c.id} id={`nachtrag-${c.id}`} className="scroll-mt-28 rounded-md border border-cobalt-line bg-paper p-4 sm:p-5">
                    <h3 className="mb-4 text-md">
                      <span className="num">{c.number}</span> bearbeiten
                    </h3>
                    <ChangeForm action={updateChangeAction} hidden={{ changeId: c.id, version: c.lockVersion }} values={form.values} services={form.options} scopeByDomain={form.scopeByDomain} taxRatePercent={c.taxRateBp / 100} cancelHref={`${base}#nachtrag-${c.id}`} submitLabel="Entwurf speichern" sourceLabel={form.sourceLabel} />
                  </div>
                );
              }
              return (
                <article key={c.id} id={`nachtrag-${c.id}`} className="scroll-mt-28 overflow-hidden rounded-md border border-line bg-sheet target:border-cobalt-line">
                  <header className="flex flex-wrap items-start justify-between gap-x-6 gap-y-2 px-4 pb-3 pt-3.5">
                    <div className="min-w-0">
                      <p className="flex flex-wrap items-center gap-x-3 gap-y-1">
                        <span className="label num">{c.number}</span>
                        <State tone={status.tone}>{status.label}</State>
                      </p>
                      <h3 className="mt-1 text-md [overflow-wrap:anywhere]">{c.title}</h3>
                      {source && (
                        <p className="mt-0.5 text-xs text-ink-mute">
                          Aus:{" "}
                          {source.href ? (
                            <Link href={source.href} className="underline decoration-line-strong underline-offset-2 hover:text-ink">
                              {source.label}
                            </Link>
                          ) : (
                            source.label
                          )}
                        </p>
                      )}
                    </div>
                    {perms.finance && (
                      <p className="num text-right">
                        <span className="text-lg font-semibold text-ink">{formatMoney(view.netCents)}</span> <span className="text-sm text-ink-mute">netto</span>
                        <span className="block text-xs text-ink-mute">
                          {formatQuantity(c.quantityMilli)} {c.unit} × {formatMoney(c.unitPriceCents)} · {formatMoney(view.grossCents)} brutto
                        </span>
                      </p>
                    )}
                  </header>

                  {c.customerWish && (
                    <p className="border-t border-line px-4 py-2.5 text-sm text-ink-soft [overflow-wrap:anywhere]">
                      <span className="label mr-2">Wunsch des Kunden</span>
                      {c.customerWish}
                    </p>
                  )}
                  <div className="grid gap-px border-y border-line bg-line md:grid-cols-2">
                    <div className="min-w-0 bg-sheet px-4 py-3">
                      <p className="label">Bisher vereinbart</p>
                      <p className="mt-1 whitespace-pre-line text-sm text-ink-soft [overflow-wrap:anywhere]">{c.agreedScope || "–"}</p>
                    </div>
                    <div className="min-w-0 bg-sheet px-4 py-3">
                      <p className="label">Gewünschte Ergänzung</p>
                      <p className="mt-1 whitespace-pre-line text-sm text-ink [overflow-wrap:anywhere]">{c.addition || <span className="text-ink-mute">Noch nicht beschrieben.</span>}</p>
                      {c.deliverableTitles.length > 0 && <p className="mt-1.5 text-xs text-ink-mute">Zusätzlich geliefert: {c.deliverableTitles.join(", ")}</p>}
                    </div>
                  </div>
                  <dl className="grid gap-x-8 gap-y-3 px-4 py-3 text-sm sm:grid-cols-2">
                    <div className="min-w-0">
                      <dt className="label">Mehraufwand</dt>
                      <dd className="num mt-0.5 text-ink">{formatDuration(c.extraMinutes)}</dd>
                    </div>
                    <div className="min-w-0">
                      <dt className="label">Terminauswirkung</dt>
                      <dd className="mt-0.5 text-ink">{c.status === "CONFIRMED" ? c.scheduleImpactDays > 0 ? <span className="num">+ {plural(c.scheduleImpactDays, "Werktag", "Werktage")}</span> : "Der Zieltermin hielt." : <Shifts shifts={shifts} days={c.scheduleImpactDays} />}</dd>
                    </div>
                  </dl>

                  <footer className="border-t border-line bg-paper px-4 py-3">
                    {c.status === "DRAFT" && (
                      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
                        <p className="min-w-0 text-sm text-ink-mute">{problems.length ? <span className="text-amber">Vor dem Anbieten: {problems.join(" ")}</span> : "Entwurf – der Kunde sieht ihn noch nicht."}</p>
                        {mayManage && (
                          <div className="flex flex-wrap items-center gap-2">
                            <ActionButton action={withdrawChangeAction} fields={{ changeId: c.id }} className="btn btn-quiet btn-sm" confirm={`Entwurf ${c.number} verwerfen?`}>
                              Entwurf verwerfen
                            </ActionButton>
                            <Link href={`${base}?nachtrag=${c.id}#nachtrag-${c.id}`} className="btn btn-secondary btn-sm">
                              <Icon name="edit" size={12} /> Bearbeiten
                            </Link>
                            <ActionButton action={offerChangeAction} fields={{ changeId: c.id }} className="btn btn-primary btn-sm" disabled={problems.length > 0} confirm={deciders.length ? `Nachtrag ${c.number} anbieten? ${deciders.join(", ")} ${deciders.length === 1 ? "erhält" : "erhalten"} eine E-Mail und ${deciders.length === 1 ? "kann" : "können"} im Kundenportal bestätigen.` : `Nachtrag ${c.number} anbieten? Beim Kunden darf niemand im Portal über das Budget entscheiden – die Bestätigung dokumentieren Sie dann von Hand.`}>
                              <Icon name="send" size={12} /> Nachtrag anbieten
                            </ActionButton>
                          </div>
                        )}
                      </div>
                    )}
                    {c.status === "OFFERED" && (
                      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
                        <p className="min-w-0 text-sm text-ink-soft">
                          Angeboten am <span className="num">{formatDay(c.offeredAt ? toDay(c.offeredAt) : null)}</span>. Noch nicht Teil des Auftrags – weder Leistung noch abrechenbar.
                          <span className="block text-xs text-ink-mute">
                            {deciders.length ? `Im Portal entscheiden kann: ${deciders.join(", ")}.` : (
                              <>
                                Beim Kunden darf niemand im Portal über das Budget entscheiden.{" "}
                                <Link href={`/auftraege/${order.id}/team`} className="underline decoration-line-strong underline-offset-2 hover:text-ink">
                                  Befugnis vergeben
                                </Link>
                              </>
                            )}
                          </span>
                        </p>
                        {mayManage && (
                          <div className="flex flex-wrap items-center gap-2">
                            <ActionButton action={withdrawChangeAction} fields={{ changeId: c.id }} className="btn btn-quiet btn-sm" confirm={`Nachtrag ${c.number} zurückziehen? Der Kunde kann ihn danach nicht mehr bestätigen.`}>
                              Zurückziehen
                            </ActionButton>
                            <Dialog trigger="Ablehnung dokumentieren" triggerClassName="btn btn-secondary btn-sm" title={`Ablehnung zu ${c.number}`} description="Wenn der Kunde außerhalb des Portals abgelehnt hat.">
                              <ActionForm action={declineChangeAction} className="space-y-4">
                                <input type="hidden" name="changeId" value={c.id} />
                                <TextArea label="Grund der Ablehnung" name="reason" required rows={3} maxLength={1000} data-autofocus />
                                <DialogActions>
                                  <SubmitButton pendingLabel="Speichert …">Ablehnung dokumentieren</SubmitButton>
                                </DialogActions>
                              </ActionForm>
                            </Dialog>
                            <Dialog trigger="Bestätigung dokumentieren" triggerClassName="btn btn-primary btn-sm" title={`Bestätigung zu ${c.number}`} description={`Wenn der Kunde außerhalb des Portals bestätigt hat. Danach wird der Nachtrag${perms.finance ? ` über ${formatMoney(view.netCents)} netto` : ""} Teil des Auftrags und abrechenbar.`}>
                              <ActionForm action={confirmChangeAction} className="grid gap-4 sm:grid-cols-2">
                                <input type="hidden" name="changeId" value={c.id} />
                                <input type="hidden" name="version" value={c.lockVersion} />
                                <Field label="Bestätigt von" name="confirmedByName" required maxLength={120} defaultValue={deciders[0] ?? ""} hint="Name der Person beim Kunden" data-autofocus />
                                <SelectField label="Wie" name="method" defaultValue="E-Mail" required>
                                  <option value="E-Mail">per E-Mail</option>
                                  <option value="Telefon">am Telefon</option>
                                  <option value="Vor Ort">vor Ort</option>
                                  <option value="Schriftlich">schriftlich</option>
                                </SelectField>
                                <TextArea label="Wann und mit welchen Worten" name="note" required rows={3} maxLength={1000} className="sm:col-span-2" placeholder="z. B. E-Mail vom 04.12., 10:12 Uhr: „Bitte so umsetzen.“" />
                                <div className="sm:col-span-2">
                                  <DialogActions>
                                    <SubmitButton pendingLabel="Speichert …">Bestätigung dokumentieren</SubmitButton>
                                  </DialogActions>
                                </div>
                              </ActionForm>
                            </Dialog>
                          </div>
                        )}
                      </div>
                    )}
                    {c.status === "CONFIRMED" && (
                      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
                        <p className="min-w-0 text-sm text-ink-soft [overflow-wrap:anywhere]">
                          Bestätigt am <span className="num">{formatDay(c.confirmedAt ? toDay(c.confirmedAt) : null)}</span> von {c.confirmedByName ?? "–"} ({c.confirmationMethod ?? "–"}).
                          {c.confirmationNote && <span className="block text-xs text-ink-mute">{c.confirmationNote}</span>}
                          <span className="mt-0.5 block text-xs text-ink-mute">
                            {view.orderItemId ? (
                              <>
                                Im Auftrag als{" "}
                                <a href={`#leistung-${view.orderItemId}`} className="underline decoration-line-strong underline-offset-2 hover:text-ink">
                                  eigene Leistung
                                </a>
                                {perms.finance && billable ? ` · ${view.invoiceNumber ? `berechnet mit ${view.invoiceNumber}` : billable.label}` : ""}
                              </>
                            ) : (
                              <span className="text-amber">Noch nicht in den Auftrag übernommen.</span>
                            )}
                          </span>
                        </p>
                        {mayManage && !view.orderItemId && (
                          <ActionButton action={applyChangeAction} fields={{ changeId: c.id }} className="btn btn-primary btn-sm">
                            In den Auftrag übernehmen
                          </ActionButton>
                        )}
                      </div>
                    )}
                  </footer>
                </article>
              );
            })}

            {closed.length > 0 && (
              <ul className="border-y border-line">
                {closed.map((c) => {
                  const status = CHANGE_STATUS[c.status];
                  const view = viewOf.get(c.id)!;
                  return (
                    <li key={c.id} id={`nachtrag-${c.id}`} className="scroll-mt-28 border-b border-line last:border-b-0">
                      <details className="group">
                        <summary className="grid cursor-pointer list-none grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-4 gap-y-1 py-2.5 sm:grid-cols-[6.5rem_minmax(0,1fr)_auto_auto] [&::-webkit-details-marker]:hidden">
                          <span className="label num hidden sm:block">{c.number}</span>
                          <span className="min-w-0 text-ink-soft [overflow-wrap:anywhere]">
                            <Icon name="chevron-right" size={11} className="mr-1.5 inline transition-transform group-open:rotate-90" />
                            {c.title}
                          </span>
                          {perms.finance && <span className="num hidden text-sm text-ink-mute sm:block">{formatMoney(view.netCents)}</span>}
                          <State tone={status.tone}>{status.label}</State>
                        </summary>
                        <div className="space-y-1.5 pb-3 pl-5 text-sm text-ink-soft sm:pl-[7.5rem]">
                          {c.status === "DECLINED" && (
                            <p>
                              Abgelehnt am <span className="num">{formatDay(c.declinedAt ? toDay(c.declinedAt) : null)}</span>
                              {c.declineReason ? `: ${c.declineReason}` : "."}
                            </p>
                          )}
                          {c.addition && <p className="whitespace-pre-line [overflow-wrap:anywhere]">{c.addition}</p>}
                          {c.customerWish && <p className="text-ink-mute [overflow-wrap:anywhere]">Wunsch des Kunden: {c.customerWish}</p>}
                        </div>
                      </details>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}
      </Section>
    </div>
  );
}
