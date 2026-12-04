import { Dialog } from "@/components/ui/dialog";
import { ActionButton } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { EmptyState, Section } from "@/components/ui/page";
import { db } from "@/lib/db";
import { formatDuration, formatHoursDecimal, formatMoney, formatMoneyPlain, formatQuantity } from "@/lib/money";
import { itemCosting } from "@/lib/quote-calc";
import { priceForQuantity } from "@/server/pricing";
import { parseDeliverables } from "@/server/template-types";
import { removeDeliverableAction } from "../../../actions";
import { loadService } from "../../../data";
import { DELIVERABLE_KIND_LABEL } from "../../../shared";
import { DeliverableForm, MasterForm, type CostingValues, type MasterValues } from "./forms";

const plainNumber = new Intl.NumberFormat("de-DE", { maximumFractionDigits: 2 });
const share = new Intl.NumberFormat("de-DE", { maximumFractionDigits: 1 });

/** Reiter „Leistung“: was angeboten wird, wie es abgerechnet wird und was der Kunde erhält. */
export default async function ServiceMasterPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { service, current, perms } = await loadService(id);

  const [templates, groups] = await Promise.all([
    db.workflowTemplate.findMany({ where: { OR: [{ archivedAt: null }, ...(service.templateId ? [{ id: service.templateId }] : [])] }, select: { id: true, name: true, archivedAt: true }, orderBy: { name: "asc" } }),
    db.service.findMany({ where: { variantGroup: { not: null }, archivedAt: null }, select: { variantGroup: true }, distinct: ["variantGroup"], orderBy: { variantGroup: "asc" } }),
  ]);

  const values: MasterValues = {
    serviceId: service.id,
    version: service.lockVersion,
    name: service.name,
    domain: service.domain,
    description: service.description,
    exclusions: service.exclusions,
    unit: service.unit,
    pricingModel: service.pricingModel,
    billing: service.billing,
    costKind: service.costKind,
    mediaPayer: service.mediaPayer,
    taxRate: plainNumber.format(service.taxRateBp / 100),
    defaultQuantity: formatQuantity(service.defaultQuantityMilli),
    minQuantity: formatQuantity(service.minQuantityMilli),
    includedRevisions: service.includedRevisions,
    optionalByDefault: service.optionalByDefault,
    variantGroup: service.variantGroup ?? "",
    variantLabel: service.variantLabel ?? "",
    templateId: service.templateId ?? "",
  };
  // Die Kalkulation verlässt den Server nur mit dem Recht „Kalkulation ansehen“.
  const costing: CostingValues | null = perms.margins
    ? { plannedHours: formatHoursDecimal(service.plannedMinutes), internalCostRate: formatMoneyPlain(service.internalCostRateCents), expectedExternalCost: formatMoneyPlain(service.expectedExternalCostCents) }
    : null;

  const calc =
    perms.margins && current && service.costKind !== "MEDIA_BUDGET"
      ? itemCosting({
          id: service.id,
          title: service.name,
          quantityMilli: service.defaultQuantityMilli,
          unitPriceCents: priceForQuantity(current, service.defaultQuantityMilli).unitPriceCents,
          discountBp: 0,
          taxRateBp: service.taxRateBp,
          costKind: service.costKind,
          mediaPayer: service.mediaPayer,
          billing: service.billing,
          isOptional: false,
          selected: true,
          plannedMinutes: service.plannedMinutes,
          internalCostRateCents: service.internalCostRateCents,
          expectedExternalCostCents: service.expectedExternalCostCents,
        })
      : null;
  const missing = <span className="state state-warn">fehlt</span>;

  const deliverables = parseDeliverables(service.deliverables);

  return (
    <div className="space-y-12">
      <MasterForm
        values={values}
        costing={costing}
        templates={templates.map((t) => ({ id: t.id, name: t.name, archived: !!t.archivedAt }))}
        variantGroups={groups.map((g) => g.variantGroup).filter((g): g is string => !!g)}
        calculation={
          calc && (
            <div className="rounded-sm border border-line bg-sheet px-3.5 py-3">
              <p className="label">
                Vorkalkulation zum heutigen Listenpreis · {formatQuantity(service.defaultQuantityMilli)} {service.unit}
              </p>
              <dl className="mt-1.5 text-sm">
                <div className="flex items-baseline justify-between gap-4 border-b border-line py-1">
                  <dt className="text-ink-soft">Erlös netto</dt>
                  <dd className="num font-medium text-ink">{formatMoney(calc.netCents)}</dd>
                </div>
                {service.costKind === "FEE" && (
                  <div className="flex items-baseline justify-between gap-4 border-b border-line py-1">
                    <dt className="min-w-0 text-ink-soft">
                      Interne Arbeit
                      {calc.plannedMinutes !== null && service.internalCostRateCents !== null && (
                        <span className="num text-ink-mute">
                          {" "}
                          · {formatDuration(calc.plannedMinutes)} × {formatMoney(service.internalCostRateCents)}
                        </span>
                      )}
                    </dt>
                    <dd className="num font-medium text-ink">{calc.internalCostCents === null ? missing : `− ${formatMoney(calc.internalCostCents)}`}</dd>
                  </div>
                )}
                <div className="flex items-baseline justify-between gap-4 border-b border-line py-1">
                  <dt className="text-ink-soft">Fremdkosten</dt>
                  <dd className="num font-medium text-ink">{calc.externalCostCents === null ? missing : calc.externalCostCents === 0 ? "–" : `− ${formatMoney(calc.externalCostCents)}`}</dd>
                </div>
                <div className="flex items-baseline justify-between gap-4 py-1">
                  <dt className="font-medium text-ink">
                    Deckungsbeitrag
                    {calc.marginCents !== null && calc.netCents > 0 && <span className="num font-normal text-ink-mute"> · {share.format((calc.marginCents / calc.netCents) * 100)} %</span>}
                  </dt>
                  <dd className={`num font-semibold ${calc.marginCents !== null && calc.marginCents < 0 ? "text-red" : "text-ink"}`}>{calc.marginCents === null ? missing : formatMoney(calc.marginCents)}</dd>
                </div>
              </dl>
              {calc.effectiveHourlyCents !== null && (
                <p className="mt-1 text-xs text-ink-mute">
                  Das entspricht <span className="num">{formatMoney(calc.effectiveHourlyCents)}</span> Erlös je geplanter Stunde nach Fremdkosten.
                </p>
              )}
              <p className="mt-1 text-xs text-ink-mute">Gerechnet mit dem gespeicherten Stand. Neue Angebotspositionen übernehmen diese Ansätze.</p>
            </div>
          )
        }
      />

      <Section
        id="liefergegenstaende"
        title="Liefergegenstände"
        description="Was der Kunde am Ende erhält. Beim Auftragsstart entsteht daraus die Liste der Ergebnisse – bestehende Aufträge behalten ihre."
        actions={
          <Dialog
            trigger={
              <>
                <Icon name="plus" size={13} /> Liefergegenstand hinzufügen
              </>
            }
            triggerClassName="btn btn-secondary btn-sm"
            title="Liefergegenstand hinzufügen"
            description={service.name}
          >
            <DeliverableForm serviceId={service.id} version={service.lockVersion} unit={service.unit} />
          </Dialog>
        }
      >
        {deliverables.length === 0 ? (
          <EmptyState icon="layers" title="Für diese Leistung ist kein Liefergegenstand festgelegt.">
            Ohne Liefergegenstände entsteht im Auftrag keine Ergebnisliste. Für eine Website sind das zum Beispiel sechs Unterseiten, für Anzeigen die Motive.
          </EmptyState>
        ) : (
          <ul className="border-t border-line-strong">
            {deliverables.map((d) => {
              const titles = d.unitTitles ?? [];
              return (
                <li key={d.key} className="grid gap-x-6 gap-y-1 border-b border-line py-3 sm:grid-cols-[6.5rem_minmax(0,1fr)_auto] sm:items-baseline">
                  <p className="num text-sm text-ink-soft">{d.perUnit ? `je ${service.unit} 1` : `${d.count ?? 1} ×`}</p>
                  <div className="min-w-0">
                    <p className="font-medium text-ink [overflow-wrap:anywhere]">{d.title}</p>
                    <p className="text-sm text-ink-mute">{DELIVERABLE_KIND_LABEL[d.kind] ?? DELIVERABLE_KIND_LABEL.OTHER}</p>
                    {titles.length > 0 && <p className="mt-0.5 text-sm text-ink-soft [overflow-wrap:anywhere]">{titles.join(" · ")}</p>}
                  </div>
                  <div className="flex flex-wrap items-center gap-1 sm:justify-end">
                    <Dialog trigger="Bearbeiten" triggerClassName="btn btn-quiet btn-sm" title="Liefergegenstand bearbeiten" description={service.name}>
                      <DeliverableForm serviceId={service.id} version={service.lockVersion} unit={service.unit} item={d} />
                    </Dialog>
                    <ActionButton
                      action={removeDeliverableAction}
                      fields={{ serviceId: service.id, version: service.lockVersion, key: d.key }}
                      className="btn btn-quiet btn-sm"
                      confirm={`„${d.title}“ aus den Liefergegenständen entfernen?\n\nDas gilt für neue Aufträge. Bestehende Aufträge behalten ihre Ergebnisse.`}
                    >
                      Entfernen
                    </ActionButton>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </Section>
    </div>
  );
}
