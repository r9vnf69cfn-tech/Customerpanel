import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { Icon } from "@/components/ui/icons";
import { orderScope, companyScope } from "@/lib/access";
import { addDays, formatDay, isoDay, parseDay } from "@/lib/dates";
import { db } from "@/lib/db";
import { ActionError } from "@/lib/errors";
import { formatMoney, formatMoneyPlain, formatQuantity, parseMoney } from "@/lib/money";
import { param, type RawParams } from "@/lib/params";
import { effectiveTiers, parseTiers, previewPriceChange, priceForQuantity, type PriceChangePreview } from "@/server/pricing";
import { loadService } from "../../data";
import { listParam, readTiers } from "../../price-input";
import { billingLabel, deltaText } from "../../shared";
import { ConfirmPrice, PriceForm, type PriceFormValues } from "./price-form";

export const metadata: Metadata = { title: "Preis ändern" };

/**
 * Preisänderung in zwei bewussten Schritten: erst prüfen, was sich ändert und welche Vorgänge
 * berührt sein können, dann festlegen. Die Angaben stehen in der Adresse; gespeichert wird
 * erst mit „Preis ab … festlegen“.
 */
export default async function PriceChangePage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<RawParams> }) {
  const { id } = await params;
  const { user, service, today, current, perms } = await loadService(id);
  const sp = await searchParams;
  const base = `/einstellungen/leistungen/${service.id}`;
  const unit = service.unit;

  const submitted = param(sp, "pruefen") === "1";
  const rawPrice = param(sp, "preis") ?? "";
  const rawFrom = param(sp, "ab") ?? "";
  const rawNote = param(sp, "vermerk") ?? "";
  const rawTiers = listParam(sp.menge).map((quantity, i) => ({ quantity, price: listParam(sp.staffelpreis)[i] ?? "" }));

  // Ohne Prüfauftrag: Formular mit dem Stand vorbelegen, der am gewählten Tag bisher gilt.
  const wantedDay = parseDay(rawFrom);
  const prefillDay = wantedDay && wantedDay >= today ? wantedDay : today;
  const atDay = service.priceVersions.filter((v) => v.validFrom <= prefillDay).pop() ?? null;
  const prefill: PriceFormValues = {
    price: atDay ? formatMoneyPlain(atDay.unitPriceCents) : "",
    from: isoDay(prefillDay),
    note: atDay && isoDay(atDay.validFrom) === isoDay(prefillDay) ? (atDay.note ?? "") : "",
    tiers: atDay ? effectiveTiers(atDay.unitPriceCents, parseTiers(atDay.tiers)).map((t) => ({ quantity: formatQuantity(t.minQuantityMilli), price: formatMoneyPlain(t.unitPriceCents) })) : [],
  };
  const values: PriceFormValues = submitted ? { price: rawPrice, from: rawFrom, note: rawNote, tiers: rawTiers } : prefill;
  const showTiers = service.pricingModel === "TIERED" || values.tiers.length > 0 || prefill.tiers.length > 0;

  const errors: { preis?: string; ab?: string; staffel?: string } = {};
  let preview: PriceChangePreview | null = null;
  if (submitted && !service.archivedAt) {
    const cents = rawPrice ? parseMoney(rawPrice) : null;
    if (cents === null || cents < 0 || cents > 1_000_000_000) errors.preis = "Bitte einen Betrag angeben, zum Beispiel 5.400,00.";
    const from = parseDay(rawFrom);
    if (!from) errors.ab = "Bitte ein Datum angeben.";
    else if (from < today) errors.ab = "Bitte heute oder ein späteres Datum wählen. Preise werden nie rückwirkend geändert.";
    const tierInput = readTiers(rawTiers.map((t) => t.quantity), rawTiers.map((t) => t.price));
    if (tierInput.error) errors.staffel = tierInput.error;
    if (cents !== null && from && Object.keys(errors).length === 0) {
      try {
        preview = await previewPriceChange(
          db,
          { serviceId: service.id, validFrom: from, unitPriceCents: cents, tiers: tierInput.tiers, note: rawNote || null },
          today,
          { quotes: perms.sales, orders: orderScope(user), companies: companyScope(user) },
        );
      } catch (error) {
        if (!(error instanceof ActionError)) throw error;
        errors.staffel = error.message;
      }
    }
  }
  const previewKey = preview ? JSON.stringify([rawPrice, rawFrom, rawNote, rawTiers]) : null;

  return (
    <div>
      <div className="mb-4">
        <Link href={base} className="inline-flex items-center gap-1.5 text-sm text-ink-mute hover:text-ink">
          <Icon name="arrow-left" size={12} /> {service.name}
        </Link>
      </div>
      <header className="mb-6 max-w-3xl">
        <p className="label mb-1.5">
          {service.name} · {billingLabel(service.pricingModel, service.billing)}
        </p>
        <h1 className="text-2xl">Preis ändern</h1>
        <p className="mt-1 text-base text-ink-mute">
          Ein neuer Preis gilt ab einem Datum und nie rückwirkend. Bevor Sie ihn festlegen, sehen Sie den bisherigen und den neuen Preis und welche Vorgänge berührt sein können.
        </p>
        <p className="mt-3 text-sm text-ink-soft">
          Heute gilt:{" "}
          {current ? (
            <>
              <span className="num font-semibold text-ink">{formatMoney(current.unitPriceCents)}</span> netto je {unit}, <span className="num">seit {formatDay(current.validFrom)}</span>
            </>
          ) : (
            "noch kein Preis"
          )}
        </p>
      </header>

      {service.archivedAt ? (
        <div className="notice notice-warn max-w-3xl">
          <Icon name="archive" className="mt-0.5 flex-none" />
          <p>
            Diese Leistung ist archiviert. Stellen Sie sie in der Akte wieder her, bevor Sie den Preis ändern.{" "}
            <Link href={base} className="link">
              Zur Akte
            </Link>
          </p>
        </div>
      ) : (
        <PriceForm path={`${base}/preis`} unit={unit} showTiers={showTiers} minDate={isoDay(today)} initial={values} errors={errors} previewKey={previewKey}>
          {preview && <Preview preview={preview} unit={unit} minQuantityMilli={service.minQuantityMilli} today={today} current={current} values={values} serviceId={service.id} canSeeQuotes={perms.sales} />}
        </PriceForm>
      )}
    </div>
  );
}

// ── Vorschau ────────────────────────────────────────────────────────────────

function Preview({
  preview,
  unit,
  minQuantityMilli,
  today,
  current,
  values,
  serviceId,
  canSeeQuotes,
}: {
  preview: PriceChangePreview;
  unit: string;
  minQuantityMilli: number | null;
  today: Date;
  current: { unitPriceCents: number; validFrom: Date } | null;
  values: PriceFormValues;
  serviceId: string;
  canSeeQuotes: boolean;
}) {
  const { previous, proposed } = preview;
  const from = proposed.validFrom;
  const startsToday = isoDay(from) === isoDay(today);
  const nextLater = preview.later[0] ?? null;
  const tierSteps = [...new Set([...(previous?.tiers ?? []), ...proposed.tiers].map((t) => t.minQuantityMilli))].sort((a, b) => a - b);
  const previousIsPlanned = !!previous && previous.validFrom > today;
  const blocked = preview.unchanged && !preview.replacesSameDay;
  // Beginnt die erste Staffel schon bei der Mindestmenge, wird der Grundpreis nie berechnet.
  const firstTier = proposed.tiers[0] ?? null;
  const basePriceUnused = !!firstTier && !!minQuantityMilli && firstTier.minQuantityMilli <= minQuantityMilli;
  const untouched = [
    preview.drafts.length + preview.draftsHidden === 0 ? "keine offenen Entwürfe" : null,
    preview.sent.length + preview.sentHidden === 0 ? "keine versandten Angebote" : null,
    preview.orders.length + preview.ordersHidden === 0 ? "keine laufenden Aufträge" : null,
    preview.contracts.length + preview.contractsHidden === 0 ? "keine laufenden Verträge" : null,
    preview.customerPrices.length + preview.customerPricesHidden === 0 ? "keine Kundenpreise" : null,
  ].filter(Boolean);

  return (
    <section aria-labelledby="preview-title" className="mt-8 border-t border-ink pt-5">
      <h2 id="preview-title" className="text-lg">
        Auswirkung
      </h2>

      {/* Bisher → Neu → Unterschied */}
      <div className="mt-3 grid border-y border-line-strong sm:grid-cols-3 sm:divide-x sm:divide-line">
        <div className="py-3.5 sm:pr-6">
          <p className="label">{previousIsPlanned ? "Bisher geplant" : "Bisher"}</p>
          {previous ? (
            <>
              <p className="num mt-1 text-2xl font-semibold text-ink-soft">{formatMoney(previous.unitPriceCents)}</p>
              <p className="num text-sm text-ink-mute">
                {previousIsPlanned ? "ab" : "seit"} {formatDay(previous.validFrom)}
              </p>
            </>
          ) : (
            <p className="mt-1 text-base text-ink-mute">Bis zu diesem Tag kein Preis</p>
          )}
        </div>
        <div className="border-t border-line py-3.5 sm:border-t-0 sm:px-6">
          <p className="label text-cobalt">Neu</p>
          <p className="num mt-1 text-2xl font-semibold text-ink">{formatMoney(proposed.unitPriceCents)}</p>
          <p className="num text-sm text-ink-mute">
            ab {formatDay(from)}
            {startsToday ? " (heute)" : ""} · netto je {unit}
          </p>
        </div>
        <div className="border-t border-line py-3.5 sm:border-t-0 sm:pl-6">
          <p className="label">Unterschied</p>
          {previous ? (
            <p className="num mt-1 text-2xl font-semibold text-ink">{deltaText(proposed.unitPriceCents, previous.unitPriceCents)}</p>
          ) : (
            <p className="mt-1 text-base text-ink-mute">Erster Preis</p>
          )}
          {previousIsPlanned && current && (
            <p className="num text-sm text-ink-mute">
              zu heute ({formatMoney(current.unitPriceCents)}): {deltaText(proposed.unitPriceCents, current.unitPriceCents)}
            </p>
          )}
        </div>
      </div>

      {tierSteps.length > 0 && (
        <div className="mt-4 overflow-x-auto">
          <table className="tbl max-w-2xl">
            <caption className="sr-only">Staffelpreise bisher und neu</caption>
            <thead>
              <tr>
                <th>Menge</th>
                <th className="r">Bisher</th>
                <th className="r">Neu</th>
                <th className="r">Unterschied</th>
              </tr>
            </thead>
            <tbody>
              {tierSteps.map((step) => {
                const before = previous ? priceForQuantity({ unitPriceCents: previous.unitPriceCents, tiers: previous.tiers }, step).unitPriceCents : null;
                const after = priceForQuantity({ unitPriceCents: proposed.unitPriceCents, tiers: proposed.tiers }, step).unitPriceCents;
                return (
                  <tr key={step}>
                    <td>
                      ab {formatQuantity(step)} {unit}
                    </td>
                    <td className="r num">{formatMoney(before)}</td>
                    <td className="r num font-medium">{formatMoney(after)}</td>
                    <td className="r num text-ink-mute">{before === null ? "–" : deltaText(after, before)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <div className="mt-4 space-y-2">
        {basePriceUnused && firstTier && minQuantityMilli && (
          <p className="notice notice-warn">
            <Icon name="alert" className="mt-0.5 flex-none" />
            <span>
              Die erste Staffel gilt schon ab {formatQuantity(firstTier.minQuantityMilli)} {unit}, die Mindestmenge ist {formatQuantity(minQuantityMilli)} {unit}. Berechnet wird deshalb von Anfang an der Staffelpreis von{" "}
              {formatMoney(firstTier.unitPriceCents)} – der Grundpreis von {formatMoney(proposed.unitPriceCents)} kommt nicht zur Anwendung.
            </span>
          </p>
        )}
        {preview.replacesSameDay && !preview.unchanged && (
          <p className="notice notice-info">
            <Icon name="info" className="mt-0.5 flex-none" />
            <span>
              Für den {formatDay(from)} ist bereits ein Preis {startsToday ? "festgelegt" : "geplant"}. Er wird durch den neuen ersetzt.
              {startsToday ? " Angebote, die heute schon mit dem bisherigen Preis angelegt wurden, behalten ihn." : ""}
            </span>
          </p>
        )}
        {nextLater && (
          <p className="notice notice-info">
            <Icon name="info" className="mt-0.5 flex-none" />
            <span>
              Ab {formatDay(nextLater.validFrom)} gilt bereits ein geplanter Preis von {formatMoney(nextLater.unitPriceCents)}. Der neue Preis gilt deshalb nur bis {formatDay(addDays(nextLater.validFrom, -1))}.
            </span>
          </p>
        )}
        {preview.unchanged && (
          <p className="notice notice-warn">
            <Icon name="alert" className="mt-0.5 flex-none" />
            <span>
              Der Preis entspricht dem bisherigen{previous ? ` (${formatMoney(previous.unitPriceCents)} ${previousIsPlanned ? "ab" : "seit"} ${formatDay(previous.validFrom)})` : ""}.{" "}
              {blocked ? "Es gibt nichts festzulegen." : "Mit „Festlegen“ wird nur der Vermerk gespeichert."}
            </span>
          </p>
        )}
      </div>

      <h3 className="mt-8 text-md">Was mit bestehenden Vorgängen geschieht</h3>
      <p className="mt-0.5 max-w-3xl text-sm text-ink-mute">Kein Vorgang ändert sich von selbst. Jeder trägt den Preis, der bei seinem Stichtag galt oder vereinbart wurde.</p>

      <div className="mt-3 border-t border-line-strong">
        <Group
          title="Neue Angebote"
          lead={`rechnen ${
            proposed.tiers.length === 0
              ? `mit ${formatMoney(proposed.unitPriceCents)}`
              : basePriceUnused
                ? "je nach Menge mit dem Staffelpreis aus der Tabelle oben"
                : `mit ${formatMoney(proposed.unitPriceCents)} und ab ${formatQuantity(proposed.tiers[0].minQuantityMilli)} ${unit} mit dem Staffelpreis aus der Tabelle oben`
          }, sobald ihr Preisstichtag am ${formatDay(from)} oder später liegt${nextLater ? ` – bis ${formatDay(addDays(nextLater.validFrom, -1))}` : ""}.`}
        />

        {preview.drafts.length + preview.draftsHidden > 0 && (
          <Group
            title="Offene Entwürfe"
            count={preview.drafts.length + preview.draftsHidden}
            lead="behalten ihren Preis. Im Angebot können Sie die neue Preisliste prüfen und bewusst übernehmen – mit dem Unterschied je Position."
            hidden={hiddenText(preview.draftsHidden, "Position in einem Entwurf", "Positionen in Entwürfen", canSeeQuotes)}
          >
            {preview.drafts.map((d, i) => (
              <Row
                key={`${d.quoteId}-${i}`}
                href={`/vertrieb/angebote/${d.quoteId}`}
                title={`${d.quoteNumber} · Version ${d.versionNo}`}
                sub={d.company}
                meta={`Preisstichtag ${formatDay(d.priceDate)} · ${formatQuantity(d.quantityMilli)} ${unit}`}
                amount={formatMoney(d.currentCents)}
                amountNote={
                  d.outcome === "CUSTOMER"
                    ? `Kundenpreis hat Vorrang: ${formatMoney(d.newCents)}`
                    : d.outcome === "MANUAL"
                      ? `von Hand gesetzt – Liste wäre ${formatMoney(d.newCents)}`
                      : d.newCents === d.currentCents
                        ? "nach Übernahme unverändert"
                        : `nach Übernahme ${formatMoney(d.newCents)}, also ${deltaText(d.newCents, d.currentCents)}`
                }
              />
            ))}
          </Group>
        )}

        {preview.sent.length + preview.sentHidden > 0 && (
          <Group title="Versandte Angebote" count={preview.sent.length + preview.sentHidden} lead="behalten die versandte Fassung. Eine Änderung erzeugt eine neue Angebotsversion." hidden={hiddenText(preview.sentHidden, "Position in einem versandten Angebot", "Positionen in versandten Angeboten", canSeeQuotes)}>
            {preview.sent.map((s, i) => (
              <Row key={`${s.quoteId}-${i}`} href={`/vertrieb/angebote/${s.quoteId}`} title={`${s.quoteNumber} · Version ${s.versionNo}`} sub={s.company} meta={s.validUntil ? `gültig bis ${formatDay(s.validUntil)}` : undefined} amount={formatMoney(s.unitPriceCents)} amountNote="bleibt" />
            ))}
          </Group>
        )}

        {preview.orders.length + preview.ordersHidden > 0 && (
          <Group
            title="Laufende Aufträge"
            count={preview.orders.length + preview.ordersHidden}
            lead="bleiben beim vereinbarten Preis. Angenommene Angebote und ausgestellte Belege ändern sich nicht."
            hidden={hiddenText(preview.ordersHidden, "Position in einem Auftrag", "Positionen in Aufträgen", true)}
          >
            {preview.orders.map((o, i) => (
              <Row key={`${o.orderId}-${i}`} href={`/auftraege/${o.orderId}/umfang`} title={o.number} sub={o.company} meta={`${o.title} · ${formatQuantity(o.quantityMilli)} ${unit}`} amount={formatMoney(o.unitPriceCents)} amountNote="bleibt" />
            ))}
          </Group>
        )}

        {preview.contracts.length + preview.contractsHidden > 0 && (
          <Group
            title="Laufende Verträge"
            count={preview.contracts.length + preview.contractsHidden}
            lead="laufen zum vereinbarten Monatspreis weiter. Eine Preisänderung braucht je Vertrag eine eigene Vertragsänderung mit Wirksamkeitsdatum und Bestätigung des Kunden."
            hidden={hiddenText(preview.contractsHidden, "Vertrag", "Verträge", true)}
          >
            {preview.contracts.map((c) => (
              <Row key={c.contractId} href={`/auftraege/${c.orderId}/betreuung`} title={c.number} sub={c.company} meta={c.title} amount={formatMoney(c.monthlyCents)} amountNote="je Monat, bleibt" />
            ))}
          </Group>
        )}

        {preview.customerPrices.length + preview.customerPricesHidden > 0 && (
          <Group
            title="Kundenpreise"
            count={preview.customerPrices.length + preview.customerPricesHidden}
            lead="haben Vorrang vor dem Listenpreis und bleiben unverändert. Diese Kunden erhalten weiter ihren vereinbarten Preis."
            hidden={hiddenText(preview.customerPricesHidden, "Kundenpreis", "Kundenpreise", true)}
          >
            {preview.customerPrices.map((c) => (
              <Row
                key={c.id}
                title={c.company}
                meta={c.validFrom > today ? `ab ${formatDay(c.validFrom)}${c.validUntil ? ` bis ${formatDay(c.validUntil)}` : ""}` : c.validUntil ? `bis ${formatDay(c.validUntil)}` : `seit ${formatDay(c.validFrom)}`}
                amount={formatMoney(c.unitPriceCents)}
                amountNote="bleibt"
              />
            ))}
          </Group>
        )}
      </div>
      {untouched.length > 0 && <p className="mt-2 text-sm text-ink-mute">Nicht berührt: {untouched.join(", ")}.</p>}
      {preview.acceptedCount > 0 && (
        <p className="mt-1 text-sm text-ink-mute">
          {preview.acceptedCount === 1 ? "Eine Position in einem angenommenen Angebot" : `${preview.acceptedCount} Positionen in angenommenen Angeboten`} – vereinbart und unverändert.
        </p>
      )}

      {!blocked && (
        <div className="mt-8 flex flex-wrap items-center justify-between gap-x-8 gap-y-4 rounded-md border border-line-strong bg-sheet px-4 py-4">
          <p className="min-w-0 max-w-xl text-base text-ink">
            Listenpreis <span className="num font-semibold">{formatMoney(proposed.unitPriceCents)}</span> netto je {unit}, gültig ab <span className="num font-semibold">{formatDay(from)}</span>.
            <span className="block text-sm text-ink-mute">Die Änderung wird mit Ihrem Namen, dem Zeitpunkt und dem bisherigen Preis protokolliert.</span>
          </p>
          <ConfirmPrice serviceId={serviceId} values={values} label={`Preis ab ${formatDay(from)} festlegen`} />
        </div>
      )}
    </section>
  );
}

function hiddenText(count: number, one: string, many: string, visibleKind: boolean): string | undefined {
  if (count <= 0) return undefined;
  const what = count === 1 ? `1 ${one}` : `${count} ${many}`;
  return visibleKind ? `Dazu ${what} bei Kunden, die Sie nicht einsehen dürfen.` : `${what} – im Einzelnen sichtbar mit dem Recht „Vertrieb ansehen“.`;
}

/** Gruppe betroffener Vorgänge: links, worum es geht; rechts, was geschieht, und die Vorgänge selbst. */
function Group({ title, count, lead, hidden, children }: { title: string; count?: number; lead: string; hidden?: string; children?: ReactNode }) {
  return (
    <div className="grid gap-x-8 gap-y-1 border-b border-line py-3.5 md:grid-cols-[12rem_minmax(0,1fr)]">
      <p className="flex items-baseline gap-2 font-semibold text-ink">
        {title}
        {count !== undefined && <span className="num text-sm font-normal text-ink-mute">{count}</span>}
      </p>
      <div className="min-w-0">
        <p className="max-w-3xl text-sm text-ink-soft">{lead}</p>
        {children && <ul className="mt-2 border-t border-line">{children}</ul>}
        {hidden && <p className="mt-2 text-xs text-ink-mute">{hidden}</p>}
      </div>
    </div>
  );
}

function Row({ href, title, sub, meta, amount, amountNote }: { href?: string; title: string; sub?: string; meta?: string; amount: string; amountNote?: string }) {
  return (
    <li className="grid gap-x-6 gap-y-0.5 border-b border-line py-2 last:border-b-0 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-baseline">
      <div className="min-w-0 text-sm">
        <p className="[overflow-wrap:anywhere]">
          {href ? (
            <Link href={href} className="num font-medium text-ink underline decoration-line-strong underline-offset-[3px] hover:decoration-ink">
              {title}
            </Link>
          ) : (
            <span className="font-medium text-ink">{title}</span>
          )}
          {sub && <span className="text-ink-soft"> · {sub}</span>}
        </p>
        {meta && <p className="text-xs text-ink-mute [overflow-wrap:anywhere]">{meta}</p>}
      </div>
      <p className="text-sm sm:text-right">
        <span className="num font-medium text-ink">{amount}</span>
        {amountNote && <span className="block text-xs text-ink-mute [overflow-wrap:anywhere]">{amountNote}</span>}
      </p>
    </li>
  );
}
