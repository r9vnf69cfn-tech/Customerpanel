import type { ReactNode } from "react";
import { Field, SelectField, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { FORMATS, SLOT_LABEL, type FormatKey, type SlotState } from "@/lib/creative-pipeline";
import { formatDay, isoDay } from "@/lib/dates";
import { formatMoneyPlain } from "@/lib/money";

// Gemeinsame Bausteine des Arbeitsbereichs – ohne Zustand, für Server- und Browserkomponenten.

export const fileUrl = (id: string) => `/api/dateien/${id}`;

/** Zahl mit Tausenderpunkten; fehlende Werte bleiben „–“, nie 0. */
export function count(value: number | null | undefined): string {
  return value === null || value === undefined ? "–" : value.toLocaleString("de-DE");
}

interface MediaFile {
  id: string;
  originalName: string;
  mimeType: string;
}

/**
 * Das tatsächliche Motiv im Seitenverhältnis seines Formats. Die Datei kommt aus der geprüften
 * Auslieferung; ohne Datei bleibt die Fläche leer und sagt, was fehlt.
 */
export function MotifMedia({ file, ratio = "1:1", empty = "Noch keine Fassung", controls, plain, className }: { file: MediaFile | null; ratio?: "1:1" | "9:16"; empty?: ReactNode; controls?: boolean; /** Kleine Vorschau ohne Kennzeichnung „Video“. */ plain?: boolean; className?: string }) {
  const shape = ratio === "9:16" ? "aspect-[9/16]" : "aspect-square";
  if (!file) {
    return (
      <div className={`flex ${shape} w-full items-center justify-center rounded-sm border border-dashed border-line-strong px-2 text-center text-xs text-ink-mute ${className ?? ""}`}>{empty}</div>
    );
  }
  const video = file.mimeType.startsWith("video/");
  return (
    <div className={`relative ${shape} w-full overflow-hidden rounded-sm border border-line bg-well ${className ?? ""}`}>
      {video ? (
        controls ? (
          <video src={fileUrl(file.id)} controls preload="metadata" className="h-full w-full bg-ink object-contain" aria-label={file.originalName} />
        ) : (
          <>
            <video src={fileUrl(file.id)} preload="metadata" muted playsInline className="h-full w-full object-cover" aria-label={file.originalName} />
            {!plain && (
              <span className="absolute bottom-1.5 left-1.5 flex h-5 items-center gap-1 rounded-xs bg-ink px-1.5 text-2xs font-semibold text-paper">
                <Icon name="play" size={9} /> Video
              </span>
            )}
          </>
        )
      ) : (
        // Private Datei aus der geprüften Route – bewusst ohne Bildoptimierung.
        // eslint-disable-next-line @next/next/no-img-element
        <img src={fileUrl(file.id)} alt={file.originalName} loading="lazy" className="h-full w-full object-cover" />
      )}
    </div>
  );
}

const MARK: Record<string, string> = { ok: "bg-green", warn: "bg-amber-mark", bad: "bg-red", info: "bg-cobalt", open: "border border-ink-mute", neutral: "bg-line-strong" };

/** Feed, Story und Reel eines Motivs in einer Zeile: was liegt vor, was fehlt, worauf wird gewartet. */
export function SlotMarks({ slots, className }: { slots: { key: FormatKey; state: SlotState }[]; className?: string }) {
  return (
    <ul className={`flex flex-wrap gap-x-3 gap-y-0.5 text-xs ${className ?? ""}`}>
      {slots
        .filter((s) => s.state !== "UNPLANNED")
        .map((s) => {
          const label = SLOT_LABEL[s.state];
          return (
            <li key={s.key} className={`inline-flex items-baseline gap-1.5 ${s.state === "MISSING" || s.state === "CHANGES" ? "text-red" : s.state === "AT_CLIENT" ? "text-amber" : "text-ink-soft"}`}>
              <span aria-hidden="true" className={`inline-block h-1.5 w-1.5 flex-none translate-y-[-1px] rounded-[1px] ${MARK[label.tone]}`} />
              {FORMATS.find((f) => f.key === s.key)!.label} {label.label}
            </li>
          );
        })}
    </ul>
  );
}

export interface CreativeDefaults {
  title: string;
  hook: string;
  message: string;
  offer: string;
  cta: string;
  audience: string;
  formats: string[];
  script: string;
  notes: string;
  assigneeId: string | null;
  dueDate: Date | null;
  creatorContract: { id: string } | null;
  usageRightsUntil: Date | null;
  slots: { key: FormatKey; proofId: string | null }[];
}

/** Felder eines Motivs: Name, die sechs Merkmale einer Variante, Formate, Zuständigkeit und Rechte. */
export function CreativeFields({ creative, team, contracts, suggestions }: { creative?: CreativeDefaults; team: { id: string; name: string }[]; contracts: { id: string; name: string; kind: string }[]; suggestions?: Record<string, string[]> }) {
  const planned = new Set(creative ? creative.formats.map((f) => f.toLowerCase().slice(0, 4)) : ["feed", "stor"]);
  const list = (key: string) => (suggestions?.[key]?.length ? `vorschlag-${key}` : undefined);
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <Field label="Name des Motivs" name="title" defaultValue={creative?.title} required maxLength={120} className="sm:col-span-2" data-autofocus />
      <Field label="Hook" name="hook" defaultValue={creative?.hook} maxLength={300} list={list("hook")} hint="Der erste Satz oder das erste Bild." />
      <Field label="Botschaft" name="message" defaultValue={creative?.message} maxLength={500} list={list("message")} />
      <Field label="Angebot" name="offer" defaultValue={creative?.offer} maxLength={300} list={list("offer")} />
      <Field label="Handlungsaufforderung" name="cta" defaultValue={creative?.cta} maxLength={120} list={list("cta")} />
      <Field label="Zielgruppe" name="audience" defaultValue={creative?.audience} maxLength={300} list={list("audience")} className="sm:col-span-2" />
      {Object.entries(suggestions ?? {}).map(([key, values]) =>
        values.length ? (
          <datalist key={key} id={`vorschlag-${key}`}>
            {values.map((v) => (
              <option key={v} value={v} />
            ))}
          </datalist>
        ) : null,
      )}
      <fieldset className="sm:col-span-2">
        <legend className="mb-1 text-sm font-medium text-ink-soft">Geplante Formate</legend>
        <div className="flex flex-wrap gap-x-5 gap-y-2">
          {FORMATS.map((f) => {
            const fixed = !!creative?.slots.find((s) => s.key === f.key)?.proofId;
            return (
              <label key={f.key} className="flex items-center gap-2 text-base">
                <input type="checkbox" className="check" name="formats[]" value={f.value} defaultChecked={planned.has(f.value.toLowerCase().slice(0, 4))} />
                {f.label} <span className="num text-xs text-ink-mute">{f.ratio}</span>
                {fixed && <span className="text-xs text-ink-mute">(Fassung vorhanden)</span>}
              </label>
            );
          })}
        </div>
      </fieldset>
      <TextArea label="Skript" name="script" defaultValue={creative?.script} rows={4} maxLength={8000} className="sm:col-span-2" />
      <SelectField label="Zuständig" name="assigneeId" defaultValue={creative?.assigneeId ?? ""}>
        <option value="">Niemand</option>
        {team.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name}
          </option>
        ))}
      </SelectField>
      <Field label="Fällig am" name="dueDate" type="date" defaultValue={isoDay(creative?.dueDate)} />
      <SelectField label="Vertrag (Creator, Produktion)" name="creatorContractId" defaultValue={creative?.creatorContract?.id ?? ""} hint="Die Nutzungsrechte des Vertrags gelten dann auch für dieses Motiv.">
        <option value="">Kein Vertrag</option>
        {contracts.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name} ({c.kind})
          </option>
        ))}
      </SelectField>
      <Field label="Nutzungsrechte bis" name="usageRightsUntil" type="date" defaultValue={isoDay(creative?.usageRightsUntil)} hint="Leer = unbefristet oder nicht hinterlegt." />
      <TextArea label="Interne Notiz" name="notes" defaultValue={creative?.notes} rows={2} maxLength={4000} className="sm:col-span-2" />
    </div>
  );
}

export interface ResultDefaults {
  id: string;
  from: Date;
  to: Date;
  impressions: number | null;
  reach: number | null;
  clicks: number | null;
  costCents: number | null;
  conversions: number | null;
  conversionValueCents: number | null;
}

/** Ergebnis eines Zeitraums. Leere Felder bleiben unbekannt. */
export function ResultFields({ row, today }: { row?: ResultDefaults; today: Date }) {
  const value = (n: number | null | undefined) => (n === null || n === undefined ? "" : String(n));
  return (
    <div className="grid grid-cols-2 gap-4">
      <Field label="Von" name="from" type="date" defaultValue={isoDay(row?.from)} max={isoDay(today)} required data-autofocus />
      <Field label="Bis" name="to" type="date" defaultValue={isoDay(row?.to)} max={isoDay(today)} required />
      <Field label="Kosten in €" name="cost" inputMode="decimal" defaultValue={formatMoneyPlain(row?.costCents)} hint="Ausgaben im Werbekonto." />
      <Field label="Impressionen" name="impressions" inputMode="numeric" defaultValue={value(row?.impressions)} />
      <Field label="Reichweite" name="reach" inputMode="numeric" defaultValue={value(row?.reach)} />
      <Field label="Klicks" name="clicks" inputMode="numeric" defaultValue={value(row?.clicks)} />
      <Field label="Conversions" name="conversions" inputMode="numeric" defaultValue={value(row?.conversions)} />
      <Field label="Conversion-Wert in €" name="conversionValue" inputMode="decimal" defaultValue={formatMoneyPlain(row?.conversionValueCents)} />
      <p className="col-span-2 text-xs text-ink-mute">Leere Felder bleiben unbekannt und werden als „–“ gezeigt, nicht als 0. Quelle des Eintrags: von Hand gepflegt.</p>
    </div>
  );
}

/** Nutzungsrechte eines Motivs in einem Satz. */
export function rightsText(creative: { rightsEnd: Date | null; rightsDaysLeft: number | null; rightsExpired: boolean }): { text: string; tone: "ok" | "warn" | "bad" | "neutral" } {
  if (!creative.rightsEnd) return { text: "unbefristet oder nicht hinterlegt", tone: "neutral" };
  if (creative.rightsExpired) return { text: `abgelaufen am ${formatDay(creative.rightsEnd)}`, tone: "bad" };
  return { text: `bis ${formatDay(creative.rightsEnd)}`, tone: (creative.rightsDaysLeft ?? 999) <= 30 ? "warn" : "ok" };
}
