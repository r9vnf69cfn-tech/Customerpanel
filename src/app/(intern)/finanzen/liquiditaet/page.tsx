import type { Metadata } from "next";
import Link from "next/link";
import { Icon } from "@/components/ui/icons";
import { EmptyState, Explain, PageHeader } from "@/components/ui/page";
import { companyScope, orderScope } from "@/lib/access";
import { formatDay, today as todayFn } from "@/lib/dates";
import { db } from "@/lib/db";
import { plural } from "@/lib/format";
import { formatMoney, formatMoneyPlain, parseMoney } from "@/lib/money";
import { param, paramOf, type RawParams } from "@/lib/params";
import { hasPermission } from "@/lib/permissions";
import { requirePermission, type SessionUser } from "@/lib/session";
import { LIQUIDITY_DEFAULTS, LIQUIDITY_PAST, liquidityPreview, type LiquidityAssumptions, type LiquidityItem, type LiquidityRow } from "@/server/liquidity";
import type { Prisma } from "@/generated/prisma/client";
import { expenseScope } from "../ausgaben/scope";
import { FinanceNav } from "../nav";
import { billableScope, invoiceScope, paymentScope } from "../scope";

export const metadata: Metadata = { title: "Liquidität" };

const BASE = "/finanzen/liquiditaet";
// Zeitraum · eingegangen · fällige Forderungen · geplante Abrechnung · Ausgaben · Veränderung · aufsummiert
const COLS = "lg:grid-cols-[minmax(11rem,1.3fr)_repeat(6,minmax(0,1fr))]";

const KIND_LABEL: Record<LiquidityItem["kind"], string> = {
  PAYMENT: "Zahlungseingang",
  RECEIVABLE: "Forderung",
  PROMISE: "Zahlungszusage",
  DRAFT: "Entwurf",
  PLANNED: "Geplant",
  CONTRACT: "Vertrag",
  EXPENSE_PAID: "Ausgabe bezahlt",
  EXPENSE_OPEN: "Ausgabe offen",
};

const DAY_OPTIONS = [0, 7, 14, 21, 30, 45, 60];
const PERIOD_OPTIONS = { week: [8, 12, 16, 26], month: [3, 6, 9, 12] } as const;

function intParam(params: RawParams, key: string, allowed: readonly number[], fallback: number): number {
  const n = Number(param(params, key));
  return allowed.includes(n) ? n : fallback;
}

/** Verträge, die jemand sieht: wie bei den Aufträgen und Kunden. */
function contractScope(user: SessionUser): Prisma.ContractWhereInput {
  if (hasPermission(user, "orders.view_all") && hasPermission(user, "customers.view")) return {};
  return { AND: [{ order: { is: orderScope(user) } }, { company: { is: companyScope(user) } }] };
}

/**
 * Liquiditätsvorschau. Tatsächliche Zahlungen, fällige Forderungen und geplante Abrechnung stehen
 * in eigenen Spalten; alles Künftige beruht auf Annahmen, die auf der Seite und in der Adresse stehen.
 */
export default async function LiquidityPage({ searchParams }: { searchParams: Promise<RawParams> }) {
  const user = await requirePermission("finance.view");
  const params = await searchParams;
  const today = todayFn();

  const grid = paramOf(params, "raster", ["week", "month"] as const, LIQUIDITY_DEFAULTS.grid);
  const balanceRaw = param(params, "kontostand");
  const balance = balanceRaw ? parseMoney(balanceRaw) : null;
  const assumptions: LiquidityAssumptions = {
    grid,
    periods: intParam(params, "zeitraeume", PERIOD_OPTIONS[grid], grid === "week" ? 12 : 6),
    delayDays: intParam(params, "verzug", DAY_OPTIONS, LIQUIDITY_DEFAULTS.delayDays),
    termDays: intParam(params, "ziel", DAY_OPTIONS, LIQUIDITY_DEFAULTS.termDays),
    expenseTermDays: intParam(params, "ausgabenziel", DAY_OPTIONS, LIQUIDITY_DEFAULTS.expenseTermDays),
    usePromises: paramOf(params, "zusagen", ["ja", "nein"] as const, "ja") === "ja",
    overdue: paramOf(params, "ueberfaellig", ["exclude", "current"] as const, LIQUIDITY_DEFAULTS.overdue),
    recurring: paramOf(params, "vertraege", ["ja", "nein"] as const, "ja") === "ja",
    startBalanceCents: balance,
  };
  const changed = Object.keys(params).some((k) => ["raster", "zeitraeume", "verzug", "ziel", "ausgabenziel", "zusagen", "ueberfaellig", "vertraege", "kontostand"].includes(k) && param(params, k));

  const preview = await liquidityPreview(db, today, assumptions, {
    invoices: invoiceScope(user),
    billables: billableScope(user),
    payments: paymentScope(user),
    expenses: expenseScope(user),
    contracts: contractScope(user),
  });
  const restricted = !(hasPermission(user, "orders.view_all") && hasPermission(user, "customers.view"));

  const rows = preview.rows;
  // Ein Maßstab für alle Balken, damit Spalten und Zeilen vergleichbar bleiben.
  const scale = Math.max(1, ...rows.flatMap((r) => [r.receivedCents, r.receivablesCents, r.plannedCents, r.expensesPaidCents + r.expensesOpenCents]));
  const empty = rows.every((r) => r.items.length === 0) && preview.outside.overdue.count === 0 && preview.outside.undated.count === 0;
  const unit = grid === "week" ? "Wochen" : "Monate";
  const withBalance = assumptions.startBalanceCents !== null;

  return (
    <div>
      <FinanceNav />
      <PageHeader
        title="Liquidität"
        description="Was eingegangen ist, was aus gestellten Rechnungen fällig wird und was noch abzurechnen ist – getrennt nach Sicherheit. Die Vorschau ist eine Rechnung mit Annahmen, keine Zusage."
      />

      <form method="get" action={BASE} className="mb-5 border-y border-line py-4" aria-label="Annahmen der Vorschau">
        <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
          <h2 className="text-md">Annahmen</h2>
          <p className="text-sm text-ink-mute">Stand {formatDay(today)} · Beträge brutto</p>
        </div>
        <div className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-3 xl:grid-cols-5">
          <Choice name="raster" label="Raster" value={grid} options={[["week", "Wochen"], ["month", "Monate"]]} />
          <Choice name="zeitraeume" label={`Vorschau (${unit})`} value={String(assumptions.periods)} options={PERIOD_OPTIONS[grid].map((n) => [String(n), `${n} ${unit}`])} />
          <Choice name="verzug" label="Kunden zahlen nach Fälligkeit" value={String(assumptions.delayDays)} options={DAY_OPTIONS.map((n) => [String(n), n === 0 ? "pünktlich" : `${n} Tage später`])} />
          <Choice name="ziel" label="Zahlungsziel künftiger Rechnungen" value={String(assumptions.termDays)} options={DAY_OPTIONS.map((n) => [String(n), n === 0 ? "sofort" : `${n} Tage`])} />
          <Choice name="ausgabenziel" label="Offene Ausgaben zahlen wir nach" value={String(assumptions.expenseTermDays)} options={DAY_OPTIONS.map((n) => [String(n), n === 0 ? "sofort" : `${n} Tagen`])} />
          <Choice name="zusagen" label="Zahlungszusagen" value={assumptions.usePromises ? "ja" : "nein"} options={[["ja", "ersetzen die Fälligkeit"], ["nein", "nicht berücksichtigen"]]} />
          <Choice name="ueberfaellig" label="Überfällige Forderungen" value={assumptions.overdue} options={[["exclude", "nicht einrechnen"], ["current", "im laufenden Zeitraum erwarten"]]} />
          <Choice name="vertraege" label="Laufende Betreuung" value={assumptions.recurring ? "ja" : "nein"} options={[["ja", "fortschreiben"], ["nein", "nur angelegte Monate"]]} />
          <label className="block min-w-0">
            <span className="label mb-1 block">Kontostand heute (freiwillig)</span>
            <input name="kontostand" inputMode="decimal" className="input input-sm num w-full" placeholder="z. B. 12.500,00" defaultValue={balance !== null ? formatMoneyPlain(balance) : (balanceRaw ?? "")} aria-invalid={balanceRaw && balance === null ? true : undefined} />
          </label>
        </div>
        {balanceRaw && balance === null && <p className="mt-2 text-sm text-red">Der Kontostand „{balanceRaw.slice(0, 30)}“ ist kein Betrag und wurde nicht berücksichtigt.</p>}
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button type="submit" className="btn btn-secondary btn-sm">
            Vorschau neu berechnen
          </button>
          {changed && (
            <Link href={BASE} className="btn btn-quiet btn-sm">
              Standardannahmen
            </Link>
          )}
        </div>
      </form>

      {restricted && (
        <p className="notice notice-info mb-4">
          <Icon name="info" className="mt-0.5 flex-none" />
          <span className="min-w-0">Die Vorschau enthält nur Ihre Aufträge und Kunden – allgemeine Ausgaben und fremde Belege fehlen.</span>
        </p>
      )}

      {empty ? (
        <EmptyState icon="euro" title="Noch nichts, woraus sich eine Vorschau ergibt." action={<Link href="/finanzen/rechnungen" className="btn btn-secondary">Zu den Rechnungen</Link>}>
          Die Vorschau entsteht aus Zahlungseingängen, offenen Rechnungen, abrechenbaren Positionen, Betreuungsverträgen und erfassten Ausgaben.
        </EmptyState>
      ) : (
        <>
          <div className={`hidden gap-x-4 border-b border-line-strong pb-1.5 lg:grid ${COLS}`}>
            <span className="label">Zeitraum</span>
            <span className="label text-right">Eingegangen</span>
            <span className="label text-right">Fällige Forderungen</span>
            <span className="label text-right">Geplante Abrechnung</span>
            <span className="label text-right">Ausgaben</span>
            <span className="label text-right">Erwartete Veränderung</span>
            <span className="label text-right">{withBalance ? "Kontostand voraussichtlich" : "Aufsummiert ab heute"}</span>
          </div>
          <ul>
            {rows.map((row) => (
              <PeriodRow key={row.start.getTime()} row={row} scale={scale} withBalance={withBalance} />
            ))}
          </ul>

          <dl className="mt-4 grid gap-x-8 gap-y-2 text-sm sm:grid-cols-2 xl:grid-cols-4">
            <Sum label={`Eingegangen (${LIQUIDITY_PAST[grid]} ${unit} zurück bis heute)`} cents={preview.actual.receivedCents} />
            <Sum label="Fällige Forderungen in der Vorschau" cents={preview.totals.receivablesCents} />
            <Sum label="Geplante Abrechnung in der Vorschau" cents={preview.totals.plannedCents} />
            <Sum label="Offene Ausgaben in der Vorschau" cents={preview.totals.expensesOpenCents} negative />
          </dl>

          <section className="mt-7" aria-labelledby="ausserhalb">
            <h2 id="ausserhalb" className="text-md">
              Nicht in den Zeilen
            </h2>
            <ul className="mt-2 border-t border-line text-sm">
              <Outside
                title={assumptions.overdue === "exclude" ? "Überfällige Forderungen – nicht eingerechnet" : "Überfällige Forderungen"}
                text={assumptions.overdue === "exclude" ? "Wann sie bezahlt werden, ist offen. Mit der Annahme „im laufenden Zeitraum erwarten“ zählen sie mit." : "Stehen mit der gewählten Annahme im laufenden Zeitraum."}
                cents={assumptions.overdue === "exclude" ? preview.outside.overdue.cents : null}
                count={preview.outside.overdue.count}
                items={preview.outside.overdue.items}
                href="/finanzen/mahnungen"
                linkLabel="Erinnerungen ansehen"
              />
              <Outside title="Abrechenbar ohne Termin" text="Vereinbarte Positionen ohne geplantes Datum oder Meilensteintermin." cents={preview.outside.undated.cents} count={preview.outside.undated.count} items={preview.outside.undated.items} />
              <li className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 border-b border-line py-2.5">
                <span className="min-w-0">
                  <span className="font-medium text-ink">Nach dem Ende der Vorschau</span>
                  <span className="block text-ink-mute">Schon bekannte Vorgänge, die später erwartet werden (ohne fortgeschriebene Verträge).</span>
                </span>
                <span className="num text-ink">{preview.outside.later.count > 0 ? `${formatMoney(preview.outside.later.cents)} · ${plural(preview.outside.later.count, "Vorgang", "Vorgänge")}` : "–"}</span>
              </li>
            </ul>
          </section>
        </>
      )}

      <div className="mt-6">
        <Explain summary="So wird gerechnet">
          <ul className="list-disc space-y-1 pl-4">
            <li>
              <strong>Eingegangen</strong> sind gebuchte Zahlungseingänge nach Eingangsdatum; unter „Ausgaben“ stehen für zurückliegende Zeiträume die bezahlten Ausgaben nach Zahltag. Das sind Tatsachen, keine Annahmen.
            </li>
            <li>
              <strong>Fällige Forderungen</strong> sind ausgestellte, noch offene Rechnungen mit ihrem offenen Bruttobetrag am Fälligkeitstag{assumptions.delayDays > 0 ? ` zuzüglich ${assumptions.delayDays} Tagen Zahlungsverzug` : ""}.{" "}
              {assumptions.usePromises ? "Eine offene Zahlungszusage ersetzt den Fälligkeitstag für den zugesagten Betrag." : "Zahlungszusagen bleiben unberücksichtigt."}
            </li>
            <li>
              <strong>Geplante Abrechnung</strong> ist vereinbart, aber noch nicht berechnet: Rechnungsentwürfe, abrechenbare Positionen (zum geplanten Termin, frühestens heute){assumptions.recurring ? " und fortgeschriebene Betreuungsmonate laufender Verträge" : ""} – jeweils zuzüglich {assumptions.termDays} Tagen Zahlungsziel
              {assumptions.delayDays > 0 ? ` und ${assumptions.delayDays} Tagen Verzug` : ""}. Nachträge zählen erst nach Bestätigung.
            </li>
            <li>
              <strong>Ausgaben</strong> in laufenden und künftigen Zeiträumen sind erfasste, noch nicht bezahlte Belege, {assumptions.expenseTermDays} Tage nach Belegdatum (frühestens heute).
            </li>
            <li>
              <strong>Erwartete Veränderung</strong> = fällige Forderungen + geplante Abrechnung − offene Ausgaben. {withBalance ? "Der voraussichtliche Kontostand zählt sie ab dem angegebenen Stand zusammen." : "Ohne Kontostand zeigt die letzte Spalte nur die aufsummierte Veränderung ab heute."}
            </li>
            <li>Nicht enthalten ist, was das System nicht kennt: Gehälter, Miete, Steuern, Darlehen. Werbebudget, das Kunden direkt an eine Plattform zahlen, fließt nicht über die Agentur und kommt nicht vor.</li>
          </ul>
        </Explain>
      </div>
    </div>
  );
}

function Choice({ name, label, value, options }: { name: string; label: string; value: string; options: readonly (readonly [string, string])[] }) {
  return (
    <label className="block min-w-0">
      <span className="label mb-1 block">{label}</span>
      <select name={name} defaultValue={value} className="input input-sm w-full">
        {options.map(([v, l]) => (
          <option key={v} value={v}>
            {l}
          </option>
        ))}
      </select>
    </label>
  );
}

function Sum({ label, cents, negative }: { label: string; cents: number; negative?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-3 border-b border-line pb-1.5">
      <dt className="min-w-0 text-ink-mute">{label}</dt>
      <dd className="num font-medium text-ink">{cents === 0 ? "–" : `${negative ? "−" : ""}${formatMoney(cents)}`}</dd>
    </div>
  );
}

/** Betrag mit schlichtem Balken im gemeinsamen Maßstab. Leere Werte bleiben leer. */
function Cell({ label, cents, scale, bar, sub, negative }: { label: string; cents: number; scale: number; bar: string; sub?: string | null; negative?: boolean }) {
  return (
    <div className={`min-w-0 lg:text-right ${cents === 0 ? "hidden lg:block" : ""}`}>
      <span className="label block lg:hidden">{label}</span>
      {cents === 0 ? (
        <span className="num text-ink-faint">–</span>
      ) : (
        <>
          <span className="num text-ink">
            {negative ? "−" : ""}
            {formatMoney(cents)}
          </span>
          <span className="mt-1 block h-1 bg-well" aria-hidden="true">
            <span className={`block h-full lg:ml-auto ${bar}`} style={{ width: `${Math.max(2, Math.round((cents / scale) * 100))}%` }} />
          </span>
          {sub && <span className="mt-0.5 block text-xs text-ink-mute">{sub}</span>}
        </>
      )}
    </div>
  );
}

function signed(cents: number): string {
  return cents < 0 ? `−${formatMoney(-cents)}` : formatMoney(cents);
}

function PeriodRow({ row, scale, withBalance }: { row: LiquidityRow; scale: number; withBalance: boolean }) {
  const expenses = row.past ? row.expensesPaidCents : row.expensesPaidCents + row.expensesOpenCents;
  const net = row.past ? row.actualNetCents : row.expectedNetCents;
  return (
    <li className={`border-b border-line ${row.current ? "bg-sheet" : ""}`}>
      <details className="group">
        <summary className={`grid cursor-pointer list-none grid-cols-2 gap-x-4 gap-y-2 py-3 lg:items-start ${COLS} [&::-webkit-details-marker]:hidden`}>
          <span className="col-span-2 flex min-w-0 items-start gap-1.5 lg:col-span-1">
            <Icon name="chevron-right" size={12} className="mt-1 flex-none text-ink-mute transition-transform group-open:rotate-90" />
            <span className="min-w-0">
              <span className={`block text-sm ${row.past ? "text-ink-mute" : "font-medium text-ink"}`}>{row.label}</span>
              <span className="block text-xs text-ink-mute">
                {row.past ? "abgeschlossen" : row.current ? "läuft" : "erwartet"} · {row.items.length === 0 ? "keine Vorgänge" : plural(row.items.length, "Vorgang", "Vorgänge")}
              </span>
            </span>
          </span>
          <Cell label="Eingegangen" cents={row.receivedCents} scale={scale} bar="bg-ink-soft" />
          <Cell label="Fällige Forderungen" cents={row.receivablesCents} scale={scale} bar="bg-cobalt" sub={row.promisedCents > 0 ? `davon zugesagt ${formatMoney(row.promisedCents)}` : null} />
          <Cell label="Geplante Abrechnung" cents={row.plannedCents} scale={scale} bar="bg-cobalt-line" />
          <Cell label="Ausgaben" cents={expenses} scale={scale} bar="bg-line-strong" negative sub={row.current && row.expensesPaidCents > 0 && row.expensesOpenCents > 0 ? `bezahlt ${formatMoney(row.expensesPaidCents)}, offen ${formatMoney(row.expensesOpenCents)}` : row.past ? null : expenses > 0 ? (row.expensesOpenCents > 0 ? "noch nicht bezahlt" : "bezahlt") : null} />
          <div className={`min-w-0 lg:text-right ${net === 0 && !(row.current && row.actualNetCents !== 0) ? "hidden lg:block" : ""}`}>
            <span className="label block lg:hidden">{row.past ? "Tatsächliche Veränderung" : "Erwartete Veränderung"}</span>
            <span className={`num ${net < 0 ? "font-medium text-red" : net === 0 ? "text-ink-faint" : "text-ink"}`}>{net === 0 ? "–" : signed(net)}</span>
            {row.past && net !== 0 && <span className="block text-xs text-ink-mute">tatsächlich</span>}
            {row.current && row.actualNetCents !== 0 && <span className="block text-xs text-ink-mute">bisher tatsächlich {signed(row.actualNetCents)}</span>}
          </div>
          <div className={`min-w-0 lg:text-right ${row.cumulativeCents === null ? "hidden lg:block" : ""}`}>
            <span className="label block lg:hidden">{withBalance ? "Kontostand voraussichtlich" : "Aufsummiert ab heute"}</span>
            <span className={`num ${row.cumulativeCents !== null && row.cumulativeCents < 0 ? "font-medium text-red" : row.cumulativeCents === null ? "text-ink-faint" : "font-medium text-ink"}`}>{row.cumulativeCents === null ? "–" : signed(row.cumulativeCents)}</span>
          </div>
        </summary>
        <div className="pb-3 lg:pl-5">
          {row.items.length === 0 ? (
            <p className="text-sm text-ink-mute">In diesem Zeitraum liegt kein Vorgang.</p>
          ) : (
            <ItemList items={row.items} />
          )}
        </div>
      </details>
    </li>
  );
}

function ItemList({ items }: { items: LiquidityItem[] }) {
  return (
    <ul className="border-t border-line">
      {items.map((item, index) => {
        const outflow = item.kind === "EXPENSE_PAID" || item.kind === "EXPENSE_OPEN";
        return (
          <li key={index} className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-0.5 border-b border-line py-2 text-sm last:border-b-0 sm:grid-cols-[5.5rem_8.5rem_minmax(0,1fr)_auto]">
            <span className="num order-1 text-ink-mute sm:order-none">{formatDay(item.date)}</span>
            <span className="order-3 col-span-2 text-xs text-ink-mute sm:order-none sm:col-span-1 sm:text-sm">{KIND_LABEL[item.kind]}</span>
            <span className="order-4 col-span-2 min-w-0 [overflow-wrap:anywhere] sm:order-none sm:col-span-1">
              {item.href ? (
                <Link href={item.href} className="link">
                  {item.label}
                </Link>
              ) : (
                item.label
              )}
              <span className="block text-xs text-ink-mute">{item.detail}</span>
            </span>
            <span className="num order-2 text-right text-ink sm:order-none">
              {outflow ? "−" : ""}
              {formatMoney(item.amountCents)}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

function Outside({ title, text, cents, count, items, href, linkLabel }: { title: string; text: string; cents: number | null; count: number; items: LiquidityItem[]; href?: string; linkLabel?: string }) {
  return (
    <li className="border-b border-line py-2.5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <span className="min-w-0">
          <span className="font-medium text-ink">{title}</span>
          <span className="block text-ink-mute">
            {text}{" "}
            {href && count > 0 && (
              <Link href={href} className="link">
                {linkLabel}
              </Link>
            )}
          </span>
        </span>
        <span className={`num ${cents && cents > 0 ? "font-medium text-amber" : "text-ink"}`}>{cents === null ? "–" : count > 0 ? `${formatMoney(cents)} · ${plural(count, "Vorgang", "Vorgänge")}` : "–"}</span>
      </div>
      {items.length > 0 && (
        <details className="group mt-1">
          <summary className="inline-flex cursor-pointer list-none items-center gap-1 text-ink-mute hover:text-ink [&::-webkit-details-marker]:hidden">
            <Icon name="chevron-right" size={12} className="transition-transform group-open:rotate-90" />
            <span className="underline decoration-line-strong underline-offset-2">{plural(items.length, "Vorgang", "Vorgänge")} zeigen</span>
          </summary>
          <div className="mt-2">
            <ItemList items={items} />
          </div>
        </details>
      )}
    </li>
  );
}
