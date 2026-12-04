import "server-only";
import Link from "next/link";
import type { Prisma } from "@/generated/prisma/client";
import { companyScope, orderScope } from "@/lib/access";
import { formatDay, formatInstant, parseDay } from "@/lib/dates";
import { db } from "@/lib/db";
import { CHANGE_STATUS, COMPANY_STATUS, CONTRACT_STATUS, INVOICE_STATUS, LEAD_STATUS, ORDER_STATUS, PROOF_STATUS, QUOTE_STATUS, TASK_STATUS } from "@/lib/labels";
import { formatDuration, formatMoney, formatPercent } from "@/lib/money";
import { hasPermission, PERMISSIONS, ROLE_LABELS, type Permission, type RoleKey } from "@/lib/permissions";
import type { SessionUser } from "@/lib/session";
import { WEEKDAY_KEYS, WEEKDAY_LABELS, type WeekdayKey } from "@/lib/work-week";
import { agencyDisplayValue, agencyFieldLabel } from "@/server/settings";

// Änderungsprotokoll: Einträge aus `AuditLog` in lesbarer Form – wer, wann, was, mit dem
// vorherigen und dem neuen Wert. Dieselbe Darstellung nutzen das agenturweite Protokoll,
// der Verlauf eines Benutzerkontos und das Protokoll der Agenturdaten.

export interface AuditRow {
  id: string;
  at: Date;
  actorUserId: string | null;
  actorContactId: string | null;
  actorLabel: string | null;
  action: string;
  entityType: string;
  entityId: string;
  summary: string;
  before: unknown;
  after: unknown;
  companyId: string | null;
  orderId: string | null;
}

export interface AuditArea {
  key: string;
  label: string;
  types: string[];
  /** Eines dieser Rechte ist nötig, um Einträge des Bereichs zu lesen. */
  needs?: Permission[];
}

export const AUDIT_AREAS: AuditArea[] = [
  { key: "agentur", label: "Agentur und Dokumente", types: ["AgencySettings", "NumberSequence", "Holiday"] },
  { key: "benutzer", label: "Benutzer und Rollen", types: ["User", "Invitation"] },
  { key: "kunden", label: "Kunden und Zugänge", types: ["Company", "Contact", "AccessGrant", "BrandAsset", "BillingAddress", "KnowledgeNote"] },
  { key: "vertrieb", label: "Vertrieb und Angebote", types: ["Lead", "Quote", "QuoteVersion", "QuoteItem", "QuoteQuestion"], needs: ["sales.view", "finance.view"] },
  { key: "auftraege", label: "Aufträge", types: ["Order", "OrderItem", "Milestone", "Task", "ChangeRequest", "Deliverable", "MaterialRequest", "Briefing", "Query", "Meeting", "TimeEntry", "Absence"] },
  { key: "freigaben", label: "Freigaben", types: ["ApprovalRequest", "ProofVersion", "Proof", "ProofItem"] },
  { key: "finanzen", label: "Rechnungen und Zahlungen", types: ["Invoice", "Payment", "PaymentPromise", "Reminder", "Expense"], needs: ["finance.view"] },
  { key: "vertraege", label: "Verträge", types: ["Contract", "ContractChange"], needs: ["finance.view"] },
  { key: "katalog", label: "Leistungen und Preise", types: ["Service", "ServicePrice", "CustomerPrice", "Package", "PackageItem"], needs: ["catalog.manage", "finance.view"] },
  { key: "ablaeufe", label: "Vorlagen und Regeln", types: ["WorkflowTemplate", "BriefingTemplate", "EmailTemplate", "AutomationRule"] },
  { key: "technik", label: "E-Mail, Dateien und Integrationen", types: ["OutboxMessage", "Integration", "FileAsset", "DownloadGrant"] },
];

const AREA_OF = new Map(AUDIT_AREAS.flatMap((area) => area.types.map((type) => [type, area] as const)));
const KNOWN_TYPES = AUDIT_AREAS.flatMap((area) => area.types);

export const areaLabel = (entityType: string) => AREA_OF.get(entityType)?.label ?? "Sonstiges";

/** Bereiche, die jemand lesen darf. */
export function visibleAreas(user: SessionUser): AuditArea[] {
  return AUDIT_AREAS.filter((area) => !area.needs || area.needs.some((p) => hasPermission(user, p)));
}

/** Filter auf einen Bereich; „sonstiges“ fasst alles zusammen, was keinem Bereich zugeordnet ist. */
export function areaFilter(key: string | undefined): Prisma.AuditLogWhereInput | null {
  if (!key) return null;
  if (key === "sonstiges") return { entityType: { notIn: KNOWN_TYPES } };
  const area = AUDIT_AREAS.find((a) => a.key === key);
  return area ? { entityType: { in: area.types } } : null;
}

const unrestricted = (where: object) => Object.keys(where).length === 0;

/**
 * Was jemand im Protokoll lesen darf: Bereiche mit Preisen und Beträgen nur mit dem passenden
 * Recht, Einträge zu Kunden und Aufträgen nur im eigenen Zugriffsbereich.
 */
export async function auditScope(user: SessionUser): Promise<Prisma.AuditLogWhereInput> {
  const and: Prisma.AuditLogWhereInput[] = [];
  const hidden = AUDIT_AREAS.filter((area) => area.needs && !area.needs.some((p) => hasPermission(user, p))).flatMap((area) => area.types);
  if (hidden.length) and.push({ entityType: { notIn: hidden } });
  const orderWhere = orderScope(user);
  if (!unrestricted(orderWhere)) {
    const orders = await db.order.findMany({ where: orderWhere, select: { id: true } });
    and.push({ OR: [{ orderId: null }, { orderId: { in: orders.map((o) => o.id) } }] });
  }
  const companyWhere = companyScope(user);
  if (!hasPermission(user, "customers.view")) and.push({ OR: [{ companyId: null }, { orderId: { not: null } }] });
  else if (!unrestricted(companyWhere)) {
    const companies = await db.company.findMany({ where: companyWhere, select: { id: true } });
    and.push({ OR: [{ companyId: null }, { companyId: { in: companies.map((c) => c.id) } }] });
  }
  return and.length ? { AND: and } : {};
}

export interface AuditContext {
  /** Beträge dürfen gezeigt werden. */
  finance: boolean;
  people: Map<string, string>;
  companies: Map<string, string>;
  orders: Map<string, { number: string; title: string }>;
}

/** Namen der beteiligten Personen sowie der Kunden und Aufträge, die die lesende Person sehen darf. */
export async function loadAuditContext(user: SessionUser, rows: AuditRow[]): Promise<AuditContext> {
  const userIds = new Set<string>();
  for (const row of rows) {
    if (row.actorUserId) userIds.add(row.actorUserId);
    if (row.entityType === "User") userIds.add(row.entityId);
  }
  const companyIds = [...new Set(rows.map((r) => r.companyId).filter((x): x is string => !!x))];
  const orderIds = [...new Set(rows.map((r) => r.orderId).filter((x): x is string => !!x))];
  const [people, companies, orders] = await Promise.all([
    userIds.size ? db.user.findMany({ where: { id: { in: [...userIds] } }, select: { id: true, name: true } }) : [],
    companyIds.length && hasPermission(user, "customers.view") ? db.company.findMany({ where: { AND: [companyScope(user), { id: { in: companyIds } }] }, select: { id: true, name: true } }) : [],
    orderIds.length ? db.order.findMany({ where: { AND: [orderScope(user), { id: { in: orderIds } }] }, select: { id: true, number: true, title: true } }) : [],
  ]);
  return {
    finance: hasPermission(user, "finance.view"),
    people: new Map(people.map((p) => [p.id, p.name])),
    companies: new Map(companies.map((c) => [c.id, c.name])),
    orders: new Map(orders.map((o) => [o.id, { number: o.number, title: o.title }])),
  };
}

// ── Übersetzung der gespeicherten Werte ──

const EMPTY = "–";
const HIDDEN_AMOUNT = "Betrag nicht sichtbar";

const KEY_LABELS: Record<string, string> = {
  name: "Name",
  title: "Titel",
  label: "Bezeichnung",
  description: "Beschreibung",
  status: "Zustand",
  role: "Rolle",
  active: "Konto aktiv",
  email: "E-Mail-Adresse",
  phone: "Telefon",
  note: "Vermerk",
  reason: "Begründung",
  number: "Nummer",
  dueDate: "Fällig am",
  issueDate: "Belegdatum",
  date: "Datum",
  validFrom: "Gilt ab",
  validUntil: "Gilt bis",
  pattern: "Muster",
  nextValue: "Nächster Zählerstand",
  nextNumber: "Nächste Nummer",
  yearlyReset: "Jährlicher Neubeginn",
  extraPermissions: "Zusätzliche Rechte",
  deniedPermissions: "Entzogene Rechte",
  twoFactorEnabled: "Anmeldung in zwei Schritten",
  weeklyMinutes: "Wochenstunden",
  costRateCents: "Interner Kostensatz je Stunde",
  order: "Auftrag",
  orders: "Aufträge",
  holidays: "Feiertage",
  to: "Empfänger",
  logo: "Logo",
  unitPriceCents: "Preis netto",
  amountCents: "Betrag",
  netCents: "Netto",
  grossCents: "Brutto",
  taxRateBp: "Steuersatz",
  discountBp: "Rabatt",
  paymentTermDays: "Zahlungsziel",
  invitationDays: "Gültigkeit neuer Einladungen",
  assigneeId: "Zuständig",
  leadUserId: "Verantwortlich",
  visibility: "Sichtbarkeit",
  "quiet.mode": "Versandzeit",
  "quiet.weekends": "Arbeitsfreie Tage",
  "quiet.holidays": "Feiertage",
};

/** Technische Angaben, die für Leser nichts bedeuten. */
const SKIP = new Set(["logoFileId", "lockVersion", "id", "original", "tokenHash", "storageKey", "sha256"]);

const STATUS_MAPS: Record<string, Record<string, { label: string }>> = {
  Order: ORDER_STATUS,
  Invoice: INVOICE_STATUS,
  Quote: QUOTE_STATUS,
  QuoteVersion: QUOTE_STATUS,
  Task: TASK_STATUS,
  ChangeRequest: CHANGE_STATUS,
  Contract: CONTRACT_STATUS,
  Company: COMPANY_STATUS,
  Lead: LEAD_STATUS,
  ProofVersion: PROOF_STATUS,
};

function keyLabel(key: string, entityType: string): string {
  if (entityType === "AgencySettings") {
    if ((WEEKDAY_KEYS as readonly string[]).includes(key)) return WEEKDAY_LABELS[key as WeekdayKey];
    const label = agencyFieldLabel(key);
    if (label) return label;
  }
  return KEY_LABELS[key] ?? `Angabe „${key}“`;
}

function plain(value: unknown, key: string, row: AuditRow, context: AuditContext, depth = 0): string {
  if (value === null || value === undefined || value === "") return EMPTY;
  if (typeof value === "boolean") return value ? "ja" : "nein";
  if (typeof value === "number") {
    if (/Cents$/.test(key)) return context.finance ? formatMoney(value) : HIDDEN_AMOUNT;
    if (/Bp$/.test(key)) return formatPercent(value);
    if (/Minutes$/.test(key)) return formatDuration(value);
    if (/Days$/.test(key)) return `${value} ${value === 1 ? "Tag" : "Tage"}`;
    return String(value);
  }
  if (typeof value === "string") {
    if (key === "role" && value in ROLE_LABELS) return ROLE_LABELS[value as RoleKey];
    if (key === "status") return STATUS_MAPS[row.entityType]?.[value]?.label ?? value;
    if (/Id$/.test(key) && context.people.has(value)) return context.people.get(value)!;
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return formatDay(parseDay(value));
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value)) {
      const instant = new Date(value);
      if (!Number.isNaN(instant.getTime())) return /T00:00:00(\.000)?Z$/.test(value) ? formatDay(instant) : formatInstant(instant);
    }
    return value;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return "keine";
    if (key === "extraPermissions" || key === "deniedPermissions") return value.map((p) => PERMISSIONS[p as Permission]?.label ?? String(p)).join(", ");
    if (value.every((v) => v === null || typeof v !== "object")) return value.map((v) => plain(v, key, row, context, depth + 1)).join(key === "holidays" ? "\n" : ", ");
    if (depth > 0) return `${value.length} Einträge`;
    return value.map((v) => plain(v, key, row, context, depth + 1)).join("\n");
  }
  if (typeof value === "object") {
    const parts = Object.entries(value as Record<string, unknown>)
      .filter(([k, v]) => !SKIP.has(k) && v !== null && v !== "" && (depth < 1 || typeof v !== "object"))
      .map(([k, v]) => `${KEY_LABELS[k] ?? k}: ${plain(v, k, row, context, depth + 1)}`);
    return parts.length ? parts.join(" · ") : EMPTY;
  }
  return String(value);
}

function display(value: unknown, key: string, row: AuditRow, context: AuditContext): string {
  if (row.entityType === "AgencySettings" && value !== undefined) {
    const shown = agencyDisplayValue(key, value);
    if (shown !== null) return shown;
  }
  return plain(value, key, row, context);
}

const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {});

interface Line {
  key: string;
  label: string;
  before: string;
  after: string;
}

function linesOf(row: AuditRow, context: AuditContext): { lines: Line[]; mode: "change" | "new" | "old" } {
  const before = record(row.before);
  const after = record(row.after);
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((key) => !SKIP.has(key));
  const hasBefore = keys.some((key) => key in before);
  const hasAfter = keys.some((key) => key in after);
  const mode = hasBefore && hasAfter ? "change" : hasBefore ? "old" : "new";
  const lines: Line[] = [];
  for (const key of keys) {
    const line = { key, label: keyLabel(key, row.entityType), before: key in before ? display(before[key], key, row, context) : EMPTY, after: key in after ? display(after[key], key, row, context) : EMPTY };
    if (mode === "change" && line.before === line.after) continue;
    if (mode === "new" && line.after === EMPTY) continue;
    if (mode === "old" && line.before === EMPTY) continue;
    lines.push(line);
  }
  return { lines, mode };
}

/** Beträge im Satz eines Eintrags sind für Leser ohne Finanzrecht nicht bestimmt. */
const maskAmounts = (text: string) => text.replace(/-?\d{1,3}(?:\.\d{3})*(?:,\d{2})?\s?(?:€|EUR)/g, "…");

export function AuditEntries({ rows, context, showArea = true }: { rows: AuditRow[]; context: AuditContext; showArea?: boolean }) {
  return (
    <ol className="border-t border-line-strong">
      {rows.map((row) => {
        const { lines, mode } = linesOf(row, context);
        const person = (row.actorUserId && context.people.get(row.actorUserId)) || row.actorLabel || (row.actorContactId ? "Kundenkontakt" : "System");
        const company = row.companyId ? context.companies.get(row.companyId) : undefined;
        const order = row.orderId ? context.orders.get(row.orderId) : undefined;
        const single = mode !== "change";
        const collapsed = lines.length > 6;
        const table = lines.length > 0 && (
          <div className="mt-2 max-w-3xl text-sm">
            <div className={`hidden gap-x-5 pb-1 sm:grid ${single ? "sm:grid-cols-[12rem_minmax(0,1fr)]" : "sm:grid-cols-[12rem_minmax(0,1fr)_minmax(0,1fr)]"}`}>
              <span className="label">Angabe</span>
              {single ? (
                <span className="label">{mode === "new" ? "Wert" : "Bisher"}</span>
              ) : (
                <>
                  <span className="label">Vorher</span>
                  <span className="label">Neu</span>
                </>
              )}
            </div>
            {lines.map((line) => (
              <div key={line.key} className={`grid gap-x-5 border-t border-line py-1.5 ${single ? "sm:grid-cols-[12rem_minmax(0,1fr)]" : "grid-cols-2 sm:grid-cols-[12rem_minmax(0,1fr)_minmax(0,1fr)]"}`}>
                <p className={`text-ink-mute [overflow-wrap:anywhere] ${single ? "" : "col-span-2 sm:col-span-1"}`}>{line.label}</p>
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
          <li key={row.id} className="grid gap-x-8 gap-y-1 border-b border-line py-4 md:grid-cols-[10.5rem_minmax(0,1fr)]">
            <div className="flex flex-wrap items-baseline gap-x-2 md:block">
              <p className="num text-sm text-ink">
                <time dateTime={row.at.toISOString()}>{formatInstant(row.at)}</time>
              </p>
              <p className="text-sm text-ink-mute [overflow-wrap:anywhere]">{person}</p>
            </div>
            <div className="min-w-0">
              <p className="font-medium text-ink [overflow-wrap:anywhere]">{context.finance ? row.summary : maskAmounts(row.summary)}</p>
              {(showArea || company || order) && (
                <p className="flex flex-wrap gap-x-2 text-sm text-ink-mute">
                  {showArea && <span>{areaLabel(row.entityType)}</span>}
                  {company && row.companyId && (
                    <Link href={`/kunden/${row.companyId}`} className="link [overflow-wrap:anywhere]">
                      {company}
                    </Link>
                  )}
                  {order && row.orderId && (
                    <Link href={`/auftraege/${row.orderId}`} className="link [overflow-wrap:anywhere]">
                      {order.number} {order.title}
                    </Link>
                  )}
                </p>
              )}
              {collapsed ? (
                <details className="mt-1 text-sm">
                  <summary className="inline-flex list-none items-center gap-1 text-ink-mute hover:text-ink [&::-webkit-details-marker]:hidden">
                    <span className="underline decoration-line-strong underline-offset-2">{lines.length} Angaben zeigen</span>
                  </summary>
                  {table}
                </details>
              ) : (
                table
              )}
            </div>
          </li>
        );
      })}
    </ol>
  );
}
