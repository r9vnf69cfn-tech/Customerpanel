import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { ActionForm, Field, SelectField, SubmitButton } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { Explain, PageHeader, Section, State } from "@/components/ui/page";
import { companyScope } from "@/lib/access";
import { formatDay, isoDay, parseDay, today } from "@/lib/dates";
import { db } from "@/lib/db";
import { plural } from "@/lib/format";
import { BILLING_MODE, DOMAIN, ORDER_KIND } from "@/lib/labels";
import { formatDuration, formatMoney, formatMoneyPlain, formatPercent, formatQuantity, parseMoney, parseQuantity } from "@/lib/money";
import { param, paramOf, type RawParams } from "@/lib/params";
import { ActionError, can, requirePermission } from "@/lib/session";
import { PAYMENT_PLAN_CHOICES, paymentPlanFromChoice, previewManualOrder, type ManualOrderItem } from "@/server/order-admin";
import type { OrderPlan } from "@/server/orders";
import { resolvePrice } from "@/server/pricing";
import { parsePaymentPlan } from "@/server/template-types";
import { createOrderAction } from "./actions";
import { PlanForm } from "./plan-form";

export const metadata: Metadata = { title: "Neuer Auftrag" };

// Auftragsassistent für Aufträge ohne Angebot. Links die Auswahl (ihr Zustand liegt in der
// Adresse), rechts die Vorschau dessen, was in der Akte entsteht. Gespeichert wird erst mit
// „Auftrag anlegen“ – über dieselbe Fachfunktion, die auch die Vorschau berechnet.

const PRICE_SOURCE: Record<string, string> = { CUSTOMER: "Kundenpreis", TIER: "Staffelpreis", LIST: "Listenpreis" };
const NO_LEAD = "-";

function list(params: RawParams, key: string): string[] {
  const value = params[key];
  return (Array.isArray(value) ? value : value ? [value] : []).map((v) => v.trim()).filter(Boolean);
}

export default async function NewOrderPage({ searchParams }: { searchParams: Promise<RawParams> }) {
  const user = await requirePermission("orders.manage");
  const params = await searchParams;
  const mayPrice = can(user, "finance.view");
  const todayDay = today();
  const start = parseDay(param(params, "start")) ?? todayDay;
  const companyParam = param(params, "kunde");
  const choice = paramOf(params, "zp", PAYMENT_PLAN_CHOICES, "vorgabe");
  const depositRaw = Number(param(params, "anz") ?? "30");
  const deposit = Number.isInteger(depositRaw) && depositRaw >= 1 && depositRaw <= 99 ? depositRaw : 30;

  const [companies, company, staff, services, packages] = await Promise.all([
    db.company.findMany({ where: { ...companyScope(user), archivedAt: null, status: { not: "ARCHIVED" } }, orderBy: { name: "asc" }, take: 1000, select: { id: true, name: true, status: true } }),
    companyParam
      ? db.company.findFirst({
          where: { id: companyParam, archivedAt: null, ...companyScope(user) },
          select: { id: true, name: true, contacts: { where: { archivedAt: null }, orderBy: [{ isPrimary: "desc" }, { lastName: "asc" }], select: { id: true, firstName: true, lastName: true, position: true, isPrimary: true, user: { select: { id: true } } } } },
        })
      : null,
    db.user.findMany({ where: { active: true, role: { in: ["OWNER", "PROJECT_LEAD", "STAFF"] } }, orderBy: { name: "asc" }, select: { id: true, name: true, title: true } }),
    db.service.findMany({
      where: { archivedAt: null },
      orderBy: [{ domain: "asc" }, { sortOrder: "asc" }, { name: "asc" }],
      select: { id: true, name: true, domain: true, unit: true, billing: true, costKind: true, mediaPayer: true, defaultQuantityMilli: true, minQuantityMilli: true, defaultPaymentPlan: true, templateId: true },
    }),
    db.package.findMany({ where: { archivedAt: null }, orderBy: [{ sortOrder: "asc" }, { name: "asc" }], select: { id: true, name: true, description: true, items: { orderBy: { sortOrder: "asc" }, select: { serviceId: true, quantityMilli: true, isOptional: true, discountBp: true } } } }),
  ]);

  // Ein Paket wird in einzelne Leistungen aufgelöst; danach ist es eine gewöhnliche Auswahl.
  const packageParam = param(params, "paket");
  if (packageParam) {
    const pkg = packages.find((p) => p.id === packageParam);
    const qs = new URLSearchParams();
    for (const key of ["kunde", "start", "lead", "zp", "anz"]) {
      const value = param(params, key);
      if (value) qs.set(key, value);
    }
    const chosen = new Set(list(params, "l"));
    for (const id of chosen) {
      qs.append("l", id);
      for (const prefix of ["m_", "p_", "r_"]) {
        const value = param(params, `${prefix}${id}`);
        if (value) qs.set(`${prefix}${id}`, value);
      }
    }
    for (const item of pkg?.items ?? []) {
      if (item.isOptional || chosen.has(item.serviceId) || !services.some((s) => s.id === item.serviceId)) continue;
      qs.append("l", item.serviceId);
      qs.set(`m_${item.serviceId}`, formatQuantity(item.quantityMilli));
      if (item.discountBp > 0) qs.set(`r_${item.serviceId}`, String(item.discountBp));
    }
    redirect(`/auftraege/neu?${qs.toString()}`);
  }

  const leadParam = param(params, "lead");
  const leadUserId = leadParam === NO_LEAD ? null : staff.some((s) => s.id === leadParam) ? (leadParam as string) : staff.some((s) => s.id === user.id) ? user.id : null;
  const staffName = new Map(staff.map((s) => [s.id, s.name]));

  const chosenIds = new Set(list(params, "l"));
  const rows = services.map((service) => {
    const selected = chosenIds.has(service.id);
    const quantityText = selected ? (param(params, `m_${service.id}`) ?? formatQuantity(service.defaultQuantityMilli)) : "";
    const parsedQuantity = selected ? parseQuantity(quantityText) : service.defaultQuantityMilli;
    const priceText = selected && mayPrice ? (param(params, `p_${service.id}`) ?? "") : "";
    const override = priceText ? parseMoney(priceText) : null;
    const discountRaw = selected ? Number(param(params, `r_${service.id}`) ?? 0) : 0;
    const discountBp = Number.isInteger(discountRaw) && discountRaw > 0 && discountRaw <= 10000 ? discountRaw : 0;
    const quantityError = selected && (parsedQuantity === null || parsedQuantity <= 0) ? "Bitte eine Menge über 0 angeben." : null;
    const priceError = priceText && (override === null || override < 0) ? "Bitte einen Betrag angeben, z. B. 480,00." : null;
    return { service, selected, quantityText, quantityMilli: parsedQuantity && parsedQuantity > 0 ? parsedQuantity : service.defaultQuantityMilli, priceText, override: priceError ? null : override, discountBp, quantityError, priceError };
  });
  const prices = await Promise.all(rows.map((r) => resolvePrice(db, { serviceId: r.service.id, companyId: company?.id ?? null, date: start, quantityMilli: r.quantityMilli })));
  const priced = rows.map((r, index) => ({ ...r, price: prices[index] }));
  const selectedRows = priced.filter((r) => r.selected);
  const inputError = selectedRows.some((r) => r.quantityError || r.priceError);

  const items: ManualOrderItem[] = selectedRows.map((r) => ({ serviceId: r.service.id, quantityMilli: r.quantityMilli, unitPriceCents: r.override, discountBp: r.discountBp || null }));
  let plan: OrderPlan | null = null;
  let planError: string | null = null;
  if (company && items.length > 0 && !inputError) {
    try {
      plan = await previewManualOrder(db, { companyId: company.id, title: "Vorschau", startDate: start, leadUserId, items, paymentPlan: paymentPlanFromChoice(choice, deposit) });
    } catch (error) {
      if (!(error instanceof ActionError)) throw error;
      planError = error.message;
    }
  }

  const feeRows = selectedRows.filter((r) => r.service.costKind !== "MEDIA_BUDGET");
  const titleSuggestion = feeRows.length === 0 ? "" : feeRows.length <= 2 ? feeRows.map((r) => r.service.name).join(" und ") : `${feeRows[0].service.name} und weitere Leistungen`;
  const defaultPlan = parsePaymentPlan(selectedRows.find((r) => r.service.billing === "ONE_TIME" && r.service.costKind !== "MEDIA_BUDGET")?.service.defaultPaymentPlan);
  const hasOneTime = selectedRows.some((r) => r.service.billing === "ONE_TIME" && r.service.costKind !== "MEDIA_BUDGET");
  const domains = [...new Set(priced.map((r) => r.service.domain))];
  const milestoneTitle = new Map((plan?.items ?? []).flatMap((i) => i.milestones.map((m) => [m.key, m.title] as const)));
  const itemTitle = new Map((plan?.items ?? []).map((i) => [i.ref, i.title] as const));
  const planFees = (plan?.items ?? []).filter((i) => i.costKind !== "MEDIA_BUDGET");
  const oneTimeNet = planFees.filter((i) => i.billing === "ONE_TIME").reduce((sum, i) => sum + i.netCents, 0);
  const monthlyNet = planFees.filter((i) => i.billing === "MONTHLY").reduce((sum, i) => sum + i.netCents, 0);
  const taskCount = planFees.reduce((sum, i) => sum + i.tasks.length, 0);
  const sharedQuestions = (plan?.briefing.sections ?? []).flatMap((s) => s.questions.filter((q) => q.sources.length > 1));
  const prefilledCount = Object.keys(plan?.briefing.prefilled ?? {}).length;
  const primaryContact = company?.contacts.find((c) => c.isPrimary) ?? company?.contacts[0];

  return (
    <div className="mx-auto max-w-[90rem]">
      <p className="mb-3">
        <Link href="/auftraege" className="inline-flex items-center gap-1.5 text-sm text-ink-mute hover:text-ink">
          <Icon name="arrow-left" size={13} /> Aufträge
        </Link>
      </p>
      <PageHeader title="Neuer Auftrag" description="Für Aufträge ohne Angebot. Die Vorschau zeigt, was in der Akte entsteht, bevor etwas gespeichert wird. Aus einem angenommenen Angebot entsteht der Auftrag von selbst." />

      <div className="grid gap-x-12 gap-y-12 xl:grid-cols-[minmax(0,27rem)_minmax(0,1fr)]">
        <PlanForm className="min-w-0">
          <div className="space-y-10">
            <Section title="1 · Kunde und Start">
              <div className="space-y-4">
                <SelectField label="Kunde" name="kunde" id="kunde" defaultValue={company?.id ?? ""} data-auto required>
                  <option value="">Bitte wählen</option>
                  {companies.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                      {c.status === "PROSPECT" ? " (Interessent)" : ""}
                    </option>
                  ))}
                </SelectField>
                {companyParam && !company && <p className="notice notice-bad">Dieser Kunde ist nicht vorhanden oder für Sie nicht freigeschaltet.</p>}
                <div className="grid gap-4 sm:grid-cols-2">
                  <Field label="Start" name="start" id="start" type="date" defaultValue={isoDay(start)} data-auto required hint="Stichtag für Preise und Termine." />
                  <SelectField label="Verantwortlich" name="lead" id="lead" defaultValue={leadUserId ?? NO_LEAD} data-auto>
                    <option value={NO_LEAD}>Noch nicht festgelegt</option>
                    {staff.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </SelectField>
                </div>
              </div>
            </Section>

            <Section title="2 · Leistungen" description={`Aus dem Katalog, mit Menge und Preis am ${formatDay(start)}. Einmalige Projekte und monatliche Betreuung lassen sich in einem Auftrag verbinden.`}>
              {packages.length > 0 && (
                <div className="mb-5">
                  <label htmlFor="paket" className="label mb-1 block">
                    Paket übernehmen
                  </label>
                  <select key={[...chosenIds].sort().join(",")} id="paket" name="paket" defaultValue="" data-auto className="input">
                    <option value="">Kein Paket – Leistungen einzeln wählen</option>
                    {packages.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name} ({plural(p.items.filter((i) => !i.isOptional).length, "Leistung", "Leistungen")})
                      </option>
                    ))}
                  </select>
                  <p className="mt-1 text-xs text-ink-mute">Die Leistungen des Pakets werden angekreuzt; Sie können danach einzelne abwählen oder ergänzen.</p>
                </div>
              )}
              {services.length === 0 ? (
                <p className="border-y border-line py-6 text-sm text-ink-mute">
                  Der Leistungskatalog ist leer.{" "}
                  <Link href="/einstellungen/leistungen" className="link">
                    Leistungen anlegen
                  </Link>
                </p>
              ) : (
                <div className="space-y-6">
                  {domains.map((domain) => (
                    <fieldset key={domain}>
                      <legend className="label mb-1">{DOMAIN[domain] ?? domain}</legend>
                      <ul className="border-y border-line">
                        {priced
                          .filter((r) => r.service.domain === domain)
                          .map((r) => {
                            const s = r.service;
                            const budget = s.costKind === "MEDIA_BUDGET";
                            const unit = r.override ?? r.price.unitPriceCents;
                            return (
                              <li key={s.id} className="border-b border-line py-2.5 last:border-b-0">
                                <div className="flex items-start gap-2.5">
                                  <input key={`${s.id}:${r.selected}`} id={`l-${s.id}`} type="checkbox" name="l" value={s.id} defaultChecked={r.selected} data-auto className="check mt-[3px]" />
                                  <label htmlFor={`l-${s.id}`} className="min-w-0 flex-1">
                                    <span className="block text-base text-ink [overflow-wrap:anywhere]">
                                      {s.name}
                                    </span>
                                    <span className="block text-xs text-ink-mute">
                                      {budget ? "Werbebudget – kein Honorar der Agentur" : BILLING_MODE[s.billing]}
                                      {mayPrice && !budget && (r.price.unitPriceCents !== null ? ` · ${formatMoney(r.price.unitPriceCents)} je ${s.unit} (${PRICE_SOURCE[r.price.source] ?? "Preis"})` : ` · am ${formatDay(start)} gilt kein Preis`)}
                                      {!budget && !s.templateId ? " · ohne Vorlage" : ""}
                                    </span>
                                  </label>
                                </div>
                                {r.selected && (
                                  <div className="ml-[1.875rem] mt-2 grid grid-cols-2 gap-x-3 gap-y-1 sm:grid-cols-[7rem_9rem_minmax(0,1fr)] sm:items-end">
                                    <div>
                                      <label htmlFor={`m-${s.id}`} className="label mb-1 block">
                                        Menge ({s.unit})
                                      </label>
                                      <input id={`m-${s.id}`} name={`m_${s.id}`} defaultValue={r.quantityText} inputMode="decimal" data-auto className="input input-sm num" aria-invalid={!!r.quantityError} aria-describedby={r.quantityError ? `m-${s.id}-err` : undefined} />
                                    </div>
                                    {mayPrice && (
                                      <div>
                                        <label htmlFor={`p-${s.id}`} className="label mb-1 block">
                                          {budget ? "Budget je Monat" : "Abweichender Preis"}
                                        </label>
                                        <input id={`p-${s.id}`} name={`p_${s.id}`} defaultValue={r.priceText} inputMode="decimal" placeholder={formatMoneyPlain(r.price.unitPriceCents, "0,00")} data-auto className="input input-sm num" aria-invalid={!!r.priceError} aria-describedby={r.priceError ? `p-${s.id}-err` : undefined} />
                                      </div>
                                    )}
                                    {mayPrice && (
                                      <p className="col-span-2 text-sm text-ink-soft sm:col-span-1 sm:pb-1.5 sm:text-right">
                                        {unit !== null ? (
                                          <>
                                            <span className="num">{formatMoney(Math.round((r.quantityMilli * unit * (10000 - r.discountBp)) / 10_000_000))}</span>
                                            {s.billing === "MONTHLY" ? " monatlich" : ""}
                                            {r.discountBp > 0 ? ` · ${formatPercent(r.discountBp)} Paketrabatt` : ""}
                                          </>
                                        ) : (
                                          "Preis fehlt"
                                        )}
                                      </p>
                                    )}
                                    {r.discountBp > 0 && <input type="hidden" name={`r_${s.id}`} value={r.discountBp} />}
                                    {r.quantityError && (
                                      <p id={`m-${s.id}-err`} className="col-span-full text-xs text-red">
                                        {r.quantityError}
                                      </p>
                                    )}
                                    {r.priceError && (
                                      <p id={`p-${s.id}-err`} className="col-span-full text-xs text-red">
                                        {r.priceError}
                                      </p>
                                    )}
                                    {s.minQuantityMilli ? <p className="col-span-full text-xs text-ink-mute">Mindestmenge {formatQuantity(s.minQuantityMilli)} {s.unit}.</p> : null}
                                  </div>
                                )}
                              </li>
                            );
                          })}
                      </ul>
                    </fieldset>
                  ))}
                </div>
              )}
            </Section>

            <Section title="3 · Zahlungsplan" description="Gilt für die einmaligen Leistungen. Betreuung wird monatlich über den Vertrag abgerechnet.">
              <fieldset className="space-y-2.5" disabled={!hasOneTime && selectedRows.length > 0}>
                <legend className="sr-only">Zahlungsplan</legend>
                {(
                  [
                    ["vorgabe", "Vorgabe der Leistung", defaultPlan.length ? defaultPlan.map((p) => p.label).join(", ") : "Eine Rechnung bei Abschluss"],
                    ["anzahlung", "Anzahlung bei Auftragsstart, Rest bei Abschluss", null],
                    ["abschluss", "Eine Rechnung bei Abschluss", null],
                  ] as const
                ).map(([value, label, note]) => (
                  <div key={value} className="flex items-start gap-2.5">
                    <input key={`${value}:${choice === value}`} id={`zp-${value}`} type="radio" name="zp" value={value} defaultChecked={choice === value} data-auto className="mt-1 accent-cobalt" />
                    <label htmlFor={`zp-${value}`} className="min-w-0 text-base text-ink">
                      {label}
                      {note && <span className="block text-xs text-ink-mute">{note}</span>}
                    </label>
                  </div>
                ))}
                {choice === "anzahlung" && (
                  <div className="ml-[1.625rem] w-32">
                    <label htmlFor="anz" className="label mb-1 block">
                      Anzahlung in %
                    </label>
                    <input id="anz" name="anz" type="number" min={1} max={99} step={1} defaultValue={deposit} data-auto className="input input-sm num" />
                  </div>
                )}
              </fieldset>
              {!hasOneTime && selectedRows.length > 0 && <p className="mt-2 text-xs text-ink-mute">Die Auswahl enthält keine einmalige Leistung – ein Zahlungsplan ist nicht nötig.</p>}
            </Section>
          </div>
        </PlanForm>

        <div id="vorschau" className="min-w-0 xl:border-l xl:border-line xl:pl-10">
          <Section title="Vorschau der Akte" description={plan ? "Noch ist nichts gespeichert. So entsteht der Auftrag aus den heute veröffentlichten Vorlagen." : undefined}>
            {!company ? (
              <p className="border-y border-line py-8 text-base text-ink-mute">Wählen Sie zuerst den Kunden. Preise, vorhandene Zugänge und bekannte Angaben hängen von ihm ab.</p>
            ) : selectedRows.length === 0 ? (
              <p className="border-y border-line py-8 text-base text-ink-mute">Wählen Sie mindestens eine Leistung oder ein Paket. Die Vorschau zeigt dann Aufgaben, Meilensteine, Briefing, Material, Zugänge und Zahlungsmeilensteine.</p>
            ) : inputError ? (
              <p className="notice notice-bad">Bitte korrigieren Sie die markierten Mengen und Preise.</p>
            ) : planError ? (
              <p className="notice notice-bad">{planError}</p>
            ) : plan ? (
              <div className="space-y-10">
                <div>
                  <p className="label">
                    {ORDER_KIND[plan.kind] ?? plan.kind} · {company.name}
                  </p>
                  <p className="statement mt-1 text-xl [overflow-wrap:anywhere]">{plan.promisedOutcome || titleSuggestion}</p>
                  <dl className="mt-3 flex flex-wrap gap-x-8 gap-y-2 text-sm">
                    <div>
                      <dt className="label">Start</dt>
                      <dd className="num mt-0.5 text-ink">{formatDay(start)}</dd>
                    </div>
                    <div>
                      <dt className="label">Zieltermin</dt>
                      <dd className="num mt-0.5 text-ink">{formatDay(plan.targetDate)}</dd>
                    </div>
                    <div>
                      <dt className="label">Verantwortlich</dt>
                      <dd className="mt-0.5 text-ink">{leadUserId ? staffName.get(leadUserId) : "noch offen"}</dd>
                    </div>
                    {mayPrice && oneTimeNet > 0 && (
                      <div>
                        <dt className="label">Einmalig netto</dt>
                        <dd className="num mt-0.5 text-ink">{formatMoney(oneTimeNet)}</dd>
                      </div>
                    )}
                    {mayPrice && monthlyNet > 0 && (
                      <div>
                        <dt className="label">Monatlich netto</dt>
                        <dd className="num mt-0.5 text-ink">{formatMoney(monthlyNet)}</dd>
                      </div>
                    )}
                  </dl>
                  {plan.warnings.length > 0 && (
                    <ul className="notice notice-warn mt-4 space-y-1">
                      {plan.warnings.map((w) => (
                        <li key={w}>{w}</li>
                      ))}
                    </ul>
                  )}
                </div>

                <div>
                  <h3 className="label mb-1">
                    Leistungen, Meilensteine und {plural(taskCount, "Aufgabe", "Aufgaben")}
                  </h3>
                  <ul className="border-y border-line">
                    {planFees.map((item) => (
                      <li key={item.ref} className="border-b border-line py-3 last:border-b-0">
                        <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
                          <p className="min-w-0 text-base font-medium text-ink [overflow-wrap:anywhere]">
                            {item.title}
                            <span className="font-normal text-ink-mute">
                              {" "}
                              · {formatQuantity(item.quantityMilli)} {item.unit} · {BILLING_MODE[item.billing]}
                            </span>
                          </p>
                          {mayPrice && (
                            <p className="num text-base text-ink">
                              {formatMoney(item.netCents)}
                              {item.billing === "MONTHLY" ? " mtl." : ""}
                            </p>
                          )}
                        </div>
                        <p className="mt-0.5 text-xs text-ink-mute">
                          {item.templateName ? `Vorlage „${item.templateName}“, Fassung ${item.templateVersionNo} – die Akte merkt sich diese Fassung.` : "Ohne Vorlage: Für diese Leistung entstehen keine Aufgaben und Meilensteine."}
                          {item.includedRevisions > 0 ? ` ${plural(item.includedRevisions, "Korrekturrunde", "Korrekturrunden")} enthalten.` : ""}
                        </p>
                        {item.deliverables2.length > 0 && (
                          <p className="mt-2 text-sm text-ink-soft [overflow-wrap:anywhere]">
                            <span className="text-ink-mute">{plural(item.deliverables2.length, "Ergebnis", "Ergebnisse")}:</span> {item.deliverables2.map((d) => d.title).join(" · ")}
                          </p>
                        )}
                        {item.milestones.length > 0 && (
                          <ol className="mt-2 grid gap-x-6 gap-y-0.5 text-sm sm:grid-cols-2">
                            {item.milestones.map((m) => (
                              <li key={m.key} className="flex justify-between gap-3">
                                <span className="min-w-0 text-ink-soft [overflow-wrap:anywhere]">{m.title}</span>
                                <span className="num text-ink-mute">{formatDay(m.date)}</span>
                              </li>
                            ))}
                          </ol>
                        )}
                        {item.tasks.length > 0 && (
                          <div className="mt-2">
                            <Explain summary={`${plural(item.tasks.length, "Aufgabe", "Aufgaben")} ansehen`}>
                              <ul className="mt-2 space-y-1">
                                {item.tasks.map((t) => (
                                  <li key={t.key} className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 text-ink-soft">
                                    <span className="[overflow-wrap:anywhere]">
                                      {t.title}
                                      <span className="text-ink-mute">
                                        {" "}
                                        · {t.assigneeId ? (staffName.get(t.assigneeId) ?? "zugewiesen") : "noch niemand"}
                                        {t.estimateMinutes ? ` · ${formatDuration(t.estimateMinutes)}` : ""}
                                      </span>
                                    </span>
                                    <span className="num text-ink-mute">{formatDay(t.dueDate)}</span>
                                  </li>
                                ))}
                              </ul>
                            </Explain>
                          </div>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>

                {plan.mediaBudgets.length > 0 && (
                  <div>
                    <h3 className="label mb-1">Werbebudget</h3>
                    <ul className="border-y border-line text-sm">
                      {plan.mediaBudgets.map((m) => (
                        <li key={m.itemRef} className="flex flex-wrap justify-between gap-x-6 gap-y-0.5 border-b border-line py-2.5 last:border-b-0">
                          <span className="min-w-0 text-ink-soft [overflow-wrap:anywhere]">
                            {itemTitle.get(m.itemRef) ?? "Werbebudget"} – {m.payer === "VIA_AGENCY" ? "läuft über die Agentur und wird getrennt ausgewiesen" : "zahlt der Kunde direkt an die Plattform"}. Kein Honorar der Agentur.
                          </span>
                          {mayPrice && <span className="num text-ink">{formatMoney(m.monthlyCents)} mtl.</span>}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                <div className="grid gap-x-10 gap-y-10 lg:grid-cols-2">
                  <div className="min-w-0">
                    <h3 className="label mb-1">Briefing</h3>
                    {plan.briefing.questionCount === 0 ? (
                      <p className="border-y border-line py-3 text-sm text-ink-mute">Für diese Leistungen ist kein Briefing vorgesehen.</p>
                    ) : (
                      <>
                        <p className="border-t border-line pt-2.5 text-sm text-ink-soft">
                          {plural(plan.briefing.questionCount, "Frage", "Fragen")} in einem Briefing.
                          {plan.briefing.sharedCount > 0 ? ` ${plural(plan.briefing.sharedCount, "Frage brauchen", "Fragen brauchen")} mehrere Leistungen – gestellt ${plan.briefing.sharedCount === 1 ? "wird sie" : "werden sie"} nur einmal.` : ""}
                          {prefilledCount > 0 ? ` ${plural(prefilledCount, "Antwort ist", "Antworten sind")} aus der Kundenakte bereits bekannt.` : ""}
                        </p>
                        <ul className="mt-2 border-b border-line pb-2.5 text-sm">
                          {plan.briefing.sections.map((s) => (
                            <li key={s.key} className="flex justify-between gap-3 py-0.5">
                              <span className="min-w-0 text-ink-soft [overflow-wrap:anywhere]">{s.title}</span>
                              <span className="num text-ink-mute">{plural(s.questions.length, "Frage", "Fragen")}</span>
                            </li>
                          ))}
                        </ul>
                        {sharedQuestions.length > 0 && (
                          <div className="mt-2">
                            <Explain summary="Gemeinsame Fragen ansehen">
                              <ul className="mt-2 space-y-1 text-ink-soft">
                                {sharedQuestions.map((q) => (
                                  <li key={q.key} className="[overflow-wrap:anywhere]">
                                    {q.label} <span className="text-ink-mute">· für {q.sources.join(" und ")}</span>
                                  </li>
                                ))}
                              </ul>
                            </Explain>
                          </div>
                        )}
                      </>
                    )}
                  </div>

                  <div className="min-w-0">
                    <h3 className="label mb-1">Zugänge</h3>
                    {plan.access.length === 0 ? (
                      <p className="border-y border-line py-3 text-sm text-ink-mute">Es wird kein Zugang benötigt.</p>
                    ) : (
                      <ul className="border-y border-line text-sm">
                        {plan.access.map((a) => (
                          <li key={`${a.kind}:${a.itemRef}`} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 border-b border-line py-2 last:border-b-0">
                            <span className="min-w-0 text-ink-soft [overflow-wrap:anywhere]">
                              {a.label}
                              {!a.required && <span className="text-ink-mute"> · optional</span>}
                            </span>
                            {a.existingId ? <State tone="ok">besteht bereits</State> : <State tone="open">wird angefordert</State>}
                          </li>
                        ))}
                      </ul>
                    )}
                    <p className="mt-1.5 text-xs text-ink-mute">Zugänge laufen über Einladungen. Passwörter werden nirgends erfragt.</p>
                  </div>

                  <div className="min-w-0">
                    <h3 className="label mb-1">Material vom Kunden</h3>
                    {plan.materials.length === 0 ? (
                      <p className="border-y border-line py-3 text-sm text-ink-mute">Es wird kein Material angefordert.</p>
                    ) : (
                      <ul className="border-y border-line text-sm">
                        {plan.materials.map((m) => (
                          <li key={m.uid} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 border-b border-line py-2 last:border-b-0">
                            <span className="min-w-0 text-ink-soft [overflow-wrap:anywhere]">
                              {m.title}
                              {!m.required && <span className="text-ink-mute"> · optional</span>}
                              {m.sharedWith.length > 0 && <span className="text-ink-mute"> · einmal für mehrere Leistungen</span>}
                            </span>
                            <span className="num text-ink-mute">{m.neededBy ? `bis ${formatDay(m.neededBy)}` : "ohne Frist"}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>

                  <div className="min-w-0">
                    <h3 className="label mb-1">Zahlungsmeilensteine</h3>
                    {plan.billables.length === 0 && plan.contracts.length === 0 ? (
                      <p className="border-y border-line py-3 text-sm text-ink-mute">Es entsteht keine abrechenbare Position.</p>
                    ) : (
                      <ul className="border-y border-line text-sm">
                        {plan.billables.map((b) => (
                          <li key={`${b.itemRef}:${b.uniqueSuffix}`} className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 border-b border-line py-2 last:border-b-0">
                            <span className="min-w-0 text-ink-soft [overflow-wrap:anywhere]">
                              {b.title}
                              <span className="block text-xs text-ink-mute">
                                {b.trigger === "ORDER_START" ? "bei Auftragsstart" : b.trigger === "COMPLETION" ? "bei Abschluss" : b.trigger === "MILESTONE" ? `bei Meilenstein „${milestoneTitle.get(b.milestoneKey ?? "") ?? "–"}“` : "zum Termin"}
                                {b.plannedDate ? ` · voraussichtlich ${formatDay(b.plannedDate)}` : ""}
                              </span>
                            </span>
                            {mayPrice && <span className="num text-ink">{formatMoney(b.netCents)}</span>}
                          </li>
                        ))}
                        {plan.contracts.map((c) => (
                          <li key={c.itemRef} className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 border-b border-line py-2 last:border-b-0">
                            <span className="min-w-0 text-ink-soft [overflow-wrap:anywhere]">
                              {c.title}
                              <span className="block text-xs text-ink-mute">
                                Vertrag ab {formatDay(c.startDate)}, monatliche Abrechnung{c.minTermMonths > 0 ? ` · Mindestlaufzeit ${plural(c.minTermMonths, "Monat", "Monate")}` : ""}
                              </span>
                            </span>
                            {mayPrice && <span className="num text-ink">{formatMoney(c.basePriceCents)} mtl.</span>}
                          </li>
                        ))}
                      </ul>
                    )}
                    <p className="mt-1.5 text-xs text-ink-mute">Rechnungen entstehen nicht von selbst: Jede Position wird abrechenbar und dann bewusst ausgestellt.</p>
                  </div>
                </div>

                <div className="panel p-5">
                  <ActionForm action={createOrderAction} className="space-y-4">
                    <input type="hidden" name="companyId" value={company.id} />
                    <input type="hidden" name="startDate" value={isoDay(start)} />
                    <input type="hidden" name="leadUserId" value={leadUserId ?? ""} />
                    <input type="hidden" name="items" value={JSON.stringify(items.map((i) => ({ serviceId: i.serviceId, quantityMilli: i.quantityMilli ?? null, unitPriceCents: i.unitPriceCents ?? null, discountBp: i.discountBp ?? null })))} />
                    <input type="hidden" name="plan" value={choice} />
                    <input type="hidden" name="deposit" value={deposit} />
                    <div className="grid gap-4 md:grid-cols-2">
                      <Field label="Titel des Auftrags" name="title" required maxLength={160} defaultValue={titleSuggestion} hint="So steht der Auftrag in Listen, im Portal und auf Rechnungen." />
                      <SelectField
                        label="Ansprechpartner beim Kunden"
                        name="primaryContactId"
                        defaultValue={primaryContact?.id ?? ""}
                        hint={company.contacts.length === 0 ? "Zu diesem Kunden ist kein Kontakt angelegt. Ohne Ansprechpartner sieht der Kunde im Portal nichts." : "Wird dem Auftrag mit seinen Befugnissen zugeordnet; weitere ergänzen Sie in der Akte unter „Team“."}
                      >
                        {company.contacts.length === 0 && <option value="">Kein Kontakt vorhanden</option>}
                        {company.contacts.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.firstName} {c.lastName}
                            {c.position ? ` · ${c.position}` : ""}
                            {c.user ? "" : " (noch ohne Portalzugang)"}
                          </option>
                        ))}
                      </SelectField>
                    </div>
                    <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
                      <SubmitButton className="btn btn-primary btn-lg" pendingLabel="Legt an …">
                        Auftrag anlegen
                      </SubmitButton>
                      <p className="max-w-md text-sm text-ink-mute">
                        {isoDay(start) <= isoDay(todayDay) ? "Der Auftrag beginnt sofort." : `Der Auftrag bleibt bis zum ${formatDay(start)} in Vorbereitung.`} Briefing, Material und Zugänge stehen danach für die zugeordneten Ansprechpartner im Portal bereit.
                      </p>
                    </div>
                  </ActionForm>
                </div>
              </div>
            ) : null}
          </Section>
        </div>
      </div>
    </div>
  );
}
