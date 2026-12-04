import type { Metadata } from "next";
import Link from "next/link";
import { forbidden, notFound } from "next/navigation";
import { ActionButton, ActionForm, SelectField, SubmitButton } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { Explain, PageHeader, Pagination, State, type Tone } from "@/components/ui/page";
import { formatDay, formatInstant, parseDay } from "@/lib/dates";
import { db } from "@/lib/db";
import { plural } from "@/lib/format";
import { formatMoney } from "@/lib/money";
import { hrefWith, pageParam, param, type RawParams } from "@/lib/params";
import { hasPermission } from "@/lib/permissions";
import { requirePermission } from "@/lib/session";
import { IMPORT_MAX_ROWS, paymentImportLog, previewPaymentImport, type ImportPreview, type ImportRow, type ImportRowStatus } from "@/server/payment-import";
import { FinanceNav } from "../../nav";
import { commitImportAction, discardImportAction, resumeImportAction, saveMappingAction, uploadImportAction } from "./actions";

export const metadata: Metadata = { title: "Zahlungen importieren" };

const BASE = "/finanzen/zahlungen/import";
const LOG_SIZE = 10;

const ROW_STATE: Record<ImportRowStatus, { label: string; tone: Tone }> = {
  READY: { label: "Neu", tone: "info" },
  POSSIBLE_DUPLICATE: { label: "Mögliches Doppel", tone: "warn" },
  DUPLICATE: { label: "Bereits importiert", tone: "neutral" },
  OUTGOING: { label: "Kein Eingang", tone: "neutral" },
  ERROR: { label: "Fehler", tone: "bad" },
};

const BATCH_STATE: Record<string, { label: string; tone: Tone }> = {
  PREVIEW: { label: "In Prüfung", tone: "open" },
  RUNNING: { label: "Wird gebucht", tone: "warn" },
  COMMITTED: { label: "Gebucht", tone: "ok" },
};

/**
 * Prüfbarer Import von Zahlungseingängen: Datei einlesen, Spalten zuordnen, Vorschau prüfen,
 * bewusst buchen. Rechte: „Finanzen ansehen“, „Rechnungen ausstellen“ und Sicht auf alle Kunden.
 */
export default async function PaymentImportPage({ searchParams }: { searchParams: Promise<RawParams> }) {
  const user = await requirePermission("finance.finalize");
  if (!hasPermission(user, "finance.view") || !hasPermission(user, "customers.view")) forbidden();
  const params = await searchParams;
  const batchId = param(params, "stapel");
  const page = pageParam(params);

  const preview = batchId ? await previewPaymentImport(db, batchId) : null;
  if (batchId && !preview) notFound();

  return (
    <div>
      <FinanceNav />
      <Link href="/finanzen/zahlungen" className="-ml-1 mb-2 inline-flex h-8 items-center gap-1.5 rounded-sm px-1 text-sm text-ink-mute hover:text-ink">
        <Icon name="arrow-left" size={13} />
        Zahlungen
      </Link>
      <PageHeader
        title="Zahlungen importieren"
        description="Kontoumsätze als CSV-Datei einlesen, prüfen und erst dann buchen. Dieselbe Datei oder ein überlappender Auszug lässt sich wiederholen, ohne dass ein Eingang doppelt entsteht."
      />
      {preview ? preview.batch.status === "PREVIEW" ? <Review preview={preview} /> : <Outcome preview={preview} /> : <Start page={page} params={params} />}
    </div>
  );
}

// ── 1 · Datei wählen und Protokoll ─────────────────────────────────────────

async function Start({ page, params }: { page: number; params: RawParams }) {
  const log = await paymentImportLog(db, { skip: (page - 1) * LOG_SIZE, take: LOG_SIZE });
  return (
    <>
      <section className="max-w-2xl" aria-labelledby="datei">
        <h2 id="datei" className="text-md">
          1 · Datei wählen
        </h2>
        <ActionForm action={uploadImportAction} className="mt-3">
          <label className="block">
            <span className="mb-1 block text-sm font-medium text-ink-soft">CSV-Datei aus dem Online-Banking</span>
            <input type="file" name="file" accept=".csv,.txt,text/csv,text/plain" required className="input h-auto w-full py-2 file:mr-3 file:rounded-sm file:border file:border-line-input file:bg-well file:px-2.5 file:py-1 file:text-sm file:text-ink" />
          </label>
          <p className="mt-1.5 text-xs text-ink-mute">
            Höchstens {IMPORT_MAX_ROWS} Zeilen und 700 KB. Trennzeichen, Kopfzeile und Spalten werden erkannt und lassen sich im nächsten Schritt ändern. Beim Einlesen wird nichts gebucht.
          </p>
          <div className="mt-3">
            <SubmitButton pendingLabel="Datei wird gelesen …">
              Datei einlesen und prüfen
            </SubmitButton>
          </div>
        </ActionForm>
        <div className="mt-4">
          <Explain summary="So arbeitet der Import">
            <ul className="list-disc space-y-1 pl-4">
              <li>Benötigt werden eine Spalte mit dem Buchungs- oder Valutadatum und eine mit dem Betrag; Zahler und Verwendungszweck verbessern die Zuordnung.</li>
              <li>Nur Eingänge (positive Beträge) werden angeboten. Ausgänge und Zeilen mit unlesbarem Datum oder Betrag stehen im Fehlerbericht und werden nie gebucht.</li>
              <li>Zuordnungsvorschlag: zuerst Rechnungsnummern im Verwendungszweck, dann der genaue offene Betrag einer Rechnung des Zahlers. Sie entscheiden je Zeile.</li>
              <li>Jede Zeile bekommt einen Schlüssel aus Datum, Betrag, Zahler und Verwendungszweck. Was schon importiert ist, wird erkannt und übersprungen.</li>
              <li>Der Dateiinhalt wird nach dem Buchen oder Verwerfen gelöscht; es bleibt das Ergebnis je Zeile.</li>
            </ul>
          </Explain>
        </div>
      </section>

      <section className="mt-9" aria-labelledby="protokoll">
        <h2 id="protokoll" className="text-md">
          Bisherige Importe
        </h2>
        {log.total === 0 ? (
          <p className="mt-2 border-y border-line py-3 text-sm text-ink-mute">Noch keine Datei eingelesen.</p>
        ) : (
          <>
            <ul className="mt-2 border-t border-line">
              {log.rows.map((row) => {
                const state = BATCH_STATE[row.status] ?? { label: row.status, tone: "neutral" as Tone };
                return (
                  <li key={row.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-5 gap-y-1 border-b border-line py-2.5 text-sm lg:grid-cols-[11rem_minmax(0,1.2fr)_minmax(0,1fr)_8rem]">
                    <span className="num text-ink-soft">{formatInstant(row.committedAt ?? row.createdAt)}</span>
                    <span className="order-3 col-span-2 min-w-0 lg:order-none lg:col-span-1">
                      <Link href={`${BASE}?stapel=${row.id}`} className="link font-medium [overflow-wrap:anywhere]">
                        {row.fileName}
                      </Link>
                      <span className="block text-xs text-ink-mute">{row.createdBy ?? "Unbekannt"}</span>
                    </span>
                    <span className="order-4 col-span-2 text-ink-soft lg:order-none lg:col-span-1">
                      {row.status === "COMMITTED" ? (
                        <>
                          <span className="num">{row.rowsImported}</span> gebucht · <span className="num">{row.rowsSkipped}</span> übersprungen{row.rowsFailed > 0 && <span className="text-red"> · {row.rowsFailed} fehlerhaft</span>}
                        </>
                      ) : (
                        <>{plural(row.rowsTotal, "Zeile", "Zeilen")} – noch nichts gebucht</>
                      )}
                    </span>
                    <span className="order-2 text-right lg:order-none lg:text-left">
                      <State tone={state.tone}>{state.label}</State>
                    </span>
                  </li>
                );
              })}
            </ul>
            <Pagination page={page} pageSize={LOG_SIZE} total={log.total} hrefFor={(p) => hrefWith(BASE, params, { seite: p })} />
          </>
        )}
      </section>
    </>
  );
}

// ── 2 · Zuordnung und Vorschau ─────────────────────────────────────────────

function Review({ preview }: { preview: ImportPreview }) {
  const { batch, mapping, columns, counts } = preview;
  const bookable = preview.rows.filter((r) => r.status === "READY" || r.status === "POSSIBLE_DUPLICATE");
  const others = preview.rows.filter((r) => r.status !== "READY" && r.status !== "POSSIBLE_DUPLICATE");
  const columnOptions = columns.map((name, index) => ({ value: String(index), label: `${index + 1} · ${name || "(ohne Namen)"}`.slice(0, 60) }));
  const delimiter = mapping.delimiter === ";" ? "semikolon" : mapping.delimiter === "," ? "komma" : "tab";

  return (
    <>
      <p className="mb-5 flex flex-wrap items-baseline gap-x-3 gap-y-1 border-y border-line py-2.5 text-sm">
        <span className="min-w-0 font-medium text-ink [overflow-wrap:anywhere]">{batch.fileName}</span>
        <span className="text-ink-mute">
          eingelesen {formatInstant(batch.createdAt)} · {plural(preview.rows.length, "Zeile", "Zeilen")}
        </span>
        <span className="ml-auto">
          <ActionButton action={discardImportAction} fields={{ batchId: batch.id }} className="btn btn-quiet btn-sm -my-1" confirm="Diesen Import verwerfen? Es wurde nichts gebucht; die Datei wird gelöscht.">
            Import verwerfen
          </ActionButton>
        </span>
      </p>

      {preview.sameFile && (
        <p className="notice notice-warn mb-5">
          <Icon name="alert" className="mt-0.5 flex-none" />
          <span className="min-w-0">
            Genau diese Datei wurde {preview.sameFile.committedAt ? `am ${formatInstant(preview.sameFile.committedAt)}` : "schon einmal"} gebucht. Bereits importierte Zeilen sind unten erkannt und werden nicht erneut gebucht.{" "}
            <Link href={`${BASE}?stapel=${preview.sameFile.id}`} className="link">
              Früheren Import ansehen
            </Link>
          </span>
        </p>
      )}

      <section aria-labelledby="spalten">
        <h2 id="spalten" className="text-md">
          2 · Spalten zuordnen
        </h2>
        <ActionForm action={saveMappingAction} closeOnSuccess={false} className="mt-3">
          <input type="hidden" name="batchId" value={batch.id} />
          <div className="grid grid-cols-2 gap-x-4 gap-y-3 lg:grid-cols-4">
            <SelectField label="Datum" name="date" required defaultValue={mapping.date === null ? "" : String(mapping.date)} size="sm">
              <option value="">– wählen –</option>
              {columnOptions.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </SelectField>
            <SelectField label="Betrag" name="amount" required defaultValue={mapping.amount === null ? "" : String(mapping.amount)} size="sm">
              <option value="">– wählen –</option>
              {columnOptions.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </SelectField>
            <SelectField label="Zahler" name="payer" defaultValue={mapping.payer === null ? "" : String(mapping.payer)} size="sm">
              <option value="">nicht vorhanden</option>
              {columnOptions.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </SelectField>
            <SelectField label="Verwendungszweck" name="reference" defaultValue={mapping.reference === null ? "" : String(mapping.reference)} size="sm">
              <option value="">nicht vorhanden</option>
              {columnOptions.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </SelectField>
            <SelectField label="Trennzeichen" name="delimiter" defaultValue={delimiter} size="sm">
              <option value="semikolon">Semikolon</option>
              <option value="komma">Komma</option>
              <option value="tab">Tabulator</option>
            </SelectField>
            <SelectField label="Kopfzeile" name="headerLine" defaultValue={String(mapping.headerLine)} size="sm" hint="Zeile mit den Spaltennamen">
              <option value="0">keine Kopfzeile</option>
              {Array.from({ length: Math.max(15, mapping.headerLine) }, (_, i) => i + 1).map((n) => (
                <option key={n} value={n}>
                  Zeile {n}
                </option>
              ))}
            </SelectField>
            <SelectField label="Dezimalzeichen" name="decimal" defaultValue={mapping.decimal} size="sm">
              <option value=",">Komma (1.234,56)</option>
              <option value=".">Punkt (1,234.56)</option>
            </SelectField>
            <div className="flex items-end">
              <SubmitButton className="btn btn-secondary btn-sm" pendingLabel="Wird neu berechnet …">
                Zuordnung übernehmen
              </SubmitButton>
            </div>
          </div>
        </ActionForm>

        {preview.sample.length > 0 && (
          <details className="group mt-3 text-sm">
            <summary className="inline-flex cursor-pointer list-none items-center gap-1 text-ink-mute hover:text-ink [&::-webkit-details-marker]:hidden">
              <Icon name="chevron-right" size={12} className="transition-transform group-open:rotate-90" />
              <span className="underline decoration-line-strong underline-offset-2">Erste Zeilen der Datei zeigen</span>
            </summary>
            <div className="scrollbar-thin mt-2 max-w-full overflow-x-auto border border-line">
              <table className="tbl min-w-max text-xs">
                <thead>
                  <tr>
                    {columns.map((name, index) => (
                      <th key={index}>
                        <span className="num">{index + 1}</span> {name}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {preview.sample.slice(0, 5).map((cells, r) => (
                    <tr key={r}>
                      {columns.map((_, c) => (
                        <td key={c} className="max-w-64 truncate">
                          {cells[c] ?? ""}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        )}
      </section>

      <section className="mt-8" aria-labelledby="vorschau">
        <h2 id="vorschau" className="text-md">
          3 · Vorschau prüfen und buchen
        </h2>
        {!preview.mappingComplete ? (
          <p className="notice notice-warn mt-3">
            <Icon name="alert" className="mt-0.5 flex-none" />
            <span>Datum und Betrag konnten nicht erkannt werden. Bitte ordnen Sie oben beide Spalten zu.</span>
          </p>
        ) : (
          <>
            <p className="mt-1 text-sm text-ink-soft">
              <span className="num font-medium text-ink">{counts.ready}</span> neu über <span className="num font-medium text-ink">{formatMoney(preview.readyCents)}</span>
              {counts.possible > 0 && (
                <>
                  {" "}
                  · <span className="num font-medium text-amber">{counts.possible}</span> mögliche Doppel
                </>
              )}{" "}
              · <span className="num">{counts.duplicate}</span> bereits importiert · <span className="num">{counts.outgoing}</span> kein Eingang
              {counts.error > 0 && (
                <>
                  {" "}
                  · <span className="num font-medium text-red">{counts.error}</span> mit Fehler
                </>
              )}
            </p>

            {bookable.length === 0 ? (
              <p className="notice notice-info mt-3">
                <Icon name="info" className="mt-0.5 flex-none" />
                <span className="min-w-0">
                  {counts.duplicate > 0 ? "Alle Eingänge dieser Datei sind bereits importiert – es gibt nichts zu buchen." : "Die Datei enthält keinen Zahlungseingang, der sich buchen lässt."} Sie können den Import oben verwerfen.
                </span>
              </p>
            ) : (
              <ActionForm action={commitImportAction} className="mt-3" confirm="Ausgewählte Zahlungseingänge jetzt buchen? Zugeordnete Beträge mindern den offenen Betrag der Rechnungen.">
                <input type="hidden" name="batchId" value={batch.id} />
                <ul className="border-t border-line-strong">
                  {bookable.map((row) => (
                    <BookableRow key={row.line} row={row} />
                  ))}
                </ul>
                <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2">
                  <SubmitButton pendingLabel="Wird gebucht …">Ausgewählte Eingänge buchen</SubmitButton>
                  <p className="min-w-0 text-sm text-ink-mute">Gebucht wird nur, was angehakt ist. Ohne Haken bei „zuordnen“ bleibt der Eingang frei und lässt sich unter „Zahlungen“ zuordnen.</p>
                </div>
              </ActionForm>
            )}

            {others.length > 0 && (
              <div className="mt-7">
                <h3 className="text-base font-semibold">Wird nicht gebucht</h3>
                <ul className="mt-2 border-t border-line">
                  {others.map((row) => (
                    <li key={row.line} className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-0.5 border-b border-line py-2 text-sm lg:grid-cols-[4.5rem_6rem_minmax(0,1fr)_8rem_minmax(0,1fr)]">
                      <span className="num order-1 text-ink-mute lg:order-none">Zeile {row.line}</span>
                      <span className="num order-3 text-ink-mute lg:order-none">{row.date ? formatDay(row.date) : "–"}</span>
                      <span className="order-4 col-span-2 min-w-0 [overflow-wrap:anywhere] lg:order-none lg:col-span-1">
                        {row.payer || <span className="text-ink-mute">ohne Zahler</span>}
                        {row.reference && <span className="block text-xs text-ink-mute">{row.reference}</span>}
                      </span>
                      <span className="num order-2 text-right lg:order-none">{row.amountCents === null ? "–" : formatMoney(row.amountCents)}</span>
                      <span className="order-5 col-span-2 min-w-0 lg:order-none lg:col-span-1">
                        <State tone={ROW_STATE[row.status].tone}>{ROW_STATE[row.status].label}</State>
                        <span className={`block text-xs [overflow-wrap:anywhere] ${row.status === "ERROR" ? "text-red" : "text-ink-mute"}`}>
                          {row.message}
                          {row.existing && ` Eingang vom ${formatDay(row.existing.receivedOn)} über ${formatMoney(row.existing.amountCents)}.`}
                        </span>
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </>
        )}
      </section>
    </>
  );
}

function BookableRow({ row }: { row: ImportRow }) {
  const suggested = row.suggestion.reduce((sum, s) => sum + s.amountCents, 0);
  const rest = (row.amountCents ?? 0) - suggested;
  const possible = row.status === "POSSIBLE_DUPLICATE";
  return (
    <li className="grid grid-cols-[auto_minmax(0,1fr)_auto] gap-x-3 gap-y-1 border-b border-line py-3 lg:grid-cols-[auto_6rem_minmax(0,1fr)_8rem_minmax(0,1.1fr)]">
      <input type="checkbox" name="lines[]" value={row.line} defaultChecked={!possible} className="check mt-[3px]" aria-label={`Zeile ${row.line} buchen: ${row.payer || "ohne Zahler"}, ${formatMoney(row.amountCents)}`} />
      <span className="num text-sm text-ink-soft">{formatDay(row.date)}</span>
      <span className="order-4 col-span-2 col-start-2 min-w-0 lg:order-none lg:col-span-1 lg:col-start-auto">
        <span className="block font-medium text-ink [overflow-wrap:anywhere]">{row.payer || <span className="font-normal text-ink-mute">ohne Zahler</span>}</span>
        <span className="block text-sm text-ink-soft [overflow-wrap:anywhere]">{row.reference || <span className="text-ink-mute">ohne Verwendungszweck</span>}</span>
        <span className="block text-xs text-ink-mute">
          Zeile {row.line}
          {row.companyName ? ` · Kunde ${row.companyName}` : " · kein Kunde erkannt"}
        </span>
        {possible && (
          <span className="mt-1 block text-sm text-amber">
            {row.message}
            {row.existing && ` (${row.existing.payerName || "ohne Zahler"}, ${formatDay(row.existing.receivedOn)}, ${formatMoney(row.existing.amountCents)})`} Nur anhaken, wenn es ein weiterer Eingang ist.
          </span>
        )}
      </span>
      <span className="num order-3 text-right font-semibold lg:order-none">{formatMoney(row.amountCents)}</span>
      <div className="order-5 col-span-2 col-start-2 min-w-0 text-sm lg:order-none lg:col-span-1 lg:col-start-auto">
        {row.suggestion.length === 0 ? (
          <span className="text-ink-mute">Kein Zuordnungsvorschlag – der Eingang bleibt frei.</span>
        ) : (
          <label className="flex items-start gap-2">
            <input type="checkbox" name="alloc[]" value={row.line} defaultChecked={row.confident && !possible} className="check mt-[3px]" />
            <span className="min-w-0">
              <span className="text-ink">zuordnen:</span>{" "}
              {row.suggestion.map((s, i) => (
                <span key={s.invoiceId}>
                  {i > 0 && ", "}
                  <Link href={`/finanzen/rechnungen/${s.invoiceId}`} className="link num" target="_blank">
                    {s.number}
                  </Link>{" "}
                  <span className="num">{formatMoney(s.amountCents)}</span>
                </span>
              ))}
              <span className="block text-xs text-ink-mute [overflow-wrap:anywhere]">
                {row.suggestion[0].reason}
                {rest > 0 ? ` · ${formatMoney(rest)} bleiben frei` : ""}
                {!row.confident ? " · bitte prüfen" : ""}
              </span>
            </span>
          </label>
        )}
      </div>
    </li>
  );
}

// ── 3 · Ergebnis ───────────────────────────────────────────────────────────

function Outcome({ preview }: { preview: ImportPreview }) {
  const { batch } = preview;
  const result = preview.result ?? [];
  const imported = result.filter((r) => r.status === "IMPORTED");
  const rest = result.filter((r) => r.status !== "IMPORTED");
  const importedCents = imported.reduce((sum, r) => sum + (r.amountCents ?? 0), 0);
  const unallocated = imported.filter((r) => (r.allocatedCents ?? 0) < (r.amountCents ?? 0)).length;

  if (preview.running) {
    return (
      <div className="max-w-2xl">
        <p className="notice notice-warn">
          <Icon name="clock" className="mt-0.5 flex-none" />
          <span className="min-w-0">
            Der Import „{batch.fileName}“ wird gerade gebucht oder wurde unterbrochen. Bereits gebuchte Zeilen werden bei einer Wiederholung erkannt – es entsteht nichts doppelt.
          </span>
        </p>
        <div className="mt-3 flex flex-wrap gap-2">
          <Link href={`${BASE}?stapel=${batch.id}`} className="btn btn-secondary">
            Stand neu laden
          </Link>
          <ActionButton action={resumeImportAction} fields={{ batchId: batch.id }} className="btn btn-quiet">
            Zurück in die Vorschau holen
          </ActionButton>
        </div>
      </div>
    );
  }

  return (
    <>
      <p className="notice notice-ok mb-5">
        <Icon name="check" className="mt-0.5 flex-none" />
        <span className="min-w-0 [overflow-wrap:anywhere]">
          „{batch.fileName}“ wurde {batch.committedAt ? `am ${formatInstant(batch.committedAt)}` : ""} gebucht: <span className="num font-medium">{batch.rowsImported}</span> {batch.rowsImported === 1 ? "Eingang" : "Eingänge"}
          {imported.length > 0 && (
            <>
              {" "}
              über <span className="num font-medium">{formatMoney(importedCents)}</span>
            </>
          )}
          , <span className="num">{batch.rowsSkipped}</span> übersprungen, <span className="num">{batch.rowsFailed}</span> fehlerhaft.
        </span>
      </p>
      <div className="mb-6 flex flex-wrap gap-2">
        <Link href={unallocated > 0 ? "/finanzen/zahlungen?zuordnung=offen" : "/finanzen/zahlungen"} className="btn btn-primary">
          {unallocated > 0 ? `${plural(unallocated, "Eingang", "Eingänge")} zuordnen` : "Zu den Zahlungen"}
        </Link>
        <Link href={BASE} className="btn btn-secondary">
          Weitere Datei einlesen
        </Link>
      </div>

      {result.length === 0 ? (
        <p className="border-y border-line py-3 text-sm text-ink-mute">Das Ergebnis je Zeile ist für diesen Import nicht festgehalten.</p>
      ) : (
        <>
          {imported.length > 0 && (
            <section aria-labelledby="gebucht">
              <h2 id="gebucht" className="text-md">
                Gebucht
              </h2>
              <ul className="mt-2 border-t border-line">
                {imported.map((r) => (
                  <li key={r.line} className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-0.5 border-b border-line py-2 text-sm lg:grid-cols-[4.5rem_6rem_minmax(0,1fr)_8rem_minmax(0,1.2fr)]">
                    <span className="num order-1 text-ink-mute lg:order-none">Zeile {r.line}</span>
                    <span className="num order-3 text-ink-mute lg:order-none">{r.date ? formatDay(parseDay(r.date)) : "–"}</span>
                    <span className="order-4 col-span-2 min-w-0 [overflow-wrap:anywhere] lg:order-none lg:col-span-1">{r.payer || <span className="text-ink-mute">ohne Zahler</span>}</span>
                    <span className="num order-2 text-right font-medium lg:order-none">{formatMoney(r.amountCents ?? null)}</span>
                    <span className="order-5 col-span-2 min-w-0 text-ink-soft [overflow-wrap:anywhere] lg:order-none lg:col-span-1">{r.message}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {rest.length > 0 && (
            <section className="mt-7" aria-labelledby="bericht">
              <h2 id="bericht" className="text-md">
                Nicht gebucht
              </h2>
              <ul className="mt-2 border-t border-line">
                {rest.map((r) => (
                  <li key={r.line} className="flex flex-wrap items-baseline gap-x-4 gap-y-0.5 border-b border-line py-2 text-sm">
                    <span className="num w-18 text-ink-mute">Zeile {r.line}</span>
                    <State tone={r.status === "FAILED" ? "bad" : "neutral"}>{r.status === "FAILED" ? "Fehler" : "Übersprungen"}</State>
                    <span className={`min-w-0 [overflow-wrap:anywhere] ${r.status === "FAILED" ? "text-red" : "text-ink-soft"}`}>{r.message}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </>
      )}
    </>
  );
}
