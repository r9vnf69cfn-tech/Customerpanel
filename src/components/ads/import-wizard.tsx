"use client";

import { useId, useRef, useState, useTransition } from "react";
import { useDialog } from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/form";
import { State } from "@/components/ui/page";
import { toast } from "@/components/ui/toast";
import type { ActionResult } from "@/lib/action-types";
import { formatDay, parseDay } from "@/lib/dates";
import { formatMoney } from "@/lib/money";
import type { ImportField, ImportMapping } from "@/server/ads-data";
import { formatCount } from "./labels";
import type { ImportInspection, ImportOutcome } from "./types";

// CSV-Import in drei Schritten: Datei wählen, Zuordnung und Vorschau prüfen, übernehmen.
// Die Datei wird im Browser nur gelesen; geprüft und übernommen wird auf dem Server.

const MAX_BYTES = 3 * 1024 * 1024;
const OFFLINE = "Keine Verbindung zum Server. Die Datei bleibt ausgewählt – bitte versuchen Sie es erneut.";

interface ImportRequest {
  orderId: string;
  orderItemId: string;
  accountId: string;
  fileName: string;
  text: string;
}

interface Props {
  orderId: string;
  orderItemId: string;
  accounts: { id: string; name: string; externalId: string | null }[];
  fields: { key: ImportField; label: string; required: boolean; hint: string }[];
  inspect: (input: ImportRequest & { mapping: ImportMapping | null }) => Promise<ActionResult<ImportInspection>>;
  commit: (input: ImportRequest & { mapping: ImportMapping; skipFailed: boolean }) => Promise<ActionResult<ImportOutcome>>;
}

/** Exporte kommen als UTF-8, UTF-16 (Tabulator) oder in der Windows-Kodierung. */
async function readText(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  const utf8 = new TextDecoder("utf-8").decode(bytes);
  return utf8.includes("�") ? new TextDecoder("windows-1252").decode(bytes) : utf8;
}

const ROW_STATE = { NEW: { label: "neu", tone: "info" }, CHANGED: { label: "wird berichtigt", tone: "warn" }, SAME: { label: "bereits vorhanden", tone: "neutral" } } as const;
const day = (iso: string) => formatDay(parseDay(iso));
const lines = (n: number) => `${n.toLocaleString("de-DE")} ${n === 1 ? "Zeile" : "Zeilen"}`;

export function ImportWizard({ orderId, orderItemId, accounts, fields, inspect, commit }: Props) {
  const dialog = useDialog();
  const id = useId();
  const fileInput = useRef<HTMLInputElement>(null);
  const [accountId, setAccountId] = useState(accounts[0]?.id ?? "");
  const [file, setFile] = useState<{ name: string; text: string } | null>(null);
  const [inspection, setInspection] = useState<ImportInspection | null>(null);
  const [mapping, setMapping] = useState<ImportMapping>({});
  const [skipFailed, setSkipFailed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<ImportOutcome | null>(null);
  const [pending, startTransition] = useTransition();

  const check = (source: { name: string; text: string }, account: string, nextMapping: ImportMapping | null) =>
    startTransition(async () => {
      setError(null);
      let result: ActionResult<ImportInspection>;
      try {
        result = await inspect({ orderId, orderItemId, accountId: account, fileName: source.name, text: source.text, mapping: nextMapping });
      } catch {
        setError(OFFLINE);
        return;
      }
      if (!result.ok) {
        setError(result.error);
        return;
      }
      if (!result.data) return;
      setInspection(result.data);
      setMapping(result.data.mapping);
      setSkipFailed(false);
    });

  const choose = async (picked: File | undefined) => {
    setOutcome(null);
    setInspection(null);
    setError(null);
    if (!picked) {
      setFile(null);
      return;
    }
    if (picked.size > MAX_BYTES) {
      setFile(null);
      setError("Die Datei ist größer als 3 MB. Bitte exportieren Sie einen kürzeren Zeitraum.");
      return;
    }
    const source = { name: picked.name, text: await readText(picked) };
    setFile(source);
    check(source, accountId, null);
  };

  const remap = (field: ImportField, header: string) => {
    if (!file) return;
    const next: ImportMapping = { ...mapping };
    if (header) next[field] = header;
    else delete next[field];
    setMapping(next);
    check(file, accountId, next);
  };

  const submit = () => {
    if (!file) return;
    startTransition(async () => {
      setError(null);
      let result: ActionResult<ImportOutcome>;
      try {
        result = await commit({ orderId, orderItemId, accountId, fileName: file.name, text: file.text, mapping, skipFailed });
      } catch {
        setError(OFFLINE);
        return;
      }
      if (!result.ok) {
        setError(result.error);
        return;
      }
      if (!result.data) return;
      setOutcome(result.data);
      toast.ok(result.data.repeated ? "Diese Datei war bereits übernommen – nichts geändert." : `${lines(result.data.imported + result.data.updated)} übernommen.`);
    });
  };

  const restart = () => {
    setOutcome(null);
    setInspection(null);
    setFile(null);
    setError(null);
    if (fileInput.current) fileInput.current.value = "";
  };

  if (outcome) {
    return (
      <div>
        <p className="text-md">{outcome.repeated ? "Diese Datei war bereits übernommen." : "Die Daten sind übernommen."}</p>
        <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-base">
          <dt className="text-ink-mute">Neu angelegt</dt>
          <dd className="num">{formatCount(outcome.imported)}</dd>
          <dt className="text-ink-mute">Berichtigt</dt>
          <dd className="num">{formatCount(outcome.updated)}</dd>
          <dt className="text-ink-mute">Unverändert vorhanden</dt>
          <dd className="num">{formatCount(outcome.unchanged)}</dd>
          <dt className="text-ink-mute">Fehlerhaft, nicht übernommen</dt>
          <dd className="num">{formatCount(outcome.failed)}</dd>
        </dl>
        <p className="mt-3 text-sm text-ink-mute">
          {outcome.repeated ? "Es wurde nichts geändert und nichts doppelt angelegt." : "Jeder Tag steht je Konto und Kampagne genau einmal in den Werbedaten. Ein erneuter Import derselben Datei ändert nichts."}
        </p>
        <div className="mt-5 flex flex-wrap justify-end gap-2 border-t border-line pt-4">
          <button type="button" className="btn btn-quiet" onClick={restart}>
            Weitere Datei importieren
          </button>
          <button type="button" className="btn btn-primary" onClick={() => dialog?.close()}>
            Fertig
          </button>
        </div>
      </div>
    );
  }

  const preview = inspection?.preview ?? null;
  const shown = fields.filter((f) => f.key !== "date" && f.key !== "entity" && mapping[f.key]);
  const usable = preview ? preview.counts.fresh + preview.counts.changed + preview.counts.same : 0;
  const blocked = !preview || usable === 0 || (preview.counts.failed > 0 && !skipFailed);
  const cell = (row: NonNullable<typeof preview>["rows"][number], key: ImportField) =>
    key === "cost" ? formatMoney(row.costCents) : key === "conversionValue" ? formatMoney(row.conversionValueCents) : formatCount(key === "impressions" ? row.impressions : key === "clicks" ? row.clicks : key === "conversions" ? row.conversions : row.reach);

  return (
    <div className="space-y-5">
      <div className="grid gap-4 sm:grid-cols-2">
        {accounts.length > 1 && (
          <div>
            <label htmlFor={`${id}-account`} className="mb-1 block text-sm font-medium text-ink-soft">
              Konto
            </label>
            <select
              id={`${id}-account`}
              className="input"
              value={accountId}
              onChange={(e) => {
                setAccountId(e.target.value);
                if (file) check(file, e.target.value, inspection ? mapping : null);
              }}
            >
              {accounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                  {a.externalId ? ` (${a.externalId})` : ""}
                </option>
              ))}
            </select>
          </div>
        )}
        <div className={accounts.length > 1 ? "" : "sm:col-span-2"}>
          <label htmlFor={`${id}-file`} className="mb-1 block text-sm font-medium text-ink-soft">
            CSV-Datei
          </label>
          <input ref={fileInput} id={`${id}-file`} type="file" accept=".csv,.tsv,.txt,text/csv,text/plain" className="input h-auto py-1.5" data-autofocus onChange={(e) => void choose(e.target.files?.[0])} />
          <p className="mt-1 text-xs text-ink-mute">Bericht je Tag, am besten mit Kampagne. Höchstens 3 MB. Die Datei wird zuerst nur geprüft.</p>
        </div>
      </div>

      {pending && (
        <p className="flex items-center gap-2 text-sm text-ink-mute" role="status">
          <Spinner /> Die Datei wird geprüft …
        </p>
      )}
      {error && (
        <p className="notice notice-bad" role="alert">
          {error}
        </p>
      )}

      {inspection && file && (
        <>
          <section aria-label="Zuordnung der Spalten">
            <h3 className="label mb-2">Zuordnung der Spalten</h3>
            <div className="grid gap-x-4 gap-y-3 sm:grid-cols-2 lg:grid-cols-3">
              {fields.map((field) => (
                <div key={field.key}>
                  <label htmlFor={`${id}-map-${field.key}`} className="mb-1 flex items-baseline gap-1 text-sm font-medium text-ink-soft">
                    {field.label}
                    {field.required && (
                      <span className="text-ink-faint" aria-hidden="true">
                        *
                      </span>
                    )}
                  </label>
                  <select id={`${id}-map-${field.key}`} className="input input-sm" value={mapping[field.key] ?? ""} disabled={pending} onChange={(e) => remap(field.key, e.target.value)}>
                    <option value="">– nicht zuordnen –</option>
                    {inspection.headers.map((header) => (
                      <option key={header} value={header}>
                        {header}
                      </option>
                    ))}
                  </select>
                </div>
              ))}
            </div>
            {inspection.mappingError && (
              <p className="notice notice-warn mt-3" role="alert">
                {inspection.mappingError}
              </p>
            )}
          </section>

          {preview && (
            <section aria-label="Vorschau">
              <h3 className="label mb-2">Vorschau</h3>
              {preview.repeated && (
                <p className="notice notice-info mb-3">
                  Diese Datei wurde{preview.repeated.committedAt ? ` am ${new Date(preview.repeated.committedAt).toLocaleDateString("de-DE", { day: "2-digit", month: "2-digit", year: "numeric", timeZone: "Europe/Berlin" })}` : ""} bereits übernommen. Ein erneuter Import ändert nichts und legt nichts doppelt an.
                </p>
              )}
              <p className="text-base">
                <span className="num">{lines(preview.rowsTotal)}</span> in der Datei{preview.period ? `, ${day(preview.period.from)} bis ${day(preview.period.to)}` : ""}: <span className="num">{preview.counts.fresh}</span> neu · <span className="num">{preview.counts.changed}</span> werden berichtigt · <span className="num">{preview.counts.same}</span> bereits vorhanden ·{" "}
                <span className={preview.counts.failed ? "font-semibold text-red" : ""}>
                  <span className="num">{preview.counts.failed}</span> fehlerhaft
                </span>
                {preview.counts.skipped > 0 && (
                  <>
                    {" "}
                    · <span className="num">{preview.counts.skipped}</span> Summenzeile{preview.counts.skipped === 1 ? "" : "n"} übersprungen
                  </>
                )}
              </p>
              <ul className="mt-1 space-y-0.5 text-sm text-ink-mute">
                {preview.counts.emptyValues > 0 && <li>{preview.counts.emptyValues.toLocaleString("de-DE")} leere Zellen bleiben unbekannt – sie werden nicht als 0 gespeichert und überschreiben keine vorhandenen Werte.</li>}
                {preview.counts.rounded > 0 && <li>{preview.counts.rounded.toLocaleString("de-DE")} Dezimalwerte bei Zählwerten werden auf ganze Zahlen gerundet.</li>}
                {!mapping.entity && <li>Ohne Kampagnenspalte gelten die Werte je Tag für das ganze Konto.</li>}
              </ul>

              {preview.rows.length > 0 && (
                <div className="scrollbar-thin mt-3 max-h-64 overflow-auto rounded-sm border border-line">
                  <table className="tbl min-w-[36rem] text-sm">
                    <thead>
                      <tr>
                        <th className="w-14">Zeile</th>
                        <th>Tag</th>
                        {mapping.entity && <th>Kampagne</th>}
                        {shown.map((f) => (
                          <th key={f.key} className="text-right">
                            {f.label}
                          </th>
                        ))}
                        <th>Stand</th>
                      </tr>
                    </thead>
                    <tbody>
                      {preview.rows.map((row) => (
                        <tr key={row.line}>
                          <td className="num text-ink-mute">{row.line}</td>
                          <td className="num">{day(row.date)}</td>
                          {mapping.entity && <td className="[overflow-wrap:anywhere]">{row.entityLabel ?? "–"}</td>}
                          {shown.map((f) => (
                            <td key={f.key} className="num text-right">
                              {cell(row, f.key)}
                            </td>
                          ))}
                          <td>
                            <State tone={ROW_STATE[row.state].tone}>{ROW_STATE[row.state].label}</State>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {preview.moreRows > 0 && <p className="mt-1 text-xs text-ink-mute">… und {lines(preview.moreRows)} weitere.</p>}

              {preview.errors.length > 0 && (
                <div className="mt-4">
                  <h4 className="text-sm font-semibold text-red">Fehlerbericht</h4>
                  <ul className="scrollbar-thin mt-1 max-h-40 space-y-0.5 overflow-y-auto text-sm">
                    {preview.errors.map((issue) => (
                      <li key={issue.line} className="grid grid-cols-[4.5rem_1fr] gap-2">
                        <span className="num text-ink-mute">Zeile {issue.line}</span>
                        <span className="[overflow-wrap:anywhere]">{issue.message}</span>
                      </li>
                    ))}
                  </ul>
                  {preview.moreErrors > 0 && <p className="mt-1 text-xs text-ink-mute">… und {lines(preview.moreErrors)} weitere mit Fehlern.</p>}
                  <label className="mt-3 flex items-start gap-2 text-base">
                    <input type="checkbox" className="check mt-0.5" checked={skipFailed} onChange={(e) => setSkipFailed(e.target.checked)} />
                    <span>Fehlerhafte Zeilen auslassen und nur die {lines(usable)} ohne Fehler übernehmen</span>
                  </label>
                </div>
              )}
              {usable === 0 && <p className="notice notice-warn mt-3">Keine Zeile lässt sich übernehmen. Bitte prüfen Sie die Zuordnung und den Fehlerbericht.</p>}
            </section>
          )}
        </>
      )}

      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line pt-4">
        <button type="button" className="btn btn-quiet" onClick={() => dialog?.close()}>
          Abbrechen
        </button>
        <button type="button" className="btn btn-primary" disabled={blocked || pending} onClick={submit}>
          {pending && preview ? <Spinner /> : null}
          {!preview ? "Daten übernehmen" : preview.repeated ? "Erneut übernehmen" : preview.counts.fresh + preview.counts.changed > 0 ? `${lines(preview.counts.fresh + preview.counts.changed)} übernehmen` : "Unveränderte Datei übernehmen"}
        </button>
      </div>
    </div>
  );
}
