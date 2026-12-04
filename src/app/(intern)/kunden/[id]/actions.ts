"use server";

import { cookies } from "next/headers";
import { z } from "zod";
import { assertCompanyAccess, assertOrderAccess, encodePreview, PREVIEW_COOKIE_NAME } from "@/lib/access";
import { formAction } from "@/lib/action";
import { db } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import { actionUser, ActionError, type SessionUser } from "@/lib/session";
import { zBool, zId, zNullableText, zOptionalDay, zOptionalEmail, zOptionalId, zOptionalInt, zOptionalText, zText, zUrlOptional, zVersion } from "@/lib/validation";
import { completeCommitment, logActivity } from "@/server/activity";
import {
  archiveCompany,
  archiveContact,
  confirmCompanyFact,
  createAccess,
  createContact,
  deleteAccess,
  deleteBillingAddress,
  deleteBrand,
  deleteBrandAsset,
  deleteCompanyFact,
  deleteLocation,
  looksLikeSecret,
  NO_SECRETS_MESSAGE,
  restoreCompany,
  restoreContact,
  saveBillingAddress,
  saveBrand,
  saveBrandAsset,
  saveLocation,
  setCompanyFact,
  setDefaultBillingAddress,
  updateCompany,
  updateContact,
} from "@/server/customers";
import { inviteContact, resendInvitation, revokeInvitation, setPortalAccess } from "@/server/invitations";
import { updateAccess } from "@/server/onboarding";
import { removeOrderContact, setOrderContact } from "@/server/order-admin";

// Aktionen der Kundenakte. Jede Aktion prüft das Recht und den Zugriff auf genau diesen Kunden
// (und, wo ein Auftrag berührt wird, auf genau diesen Auftrag), bevor sie die Fachfunktion ruft.
// Dass ein Unterdatensatz zum Kunden gehört, prüfen die Fachfunktionen selbst.

const actor = (user: SessionUser) => ({ userId: user.id, label: user.name });

/** „Kunden bearbeiten“ und Zugriff auf diesen Kunden. */
async function manager(companyId: string): Promise<SessionUser> {
  const user = await actionUser("customers.manage");
  await assertCompanyAccess(user, companyId);
  return user;
}

/** Der Auftrag gehört zu diesem Kunden und ist für den Benutzer freigeschaltet. */
async function orderOfCompany(user: SessionUser, companyId: string, orderId: string): Promise<void> {
  await assertOrderAccess(user, orderId);
  const order = await db.order.findFirst({ where: { id: orderId, companyId }, select: { id: true } });
  if (!order) throw new ActionError("Dieser Auftrag gehört nicht zu diesem Kunden.");
}

// ── Stammdaten ─────────────────────────────────────────────────────────────

export const updateCompanyAction = formAction(
  z.object({
    companyId: zId,
    version: zVersion,
    name: zText(160, "Bitte den Namen der Firma angeben."),
    legalName: zNullableText(200),
    status: z.enum(["PROSPECT", "ACTIVE", "FORMER"]),
    industry: zNullableText(120),
    website: zUrlOptional,
    origin: zNullableText(160),
    vatId: zNullableText(40),
    leitwegId: zNullableText(60),
    paymentTermDays: zOptionalInt(0, 120),
    notes: zNullableText(4000),
    accountManagerId: zOptionalId,
  }),
  async (data) => {
    const user = await manager(data.companyId);
    const { companyId, version, accountManagerId, ...patch } = data;
    await updateCompany({ companyId, patch: { ...patch, accountManagerId: accountManagerId ?? null }, expectedUpdatedAt: version }, actor(user));
    return { message: "Stammdaten gespeichert." };
  },
);

export const archiveCompanyAction = formAction(z.object({ companyId: zId }), async (data) => {
  const user = await manager(data.companyId);
  await archiveCompany(data.companyId, actor(user));
  return { message: "Kunde archiviert." };
});

export const restoreCompanyAction = formAction(z.object({ companyId: zId }), async (data) => {
  const user = await manager(data.companyId);
  await restoreCompany(data.companyId, actor(user));
  return { message: "Kunde wiederhergestellt." };
});

/** Notiz, Telefonat, Zusage oder Kundenwunsch am Kunden festhalten (ohne Bezug zu einem einzelnen Auftrag). */
export const addCompanyNoteAction = formAction(
  z.object({
    companyId: zId,
    type: z.enum(["NOTE", "CALL", "MEETING", "DECISION", "COMMITMENT", "CUSTOMER_REQUEST"]),
    title: zText(200, "Bitte kurz benennen, worum es geht."),
    body: zOptionalText(4000),
    dueDate: zOptionalDay,
  }),
  async (data) => {
    // Einträge am Kunden selbst gehören zur ganzen Akte – wer nur einen Auftrag sieht, notiert dort.
    const user = await actionUser("customers.view");
    await assertCompanyAccess(user, data.companyId);
    if (looksLikeSecret(data.body) || looksLikeSecret(data.title)) throw new ActionError(NO_SECRETS_MESSAGE, { body: "Keine Passwörter eintragen." });
    await logActivity({
      type: data.type,
      title: data.title,
      body: data.body,
      companyId: data.companyId,
      authorUserId: user.id,
      authorLabel: user.name,
      dueDate: data.type === "COMMITMENT" ? data.dueDate : null,
      ownerUserId: data.type === "COMMITMENT" ? user.id : null,
    });
    return { message: "Im Verlauf festgehalten." };
  },
);

/** Hakt eine Zusage an den Kunden ab – am Kunden selbst oder in einem seiner Aufträge. */
export const completeCommitmentAction = formAction(z.object({ companyId: zId, activityId: zId }), async (data) => {
  const user = await actionUser();
  await assertCompanyAccess(user, data.companyId);
  const activity = await db.activity.findFirst({
    where: { id: data.activityId, type: "COMMITMENT", OR: [{ companyId: data.companyId }, { order: { companyId: data.companyId } }] },
    select: { id: true, orderId: true, ownerUserId: true, authorUserId: true },
  });
  if (!activity) throw new ActionError("Die Zusage wurde nicht gefunden.");
  if (activity.orderId) await assertOrderAccess(user, activity.orderId);
  // Fremde Zusagen hakt ab, wer die ganze Akte sieht; sonst nur die eigenen.
  const own = activity.ownerUserId === user.id || activity.authorUserId === user.id;
  if (!hasPermission(user, "customers.view") && !(own && activity.orderId)) throw new ActionError("Diese Zusage gehört einer anderen Person.");
  await completeCommitment(activity.id, actor(user));
  return { message: "Zusage als eingelöst abgehakt." };
});

// ── Kontakte und Portalzugang ──────────────────────────────────────────────

const contactSchema = {
  companyId: zId,
  salutation: z.enum(["", "Frau", "Herr"]).default(""),
  firstName: zOptionalText(80),
  lastName: zText(80, "Bitte den Nachnamen angeben."),
  position: zNullableText(120),
  email: zOptionalEmail,
  phone: zNullableText(40),
  mobile: zNullableText(40),
  responsibilities: zOptionalText(400),
  notes: zNullableText(2000),
  isPrimary: zBool,
};

const splitList = (text: string) => text.split(/[,;\n]/).map((part) => part.trim()).filter(Boolean);

export const createContactAction = formAction(z.object(contactSchema), async (data) => {
  const user = await manager(data.companyId);
  if (looksLikeSecret(data.notes)) throw new ActionError(NO_SECRETS_MESSAGE, { notes: "Keine Passwörter eintragen." });
  const contact = await createContact({ ...data, responsibilities: splitList(data.responsibilities) }, actor(user));
  return { message: `${contact.firstName} ${contact.lastName}`.trim() + " angelegt." };
});

export const updateContactAction = formAction(z.object({ ...contactSchema, contactId: zId }), async (data) => {
  const user = await manager(data.companyId);
  if (looksLikeSecret(data.notes)) throw new ActionError(NO_SECRETS_MESSAGE, { notes: "Keine Passwörter eintragen." });
  await updateContact({ ...data, responsibilities: splitList(data.responsibilities) }, actor(user));
  return { message: "Ansprechpartner gespeichert." };
});

export const archiveContactAction = formAction(z.object({ companyId: zId, contactId: zId }), async (data) => {
  const user = await manager(data.companyId);
  await archiveContact(data, actor(user));
  return { message: "Ansprechpartner archiviert. Sein Portalzugang ist beendet." };
});

export const restoreContactAction = formAction(z.object({ companyId: zId, contactId: zId }), async (data) => {
  const user = await manager(data.companyId);
  await restoreContact(data, actor(user));
  return { message: "Ansprechpartner wiederhergestellt." };
});

export const inviteContactAction = formAction(z.object({ companyId: zId, contactId: zId }), async (data) => {
  const user = await manager(data.companyId);
  const { invitation, testMode } = await inviteContact(data, actor(user));
  return { message: testMode ? `Einladung für ${invitation.email} liegt im Testpostfach – im Testbetrieb wird nichts versendet.` : `Einladung an ${invitation.email} wird versendet.` };
});

export const resendInvitationAction = formAction(z.object({ companyId: zId, invitationId: zId }), async (data) => {
  const user = await manager(data.companyId);
  const { invitation, testMode } = await resendInvitation(data, actor(user));
  return { message: `${testMode ? `Neue Einladung für ${invitation.email} liegt im Testpostfach.` : `Neue Einladung an ${invitation.email} wird versendet.`} Der frühere Link gilt nicht mehr.` };
});

export const revokeInvitationAction = formAction(z.object({ companyId: zId, invitationId: zId }), async (data) => {
  const user = await manager(data.companyId);
  await revokeInvitation(data, actor(user));
  return { message: "Einladung widerrufen." };
});

export const setPortalAccessAction = formAction(z.object({ companyId: zId, contactId: zId, active: zBool }), async (data) => {
  const user = await manager(data.companyId);
  await setPortalAccess(data, actor(user));
  return { message: data.active ? "Portalzugang wieder freigegeben." : "Portalzugang gesperrt. Laufende Sitzungen sind beendet." };
});

/**
 * „Portal als … ansehen“: setzt die Vorschau auf diesen Kontakt und öffnet das Portal.
 * Die Vorschau ist an den angemeldeten Benutzer gebunden, läuft nach zwei Stunden ab und
 * erlaubt im Portal keine Änderungen.
 */
export const previewPortalAction = formAction(z.object({ companyId: zId, contactId: zId }), async (data) => {
  const user = await actionUser("customers.view");
  await assertCompanyAccess(user, data.companyId);
  const contact = await db.contact.findFirst({ where: { id: data.contactId, companyId: data.companyId, archivedAt: null }, select: { id: true } });
  if (!contact) throw new ActionError("Der Ansprechpartner wurde nicht gefunden oder ist archiviert.");
  const store = await cookies();
  store.set(PREVIEW_COOKIE_NAME, encodePreview(contact.id, user.id), {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: 2 * 60 * 60,
    secure: (process.env.APP_URL ?? "").startsWith("https://"),
  });
  return { redirectTo: "/portal" };
});

// ── Befugnisse je Auftrag ──────────────────────────────────────────────────

export const setOrderContactAction = formAction(
  z.object({
    companyId: zId,
    orderId: zId,
    contactId: zId,
    roleLabel: zNullableText(80),
    portalAccess: zBool,
    canProvideMaterial: zBool,
    canApprove: zBool,
    canApproveBudget: zBool,
    receivesInvoices: zBool,
    seesReports: zBool,
  }),
  async (data) => {
    const user = await manager(data.companyId);
    await orderOfCompany(user, data.companyId, data.orderId);
    const { companyId: _companyId, orderId, contactId, ...rights } = data;
    if (!rights.portalAccess) {
      const others = await db.orderContact.count({ where: { orderId, contactId: { not: contactId }, portalAccess: true, contact: { archivedAt: null } } });
      if (others === 0) throw new ActionError("Mindestens ein Kontakt braucht in diesem Auftrag Zugang zum Portal – sonst kann niemand Material liefern oder freigeben.", { portalAccess: "Einziger Kontakt mit Portalzugang." });
    }
    await setOrderContact({ orderId, contactId, rights }, actor(user));
    return { message: "Befugnisse gespeichert." };
  },
);

export const removeOrderContactAction = formAction(z.object({ companyId: zId, orderId: zId, contactId: zId }), async (data) => {
  const user = await manager(data.companyId);
  await orderOfCompany(user, data.companyId, data.orderId);
  await removeOrderContact({ orderId: data.orderId, contactId: data.contactId }, actor(user));
  return { message: "Zuordnung zum Auftrag entfernt." };
});

// ── Marken, Standorte, Markenbibliothek ────────────────────────────────────

export const saveBrandAction = formAction(
  z.object({ companyId: zId, brandId: zOptionalId, name: zText(120, "Bitte den Namen der Marke angeben."), description: zNullableText(600), tonality: zNullableText(2000), isDefault: zBool }),
  async (data) => {
    const user = await manager(data.companyId);
    await saveBrand(data, actor(user));
    return { message: data.brandId ? "Marke gespeichert." : "Marke angelegt." };
  },
);

export const deleteBrandAction = formAction(z.object({ companyId: zId, brandId: zId }), async (data) => {
  const user = await manager(data.companyId);
  await deleteBrand(data, actor(user));
  return { message: "Marke entfernt." };
});

export const saveLocationAction = formAction(
  z.object({
    companyId: zId,
    locationId: zOptionalId,
    name: zText(120, "Bitte den Standort benennen."),
    street: zText(160, "Bitte die Straße angeben."),
    zip: zText(12, "Bitte die Postleitzahl angeben."),
    city: zText(120, "Bitte den Ort angeben."),
    country: zNullableText(80),
    phone: zNullableText(40),
    isMain: zBool,
  }),
  async (data) => {
    const user = await manager(data.companyId);
    await saveLocation(data, actor(user));
    return { message: data.locationId ? "Standort gespeichert." : "Standort angelegt." };
  },
);

export const deleteLocationAction = formAction(z.object({ companyId: zId, locationId: zId }), async (data) => {
  const user = await manager(data.companyId);
  await deleteLocation(data, actor(user));
  return { message: "Standort entfernt." };
});

export const saveBrandAssetAction = formAction(
  z.object({
    companyId: zId,
    assetId: zOptionalId,
    kind: z.enum(["LOGO", "COLOR", "FONT", "TONALITY", "CLAIM", "PHOTO", "VIDEO", "REFERENCE"]),
    title: zText(160, "Bitte den Eintrag benennen."),
    brandId: zOptionalId,
    value: zNullableText(2000),
    fileId: zOptionalId,
    usageScope: zNullableText(300),
    expiresAt: zOptionalDay,
    notes: zNullableText(2000),
  }),
  async (data, formData) => {
    const user = await manager(data.companyId);
    if (formData.get("__uploading")) throw new ActionError("Die Datei wird noch übertragen. Bitte warten Sie einen Moment und speichern Sie dann erneut.");
    await saveBrandAsset(data, actor(user));
    return { message: data.assetId ? "Eintrag gespeichert." : "In die Markenbibliothek aufgenommen." };
  },
);

export const deleteBrandAssetAction = formAction(z.object({ companyId: zId, assetId: zId }), async (data) => {
  const user = await manager(data.companyId);
  await deleteBrandAsset(data, actor(user));
  return { message: "Eintrag entfernt." };
});

// ── Rechnungsadressen ──────────────────────────────────────────────────────

export const saveBillingAddressAction = formAction(
  z.object({
    companyId: zId,
    addressId: zOptionalId,
    label: zNullableText(80),
    recipient: zText(200, "Bitte den Rechnungsempfänger angeben."),
    addressLine: zNullableText(200),
    street: zText(160, "Bitte die Straße angeben."),
    zip: zText(12, "Bitte die Postleitzahl angeben."),
    city: zText(120, "Bitte den Ort angeben."),
    country: zNullableText(80),
    countryCode: zNullableText(2),
    email: zOptionalEmail,
    vatId: zNullableText(40),
    leitwegId: zNullableText(60),
    isDefault: zBool,
  }),
  async (data) => {
    const user = await manager(data.companyId);
    await saveBillingAddress(data, actor(user));
    return { message: data.addressId ? "Rechnungsadresse gespeichert. Sie gilt für künftige Belege." : "Rechnungsadresse angelegt." };
  },
);

export const setDefaultBillingAddressAction = formAction(z.object({ companyId: zId, addressId: zId }), async (data) => {
  const user = await manager(data.companyId);
  await setDefaultBillingAddress(data, actor(user));
  return { message: "Als Standard festgelegt." };
});

export const deleteBillingAddressAction = formAction(z.object({ companyId: zId, addressId: zId }), async (data) => {
  const user = await manager(data.companyId);
  await deleteBillingAddress(data, actor(user));
  return { message: "Rechnungsadresse entfernt." };
});

// ── Zugänge ────────────────────────────────────────────────────────────────

const ACCESS_KINDS = ["GOOGLE_ADS", "META_BUSINESS", "GA4", "TAG_MANAGER", "SEARCH_CONSOLE", "DOMAIN", "HOSTING", "CMS", "OTHER"] as const;
const ACCESS_STATES = ["NOT_REQUESTED", "REQUESTED", "INVITED", "ACTIVE", "PROBLEM", "REVOKED"] as const;

/** Zugänge pflegt, wer Kunden bearbeiten oder Aufträge führen darf – für Zugänge eines Auftrags nur mit Zugriff auf diesen Auftrag. */
async function accessEditor(companyId: string, accessGrantId?: string) {
  const user = await actionUser("customers.manage", "orders.manage");
  await assertCompanyAccess(user, companyId);
  if (!accessGrantId) return { user, grant: null };
  const grant = await db.accessGrant.findFirst({ where: { id: accessGrantId, companyId } });
  if (!grant) throw new ActionError("Der Zugang wurde nicht gefunden.");
  if (grant.orderId) await assertOrderAccess(user, grant.orderId);
  return { user, grant };
}

async function contactOfCompany(companyId: string, contactId: string | undefined): Promise<string | null> {
  if (!contactId) return null;
  const contact = await db.contact.findFirst({ where: { id: contactId, companyId, archivedAt: null }, select: { id: true } });
  if (!contact) throw new ActionError("Dieser Ansprechpartner gehört nicht zu diesem Kunden.", { responsibleContactId: "Bitte einen Ansprechpartner des Kunden wählen." });
  return contact.id;
}

export const createAccessAction = formAction(
  z.object({
    companyId: zId,
    kind: z.enum(ACCESS_KINDS),
    label: zText(160, "Bitte den Zugang benennen."),
    orderId: zOptionalId,
    ownerLabel: zNullableText(160),
    responsibleContactId: zOptionalId,
    externalId: zNullableText(120),
    notes: zNullableText(2000),
  }),
  async (data) => {
    const { user } = await accessEditor(data.companyId);
    if (data.orderId) await orderOfCompany(user, data.companyId, data.orderId);
    await createAccess(data, actor(user));
    return { message: "Zugang erfasst." };
  },
);

export const updateAccessAction = formAction(
  z.object({
    companyId: zId,
    accessGrantId: zId,
    status: z.enum(ACCESS_STATES),
    ownerLabel: zNullableText(160),
    responsibleContactId: zOptionalId,
    externalId: zNullableText(120),
    notes: zNullableText(2000),
    checked: zBool,
  }),
  async (data) => {
    const { user } = await accessEditor(data.companyId, data.accessGrantId);
    if (looksLikeSecret(data.notes) || looksLikeSecret(data.externalId)) throw new ActionError(NO_SECRETS_MESSAGE, { notes: "Keine Passwörter eintragen." });
    const responsibleContactId = await contactOfCompany(data.companyId, data.responsibleContactId);
    await updateAccess(
      { accessGrantId: data.accessGrantId, status: data.status, ownerLabel: data.ownerLabel, responsibleContactId, externalId: data.externalId, notes: data.notes, checked: data.checked },
      { userId: user.id, label: user.name },
    );
    return { message: "Zugang gespeichert." };
  },
);

/** Hält fest, dass der Zugang heute geprüft wurde – ohne den Stand zu ändern. */
export const checkAccessAction = formAction(z.object({ companyId: zId, accessGrantId: zId }), async (data) => {
  const { user, grant } = await accessEditor(data.companyId, data.accessGrantId);
  await updateAccess({ accessGrantId: data.accessGrantId, status: grant!.status, checked: true }, { userId: user.id, label: user.name });
  return { message: "Als heute geprüft vermerkt." };
});

export const deleteAccessAction = formAction(z.object({ companyId: zId, accessGrantId: zId }), async (data) => {
  const { user } = await accessEditor(data.companyId, data.accessGrantId);
  await deleteAccess(data, actor(user));
  return { message: "Zugang entfernt." };
});

// ── Gemeinsame Angaben ─────────────────────────────────────────────────────

export const setFactAction = formAction(z.object({ companyId: zId, key: zText(120, "Bitte eine Angabe wählen."), value: zText(4000, "Bitte die Angabe ausfüllen.") }), async (data) => {
  const user = await manager(data.companyId);
  await setCompanyFact(data, actor(user));
  return { message: "Angabe gespeichert. Das nächste Briefing bietet sie zur Bestätigung an." };
});

export const confirmFactAction = formAction(z.object({ companyId: zId, factId: zId }), async (data) => {
  const user = await manager(data.companyId);
  await confirmCompanyFact(data, actor(user));
  return { message: "Angabe bestätigt." };
});

export const deleteFactAction = formAction(z.object({ companyId: zId, factId: zId }), async (data) => {
  const user = await manager(data.companyId);
  await deleteCompanyFact(data, actor(user));
  return { message: "Angabe entfernt. Das nächste Briefing fragt sie wieder ab." };
});
