"use client";

import { useMemo, useState } from "react";
import { Dialog } from "@/components/ui/dialog";
import { ActionButton } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { BILLING_MODE, DOMAIN } from "@/lib/labels";
import { formatMoney, formatQuantity } from "@/lib/money";
import { addServiceItemAction } from "./actions";

export interface PickerEntry {
  id: string;
  name: string;
  domain: string;
  description: string;
  unit: string;
  billing: "ONE_TIME" | "MONTHLY";
  costKind: "FEE" | "THIRD_PARTY" | "MEDIA_BUDGET";
  listPriceCents: number | null;
  customerPriceCents: number | null;
  tiers: { minQuantityMilli: number; unitPriceCents: number }[];
  optionalByDefault: boolean;
  variantGroup: string | null;
  /** Wie oft die Leistung schon im Angebot steht. */
  inQuote: number;
}

/** Auswahl einer Katalogleistung. Der Dialog bleibt offen, damit sich mehrere Leistungen nacheinander einfügen lassen. */
export function CatalogPicker({ versionId, entries, priceDate, customerName }: { versionId: string; entries: PickerEntry[]; priceDate: string; customerName: string }) {
  const [query, setQuery] = useState("");
  const groups = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase("de");
    const matches = needle ? entries.filter((e) => `${e.name} ${e.description} ${DOMAIN[e.domain] ?? ""}`.toLocaleLowerCase("de").includes(needle)) : entries;
    const byDomain = new Map<string, PickerEntry[]>();
    for (const entry of matches) byDomain.set(entry.domain, [...(byDomain.get(entry.domain) ?? []), entry]);
    return [...byDomain];
  }, [entries, query]);

  return (
    <Dialog
      trigger={
        <>
          <Icon name="plus" size={14} /> Leistung aus dem Katalog
        </>
      }
      triggerClassName="btn btn-secondary btn-sm"
      title="Leistung aus dem Katalog"
      description={`Preise zum Stichtag ${priceDate}. Individuelle Preise für ${customerName} haben Vorrang vor der Liste.`}
      wide
    >
      <label className="relative block">
        <span className="sr-only">Katalog durchsuchen</span>
        <Icon name="search" size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-mute" />
        <input type="search" className="input pl-8" placeholder="Leistung suchen" value={query} onChange={(event) => setQuery(event.currentTarget.value)} data-autofocus autoComplete="off" />
      </label>

      {entries.length === 0 ? (
        <p className="mt-4 text-sm text-ink-mute">Im Katalog ist noch keine Leistung angelegt. Leistungen und Preise pflegen Sie unter Einstellungen › Leistungen.</p>
      ) : groups.length === 0 ? (
        <p className="mt-4 text-sm text-ink-mute">Keine Leistung passt zu „{query.trim()}“.</p>
      ) : (
        <div className="mt-2">
          {groups.map(([domain, list]) => (
            <section key={domain} aria-label={DOMAIN[domain] ?? "Weitere Leistungen"}>
              <h3 className="label border-b border-line-strong pb-1 pt-4">{DOMAIN[domain] ?? "Weitere Leistungen"}</h3>
              <ul>
                {list.map((entry) => {
                  const price = entry.customerPriceCents ?? entry.listPriceCents;
                  return (
                    <li key={entry.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-4 gap-y-1 border-b border-line py-2.5 sm:grid-cols-[minmax(0,1fr)_9.5rem_auto]">
                      <div className="min-w-0">
                        <p className="font-medium text-ink [overflow-wrap:anywhere]">{entry.name}</p>
                        <p className="text-xs text-ink-mute">
                          {[
                            BILLING_MODE[entry.billing],
                            entry.costKind === "MEDIA_BUDGET" ? "Werbebudget" : entry.costKind === "THIRD_PARTY" ? "Fremdkosten" : null,
                            entry.variantGroup ? `Variante „${entry.variantGroup}“` : entry.optionalByDefault ? "optional" : null,
                            entry.inQuote > 0 ? (entry.inQuote === 1 ? "steht schon im Angebot" : `steht ${entry.inQuote}-mal im Angebot`) : null,
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </p>
                        {entry.description && <p className="mt-0.5 line-clamp-2 text-sm text-ink-soft [overflow-wrap:anywhere]">{entry.description}</p>}
                        {entry.tiers.length > 0 && (
                          <p className="num mt-0.5 whitespace-normal text-xs text-ink-mute">
                            Staffel: {entry.tiers.map((tier) => `ab ${formatQuantity(tier.minQuantityMilli)} ${entry.unit} ${formatMoney(tier.unitPriceCents)}`).join(", ")}
                          </p>
                        )}
                      </div>
                      <div className="col-start-1 row-start-2 text-sm sm:col-start-2 sm:row-start-1 sm:text-right">
                        {price === null ? (
                          <span className="state state-warn">Kein Preis am Stichtag</span>
                        ) : (
                          <>
                            <p className="num font-medium text-ink">
                              {formatMoney(price)}
                              <span className="font-normal text-ink-mute"> / {entry.unit}</span>
                            </p>
                            {entry.customerPriceCents !== null && <p className="num text-xs text-ink-mute">Kundenpreis · Liste {formatMoney(entry.listPriceCents)}</p>}
                          </>
                        )}
                      </div>
                      <div className="col-start-2 row-span-2 row-start-1 sm:col-start-3 sm:row-span-1">
                        <ActionButton action={addServiceItemAction} fields={{ versionId, serviceId: entry.id }} className="btn btn-secondary btn-sm" ariaLabel={`${entry.name} hinzufügen`}>
                          Hinzufügen
                        </ActionButton>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </div>
      )}
    </Dialog>
  );
}
