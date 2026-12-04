import "server-only";
import type { ReactNode } from "react";
import { companyScope } from "@/lib/access";
import { formatDay, formatInstant, parseDay } from "@/lib/dates";
import { db } from "@/lib/db";
import { BILLING_MODE, COST_KIND, DOMAIN, PRICING_MODEL } from "@/lib/labels";
import { formatDuration, formatMoney, formatPercent, formatQuantity } from "@/lib/money";
import { hasPermission } from "@/lib/permissions";
import type { SessionUser } from "@/lib/session";
import { DELIVERABLE_KIND_LABEL, MEDIA_PAYER_LABEL, PLAN_TRIGGER_LABEL } from "./shared";

// Änderungsprotokoll von Leistungen und Paketen: wer, wann, was – mit dem vorherigen Wert.
// Die Einträge stammen aus `AuditLog`; hier werden sie in lesbare Zeilen übersetzt.

export interface LogEntry {
  id: string;
  at: Date;
  actorUserId: string | null;
  actorLabel: string | null;
  action: string;
  summary: string;
  before: unknown;
  after: unknown;
  companyId: string | null;
}

export interface LogContext {
  /** Interne Kalkulation (Zeitansatz, Kostensatz, Fremdkosten) darf gezeigt werden. */
  margins: boolean;
  people: Map<string, string>;
  templates: Map<string, string>;
  /** Kunden, die die lesende Person sehen darf – nur deren Namen erscheinen im Protokoll. */
  companies: Set<string>;
}

/** Lädt, was zum Lesen der Einträge nötig ist: Namen der Personen und Vorlagen, sichtbare Kunden. */
export async function loadLogContext(user: SessionUser, entries: LogEntry[]): Promise<LogContext> {
  const userIds = [...new Set(entries.map((e) => e.actorUserId).filter((x): x is string => !!x))];
  const companyIds = [...new Set(entries.map((e) => e.companyId).filter((x): x is string => !!x))];
  const templateIds = new Set<string>();
  for (const entry of entries) {
    for (const side of [entry.before, entry.after]) {
      const id = side && typeof side === "object" ? (side as Record<string, unknown>).templateId : null;
      if (typeof id === "string") templateIds.add(id);
    }
  }
  const [people, templates, companies] = await Promise.all([
    userIds.length ? db.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } }) : [],
    templateIds.size ? db.workflowTemplate.findMany({ where: { id: { in: [...templateIds] } }, select: { id: true, name: true } }) : [],
    companyIds.length ? db.company.findMany({ where: { AND: [companyScope(user), { id: { in: companyIds } }] }, select: { id: true } }) : [],
  ]);
  return {
    margins: hasPermission(user, "finance.margins"),
    people: new Map(people.map((p) => [p.id, p.name])),
    templates: new Map(templates.map((t) => [t.id, t.name])),
    companies: new Set(companies.map((c) => c.id)),
  };
}

const HEADLINE: Record<string, string> = {
  "price.set": "Listenpreis festgelegt",
  "price.withdrawn": "Geplanten Listenpreis zurückgenommen",
  "customer_price.set": "Kundenpreis vereinbart",
  "customer_price.ended": "Ende des Kundenpreises festgelegt",
  "customer_price.removed": "Geplanten Kundenpreis entfernt",
  "service.created": "Leistung angelegt",
  "service.updated": "Angaben zur Leistung geändert",
  "service.deliverables": "Liefergegenstände geändert",
  "service.payment_plan": "Zahlungsplan geändert",
  "service.contract_terms": "Vertragsbedingungen geändert",
  "service.duplicated": "Als Kopie angelegt",
  "service.archived": "Leistung archiviert",
  "service.restored": "Leistung wiederhergestellt",
  "package.created": "Paket angelegt",
  "package.updated": "Name oder Beschreibung geändert",
  "package.item_added": "Position aufgenommen",
  "package.item_changed": "Position geändert",
  "package.item_removed": "Position entfernt",
  "package.duplicated": "Als Kopie angelegt",
  "package.archived": "Paket archiviert",
  "package.restored": "Paket wiederhergestellt",
};

type Formatter = (value: unknown, context: LogContext) => string;

const EMPTY = "–";
const isEmpty = (value: unknown) => value === null || value === undefined || value === "" || (Array.isArray(value) && value.length === 0);
const text: Formatter = (value) => (isEmpty(value) ? EMPTY : String(value));
const money: Formatter = (value) => (typeof value === "number" ? formatMoney(value) : EMPTY);
const quantity: Formatter = (value) => (typeof value === "number" ? formatQuantity(value) : EMPTY);
const percent: Formatter = (value) => (typeof value === "number" ? formatPercent(value) : EMPTY);
const duration: Formatter = (value) => (typeof value === "number" ? formatDuration(value) : EMPTY);
const yesNo: Formatter = (value) => (typeof value === "boolean" ? (value ? "ja" : "nein") : EMPTY);
const dayText: Formatter = (value) => (typeof value === "string" ? formatDay(parseDay(value)) : EMPTY);
const count =
  (one: string, many: string): Formatter =>
  (value) =>
    typeof value === "number" ? `${value} ${value === 1 ? one : many}` : EMPTY;
const choice =
  (labels: Record<string, string>): Formatter =>
  (value) =>
    typeof value === "string" ? (labels[value] ?? value) : EMPTY;

const tiersText: Formatter = (value) => {
  if (!Array.isArray(value) || value.length === 0) return "keine Staffel";
  return value
    .map((tier) => {
      const t = tier as { minQuantityMilli?: number; unitPriceCents?: number };
      return `ab ${formatQuantity(t.minQuantityMilli ?? 0)}: ${formatMoney(t.unitPriceCents ?? 0)}`;
    })
    .join(" · ");
};

const deliverablesText: Formatter = (value) => {
  if (!Array.isArray(value) || value.length === 0) return "keine";
  return value
    .map((entry) => {
      const d = entry as { title?: string; kind?: string; perUnit?: boolean; count?: number };
      const amount = d.perUnit ? "je Einheit 1" : `${d.count ?? 1} ×`;
      return `${amount} ${d.title ?? ""} (${DELIVERABLE_KIND_LABEL[d.kind ?? "OTHER"] ?? DELIVERABLE_KIND_LABEL.OTHER})`;
    })
    .join(" · ");
};

const planText: Formatter = (value) => {
  if (!Array.isArray(value) || value.length === 0) return "eine Rechnung bei Abschluss";
  return value
    .map((entry) => {
      const s = entry as { label?: string; percentBp?: number; trigger?: keyof typeof PLAN_TRIGGER_LABEL; offsetDays?: number };
      const due = s.trigger === "DATE" ? `${s.offsetDays ?? 0} Tage nach Auftragsstart` : s.trigger ? PLAN_TRIGGER_LABEL[s.trigger] : "";
      return `${s.label ?? ""}: ${formatPercent(s.percentBp ?? 0)} ${due}`.trim();
    })
    .join(" · ");
};

const FIELDS: Record<string, { label: string; format?: Formatter; internal?: boolean }> = {
  // Stammdaten
  name: { label: "Bezeichnung" },
  domain: { label: "Bereich", format: choice(DOMAIN) },
  description: { label: "Beschreibung" },
  exclusions: { label: "Ausschlüsse" },
  unit: { label: "Einheit" },
  pricingModel: { label: "Abrechnungsart", format: choice(PRICING_MODEL) },
  billing: { label: "Abrechnung", format: choice(BILLING_MODE) },
  costKind: { label: "Kostenart", format: choice(COST_KIND) },
  mediaPayer: { label: "Werbebudget", format: choice(MEDIA_PAYER_LABEL) },
  taxRateBp: { label: "Steuersatz", format: percent },
  minQuantityMilli: { label: "Mindestmenge", format: quantity },
  defaultQuantityMilli: { label: "Übliche Menge", format: quantity },
  includedRevisions: { label: "Enthaltene Korrekturrunden" },
  optionalByDefault: { label: "Optionale Position", format: yesNo },
  variantGroup: { label: "Variantengruppe" },
  variantLabel: { label: "Name der Variante" },
  templateId: { label: "Arbeitsvorlage", format: (value, context) => (typeof value === "string" ? (context.templates.get(value) ?? "nicht mehr vorhanden") : "keine") },
  // Interne Kalkulation
  plannedMinutes: { label: "Zeitansatz", format: duration, internal: true },
  internalCostRateCents: { label: "Interner Kostensatz je Stunde", format: money, internal: true },
  expectedExternalCostCents: { label: "Erwartete Fremdkosten", format: money, internal: true },
  // Preise
  unitPriceCents: { label: "Preis netto", format: money },
  validFrom: { label: "Gilt ab", format: dayText },
  validUntil: { label: "Gilt bis", format: (value, context) => (isEmpty(value) ? "unbefristet" : dayText(value, context)) },
  tiers: { label: "Staffel", format: tiersText },
  note: { label: "Vermerk" },
  // Bedingungen
  deliverables: { label: "Liefergegenstände", format: deliverablesText },
  paymentPlan: { label: "Zahlungsplan", format: planText },
  defaultTermMonths: { label: "Laufzeit im Angebot", format: (value, context) => (isEmpty(value) ? "unbefristet" : count("Monat", "Monate")(value, context)) },
  minTermMonths: { label: "Mindestlaufzeit", format: count("Monat", "Monate") },
  renewalMonths: { label: "Verlängerung um", format: count("Monat", "Monate") },
  noticeDays: { label: "Kündigungsfrist", format: count("Tag", "Tage") },
  billInAdvance: { label: "Im Voraus abrechnen", format: yesNo },
  includedMinutes: { label: "Enthaltene Zeit je Monat", format: (value, context) => (isEmpty(value) ? "kein Kontingent" : duration(value, context)) },
  rolloverPolicy: { label: "Nicht genutzte Zeit", format: choice({ EXPIRE: "verfällt am Monatsende", CARRY_OVER: "wird in den Folgemonat übertragen" }) },
  rolloverMaxMinutes: { label: "Höchstens übertragbar", format: (value, context) => (isEmpty(value) ? "ohne Obergrenze" : duration(value, context)) },
  overagePolicy: { label: "Mehraufwand", format: choice({ APPROVAL: "nur nach Freigabe durch den Kunden", BILL: "wird ohne Rückfrage berechnet", GOODWILL: "wird nicht berechnet (Kulanz)" }) },
  overageRateCents: { label: "Stundensatz für Mehraufwand", format: money },
  portalDisplay: { label: "Kontingent im Kundenportal", format: choice({ HOURS: "in Stunden", PERCENT: "in Prozent", HIDDEN: "nicht gezeigt" }) },
  includedServices: { label: "Enthaltene Leistungen" },
  // Paketpositionen
  quantityMilli: { label: "Menge", format: quantity },
  discountBp: { label: "Rabatt", format: percent },
  isOptional: { label: "Optional", format: yesNo },
  optionGroup: { label: "Wahlgruppe" },
};

interface Line {
  key: string;
  label: string;
  before: string;
  after: string;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/**
 * Übersetzt einen Eintrag in Zeilen. `change`: vorher und neu nebeneinander; `new`: nur der neue
 * Wert (angelegt, aufgenommen); `old`: nur der bisherige Wert (zurückgenommen, entfernt).
 * Angaben ohne Eintrag in `FIELDS` stehen im Hinweis (`notesOf`) oder sind rein technisch.
 */
function linesOf(entry: LogEntry, context: LogContext): { lines: Line[]; mode: "change" | "new" | "old"; hidden: number } {
  const before = record(entry.before);
  const after = record(entry.after);
  const order = Object.keys(FIELDS);
  const keys = [...new Set([...Object.keys(after), ...Object.keys(before)])].filter((key) => key in FIELDS).sort((a, b) => order.indexOf(a) - order.indexOf(b));
  const hasBefore = keys.some((key) => key in before);
  const hasAfter = keys.some((key) => key in after);
  const mode = hasBefore && hasAfter ? "change" : hasBefore ? "old" : "new";
  const lines: Line[] = [];
  let hidden = 0;
  for (const key of keys) {
    const field = FIELDS[key];
    if (field.internal && !context.margins) {
      hidden++;
      continue;
    }
    const format = field.format ?? text;
    const line: Line = { key, label: field.label, before: key in before ? format(before[key], context) : EMPTY, after: key in after ? format(after[key], context) : EMPTY };
    if (mode === "change" && line.before === line.after) continue;
    // Beim Anlegen und Entfernen nur zeigen, was tatsächlich angegeben war.
    const only = mode === "new" ? after[key] : before[key];
    if (mode !== "change" && (isEmpty(only) || only === false || (key === "discountBp" && only === 0))) continue;
    lines.push(line);
  }
  return { lines, mode, hidden };
}

/** Was der Eintrag außer den Zeilen sagt: betroffener Kunde, betroffene Position, Folgen. */
function notesOf(entry: LogEntry, context: LogContext): string[] {
  const before = record(entry.before);
  const after = record(entry.after);
  const notes: string[] = [];
  if (entry.companyId) {
    const company = after.company ?? before.company;
    notes.push(context.companies.has(entry.companyId) && typeof company === "string" ? `Kunde: ${company}` : "Für einen Kunden, den Sie nicht einsehen dürfen.");
  }
  const service = after.service ?? before.service;
  if (typeof service === "string") notes.push(service);
  if (typeof after.copiedFrom === "string") notes.push(`Kopie von „${after.copiedFrom}“.${entry.action === "service.duplicated" ? " Geplante Preise und Kundenpreise wurden nicht übernommen." : ""}`);
  if (entry.action === "customer_price.set" && after.endedPrevious === true) notes.push("Der bisherige Kundenpreis endet am Vortag.");
  if (Array.isArray(after.removedFromPackages) && after.removedFromPackages.length) notes.push(`Aus ${after.removedFromPackages.length === 1 ? "dem Paket" : "den Paketen"} ${after.removedFromPackages.map((name) => `„${String(name)}“`).join(", ")} entfernt.`);
  return notes;
}

/** Liste der Änderungen, die neueste zuerst. */
export function ChangeLog({ entries, context }: { entries: LogEntry[]; context: LogContext }) {
  return (
    <ol className="border-t border-line-strong">
      {entries.map((entry) => {
        const { lines, mode, hidden } = linesOf(entry, context);
        const person = (entry.actorUserId && context.people.get(entry.actorUserId)) || entry.actorLabel || "System";
        const notes = notesOf(entry, context);
        const single = mode !== "change";
        const collapsed = entry.action === "service.created" && lines.length > 4;
        const table: ReactNode = lines.length > 0 && (
          <div className="mt-2 max-w-3xl text-sm">
            <div className={`hidden gap-x-5 pb-1 sm:grid ${single ? "sm:grid-cols-[11rem_minmax(0,1fr)]" : "sm:grid-cols-[11rem_minmax(0,1fr)_minmax(0,1fr)]"}`}>
              <span className="label">Angabe</span>
              {single ? <span className="label">{mode === "new" ? "Wert" : "Bisher"}</span> : (
                <>
                  <span className="label">Vorher</span>
                  <span className="label">Neu</span>
                </>
              )}
            </div>
            {lines.map((line) => (
              <div key={line.key} className={`grid gap-x-5 border-t border-line py-1.5 ${single ? "sm:grid-cols-[11rem_minmax(0,1fr)]" : "grid-cols-2 sm:grid-cols-[11rem_minmax(0,1fr)_minmax(0,1fr)]"}`}>
                <p className={`text-ink-mute ${single ? "" : "col-span-2 sm:col-span-1"}`}>{line.label}</p>
                {mode !== "new" && (
                  <p className="min-w-0 whitespace-pre-line text-ink-soft [overflow-wrap:anywhere]">
                    {!single && <span className="mr-1.5 text-xs text-ink-faint sm:hidden">vorher</span>}
                    {line.before}
                  </p>
                )}
                {mode !== "old" && (
                  <p className="min-w-0 whitespace-pre-line text-ink [overflow-wrap:anywhere]">
                    {!single && <span className="mr-1.5 text-xs text-ink-faint sm:hidden">neu</span>}
                    {line.after}
                  </p>
                )}
              </div>
            ))}
          </div>
        );
        return (
          <li key={entry.id} className="grid gap-x-8 gap-y-1 border-b border-line py-4 md:grid-cols-[10.5rem_minmax(0,1fr)]">
            <div className="flex flex-wrap items-baseline gap-x-2 md:block">
              <p className="num text-sm text-ink">
                <time dateTime={entry.at.toISOString()}>{formatInstant(entry.at)}</time>
              </p>
              <p className="text-sm text-ink-mute [overflow-wrap:anywhere]">{person}</p>
            </div>
            <div className="min-w-0">
              <p className="font-medium text-ink">{HEADLINE[entry.action] ?? entry.summary}</p>
              {notes.map((note) => (
                <p key={note} className="text-sm text-ink-soft [overflow-wrap:anywhere]">
                  {note}
                </p>
              ))}
              {collapsed ? (
                <details className="group mt-1 text-sm">
                  <summary className="inline-flex list-none items-center gap-1 text-ink-mute hover:text-ink [&::-webkit-details-marker]:hidden">
                    <span className="underline decoration-line-strong underline-offset-2">Angaben beim Anlegen zeigen</span>
                  </summary>
                  {table}
                </details>
              ) : (
                table
              )}
              {hidden > 0 && (
                <p className="mt-1.5 text-xs text-ink-mute">
                  {hidden === 1 ? "Eine weitere Angabe betrifft" : `${hidden} weitere Angaben betreffen`} die interne Kalkulation und {hidden === 1 ? "ist" : "sind"} hier nicht aufgeführt.
                </p>
              )}
            </div>
          </li>
        );
      })}
    </ol>
  );
}
