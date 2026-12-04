import Link from "next/link";
import { EmptyState } from "@/components/ui/page";
import { formatHoursDecimal, formatMoneyPlain, lineGross } from "@/lib/money";
import { templateMilestones } from "@/server/catalog";
import { parseContractTerms } from "@/server/orders";
import { priceForQuantity } from "@/server/pricing";
import { parsePaymentPlan } from "@/server/template-types";
import { loadService } from "../../../data";
import { ContractDefaultsForm, PaymentPlanEditor, type ContractValues, type PlanRow } from "./forms";

const percentText = new Intl.NumberFormat("de-DE", { maximumFractionDigits: 2 });

/**
 * Reiter „Zahlungsplan“ (einmalige Leistungen) bzw. „Vertragsbedingungen“ (monatliches Honorar):
 * die Bedingungen, mit denen neue Angebote und Verträge dieser Leistung beginnen.
 */
export default async function ServiceTermsPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { service, current } = await loadService(id);
  const base = `/einstellungen/leistungen/${service.id}`;

  if (service.billing === "ONE_TIME") {
    const milestones = await templateMilestones(service.templateId);
    const known = new Set(milestones.map((m) => m.key));
    const plan = parsePaymentPlan(service.defaultPaymentPlan);
    const rows: PlanRow[] = plan.map((step) => ({
      label: step.label,
      percent: percentText.format(step.percentBp / 100),
      trigger: step.trigger,
      milestoneKey: step.trigger === "MILESTONE" && step.milestoneKey && known.has(step.milestoneKey) ? step.milestoneKey : "",
      offsetDays: step.trigger === "DATE" ? String(step.offsetDays ?? 0) : "",
    }));
    const lost = plan.filter((step) => step.trigger === "MILESTONE" && !(step.milestoneKey && known.has(step.milestoneKey)));
    const example = current ? lineGross(service.defaultQuantityMilli, priceForQuantity(current, service.defaultQuantityMilli).unitPriceCents) : null;

    return (
      <div className="grid gap-x-12 gap-y-8 xl:grid-cols-[minmax(0,1fr)_19rem]">
        <div className="min-w-0">
          <h2 className="text-lg">Zahlungsplan</h2>
          <p className="mt-0.5 max-w-2xl text-sm text-ink-mute">In welchen Schritten diese Leistung berechnet wird. Aus jedem Schritt entsteht im Auftrag eine Abrechnungsposition, die Sie bewusst in Rechnung stellen.</p>
          {lost.length > 0 && (
            <div className="notice notice-warn mt-4" role="status">
              <p className="min-w-0">
                {lost.length === 1 ? `Der Schritt „${lost[0].label}“ verweist` : `${lost.length} Schritte verweisen`} auf einen Meilenstein, den die Arbeitsvorlage nicht mehr kennt. Bitte wählen Sie den Meilenstein neu und speichern Sie den Zahlungsplan.
              </p>
            </div>
          )}
          <div className="mt-5">
            <PaymentPlanEditor key={service.lockVersion} serviceId={service.id} version={service.lockVersion} initial={rows} milestones={milestones} listPriceCents={example} />
          </div>
        </div>

        <aside className="min-w-0 space-y-6">
          <div>
            <p className="label">So wirkt der Zahlungsplan</p>
            <p className="mt-1 text-sm text-ink-soft">Ein neues Angebot übernimmt den Zahlungsplan der ersten einmaligen Leistung, die Sie einfügen. Dort lässt er sich für den einzelnen Kunden anpassen.</p>
            <p className="mt-2 text-sm text-ink-soft">Mit der Annahme gilt der Plan des Angebots. Spätere Änderungen hier berühren weder versandte Angebote noch laufende Aufträge.</p>
          </div>
          <div>
            <p className="label">Meilensteine als Bezug</p>
            {milestones.length > 0 ? (
              <>
                <p className="mt-1 text-sm text-ink-soft">
                  Aus der Arbeitsvorlage „{service.template?.name}“:
                </p>
                <ul className="mt-1 space-y-0.5 text-sm text-ink">
                  {milestones.map((m) => (
                    <li key={m.key} className="[overflow-wrap:anywhere]">
                      {m.title}
                    </li>
                  ))}
                </ul>
              </>
            ) : (
              <p className="mt-1 text-sm text-ink-soft">
                {service.templateId ? "Die Arbeitsvorlage dieser Leistung hat keine veröffentlichte Fassung mit Meilensteinen." : "Dieser Leistung ist keine Arbeitsvorlage zugeordnet."} Ein Schritt „bei erreichtem Meilenstein“ ist deshalb nicht wählbar.{" "}
                <Link href={`${base}/leistung`} className="link">
                  Arbeitsvorlage zuordnen
                </Link>
              </p>
            )}
          </div>
        </aside>
      </div>
    );
  }

  if (service.costKind !== "FEE") {
    return (
      <EmptyState icon="info" title="Für diese Leistung gibt es keine eigenen Vertragsbedingungen.">
        {service.costKind === "MEDIA_BUDGET"
          ? "Werbebudget ist kein Agenturhonorar. Es wird je Monat nach Plan geführt und gehört zu dem Betreuungsvertrag, mit dem es angeboten wird."
          : "Weiterberechnete Fremdleistungen laufen je Monat mit dem Betreuungsvertrag, mit dem sie angeboten werden."}
      </EmptyState>
    );
  }

  const terms = parseContractTerms(service.contractTerms);
  const values: ContractValues = {
    serviceId: service.id,
    version: service.lockVersion,
    defaultTermMonths: service.defaultTermMonths === null ? "" : String(service.defaultTermMonths),
    minTermMonths: terms.minTermMonths ?? 0,
    renewalMonths: terms.renewalMonths ?? 1,
    noticeDays: terms.noticeDays ?? 30,
    billInAdvance: terms.billInAdvance ?? true,
    includedHours: formatHoursDecimal(terms.includedMinutes),
    rolloverPolicy: terms.rolloverPolicy ?? "EXPIRE",
    rolloverMaxHours: formatHoursDecimal(terms.rolloverMaxMinutes),
    overagePolicy: terms.overagePolicy ?? "APPROVAL",
    overageRate: formatMoneyPlain(terms.overageRateCents),
    portalDisplay: terms.portalDisplay ?? "HOURS",
    includedServices: terms.includedServices ?? "",
  };

  return (
    <div className="grid gap-x-12 gap-y-8 xl:grid-cols-[minmax(0,1fr)_19rem]">
      <div className="min-w-0">
        <ContractDefaultsForm key={service.lockVersion} values={values} />
      </div>
      <aside className="min-w-0">
        <p className="label">So wirken die Vertragsbedingungen</p>
        <p className="mt-1 text-sm text-ink-soft">Eine neue Angebotsposition übernimmt diese Bedingungen. Mit der Annahme des Angebots entsteht daraus der Betreuungsvertrag.</p>
        <p className="mt-2 text-sm text-ink-soft">Laufende Verträge bleiben, wie sie sind. Preis und Umfang eines laufenden Vertrags ändern Sie mit einer Vertragsänderung in der Auftragsakte – mit Stichtag und nachvollziehbar für den Kunden.</p>
      </aside>
    </div>
  );
}
