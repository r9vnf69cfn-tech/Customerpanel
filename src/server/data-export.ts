import "server-only";
import { strToU8, zipSync, type Zippable } from "fflate";
import { audit } from "@/lib/audit";
import { formatDay, formatInstant } from "@/lib/dates";
import { db, type Db } from "@/lib/db";
import { ActionError } from "@/lib/errors";
import { ACCESS_KIND, ACCESS_STATUS, ACTIVITY_TYPE, COMPANY_STATUS, CONTRACT_STATUS, FILE_CATEGORY, INVOICE_STATUS, INVOICE_TYPE, labelOf, ORDER_ITEM_STATUS, ORDER_KIND, ORDER_STATUS, QUOTE_STATUS, TASK_STATUS, TICKET_STATUS } from "@/lib/labels";
import { deleteStoredFile, readStoredFile, storeFile } from "@/lib/storage";
import { csvMoney, toCsv } from "@/server/accounting-export";
import { openCents } from "@/server/billing";

// Kundenbezogener Export.
//
// Ein Export fasst alles zusammen, was zu genau einem Kunden gespeichert ist: Stammdaten,
// Ansprechpartner, Aufträge mit Leistungen und Aufgaben, Verlauf, Angebote, Verträge, Belege,
// Zahlungen, Tickets und Dateien – als lesbare CSV-Dateien, einmal vollständig als JSON und mit
// den Originaldateien. Die ZIP-Datei liegt im privaten Dateispeicher und ist nur für die Person
// abrufbar, die exportiert hat (Kategorie EXPORT, siehe `canUserViewFile`). Jeder Export steht
// im Protokoll.
//
// Jede Abfrage hängt an `companyId` – Daten anderer Kunden können nicht in das Archiv gelangen.
// Nie enthalten: interne Kostensätze und Kalkulation, Passwörter, Sitzungen, Einladungs- und
// Freigabe-Tokens, Integrationsgeheimnisse. Ohne `internal` fehlen außerdem interne Notizen,
// interne Verlaufseinträge und interne Dateien – so lässt sich das Archiv dem Kunden übergeben.

export interface DataActor {
  userId: string | null;
  label: string;
}

export interface CustomerExportOptions {
  /** Interne Notizen, interne Verlaufseinträge und interne Dateien einschließen (nicht zur Übergabe). */
  internal?: boolean;
  /** Originaldateien und Beleg-PDFs beilegen (Vorgabe: ja). */
  files?: boolean;
  createdBy?: string;
  now?: Date;
}

export interface CustomerExportSummary {
  companyId: string;
  companyNumber: string;
  companyName: string;
  internal: boolean;
  withFiles: boolean;
  counts: { contacts: number; orders: number; tasks: number; activities: number; quotes: number; contracts: number; invoices: number; payments: number; tickets: number; files: number };
  /** Dateien, die im Speicher fehlen und deshalb nur in der Liste stehen. */
  missingFiles: number;
}

export interface BuiltCustomerExport {
  zip: Uint8Array;
  entries: string[];
  summary: CustomerExportSummary;
}

/** Größte Summe an Originaldateien, die in ein Archiv gelegt wird; darüber stehen Dateien nur in der Liste. */
export const EXPORT_MAX_FILE_BYTES = 400 * 1024 * 1024;

const day = (date: Date | null | undefined): string => (date ? formatDay(date) : "");
const instant = (date: Date | null | undefined): string => (date ? formatInstant(date) : "");
const yesNo = (value: boolean | null | undefined): string => (value ? "ja" : "nein");

const safeName = (text: string, max = 80) =>
  text
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/ß/g, "ss")
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, max) || "Datei";

const INVOICE_FILE_CATEGORIES = ["INVOICE_PDF", "EINVOICE"];

/** Baut das Archiv für genau einen Kunden. Prüft keine Rechte – das tut der Aufrufer. */
export async function buildCustomerExport(client: Db, companyId: string, opts: CustomerExportOptions = {}): Promise<BuiltCustomerExport> {
  const internal = opts.internal === true;
  const withFiles = opts.files !== false;
  const now = opts.now ?? new Date();
  const company = await client.company.findUnique({
    where: { id: companyId },
    include: {
      accountManager: { select: { name: true } },
      brands: { orderBy: { name: "asc" } },
      locations: { orderBy: { name: "asc" } },
      billingAddresses: { orderBy: { label: "asc" } },
      contacts: { orderBy: [{ lastName: "asc" }, { firstName: "asc" }], include: { user: { select: { active: true, lastSeenAt: true } } } },
      facts: { orderBy: { key: "asc" } },
      accessGrants: { orderBy: { label: "asc" } },
    },
  });
  if (!company) throw new ActionError("Der Kunde wurde nicht gefunden.");

  const visibility = internal ? {} : { visibility: "CLIENT" as const };
  const [orders, tasks, activities, quotes, contracts, invoices, payments, tickets, files] = await Promise.all([
    client.order.findMany({
      where: { companyId },
      orderBy: { number: "asc" },
      include: {
        leadUser: { select: { name: true } },
        items: { orderBy: { sortOrder: "asc" } },
        milestones: { orderBy: { sortOrder: "asc" } },
        deliverables: { orderBy: { sortOrder: "asc" } },
        contacts: { include: { contact: { select: { firstName: true, lastName: true } } } },
      },
    }),
    client.task.findMany({
      where: { order: { is: { companyId } }, ...(internal ? {} : { customerVisible: true }) },
      orderBy: [{ orderId: "asc" }, { sortOrder: "asc" }],
      include: { assignee: { select: { name: true } }, order: { select: { number: true } } },
    }),
    client.activity.findMany({
      where: { OR: [{ companyId }, { order: { is: { companyId } } }], ...visibility },
      orderBy: { occurredAt: "asc" },
      include: { order: { select: { number: true } } },
    }),
    client.quote.findMany({ where: { companyId }, orderBy: { number: "asc" }, include: { versions: { where: { status: { not: "DRAFT" } }, orderBy: { versionNo: "asc" } } } }),
    client.contract.findMany({ where: { companyId }, orderBy: { number: "asc" }, include: { order: { select: { number: true } } } }),
    // Entwürfe sind keine Belege und gehören nicht in einen Export.
    client.invoice.findMany({ where: { companyId, status: { not: "DRAFT" } }, orderBy: [{ issueDate: "asc" }, { number: "asc" }], include: { order: { select: { number: true } }, lines: { orderBy: { sortOrder: "asc" } } } }),
    client.payment.findMany({ where: { OR: [{ companyId }, { allocations: { some: { invoice: { companyId } } } }] }, orderBy: { receivedOn: "asc" }, include: { allocations: { where: { invoice: { companyId } }, include: { invoice: { select: { number: true } } } } } }),
    client.ticket.findMany({ where: { companyId }, orderBy: { number: "asc" }, include: { order: { select: { number: true } } } }),
    client.fileAsset.findMany({
      where: {
        deletedAt: null,
        category: { notIn: ["EXPORT", "AGENCY_LOGO"] },
        AND: [{ OR: [{ companyId }, { order: { is: { companyId } } }] }, internal ? {} : { OR: [{ visibility: "CLIENT" }, { uploadedByContactId: { not: null } }] }],
      },
      orderBy: { createdAt: "asc" },
      include: { order: { select: { number: true } } },
    }),
  ]);

  // Beleg-PDFs und E-Rechnungen hängen an der Rechnung, nicht immer an der Firma.
  const invoiceFileIds = invoices.flatMap((i) => [i.pdfFileId, i.xmlFileId]).filter((id): id is string => !!id);
  const quoteFileIds = quotes.flatMap((q) => q.versions.map((v) => v.pdfFileId)).filter((id): id is string => !!id);
  const known = new Set(files.map((f) => f.id));
  const documentFiles = await client.fileAsset.findMany({ where: { id: { in: [...invoiceFileIds, ...quoteFileIds].filter((id) => !known.has(id)) }, deletedAt: null }, include: { order: { select: { number: true } } } });
  const allFiles = [...files, ...documentFiles];

  const archive: Zippable = {};
  const base = `${company.number}_${safeName(company.name, 40)}`;
  const put = (name: string, content: string) => {
    archive[`${base}/${name}`] = strToU8(content);
  };

  put(
    "kontakte.csv",
    toCsv(
      ["Anrede", "Vorname", "Nachname", "Position", "E-Mail", "Telefon", "Mobil", "Hauptkontakt", "Zuständig für", "Portalzugang", "Archiviert am", ...(internal ? ["Notiz"] : [])],
      company.contacts.map((c) => [c.salutation, c.firstName, c.lastName, c.position, c.email, c.phone, c.mobile, yesNo(c.isPrimary), c.responsibilities.join(", "), c.user ? (c.user.active ? "aktiv" : "gesperrt") : "kein Zugang", day(c.archivedAt), ...(internal ? [c.notes] : [])]),
    ),
  );
  put(
    "standorte_und_rechnungsadressen.csv",
    toCsv(
      ["Art", "Bezeichnung", "Empfänger", "Straße", "PLZ", "Ort", "Land", "E-Mail", "USt-IdNr.", "Leitweg-ID", "Vorgabe"],
      [
        ...company.locations.map((l) => ["Standort", l.name, "", l.street, l.zip, l.city, l.country, "", "", "", yesNo(l.isMain)]),
        ...company.billingAddresses.map((a) => ["Rechnungsadresse", a.label, [a.recipient, a.addressLine].filter(Boolean).join(", "), a.street, a.zip, a.city, a.country, a.email, a.vatId, a.leitwegId, yesNo(a.isDefault)]),
      ],
    ),
  );
  put(
    "zugaenge.csv",
    toCsv(
      ["Art", "Bezeichnung", "Kennung", "Inhaber", "Status", "Angefragt am", "Zuletzt geprüft"],
      company.accessGrants.map((a) => [ACCESS_KIND[a.kind] ?? a.kind, a.label, a.externalId, a.ownerLabel, labelOf(ACCESS_STATUS, a.status), day(a.requestedAt), day(a.lastCheckedAt)]),
    ),
  );
  put(
    "auftraege.csv",
    toCsv(
      ["Nummer", "Titel", "Art", "Status", "Vereinbartes Ergebnis", "Verantwortlich", "Beginn", "Zieltermin", "Abgeschlossen am", "Archiviert am", "Ansprechpartner"],
      orders.map((o) => [o.number, o.title, ORDER_KIND[o.kind] ?? o.kind, labelOf(ORDER_STATUS, o.status), o.promisedOutcome, o.leadUser?.name, day(o.startDate), day(o.targetDate), day(o.completedAt), day(o.archivedAt), o.contacts.map((c) => `${c.contact.firstName} ${c.contact.lastName}`).join(", ")]),
    ),
  );
  put(
    "leistungen.csv",
    toCsv(
      ["Auftrag", "Leistung", "Beschreibung", "Menge", "Einheit", "Einzelpreis netto", "Rabatt %", "Netto", "USt %", "Status", "Beginn", "Ende"],
      orders.flatMap((o) =>
        o.items.map((i) => [o.number, i.title, i.description, { raw: (i.quantityMilli / 1000).toString().replace(".", ",") }, i.unit, csvMoney(i.unitPriceCents), { raw: (i.discountBp / 100).toString().replace(".", ",") }, csvMoney(i.netCents), { raw: (i.taxRateBp / 100).toString().replace(".", ",") }, labelOf(ORDER_ITEM_STATUS, i.status), day(i.startDate), day(i.endDate)]),
      ),
    ),
  );
  put(
    "meilensteine_und_ergebnisse.csv",
    toCsv(
      ["Auftrag", "Art", "Titel", "Termin", "Status", "Erledigt am"],
      orders.flatMap((o) => [
        ...o.milestones.filter((m) => internal || m.customerVisible).map((m) => [o.number, "Meilenstein", m.title, day(m.plannedDate), m.status, day(m.doneAt)]),
        ...o.deliverables.map((d) => [o.number, "Ergebnis", d.title, day(d.dueDate), d.status, day(d.deliveredAt ?? d.approvedAt)]),
      ]),
    ),
  );
  put(
    "aufgaben.csv",
    toCsv(["Auftrag", "Aufgabe", "Status", "Zuständig", "Fällig", "Erledigt am"], tasks.map((t) => [t.order?.number, t.title, labelOf(TASK_STATUS, t.status), t.assignee?.name, day(t.dueDate), day(t.completedAt)])),
  );
  put(
    "verlauf.csv",
    toCsv(
      ["Zeitpunkt", "Auftrag", "Art", "Titel", "Text", "Von", "Sichtbar für Kunden"],
      activities.map((a) => [instant(a.occurredAt), a.order?.number, ACTIVITY_TYPE[a.type] ?? a.type, a.title, a.body, a.authorLabel, yesNo(a.visibility === "CLIENT")]),
    ),
  );
  put(
    "angebote.csv",
    toCsv(
      ["Nummer", "Titel", "Status", "Fassung", "Versandt am", "Gültig bis", "Angenommen am", "Angenommen von", "Bestätigt netto", "Bestätigt brutto", "Abgelehnt am"],
      quotes.flatMap((q) =>
        q.versions.length
          ? q.versions.map((v) => [q.number, q.title, labelOf(QUOTE_STATUS, q.status), v.versionNo, day(v.sentAt), day(v.validUntil), day(v.acceptedAt), v.acceptedByName, v.confirmedNetCents == null ? "" : csvMoney(v.confirmedNetCents), v.confirmedGrossCents == null ? "" : csvMoney(v.confirmedGrossCents), day(v.declinedAt)])
          : [],
      ),
    ),
  );
  put(
    "vertraege.csv",
    toCsv(
      ["Nummer", "Auftrag", "Titel", "Status", "Beginn", "Ende", "Monatspreis netto", "Kündigungsfrist Tage", "Gekündigt am"],
      contracts.map((c) => [c.number, c.order.number, c.title, labelOf(CONTRACT_STATUS, c.status), day(c.startDate), day(c.endDate), csvMoney(c.basePriceCents), c.noticeDays, day(c.terminatedAt)]),
    ),
  );
  put(
    "belege.csv",
    toCsv(
      ["Nummer", "Art", "Status", "Auftrag", "Belegdatum", "Fällig am", "Leistungszeitraum von", "Leistungszeitraum bis", "Netto", "USt", "Brutto", "Bezahlt", "Gutgeschrieben", "Offen"],
      invoices.map((i) => [i.number, INVOICE_TYPE[i.type] ?? i.type, labelOf(INVOICE_STATUS, i.status), i.order?.number, day(i.issueDate), day(i.dueDate), day(i.servicePeriodStart), day(i.servicePeriodEnd), csvMoney(i.netCents), csvMoney(i.taxCents), csvMoney(i.grossCents), csvMoney(i.paidCents), csvMoney(i.creditedCents), csvMoney(openCents(i))]),
    ),
  );
  put(
    "zahlungen.csv",
    toCsv(
      ["Eingang am", "Betrag", "Art", "Verwendungszweck", "Zahler", "Zugeordnet zu"],
      payments.map((p) => [day(p.receivedOn), csvMoney(p.allocations.reduce((sum, a) => sum + a.amountCents, 0)), p.method, p.reference, p.payerName, p.allocations.map((a) => `${a.invoice.number ?? "–"}: ${csvMoney(a.amountCents).raw}`).join(", ")]),
    ),
  );
  put(
    "tickets.csv",
    toCsv(["Nummer", "Auftrag", "Titel", "Beschreibung", "Status", "Gemeldet von", "Angelegt am", "Gelöst am", "Lösung"], tickets.map((t) => [t.number, t.order?.number, t.title, t.description, labelOf(TICKET_STATUS, t.status), t.reporterLabel, day(t.createdAt), day(t.resolvedAt), t.resolution])),
  );

  // Dateien: Liste immer, Inhalte bis zur Obergrenze.
  const used = new Set<string>();
  const fileRows: (string | number | null | undefined)[][] = [];
  let bytes = 0;
  let missing = 0;
  for (const file of allFiles) {
    const folder = INVOICE_FILE_CATEGORIES.includes(file.category) ? "belege" : file.category === "QUOTE_PDF" ? "angebote" : `dateien/${file.order?.number ?? "ohne_Auftrag"}`;
    let name = `${folder}/${safeName(file.originalName)}`;
    for (let n = 2; used.has(name); n += 1) name = `${folder}/${n}_${safeName(file.originalName)}`;
    used.add(name);
    let state = "nur in der Liste";
    if (withFiles && bytes + file.sizeBytes <= EXPORT_MAX_FILE_BYTES) {
      try {
        archive[`${base}/${name}`] = new Uint8Array(await readStoredFile(file.storageKey));
        bytes += file.sizeBytes;
        state = "enthalten";
      } catch {
        missing += 1;
        state = "fehlt im Speicher";
      }
    } else if (withFiles) state = "nicht enthalten (Archiv zu groß)";
    fileRows.push([name, file.originalName, FILE_CATEGORY[file.category] ?? file.category, file.order?.number, file.sizeBytes, file.sha256, instant(file.createdAt), file.uploaderLabel, yesNo(file.visibility === "CLIENT"), state]);
  }
  put("dateien.csv", toCsv(["Pfad im Archiv", "Name", "Art", "Auftrag", "Bytes", "SHA-256", "Hochgeladen", "Von", "Für Kunden sichtbar", "Im Archiv"], fileRows));

  const summary: CustomerExportSummary = {
    companyId: company.id,
    companyNumber: company.number,
    companyName: company.name,
    internal,
    withFiles,
    counts: { contacts: company.contacts.length, orders: orders.length, tasks: tasks.length, activities: activities.length, quotes: quotes.length, contracts: contracts.length, invoices: invoices.length, payments: payments.length, tickets: tickets.length, files: allFiles.length },
    missingFiles: missing,
  };

  // Vollständige, maschinenlesbare Fassung. Bewusst ausgewählte Felder – keine Kostensätze, keine Tokens.
  const json = {
    exportiertAm: now.toISOString(),
    umfang: internal ? "mit internen Angaben" : "zur Übergabe an den Kunden",
    kunde: {
      nummer: company.number,
      name: company.name,
      firmierung: company.legalName,
      status: labelOf(COMPANY_STATUS, company.status),
      branche: company.industry,
      website: company.website,
      ustIdNr: company.vatId,
      leitwegId: company.leitwegId,
      zahlungszielTage: company.paymentTermDays,
      betreutVon: company.accountManager?.name ?? null,
      angelegtAm: company.createdAt,
      archiviertAm: company.archivedAt,
      ...(internal ? { notizen: company.notes, herkunft: company.origin } : {}),
    },
    marken: company.brands.map((b) => ({ name: b.name, beschreibung: b.description, tonalitaet: b.tonality, vorgabe: b.isDefault })),
    standorte: company.locations.map((l) => ({ name: l.name, strasse: l.street, plz: l.zip, ort: l.city, land: l.country, telefon: l.phone, hauptsitz: l.isMain })),
    rechnungsadressen: company.billingAddresses.map((a) => ({ bezeichnung: a.label, empfaenger: a.recipient, zusatz: a.addressLine, strasse: a.street, plz: a.zip, ort: a.city, land: a.country, email: a.email, ustIdNr: a.vatId, leitwegId: a.leitwegId, vorgabe: a.isDefault })),
    kontakte: company.contacts.map((c) => ({ anrede: c.salutation, vorname: c.firstName, nachname: c.lastName, position: c.position, email: c.email, telefon: c.phone, mobil: c.mobile, hauptkontakt: c.isPrimary, zustaendigFuer: c.responsibilities, portalzugang: c.user ? (c.user.active ? "aktiv" : "gesperrt") : null, archiviertAm: c.archivedAt })),
    angaben: company.facts.map((f) => ({ schluessel: f.key, bezeichnung: f.label, wert: f.value, bestaetigtAm: f.confirmedAt })),
    auftraege: orders.map((o) => ({
      nummer: o.number,
      titel: o.title,
      art: ORDER_KIND[o.kind] ?? o.kind,
      status: labelOf(ORDER_STATUS, o.status),
      ergebnis: o.promisedOutcome,
      verantwortlich: o.leadUser?.name ?? null,
      beginn: o.startDate,
      zieltermin: o.targetDate,
      abgeschlossenAm: o.completedAt,
      ...(internal ? { interneNotizen: o.internalNotes } : {}),
      leistungen: o.items.map((i) => ({ titel: i.title, beschreibung: i.description, mengeTausendstel: i.quantityMilli, einheit: i.unit, einzelpreisCent: i.unitPriceCents, rabattBasispunkte: i.discountBp, nettoCent: i.netCents, ustBasispunkte: i.taxRateBp, status: labelOf(ORDER_ITEM_STATUS, i.status), korrekturrunden: i.includedRevisions })),
      meilensteine: o.milestones.filter((m) => internal || m.customerVisible).map((m) => ({ titel: m.title, termin: m.plannedDate, status: m.status, erledigtAm: m.doneAt })),
      ergebnisse: o.deliverables.map((d) => ({ titel: d.title, status: d.status, termin: d.dueDate, freigegebenAm: d.approvedAt, geliefertAm: d.deliveredAt })),
    })),
    aufgaben: tasks.map((t) => ({ auftrag: t.order?.number ?? null, titel: t.title, status: labelOf(TASK_STATUS, t.status), zustaendig: t.assignee?.name ?? null, faellig: t.dueDate, erledigtAm: t.completedAt })),
    verlauf: activities.map((a) => ({ zeitpunkt: a.occurredAt, auftrag: a.order?.number ?? null, art: ACTIVITY_TYPE[a.type] ?? a.type, titel: a.title, text: a.body, von: a.authorLabel, fuerKundenSichtbar: a.visibility === "CLIENT" })),
    angebote: quotes.map((q) => ({ nummer: q.number, titel: q.title, status: labelOf(QUOTE_STATUS, q.status), fassungen: q.versions.map((v) => ({ fassung: v.versionNo, versandtAm: v.sentAt, gueltigBis: v.validUntil, angenommenAm: v.acceptedAt, angenommenVon: v.acceptedByName, bestaetigtNettoCent: v.confirmedNetCents, bestaetigtBruttoCent: v.confirmedGrossCents, abgelehntAm: v.declinedAt })) })),
    vertraege: contracts.map((c) => ({ nummer: c.number, auftrag: c.order.number, titel: c.title, status: labelOf(CONTRACT_STATUS, c.status), beginn: c.startDate, ende: c.endDate, monatspreisCent: c.basePriceCents, kuendigungsfristTage: c.noticeDays, gekuendigtAm: c.terminatedAt })),
    belege: invoices.map((i) => ({
      nummer: i.number,
      art: INVOICE_TYPE[i.type] ?? i.type,
      status: labelOf(INVOICE_STATUS, i.status),
      auftrag: i.order?.number ?? null,
      belegdatum: i.issueDate,
      faelligAm: i.dueDate,
      nettoCent: i.netCents,
      ustCent: i.taxCents,
      bruttoCent: i.grossCents,
      bezahltCent: i.paidCents,
      offenCent: openCents(i),
      positionen: i.lines.map((l) => ({ titel: l.title, beschreibung: l.description, nettoCent: l.netCents })),
    })),
    zahlungen: payments.map((p) => ({ eingangAm: p.receivedOn, art: p.method, verwendungszweck: p.reference, zahler: p.payerName, zuordnungen: p.allocations.map((a) => ({ beleg: a.invoice.number, betragCent: a.amountCents })) })),
    tickets: tickets.map((t) => ({ nummer: t.number, auftrag: t.order?.number ?? null, titel: t.title, beschreibung: t.description, status: labelOf(TICKET_STATUS, t.status), angelegtAm: t.createdAt, geloestAm: t.resolvedAt, loesung: t.resolution })),
    dateien: fileRows.map((r) => ({ pfad: r[0], name: r[1], art: r[2], auftrag: r[3] ?? null, bytes: r[4], sha256: r[5], imArchiv: r[9] })),
  };
  put("daten.json", JSON.stringify(json, null, 2));

  const c = summary.counts;
  put(
    "uebersicht.txt",
    [
      `Kundenexport ${company.number} – ${company.name}`,
      `Erstellt am ${formatInstant(now)}${opts.createdBy ? ` von ${opts.createdBy}` : ""}`,
      `Umfang: ${internal ? "mit internen Notizen, internem Verlauf und internen Dateien – nicht zur Weitergabe an den Kunden" : "zur Übergabe an den Kunden (ohne interne Notizen, internen Verlauf und interne Dateien)"}`,
      "",
      "Inhalt",
      `  kontakte.csv                         ${c.contacts} Ansprechpartner`,
      "  standorte_und_rechnungsadressen.csv",
      "  zugaenge.csv                         benötigte Konten und Zugänge (ohne Passwörter – die speichert die Anwendung nicht)",
      `  auftraege.csv, leistungen.csv        ${c.orders} Aufträge mit vereinbarten Leistungen`,
      "  meilensteine_und_ergebnisse.csv",
      `  aufgaben.csv                         ${c.tasks} Aufgaben`,
      `  verlauf.csv                          ${c.activities} Einträge`,
      `  angebote.csv                         ${c.quotes} Angebote (nur versandte Fassungen)`,
      `  vertraege.csv                        ${c.contracts} Verträge`,
      `  belege.csv, zahlungen.csv            ${c.invoices} ausgestellte Belege, ${c.payments} Zahlungen`,
      `  tickets.csv                          ${c.tickets} Tickets`,
      `  dateien.csv                          ${c.files} Dateien${withFiles ? " (Originale in dateien/, belege/, angebote/)" : " (ohne Originale)"}`,
      "  daten.json                           alles zusammen, maschinenlesbar (Beträge in Cent)",
      "",
      "CSV: Trennzeichen Semikolon, Zeichensatz UTF-8, Beträge in Euro mit Dezimalkomma, Datum TT.MM.JJJJ.",
      "Nicht enthalten: Rechnungsentwürfe, interne Kostensätze und Kalkulation, Passwörter und Zugangsschlüssel.",
      ...(missing > 0 ? ["", `Achtung: ${missing} Datei(en) fehlen im Dateispeicher und stehen nur in dateien.csv.`] : []),
    ].join("\r\n"),
  );

  return { zip: zipSync(archive, { level: 6 }), entries: Object.keys(archive).sort(), summary };
}

/**
 * Erstellt den Kundenexport, legt die ZIP-Datei im privaten Speicher ab (nur für die
 * exportierende Person abrufbar) und schreibt den Vorgang ins Protokoll.
 */
export async function createCustomerExport(input: { companyId: string; internal?: boolean; files?: boolean }, actor: DataActor) {
  const built = await buildCustomerExport(db, input.companyId, { internal: input.internal, files: input.files, createdBy: actor.label });
  const { summary } = built;
  const file = await storeFile({
    name: `Kundenexport_${summary.companyNumber}_${safeName(summary.companyName, 40)}.zip`,
    type: "application/zip",
    buffer: Buffer.from(built.zip),
    category: "EXPORT",
    visibility: "INTERNAL",
    uploadedByUserId: actor.userId,
    uploaderLabel: actor.label,
    note: `Kundenexport ${summary.companyNumber} ${summary.companyName}`,
    trusted: true,
  });
  await audit({
    actorUserId: actor.userId,
    actorLabel: actor.label,
    action: "export.customer",
    entityType: "FileAsset",
    entityId: file.id,
    companyId: summary.companyId,
    summary: `Kundenexport für ${summary.companyName} (${summary.internal ? "mit internen Angaben" : "zur Übergabe"}): ${summary.counts.orders} Aufträge, ${summary.counts.invoices} Belege, ${summary.counts.files} Dateien`,
    after: { ...summary, fileId: file.id, sha256: file.sha256, sizeBytes: file.sizeBytes },
  });
  return { file, summary, entries: built.entries };
}

export interface CustomerExportLogRow {
  id: string;
  createdAt: Date;
  actorUserId: string | null;
  actorLabel: string | null;
  companyId: string | null;
  companyName: string | null;
  internal: boolean;
  fileId: string;
  sizeBytes: number | null;
  /** Die Datei liegt noch im Speicher. Abrufen kann sie nur, wer sie erstellt hat. */
  fileAvailable: boolean;
}

/** Protokoll der Kundenexporte, jüngste zuerst; `companyIds` begrenzt auf sichtbare Kunden. */
export async function customerExportLog(client: Db, opts: { companyId?: string; companyIds?: string[]; take?: number } = {}): Promise<CustomerExportLogRow[]> {
  const entries = await client.auditLog.findMany({
    where: { action: "export.customer", ...(opts.companyId ? { companyId: opts.companyId } : opts.companyIds ? { companyId: { in: opts.companyIds } } : {}) },
    orderBy: { at: "desc" },
    take: opts.take ?? 15,
  });
  const ids = entries.map((e) => e.entityId);
  const files = new Set(ids.length ? (await client.fileAsset.findMany({ where: { id: { in: ids }, deletedAt: null, category: "EXPORT" }, select: { id: true } })).map((f) => f.id) : []);
  return entries.map((entry) => {
    const after = entry.after as (Partial<CustomerExportSummary> & { sizeBytes?: number }) | null;
    return { id: entry.id, createdAt: entry.at, actorUserId: entry.actorUserId, actorLabel: entry.actorLabel, companyId: entry.companyId, companyName: after?.companyName ?? null, internal: after?.internal === true, fileId: entry.entityId, sizeBytes: after?.sizeBytes ?? null, fileAvailable: files.has(entry.entityId) };
  });
}

/** Löscht die ZIP-Datei eines eigenen Exports aus dem Speicher; der Protokolleintrag bleibt. */
export async function discardExportFile(fileId: string, actor: DataActor): Promise<{ changed: boolean }> {
  const file = await db.fileAsset.findFirst({ where: { id: fileId, category: "EXPORT" } });
  if (!file || file.uploadedByUserId !== actor.userId) throw new ActionError("Diese Exportdatei wurde nicht gefunden oder gehört einer anderen Person.");
  if (file.deletedAt) return { changed: false };
  await db.fileAsset.update({ where: { id: file.id }, data: { deletedAt: new Date() } });
  await deleteStoredFile(file.storageKey);
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "export.file_discarded", entityType: "FileAsset", entityId: file.id, summary: `Exportdatei ${file.originalName} gelöscht` });
  return { changed: true };
}
