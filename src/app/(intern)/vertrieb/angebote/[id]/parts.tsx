import Link from "next/link";
import type { ReactNode } from "react";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { ActionForm, Field, SelectField, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { State, type Tone } from "@/components/ui/page";
import { formatDay, formatInstant, isoDay, relativeDay } from "@/lib/dates";
import { BILLING_MODE, LEAD_STATUS, ORDER_STATUS, labelOf } from "@/lib/labels";
import { formatDuration, formatMoney, formatPercent, formatQuantity, lineNet } from "@/lib/money";
import { quoteCosting, quoteTotals, type CalcItem } from "@/lib/quote-calc";
import type { PriceUpdateRow } from "@/server/pricing";
import type { PaymentPlanStep } from "@/server/template-types";
import { addFreeItemAction, addPackageAction, adoptPricesAction, answerQuestionAction, saveConditionsAction, sendQuoteAction } from "./actions";
import type { VersionChange } from "./data";
import { PaymentPlanEditor } from "./payment-plan";

// Bausteine der Angebotsakte, die auf dem Server entstehen.

export function versionState(version: { status: string; validUntil: Date | null }, today: Date, withdrawn = false): { label: string; tone: Tone } {
  switch (version.status) {
    case "DRAFT":
      return { label: "Entwurf", tone: "open" };
    case "SENT":
      return version.validUntil && version.validUntil < today ? { label: "Gültigkeit abgelaufen", tone: "bad" } : { label: "Beim Kunden", tone: "warn" };
    case "ACCEPTED":
      return { label: "Angenommen", tone: "ok" };
    case "DECLINED":
      return { label: "Abgelehnt", tone: "bad" };
    default:
      return { label: withdrawn ? "Zurückgezogen" : "Abgelöst", tone: "neutral" };
  }
}

/** Umschalter zwischen den Fassungen eines Angebots (stabile Adressen). */
export function VersionNav({ quoteId, versions, currentId, today, withdrawnId }: { quoteId: string; versions: { id: string; versionNo: number; status: string; validUntil: Date | null }[]; currentId: string; today: Date; withdrawnId: string | null }) {
  if (versions.length < 2) return null;
  return (
    <nav aria-label="Fassungen des Angebots" className="mb-5 flex flex-wrap items-center gap-1 border-b border-line pb-2.5">
      {versions.map((v) => {
        const active = v.id === currentId;
        return (
          <Link
            key={v.id}
            href={`/vertrieb/angebote/${quoteId}?version=${v.versionNo}`}
            aria-current={active ? "page" : undefined}
            className={`flex h-7 items-baseline gap-2 rounded-sm px-2.5 text-sm leading-7 ${active ? "bg-ink font-medium text-paper" : "text-ink-soft hover:bg-well"}`}
          >
            <span className="num">Version {v.versionNo}</span>
            <span className={`text-xs ${active ? "text-paper/75" : "text-ink-mute"}`}>{versionState(v, today, v.id === withdrawnId).label}</span>
          </Link>
        );
      })}
    </nav>
  );
}

/**
 * Umschalter zwischen Bearbeiten und Vorschau eines Entwurfs. Steht direkt über dem Inhalt, den
 * er wechselt – Formular hier, Dokument als Blatt dort.
 */
export function ModeSwitch({ editHref, previewHref, mode }: { editHref: string; previewHref: string; mode: "edit" | "preview" }) {
  const items = [
    { href: editHref, label: "Bearbeiten", icon: "edit" as const, active: mode === "edit" },
    { href: previewHref, label: "Vorschau", icon: "eye" as const, active: mode === "preview" },
  ];
  return (
    <div role="group" aria-label="Ansicht des Entwurfs" className="inline-flex flex-none overflow-hidden rounded-sm border border-line-strong bg-white">
      {items.map((item) => (
        <Link
          key={item.label}
          href={item.href}
          scroll={false}
          aria-current={item.active ? "page" : undefined}
          className={`flex h-8 items-center gap-2 border-r border-line-strong px-3 text-sm font-medium last:border-r-0 ${item.active ? "bg-ink text-paper" : "text-ink-soft hover:bg-well"}`}
        >
          <Icon name={item.icon} size={14} />
          {item.label}
        </Link>
      ))}
    </div>
  );
}

function RailBlock({ title, children, id }: { title: string; children: ReactNode; id?: string }) {
  return (
    <section id={id} className="border-t border-line-strong pt-3">
      <h2 className="label mb-2">{title}</h2>
      {children}
    </section>
  );
}

export { RailBlock };

// ── Versand ─────────────────────────────────────────────────────────────────

export interface SendContext {
  versionId: string;
  versionNo: number;
  problems: string[];
  contact: { name: string; email: string | null; hasPortalLogin: boolean } | null;
  companyId: string;
  mayOpenCustomer: boolean;
  mail: { to: string; subject: string; body: string } | null;
  /** Fassung, die noch beim Kunden liegt und mit dem Versand abgelöst wird. */
  replacesVersionNo: number | null;
  testMode: boolean;
}

/** Was vor dem Versand noch fehlt – steht in der Randspalte und im Dialog. */
export function SendChecklist({ problems }: { problems: string[] }) {
  if (problems.length === 0) return <State tone="ok">Bereit zum Versand</State>;
  return (
    <div>
      <State tone="warn">{problems.length === 1 ? "Ein Punkt fehlt noch" : `${problems.length} Punkte fehlen noch`}</State>
      <ul className="mt-1.5 space-y-1 text-sm text-ink-soft">
        {problems.map((problem) => (
          <li key={problem} className="flex gap-2 [overflow-wrap:anywhere]">
            <span aria-hidden="true" className="text-ink-faint">
              –
            </span>
            <span className="min-w-0">{problem}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function SendDialog({ context, triggerClassName = "btn btn-primary" }: { context: SendContext; triggerClassName?: string }) {
  const { problems, contact, mail } = context;
  return (
    <Dialog
      trigger={
        <>
          <Icon name="send" size={14} /> Angebot senden
        </>
      }
      triggerClassName={triggerClassName}
      title={`Version ${context.versionNo} senden`}
      description={problems.length === 0 && contact ? `An ${contact.name}` : undefined}
      wide
    >
      {problems.length > 0 ? (
        <div>
          <p className="mb-2 text-base text-ink">Das Angebot kann noch nicht versendet werden.</p>
          <SendChecklist problems={problems} />
          <p className="mt-3 text-sm text-ink-mute">Ergänzen Sie die Angaben in der Ansicht „Bearbeiten“ und senden Sie das Angebot danach.</p>
        </div>
      ) : (
        <ActionForm action={sendQuoteAction} className="space-y-4">
          <input type="hidden" name="versionId" value={context.versionId} />
          {mail ? (
            <div>
              <p className="label mb-1.5">E-Mail an den Kunden</p>
              <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-0.5 text-sm">
                <dt className="text-ink-mute">An</dt>
                <dd className="[overflow-wrap:anywhere]">
                  {contact?.name} · {mail.to}
                </dd>
                <dt className="text-ink-mute">Betreff</dt>
                <dd className="font-medium [overflow-wrap:anywhere]">{mail.subject}</dd>
              </dl>
              <p className="prose-plain mt-2 max-h-56 overflow-y-auto rounded-sm border border-line bg-sheet px-3 py-2.5 text-sm text-ink-soft scrollbar-thin">{mail.body}</p>
            </div>
          ) : (
            <div className="notice notice-warn">
              <Icon name="alert" className="mt-0.5 flex-none" />
              <p className="min-w-0">
                {contact?.name ?? "Der Kontakt"} hat keine E-Mail-Adresse. Die Version wird eingefroren und steht als PDF bereit, es geht aber keine Nachricht hinaus – übergeben Sie das Angebot selbst.
              </p>
            </div>
          )}
          {mail && <TextArea label="Persönliche Nachricht" name="message" rows={3} maxLength={2000} hint="Optional. Wird unter dem Text der E-Mail angefügt." data-autofocus />}
          {contact && !contact.hasPortalLogin && (
            <div className="notice notice-info">
              <Icon name="info" className="mt-0.5 flex-none" />
              <p className="min-w-0">
                {contact.name} hat noch keinen Zugang zum Kundenportal. Ohne Zugang kann das Angebot dort nicht geprüft und angenommen werden.{" "}
                {context.mayOpenCustomer && (
                  <Link href={`/kunden/${context.companyId}/kontakte`} className="link">
                    Zugang in der Kundenakte einrichten
                  </Link>
                )}
              </p>
            </div>
          )}
          <ul className="space-y-1 text-sm text-ink-soft">
            <li>Mit dem Versand wird Version {context.versionNo} eingefroren: Positionen, Preise, Texte und PDF bleiben, wie sie jetzt sind. Änderungen danach entstehen als neue Version.</li>
            {context.replacesVersionNo !== null && <li>Version {context.replacesVersionNo} liegt noch beim Kunden. Sie wird damit abgelöst und kann nicht mehr angenommen werden.</li>}
            {context.testMode && mail && <li>Testbetrieb: Die E-Mail wird nicht zugestellt, sondern im Testpostfach abgelegt.</li>}
          </ul>
          <DialogActions>
            <SubmitButton pendingLabel="Wird versendet …">Angebot senden</SubmitButton>
          </DialogActions>
        </ActionForm>
      )}
    </Dialog>
  );
}

// ── Positionen hinzufügen ───────────────────────────────────────────────────

export interface PackageOption {
  id: string;
  name: string;
  description: string;
  items: { name: string; quantity: string; unit: string; optional: boolean; group: string | null; discountBp: number; archived: boolean }[];
}

export function PackageDialog({ versionId, packages }: { versionId: string; packages: PackageOption[] }) {
  return (
    <Dialog
      trigger={
        <>
          <Icon name="layers" size={14} /> Paket einfügen
        </>
      }
      triggerClassName="btn btn-secondary btn-sm"
      title="Paket einfügen"
      description="Ein Paket fügt seine Leistungen als einzelne Positionen ein. Preise gelten zum Stichtag des Angebots; danach lässt sich jede Position ändern."
      wide
    >
      {packages.length === 0 ? (
        <p className="text-sm text-ink-mute">Es ist noch kein Paket angelegt. Pakete stellen Sie unter Einstellungen › Pakete zusammen.</p>
      ) : (
        <ul className="border-t border-line-strong">
          {packages.map((pkg, index) => (
            <li key={pkg.id} className="border-b border-line py-3">
              <ActionForm action={addPackageAction} errorAsToast className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-4 gap-y-1">
                <input type="hidden" name="versionId" value={versionId} />
                <input type="hidden" name="packageId" value={pkg.id} />
                <div className="min-w-0">
                  <p className="font-medium text-ink [overflow-wrap:anywhere]">{pkg.name}</p>
                  {pkg.description && <p className="text-sm text-ink-soft [overflow-wrap:anywhere]">{pkg.description}</p>}
                  <ul className="mt-1.5 space-y-0.5 text-sm text-ink-soft">
                    {pkg.items.map((item, i) => (
                      <li key={i} className={`flex gap-2 ${item.archived ? "text-ink-mute line-through" : ""}`}>
                        <span className="num w-10 flex-none text-right text-ink-mute">{item.quantity} ×</span>
                        <span className="min-w-0 [overflow-wrap:anywhere]">
                          {item.name}
                          <span className="text-ink-mute">
                            {item.group ? ` · Variante „${item.group}“` : item.optional ? " · optional" : ""}
                            {item.discountBp > 0 ? ` · ${formatPercent(item.discountBp)} Rabatt` : ""}
                          </span>
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
                <SubmitButton className="btn btn-secondary btn-sm" pendingLabel="Fügt ein …" data-autofocus={index === 0 ? true : undefined}>
                  Einfügen
                </SubmitButton>
              </ActionForm>
            </li>
          ))}
        </ul>
      )}
    </Dialog>
  );
}

export function FreeItemDialog({ versionId }: { versionId: string }) {
  return (
    <Dialog
      trigger={
        <>
          <Icon name="edit" size={14} /> Freie Position
        </>
      }
      triggerClassName="btn btn-secondary btn-sm"
      title="Freie Position"
      description="Für Leistungen, die nicht im Katalog stehen. Menge, Einheit, Beschreibung und Rabatt ergänzen Sie danach in der Tabelle."
    >
      <ActionForm action={addFreeItemAction} resetOnSuccess className="grid gap-4 sm:grid-cols-2">
        <input type="hidden" name="versionId" value={versionId} />
        <Field label="Bezeichnung" name="title" required maxLength={200} className="sm:col-span-2" data-autofocus placeholder="z. B. Fotoshooting vor Ort" />
        <SelectField label="Art" name="kind" defaultValue="FEE" hint="Werbebudget ist nie Agenturhonorar.">
          <option value="FEE">Agenturhonorar</option>
          <option value="THIRD_PARTY">Fremdkosten</option>
          <option value="MEDIA_DIRECT">Werbebudget – Kunde zahlt direkt</option>
          <option value="MEDIA_AGENCY">Werbebudget – über die Agentur</option>
        </SelectField>
        <SelectField label="Abrechnung" name="billing" defaultValue="ONE_TIME">
          <option value="ONE_TIME">einmalig</option>
          <option value="MONTHLY">monatlich</option>
        </SelectField>
        <Field label="Einzelpreis netto" name="unitPrice" inputMode="decimal" placeholder="0,00" hint="Kann leer bleiben und später in der Tabelle stehen." />
        <div className="sm:col-span-2">
          <DialogActions>
            <SubmitButton pendingLabel="Fügt hinzu …">Position hinzufügen</SubmitButton>
          </DialogActions>
        </div>
      </ActionForm>
    </Dialog>
  );
}

// ── Preisliste ──────────────────────────────────────────────────────────────

const SOURCE_LABEL: Record<string, string> = { LIST: "Listenpreis", TIER: "Staffelpreis", CUSTOMER: "Kundenpreis", MANUAL: "manuell gesetzt", NONE: "ohne Listenpreis" };

function signed(cents: number): string {
  return `${cents > 0 ? "+" : cents < 0 ? "−" : "±"}${formatMoney(Math.abs(cents))}`;
}

/**
 * Hinweis, dass für Positionen des Entwurfs heute andere Preise gelten – mit der Prüfung der
 * Unterschiede je Position, bevor etwas übernommen wird. Nichts ändert sich ohne diese Aktion.
 */
export function PriceListNotice({
  versionId,
  lockVersion,
  rows,
  items,
  priceDate,
  today,
}: {
  versionId: string;
  lockVersion: number;
  rows: PriceUpdateRow[];
  items: (CalcItem & { unit: string })[];
  priceDate: Date;
  today: Date;
}) {
  const changed = rows.filter((row) => row.changed && row.newCents !== null);
  const regular = changed.filter((row) => !row.manual);
  if (regular.length === 0) return null;
  const byId = new Map(items.map((item) => [item.id, item]));
  const effect = (row: PriceUpdateRow) => {
    const item = byId.get(row.itemId);
    if (!item || row.newCents === null) return 0;
    return lineNet({ ...item, unitPriceCents: row.newCents }) - lineNet(item);
  };
  const before = quoteTotals(items);
  const after = quoteTotals(items.map((item) => {
    const row = regular.find((r) => r.itemId === item.id);
    return row && row.newCents !== null ? { ...item, unitPriceCents: row.newCents } : item;
  }));
  return (
    <div className="notice notice-warn mb-5">
      <Icon name="euro" className="mt-0.5 flex-none" />
      <div className="min-w-0 flex-1">
        <p className="font-medium">{regular.length === 1 ? "Für eine Position gilt heute ein anderer Preis." : `Für ${regular.length} Positionen gelten heute andere Preise.`}</p>
        <p className="mt-0.5">
          Der Entwurf rechnet mit den Preisen vom {formatDay(priceDate)}. Er bleibt dabei, bis Sie neue Preise ausdrücklich übernehmen.
        </p>
        {/* Eigene Textfarbe: Der Dialog soll die Farbe des Hinweises nicht erben. */}
        <div className="mt-2 text-ink">
          <Dialog trigger="Unterschiede prüfen" triggerClassName="btn btn-secondary btn-sm" title="Neue Preise prüfen" description={`Preise der Positionen im Entwurf (Stichtag ${formatDay(priceDate)}) gegenüber den heute gültigen Preisen (${formatDay(today)}).`} wide>
            <ActionForm action={adoptPricesAction}>
              <input type="hidden" name="versionId" value={versionId} />
              <input type="hidden" name="version" value={lockVersion} />
              <div className="hidden grid-cols-[1.25rem_minmax(0,1fr)_6.5rem_6.5rem_7rem] gap-x-3 border-b border-line-strong pb-1.5 sm:grid" aria-hidden="true">
                <span />
                <span className="label">Position</span>
                <span className="label text-right">Bisher</span>
                <span className="label text-right">Heute</span>
                <span className="label text-right">Netto-Wirkung</span>
              </div>
              <ul>
                {changed.map((row, index) => {
                  const item = byId.get(row.itemId);
                  const delta = effect(row);
                  return (
                    <li key={row.itemId} className="border-b border-line">
                      <label className="grid grid-cols-[1.25rem_minmax(0,1fr)_auto] items-start gap-x-3 gap-y-1 py-2.5 sm:grid-cols-[1.25rem_minmax(0,1fr)_6.5rem_6.5rem_7rem]">
                        <input type="checkbox" className="check mt-[3px]" name="itemIds[]" value={row.itemId} defaultChecked={!row.manual} data-autofocus={index === 0 ? true : undefined} />
                        <span className="min-w-0">
                          <span className="block font-medium text-ink [overflow-wrap:anywhere]">{row.title}</span>
                          <span className="block text-xs text-ink-mute">
                            {formatQuantity(row.quantityMilli)} {item?.unit ?? ""} · {item ? BILLING_MODE[item.billing] : ""}
                            {row.manual ? " · Preis manuell gesetzt – ohne Haken bleibt er unverändert" : ""}
                          </span>
                        </span>
                        <span className="col-start-2 row-start-2 text-sm sm:col-start-3 sm:row-start-1 sm:text-right">
                          <span className="text-ink-mute sm:hidden">Bisher </span>
                          <span className="num">{formatMoney(row.currentCents)}</span>
                          <span className="block text-xs text-ink-mute">{SOURCE_LABEL[row.currentSource] ?? row.currentSource}</span>
                        </span>
                        <span className="col-start-2 row-start-3 text-sm sm:col-start-4 sm:row-start-1 sm:text-right">
                          <span className="text-ink-mute sm:hidden">Heute </span>
                          <span className="num font-medium text-ink">{formatMoney(row.newCents)}</span>
                          <span className="block text-xs text-ink-mute">{SOURCE_LABEL[row.newSource] ?? row.newSource}</span>
                        </span>
                        <span className="num col-start-3 row-start-1 text-right text-sm font-medium text-ink sm:col-start-5">
                          {signed(delta)}
                          {item?.billing === "MONTHLY" && <span className="block text-xs font-normal text-ink-mute">je Monat</span>}
                        </span>
                      </label>
                    </li>
                  );
                })}
              </ul>
              <dl className="mt-3 grid grid-cols-[minmax(0,1fr)_auto] gap-x-6 gap-y-0.5 text-sm sm:ml-auto sm:max-w-md">
                {after.oneTime.netCents !== before.oneTime.netCents && (
                  <>
                    <dt className="text-ink-soft">Einmalig netto mit den vorgewählten Preisen</dt>
                    <dd className="num text-right">
                      {formatMoney(after.oneTime.netCents)} <span className="text-ink-mute">statt {formatMoney(before.oneTime.netCents)}</span>
                    </dd>
                  </>
                )}
                {after.monthly.netCents !== before.monthly.netCents && (
                  <>
                    <dt className="text-ink-soft">Monatlich netto mit den vorgewählten Preisen</dt>
                    <dd className="num text-right">
                      {formatMoney(after.monthly.netCents)} <span className="text-ink-mute">statt {formatMoney(before.monthly.netCents)}</span>
                    </dd>
                  </>
                )}
              </dl>
              <p className="mt-3 text-sm text-ink-mute">
                Übernommen werden nur die markierten Positionen. Positionen ohne Haken behalten ihren Preis und sind danach als manuelle Abweichung von der Liste gekennzeichnet. Der Preisstichtag des Angebots ist anschließend heute, der {formatDay(today)}.
              </p>
              <DialogActions>
                <SubmitButton pendingLabel="Übernimmt …">Neue Preise übernehmen</SubmitButton>
              </DialogActions>
            </ActionForm>
          </Dialog>
        </div>
      </div>
    </div>
  );
}

// ── Konditionen ─────────────────────────────────────────────────────────────

export interface ConditionsData {
  versionId: string;
  lockVersion: number;
  title: string;
  contactId: string | null;
  ownerId: string | null;
  validUntil: Date | null;
  desiredStart: Date | null;
  paymentTermDays: number;
  priceDate: Date;
  intro: string;
  outro: string;
  internalNote: string | null;
  plan: PaymentPlanStep[];
  oneTimeNetCents: number;
  contacts: { id: string; name: string; position: string | null; email: string | null }[];
  staff: { id: string; name: string }[];
  milestones: { key: string; title: string }[];
  defaults: { intro: string; outro: string };
  today: Date;
}

export function ConditionsForm({ data }: { data: ConditionsData }) {
  return (
    <ActionForm action={saveConditionsAction} closeOnSuccess={false} className="space-y-7">
      <input type="hidden" name="versionId" value={data.versionId} />
      <input type="hidden" name="version" value={data.lockVersion} />

      <div className="grid gap-x-4 gap-y-4 sm:grid-cols-2 lg:grid-cols-6">
        <Field label="Titel des Angebots" name="title" required maxLength={160} defaultValue={data.title} className="sm:col-span-2 lg:col-span-6" hint="Steht als Betreff im Angebot und wird der Titel des Auftrags." />
        <SelectField label="Empfänger" name="contactId" defaultValue={data.contactId ?? ""} className="lg:col-span-3" hint={data.contacts.length === 0 ? "Für diesen Kunden ist noch kein Kontakt angelegt." : undefined}>
          <option value="">Kein Empfänger gewählt</option>
          {data.contacts.map((contact) => (
            <option key={contact.id} value={contact.id}>
              {contact.name}
              {contact.position ? ` – ${contact.position}` : ""}
              {contact.email ? "" : " (ohne E-Mail)"}
            </option>
          ))}
        </SelectField>
        <SelectField label="Verantwortlich" name="ownerId" defaultValue={data.ownerId ?? ""} className="lg:col-span-3" hint="Steht im Angebot als Ansprechperson.">
          <option value="">Niemand</option>
          {data.staff.map((person) => (
            <option key={person.id} value={person.id}>
              {person.name}
            </option>
          ))}
        </SelectField>
        <Field label="Gültig bis" name="validUntil" type="date" required defaultValue={isoDay(data.validUntil)} min={isoDay(data.today)} className="lg:col-span-2" />
        <Field label="Gewünschter Start" name="desiredStart" type="date" defaultValue={isoDay(data.desiredStart)} className="lg:col-span-2" hint="Leer lassen, wenn noch offen." />
        <Field label="Zahlungsziel in Tagen" name="paymentTermDays" inputMode="numeric" required defaultValue={data.paymentTermDays} className="lg:col-span-2" hint="Ab Rechnungsdatum." />
      </div>

      <div>
        <h3 className="mb-1 text-sm font-semibold text-ink">Zahlungsplan der einmaligen Leistungen</h3>
        <p className="mb-3 text-sm text-ink-mute">Die Anteile müssen zusammen 100 % ergeben. Aus dem Plan entstehen im Auftrag die Teilrechnungen.</p>
        <PaymentPlanEditor key={JSON.stringify(data.plan)} initial={data.plan} milestones={data.milestones} oneTimeNetCents={data.oneTimeNetCents} />
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <TextArea label="Einleitung" name="intro" rows={4} maxLength={4000} defaultValue={data.intro} hint={`Folgt auf die Anrede. Leer = Standardtext: „${data.defaults.intro}“`} />
        <TextArea label="Schlusstext" name="outro" rows={4} maxLength={4000} defaultValue={data.outro} hint={`Steht unter den Summen. Leer = Standardtext: „${data.defaults.outro}“`} />
        <TextArea label="Interne Notiz" name="internalNote" rows={2} maxLength={4000} defaultValue={data.internalNote ?? ""} className="lg:col-span-2" hint="Nur für die Agentur. Erscheint weder im Angebot noch im Kundenportal." />
      </div>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <SubmitButton pendingLabel="Speichert …">Konditionen speichern</SubmitButton>
        <p className="text-sm text-ink-mute">
          Preisstichtag <span className="num">{formatDay(data.priceDate)}</span> – ändert sich nur, wenn Sie neue Preise übernehmen.
        </p>
      </div>
    </ActionForm>
  );
}

// ── Vorkalkulation ──────────────────────────────────────────────────────────

/** Interne Vorkalkulation der vorgewählten Positionen. Fehlende Kosten werden benannt, nicht als 0 gerechnet. */
export function CostingPanel({ items }: { items: CalcItem[] }) {
  const blocks = [
    { heading: "Einmalig", costing: quoteCosting(items, "ONE_TIME") },
    { heading: "Monatlich", costing: quoteCosting(items, "MONTHLY") },
  ].filter((block) => block.costing.revenueCents !== 0 || block.costing.missingItems.length > 0);
  if (blocks.length === 0) return <p className="text-sm text-ink-mute">Noch keine Position mit Honorar oder Fremdkosten in der Vorauswahl.</p>;
  return (
    <div className="space-y-4">
      {blocks.map(({ heading, costing }) => (
        <div key={heading}>
          {blocks.length > 1 && <p className="mb-1 text-sm font-semibold text-ink">{heading}</p>}
          <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-0.5 text-sm">
            <dt className="text-ink-soft">Erlös netto</dt>
            <dd className="num text-right">{formatMoney(costing.revenueCents)}</dd>
            <dt className="text-ink-soft">Geplante Zeit</dt>
            <dd className="num text-right">{costing.plannedMinutes > 0 ? formatDuration(costing.plannedMinutes) : "–"}</dd>
            <dt className="text-ink-soft">Interne Kosten</dt>
            <dd className="num text-right">{costing.incomplete && costing.internalCostCents === 0 ? "–" : formatMoney(costing.internalCostCents)}</dd>
            <dt className="text-ink-soft">Fremdkosten</dt>
            <dd className="num text-right">{costing.incomplete && costing.externalCostCents === 0 ? "–" : formatMoney(costing.externalCostCents)}</dd>
            <div className="col-span-full mt-1 grid grid-cols-subgrid border-t border-line pt-1">
              <dt className="font-semibold text-ink">Deckungsbeitrag</dt>
              <dd className="num text-right font-semibold text-ink">{costing.incomplete ? "–" : formatMoney(costing.marginCents)}</dd>
            </div>
            <dt className="text-ink-soft">Marge</dt>
            <dd className="num text-right">{costing.incomplete || costing.marginBp === null ? "–" : formatPercent(costing.marginBp)}</dd>
            <dt className="text-ink-soft">Effektiver Stundensatz</dt>
            <dd className="num text-right">{costing.incomplete || costing.effectiveHourlyCents === null ? "–" : formatMoney(costing.effectiveHourlyCents)}</dd>
          </dl>
          {costing.incomplete && (
            <div className="mt-2">
              <State tone="warn">Kosten unvollständig</State>
              <ul className="mt-1 space-y-0.5 text-sm text-ink-soft">
                {costing.missingItems.map((item, i) => (
                  <li key={i} className="[overflow-wrap:anywhere]">
                    {item.title}: <span className="font-medium">{item.missing.join(", ")} fehlt</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      ))}
      <p className="text-xs text-ink-mute">Gerechnet mit der aktuellen Vorauswahl. Werbebudget ist durchlaufend und zählt nicht mit. Zeitansatz und Kosten stehen je Position unter „Optionen und Kalkulation“.</p>
    </div>
  );
}

// ── Herkunft und Folge ──────────────────────────────────────────────────────

export function Trail({
  lead,
  quote,
  orders,
  accepted,
}: {
  lead: { id: string; companyName: string; source: string; createdAt: Date; status?: string } | null;
  quote: { number: string; versionNo: number };
  orders: { id: string; number: string; title: string; status: string }[];
  accepted: boolean;
}) {
  return (
    <ol className="space-y-2 text-sm">
      <li className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-2">
        <span className="text-ink-mute">Anfrage</span>
        {lead ? (
          <span className="min-w-0">
            <Link href={`/vertrieb/anfragen/${lead.id}`} className="link [overflow-wrap:anywhere]">
              {lead.companyName}
            </Link>
            <span className="block text-xs text-ink-mute">
              {lead.source} · {formatDay(lead.createdAt)}
              {lead.status ? ` · ${labelOf(LEAD_STATUS, lead.status)}` : ""}
            </span>
          </span>
        ) : (
          <span className="text-ink-mute">ohne Anfrage angelegt</span>
        )}
      </li>
      <li className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-2">
        <span className="text-ink-mute">Angebot</span>
        <span className="num font-medium text-ink">
          {quote.number} · Version {quote.versionNo}
        </span>
      </li>
      <li className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-2">
        <span className="text-ink-mute">Auftrag</span>
        {orders.length > 0 ? (
          <span className="min-w-0">
            {orders.map((order) => (
              <span key={order.id} className="block">
                <Link href={`/auftraege/${order.id}`} className="link num">
                  {order.number}
                </Link>
                <span className="block text-xs text-ink-mute [overflow-wrap:anywhere]">{labelOf(ORDER_STATUS, order.status)}</span>
              </span>
            ))}
          </span>
        ) : (
          <span className="text-ink-mute">{accepted ? "noch nicht angelegt" : "entsteht mit der Annahme"}</span>
        )}
      </li>
    </ol>
  );
}

// ── Rückfragen ──────────────────────────────────────────────────────────────

export interface QuestionEntry {
  id: string;
  versionNo: number;
  itemTitle: string | null;
  authorName: string;
  body: string;
  createdAt: Date;
  answer: string | null;
  answeredAt: Date | null;
}

export function Questions({ questions, mayAnswer, today, timeZone }: { questions: QuestionEntry[]; mayAnswer: boolean; today: Date; timeZone: string }) {
  if (questions.length === 0) return null;
  const open = questions.filter((q) => !q.answer).length;
  return (
    <section id="fragen" className="scroll-mt-24">
      <div className="mb-3 flex flex-wrap items-baseline gap-x-3">
        <h2 className="text-md">Rückfragen des Kunden</h2>
        {open > 0 ? <State tone="warn">{open === 1 ? "eine offen" : `${open} offen`}</State> : <span className="text-sm text-ink-mute">alle beantwortet</span>}
      </div>
      <ul className="border-t border-line-strong">
        {questions.map((question) => (
          <li key={question.id} className="border-b border-line py-3">
            <p className="label">
              Version {question.versionNo}
              {question.itemTitle ? ` · Position „${question.itemTitle}“` : " · zum gesamten Angebot"}
            </p>
            <p className="prose-plain mt-1 text-base text-ink">{question.body}</p>
            <p className="mt-0.5 text-xs text-ink-mute">
              {question.authorName} · {formatInstant(question.createdAt, timeZone)}
            </p>
            {question.answer ? (
              <div className="mt-2 border-l-2 border-line-strong pl-3">
                <p className="prose-plain text-sm text-ink-soft">{question.answer}</p>
                <p className="mt-0.5 text-xs text-ink-mute">Beantwortet am {formatInstant(question.answeredAt, timeZone)}</p>
              </div>
            ) : mayAnswer ? (
              <ActionForm action={answerQuestionAction} resetOnSuccess className="mt-2 max-w-2xl">
                <input type="hidden" name="questionId" value={question.id} />
                <TextArea label="Antwort" name="answer" rows={2} required maxLength={4000} hint="Geht per E-Mail an den Kontakt und steht im Kundenportal bei der Position." />
                <div className="mt-2">
                  <SubmitButton className="btn btn-secondary btn-sm" pendingLabel="Sendet …">
                    Antwort senden
                  </SubmitButton>
                </div>
              </ActionForm>
            ) : (
              <p className="mt-1 text-sm text-ink-mute">Noch nicht beantwortet · {relativeDay(question.createdAt, today, "since")}</p>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

// ── Änderungen zwischen Fassungen ───────────────────────────────────────────

export function Changes({ changes, previousNo }: { changes: VersionChange[]; previousNo: number }) {
  return (
    <section>
      <h2 className="mb-3 text-md">Änderungen gegenüber Version {previousNo}</h2>
      {changes.length === 0 ? (
        <p className="text-sm text-ink-mute">Die Positionen sind unverändert.</p>
      ) : (
        <ul className="border-t border-line-strong text-sm">
          {changes.map((change, i) => (
            <li key={i} className="grid grid-cols-[5.5rem_minmax(0,1fr)] gap-x-3 border-b border-line py-2">
              <span className="text-ink-mute">{change.kind === "added" ? "Neu" : change.kind === "removed" ? "Entfernt" : "Geändert"}</span>
              <span className="min-w-0">
                <span className={`block font-medium [overflow-wrap:anywhere] ${change.kind === "removed" ? "text-ink-mute line-through" : "text-ink"}`}>{change.title}</span>
                <span className="num block whitespace-normal text-ink-soft">{change.details.join(" · ")}</span>
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
