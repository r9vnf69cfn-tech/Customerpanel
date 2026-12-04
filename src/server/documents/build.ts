import "server-only";
import { addDays, formatDay, formatPeriod, isoDay } from "@/lib/dates";
import type { Db } from "@/lib/db";
import { formatDuration, formatMoney, formatPercent, formatQuantity, lineNet, splitByShares, totals } from "@/lib/money";
import { isDirectMedia, quoteTotals, type CalcItem } from "@/lib/quote-calc";
import { loadAgency, type Agency } from "@/lib/settings";
import { ActionError } from "@/lib/errors";
import { renderPlaceholders } from "@/server/mail";
import { parsePaymentPlan, parseTemplate, type PaymentPlanStep } from "@/server/template-types";
import { DOCUMENT_TITLES, type DocAgency, type DocLine, type DocSection, type DocTable, type DocTotals, type DocumentData, type DocumentKind, type InvoiceSnapshot } from "@/server/documents/types";

// Stellt Belege aus den Geschäftsdaten zusammen. Das Ergebnis wird beim Versand bzw. bei der
// Finalisierung gespeichert und danach nie wieder aus den Stammdaten neu berechnet.

export function agencySnapshot(agency: Agency): DocAgency {
  return {
    name: agency.name,
    legalName: agency.legalName,
    street: agency.street,
    zip: agency.zip,
    city: agency.city,
    country: agency.country,
    email: agency.email,
    phone: agency.phone,
    website: agency.website,
    bankName: agency.bankName,
    iban: agency.iban,
    bic: agency.bic,
    accountHolder: agency.accountHolder,
    vatId: agency.vatId,
    taxNumber: agency.taxNumber,
    registerCourt: agency.registerCourt,
    registerNumber: agency.registerNumber,
    managingDirectors: agency.managingDirectors,
    logoFileId: agency.logoFileId,
    accentColor: agency.pdfDesign.accentColor,
    showSignet: agency.pdfDesign.showSignet,
    footerNote: agency.pdfDesign.footerNote,
    paperTone: agency.pdfDesign.paperTone,
  };
}

export interface AddressSnapshot {
  recipient: string;
  addressLine: string | null;
  street: string;
  zip: string;
  city: string;
  country: string;
  countryCode: string;
  email: string | null;
  vatId: string | null;
  leitwegId: string | null;
}

export function recipientLines(address: AddressSnapshot, contactName?: string | null): string[] {
  return [
    address.recipient,
    address.addressLine ?? "",
    contactName ?? "",
    address.street,
    `${address.zip} ${address.city}`.trim(),
    address.country && address.country !== "Deutschland" ? address.country : "",
  ].filter((line) => line.trim().length > 0);
}

export function salutation(contact?: { salutation: string | null; firstName: string; lastName: string } | null): string {
  if (!contact) return "Guten Tag,";
  if (contact.salutation === "Frau" || contact.salutation === "Herr") return `Guten Tag ${contact.salutation} ${contact.lastName},`;
  return `Guten Tag ${contact.firstName} ${contact.lastName},`;
}

export function contactName(contact?: { salutation: string | null; firstName: string; lastName: string } | null): string | null {
  if (!contact) return null;
  return [contact.salutation, contact.firstName, contact.lastName].filter(Boolean).join(" ");
}

/** Rechnungsanschrift eines Kunden als eingefrorener Stand. */
export async function addressSnapshot(client: Db, companyId: string, billingAddressId?: string | null): Promise<AddressSnapshot> {
  const company = await client.company.findUnique({ where: { id: companyId }, include: { billingAddresses: true, locations: true } });
  if (!company) throw new ActionError("Der Kunde wurde nicht gefunden.");
  const address = company.billingAddresses.find((a) => a.id === billingAddressId) ?? company.billingAddresses.find((a) => a.isDefault) ?? company.billingAddresses[0];
  if (address) {
    return {
      recipient: address.recipient,
      addressLine: address.addressLine,
      street: address.street,
      zip: address.zip,
      city: address.city,
      country: address.country,
      countryCode: address.countryCode,
      email: address.email,
      vatId: address.vatId ?? company.vatId,
      leitwegId: address.leitwegId ?? company.leitwegId,
    };
  }
  const location = company.locations[0];
  return {
    recipient: company.legalName || company.name,
    addressLine: null,
    street: location?.street ?? "",
    zip: location?.zip ?? "",
    city: location?.city ?? "",
    country: location?.country ?? "Deutschland",
    countryCode: "DE",
    email: null,
    vatId: company.vatId,
    leitwegId: company.leitwegId,
  };
}

const TRIGGER_TEXT: Record<PaymentPlanStep["trigger"], string> = {
  ORDER_START: "bei Auftragsstart",
  MILESTONE: "bei erreichtem Meilenstein",
  DATE: "zum vereinbarten Termin",
  COMPLETION: "nach Abschluss",
};

export function paymentPlanRows(steps: PaymentPlanStep[], netCents: number, milestoneTitle?: (key: string) => string | undefined): DocTable["rows"] {
  if (steps.length === 0 || netCents <= 0) return [];
  const parts = splitByShares(netCents, steps.map((s) => s.percentBp));
  return steps.map((step, i) => {
    let when = TRIGGER_TEXT[step.trigger];
    // Der Kunde liest den Namen des Meilensteins, nie den internen Schlüssel.
    const milestone = step.trigger === "MILESTONE" && step.milestoneKey ? milestoneTitle?.(step.milestoneKey) : undefined;
    if (milestone) when = `bei Meilenstein „${milestone}“`;
    if (step.trigger === "DATE" && step.offsetDays !== undefined) when = `${step.offsetDays} Tage nach Auftragsstart`;
    return { label: step.label, detail: `${formatPercent(step.percentBp)} · ${when}`, value: `${formatMoney(parts[i])} netto` };
  });
}

/** Namen der Meilensteine aus den veröffentlichten Arbeitsabläufen der angebotenen Leistungen. */
async function milestoneTitles(client: Db, serviceIds: (string | null)[]): Promise<Map<string, string>> {
  const titles = new Map<string, string>();
  const ids = [...new Set(serviceIds.filter((id): id is string => !!id))];
  if (ids.length === 0) return titles;
  const services = await client.service.findMany({
    where: { id: { in: ids }, templateId: { not: null } },
    select: { template: { select: { versions: { where: { status: "PUBLISHED" }, orderBy: { versionNo: "desc" }, take: 1, select: { definition: true } } } } },
  });
  for (const service of services) {
    const definition = service.template?.versions[0]?.definition;
    if (!definition) continue;
    for (const milestone of parseTemplate(definition).milestones) if (!titles.has(milestone.key)) titles.set(milestone.key, milestone.title);
  }
  return titles;
}

function taxNote(agency: Agency): string {
  return agency.smallBusiness ? agency.documentTexts.smallBusinessNote : "Alle Preise verstehen sich zuzüglich der gesetzlichen Umsatzsteuer.";
}

function totalsBlock(heading: string | undefined, t: ReturnType<typeof totals>, strongLabel: string, smallBusiness: boolean): DocTotals {
  const rows: DocTotals["rows"] = [{ label: "Summe netto", value: formatMoney(t.netCents) }];
  if (!smallBusiness) for (const g of t.taxGroups) rows.push({ label: `Umsatzsteuer ${formatPercent(g.taxRateBp)}`, value: formatMoney(g.taxCents) });
  rows.push({ label: strongLabel, value: formatMoney(smallBusiness ? t.netCents : t.grossCents), strong: true });
  return { heading, rows };
}

interface QuoteLineSource extends CalcItem {
  description: string;
  unit: string;
  termMonths: number | null;
  includedRevisions: number;
  contractTerms: unknown;
  sortOrder: number;
}

function quoteLine(item: QuoteLineSource, pos: number, mixedTax: boolean, variantLabel: string | null): DocLine {
  const notes: string[] = [];
  if (item.includedRevisions > 0 && item.billing === "ONE_TIME") notes.push(`${item.includedRevisions} Korrekturschleife${item.includedRevisions === 1 ? "" : "n"} enthalten`);
  let tag: string | undefined;
  if (item.optionGroup) tag = item.selected ? `${variantLabel ?? "Variante"} – gewählt` : `${variantLabel ?? "Variante"} – Alternative`;
  else if (item.isOptional) tag = item.selected ? "Optional – gewählt" : "Optional – nicht in der Summe";
  return {
    kind: "ITEM",
    pos: String(pos),
    title: item.title,
    description: item.description,
    note: notes.join(" · ") || undefined,
    quantity: formatQuantity(item.quantityMilli),
    unit: item.unit,
    unitPrice: formatMoney(item.unitPriceCents),
    discount: item.discountBp > 0 ? formatPercent(item.discountBp) : "",
    taxRate: mixedTax ? `${formatPercent(item.taxRateBp)} USt.` : "",
    net: formatMoney(lineNet(item)),
    tag,
    muted: !item.selected,
  };
}

function termsText(item: QuoteLineSource): string {
  const terms = (item.contractTerms && typeof item.contractTerms === "object" ? item.contractTerms : {}) as {
    includedMinutes?: number | null;
    noticeDays?: number;
    minTermMonths?: number;
    rolloverPolicy?: string;
    overagePolicy?: string;
    overageRateCents?: number | null;
  };
  const parts: string[] = [];
  const minTerm = item.termMonths ?? terms.minTermMonths ?? 0;
  parts.push(minTerm > 0 ? `Mindestlaufzeit ${minTerm} Monate` : "ohne Mindestlaufzeit");
  parts.push(`Kündigungsfrist ${terms.noticeDays ?? 30} Tage zum Monatsende`);
  if (terms.includedMinutes) {
    parts.push(`${formatDuration(terms.includedMinutes)} Betreuung je Monat enthalten`);
    parts.push(terms.rolloverPolicy === "CARRY_OVER" ? "nicht genutzte Zeit wird in den Folgemonat übertragen" : "nicht genutzte Zeit verfällt am Monatsende");
    if (terms.overagePolicy === "BILL" && terms.overageRateCents) parts.push(`Mehraufwand ${formatMoney(terms.overageRateCents)} je Stunde`);
    if (terms.overagePolicy === "APPROVAL") parts.push("Mehraufwand nur nach Ihrer Freigabe");
  }
  return parts.join(" · ");
}

export interface QuoteDocumentOptions {
  watermark?: string | null;
  /** Abweichende Auswahl (z. B. Vorschau der Kundenauswahl oder bestätigte Auswahl). */
  selection?: string[] | null;
  kind?: "QUOTE" | "ORDER_CONFIRMATION";
  orderNumber?: string | null;
}

/** Angebot bzw. Auftragsbestätigung einer konkreten Angebotsversion. */
export async function buildQuoteDocument(client: Db, versionId: string, options: QuoteDocumentOptions = {}): Promise<DocumentData> {
  const version = await client.quoteVersion.findUnique({
    where: { id: versionId },
    include: { quote: { include: { company: true, contact: true } }, items: { orderBy: { sortOrder: "asc" } } },
  });
  if (!version) throw new ActionError("Das Angebot wurde nicht gefunden.");
  const agency = await loadAgency(client);
  const owner = version.quote.ownerId ? await client.user.findUnique({ where: { id: version.quote.ownerId }, select: { name: true } }) : null;
  const address = await addressSnapshot(client, version.quote.companyId);
  const confirmation = options.kind === "ORDER_CONFIRMATION";
  const selection = options.selection ? new Set(options.selection) : null;

  let items: QuoteLineSource[] = version.items.map((item) => ({ ...item, selected: selection ? selection.has(item.id) : item.selected }));
  if (confirmation) items = items.filter((i) => i.selected);
  const billable = items.filter((i) => !isDirectMedia(i));
  const media = items.filter((i) => isDirectMedia(i) && i.selected);
  const mixedTax = new Set(billable.map((i) => i.taxRateBp)).size > 1;
  const variantLabels = new Map<string, string>();
  [...new Set(billable.map((i) => i.optionGroup).filter((g): g is string => !!g))].forEach((g) => variantLabels.set(g, g));

  const sections: DocSection[] = [];
  let pos = 0;
  const oneTime = billable.filter((i) => i.billing === "ONE_TIME");
  const monthly = billable.filter((i) => i.billing === "MONTHLY");
  if (oneTime.length) sections.push({ heading: "Einmalige Leistungen", lines: oneTime.map((i) => quoteLine(i, ++pos, mixedTax, i.optionGroup ? variantLabels.get(i.optionGroup) ?? null : null)) });
  if (monthly.length) {
    sections.push({
      heading: "Monatliche Leistungen",
      hint: "Preise je Monat",
      lines: monthly.map((i) => quoteLine(i, ++pos, mixedTax, i.optionGroup ? variantLabels.get(i.optionGroup) ?? null : null)),
    });
  }

  const t = quoteTotals(items);
  const totalBlocks: DocTotals[] = [];
  if (oneTime.some((i) => i.selected)) totalBlocks.push(totalsBlock(monthly.length ? "Einmalig" : undefined, t.oneTime, "Gesamtbetrag", agency.smallBusiness));
  if (monthly.some((i) => i.selected)) totalBlocks.push(totalsBlock("Monatlich", t.monthly, "Monatlicher Betrag", agency.smallBusiness));

  const tables: DocTable[] = [];
  const plan = parsePaymentPlan(version.paymentPlan);
  const milestones = plan.some((s) => s.trigger === "MILESTONE") ? await milestoneTitles(client, version.items.map((i) => i.serviceId)) : null;
  const planRows = paymentPlanRows(plan, t.oneTime.netCents, (key) => milestones?.get(key));
  if (planRows.length > 1) {
    tables.push({ heading: "Zahlungsplan der einmaligen Leistungen", hint: oneTime.some((i) => i.isOptional || i.optionGroup) && !confirmation ? "Bezogen auf die aktuelle Auswahl" : undefined, rows: planRows });
  }
  if (monthly.some((i) => i.selected)) {
    tables.push({
      heading: "Laufzeit der monatlichen Leistungen",
      rows: monthly.filter((i) => i.selected).map((i) => ({ label: i.title, detail: termsText(i), value: `${formatMoney(lineNet(i))} je Monat` })),
    });
  }
  if (media.length) {
    tables.push({
      heading: "Werbebudget",
      hint: "Nicht Bestandteil unserer Rechnung – Sie zahlen direkt an die Plattform",
      rows: media.map((i) => ({ label: i.title, detail: i.description || undefined, value: `${formatMoney(lineNet(i))}${i.billing === "MONTHLY" ? " je Monat" : ""}` })),
    });
  }

  const notes = [taxNote(agency)];
  if (!confirmation && version.validUntil) notes.push(`Dieses Angebot ist bis zum ${formatDay(version.validUntil)} gültig. Zahlungsziel: ${version.paymentTermDays} Tage ab Rechnungsdatum.`);
  if (confirmation) notes.push(`Zahlungsziel: ${version.paymentTermDays} Tage ab Rechnungsdatum.`);

  const kind: DocumentKind = confirmation ? "ORDER_CONFIRMATION" : "QUOTE";
  const meta = confirmation
    ? [
        { label: "Auftragsnummer", value: options.orderNumber ?? "–" },
        { label: "Datum", value: formatDay(version.acceptedAt ?? new Date()) },
        { label: "Angebot", value: `${version.quote.number} · Version ${version.versionNo}` },
        { label: "Bestätigt von", value: version.acceptedByName ?? "–" },
        { label: "Kundennummer", value: version.quote.company.number },
      ]
    : [
        { label: "Angebotsnummer", value: version.quote.number },
        { label: "Version", value: String(version.versionNo) },
        { label: "Datum", value: formatDay(version.sentAt ?? new Date()) },
        { label: "Gültig bis", value: formatDay(version.validUntil) },
        { label: "Kundennummer", value: version.quote.company.number },
      ];
  if (owner) meta.push({ label: "Ihre Ansprechperson", value: owner.name });
  if (version.desiredStart) meta.push({ label: "Gewünschter Start", value: formatDay(version.desiredStart) });

  return {
    kind,
    title: DOCUMENT_TITLES[kind],
    number: confirmation ? (options.orderNumber ?? null) : version.quote.number,
    watermark: options.watermark ?? null,
    agency: agencySnapshot(agency),
    recipientLines: recipientLines(address, contactName(version.quote.contact)),
    meta,
    subject: version.quote.title,
    salutation: salutation(version.quote.contact),
    intro: confirmation ? agency.documentTexts.orderConfirmationIntro : version.intro || agency.documentTexts.quoteIntro,
    sections,
    totals: totalBlocks,
    tables,
    notes,
    outro: confirmation ? "" : version.outro || agency.documentTexts.quoteOutro,
    closing: `Mit freundlichen Grüßen\n\n${owner?.name ?? agency.name}\n${agency.legalName || agency.name}`,
  };
}

function epcPayload(agency: DocAgency, grossCents: number, reference: string): string | null {
  const iban = agency.iban.replace(/\s+/g, "").toUpperCase();
  if (!iban || grossCents <= 0 || grossCents > 99999999999) return null;
  const name = (agency.accountHolder || agency.legalName || agency.name).slice(0, 70);
  return ["BCD", "002", "1", "SCT", agency.bic.replace(/\s+/g, ""), name, iban, `EUR${(grossCents / 100).toFixed(2)}`, "", "", reference.slice(0, 140)].join("\n");
}

export interface InvoiceDocumentOptions {
  watermark?: string | null;
  /** Für Entwürfe: Nummer und Datum der Vorschau. */
  number?: string | null;
  issueDate?: Date | null;
}

/** Rechnung, Teil- oder Schlussrechnung, Storno oder Korrektur mit allen maschinenlesbaren Werten. */
export async function buildInvoiceDocument(client: Db, invoiceId: string, options: InvoiceDocumentOptions = {}): Promise<InvoiceSnapshot> {
  const invoice = await client.invoice.findUnique({
    where: { id: invoiceId },
    include: { company: true, order: true, lines: { orderBy: { sortOrder: "asc" } }, relatedInvoice: true },
  });
  if (!invoice) throw new ActionError("Die Rechnung wurde nicht gefunden.");
  const agency = await loadAgency(client);
  const agencyDoc = agencySnapshot(agency);
  const address = invoice.billingAddress as unknown as AddressSnapshot;
  const number = options.number ?? invoice.number;
  const issueDate = options.issueDate ?? invoice.issueDate ?? new Date();
  const dueDate = invoice.dueDate ?? addDays(new Date(Date.UTC(issueDate.getUTCFullYear(), issueDate.getUTCMonth(), issueDate.getUTCDate())), invoice.paymentTermDays);
  const kind = invoice.type as DocumentKind;
  const credit = invoice.type === "CANCELLATION" || invoice.grossCents < 0;

  const visible = invoice.lines.filter((l) => l.kind !== "INCLUDED");
  const itemLines = visible.filter((l) => l.kind !== "DEDUCTION");
  const deductions = visible.filter((l) => l.kind === "DEDUCTION");
  const mixedTax = new Set(visible.map((l) => l.taxRateBp)).size > 1;
  const toLine = (line: (typeof visible)[number], pos: string): DocLine => {
    const period = line.servicePeriodStart ? `Leistungszeitraum ${formatPeriod(line.servicePeriodStart, line.servicePeriodEnd ?? line.servicePeriodStart)}` : "";
    return {
      kind: line.kind === "DEDUCTION" ? "DEDUCTION" : "ITEM",
      pos,
      title: line.title,
      description: line.description,
      note: [period, line.sourceLabel ?? ""].filter(Boolean).join(" · ") || undefined,
      quantity: line.kind === "DEDUCTION" ? "" : formatQuantity(line.quantityMilli),
      unit: line.kind === "DEDUCTION" ? "" : line.unit,
      unitPrice: line.kind === "DEDUCTION" ? "" : formatMoney(line.unitPriceCents),
      discount: line.discountBp > 0 ? formatPercent(line.discountBp) : "",
      taxRate: mixedTax ? `${formatPercent(line.taxRateBp)} USt.` : "",
      net: formatMoney(line.netCents),
    };
  };
  const sections: DocSection[] = [];
  if (itemLines.length) sections.push({ heading: credit ? "Stornierte Leistungen" : "Leistungen", lines: itemLines.map((l, i) => toLine(l, String(i + 1))) });
  if (deductions.length) sections.push({ heading: "Abzüglich bereits berechneter Teilrechnungen", lines: deductions.map((l) => toLine(l, "")) });

  const t = totals(visible.map((l) => ({ netCents: l.netCents, taxRateBp: agency.smallBusiness ? 0 : l.taxRateBp })));
  const totalRows: DocTotals["rows"] = [];
  if (deductions.length) {
    totalRows.push({ label: "Leistungen netto", value: formatMoney(itemLines.reduce((sum, l) => sum + l.netCents, 0)) });
    totalRows.push({ label: "Bereits berechnet netto", value: formatMoney(deductions.reduce((sum, l) => sum + l.netCents, 0)) });
  }
  totalRows.push({ label: deductions.length ? "Verbleibend netto" : "Summe netto", value: formatMoney(t.netCents) });
  if (!agency.smallBusiness) for (const g of t.taxGroups) totalRows.push({ label: `Umsatzsteuer ${formatPercent(g.taxRateBp)}`, value: formatMoney(g.taxCents) });
  totalRows.push({ label: credit ? "Gutschriftsbetrag" : "Rechnungsbetrag", value: formatMoney(t.grossCents), strong: true });

  const periodLabel = invoice.servicePeriodStart
    ? formatPeriod(invoice.servicePeriodStart, invoice.servicePeriodEnd ?? invoice.servicePeriodStart)
    : "entspricht dem Rechnungsdatum";
  const meta = [
    { label: kind === "CANCELLATION" || kind === "CORRECTION" ? "Belegnummer" : "Rechnungsnummer", value: number ?? "wird bei Ausstellung vergeben" },
    { label: "Datum", value: formatDay(issueDate) },
    { label: "Leistungszeitraum", value: periodLabel },
    { label: "Kundennummer", value: invoice.company.number },
  ];
  if (invoice.order) meta.push({ label: "Auftrag", value: invoice.order.number });
  if (invoice.relatedInvoice?.number) meta.push({ label: invoice.type === "CANCELLATION" ? "Storniert" : "Bezug", value: invoice.relatedInvoice.number });
  if (address.vatId) meta.push({ label: "Ihre USt-IdNr.", value: address.vatId });
  if (invoice.buyerReference) meta.push({ label: "Ihre Referenz", value: invoice.buyerReference });

  const notes: string[] = [];
  if (agency.smallBusiness) notes.push(agency.documentTexts.smallBusinessNote);
  if (invoice.type === "PARTIAL") notes.push(agency.documentTexts.partialInvoiceNote);
  if (invoice.type === "FINAL" && deductions.length) notes.push(agency.documentTexts.finalInvoiceNote);
  if (invoice.type === "CANCELLATION") notes.push(agency.documentTexts.cancellationNote);

  const vars = { nummer: number ?? "(wird bei Ausstellung vergeben)", faellig: formatDay(dueDate), betrag: formatMoney(t.grossCents) };
  const payable = !credit && t.grossCents > 0;
  const document: DocumentData = {
    kind,
    title: invoice.title || DOCUMENT_TITLES[kind],
    number: number ?? null,
    watermark: options.watermark ?? null,
    agency: agencyDoc,
    recipientLines: recipientLines(address),
    meta,
    subject: invoice.order ? invoice.order.title : "",
    salutation: "Guten Tag,",
    intro: renderPlaceholders(invoice.intro || (credit ? "" : agency.documentTexts.invoiceIntro), vars),
    sections,
    totals: [{ rows: totalRows }],
    tables: [],
    notes,
    outro: payable ? renderPlaceholders(invoice.outro || agency.documentTexts.invoiceOutro, vars) : renderPlaceholders(invoice.outro, vars),
    closing: `Mit freundlichen Grüßen\n\n${agency.legalName || agency.name}`,
    payment: payable
      ? {
          headline: `Zahlbar bis ${formatDay(dueDate)} ohne Abzug`,
          rows: [
            { label: "Empfänger", value: agencyDoc.accountHolder || agencyDoc.legalName || agencyDoc.name },
            { label: "IBAN", value: agencyDoc.iban || "–" },
            { label: "BIC", value: agencyDoc.bic || "–" },
            { label: "Bank", value: agencyDoc.bankName || "–" },
            { label: "Verwendungszweck", value: number ?? "Rechnungsnummer" },
            { label: "Betrag", value: formatMoney(t.grossCents) },
          ],
          epc: number ? epcPayload(agencyDoc, t.grossCents, number) : null,
        }
      : undefined,
  };

  return {
    document,
    figures: {
      number: number ?? "",
      type: invoice.type,
      issueDate: isoDay(issueDate),
      dueDate: payable ? isoDay(dueDate) : null,
      servicePeriodStart: invoice.servicePeriodStart ? isoDay(invoice.servicePeriodStart) : null,
      servicePeriodEnd: invoice.servicePeriodEnd ? isoDay(invoice.servicePeriodEnd) : null,
      currency: agency.currency,
      netCents: t.netCents,
      taxCents: t.taxCents,
      grossCents: t.grossCents,
      taxGroups: t.taxGroups,
      lines: visible.map((l) => ({
        kind: l.kind,
        title: l.title,
        description: l.description,
        quantityMilli: l.quantityMilli,
        unit: l.unit,
        unitPriceCents: l.unitPriceCents,
        discountBp: l.discountBp,
        taxRateBp: agency.smallBusiness ? 0 : l.taxRateBp,
        netCents: l.netCents,
        costKind: l.costKind,
        servicePeriodStart: l.servicePeriodStart ? isoDay(l.servicePeriodStart) : null,
        servicePeriodEnd: l.servicePeriodEnd ? isoDay(l.servicePeriodEnd) : null,
      })),
      seller: agencyDoc,
      buyer: {
        name: address.recipient,
        addressLine: address.addressLine,
        street: address.street,
        zip: address.zip,
        city: address.city,
        countryCode: address.countryCode || "DE",
        vatId: address.vatId,
        email: address.email,
        leitwegId: address.leitwegId,
        customerNumber: invoice.company.number,
      },
      buyerReference: invoice.buyerReference ?? address.leitwegId ?? null,
      relatedNumber: invoice.relatedInvoice?.number ?? null,
      paymentTermDays: invoice.paymentTermDays,
      smallBusiness: agency.smallBusiness,
    },
  };
}
