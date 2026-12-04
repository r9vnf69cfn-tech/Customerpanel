import type { InvoiceSnapshot } from "@/server/documents/types";

// Strukturierte E-Rechnung im Format XRechnung 3.0 (UBL 2.1 Invoice, EN 16931).
//
// Die Datei entsteht ausschließlich aus den eingefrorenen Zahlenwerten der ausgestellten
// Rechnung. Vor der Ausgabe prüft `validateEInvoice` Pflichtangaben und Rechenregeln der
// Norm (Auswahl der Geschäftsregeln BR-*, BR-CO-*, BR-DE-*). Die Prüfung ersetzt nicht den
// offiziellen KoSIT-Validator; sie verhindert, dass offensichtlich unvollständige oder
// rechnerisch widersprüchliche Dateien ausgegeben werden. Belege, die die Prüfung nicht
// bestehen, erhalten keine XML-Datei – die Gründe werden an der Rechnung angezeigt.

type Figures = InvoiceSnapshot["figures"];

export const XRECHNUNG_CUSTOMIZATION = "urn:cen.eu:en16931:2017#compliant#urn:xeinkauf.de:kosit:xrechnung_3.0";
export const XRECHNUNG_PROFILE = "urn:fdc:peppol.eu:2017:poacc:billing:01:1.0";

const TYPE_CODES: Record<string, string> = { INVOICE: "380", FINAL: "380", PARTIAL: "326", CANCELLATION: "384", CORRECTION: "384" };

/** UN/ECE Recommendation 20 – Einheitencodes für gängige Agentureinheiten. */
export function unitCode(unit: string): string {
  const u = unit.trim().toLowerCase().replace(/\.$/, "");
  if (["pauschal", "pauschale", "psch"].includes(u)) return "LS";
  if (["std", "stunde", "stunden", "h"].includes(u)) return "HUR";
  if (["tag", "tage", "tagessatz", "pt"].includes(u)) return "DAY";
  if (["monat", "monate", "mon"].includes(u)) return "MON";
  if (["stück", "stk", "st"].includes(u)) return "H87";
  if (["jahr", "jahre"].includes(u)) return "ANN";
  if (["woche", "wochen"].includes(u)) return "WEE";
  return "C62";
}

const amount = (cents: number) => (cents / 100).toFixed(2);
const quantity = (milli: number) => {
  const s = (milli / 1000).toFixed(3);
  return s.replace(/\.?0+$/, "") || "0";
};
const percent = (bp: number) => (bp / 100).toFixed(2).replace(/\.?0+$/, "") || "0";

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;")
    // In XML 1.0 unzulässige Steuerzeichen entfernen
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "");
}

function el(name: string, value: string | null | undefined, attrs: Record<string, string> = {}): string {
  if (value === null || value === undefined || value === "") return "";
  const attributes = Object.entries(attrs)
    .map(([k, v]) => ` ${k}="${escapeXml(v)}"`)
    .join("");
  return `<${name}${attributes}>${escapeXml(value)}</${name}>`;
}

function group(name: string, ...children: string[]): string {
  const inner = children.filter(Boolean).join("");
  return inner ? `<${name}>${inner}</${name}>` : "";
}

/** Prüft eine IBAN (Länge, Zeichen, Prüfziffer nach ISO 13616). */
export function isValidIban(raw: string): boolean {
  const iban = raw.replace(/\s+/g, "").toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban)) return false;
  const rearranged = iban.slice(4) + iban.slice(0, 4);
  let remainder = 0;
  for (const char of rearranged) {
    const value = char >= "A" ? String(char.charCodeAt(0) - 55) : char;
    for (const digit of value) remainder = (remainder * 10 + Number(digit)) % 97;
  }
  return remainder === 1;
}

function taxCategory(rateBp: number, smallBusiness: boolean): { id: string; reason: string | null } {
  if (rateBp > 0) return { id: "S", reason: null };
  if (smallBusiness) return { id: "E", reason: "Kein Ausweis von Umsatzsteuer gemäß § 19 UStG" };
  return { id: "E", reason: "Steuerbefreite Leistung" };
}

export interface EInvoiceIssue {
  rule: string;
  message: string;
}

/** Pflichtangaben und Rechenregeln. Leere Liste = Datei darf ausgegeben werden. */
export function validateEInvoice(f: Figures): EInvoiceIssue[] {
  const issues: EInvoiceIssue[] = [];
  const need = (ok: unknown, rule: string, message: string) => {
    if (!ok) issues.push({ rule, message });
  };
  need(f.number.trim(), "BR-02", "Die Rechnungsnummer fehlt.");
  need(/^\d{4}-\d{2}-\d{2}$/.test(f.issueDate), "BR-03", "Das Rechnungsdatum fehlt.");
  need(f.currency === "EUR", "BR-05", "Die Währung muss EUR sein.");
  need(TYPE_CODES[f.type], "BR-04", "Die Belegart ist unbekannt.");
  need((f.buyerReference ?? f.buyer.customerNumber).trim(), "BR-DE-15", "Die Käuferreferenz (Leitweg-ID oder Kundenreferenz) fehlt.");
  // Verkäufer
  need(f.seller.legalName.trim() || f.seller.name.trim(), "BR-06", "Der Name der Agentur fehlt.");
  need(f.seller.street.trim(), "BR-08", "Die Straße der Agentur fehlt.");
  need(f.seller.city.trim(), "BR-DE-3", "Der Ort der Agentur fehlt.");
  need(f.seller.zip.trim(), "BR-DE-4", "Die Postleitzahl der Agentur fehlt.");
  need(f.seller.vatId.trim() || f.seller.taxNumber.trim(), "BR-CO-26", "USt-IdNr. oder Steuernummer der Agentur fehlt.");
  need(f.seller.managingDirectors.trim() || f.seller.name.trim(), "BR-DE-5", "Der Name der Ansprechperson der Agentur fehlt.");
  need(f.seller.phone.trim(), "BR-DE-6", "Die Telefonnummer der Agentur fehlt.");
  need(/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(f.seller.email.trim()), "BR-DE-7", "Die E-Mail-Adresse der Agentur fehlt oder ist ungültig.");
  // Käufer
  need(f.buyer.name.trim(), "BR-07", "Der Name des Rechnungsempfängers fehlt.");
  need(f.buyer.city.trim(), "BR-DE-8", "Der Ort des Rechnungsempfängers fehlt.");
  need(f.buyer.zip.trim(), "BR-DE-9", "Die Postleitzahl des Rechnungsempfängers fehlt.");
  need(/^[A-Z]{2}$/.test(f.buyer.countryCode), "BR-11", "Der Ländercode des Rechnungsempfängers fehlt.");
  need(f.buyer.email && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(f.buyer.email.trim()), "PEPPOL-EN16931-R010", "Die E-Mail-Adresse des Rechnungsempfängers (elektronische Adresse) fehlt in der Rechnungsanschrift.");
  // Zahlung
  if (f.grossCents > 0) {
    need(f.seller.iban.trim(), "BR-DE-23", "Die IBAN der Agentur fehlt.");
    if (f.seller.iban.trim()) need(isValidIban(f.seller.iban), "BR-CO-27", "Die IBAN der Agentur ist ungültig (Prüfziffer).");
    need(f.dueDate, "BR-CO-25", "Das Fälligkeitsdatum fehlt.");
  }
  // Positionen
  need(f.lines.length > 0, "BR-16", "Die Rechnung enthält keine Position.");
  f.lines.forEach((line, index) => {
    const n = index + 1;
    need(line.title.trim(), "BR-25", `Position ${n}: Die Bezeichnung fehlt.`);
    need(line.quantityMilli !== 0, "BR-22", `Position ${n}: Die Menge fehlt.`);
    need(line.unitPriceCents >= 0, "BR-27", `Position ${n}: Der Einzelpreis darf nicht negativ sein.`);
    const grossLine = Math.sign(line.quantityMilli * line.unitPriceCents) * Math.round(Math.abs(line.quantityMilli * line.unitPriceCents) / 1000);
    const discount = Math.sign(grossLine) * Math.round((Math.abs(grossLine) * line.discountBp) / 10000);
    need(Math.abs(grossLine - discount - line.netCents) <= 1, "PEPPOL-EN16931-R120", `Position ${n}: Menge × Einzelpreis abzüglich Rabatt ergibt nicht den Positionsbetrag.`);
  });
  // Summen
  const lineSum = f.lines.reduce((sum, l) => sum + l.netCents, 0);
  need(lineSum === f.netCents, "BR-CO-10", "Die Summe der Positionen stimmt nicht mit dem Nettobetrag überein.");
  const groupNet = f.taxGroups.reduce((sum, g) => sum + g.netCents, 0);
  const groupTax = f.taxGroups.reduce((sum, g) => sum + g.taxCents, 0);
  need(groupNet === f.netCents, "BR-CO-13", "Die Summe der Steuerbemessungsgrundlagen stimmt nicht mit dem Nettobetrag überein.");
  need(groupTax === f.taxCents, "BR-CO-14", "Die Summe der Steuerbeträge stimmt nicht.");
  for (const g of f.taxGroups) {
    const expected = Math.sign(g.netCents) * Math.round((Math.abs(g.netCents) * g.taxRateBp) / 10000);
    need(Math.abs(expected - g.taxCents) <= 1, "BR-CO-17", `Die Steuer zum Satz ${percent(g.taxRateBp)} % ist nicht korrekt berechnet.`);
    const linesOfRate = f.lines.filter((l) => l.taxRateBp === g.taxRateBp).reduce((sum, l) => sum + l.netCents, 0);
    need(linesOfRate === g.netCents, "BR-S-08", `Die Bemessungsgrundlage zum Satz ${percent(g.taxRateBp)} % entspricht nicht den Positionen.`);
  }
  need(f.netCents + f.taxCents === f.grossCents, "BR-CO-15", "Netto zuzüglich Steuer ergibt nicht den Bruttobetrag.");
  if ((f.type === "CANCELLATION" || f.type === "CORRECTION") && !f.relatedNumber) issues.push({ rule: "BR-55", message: "Der Bezug zur ursprünglichen Rechnung fehlt." });
  return issues;
}

/** Prüft, ob ein XML-Text wohlgeformt geschachtelt ist (jedes Element geschlossen, ein Wurzelelement). */
export function isWellFormed(xml: string): boolean {
  const body = xml.replace(/^<\?xml[^>]*\?>\s*/, "");
  const stack: string[] = [];
  const pattern = /<(\/?)([A-Za-z_][\w:.-]*)([^<>]*?)(\/?)>/g;
  let match: RegExpExecArray | null;
  let roots = 0;
  let last = 0;
  while ((match = pattern.exec(body))) {
    const between = body.slice(last, match.index);
    if (/[<>]/.test(between)) return false;
    if (stack.length === 0 && between.trim()) return false;
    last = pattern.lastIndex;
    const [, closing, name, , selfClosing] = match;
    if (closing) {
      if (stack.pop() !== name) return false;
    } else if (!selfClosing) {
      if (stack.length === 0) roots++;
      stack.push(name);
    } else if (stack.length === 0) roots++;
  }
  return stack.length === 0 && roots === 1 && !body.slice(last).trim() && !/&(?!(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/.test(body);
}

function party(input: {
  endpoint: string | null;
  tradingName?: string | null;
  name: string;
  street: string;
  addressLine?: string | null;
  city: string;
  zip: string;
  countryCode: string;
  vatId?: string | null;
  taxNumber?: string | null;
  registration?: string | null;
  contact?: { name: string; phone: string; email: string } | null;
}): string {
  return group(
    "cac:Party",
    el("cbc:EndpointID", input.endpoint, { schemeID: "EM" }),
    input.tradingName ? group("cac:PartyName", el("cbc:Name", input.tradingName)) : "",
    group(
      "cac:PostalAddress",
      el("cbc:StreetName", input.street),
      el("cbc:AdditionalStreetName", input.addressLine),
      el("cbc:CityName", input.city),
      el("cbc:PostalZone", input.zip),
      group("cac:Country", el("cbc:IdentificationCode", input.countryCode)),
    ),
    input.vatId ? group("cac:PartyTaxScheme", el("cbc:CompanyID", input.vatId.replace(/\s+/g, "")), group("cac:TaxScheme", el("cbc:ID", "VAT"))) : "",
    !input.vatId && input.taxNumber ? group("cac:PartyTaxScheme", el("cbc:CompanyID", input.taxNumber), group("cac:TaxScheme", el("cbc:ID", "FC"))) : "",
    group("cac:PartyLegalEntity", el("cbc:RegistrationName", input.name), el("cbc:CompanyID", input.registration)),
    input.contact ? group("cac:Contact", el("cbc:Name", input.contact.name), el("cbc:Telephone", input.contact.phone), el("cbc:ElectronicMail", input.contact.email)) : "",
  );
}

export interface EInvoiceResult {
  xml: string;
  errors: EInvoiceIssue[];
}

/** Erzeugt die XRechnung. Bei Prüffehlern bleibt `xml` leer. */
export function buildXRechnung(f: Figures): EInvoiceResult {
  const errors = validateEInvoice(f);
  if (errors.length) return { xml: "", errors };
  const cur = { currencyID: f.currency };
  const sellerName = f.seller.legalName || f.seller.name;
  const notes: string[] = [];
  if (f.smallBusiness) notes.push("Gemäß § 19 UStG wird keine Umsatzsteuer berechnet.");
  if (f.type === "PARTIAL") notes.push("Teilrechnung; sie wird in der Schlussrechnung berücksichtigt.");
  if (f.type === "CANCELLATION") notes.push(`Storno der Rechnung ${f.relatedNumber}.`);

  const lines = f.lines
    .map((line, index) => {
      const cat = taxCategory(line.taxRateBp, f.smallBusiness);
      const grossLine = Math.sign(line.quantityMilli * line.unitPriceCents) * Math.round(Math.abs(line.quantityMilli * line.unitPriceCents) / 1000);
      const discount = grossLine - line.netCents;
      return group(
        "cac:InvoiceLine",
        el("cbc:ID", String(index + 1)),
        el("cbc:InvoicedQuantity", quantity(line.quantityMilli), { unitCode: unitCode(line.unit) }),
        el("cbc:LineExtensionAmount", amount(line.netCents), cur),
        line.servicePeriodStart ? group("cac:InvoicePeriod", el("cbc:StartDate", line.servicePeriodStart), el("cbc:EndDate", line.servicePeriodEnd ?? line.servicePeriodStart)) : "",
        discount !== 0
          ? group(
              "cac:AllowanceCharge",
              // Minderung des Zeilenbetrags = Nachlass; Erhöhung (z. B. stornierter Rabatt) = Zuschlag
              el("cbc:ChargeIndicator", discount > 0 ? "false" : "true"),
              el("cbc:AllowanceChargeReason", line.discountBp ? `Rabatt ${percent(line.discountBp)} %` : "Rundung"),
              el("cbc:Amount", amount(Math.abs(discount)), cur),
            )
          : "",
        group(
          "cac:Item",
          el("cbc:Description", line.description),
          el("cbc:Name", line.title),
          group("cac:ClassifiedTaxCategory", el("cbc:ID", cat.id), el("cbc:Percent", percent(line.taxRateBp)), group("cac:TaxScheme", el("cbc:ID", "VAT"))),
        ),
        group("cac:Price", el("cbc:PriceAmount", amount(line.unitPriceCents), cur)),
      );
    })
    .join("");

  const taxSubtotals = f.taxGroups
    .map((g) => {
      const cat = taxCategory(g.taxRateBp, f.smallBusiness);
      return group(
        "cac:TaxSubtotal",
        el("cbc:TaxableAmount", amount(g.netCents), cur),
        el("cbc:TaxAmount", amount(g.taxCents), cur),
        group("cac:TaxCategory", el("cbc:ID", cat.id), el("cbc:Percent", percent(g.taxRateBp)), el("cbc:TaxExemptionReason", cat.reason), group("cac:TaxScheme", el("cbc:ID", "VAT"))),
      );
    })
    .join("");

  const body = [
    el("cbc:CustomizationID", XRECHNUNG_CUSTOMIZATION),
    el("cbc:ProfileID", XRECHNUNG_PROFILE),
    el("cbc:ID", f.number),
    el("cbc:IssueDate", f.issueDate),
    el("cbc:DueDate", f.dueDate),
    el("cbc:InvoiceTypeCode", TYPE_CODES[f.type]),
    ...notes.map((n) => el("cbc:Note", n)),
    el("cbc:DocumentCurrencyCode", f.currency),
    el("cbc:BuyerReference", f.buyerReference ?? f.buyer.customerNumber),
    f.servicePeriodStart ? group("cac:InvoicePeriod", el("cbc:StartDate", f.servicePeriodStart), el("cbc:EndDate", f.servicePeriodEnd ?? f.servicePeriodStart)) : "",
    f.relatedNumber ? group("cac:BillingReference", group("cac:InvoiceDocumentReference", el("cbc:ID", f.relatedNumber))) : "",
    group(
      "cac:AccountingSupplierParty",
      party({
        endpoint: f.seller.email,
        tradingName: f.seller.name,
        name: sellerName,
        street: f.seller.street,
        city: f.seller.city,
        zip: f.seller.zip,
        countryCode: "DE",
        vatId: f.seller.vatId,
        taxNumber: f.seller.taxNumber,
        registration: f.seller.registerNumber ? `${f.seller.registerCourt} ${f.seller.registerNumber}`.trim() : null,
        contact: { name: f.seller.managingDirectors || f.seller.name, phone: f.seller.phone, email: f.seller.email },
      }),
    ),
    group(
      "cac:AccountingCustomerParty",
      party({ endpoint: f.buyer.email, name: f.buyer.name, street: f.buyer.street, addressLine: f.buyer.addressLine, city: f.buyer.city, zip: f.buyer.zip, countryCode: f.buyer.countryCode, vatId: f.buyer.vatId }),
    ),
    f.grossCents > 0
      ? group(
          "cac:PaymentMeans",
          el("cbc:PaymentMeansCode", "58"),
          el("cbc:PaymentID", f.number),
          group(
            "cac:PayeeFinancialAccount",
            el("cbc:ID", f.seller.iban.replace(/\s+/g, "").toUpperCase()),
            el("cbc:Name", f.seller.accountHolder || sellerName),
            f.seller.bic ? group("cac:FinancialInstitutionBranch", el("cbc:ID", f.seller.bic.replace(/\s+/g, ""))) : "",
          ),
        )
      : group("cac:PaymentMeans", el("cbc:PaymentMeansCode", "1")),
    f.dueDate ? group("cac:PaymentTerms", el("cbc:Note", `Zahlbar bis ${f.dueDate.split("-").reverse().join(".")} ohne Abzug.`)) : "",
    group("cac:TaxTotal", el("cbc:TaxAmount", amount(f.taxCents), cur), taxSubtotals),
    group(
      "cac:LegalMonetaryTotal",
      el("cbc:LineExtensionAmount", amount(f.netCents), cur),
      el("cbc:TaxExclusiveAmount", amount(f.netCents), cur),
      el("cbc:TaxInclusiveAmount", amount(f.grossCents), cur),
      el("cbc:PayableAmount", amount(f.grossCents), cur),
    ),
    lines,
  ]
    .filter(Boolean)
    .join("");

  const xml =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<ubl:Invoice xmlns:ubl="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2" xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">${body}</ubl:Invoice>\n`;
  if (!isWellFormed(xml)) return { xml: "", errors: [{ rule: "XML", message: "Die erzeugte Datei ist nicht wohlgeformt." }] };
  return { xml, errors: [] };
}
