import "server-only";
import { audit, changedFields } from "@/lib/audit";
import { db, type Db } from "@/lib/db";
import { ActionError, ConflictError } from "@/lib/errors";
import { nextNumber } from "@/lib/numbering";
import { logActivity } from "@/server/activity";
import { parseTemplate } from "@/server/template-types";
import type { AccessKind, BrandAssetKind, CompanyStatus, Prisma } from "@/generated/prisma/client";

// Kundenakte: Firmen, Kontakte, Marken, Standorte, Rechnungsadressen, Markenbibliothek,
// Zugänge und gemeinsame Angaben.
//
// Jede Funktion prüft, dass ein Unterdatensatz wirklich zur genannten Firma gehört – IDs aus
// dem Browser sind kein Zugriffsnachweis. Ob der Benutzer die Firma überhaupt sehen und ändern
// darf, prüft die aufrufende Aktion (`actionUser`, `assertCompanyAccess`).

export interface CustomerActor {
  userId: string | null;
  label: string;
}

const OPEN_ORDER_STATES = ["PREPARING", "ACTIVE", "PAUSED"] as const;

async function companyOrThrow(client: Db, companyId: string) {
  const company = await client.company.findUnique({ where: { id: companyId } });
  if (!company) throw new ActionError("Der Kunde wurde nicht gefunden.");
  return company;
}

/** USt-IdNr. in einheitlicher Schreibweise (Großbuchstaben, ohne Leerzeichen) oder ein Fehler am Feld. */
export function normalizeVatId(value: string | null | undefined, field = "vatId"): string | null {
  const raw = value?.replace(/[\s.]/g, "").toUpperCase() ?? "";
  if (!raw) return null;
  if (!/^[A-Z]{2}[A-Z0-9+*]{2,12}$/.test(raw)) throw new ActionError("Die USt-IdNr. beginnt mit dem Länderkürzel, zum Beispiel DE123456789.", { [field]: "Zum Beispiel DE123456789." });
  return raw;
}

/** Leitweg-ID für Rechnungen an öffentliche Auftraggeber: Grobadressat, optional Feinadressat, Prüfziffer. */
export function normalizeLeitwegId(value: string | null | undefined, field = "leitwegId"): string | null {
  const raw = value?.replace(/\s/g, "") ?? "";
  if (!raw) return null;
  if (!/^\d{2,12}(-[A-Za-z0-9]{1,30})?-\d{2}$/.test(raw)) throw new ActionError("Die Leitweg-ID hat die Form 04011000-1234512345-06.", { [field]: "Zum Beispiel 04011000-1234512345-06." });
  return raw;
}

// ── Dubletten ──────────────────────────────────────────────────────────────

const NAME_NOISE = new Set([
  "gmbh", "mbh", "ggmbh", "ug", "haftungsbeschraenkt", "ag", "kg", "ohg", "gbr", "ek", "ev", "se", "kgaa", "partg", "mbb", "co", "cie",
  "und", "der", "die", "das", "des", "fuer", "von", "vom", "am", "im", "in", "an", "zu", "zur", "zum",
]);

/** Wörter, die als Namensanfang nichts über eine bestimmte Firma sagen. */
const GENERIC_WORDS = new Set([
  "hotel", "praxis", "zahnarztpraxis", "arztpraxis", "gemeinschaftspraxis", "kanzlei", "restaurant", "gasthaus", "gasthof", "autohaus", "baeckerei",
  "metzgerei", "studio", "agentur", "apotheke", "physiotherapie", "immobilien", "steuerberater", "steuerberatung", "rechtsanwalt", "rechtsanwaelte",
  "schreinerei", "tischlerei", "malerbetrieb", "gesellschaft", "institut", "verein", "stiftung", "stadtwerke", "ingenieurbuero", "architekturbuero",
  "architekten", "handwerk", "elektro", "sanitaer", "heizung", "friseur", "kosmetik", "fitnessstudio", "fahrschule", "pflegedienst", "kindergarten",
]);

/** Wörter eines Firmennamens ohne Rechtsform, Füllwörter und Satzzeichen – für den Vergleich. */
export function nameTokens(name: string): string[] {
  return name
    .toLowerCase()
    .replace(/ä/g, "ae")
    .replace(/ö/g, "oe")
    .replace(/ü/g, "ue")
    .replace(/ß/g, "ss")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/ı/g, "i")
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 1 && !NAME_NOISE.has(token));
}

export function normalizeCompanyName(name: string): string {
  return nameTokens(name).join(" ");
}

export function websiteDomain(url: string | null | undefined): string | null {
  const raw = url?.trim();
  if (!raw) return null;
  try {
    const host = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`).hostname.toLowerCase().replace(/^www\./, "");
    return host.includes(".") ? host : null;
  } catch {
    return null;
  }
}

const FREEMAIL = new Set([
  "gmail.com", "googlemail.com", "gmx.de", "gmx.net", "gmx.at", "gmx.ch", "web.de", "t-online.de", "outlook.com", "outlook.de", "hotmail.com", "hotmail.de",
  "live.de", "yahoo.com", "yahoo.de", "icloud.com", "me.com", "posteo.de", "mailbox.org", "freenet.de", "aol.com", "arcor.de", "proton.me", "protonmail.com",
]);

/** Domain einer E-Mail-Adresse – null bei Sammelanbietern, die nichts über die Firma sagen. */
export function emailDomain(email: string | null | undefined): string | null {
  const domain = email?.trim().toLowerCase().split("@")[1];
  if (!domain || FREEMAIL.has(domain)) return null;
  return domain;
}

/** Zwei Wörter meinen dasselbe: gleich, oder das eine steckt als Wortteil im anderen („Rösterei“ in „Kaffeerösterei“). */
function sameWord(a: string, b: string): boolean {
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short.length >= 6 && (long.startsWith(short) || long.endsWith(short));
}

/** Vergleicht zwei Firmennamen. Liefert den Grund der Ähnlichkeit oder null. */
export function nameMatch(a: string, b: string): "gleich" | "aehnlich" | null {
  const ta = nameTokens(a);
  const tb = nameTokens(b);
  if (ta.length === 0 || tb.length === 0) return null;
  if (ta.join(" ") === tb.join(" ")) return "gleich";
  const [short, long] = ta.length <= tb.length ? [ta, tb] : [tb, ta];
  const shared = short.filter((token) => long.some((other) => sameWord(token, other)));
  // Alle Wörter des kürzeren Namens kommen im längeren vor.
  if (shared.length === short.length && short.some((token) => token.length >= 5 && !GENERIC_WORDS.has(token))) return "aehnlich";
  // Mindestens zwei gemeinsame, nicht beliebige Wörter und der größere Teil des kürzeren Namens.
  const distinctive = shared.filter((token) => !GENERIC_WORDS.has(token));
  if (distinctive.length >= 2 && shared.length / short.length >= 0.6) return "aehnlich";
  // Gleicher, eigenständiger Namensanfang („Lindgrün Gartenbau“ / „Lindgrün Garten- und Landschaftsbau“).
  if (ta[0] === tb[0] && ta[0].length >= 6 && !GENERIC_WORDS.has(ta[0])) return "aehnlich";
  return null;
}

export interface DuplicateHit {
  id: string;
  number: string;
  name: string;
  status: CompanyStatus;
  reasons: string[];
}

/**
 * Sucht Firmen, die dieselbe sein könnten: gleicher oder ähnlicher Name, gleiche Website,
 * ein Kontakt mit derselben E-Mail-Adresse oder dieselbe Firmen-Domain in E-Mail-Adressen.
 */
export async function findCompanyDuplicates(
  input: { name?: string | null; website?: string | null; email?: string | null; excludeCompanyId?: string | null },
  client: Db = db,
): Promise<DuplicateHit[]> {
  const name = input.name?.trim() ?? "";
  const domain = websiteDomain(input.website);
  const email = input.email?.trim().toLowerCase() || null;
  const mailDomain = emailDomain(email);
  if (nameTokens(name).length === 0 && !domain && !email) return [];

  const hits = new Map<string, DuplicateHit>();
  const add = (company: { id: string; number: string; name: string; status: CompanyStatus }, reason: string) => {
    if (company.id === input.excludeCompanyId) return;
    const hit = hits.get(company.id) ?? { id: company.id, number: company.number, name: company.name, status: company.status, reasons: [] };
    if (!hit.reasons.includes(reason)) hit.reasons.push(reason);
    hits.set(company.id, hit);
  };

  const companies = await client.company.findMany({ select: { id: true, number: true, name: true, legalName: true, website: true, status: true }, orderBy: { createdAt: "desc" }, take: 5000 });
  for (const company of companies) {
    if (name) {
      const match = nameMatch(name, company.name) ?? (company.legalName ? nameMatch(name, company.legalName) : null);
      if (match === "gleich") add(company, "gleicher Name");
      else if (match === "aehnlich") add(company, "ähnlicher Name");
    }
    const other = websiteDomain(company.website);
    if (other && (other === domain || other === mailDomain)) add(company, `gleiche Website (${other})`);
  }

  if (email || domain || mailDomain) {
    const or: Prisma.ContactWhereInput[] = [];
    if (email) or.push({ email: { equals: email, mode: "insensitive" } });
    for (const d of new Set([domain, mailDomain].filter((v): v is string => !!v))) or.push({ email: { endsWith: `@${d}`, mode: "insensitive" } });
    const contacts = await client.contact.findMany({
      where: { OR: or },
      select: { email: true, company: { select: { id: true, number: true, name: true, status: true } } },
      take: 200,
    });
    for (const contact of contacts) {
      if (email && contact.email?.toLowerCase() === email) add(contact.company, "Kontakt mit derselben E-Mail-Adresse");
      else add(contact.company, `Kontakt mit E-Mail-Adresse bei ${contact.email?.split("@")[1] ?? "derselben Domain"}`);
    }
  }
  return Array.from(hits.values()).slice(0, 8);
}

// ── Firma ──────────────────────────────────────────────────────────────────

export interface NewCompanyInput {
  name: string;
  legalName?: string | null;
  industry?: string | null;
  website?: string | null;
  origin?: string | null;
  accountManagerId?: string | null;
  street?: string | null;
  zip?: string | null;
  city?: string | null;
  contact?: { salutation?: string | null; firstName: string; lastName: string; email?: string | null; phone?: string | null; position?: string | null } | null;
  /** Der Benutzer hat die angezeigten ähnlichen Kunden gesehen und legt bewusst trotzdem an. */
  acceptDuplicates?: boolean;
}

/** Legt einen Kunden mit Kundennummer an – auf Wunsch mit Hauptsitz, Rechnungsadresse und erstem Ansprechpartner. */
export async function createCompany(input: NewCompanyInput, actor: CustomerActor) {
  const name = input.name.trim();
  if (!name) throw new ActionError("Bitte den Namen der Firma angeben.", { name: "Name fehlt." });
  if (!input.acceptDuplicates) {
    const duplicates = await findCompanyDuplicates({ name, website: input.website, email: input.contact?.email });
    if (duplicates.length > 0) {
      throw new ActionError(
        `Es gibt bereits ${duplicates.length === 1 ? "einen ähnlichen Kunden" : `${duplicates.length} ähnliche Kunden`}: ${duplicates.map((d) => `${d.name} (${d.number})`).join(", ")}. Prüfen Sie die Treffer oder bestätigen Sie, dass ein neuer Kunde angelegt werden soll.`,
      );
    }
  }
  if (input.accountManagerId) {
    const manager = await db.user.findFirst({ where: { id: input.accountManagerId, active: true, role: { not: "CLIENT" } }, select: { id: true } });
    if (!manager) throw new ActionError("Betreuen kann nur eine aktive Person aus der Agentur.", { accountManagerId: "Bitte eine Person wählen." });
  }
  const street = input.street?.trim() ?? "";
  const zip = input.zip?.trim() ?? "";
  const city = input.city?.trim() ?? "";
  const anyAddress = !!(street || zip || city);
  const fullAddress = !!(street && zip && city);
  if (anyAddress && !fullAddress) {
    throw new ActionError("Die Anschrift ist unvollständig. Bitte Straße, Postleitzahl und Ort angeben oder alle drei Felder leer lassen.", {
      ...(street ? {} : { street: "Straße fehlt." }),
      ...(zip ? {} : { zip: "Postleitzahl fehlt." }),
      ...(city ? {} : { city: "Ort fehlt." }),
    });
  }

  return db.$transaction(async (tx) => {
    const number = await nextNumber(tx, "CUSTOMER");
    const company = await tx.company.create({
      data: {
        number,
        name,
        legalName: input.legalName?.trim() || null,
        industry: input.industry?.trim() || null,
        website: input.website?.trim() || null,
        origin: input.origin?.trim() || null,
        status: "PROSPECT",
        accountManagerId: input.accountManagerId ?? null,
      },
    });
    if (fullAddress) {
      await tx.location.create({ data: { companyId: company.id, name: "Hauptsitz", street, zip, city, isMain: true } });
      await tx.billingAddress.create({ data: { companyId: company.id, recipient: company.legalName ?? company.name, street, zip, city, isDefault: true } });
    }
    const c = input.contact;
    if (c && (c.firstName.trim() || c.lastName.trim())) {
      await tx.contact.create({
        data: {
          companyId: company.id,
          salutation: c.salutation || null,
          firstName: c.firstName.trim(),
          lastName: c.lastName.trim(),
          email: c.email?.trim().toLowerCase() || null,
          phone: c.phone?.trim() || null,
          position: c.position?.trim() || null,
          isPrimary: true,
        },
      });
    }
    await logActivity({ type: "SYSTEM", title: "Kunde angelegt", companyId: company.id, authorUserId: actor.userId, authorLabel: actor.label }, tx);
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "company.created", entityType: "Company", entityId: company.id, summary: `Kunde ${number} ${company.name} angelegt`, after: { name: company.name, website: company.website }, companyId: company.id }, tx);
    return company;
  });
}

export interface CompanyPatch {
  name?: string;
  legalName?: string | null;
  status?: "PROSPECT" | "ACTIVE" | "FORMER";
  industry?: string | null;
  website?: string | null;
  origin?: string | null;
  vatId?: string | null;
  leitwegId?: string | null;
  paymentTermDays?: number | null;
  notes?: string | null;
  accountManagerId?: string | null;
}

/**
 * Ändert die Stammdaten. `expectedUpdatedAt` ist der Zeitstempel, den der Browser beim Öffnen
 * gesehen hat: Hat inzwischen jemand anderes gespeichert, wird nichts überschrieben.
 */
export async function updateCompany(input: { companyId: string; patch: CompanyPatch; expectedUpdatedAt?: number | null }, actor: CustomerActor) {
  const company = await companyOrThrow(db, input.companyId);
  if (input.expectedUpdatedAt !== undefined && input.expectedUpdatedAt !== null && company.updatedAt.getTime() !== input.expectedUpdatedAt) throw new ConflictError();
  if (company.archivedAt) throw new ActionError("Dieser Kunde ist archiviert. Stellen Sie ihn zuerst wieder her.");
  const patch = { ...input.patch };
  if (patch.name !== undefined && !patch.name.trim()) throw new ActionError("Bitte den Namen der Firma angeben.", { name: "Name fehlt." });
  if (patch.vatId !== undefined) patch.vatId = normalizeVatId(patch.vatId);
  if (patch.leitwegId !== undefined) patch.leitwegId = normalizeLeitwegId(patch.leitwegId);
  if (patch.status !== undefined && patch.status !== company.status && patch.status !== "ACTIVE") {
    const open = await db.order.count({ where: { companyId: company.id, status: { in: [...OPEN_ORDER_STATES] } } });
    if (open > 0) throw new ActionError("Dieser Kunde hat laufende Aufträge und bleibt deshalb „Kunde“.", { status: "Laufende Aufträge vorhanden." });
  }
  if (patch.accountManagerId) {
    const manager = await db.user.findFirst({ where: { id: patch.accountManagerId, active: true, role: { not: "CLIENT" } }, select: { id: true } });
    if (!manager) throw new ActionError("Betreuen kann nur eine aktive Person aus der Agentur.", { accountManagerId: "Bitte eine Person wählen." });
  }
  const diff = changedFields(company as unknown as Record<string, unknown>, patch as Record<string, unknown>);
  if (!diff) return company;
  const updated = await db.company.update({ where: { id: company.id }, data: patch });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "company.updated", entityType: "Company", entityId: company.id, summary: `Stammdaten von ${company.name} geändert`, before: diff.before, after: diff.after, companyId: company.id });
  return updated;
}

/** Archiviert einen Kunden. Laufende Aufträge verhindern das. */
export async function archiveCompany(companyId: string, actor: CustomerActor) {
  const company = await companyOrThrow(db, companyId);
  if (company.archivedAt) return company;
  const open = await db.order.findMany({ where: { companyId, status: { in: [...OPEN_ORDER_STATES] } }, select: { number: true } });
  if (open.length > 0) throw new ActionError(`Dieser Kunde hat ${open.length === 1 ? "einen laufenden Auftrag" : `${open.length} laufende Aufträge`} (${open.map((o) => o.number).join(", ")}). Schließen oder stornieren Sie diese zuerst.`);
  const updated = await db.company.update({ where: { id: companyId }, data: { archivedAt: new Date(), status: "ARCHIVED" } });
  await logActivity({ type: "STATUS", title: "Kunde archiviert", companyId, authorUserId: actor.userId, authorLabel: actor.label });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "company.archived", entityType: "Company", entityId: companyId, summary: `Kunde ${company.name} archiviert`, before: { status: company.status }, after: { status: "ARCHIVED" }, companyId });
  return updated;
}

export async function restoreCompany(companyId: string, actor: CustomerActor) {
  const company = await companyOrThrow(db, companyId);
  if (!company.archivedAt) return company;
  const orders = await db.order.count({ where: { companyId, status: { not: "CANCELLED" } } });
  const status: CompanyStatus = orders > 0 ? "FORMER" : "PROSPECT";
  const updated = await db.company.update({ where: { id: companyId }, data: { archivedAt: null, status } });
  await logActivity({ type: "STATUS", title: "Kunde wiederhergestellt", companyId, authorUserId: actor.userId, authorLabel: actor.label });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "company.restored", entityType: "Company", entityId: companyId, summary: `Kunde ${company.name} wiederhergestellt`, before: { status: "ARCHIVED" }, after: { status }, companyId });
  return updated;
}

// ── Kontakte ───────────────────────────────────────────────────────────────

export interface ContactInput {
  salutation?: string | null;
  firstName: string;
  lastName: string;
  email?: string | null;
  phone?: string | null;
  mobile?: string | null;
  position?: string | null;
  responsibilities?: string[];
  notes?: string | null;
  isPrimary?: boolean;
}

function cleanContact(input: ContactInput) {
  const firstName = input.firstName.trim();
  const lastName = input.lastName.trim();
  if (!firstName && !lastName) throw new ActionError("Bitte einen Namen angeben.", { lastName: "Name fehlt." });
  return {
    salutation: input.salutation === "Frau" || input.salutation === "Herr" ? input.salutation : null,
    firstName,
    lastName,
    email: input.email?.trim().toLowerCase() || null,
    phone: input.phone?.trim() || null,
    mobile: input.mobile?.trim() || null,
    position: input.position?.trim() || null,
    responsibilities: [...new Set((input.responsibilities ?? []).map((r) => r.trim()).filter(Boolean))].slice(0, 12),
    notes: input.notes?.trim() || null,
  };
}

export async function createContact(input: { companyId: string } & ContactInput, actor: CustomerActor) {
  const company = await companyOrThrow(db, input.companyId);
  const data = cleanContact(input);
  return db.$transaction(async (tx) => {
    const others = await tx.contact.count({ where: { companyId: company.id, archivedAt: null } });
    const primary = input.isPrimary || others === 0;
    if (primary) await tx.contact.updateMany({ where: { companyId: company.id, isPrimary: true }, data: { isPrimary: false } });
    const contact = await tx.contact.create({ data: { companyId: company.id, ...data, isPrimary: primary } });
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "contact.created", entityType: "Contact", entityId: contact.id, summary: `Ansprechpartner ${contact.firstName} ${contact.lastName} bei ${company.name} angelegt`, after: { email: contact.email, position: contact.position }, companyId: company.id }, tx);
    return contact;
  });
}

export async function updateContact(input: { companyId: string; contactId: string } & ContactInput, actor: CustomerActor) {
  const contact = await db.contact.findFirst({ where: { id: input.contactId, companyId: input.companyId }, include: { user: { select: { id: true, active: true } } } });
  if (!contact) throw new ActionError("Der Ansprechpartner wurde nicht gefunden.");
  const data = cleanContact(input);
  if (contact.user?.active && data.email !== (contact.email?.toLowerCase() ?? null)) {
    throw new ActionError("Mit dieser E-Mail-Adresse meldet sich der Kontakt im Kundenportal an. Sperren Sie zuerst den Zugang, ändern Sie die Adresse und laden Sie den Kontakt neu ein.", { email: "Die Adresse ist die Anmeldung dieses Kontakts." });
  }
  const { user: _user, ...before } = contact;
  const diff = changedFields(before as unknown as Record<string, unknown>, { ...data, ...(input.isPrimary ? { isPrimary: true } : {}) } as Record<string, unknown>);
  if (!diff) return contact;
  return db.$transaction(async (tx) => {
    if (input.isPrimary && !contact.isPrimary) await tx.contact.updateMany({ where: { companyId: input.companyId, isPrimary: true }, data: { isPrimary: false } });
    const updated = await tx.contact.update({ where: { id: contact.id }, data: { ...data, ...(input.isPrimary ? { isPrimary: true } : {}) } });
    // Der Name im Portal folgt dem Namen des Kontakts.
    if (contact.user) await tx.user.update({ where: { id: contact.user.id }, data: { name: `${updated.firstName} ${updated.lastName}`.trim() } });
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "contact.updated", entityType: "Contact", entityId: contact.id, summary: `Ansprechpartner ${updated.firstName} ${updated.lastName} geändert`, before: diff.before, after: diff.after, companyId: input.companyId }, tx);
    return updated;
  });
}

/**
 * Archiviert einen Ansprechpartner: Er verschwindet aus Auswahllisten, sein Portalzugang endet
 * sofort, offene Einladungen verfallen. Vergangene Freigaben und Nachrichten bleiben nachvollziehbar.
 */
export async function archiveContact(input: { companyId: string; contactId: string }, actor: CustomerActor) {
  const contact = await db.contact.findFirst({ where: { id: input.contactId, companyId: input.companyId }, include: { user: { select: { id: true } } } });
  if (!contact) throw new ActionError("Der Ansprechpartner wurde nicht gefunden.");
  if (contact.archivedAt) return contact;
  // Jeder laufende Auftrag braucht jemanden, der im Portal handeln kann.
  const orphaned = await db.order.findMany({
    where: { companyId: input.companyId, status: { in: [...OPEN_ORDER_STATES] }, contacts: { some: { contactId: contact.id, portalAccess: true }, none: { contactId: { not: contact.id }, portalAccess: true, contact: { archivedAt: null } } } },
    select: { number: true },
  });
  if (orphaned.length > 0) {
    throw new ActionError(`${contact.firstName} ${contact.lastName} ist im Auftrag ${orphaned.map((o) => o.number).join(", ")} der einzige Kontakt mit Portalzugang. Ordnen Sie dort zuerst einen anderen Ansprechpartner zu.`);
  }
  return db.$transaction(async (tx) => {
    const updated = await tx.contact.update({ where: { id: contact.id }, data: { archivedAt: new Date(), isPrimary: false } });
    if (contact.user) await tx.session.deleteMany({ where: { userId: contact.user.id } });
    await tx.invitation.updateMany({ where: { contactId: contact.id, acceptedAt: null, revokedAt: null }, data: { revokedAt: new Date() } });
    if (contact.isPrimary) {
      const next = await tx.contact.findFirst({ where: { companyId: input.companyId, archivedAt: null }, orderBy: { createdAt: "asc" } });
      if (next) await tx.contact.update({ where: { id: next.id }, data: { isPrimary: true } });
    }
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "contact.archived", entityType: "Contact", entityId: contact.id, summary: `Ansprechpartner ${contact.firstName} ${contact.lastName} archiviert`, companyId: input.companyId }, tx);
    return updated;
  });
}

export async function restoreContact(input: { companyId: string; contactId: string }, actor: CustomerActor) {
  const contact = await db.contact.findFirst({ where: { id: input.contactId, companyId: input.companyId } });
  if (!contact) throw new ActionError("Der Ansprechpartner wurde nicht gefunden.");
  if (!contact.archivedAt) return contact;
  const updated = await db.contact.update({ where: { id: contact.id }, data: { archivedAt: null } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "contact.restored", entityType: "Contact", entityId: contact.id, summary: `Ansprechpartner ${contact.firstName} ${contact.lastName} wiederhergestellt`, companyId: input.companyId });
  return updated;
}

// ── Marken und Standorte ───────────────────────────────────────────────────

export async function saveBrand(input: { companyId: string; brandId?: string | null; name: string; description?: string | null; tonality?: string | null; isDefault?: boolean }, actor: CustomerActor) {
  const company = await companyOrThrow(db, input.companyId);
  const name = input.name.trim();
  if (!name) throw new ActionError("Bitte den Namen der Marke angeben.", { name: "Name fehlt." });
  const existing = input.brandId ? await db.brand.findFirst({ where: { id: input.brandId, companyId: company.id } }) : null;
  if (input.brandId && !existing) throw new ActionError("Die Marke wurde nicht gefunden.");
  const clash = await db.brand.findFirst({ where: { companyId: company.id, name: { equals: name, mode: "insensitive" }, ...(existing ? { id: { not: existing.id } } : {}) }, select: { id: true } });
  if (clash) throw new ActionError("Eine Marke mit diesem Namen gibt es bei diesem Kunden bereits.", { name: "Name ist schon vergeben." });
  const data = { name, description: input.description?.trim() || null, tonality: input.tonality?.trim() || null };
  return db.$transaction(async (tx) => {
    const count = await tx.brand.count({ where: { companyId: company.id } });
    const makeDefault = !!input.isDefault || (!existing && count === 0);
    if (makeDefault) await tx.brand.updateMany({ where: { companyId: company.id, isDefault: true }, data: { isDefault: false } });
    const brand = existing
      ? await tx.brand.update({ where: { id: existing.id }, data: { ...data, ...(makeDefault ? { isDefault: true } : {}) } })
      : await tx.brand.create({ data: { companyId: company.id, ...data, isDefault: makeDefault } });
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: existing ? "brand.updated" : "brand.created", entityType: "Brand", entityId: brand.id, summary: `Marke ${brand.name} bei ${company.name} ${existing ? "geändert" : "angelegt"}`, before: existing ? { name: existing.name, tonality: existing.tonality } : undefined, after: data, companyId: company.id }, tx);
    return brand;
  });
}

export async function deleteBrand(input: { companyId: string; brandId: string }, actor: CustomerActor) {
  const brand = await db.brand.findFirst({ where: { id: input.brandId, companyId: input.companyId }, include: { _count: { select: { orders: true, quotes: true, assets: true } } } });
  if (!brand) throw new ActionError("Die Marke wurde nicht gefunden.");
  if (brand._count.orders > 0 || brand._count.quotes > 0) throw new ActionError("Diese Marke wird in Aufträgen oder Angeboten verwendet und kann nicht entfernt werden. Sie können sie umbenennen.");
  if (brand._count.assets > 0) throw new ActionError("Zu dieser Marke gehören Einträge der Markenbibliothek. Ordnen Sie diese zuerst einer anderen Marke zu oder entfernen Sie sie.");
  await db.$transaction(async (tx) => {
    await tx.brand.delete({ where: { id: brand.id } });
    if (brand.isDefault) {
      const next = await tx.brand.findFirst({ where: { companyId: input.companyId }, orderBy: { createdAt: "asc" } });
      if (next) await tx.brand.update({ where: { id: next.id }, data: { isDefault: true } });
    }
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "brand.deleted", entityType: "Brand", entityId: brand.id, summary: `Marke ${brand.name} entfernt`, before: { name: brand.name }, companyId: input.companyId }, tx);
  });
}

export async function saveLocation(
  input: { companyId: string; locationId?: string | null; name: string; street?: string | null; zip?: string | null; city?: string | null; country?: string | null; phone?: string | null; isMain?: boolean },
  actor: CustomerActor,
) {
  const company = await companyOrThrow(db, input.companyId);
  const name = input.name.trim();
  if (!name) throw new ActionError("Bitte den Standort benennen, zum Beispiel „Hauptsitz“ oder „Filiale Bonn“.", { name: "Bezeichnung fehlt." });
  const existing = input.locationId ? await db.location.findFirst({ where: { id: input.locationId, companyId: company.id } }) : null;
  if (input.locationId && !existing) throw new ActionError("Der Standort wurde nicht gefunden.");
  const data = { name, street: input.street?.trim() ?? "", zip: input.zip?.trim() ?? "", city: input.city?.trim() ?? "", country: input.country?.trim() || "Deutschland", phone: input.phone?.trim() || null };
  return db.$transaction(async (tx) => {
    const count = await tx.location.count({ where: { companyId: company.id } });
    const makeMain = !!input.isMain || (!existing && count === 0);
    if (makeMain) await tx.location.updateMany({ where: { companyId: company.id, isMain: true }, data: { isMain: false } });
    const location = existing
      ? await tx.location.update({ where: { id: existing.id }, data: { ...data, ...(makeMain ? { isMain: true } : {}) } })
      : await tx.location.create({ data: { companyId: company.id, ...data, isMain: makeMain } });
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: existing ? "location.updated" : "location.created", entityType: "Location", entityId: location.id, summary: `Standort ${location.name} bei ${company.name} ${existing ? "geändert" : "angelegt"}`, after: data, companyId: company.id }, tx);
    return location;
  });
}

export async function deleteLocation(input: { companyId: string; locationId: string }, actor: CustomerActor) {
  const location = await db.location.findFirst({ where: { id: input.locationId, companyId: input.companyId }, include: { _count: { select: { orders: true } } } });
  if (!location) throw new ActionError("Der Standort wurde nicht gefunden.");
  if (location._count.orders > 0) throw new ActionError("Dieser Standort ist Aufträgen zugeordnet und kann nicht entfernt werden. Sie können ihn ändern.");
  await db.$transaction(async (tx) => {
    await tx.location.delete({ where: { id: location.id } });
    if (location.isMain) {
      const next = await tx.location.findFirst({ where: { companyId: input.companyId } });
      if (next) await tx.location.update({ where: { id: next.id }, data: { isMain: true } });
    }
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "location.deleted", entityType: "Location", entityId: location.id, summary: `Standort ${location.name} entfernt`, before: { name: location.name, city: location.city }, companyId: input.companyId }, tx);
  });
}

// ── Rechnungsadressen ──────────────────────────────────────────────────────

export interface BillingAddressInput {
  label?: string | null;
  recipient: string;
  addressLine?: string | null;
  street: string;
  zip: string;
  city: string;
  country?: string | null;
  countryCode?: string | null;
  email?: string | null;
  vatId?: string | null;
  leitwegId?: string | null;
  isDefault?: boolean;
}

/**
 * Legt eine Rechnungsadresse an oder ändert sie. Ausgestellte Belege tragen ihre Anschrift
 * als eigenen Stand und ändern sich dadurch nicht – die Änderung wirkt auf künftige Belege.
 */
export async function saveBillingAddress(input: { companyId: string; addressId?: string | null } & BillingAddressInput, actor: CustomerActor) {
  const company = await companyOrThrow(db, input.companyId);
  const existing = input.addressId ? await db.billingAddress.findFirst({ where: { id: input.addressId, companyId: company.id } }) : null;
  if (input.addressId && !existing) throw new ActionError("Die Rechnungsadresse wurde nicht gefunden.");
  const countryCode = (input.countryCode?.trim() || "DE").toUpperCase();
  if (!/^[A-Z]{2}$/.test(countryCode)) throw new ActionError("Das Länderkürzel besteht aus zwei Buchstaben, zum Beispiel DE.", { countryCode: "Zwei Buchstaben, z. B. DE." });
  const data = {
    label: input.label?.trim() || "Rechnungsadresse",
    recipient: input.recipient.trim(),
    addressLine: input.addressLine?.trim() || null,
    street: input.street.trim(),
    zip: input.zip.trim(),
    city: input.city.trim(),
    country: input.country?.trim() || "Deutschland",
    countryCode,
    email: input.email?.trim().toLowerCase() || null,
    vatId: normalizeVatId(input.vatId),
    leitwegId: normalizeLeitwegId(input.leitwegId),
  };
  if (!data.recipient || !data.street || !data.zip || !data.city) throw new ActionError("Empfänger, Straße, Postleitzahl und Ort gehören zu jeder Rechnungsadresse.");
  return db.$transaction(async (tx) => {
    const count = await tx.billingAddress.count({ where: { companyId: company.id } });
    const makeDefault = !!input.isDefault || (!existing && count === 0);
    if (makeDefault) await tx.billingAddress.updateMany({ where: { companyId: company.id, isDefault: true }, data: { isDefault: false } });
    const address = existing
      ? await tx.billingAddress.update({ where: { id: existing.id }, data: { ...data, ...(makeDefault ? { isDefault: true } : {}) } })
      : await tx.billingAddress.create({ data: { companyId: company.id, ...data, isDefault: makeDefault } });
    const diff = existing ? changedFields(existing as unknown as Record<string, unknown>, data as Record<string, unknown>) : null;
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: existing ? "billing_address.updated" : "billing_address.created", entityType: "BillingAddress", entityId: address.id, summary: `Rechnungsadresse „${address.label}“ von ${company.name} ${existing ? "geändert" : "angelegt"}`, before: diff?.before, after: diff?.after ?? data, companyId: company.id }, tx);
    return address;
  });
}

/** Legt fest, welche Adresse neue Aufträge und Belege ohne eigene Zuordnung verwenden. */
export async function setDefaultBillingAddress(input: { companyId: string; addressId: string }, actor: CustomerActor) {
  const address = await db.billingAddress.findFirst({ where: { id: input.addressId, companyId: input.companyId } });
  if (!address) throw new ActionError("Die Rechnungsadresse wurde nicht gefunden.");
  if (address.isDefault) return address;
  return db.$transaction(async (tx) => {
    await tx.billingAddress.updateMany({ where: { companyId: input.companyId, isDefault: true }, data: { isDefault: false } });
    const updated = await tx.billingAddress.update({ where: { id: address.id }, data: { isDefault: true } });
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "billing_address.default", entityType: "BillingAddress", entityId: address.id, summary: `Rechnungsadresse „${address.label}“ als Standard festgelegt`, companyId: input.companyId }, tx);
    return updated;
  });
}

export async function deleteBillingAddress(input: { companyId: string; addressId: string }, actor: CustomerActor) {
  const address = await db.billingAddress.findFirst({ where: { id: input.addressId, companyId: input.companyId }, include: { orders: { where: { status: { in: [...OPEN_ORDER_STATES] } }, select: { number: true } } } });
  if (!address) throw new ActionError("Die Rechnungsadresse wurde nicht gefunden.");
  if (address.orders.length > 0) throw new ActionError(`Diese Adresse ist dem Auftrag ${address.orders.map((o) => o.number).join(", ")} zugeordnet. Ordnen Sie dort zuerst eine andere Rechnungsadresse zu.`);
  await db.$transaction(async (tx) => {
    await tx.billingAddress.delete({ where: { id: address.id } });
    if (address.isDefault) {
      const next = await tx.billingAddress.findFirst({ where: { companyId: input.companyId } });
      if (next) await tx.billingAddress.update({ where: { id: next.id }, data: { isDefault: true } });
    }
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "billing_address.deleted", entityType: "BillingAddress", entityId: address.id, summary: `Rechnungsadresse „${address.label}“ entfernt`, before: { recipient: address.recipient, street: address.street, zip: address.zip, city: address.city }, companyId: input.companyId }, tx);
  });
}

// ── Markenbibliothek ───────────────────────────────────────────────────────

export const BRAND_ASSET_KINDS: BrandAssetKind[] = ["LOGO", "COLOR", "FONT", "TONALITY", "CLAIM", "PHOTO", "VIDEO", "REFERENCE"];
/** Arten, die ohne Datei nichts sind. */
const FILE_KINDS = new Set<BrandAssetKind>(["LOGO", "PHOTO", "VIDEO"]);

export interface BrandAssetInput {
  kind: BrandAssetKind;
  title: string;
  brandId?: string | null;
  value?: string | null;
  fileId?: string | null;
  usageScope?: string | null;
  expiresAt?: Date | null;
  notes?: string | null;
}

export function normalizeColor(value: string): string | null {
  const hex = value.trim().replace(/^#/, "");
  if (/^[0-9a-f]{3}$/i.test(hex)) return `#${hex.split("").map((c) => c + c).join("").toUpperCase()}`;
  if (/^[0-9a-f]{6}$/i.test(hex)) return `#${hex.toUpperCase()}`;
  return null;
}

export async function saveBrandAsset(input: { companyId: string; assetId?: string | null } & BrandAssetInput, actor: CustomerActor) {
  const company = await companyOrThrow(db, input.companyId);
  const existing = input.assetId ? await db.brandAsset.findFirst({ where: { id: input.assetId, companyId: company.id } }) : null;
  if (input.assetId && !existing) throw new ActionError("Der Eintrag wurde nicht gefunden.");
  const kind = existing?.kind ?? input.kind;
  const title = input.title.trim();
  if (!title) throw new ActionError("Bitte den Eintrag benennen.", { title: "Bezeichnung fehlt." });
  if (input.brandId) {
    const brand = await db.brand.findFirst({ where: { id: input.brandId, companyId: company.id }, select: { id: true } });
    if (!brand) throw new ActionError("Diese Marke gehört nicht zu diesem Kunden.", { brandId: "Bitte eine Marke des Kunden wählen." });
  }
  let value = input.value?.trim() || null;
  if (kind === "COLOR") {
    const color = value ? normalizeColor(value) : null;
    if (!color) throw new ActionError("Bitte den Farbwert sechsstellig angeben, zum Beispiel #1F6B3A.", { value: "Farbwert wie #1F6B3A." });
    value = color;
  }
  const fileId = input.fileId || existing?.fileId || null;
  if (input.fileId) {
    const file = await db.fileAsset.findFirst({ where: { id: input.fileId, companyId: company.id, deletedAt: null }, select: { id: true } });
    if (!file) throw new ActionError("Die hochgeladene Datei gehört nicht zu diesem Kunden. Bitte laden Sie sie erneut hoch.");
  }
  if (FILE_KINDS.has(kind) && !fileId) throw new ActionError("Bitte eine Datei hochladen.", { fileId: "Datei fehlt." });
  if ((kind === "TONALITY" || kind === "CLAIM" || kind === "FONT") && !value) throw new ActionError("Bitte den Inhalt angeben.", { value: "Angabe fehlt." });
  if (kind === "REFERENCE" && !value && !fileId) throw new ActionError("Bitte eine Adresse angeben oder eine Datei hochladen.", { value: "Adresse oder Datei fehlt." });
  const data = { title, brandId: input.brandId || null, value, fileId, usageScope: input.usageScope?.trim() || null, expiresAt: input.expiresAt ?? null, notes: input.notes?.trim() || null };
  const asset = existing ? await db.brandAsset.update({ where: { id: existing.id }, data }) : await db.brandAsset.create({ data: { companyId: company.id, kind, ...data } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: existing ? "brand_asset.updated" : "brand_asset.created", entityType: "BrandAsset", entityId: asset.id, summary: `Markenbibliothek von ${company.name}: „${asset.title}“ ${existing ? "geändert" : "aufgenommen"}`, after: { kind, title, value, usageScope: data.usageScope, expiresAt: data.expiresAt }, companyId: company.id });
  return asset;
}

export async function deleteBrandAsset(input: { companyId: string; assetId: string }, actor: CustomerActor) {
  const asset = await db.brandAsset.findFirst({ where: { id: input.assetId, companyId: input.companyId } });
  if (!asset) throw new ActionError("Der Eintrag wurde nicht gefunden.");
  await db.brandAsset.delete({ where: { id: asset.id } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "brand_asset.deleted", entityType: "BrandAsset", entityId: asset.id, summary: `Markenbibliothek: „${asset.title}“ entfernt`, before: { kind: asset.kind, title: asset.title, value: asset.value }, companyId: input.companyId });
}

// ── Zugänge ────────────────────────────────────────────────────────────────

/** Zugänge werden als Einladung und Zuständigkeit geführt. Passwörter gehören nicht hierher. */
export function looksLikeSecret(text: string | null | undefined): boolean {
  if (!text) return false;
  return /\b(pass(wor[dt]|phrase)?|kennwort|pwd?|login|zugangsdaten|geheim(wort|nis)?)\b\s*(ist|lautet|=|:)/i.test(text);
}

export const NO_SECRETS_MESSAGE = "Bitte keine Passwörter oder Zugangsdaten eintragen. Zugänge laufen über Einladungen des Kunden – hier stehen nur Zuständigkeit und Stand.";

export async function createAccess(
  input: { companyId: string; orderId?: string | null; kind: AccessKind; label: string; ownerLabel?: string | null; responsibleContactId?: string | null; externalId?: string | null; required?: boolean; notes?: string | null },
  actor: CustomerActor,
) {
  const company = await companyOrThrow(db, input.companyId);
  const label = input.label.trim();
  if (!label) throw new ActionError("Bitte den Zugang benennen.", { label: "Bezeichnung fehlt." });
  if (looksLikeSecret(input.notes) || looksLikeSecret(input.externalId)) throw new ActionError(NO_SECRETS_MESSAGE, { notes: "Keine Passwörter eintragen." });
  if (input.orderId) {
    const order = await db.order.findFirst({ where: { id: input.orderId, companyId: company.id }, select: { id: true } });
    if (!order) throw new ActionError("Dieser Auftrag gehört nicht zu diesem Kunden.", { orderId: "Bitte einen Auftrag des Kunden wählen." });
  }
  if (input.responsibleContactId) {
    const contact = await db.contact.findFirst({ where: { id: input.responsibleContactId, companyId: company.id, archivedAt: null }, select: { id: true } });
    if (!contact) throw new ActionError("Dieser Ansprechpartner gehört nicht zu diesem Kunden.", { responsibleContactId: "Bitte einen Ansprechpartner des Kunden wählen." });
  }
  const grant = await db.accessGrant.create({
    data: {
      companyId: company.id,
      orderId: input.orderId || null,
      kind: input.kind,
      label,
      ownerLabel: input.ownerLabel?.trim() || null,
      responsibleContactId: input.responsibleContactId || null,
      externalId: input.externalId?.trim() || null,
      // Ein hier erfasster Zugang blockiert keine Aufgaben; das tun nur Zugänge aus dem Arbeitsablauf.
      required: input.required ?? false,
      notes: input.notes?.trim() || null,
    },
  });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "access.created", entityType: "AccessGrant", entityId: grant.id, summary: `Zugang „${grant.label}“ bei ${company.name} erfasst`, after: { kind: grant.kind, ownerLabel: grant.ownerLabel }, companyId: company.id, orderId: grant.orderId });
  return grant;
}

/** Entfernt einen Zugang, an dem keine Arbeit hängt. */
export async function deleteAccess(input: { companyId: string; accessGrantId: string }, actor: CustomerActor) {
  const grant = await db.accessGrant.findFirst({ where: { id: input.accessGrantId, companyId: input.companyId }, include: { _count: { select: { blockers: true } } } });
  if (!grant) throw new ActionError("Der Zugang wurde nicht gefunden.");
  if (grant._count.blockers > 0) throw new ActionError("Von diesem Zugang hängen Aufgaben ab. Er kann nicht entfernt werden – setzen Sie stattdessen den Stand.");
  await db.accessGrant.delete({ where: { id: grant.id } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "access.deleted", entityType: "AccessGrant", entityId: grant.id, summary: `Zugang „${grant.label}“ entfernt`, before: { kind: grant.kind, status: grant.status }, companyId: input.companyId, orderId: grant.orderId });
}

// ── Gemeinsame Angaben ─────────────────────────────────────────────────────

/** Fragearten, deren Antwort ein einfacher Text ist und sich deshalb von Hand nachtragen lässt. */
const MANUAL_FACT_TYPES = new Set(["text", "textarea", "select", "url"]);

export interface KnownFact {
  key: string;
  label: string;
  type: string;
  options: string[];
}

/**
 * Alle fachlichen Kennungen, die veröffentlichte Briefingvorlagen als gemeinsame Angabe
 * führen. Nur diese lassen sich von Hand nachtragen: Eine Angabe ohne Kennung würde
 * kein Briefing je wiederfinden.
 */
export async function knownFacts(client: Db = db): Promise<KnownFact[]> {
  const versions = await client.workflowTemplateVersion.findMany({ where: { status: "PUBLISHED", template: { archivedAt: null } }, select: { definition: true }, orderBy: { publishedAt: "desc" } });
  const facts = new Map<string, KnownFact>();
  for (const version of versions) {
    for (const section of parseTemplate(version.definition).briefing) {
      for (const question of section.questions) {
        if (!question.factKey || !MANUAL_FACT_TYPES.has(question.type) || facts.has(question.factKey)) continue;
        facts.set(question.factKey, { key: question.factKey, label: question.label, type: question.type, options: question.options ?? [] });
      }
    }
  }
  return Array.from(facts.values()).sort((a, b) => a.label.localeCompare(b.label, "de"));
}

/** Trägt eine gemeinsame Angabe nach oder ändert sie. Sie gilt damit als von der Agentur bestätigt. */
export async function setCompanyFact(input: { companyId: string; key: string; value: string; label?: string | null }, actor: CustomerActor) {
  const company = await companyOrThrow(db, input.companyId);
  const value = input.value.trim();
  if (!value) throw new ActionError("Bitte die Angabe ausfüllen.", { value: "Angabe fehlt." });
  if (looksLikeSecret(value)) throw new ActionError(NO_SECRETS_MESSAGE, { value: "Keine Passwörter eintragen." });
  const existing = await db.companyFact.findUnique({ where: { companyId_key: { companyId: company.id, key: input.key } } });
  if (existing && typeof existing.value !== "string") throw new ActionError("Diese Angabe wird über das Briefing oder das Material des Auftrags gepflegt und lässt sich hier nicht ändern.");
  let label = existing?.label ?? input.label?.trim() ?? null;
  if (!existing) {
    const known = (await knownFacts()).find((f) => f.key === input.key);
    if (!known) throw new ActionError("Diese Angabe kommt in keiner veröffentlichten Briefingvorlage vor.", { key: "Bitte eine Angabe aus der Liste wählen." });
    if (known.options.length > 0 && !known.options.includes(value)) throw new ActionError(`Bitte eine der vorgesehenen Antworten wählen: ${known.options.join(", ")}.`, { value: "Antwort passt nicht zur Frage." });
    label = known.label;
  }
  const fact = await db.companyFact.upsert({
    where: { companyId_key: { companyId: company.id, key: input.key } },
    create: { companyId: company.id, key: input.key, label, value, sourceType: "MANUAL", sourceId: null, confirmedAt: new Date(), updatedBy: actor.label },
    update: { value, sourceType: "MANUAL", sourceId: null, confirmedAt: new Date(), updatedBy: actor.label },
  });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: existing ? "company_fact.updated" : "company_fact.created", entityType: "CompanyFact", entityId: fact.id, summary: `Angabe „${label ?? input.key}“ bei ${company.name} ${existing ? "geändert" : "nachgetragen"}`, before: existing ? { value: existing.value, sourceType: existing.sourceType } : undefined, after: { value }, companyId: company.id });
  return fact;
}

/** Bestätigt eine vorhandene Angabe unverändert (z. B. nach Rückfrage beim Kunden). */
export async function confirmCompanyFact(input: { companyId: string; factId: string }, actor: CustomerActor) {
  const fact = await db.companyFact.findFirst({ where: { id: input.factId, companyId: input.companyId } });
  if (!fact) throw new ActionError("Die Angabe wurde nicht gefunden.");
  const updated = await db.companyFact.update({ where: { id: fact.id }, data: { confirmedAt: new Date(), updatedBy: actor.label } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "company_fact.confirmed", entityType: "CompanyFact", entityId: fact.id, summary: `Angabe „${fact.label ?? fact.key}“ bestätigt`, companyId: input.companyId });
  return updated;
}

/** Entfernt eine Angabe. Das nächste Briefing fragt sie wieder ab. */
export async function deleteCompanyFact(input: { companyId: string; factId: string }, actor: CustomerActor) {
  const fact = await db.companyFact.findFirst({ where: { id: input.factId, companyId: input.companyId } });
  if (!fact) throw new ActionError("Die Angabe wurde nicht gefunden.");
  await db.companyFact.delete({ where: { id: fact.id } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "company_fact.deleted", entityType: "CompanyFact", entityId: fact.id, summary: `Angabe „${fact.label ?? fact.key}“ entfernt`, before: { value: fact.value, sourceType: fact.sourceType }, companyId: input.companyId });
}
