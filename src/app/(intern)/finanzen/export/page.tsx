import type { Metadata } from "next";
import Link from "next/link";
import { forbidden } from "next/navigation";
import { ActionForm, CheckField, SubmitButton } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { EmptyState, Explain, PageHeader, Pagination, State } from "@/components/ui/page";
import { addMonths, daysBetween, endOfMonth, formatDay, formatInstant, isoDay, parseDay, startOfMonth, today as todayFn } from "@/lib/dates";
import { db } from "@/lib/db";
import { plural } from "@/lib/format";
import { INVOICE_TYPE } from "@/lib/labels";
import { formatMoney } from "@/lib/money";
import { hrefWith, pageParam, param, type RawParams } from "@/lib/params";
import { hasPermission } from "@/lib/permissions";
import { requirePermission } from "@/lib/session";
import { accountingPreview, EXPORT_MAX_DAYS, exportLog, type ExportCheck } from "@/server/accounting-export";
import { expenseScope } from "../ausgaben/scope";
import { FinanceNav } from "../nav";
import { invoiceScope, paymentScope } from "../scope";
import { createExportAction } from "./actions";

export const metadata: Metadata = { title: "Buchhaltungsexport" };

const BASE = "/finanzen/export";
const LOG_SIZE = 10;

function formatSize(bytes: number | null): string {
  if (bytes === null) return "–";
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1).replace(".", ",")} MB`;
}

const XML_LABEL: Record<ExportCheck["xml"], string> = { OK: "geprüft", NONE: "keine", MISSING: "Datei fehlt", INVALID: "fehlerhaft" };

/**
 * Buchhaltungsexport: Zeitraum wählen, Summen und Belegprüfung ansehen, dann bewusst exportieren.
 * Rechte: „Daten exportieren“ und „Finanzen ansehen“.
 */
export default async function ExportPage({ searchParams }: { searchParams: Promise<RawParams> }) {
  const user = await requirePermission("data.export");
  if (!hasPermission(user, "finance.view")) forbidden();
  const params = await searchParams;
  const today = todayFn();
  const lastMonth = startOfMonth(addMonths(startOfMonth(today), -1));
  const fromRaw = param(params, "von");
  const toRaw = param(params, "bis");
  const from = parseDay(fromRaw) ?? lastMonth;
  const to = parseDay(toRaw) ?? endOfMonth(lastMonth);
  const page = pageParam(params);
  const created = param(params, "erstellt");

  const problem = (fromRaw && !parseDay(fromRaw)) || (toRaw && !parseDay(toRaw)) ? "Bitte Anfang und Ende als Datum angeben." : from > to ? "Das Ende des Zeitraums liegt vor dem Anfang." : daysBetween(from, to) > EXPORT_MAX_DAYS ? "Ein Export umfasst höchstens ein Jahr. Bitte teilen Sie den Zeitraum." : null;
  const filters = { invoices: invoiceScope(user), payments: paymentScope(user), expenses: expenseScope(user) };
  const restricted = !(hasPermission(user, "orders.view_all") && hasPermission(user, "customers.view"));

  const [preview, log] = await Promise.all([problem ? null : accountingPreview(db, { from, to }, filters), exportLog(db, { skip: (page - 1) * LOG_SIZE, take: LOG_SIZE })]);
  const summary = preview?.summary ?? null;
  const checks = preview?.checks ?? [];
  const nothing = !!summary && summary.invoices.count + summary.payments.count + summary.expenses.count === 0;
  const flagged = checks.filter((c) => c.issues.length > 0);

  const quarterStart = new Date(Date.UTC(today.getUTCFullYear(), Math.floor(today.getUTCMonth() / 3) * 3, 1));
  const lastQuarter = addMonths(quarterStart, -3);
  const year = today.getUTCFullYear();
  const shortcuts = [
    { label: "Letzter Monat", from: lastMonth, to: endOfMonth(lastMonth) },
    { label: "Dieser Monat", from: startOfMonth(today), to: endOfMonth(today) },
    { label: "Letztes Quartal", from: lastQuarter, to: endOfMonth(addMonths(lastQuarter, 2)) },
    { label: `Jahr ${year}`, from: new Date(Date.UTC(year, 0, 1)), to: new Date(Date.UTC(year, 11, 31)) },
    { label: `Jahr ${year - 1}`, from: new Date(Date.UTC(year - 1, 0, 1)), to: new Date(Date.UTC(year - 1, 11, 31)) },
  ];

  return (
    <div>
      <FinanceNav />
      <PageHeader title="Buchhaltungsexport" description="Belege, Zahlungseingänge, Zuordnungen und Ausgaben eines Zeitraums als ZIP-Archiv für Steuerberatung und Buchhaltung – mit den ausgestellten PDFs und E-Rechnungen." />

      <div className="grid gap-x-10 gap-y-8 xl:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]">
        <section aria-labelledby="zeitraum">
          <h2 id="zeitraum" className="text-md">
            Zeitraum
          </h2>
          <form method="get" action={BASE} className="mt-3 grid grid-cols-2 gap-3">
            <label className="block min-w-0">
              <span className="label mb-1 block">Von</span>
              <input type="date" name="von" required defaultValue={isoDay(from)} className="input num w-full" />
            </label>
            <label className="block min-w-0">
              <span className="label mb-1 block">Bis</span>
              <input type="date" name="bis" required defaultValue={isoDay(to)} className="input num w-full" />
            </label>
            <button type="submit" className="btn btn-secondary col-span-2 justify-self-start">
              Zeitraum prüfen
            </button>
          </form>
          <ul className="mt-3 flex flex-wrap gap-x-3 gap-y-1 text-sm">
            {shortcuts.map((s) => (
              <li key={s.label}>
                <Link href={`${BASE}?von=${isoDay(s.from)}&bis=${isoDay(s.to)}`} className="link" aria-current={isoDay(s.from) === isoDay(from) && isoDay(s.to) === isoDay(to) ? "true" : undefined}>
                  {s.label}
                </Link>
              </li>
            ))}
          </ul>
          <p className="mt-3 text-sm text-ink-mute">Belege und Ausgaben zählen nach Belegdatum, Zahlungseingänge nach Eingangsdatum. Entwürfe sind nie enthalten.</p>
          <div className="mt-3">
            <Explain summary="Was im Archiv liegt">
              <ul className="list-disc space-y-1 pl-4">
                <li>
                  <span className="num">rechnungen.csv</span>, <span className="num">rechnungspositionen.csv</span>, <span className="num">steuer.csv</span> – ausgestellte Belege mit Positionen und Steuer je Satz; Stornos und Korrekturen mit Bezug zum Ursprungsbeleg.
                </li>
                <li>
                  <span className="num">zahlungen.csv</span>, <span className="num">zuordnungen.csv</span> – Zahlungseingänge und welche Belege sie begleichen.
                </li>
                <li>
                  <span className="num">ausgaben.csv</span> – Eingangsrechnungen und Fremdkosten; <span className="num">pruefung.csv</span> – Ergebnis der Belegprüfung.
                </li>
                <li>Ordner „belege“ (PDF und XRechnung je Belegnummer) und „eingangsbelege“.</li>
                <li>Semikolon als Trennzeichen, UTF-8, Beträge mit Dezimalkomma, Datum TT.MM.JJJJ.</li>
                <li>Werbebudget, das Kunden direkt an eine Plattform zahlen, ist kein Agenturumsatz und kommt nicht vor.</li>
              </ul>
            </Explain>
          </div>
        </section>

        <section aria-labelledby="inhalt" className="min-w-0">
          <h2 id="inhalt" className="text-md">
            Inhalt {formatDay(from)} bis {formatDay(to)}
          </h2>
          {restricted && <p className="mt-1 text-sm text-ink-mute">Enthalten ist nur, was zu Ihren Aufträgen und Kunden gehört.</p>}
          {problem ? (
            <p className="notice notice-bad mt-3" role="alert">
              <Icon name="alert" className="mt-0.5 flex-none" />
              <span>{problem}</span>
            </p>
          ) : summary && nothing ? (
            <div className="mt-3">
              <EmptyState icon="archive" title="In diesem Zeitraum gibt es nichts zu exportieren.">
                Keine ausgestellten Belege, Zahlungseingänge oder Ausgaben. Wählen Sie einen anderen Zeitraum.
              </EmptyState>
            </div>
          ) : summary ? (
            <>
              <div className="scrollbar-thin -mx-4 mt-3 overflow-x-auto px-4 sm:mx-0 sm:px-0">
                <table className="tbl min-w-[30rem]">
                  <thead>
                    <tr>
                      <th>Bestand</th>
                      <th className="r">Anzahl</th>
                      <th className="r">Netto</th>
                      <th className="r">Steuer</th>
                      <th className="r">Brutto</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td>
                        <Link href="/finanzen/rechnungen" className="link">
                          Ausgestellte Belege
                        </Link>
                      </td>
                      <td className="r num">{summary.invoices.count}</td>
                      <td className="r num">{summary.invoices.count ? formatMoney(summary.invoices.netCents) : "–"}</td>
                      <td className="r num">{summary.invoices.count ? formatMoney(summary.invoices.taxCents) : "–"}</td>
                      <td className="r num font-medium">{summary.invoices.count ? formatMoney(summary.invoices.grossCents) : "–"}</td>
                    </tr>
                    <tr>
                      <td>
                        <Link href="/finanzen/zahlungen" className="link">
                          Zahlungseingänge
                        </Link>
                        {summary.payments.count > 0 && (
                          <span className="block text-xs text-ink-mute">
                            {plural(summary.allocations.count, "Zuordnung", "Zuordnungen")} über <span className="num">{formatMoney(summary.payments.allocatedCents)}</span>
                            {summary.payments.unallocatedCents > 0 && (
                              <>
                                {" "}
                                · nicht zugeordnet <span className="num">{formatMoney(summary.payments.unallocatedCents)}</span>
                              </>
                            )}
                          </span>
                        )}
                      </td>
                      <td className="r num">{summary.payments.count}</td>
                      <td className="r num text-ink-faint">–</td>
                      <td className="r num text-ink-faint">–</td>
                      <td className="r num font-medium">{summary.payments.count ? formatMoney(summary.payments.amountCents) : "–"}</td>
                    </tr>
                    <tr>
                      <td>
                        <Link href="/finanzen/ausgaben" className="link">
                          Ausgaben
                        </Link>
                      </td>
                      <td className="r num">{summary.expenses.count}</td>
                      <td className="r num">{summary.expenses.count ? formatMoney(summary.expenses.netCents) : "–"}</td>
                      <td className="r num">{summary.expenses.count ? formatMoney(summary.expenses.taxCents) : "–"}</td>
                      <td className="r num font-medium">{summary.expenses.count ? formatMoney(summary.expenses.grossCents) : "–"}</td>
                    </tr>
                  </tbody>
                </table>
              </div>

              {flagged.length > 0 && (
                <p className="notice notice-bad mt-4" role="alert">
                  <Icon name="alert" className="mt-0.5 flex-none" />
                  <span className="min-w-0">
                    {flagged.length === 1 ? "Ein Beleg hat" : `${flagged.length} Belege haben`} die Prüfung nicht bestanden. Der Export ist möglich; die Befunde stehen unten und in <span className="num">pruefung.csv</span>.
                  </span>
                </p>
              )}

              <ActionForm action={createExportAction} className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-3 border-y border-line py-3">
                <input type="hidden" name="from" value={isoDay(from)} />
                <input type="hidden" name="to" value={isoDay(to)} />
                <CheckField name="documents" defaultChecked label="Belegdateien beilegen" hint="PDF, E-Rechnungen und Eingangsbelege" />
                <SubmitButton pendingLabel="Archiv wird erstellt …">
                  Export für diesen Zeitraum erstellen
                </SubmitButton>
              </ActionForm>

              <h3 className="mt-6 text-base font-semibold">Belegprüfung</h3>
              <p className="mt-0.5 text-sm text-ink-mute">
                Je Beleg: PDF im Speicher, Summen gegen den eingefrorenen Stand, E-Rechnung wohlgeformt und mit denselben Beträgen. <span className="num">{summary.checks.ok}</span> in Ordnung, <span className="num">{summary.checks.notes}</span> mit Hinweis, <span className="num">{summary.checks.failed}</span> mit Fehler.
              </p>
              {checks.length === 0 ? (
                <p className="mt-2 border-y border-line py-3 text-sm text-ink-mute">Im Zeitraum wurde kein Beleg ausgestellt.</p>
              ) : (
                <ul className="mt-2 border-t border-line">
                  {checks.map((check) => (
                    <li key={check.invoiceId} className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1 border-b border-line py-2.5 text-sm sm:grid-cols-[9rem_6rem_minmax(0,1fr)_7.5rem]">
                      <span className="min-w-0">
                        <Link href={`/finanzen/rechnungen/${check.invoiceId}`} className="link num font-medium">
                          {check.number || "ohne Nummer"}
                        </Link>
                        <span className="block text-xs text-ink-mute">{INVOICE_TYPE[check.type] ?? check.type}</span>
                      </span>
                      <span className="num order-3 text-ink-mute sm:order-none">{formatDay(check.issueDate)}</span>
                      <span className="order-4 col-span-2 min-w-0 sm:order-none sm:col-span-1">
                        {check.issues.length > 0 ? <State tone="bad">Fehler</State> : check.notes.length > 0 ? <State tone="info">Hinweis</State> : <State tone="ok">In Ordnung</State>}
                        <span className="ml-2 text-xs text-ink-mute">
                          PDF {check.pdf === "OK" ? "vorhanden" : "fehlt"} · E-Rechnung {XML_LABEL[check.xml]}
                        </span>
                        {[...check.issues, ...check.notes].map((text, i) => (
                          <span key={i} className={`block [overflow-wrap:anywhere] ${i < check.issues.length ? "text-red" : "text-ink-mute"}`}>
                            {text}
                          </span>
                        ))}
                      </span>
                      <span className="num order-2 text-right sm:order-none">{formatMoney(check.grossCents)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </>
          ) : null}
        </section>
      </div>

      <section id="protokoll" aria-labelledby="protokoll-titel" className="mt-10 scroll-mt-24">
        <h2 id="protokoll-titel" className="text-md">
          Protokoll der Exporte
        </h2>
        <p className="mt-0.5 text-sm text-ink-mute">Jeder Export wird festgehalten. Die Datei kann nur abrufen, wer sie erstellt hat.</p>
        {log.total === 0 ? (
          <p className="mt-2 border-y border-line py-3 text-sm text-ink-mute">Noch kein Export erstellt.</p>
        ) : (
          <>
            <ul className="mt-2 border-t border-line">
              {log.rows.map((row) => {
                const own = row.actorUserId === user.id;
                return (
                  <li key={row.id} className={`grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-5 gap-y-1 border-b border-line py-2.5 text-sm lg:grid-cols-[11rem_minmax(0,1fr)_minmax(0,1.4fr)_auto] ${row.fileId === created ? "bg-sheet" : ""}`}>
                    <span className="num text-ink-soft">{formatInstant(row.createdAt)}</span>
                    <span className="order-3 col-span-2 min-w-0 lg:order-none lg:col-span-1">
                      {row.summary ? (
                        <span className="num font-medium text-ink">
                          {formatDay(parseDay(row.summary.from))} – {formatDay(parseDay(row.summary.to))}
                        </span>
                      ) : (
                        <span className="text-ink-mute">Zeitraum nicht festgehalten</span>
                      )}
                      <span className="block text-xs text-ink-mute [overflow-wrap:anywhere]">{row.actorLabel ?? "Unbekannt"}</span>
                    </span>
                    <span className="order-4 col-span-2 min-w-0 text-ink-soft lg:order-none lg:col-span-1">
                      {row.summary ? (
                        <>
                          {plural(row.summary.invoices.count, "Beleg", "Belege")} <span className="num">{formatMoney(row.summary.invoices.grossCents)}</span> · {plural(row.summary.payments.count, "Zahlung", "Zahlungen")} · {plural(row.summary.expenses.count, "Ausgabe", "Ausgaben")}
                          {row.summary.checks.failed > 0 && <span className="text-red"> · {plural(row.summary.checks.failed, "Prüffehler", "Prüffehler")}</span>}
                        </>
                      ) : (
                        "–"
                      )}
                    </span>
                    <span className="order-2 text-right lg:order-none">
                      {own && row.fileAvailable && row.fileId ? (
                        <a href={`/api/dateien/${row.fileId}?download=1`} className="btn btn-quiet btn-sm -my-1" aria-label={`Export vom ${formatInstant(row.createdAt)} herunterladen`}>
                          <Icon name="download" size={13} /> ZIP <span className="num text-ink-mute">{formatSize(row.sizeBytes)}</span>
                        </a>
                      ) : (
                        <span className="text-xs text-ink-mute">{row.fileAvailable ? "nur für die erstellende Person" : "Datei entfernt"}</span>
                      )}
                    </span>
                  </li>
                );
              })}
            </ul>
            <Pagination page={page} pageSize={LOG_SIZE} total={log.total} hrefFor={(p) => `${hrefWith(BASE, params, { seite: p, erstellt: null })}#protokoll`} />
          </>
        )}
      </section>
    </div>
  );
}
