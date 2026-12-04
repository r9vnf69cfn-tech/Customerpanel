import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import { DocumentPreview } from "@/components/ui/document-preview";
import { ActionButton, ActionForm, SubmitButton, TextArea } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { Fact, State } from "@/components/ui/page";
import { formatDay, formatInstant, relativeDay } from "@/lib/dates";
import { db } from "@/lib/db";
import { fileUrl } from "@/lib/files";
import { formatMoney } from "@/lib/money";
import { param, type RawParams } from "@/lib/params";
import { quoteTotals, type CalcItem } from "@/lib/quote-calc";
import { buildQuoteDocument } from "@/server/documents/build";
import type { DocumentData } from "@/server/documents/types";
import { previewPriceListUpdate } from "@/server/pricing";
import { previewQuoteMail, sendProblems } from "@/server/quotes";
import { parsePaymentPlan } from "@/server/template-types";
import { AcceptForm } from "./accept-form";
import { createOrderAction, declineQuoteAction, discardDraftAction, newVersionAction, withdrawQuoteAction } from "./actions";
import { CatalogPicker } from "./catalog-picker";
import { diffVersions, loadCatalog, loadMilestoneOptions, loadPackages, loadQuoteFile, type QuoteItemRow } from "./data";
import { Changes, ConditionsForm, CostingPanel, FreeItemDialog, ModeSwitch, PackageDialog, PriceListNotice, Questions, RailBlock, SendChecklist, SendDialog, Trail, VersionNav, versionState, type QuestionEntry, type SendContext } from "./parts";
import { PositionsEditor, type EditorItem } from "./positions";

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> {
  const { id } = await params;
  const { quote } = await loadQuoteFile(id);
  return { title: `${quote.number} ${quote.title}` };
}

/** Nur was die Kalkulation braucht – interne Kostensätze gehen nie ohne Recht an den Browser. */
function calcItem(item: QuoteItemRow, withCosting: boolean): CalcItem {
  return {
    id: item.id,
    title: item.title,
    quantityMilli: item.quantityMilli,
    unitPriceCents: item.unitPriceCents,
    discountBp: item.discountBp,
    taxRateBp: item.taxRateBp,
    costKind: item.costKind,
    mediaPayer: item.mediaPayer,
    billing: item.billing,
    isOptional: item.isOptional,
    optionGroup: item.optionGroup,
    selected: item.selected,
    ...(withCosting ? { plannedMinutes: item.plannedMinutes, internalCostRateCents: item.internalCostRateCents, expectedExternalCostCents: item.expectedExternalCostCents } : {}),
  };
}


export default async function QuotePage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<RawParams> }) {
  const { id } = await params;
  const sp = await searchParams;
  const { quote, owner, agency, today, perms } = await loadQuoteFile(id);
  const versions = quote.versions;
  const requested = Number(param(sp, "version"));
  const version = versions.find((v) => v.versionNo === requested) ?? versions[versions.length - 1];
  const base = `/vertrieb/angebote/${quote.id}`;
  const href = `${base}?version=${version.versionNo}`;

  const isDraft = version.status === "DRAFT";
  const closed = quote.status === "ACCEPTED" || quote.status === "DECLINED" || quote.status === "WITHDRAWN" || quote.status === "EXPIRED";
  const workable = isDraft && perms.manage && !closed;
  const editing = workable && param(sp, "ansicht") !== "vorschau";
  const draftVersion = versions.find((v) => v.status === "DRAFT") ?? null;
  const stillOut = versions.find((v) => v.status === "SENT" && v.id !== version.id) ?? null;
  const previous = versions.filter((v) => v.versionNo < version.versionNo).pop() ?? null;
  const withdrawnId = quote.status === "WITHDRAWN" ? ([...versions].reverse().find((v) => v.status === "SUPERSEDED")?.id ?? null) : null;
  const state = versionState(version, today, version.id === withdrawnId);
  const expired = version.status === "SENT" && !!version.validUntil && version.validUntil < today;
  const contactName = quote.contact ? `${quote.contact.firstName} ${quote.contact.lastName}` : null;
  const order = quote.orders.find((o) => o.quoteVersionId === version.id) ?? null;
  const pdfHref = `/api/dokumente/angebot/${version.id}`;

  const items = version.items;
  const totals = quoteTotals(items);
  const problems = isDraft ? sendProblems({ ...version, quote: { contact: quote.contact } }, today) : [];

  // Dokument: Entwürfe aus dem aktuellen Stand, versandte Fassungen aus dem gespeicherten Stand.
  let doc: DocumentData | null = null;
  if (!editing) {
    doc = isDraft || !version.snapshot ? await buildQuoteDocument(db, version.id, { watermark: isDraft ? "Entwurf" : null }) : (version.snapshot as unknown as DocumentData);
  }
  const logoUrl = doc?.agency.logoFileId ? fileUrl(doc.agency.logoFileId) : null;

  const sendContext: SendContext | null = workable
    ? {
        versionId: version.id,
        versionNo: version.versionNo,
        problems,
        contact: quote.contact && contactName ? { name: contactName, email: quote.contact.email, hasPortalLogin: !!quote.contact.user?.active } : null,
        companyId: quote.companyId,
        mayOpenCustomer: perms.customers,
        mail: problems.length === 0 ? await previewQuoteMail(version.id) : null,
        replacesVersionNo: stillOut?.versionNo ?? null,
        testMode: agency.testMode,
      }
    : null;

  const questions: QuestionEntry[] = versions.flatMap((v) =>
    v.questions.map((q) => ({
      id: q.id,
      versionNo: v.versionNo,
      itemTitle: q.quoteItemId ? (v.items.find((i) => i.id === q.quoteItemId)?.title ?? null) : null,
      authorName: q.authorName,
      body: q.body,
      createdAt: q.createdAt,
      answer: q.answer,
      answeredAt: q.answeredAt,
    })),
  );
  const openQuestions = questions.filter((q) => !q.answer).length;
  const changes = previous ? diffVersions(previous.items, items) : null;

  const acceptedSelection = Array.isArray(version.acceptanceSelection) ? (version.acceptanceSelection as string[]) : [];
  const choices = items.filter((i) => i.isOptional || i.optionGroup);

  const rail = (
    <aside className={`min-w-0 space-y-6 ${isDraft ? "" : "max-xl:order-first"}`} aria-label="Stand und Aktionen">
      {workable && (
        <RailBlock title="Versand">
          <SendChecklist problems={problems} />
          <dl className="mt-3 space-y-2 text-sm">
            <div>
              <dt className="text-xs text-ink-mute">Empfänger</dt>
              <dd className="[overflow-wrap:anywhere]">
                {contactName ?? "–"}
                {quote.contact?.email && <span className="block text-ink-mute">{quote.contact.email}</span>}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-ink-mute">Gültig bis</dt>
              <dd className="num">{version.validUntil ? `${formatDay(version.validUntil)} · ${relativeDay(version.validUntil, today)}` : "–"}</dd>
            </div>
          </dl>
          {stillOut && <p className="mt-3 text-sm text-ink-mute">Version {stillOut.versionNo} liegt noch beim Kunden und bleibt annehmbar, bis Sie diese Version senden.</p>}
        </RailBlock>
      )}

      {!isDraft && (
        <RailBlock title="Stand">
          <State tone={state.tone}>{state.label}</State>
          <dl className="mt-2 space-y-2 text-sm">
            {version.sentAt && (
              <div>
                <dt className="text-xs text-ink-mute">Versandt</dt>
                <dd className="[overflow-wrap:anywhere]">
                  <span className="num">{formatInstant(version.sentAt, agency.timezone)}</span>
                  {contactName ? ` an ${contactName}` : ""}
                </dd>
              </div>
            )}
            {version.status === "SENT" && version.validUntil && (
              <div>
                <dt className="text-xs text-ink-mute">Gültig bis</dt>
                <dd className={`num ${expired ? "font-medium text-red" : ""}`}>
                  {formatDay(version.validUntil)} · {relativeDay(version.validUntil, today)}
                </dd>
              </div>
            )}
            {version.status === "ACCEPTED" && (
              <>
                <div>
                  <dt className="text-xs text-ink-mute">Angenommen</dt>
                  <dd className="[overflow-wrap:anywhere]">
                    <span className="num">{formatInstant(version.acceptedAt, agency.timezone)}</span>
                    {version.acceptedByName ? ` von ${version.acceptedByName}` : ""}
                    <span className="block text-ink-mute">{version.acceptedByContactId ? "im Kundenportal bestätigt" : "intern festgehalten"}</span>
                  </dd>
                </div>
                {version.acceptanceNote && (
                  <div>
                    <dt className="text-xs text-ink-mute">Beleg und Notiz</dt>
                    <dd className="prose-plain">{version.acceptanceNote}</dd>
                  </div>
                )}
                <div>
                  <dt className="text-xs text-ink-mute">Bestätigter Betrag</dt>
                  <dd className="num whitespace-normal">
                    {formatMoney(version.confirmedNetCents)} netto einmalig
                    {!agency.smallBusiness && <span className="block text-ink-mute">{formatMoney(version.confirmedGrossCents)} brutto</span>}
                    {!!version.confirmedMonthlyNetCents && <span className="block">{formatMoney(version.confirmedMonthlyNetCents)} netto monatlich</span>}
                  </dd>
                </div>
                {choices.length > 0 && (
                  <div>
                    <dt className="text-xs text-ink-mute">Auswahl des Kunden</dt>
                    <dd>
                      <ul className="space-y-0.5">
                        {choices.map((item) => {
                          const chosen = acceptedSelection.includes(item.id);
                          return (
                            <li key={item.id} className={`flex gap-2 [overflow-wrap:anywhere] ${chosen ? "" : "text-ink-mute"}`}>
                              <Icon name={chosen ? "check" : "close"} size={12} className="mt-1 flex-none" />
                              <span className="min-w-0">
                                {item.title}
                                <span className="sr-only">{chosen ? " – gewählt" : " – nicht gewählt"}</span>
                              </span>
                            </li>
                          );
                        })}
                      </ul>
                    </dd>
                  </div>
                )}
              </>
            )}
            {version.status === "DECLINED" && (
              <div>
                <dt className="text-xs text-ink-mute">Abgelehnt</dt>
                <dd>
                  <span className="num">{formatInstant(version.declinedAt, agency.timezone)}</span>
                  {version.declineReason && <span className="prose-plain mt-0.5 block text-ink-soft">{version.declineReason}</span>}
                </dd>
              </div>
            )}
          </dl>

          {version.status === "SENT" && expired && (
            <p className="mt-3 text-sm text-ink-soft">Die Gültigkeit ist abgelaufen – der Kunde kann diese Fassung nicht mehr annehmen. Mit einer neuen Version erneuern Sie das Angebot.</p>
          )}
          {version.status === "SUPERSEDED" && (
            <p className="mt-3 text-sm text-ink-soft">{version.id === withdrawnId ? "Das Angebot wurde zurückgezogen. Diese Fassung kann nicht mehr angenommen werden." : "Diese Fassung wurde durch eine neuere ersetzt und kann nicht mehr angenommen werden."}</p>
          )}

          {version.status === "ACCEPTED" && !order && perms.manage && (
            <div className="notice notice-warn mt-3">
              <Icon name="alert" className="mt-0.5 flex-none" />
              <div className="min-w-0">
                <p>Zu dieser Annahme gibt es noch keinen Auftrag. Die Regel „Angebot angenommen“ ist pausiert oder nicht durchgelaufen.</p>
                <div className="mt-2">
                  <ActionButton action={createOrderAction} fields={{ versionId: version.id }} className="btn btn-secondary btn-sm">
                    Auftrag anlegen
                  </ActionButton>
                </div>
              </div>
            </div>
          )}
          {order && (
            <Link href={`/auftraege/${order.id}`} className="btn btn-secondary mt-3 w-full">
              Auftrag {order.number} öffnen <Icon name="arrow-right" size={12} />
            </Link>
          )}

          {perms.manage && version.status === "SENT" && quote.status === "SENT" && !expired && (
            <div className="mt-4 space-y-2">
              <p className="text-sm text-ink-mute">Der Kunde kann im Kundenportal selbst annehmen. Hier halten Sie eine Entscheidung fest, die Sie auf anderem Weg erreicht hat.</p>
              <Dialog trigger="Annahme dokumentieren" triggerClassName="btn btn-primary w-full" title={`Annahme von Version ${version.versionNo} dokumentieren`} description={`${quote.number} · ${quote.company.name}`} wide>
                <AcceptForm versionId={version.id} items={items.map((item) => calcItem(item, false))} defaultName={contactName ?? ""} smallBusiness={agency.smallBusiness} />
              </Dialog>
              <Dialog trigger="Ablehnung dokumentieren" triggerClassName="btn btn-secondary w-full" title="Ablehnung dokumentieren" description={`${quote.number} · Version ${version.versionNo}`}>
                <ActionForm action={declineQuoteAction}>
                  <input type="hidden" name="versionId" value={version.id} />
                  <TextArea label="Grund der Ablehnung" name="reason" rows={3} required maxLength={1000} data-autofocus hint="Wie der Kunde ihn genannt hat. Der Grund steht im Verlauf des Kunden." />
                  <DialogActions>
                    <SubmitButton className="btn btn-danger" pendingLabel="Wird festgehalten …">
                      Ablehnung dokumentieren
                    </SubmitButton>
                  </DialogActions>
                </ActionForm>
              </Dialog>
            </div>
          )}
        </RailBlock>
      )}

      {isDraft && !workable && (
        <RailBlock title="Stand">
          <State tone={state.tone}>{state.label}</State>
          <p className="mt-2 text-sm text-ink-soft">
            {quote.status === "ACCEPTED"
              ? "Eine andere Fassung dieses Angebots wurde angenommen. Dieser Entwurf wird nicht mehr gebraucht."
              : closed
                ? "Das Angebot ist nicht mehr offen. Nehmen Sie es wieder auf, um diesen Entwurf zu bearbeiten und zu senden."
                : "Dieser Entwurf ist noch nicht versandt."}
          </p>
          {perms.manage && closed && quote.status !== "ACCEPTED" && (
            <div className="mt-3">
              <ActionButton action={newVersionAction} fields={{ quoteId: quote.id }} className="btn btn-primary w-full">
                Angebot wieder aufnehmen
              </ActionButton>
            </div>
          )}
        </RailBlock>
      )}

      {perms.margins && (
        <RailBlock title="Vorkalkulation – nur intern">
          <CostingPanel items={items.map((item) => calcItem(item, true))} />
        </RailBlock>
      )}

      <RailBlock title="Vorgang">
        <Trail lead={quote.lead} quote={{ number: quote.number, versionNo: version.versionNo }} orders={quote.orders} accepted={quote.status === "ACCEPTED"} />
      </RailBlock>

      {perms.manage && ((isDraft && versions.length > 1) || quote.status === "DRAFT" || quote.status === "SENT" || quote.status === "EXPIRED") && (
        <RailBlock title="Weitere Aktionen">
          <div className="flex flex-col items-start gap-1">
            {isDraft && versions.length > 1 && (
              <ActionButton
                action={discardDraftAction}
                fields={{ versionId: version.id }}
                className="btn btn-quiet -ml-3"
                confirm={`Entwurf der Version ${version.versionNo} verwerfen? Die früheren Fassungen bleiben unverändert.`}
              >
                <Icon name="trash" size={14} /> Entwurf verwerfen
              </ActionButton>
            )}
            {(quote.status === "DRAFT" || quote.status === "SENT" || quote.status === "EXPIRED") && (
              <ActionButton
                action={withdrawQuoteAction}
                fields={{ quoteId: quote.id }}
                className="btn btn-quiet -ml-3"
                confirm={`Angebot ${quote.number} zurückziehen? ${quote.status === "DRAFT" ? "Es wird nicht mehr versendet." : "Der Kunde kann es danach nicht mehr annehmen."}`}
              >
                <Icon name="archive" size={14} /> Angebot zurückziehen
              </ActionButton>
            )}
          </div>
        </RailBlock>
      )}
    </aside>
  );

  let main: ReactNode;
  if (editing) {
    const [catalog, packages, priceRows, contacts, staff, milestones] = await Promise.all([
      loadCatalog(quote.companyId, version.priceDate),
      loadPackages(),
      previewPriceListUpdate(db, version.id, today),
      db.contact.findMany({ where: { companyId: quote.companyId, archivedAt: null }, orderBy: [{ isPrimary: "desc" }, { lastName: "asc" }], select: { id: true, firstName: true, lastName: true, position: true, email: true } }),
      db.user.findMany({ where: { active: true, role: { in: ["OWNER", "PROJECT_LEAD", "STAFF", "ACCOUNTING"] } }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
      loadMilestoneOptions([...new Set(items.map((i) => i.serviceId).filter((s): s is string => !!s))]),
    ]);
    const inQuote = new Map<string, number>();
    for (const item of items) if (item.serviceId) inQuote.set(item.serviceId, (inQuote.get(item.serviceId) ?? 0) + 1);
    const editorItems: EditorItem[] = items.map((item) => ({
      ...calcItem(item, perms.margins),
      description: item.description,
      unit: item.unit,
      listPriceCents: item.listPriceCents,
      priceSource: item.priceSource,
      termMonths: item.termMonths,
      includedRevisions: item.includedRevisions,
      fromCatalog: !!item.serviceId,
    }));
    main = (
      <div className="min-w-0 space-y-10">
        <div>
          <div className="mb-5">
            <ModeSwitch editHref={href} previewHref={`${href}&ansicht=vorschau`} mode="edit" />
          </div>
          <PriceListNotice versionId={version.id} lockVersion={version.lockVersion} rows={priceRows} items={items.map((item) => ({ ...calcItem(item, false), unit: item.unit }))} priceDate={version.priceDate} today={today} />
          <PositionsEditor
            lockVersion={version.lockVersion}
            items={editorItems}
            smallBusiness={agency.smallBusiness}
            canCost={perms.margins}
            toolbar={
              <div className="flex flex-wrap items-center gap-2">
                <CatalogPicker
                  versionId={version.id}
                  priceDate={formatDay(version.priceDate)}
                  customerName={quote.company.name}
                  entries={catalog.map((entry) => ({ ...entry, inQuote: inQuote.get(entry.id) ?? 0 }))}
                />
                <PackageDialog
                  versionId={version.id}
                  packages={packages.map((pkg) => ({
                    id: pkg.id,
                    name: pkg.name,
                    description: pkg.description,
                    items: pkg.items.map((entry) => ({
                      name: entry.service.name,
                      quantity: new Intl.NumberFormat("de-DE", { maximumFractionDigits: 3 }).format(entry.quantityMilli / 1000),
                      unit: entry.service.unit,
                      optional: entry.isOptional,
                      group: entry.optionGroup,
                      discountBp: entry.discountBp,
                      archived: !!entry.service.archivedAt,
                    })),
                  }))}
                />
                <FreeItemDialog versionId={version.id} />
              </div>
            }
          />
        </div>

        <section aria-labelledby="konditionen">
          <h2 id="konditionen" className="mb-4 border-b border-line-strong pb-2 text-md">
            Konditionen und Texte
          </h2>
          <ConditionsForm
            data={{
              versionId: version.id,
              lockVersion: version.lockVersion,
              title: quote.title,
              contactId: quote.contactId,
              ownerId: quote.ownerId,
              validUntil: version.validUntil,
              desiredStart: version.desiredStart,
              paymentTermDays: version.paymentTermDays,
              priceDate: version.priceDate,
              intro: version.intro,
              outro: version.outro,
              internalNote: version.internalNote,
              plan: parsePaymentPlan(version.paymentPlan),
              oneTimeNetCents: totals.oneTime.netCents,
              contacts: contacts.map((c) => ({ id: c.id, name: `${c.firstName} ${c.lastName}`, position: c.position, email: c.email })),
              staff,
              milestones,
              defaults: { intro: agency.documentTexts.quoteIntro, outro: agency.documentTexts.quoteOutro },
              today,
            }}
          />
        </section>

        {changes && previous && <Changes changes={changes} previousNo={previous.versionNo} />}
        <Questions questions={questions} mayAnswer={perms.manage} today={today} timeZone={agency.timezone} />
      </div>
    );
  } else {
    main = (
      <div className="min-w-0 space-y-10">
        <div>
          <div className="mb-4 flex flex-wrap items-center gap-x-4 gap-y-2">
            {workable && <ModeSwitch editHref={href} previewHref={`${href}&ansicht=vorschau`} mode="preview" />}
            <p className="flex min-w-0 items-baseline gap-2 text-sm text-ink-mute">
              <Icon name={isDraft ? "eye" : "lock"} size={13} className="flex-none translate-y-0.5" />
              <span className="min-w-0">
                {isDraft
                  ? `Vorschau des Entwurfs – so erhält ${contactName ?? "der Kunde"} das Angebot.`
                  : `Versandte Fassung${version.sentAt ? ` vom ${formatDay(version.sentAt)}` : ""} – unveränderlich. ${
                      version.status === "ACCEPTED" ? "Die Auswahl des Kunden und der bestätigte Betrag stehen unter „Stand“." : "Änderungen entstehen als neue Version."
                    }`}
              </span>
            </p>
          </div>
          {doc && <DocumentPreview doc={doc} logoUrl={logoUrl} className="max-w-[58rem]" />}
        </div>
        {changes && previous && <Changes changes={changes} previousNo={previous.versionNo} />}
        <Questions questions={questions} mayAnswer={perms.manage} today={today} timeZone={agency.timezone} />
      </div>
    );
  }

  return (
    <div>
      <Link href="/vertrieb/angebote" className="mb-4 inline-flex items-center gap-1.5 text-sm text-ink-mute hover:text-ink">
        <Icon name="arrow-left" size={12} /> Angebote
      </Link>

      <header className="mb-5">
        <div className="grid gap-x-8 gap-y-3 lg:grid-cols-[minmax(0,1fr)_auto] lg:items-end">
          <div className="min-w-0 max-w-4xl">
            <p className="mb-1.5 flex flex-wrap items-center gap-x-3 gap-y-1">
              <span className="label num">{quote.number}</span>
              <span className="label">Version {version.versionNo}</span>
              <State tone={state.tone}>{state.label}</State>
              {quote.status === "WITHDRAWN" && version.id !== withdrawnId && <State tone="neutral">Angebot zurückgezogen</State>}
              {openQuestions > 0 && (
                <a href="#fragen" className="state state-warn underline decoration-amber-line underline-offset-2">
                  {openQuestions === 1 ? "1 offene Rückfrage" : `${openQuestions} offene Rückfragen`}
                </a>
              )}
            </p>
            <h1 className="text-2xl [overflow-wrap:anywhere]">{quote.title}</h1>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <a href={pdfHref} target="_blank" rel="noopener" className="btn btn-secondary">
              <Icon name="file" size={14} /> {isDraft ? "Entwurf als PDF" : "PDF"}
            </a>
            {perms.manage && !isDraft && quote.status !== "ACCEPTED" && !draftVersion && (
              <ActionButton action={newVersionAction} fields={{ quoteId: quote.id }} className="btn btn-secondary">
                <Icon name="copy" size={14} /> Neue Version anlegen
              </ActionButton>
            )}
            {!isDraft && draftVersion && (
              <Link href={`${base}?version=${draftVersion.versionNo}`} className="btn btn-secondary">
                Zum Entwurf der Version {draftVersion.versionNo} <Icon name="arrow-right" size={12} />
              </Link>
            )}
            {sendContext && <SendDialog context={sendContext} />}
          </div>
        </div>
        <dl className="mt-4 grid grid-cols-2 gap-x-6 gap-y-3 border-y border-line py-3 lg:grid-cols-4">
          <Fact label="Kunde">
            {perms.customers ? (
              <Link href={`/kunden/${quote.company.id}`} className="link">
                {quote.company.name}
              </Link>
            ) : (
              quote.company.name
            )}
            {quote.brand && <span className="block text-sm text-ink-mute">Marke {quote.brand.name}</span>}
          </Fact>
          <Fact label="Empfänger">
            {contactName ?? <span className="text-ink-mute">–</span>}
            {quote.contact?.position && <span className="block text-sm text-ink-mute [hyphens:auto] [overflow-wrap:break-word]">{quote.contact.position}</span>}
          </Fact>
          <Fact label={version.status === "ACCEPTED" ? "Angenommen am" : "Gültig bis"}>
            {version.status === "ACCEPTED" ? (
              <span className="num">{formatDay(version.acceptedAt)}</span>
            ) : (
              <>
                <span className={`num ${expired ? "font-medium text-red" : ""}`}>{formatDay(version.validUntil)}</span>
                {version.validUntil && (isDraft || version.status === "SENT") && <span className="block text-sm text-ink-mute">{relativeDay(version.validUntil, today)}</span>}
              </>
            )}
          </Fact>
          <Fact label="Verantwortlich">{owner?.name ?? <span className="text-ink-mute">–</span>}</Fact>
        </dl>
      </header>

      <VersionNav quoteId={quote.id} versions={versions} currentId={version.id} today={today} withdrawnId={withdrawnId} />

      <div className="grid gap-x-10 gap-y-10 xl:grid-cols-[minmax(0,1fr)_17rem] 2xl:grid-cols-[minmax(0,1fr)_19rem]">
        {main}
        {rail}
      </div>
    </div>
  );
}
