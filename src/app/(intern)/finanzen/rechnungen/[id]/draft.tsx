import Link from "next/link";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { DocumentPreview } from "@/components/ui/document-preview";
import { ViewSwitch } from "@/components/ui/filter-bar";
import { ActionButton, ActionForm, CheckField, Field, SelectField, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { Money, Section, State } from "@/components/ui/page";
import { addDays, formatDay, formatInstant, formatPeriod, isoDay } from "@/lib/dates";
import { db } from "@/lib/db";
import { fileUrl } from "@/lib/files";
import { plural } from "@/lib/format";
import { INVOICE_TYPE } from "@/lib/labels";
import { formatMoney, formatMoneyPlain, formatPercent, formatQuantity } from "@/lib/money";
import { getAgency } from "@/lib/settings";
import { finalizeProblems } from "@/server/billing";
import { addressSnapshot, buildInvoiceDocument, recipientLines, type AddressSnapshot } from "@/server/documents/build";
import { validateEInvoice } from "@/server/documents/xrechnung";
import {
  addBillablesAction,
  addLineAction,
  deleteDraftAction,
  finalizeAction,
  rebuildDraftAction,
  refreshAddressAction,
  removeLineAction,
  updateAddressAction,
  updateAgreedLineAction,
  updateDraftAction,
  updateManualLineAction,
} from "../../actions";
import { originLabel } from "../../lib";
import { loadReadyBillables, loadRelations, type InvoiceFile, type LoadedLine } from "./data";
import { LineForm, type LineValues } from "./line-form";

// Spalten der Positionen: Pos · Leistung · Menge · Einheit · Einzelpreis · Rabatt · USt · Netto.
// Kopf, Zeilen und Summenblock verwenden dasselbe Raster, damit alle Beträge an einer Kante stehen.
const COLS = "lg:grid-cols-[2.25rem_minmax(0,1fr)_4.5rem_5.5rem_7.5rem_4.5rem_4rem_8rem]";

const ADDRESS_KEYS = ["recipient", "addressLine", "street", "zip", "city", "country", "countryCode", "email", "vatId", "leitwegId"] as const satisfies readonly (keyof AddressSnapshot)[];

export async function DraftView({ file, view }: { file: InvoiceFile; view: "bearbeiten" | "vorschau" }) {
  const { invoice, perms, user, today } = file;
  const agency = await getAgency();
  const [problems, preview, ready, relations, addresses, currentAddress] = await Promise.all([
    finalizeProblems(db, invoice.id),
    buildInvoiceDocument(db, invoice.id, { watermark: "Entwurf", issueDate: today }),
    perms.prepare && invoice.type !== "CORRECTION" ? loadReadyBillables(user, invoice.companyId) : [],
    loadRelations(invoice),
    db.billingAddress.findMany({ where: { companyId: invoice.companyId }, orderBy: [{ isDefault: "desc" }, { label: "asc" }] }),
    addressSnapshot(db, invoice.companyId, invoice.order?.billingAddressId),
  ]);
  const einvoiceIssues = agency.einvoice.enabled ? validateEInvoice({ ...preview.figures, number: preview.figures.number || "ENTWURF" }) : [];

  const base = `/finanzen/rechnungen/${invoice.id}`;
  const address = invoice.billingAddress as unknown as AddressSnapshot;
  const addressChanged = ADDRESS_KEYS.some((key) => (address[key] ?? "") !== (currentAddress[key] ?? ""));
  const items = invoice.lines.filter((l) => l.kind === "ITEM");
  const deductions = invoice.lines.filter((l) => l.kind === "DEDUCTION");
  const included = invoice.lines.filter((l) => l.kind === "INCLUDED");
  const hasAgreed = items.some((l) => l.billableItemId);
  const linePeriods = invoice.lines.some((l) => l.servicePeriodStart);
  const taxGroups = (invoice.taxBreakdown as unknown as { taxRateBp: number; netCents: number; taxCents: number }[]) ?? [];
  const dueDate = addDays(today, invoice.paymentTermDays);
  const correction = invoice.type === "CORRECTION";
  const credit = invoice.grossCents < 0;
  const taxRates = [...new Set([agency.defaultTaxRateBp, 1900, 700, 0])];
  const blank: LineValues = { title: "", description: "", quantity: correction ? "-1" : "1", unit: "Pauschal", unitPrice: "", discount: "", taxRateBp: agency.defaultTaxRateBp, periodStart: "", periodEnd: "" };
  const kindLabel = INVOICE_TYPE[invoice.type] ?? "Rechnung";

  const finalizeDialog = perms.finalize ? (
    <Dialog
      trigger={
        <>
          <Icon name="check" size={13} /> {kindLabel} ausstellen
        </>
      }
      triggerClassName="btn btn-primary"
      title={`${kindLabel} ausstellen`}
      description={`${address.recipient || invoice.company.name} · ${formatMoney(invoice.grossCents)} brutto`}
      disabled={problems.length > 0}
    >
      <ActionForm action={finalizeAction}>
        <input type="hidden" name="invoiceId" value={invoice.id} />
        <input type="hidden" name="version" value={invoice.lockVersion} />
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-5 gap-y-1 text-base">
          <dt className="text-ink-mute">Empfänger</dt>
          <dd className="[overflow-wrap:anywhere]">{recipientLines(address).join(", ")}</dd>
          <dt className="text-ink-mute">Positionen</dt>
          <dd>
            {plural(items.length, "Position", "Positionen")}
            {deductions.length > 0 ? `, ${plural(deductions.length, "Abzug", "Abzüge")} für Teilrechnungen` : ""}
          </dd>
          <dt className="text-ink-mute">Netto</dt>
          <dd className="num">{formatMoney(invoice.netCents)}</dd>
          <dt className="text-ink-mute">{credit ? "Gutschriftsbetrag" : "Rechnungsbetrag"}</dt>
          <dd className="num font-semibold">{formatMoney(invoice.grossCents)}</dd>
          <dt className="text-ink-mute">Rechnungsdatum</dt>
          <dd className="num">{formatDay(today)} (heute)</dd>
          {!credit && (
            <>
              <dt className="text-ink-mute">Fällig am</dt>
              <dd className="num">
                {formatDay(dueDate)} · {invoice.paymentTermDays} Tage
              </dd>
            </>
          )}
          <dt className="text-ink-mute">E-Rechnung</dt>
          <dd>{!agency.einvoice.enabled ? "ausgeschaltet – es entsteht nur das PDF" : einvoiceIssues.length ? `wird nicht erzeugt (${plural(einvoiceIssues.length, "Angabe fehlt", "Angaben fehlen")})` : "wird miterzeugt (XRechnung)"}</dd>
        </dl>
        <p className="mt-4 text-sm text-ink-soft">
          Mit der Ausstellung erhält der Beleg die nächste Nummer und wird mit Anschrift, Positionen, Steuerwerten und PDF festgehalten. Danach lässt er sich nicht mehr ändern – nur noch stornieren oder korrigieren.
        </p>
        <CheckField name="confirmed" label={`Ich habe Empfänger, Positionen und Beträge geprüft und stelle diese ${kindLabel} jetzt aus.`} className="mt-4" required data-autofocus />
        <DialogActions>
          <SubmitButton pendingLabel="Stellt aus …">{kindLabel} ausstellen</SubmitButton>
        </DialogActions>
      </ActionForm>
    </Dialog>
  ) : null;

  const checklist = (
    <Section title="Vor dem Ausstellen" id="pruefung">
      <ul className="space-y-1.5 text-sm">
        {problems.length === 0 ? (
          <li>
            <State tone="ok" className="whitespace-normal">Alle Pflichtangaben sind vorhanden.</State>
          </li>
        ) : (
          problems.map((problem) => (
            <li key={problem}>
              <State tone="bad" className="whitespace-normal">{problem}</State>
            </li>
          ))
        )}
        {!agency.einvoice.enabled ? (
          <li className="text-ink-mute">Die E-Rechnung ist in den Einstellungen ausgeschaltet. Es entsteht nur das PDF.</li>
        ) : einvoiceIssues.length === 0 ? (
          <li>
            <State tone="ok" className="whitespace-normal">Die E-Rechnung (XRechnung) wird miterzeugt.</State>
          </li>
        ) : (
          <li>
            <State tone="warn" className="whitespace-normal">Für die E-Rechnung fehlt noch etwas – ohne Ergänzung entsteht nur das PDF:</State>
            <ul className="mt-1 space-y-0.5 pl-4 text-ink-soft">
              {einvoiceIssues.map((issue) => (
                <li key={issue.rule + issue.message} className="[overflow-wrap:anywhere]">
                  {issue.message} <span className="num text-xs text-ink-faint">{issue.rule}</span>
                </li>
              ))}
            </ul>
          </li>
        )}
      </ul>
      {!perms.finalize && <p className="mt-3 text-sm text-ink-mute">Ausstellen dürfen nur Personen mit dem Recht „Rechnungen ausstellen“. Der Entwurf bleibt bis dahin vorbereitet.</p>}
    </Section>
  );

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <Link href="/finanzen/rechnungen" className="inline-flex items-center gap-1.5 text-sm text-ink-mute hover:text-ink">
          <Icon name="arrow-left" size={12} /> Rechnungen
        </Link>
        {perms.prepare && (
          <div className="flex flex-wrap items-center gap-1">
            {hasAgreed && (
              <ActionButton action={rebuildDraftAction} fields={{ invoiceId: invoice.id }} className="btn btn-quiet btn-sm" confirm="Positionen aus dem Auftrag neu aufbauen? Angepasste Texte vereinbarter Positionen gehen dabei verloren, freie Positionen bleiben." title="Übernimmt den aktuellen Stand der Teilrechnungen und Auftragspositionen">
                <Icon name="refresh" size={13} /> Positionen neu aufbauen
              </ActionButton>
            )}
            <ActionButton action={deleteDraftAction} fields={{ invoiceId: invoice.id }} className="btn btn-quiet btn-sm" confirm={hasAgreed ? "Entwurf verwerfen? Die enthaltenen Leistungen bleiben abrechenbar." : "Entwurf verwerfen?"}>
              <Icon name="trash" size={13} /> Entwurf verwerfen
            </ActionButton>
          </div>
        )}
      </div>

      <header className="grid gap-x-10 gap-y-4 border-b border-line-strong pb-5 lg:grid-cols-[minmax(0,1fr)_auto]">
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="label">{kindLabel}</span>
            <State tone="open">Entwurf</State>
            <span className="text-xs text-ink-mute">Die Nummer wird bei der Ausstellung vergeben.</span>
          </p>
          <h1 className="mt-1.5 text-2xl [overflow-wrap:anywhere]">
            {invoice.title} für {invoice.company.name}
          </h1>
          <p className="mt-0.5 text-md text-ink-soft [overflow-wrap:anywhere]">
            {invoice.order ? (
              <Link href={`/auftraege/${invoice.order.id}/finanzen`} className="underline decoration-line-strong underline-offset-[3px] hover:decoration-ink">
                {invoice.order.number} · {invoice.order.title}
              </Link>
            ) : (
              <span className="text-ink-mute">Ohne Bezug zu einem einzelnen Auftrag</span>
            )}
            {relations.createdBy && <span className="text-ink-mute"> · angelegt von {relations.createdBy} am {formatInstant(invoice.createdAt)}</span>}
          </p>
          {invoice.relatedInvoice && (
            <p className="mt-1 text-sm text-ink-soft">
              Korrigiert{" "}
              <Link href={`/finanzen/rechnungen/${invoice.relatedInvoice.id}`} className="link">
                {invoice.relatedInvoice.title} {invoice.relatedInvoice.number}
              </Link>{" "}
              vom {formatDay(invoice.relatedInvoice.issueDate)}.
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-end justify-between gap-x-8 gap-y-3 lg:flex-col lg:items-end lg:justify-start">
          <div className="lg:text-right">
            <p className="label">{credit ? "Gutschriftsbetrag" : "Rechnungsbetrag"}</p>
            <p className="num text-2xl font-semibold">{formatMoney(invoice.grossCents)}</p>
            <p className="num text-xs text-ink-mute">netto {formatMoney(invoice.netCents)}</p>
          </div>
          <div className="flex flex-col items-start gap-1 lg:items-end">
            {finalizeDialog}
            {problems.length > 0 && (
              <a href={view === "vorschau" ? `${base}#pruefung` : "#pruefung"} className="text-xs font-medium text-red underline decoration-red-line underline-offset-2">
                {plural(problems.length, "Angabe fehlt", "Angaben fehlen")} noch
              </a>
            )}
          </div>
        </div>
      </header>

      <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
        <ViewSwitch
          label="Ansicht des Entwurfs"
          items={[
            { href: base, label: "Bearbeiten", icon: "edit", active: view === "bearbeiten" },
            { href: `${base}?ansicht=vorschau`, label: "Vorschau", icon: "eye", active: view === "vorschau" },
          ]}
        />
        <p className="text-xs text-ink-mute">{view === "vorschau" ? "So sieht der Beleg aus. Geändert wird unter „Bearbeiten“." : "Arbeitsfläche – der Kunde sieht davon nichts, bis die Rechnung ausgestellt und bereitgestellt ist."}</p>
      </div>

      {view === "vorschau" ? (
        <div className="mt-5 grid gap-x-10 gap-y-8 xl:grid-cols-[minmax(0,1fr)_19rem]">
          <div className="min-w-0 rounded-md bg-well px-2 py-4 sm:px-6 sm:py-7">
            <DocumentPreview doc={preview.document} logoUrl={preview.document.agency.logoFileId ? fileUrl(preview.document.agency.logoFileId) : null} className="mx-auto max-w-[52rem]" />
          </div>
          <aside className="min-w-0 space-y-7">
            <div>
              <a href={`/api/dokumente/rechnung/${invoice.id}`} target="_blank" rel="noreferrer" className="btn btn-secondary">
                <Icon name="file" size={13} /> PDF-Vorschau öffnen
              </a>
              <p className="mt-1.5 text-xs text-ink-mute">Mit Wasserzeichen „Entwurf“. Das gültige PDF entsteht erst bei der Ausstellung.</p>
            </div>
            {checklist}
          </aside>
        </div>
      ) : (
        <>
          <Section
            title="Positionen"
            className="mt-6"
            actions={
              perms.prepare && (
                <>
                  {ready.length > 0 && (
                    <Dialog trigger="Abrechenbare Leistung übernehmen" triggerClassName="btn btn-secondary btn-sm" title="Abrechenbare Leistungen übernehmen" description={`Bereit zur Abrechnung für ${invoice.company.name} und noch auf keinem Beleg.`} wide>
                      <ActionForm action={addBillablesAction}>
                        <input type="hidden" name="invoiceId" value={invoice.id} />
                        <ul className="border-y border-line">
                          {ready.map((b, index) => (
                            <li key={b.id} className="border-b border-line last:border-b-0">
                              <label className="grid cursor-pointer grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-3 py-2.5">
                                <input type="checkbox" name="billableIds[]" value={b.id} className="check mt-[3px]" data-autofocus={index === 0 ? "" : undefined} />
                                <span className="min-w-0">
                                  <span className="block font-medium text-ink [overflow-wrap:anywhere]">{b.title}</span>
                                  <span className="block text-xs text-ink-mute [overflow-wrap:anywhere]">
                                    {originLabel(b.sourceType)} · {b.order.number} · {b.sourceLabel}
                                  </span>
                                </span>
                                <Money cents={b.netCents} className="font-medium" />
                              </label>
                            </li>
                          ))}
                        </ul>
                        <DialogActions>
                          <SubmitButton pendingLabel="Übernimmt …">Auswahl übernehmen</SubmitButton>
                        </DialogActions>
                      </ActionForm>
                    </Dialog>
                  )}
                  <Dialog
                    trigger={
                      <>
                        <Icon name="plus" size={12} /> {correction ? "Korrekturposition hinzufügen" : "Freie Position hinzufügen"}
                      </>
                    }
                    triggerClassName="btn btn-secondary btn-sm"
                    title={correction ? "Korrekturposition" : "Freie Position"}
                    description={correction ? "Negative Menge mindert den Betrag der Ursprungsrechnung." : "Für Leistungen ohne vereinbarte Position. Die Ergänzung wird protokolliert."}
                    wide
                  >
                    <LineForm action={addLineAction} hidden={{ invoiceId: invoice.id }} initial={blank} taxRates={taxRates} submitLabel="Position hinzufügen" allowNegative={correction} />
                  </Dialog>
                </>
              )
            }
          >
            {invoice.lines.length === 0 ? (
              <div className="rounded-md border border-dashed border-line-strong px-5 py-6">
                <p className="font-medium text-ink">Dieser Entwurf hat noch keine Position.</p>
                <p className="mt-0.5 max-w-xl text-sm text-ink-mute">
                  {ready.length > 0 ? "Übernehmen Sie eine abrechenbare Leistung des Kunden oder ergänzen Sie eine freie Position." : "Ergänzen Sie eine freie Position. Vereinbarte Leistungen erscheinen hier, sobald sie abrechenbar sind."}
                </p>
              </div>
            ) : (
              <div>
                <div className={`hidden gap-x-4 border-b border-ink pb-1.5 lg:grid ${COLS}`}>
                  <span className="label">Pos.</span>
                  <span className="label">Leistung</span>
                  <span className="label text-right">Menge</span>
                  <span className="label">Einheit</span>
                  <span className="label text-right">Einzelpreis</span>
                  <span className="label text-right">Rabatt</span>
                  <span className="label text-right">USt</span>
                  <span className="label text-right">Netto</span>
                </div>
                <ul className="border-t border-ink lg:border-t-0">
                  {items.map((line, index) => (
                    <DraftLine key={line.id} line={line} pos={index + 1} canEdit={perms.prepare} taxRates={taxRates} correction={correction} multiOrder={!invoice.order} />
                  ))}
                  {included.map((line) => (
                    <li key={line.id} className={`grid gap-x-4 border-b border-line py-2 text-sm text-ink-mute ${COLS}`}>
                      <span className="hidden lg:block" />
                      <span className="[overflow-wrap:anywhere] lg:col-span-7">{line.title}</span>
                    </li>
                  ))}
                </ul>
                {deductions.length > 0 && (
                  <>
                    <p className="label mt-5 border-b border-ink pb-1.5">Abzüglich bereits berechneter Teilrechnungen</p>
                    <ul>
                      {deductions.map((line) => (
                        <li key={line.id} className={`grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 border-b border-line py-2.5 ${COLS}`}>
                          <span className="hidden lg:block" />
                          <div className="min-w-0 lg:col-span-5">
                            <p className="[overflow-wrap:anywhere]">
                              {line.deductsInvoiceId ? (
                                <Link href={`/finanzen/rechnungen/${line.deductsInvoiceId}`} className="link">
                                  {line.title}
                                </Link>
                              ) : (
                                line.title
                              )}
                            </p>
                            {line.description && <p className="text-xs text-ink-mute [overflow-wrap:anywhere]">{line.description}</p>}
                          </div>
                          <span className="num hidden text-right text-ink-mute lg:block">{formatPercent(line.taxRateBp)}</span>
                          <span className="num text-right font-medium">{formatMoney(line.netCents)}</span>
                        </li>
                      ))}
                    </ul>
                  </>
                )}

                <div className="mt-3 flex justify-end">
                  <dl className="w-full sm:w-[24rem]">
                    {deductions.length > 0 && (
                      <>
                        <SumRow label="Leistungen netto" value={formatMoney(items.reduce((sum, l) => sum + l.netCents, 0))} muted />
                        <SumRow label="Bereits berechnet netto" value={formatMoney(deductions.reduce((sum, l) => sum + l.netCents, 0))} muted />
                      </>
                    )}
                    <SumRow label={deductions.length > 0 ? "Verbleibend netto" : "Summe netto"} value={formatMoney(invoice.netCents)} />
                    {agency.smallBusiness ? (
                      <SumRow label="Umsatzsteuer" value="nicht ausgewiesen (§ 19 UStG)" muted />
                    ) : (
                      taxGroups.map((group) => <SumRow key={group.taxRateBp} label={`Umsatzsteuer ${formatPercent(group.taxRateBp)}`} detail={`auf ${formatMoney(group.netCents)}`} value={formatMoney(group.taxCents)} muted />)
                    )}
                    <SumRow label={credit ? "Gutschriftsbetrag" : "Rechnungsbetrag"} value={formatMoney(invoice.grossCents)} strong />
                  </dl>
                </div>
              </div>
            )}
          </Section>

          <div className="mt-10 grid gap-x-12 gap-y-9 border-t border-line pt-7 lg:grid-cols-[minmax(0,1fr)_21rem]">
            <Section title="Angaben zur Rechnung" description="Titel, Zeitraum, Zahlungsziel und die Texte über und unter den Positionen.">
              {perms.prepare ? (
                <ActionForm action={updateDraftAction} closeOnSuccess={false} className="grid gap-x-4 gap-y-4 sm:grid-cols-6">
                  <input type="hidden" name="invoiceId" value={invoice.id} />
                  <input type="hidden" name="version" value={invoice.lockVersion} />
                  <Field label="Titel des Belegs" name="title" defaultValue={invoice.title} required maxLength={120} className="sm:col-span-3" />
                  <Field label="Zahlungsziel in Tagen" name="paymentTermDays" type="number" min={0} max={120} defaultValue={invoice.paymentTermDays} required className="sm:col-span-3" hint={`Bei Ausstellung heute fällig am ${formatDay(dueDate)}.`} />
                  {linePeriods ? (
                    <div className="min-w-0 sm:col-span-6">
                      <input type="hidden" name="servicePeriodStart" value={isoDay(invoice.servicePeriodStart)} />
                      <input type="hidden" name="servicePeriodEnd" value={isoDay(invoice.servicePeriodEnd)} />
                      <p className="mb-1 text-sm font-medium text-ink-soft">Leistungszeitraum</p>
                      <p className="num text-base">{formatPeriod(invoice.servicePeriodStart, invoice.servicePeriodEnd ?? invoice.servicePeriodStart)}</p>
                      <p className="mt-1 text-xs text-ink-mute">Ergibt sich aus den Zeiträumen der Positionen.</p>
                    </div>
                  ) : (
                    <>
                      <Field label="Leistungszeitraum von" name="servicePeriodStart" type="date" defaultValue={isoDay(invoice.servicePeriodStart)} className="sm:col-span-3" hint="Leer: Leistungsdatum entspricht dem Rechnungsdatum." />
                      <Field label="bis" name="servicePeriodEnd" type="date" defaultValue={isoDay(invoice.servicePeriodEnd)} className="sm:col-span-3" />
                    </>
                  )}
                  <Field label="Referenz des Kunden" name="buyerReference" defaultValue={invoice.buyerReference ?? ""} maxLength={200} className="sm:col-span-6" hint="Bestellnummer oder Leitweg-ID. Erscheint als „Ihre Referenz“ und in der E-Rechnung." />
                  <TextArea label="Einleitung" name="intro" defaultValue={invoice.intro} rows={3} maxLength={4000} className="sm:col-span-6" placeholder={correction ? "" : agency.documentTexts.invoiceIntro} hint="Leer: Standardtext aus den Einstellungen." />
                  <TextArea label="Schlusstext" name="outro" defaultValue={invoice.outro} rows={3} maxLength={4000} className="sm:col-span-6" placeholder={credit ? "" : agency.documentTexts.invoiceOutro} hint="Platzhalter: {nummer}, {faellig}, {betrag}." />
                  <div className="sm:col-span-6">
                    <SubmitButton className="btn btn-secondary" pendingLabel="Speichert …">
                      Angaben speichern
                    </SubmitButton>
                  </div>
                </ActionForm>
              ) : (
                <dl className="grid gap-x-8 gap-y-3 sm:grid-cols-2">
                  <div>
                    <dt className="label">Leistungszeitraum</dt>
                    <dd className="num mt-0.5">{invoice.servicePeriodStart ? formatPeriod(invoice.servicePeriodStart, invoice.servicePeriodEnd ?? invoice.servicePeriodStart) : "entspricht dem Rechnungsdatum"}</dd>
                  </div>
                  <div>
                    <dt className="label">Zahlungsziel</dt>
                    <dd className="num mt-0.5">{invoice.paymentTermDays} Tage</dd>
                  </div>
                </dl>
              )}
            </Section>

            <aside className="min-w-0 space-y-8">
              <Section
                title="Rechnungsanschrift"
                actions={
                  perms.prepare && (
                    <Dialog trigger="Anschrift bearbeiten" triggerClassName="btn btn-quiet btn-sm" title="Rechnungsanschrift dieses Belegs" description="Gilt nur für diesen Entwurf. Die Stammdaten des Kunden bleiben unverändert." wide>
                      <ActionForm action={updateAddressAction} className="grid gap-4 sm:grid-cols-6">
                        <input type="hidden" name="invoiceId" value={invoice.id} />
                        <input type="hidden" name="version" value={invoice.lockVersion} />
                        <Field label="Empfänger" name="recipient" defaultValue={address.recipient} required maxLength={200} className="sm:col-span-6" data-autofocus />
                        <Field label="Zusatz" name="addressLine" defaultValue={address.addressLine ?? ""} maxLength={200} className="sm:col-span-6" hint="Zum Beispiel Abteilung oder „z. Hd. Buchhaltung“." />
                        <Field label="Straße und Hausnummer" name="street" defaultValue={address.street} required maxLength={200} className="sm:col-span-6" />
                        <Field label="PLZ" name="zip" defaultValue={address.zip} required maxLength={20} className="sm:col-span-2" />
                        <Field label="Ort" name="city" defaultValue={address.city} required maxLength={120} className="sm:col-span-4" />
                        <Field label="Land" name="country" defaultValue={address.country || "Deutschland"} required maxLength={80} className="sm:col-span-4" />
                        <Field label="Ländercode" name="countryCode" defaultValue={address.countryCode || "DE"} required maxLength={2} className="sm:col-span-2" />
                        <Field label="E-Mail für Rechnungen" name="email" type="email" defaultValue={address.email ?? ""} maxLength={200} className="sm:col-span-6" />
                        <Field label="USt-IdNr. des Kunden" name="vatId" defaultValue={address.vatId ?? ""} maxLength={40} className="sm:col-span-3" />
                        <Field label="Leitweg-ID" name="leitwegId" defaultValue={address.leitwegId ?? ""} maxLength={60} className="sm:col-span-3" />
                        <div className="sm:col-span-6">
                          <DialogActions>
                            <SubmitButton pendingLabel="Speichert …">Anschrift speichern</SubmitButton>
                          </DialogActions>
                        </div>
                      </ActionForm>
                    </Dialog>
                  )
                }
              >
                <address className="text-base not-italic leading-relaxed">
                  {recipientLines(address).length === 0 && <span className="text-red">Keine Anschrift hinterlegt</span>}
                  {recipientLines(address).map((line, i) => (
                    <span key={i} className={`block [overflow-wrap:anywhere] ${i === 0 ? "font-medium" : ""}`}>
                      {line}
                    </span>
                  ))}
                </address>
                <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-0.5 text-sm">
                  <dt className="text-ink-mute">E-Mail</dt>
                  <dd className="[overflow-wrap:anywhere]">{address.email || "–"}</dd>
                  <dt className="text-ink-mute">USt-IdNr.</dt>
                  <dd className="num">{address.vatId || "–"}</dd>
                  {address.leitwegId && (
                    <>
                      <dt className="text-ink-mute">Leitweg-ID</dt>
                      <dd className="num [overflow-wrap:anywhere]">{address.leitwegId}</dd>
                    </>
                  )}
                </dl>
                {perms.prepare && (addressChanged || addresses.length > 1) && (
                  <ActionForm action={refreshAddressAction} closeOnSuccess={false} className="mt-3 border-t border-line pt-3">
                    <input type="hidden" name="invoiceId" value={invoice.id} />
                    {addressChanged && <p className="mb-2 text-sm text-amber">Die beim Kunden hinterlegte Anschrift weicht von diesem Entwurf ab.</p>}
                    <div className="flex flex-wrap items-end gap-2">
                      {addresses.length > 1 ? (
                        <SelectField label="Anschrift aus den Kundendaten" name="billingAddressId" size="sm" defaultValue={invoice.order?.billingAddressId ?? addresses[0].id} className="min-w-0 flex-1">
                          {addresses.map((a) => (
                            <option key={a.id} value={a.id}>
                              {a.label} – {a.recipient}, {a.city}
                            </option>
                          ))}
                        </SelectField>
                      ) : (
                        addresses[0] && <input type="hidden" name="billingAddressId" value={addresses[0].id} />
                      )}
                      <SubmitButton className="btn btn-secondary btn-sm" pendingLabel="Übernimmt …">
                        Aktuelle Anschrift übernehmen
                      </SubmitButton>
                    </div>
                  </ActionForm>
                )}
              </Section>

              {checklist}

              <Section title="Bezug">
                <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
                  <dt className="text-ink-mute">Kunde</dt>
                  <dd className="[overflow-wrap:anywhere]">
                    {perms.customers ? (
                      <Link href={`/kunden/${invoice.company.id}`} className="link">
                        {invoice.company.name}
                      </Link>
                    ) : (
                      invoice.company.name
                    )}{" "}
                    <span className="num text-ink-mute">{invoice.company.number}</span>
                  </dd>
                  {invoice.order && (
                    <>
                      <dt className="text-ink-mute">Auftrag</dt>
                      <dd className="[overflow-wrap:anywhere]">
                        <Link href={`/auftraege/${invoice.order.id}/finanzen`} className="link">
                          {invoice.order.number}
                        </Link>
                      </dd>
                    </>
                  )}
                  {invoice.order?.quote && (
                    <>
                      <dt className="text-ink-mute">Angebot</dt>
                      <dd className="num">
                        {perms.sales ? (
                          <Link href={`/vertrieb/angebote/${invoice.order.quote.id}`} className="link">
                            {invoice.order.quote.number}
                          </Link>
                        ) : (
                          invoice.order.quote.number
                        )}
                      </dd>
                    </>
                  )}
                  {relations.changes.map((change) => (
                    <div key={change.id} className="contents">
                      <dt className="text-ink-mute">Nachtrag</dt>
                      <dd className="[overflow-wrap:anywhere]">
                        {invoice.order ? (
                          <Link href={`/auftraege/${invoice.order.id}/umfang`} className="link">
                            {change.number}
                          </Link>
                        ) : (
                          change.number
                        )}{" "}
                        {change.title}
                      </dd>
                    </div>
                  ))}
                </dl>
              </Section>
            </aside>
          </div>
        </>
      )}
    </div>
  );
}

function DraftLine({ line, pos, canEdit, taxRates, correction, multiOrder }: { line: LoadedLine; pos: number; canEdit: boolean; taxRates: number[]; correction: boolean; multiOrder: boolean }) {
  const agreed = !!line.billableItemId;
  const period = line.servicePeriodStart ? formatPeriod(line.servicePeriodStart, line.servicePeriodEnd ?? line.servicePeriodStart) : null;
  const origin = agreed ? [originLabel(line.billableItem?.sourceType), multiOrder ? line.billableItem?.order.number : null, line.sourceLabel].filter(Boolean).join(" · ") : (line.sourceLabel ?? "Freie Position");
  const values: LineValues = {
    title: line.title,
    description: line.description,
    quantity: formatQuantity(line.quantityMilli),
    unit: line.unit,
    unitPrice: formatMoneyPlain(line.unitPriceCents),
    discount: line.discountBp ? formatPercent(line.discountBp).replace(" %", "") : "",
    taxRateBp: line.taxRateBp,
    periodStart: isoDay(line.servicePeriodStart),
    periodEnd: isoDay(line.servicePeriodEnd),
  };
  return (
    <li className={`grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1 border-b border-line py-3 lg:items-baseline ${COLS}`}>
      <span className="num hidden text-ink-mute lg:block">{pos}</span>
      <div className="min-w-0">
        <p className="font-semibold text-ink [overflow-wrap:anywhere]">
          <span className="num mr-1.5 font-normal text-ink-mute lg:hidden">{pos}</span>
          {line.title}
        </p>
        {line.description && <p className="prose-plain mt-0.5 max-w-[44rem] text-sm text-ink-soft">{line.description}</p>}
        <p className="mt-1 flex items-start gap-x-1.5 text-xs text-ink-mute">
          {agreed && <Icon name="lock" size={11} className="mt-[3px] flex-none" />}
          <span className="min-w-0 [overflow-wrap:anywhere]">
            {origin}
            {agreed ? " – Betrag laut Auftrag" : ""}
            {period ? ` · Leistungszeitraum ${period}` : ""}
          </span>
        </p>
        <p className="num mt-1 text-xs text-ink-mute lg:hidden">
          {formatQuantity(line.quantityMilli)} {line.unit} × {formatMoney(line.unitPriceCents)}
          {line.discountBp > 0 ? ` · − ${formatPercent(line.discountBp)} Rabatt` : ""} · {formatPercent(line.taxRateBp)} USt
        </p>
        {canEdit && (
          <div className="mt-1.5 flex flex-wrap items-center gap-x-1 gap-y-1">
            {agreed ? (
              <Dialog trigger="Text ändern" triggerClassName="btn btn-quiet btn-sm -ml-2" triggerLabel={`Text von Position ${pos} ändern`} title={`Text der Position ${pos}`} description="Menge und Preis stammen aus dem Auftrag und bleiben unverändert." wide>
                <ActionForm action={updateAgreedLineAction} className="grid gap-4">
                  <input type="hidden" name="lineId" value={line.id} />
                  <Field label="Bezeichnung" name="title" defaultValue={line.title} required maxLength={200} data-autofocus />
                  <TextArea label="Beschreibung" name="description" defaultValue={line.description} rows={5} maxLength={4000} />
                  <DialogActions>
                    <SubmitButton pendingLabel="Speichert …">Text speichern</SubmitButton>
                  </DialogActions>
                </ActionForm>
              </Dialog>
            ) : (
              <Dialog trigger="Bearbeiten" triggerClassName="btn btn-quiet btn-sm -ml-2" triggerLabel={`Position ${pos} bearbeiten`} title={`Position ${pos} bearbeiten`} wide>
                <LineForm action={updateManualLineAction} hidden={{ lineId: line.id }} initial={values} taxRates={taxRates} submitLabel="Position speichern" allowNegative={correction} />
              </Dialog>
            )}
            <ActionButton action={removeLineAction} fields={{ lineId: line.id }} className="btn btn-quiet btn-sm" confirm={agreed ? `„${line.title}“ aus dem Entwurf nehmen? Die Leistung bleibt abrechenbar.` : `„${line.title}“ entfernen?`} ariaLabel={`Position ${pos} entfernen`}>
              Entfernen
            </ActionButton>
          </div>
        )}
      </div>
      <span className="num hidden text-right lg:block">{formatQuantity(line.quantityMilli)}</span>
      <span className="hidden [overflow-wrap:anywhere] lg:block">{line.unit}</span>
      <span className="num hidden text-right lg:block">{formatMoney(line.unitPriceCents)}</span>
      <span className="num hidden text-right text-ink-mute lg:block">{line.discountBp > 0 ? formatPercent(line.discountBp) : "–"}</span>
      <span className="num hidden text-right text-ink-mute lg:block">{formatPercent(line.taxRateBp)}</span>
      <span className="num col-start-2 row-start-1 text-right font-medium lg:col-start-auto lg:row-start-auto">{formatMoney(line.netCents)}</span>
    </li>
  );
}

/** Zeile des Summenblocks: Bezeichnung links, Betrag an der rechten Kante der Netto-Spalte. */
function SumRow({ label, detail, value, muted, strong }: { label: string; detail?: string; value: string; muted?: boolean; strong?: boolean }) {
  return (
    <div className={`flex items-baseline justify-between gap-6 ${strong ? "mt-1.5 border-t border-ink pt-2 text-md font-semibold" : "py-0.5"}`}>
      <dt className={`min-w-0 [overflow-wrap:anywhere] ${muted ? "text-ink-mute" : strong ? "" : "text-ink-soft"}`}>
        {label}
        {detail && <span className="num ml-1.5 text-xs text-ink-mute">{detail}</span>}
      </dt>
      <dd className={`num flex-none text-right ${muted || strong ? "" : "font-medium"}`}>{value}</dd>
    </div>
  );
}
