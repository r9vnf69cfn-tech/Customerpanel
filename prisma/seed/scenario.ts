// Bausteine, aus denen Demodaten und Abnahmetests ihre Geschäftsvorgänge zusammensetzen.
// Jeder Baustein benutzt dieselben Fachfunktionen wie die Oberfläche.
import { db } from "@/lib/db";
import { nextNumber } from "@/lib/numbering";
import { quoteTotals } from "@/lib/quote-calc";
import { acceptQuote, addPackage, addServiceItem, createQuote, sendQuote } from "@/server/quotes";
import { createUserWithPassword } from "@/server/users";
import { DEMO_PASSWORD, type BaseData } from "./base";

export function staff(user: { id: string; name: string }) {
  return { userId: user.id, label: user.name };
}

export interface ContactSpec {
  slot: string;
  salutation: "Frau" | "Herr" | null;
  firstName: string;
  lastName: string;
  email: string;
  position: string;
  responsibilities: string[];
  isPrimary?: boolean;
  /** Kundenlogin anlegen. */
  portal?: boolean;
}

export interface CustomerSpec {
  name: string;
  legalName?: string;
  industry?: string;
  website?: string;
  origin?: string;
  street: string;
  zip: string;
  city: string;
  status?: "PROSPECT" | "ACTIVE";
  contacts: ContactSpec[];
  accountManagerId?: string;
}

export interface Customer {
  company: { id: string; name: string; number: string };
  contacts: Record<string, { id: string; firstName: string; lastName: string; email: string | null; userId: string | null }>;
  billingAddressId: string;
  brandId: string;
}

/** Legt Firma, Marke, Standort, Rechnungsadresse und Kontakte an – auf Wunsch mit Kundenlogin. */
export async function createCustomer(spec: CustomerSpec): Promise<Customer> {
  const number = await db.$transaction((tx) => nextNumber(tx, "CUSTOMER"));
  const company = await db.company.create({
    data: {
      number,
      name: spec.name,
      legalName: spec.legalName ?? spec.name,
      industry: spec.industry ?? null,
      website: spec.website ?? null,
      origin: spec.origin ?? null,
      status: spec.status ?? "PROSPECT",
      accountManagerId: spec.accountManagerId ?? null,
    },
  });
  const brand = await db.brand.create({ data: { companyId: company.id, name: spec.name.split(" ")[0], isDefault: true } });
  await db.location.create({ data: { companyId: company.id, name: "Hauptsitz", street: spec.street, zip: spec.zip, city: spec.city, isMain: true } });
  const billing = await db.billingAddress.create({ data: { companyId: company.id, recipient: spec.legalName ?? spec.name, street: spec.street, zip: spec.zip, city: spec.city, isDefault: true, email: spec.contacts.find((c) => c.responsibilities.some((r) => /buchhaltung|rechnung/i.test(r)))?.email ?? null } });
  const contacts: Customer["contacts"] = {};
  for (const c of spec.contacts) {
    const contact = await db.contact.create({
      data: { companyId: company.id, salutation: c.salutation, firstName: c.firstName, lastName: c.lastName, email: c.email, position: c.position, responsibilities: c.responsibilities, isPrimary: c.isPrimary ?? false },
    });
    let userId: string | null = null;
    if (c.portal) {
      const user = await createUserWithPassword({ name: `${c.firstName} ${c.lastName}`, email: c.email, password: DEMO_PASSWORD, role: "CLIENT", contactId: contact.id });
      userId = user.id;
    }
    contacts[c.slot] = { id: contact.id, firstName: c.firstName, lastName: c.lastName, email: c.email, userId };
  }
  return { company: { id: company.id, name: company.name, number }, contacts, billingAddressId: billing.id, brandId: brand.id };
}

export const MAIN_CUSTOMER: CustomerSpec = {
  name: "Lindgrün Garten- und Landschaftsbau GmbH",
  industry: "Garten- und Landschaftsbau",
  website: "https://lindgruen-gartenbau.example",
  origin: "Empfehlung",
  street: "Am Mühlenbach 7",
  zip: "53229",
  city: "Bonn",
  contacts: [
    { slot: "owner", salutation: "Frau", firstName: "Marlene", lastName: "Hofstetter", email: "m.hofstetter@lindgruen-gartenbau.example", position: "Geschäftsführerin", responsibilities: ["Geschäftsführung", "Freigaben", "Budget"], isPrimary: true, portal: true },
    { slot: "marketing", salutation: "Herr", firstName: "Tobias", lastName: "Reuter", email: "t.reuter@lindgruen-gartenbau.example", position: "Büro und Marketing", responsibilities: ["Material", "Inhalte"], portal: true },
    { slot: "accounting", salutation: "Frau", firstName: "Ingrid", lastName: "Paulsen", email: "buchhaltung@lindgruen-gartenbau.example", position: "Buchhaltung", responsibilities: ["Buchhaltung", "Rechnungen"], portal: true },
  ],
};

export const SECOND_CUSTOMER: CustomerSpec = {
  name: "Kaffeerösterei Morgenrot OHG",
  industry: "Lebensmittel und Onlinehandel",
  website: "https://roesterei-morgenrot.example",
  origin: "Anfrageformular",
  street: "Hafenstraße 22",
  zip: "48153",
  city: "Münster",
  contacts: [
    { slot: "owner", salutation: "Frau", firstName: "Selin", lastName: "Yıldız", email: "selin@roesterei-morgenrot.example", position: "Inhaberin", responsibilities: ["Geschäftsführung", "Freigaben", "Budget"], isPrimary: true, portal: true },
    { slot: "shop", salutation: "Herr", firstName: "Henrik", lastName: "Dahlmann", email: "henrik@roesterei-morgenrot.example", position: "Onlineshop", responsibilities: ["Material"], portal: false },
  ],
};

export interface DraftQuote {
  quoteId: string;
  versionId: string;
  /** Angebotspositionen nach Leistungsschlüssel. */
  items: Record<string, { id: string; unitPriceCents: number; isOptional: boolean; optionGroup: string | null }>;
}

async function itemsByService(versionId: string): Promise<DraftQuote["items"]> {
  const items = await db.quoteItem.findMany({ where: { quoteVersionId: versionId }, include: { service: { select: { key: true } } } });
  const out: DraftQuote["items"] = {};
  for (const item of items) if (item.service) out[item.service.key] = { id: item.id, unitPriceCents: item.unitPriceCents, isOptional: item.isOptional, optionGroup: item.optionGroup };
  return out;
}

/** Angebot „Website und Google Ads“: Website, optionale Zusatzseite, Betreuung, Werbebudget, Wartung als Variante. */
export async function draftMainQuote(base: BaseData, customer: Customer, options: { title?: string; desiredStart?: Date | null; ownerSlot?: keyof BaseData["users"] } = {}): Promise<DraftQuote> {
  const owner = base.users[options.ownerSlot ?? "lead"];
  const quote = await createQuote({ companyId: customer.company.id, contactId: customer.contacts.owner.id, brandId: customer.brandId, title: options.title ?? "Neue Website und Google Ads", desiredStart: options.desiredStart ?? null }, staff(owner));
  const versionId = quote.versions[0].id;
  const pkg = await db.package.findFirstOrThrow({ where: { name: "Website und Google Ads" } });
  await addPackage({ versionId, packageId: pkg.id }, staff(owner));
  return { quoteId: quote.id, versionId, items: await itemsByService(versionId) };
}

/** Angebot „Meta Ads Start“: Kampagnenstart, vier Motive, Werbebudget. */
export async function draftMetaQuote(base: BaseData, customer: Customer, options: { title?: string } = {}): Promise<DraftQuote> {
  const owner = base.users.lead;
  const quote = await createQuote({ companyId: customer.company.id, contactId: customer.contacts.owner.id, brandId: customer.brandId, title: options.title ?? "Meta Ads Kampagnenstart" }, staff(owner));
  const versionId = quote.versions[0].id;
  const pkg = await db.package.findFirstOrThrow({ where: { name: "Meta Ads Start" } });
  await addPackage({ versionId, packageId: pkg.id }, staff(owner));
  return { quoteId: quote.id, versionId, items: await itemsByService(versionId) };
}

/** Einzelne Leistung als Angebot (z. B. nur Betreuung). */
export async function draftSingleQuote(base: BaseData, customer: Customer, serviceKey: string, title: string): Promise<DraftQuote> {
  const owner = base.users.lead;
  const quote = await createQuote({ companyId: customer.company.id, contactId: customer.contacts.owner.id, brandId: customer.brandId, title }, staff(owner));
  const versionId = quote.versions[0].id;
  await addServiceItem({ versionId, serviceId: base.services[serviceKey].id }, staff(owner));
  return { quoteId: quote.id, versionId, items: await itemsByService(versionId) };
}

/** Der Kunde nimmt die versandte Version im Portal mit einer konkreten Auswahl an. */
export async function acceptAs(customer: Customer, draft: DraftQuote, chosenOptional: string[] = [], contactSlot = "owner", note?: string) {
  const contact = customer.contacts[contactSlot];
  const selectedIds = chosenOptional.map((key) => draft.items[key].id);
  const version = await db.quoteVersion.findUniqueOrThrow({ where: { id: draft.versionId }, include: { items: true } });
  const chosen = new Set(selectedIds);
  const totals = quoteTotals(version.items.map((i) => ({ ...i, selected: i.optionGroup || i.isOptional ? chosen.has(i.id) : true })));
  await acceptQuote(
    { versionId: draft.versionId, selectedIds, name: `${contact.firstName} ${contact.lastName}`, note: note ?? null, shownOneTimeGrossCents: totals.oneTime.grossCents, shownMonthlyNetCents: totals.monthly.netCents },
    { userId: contact.userId, contactId: contact.id, label: `${contact.firstName} ${contact.lastName}` },
  );
  const order = await db.order.findUnique({ where: { quoteVersionId: draft.versionId } });
  if (!order) throw new Error("Aus dem angenommenen Angebot ist kein Auftrag entstanden.");
  return order;
}

/**
 * Versendet das Angebot und lässt es den Kunden im Portal mit einer konkreten Auswahl annehmen.
 * Die Regel „Angebot angenommen“ legt daraus den Auftrag an.
 */
export async function sendAndAccept(base: BaseData, customer: Customer, draft: DraftQuote, chosenOptional: string[] = [], contactSlot = "owner") {
  await sendQuote({ versionId: draft.versionId }, staff(base.users.lead));
  return acceptAs(customer, draft, chosenOptional, contactSlot);
}

/** Positionen eines Angebotsentwurfs nach Leistungsschlüssel (nach Änderungen neu laden). */
export async function quoteItems(versionId: string): Promise<DraftQuote["items"]> {
  return itemsByService(versionId);
}
