import { beforeAll, describe, expect, it } from "vitest";
import { assertCompanyAccess, companyScope } from "@/lib/access";
import { auth } from "@/lib/auth";
import { hashToken } from "@/lib/crypto";
import { ActionError, ConflictError } from "@/lib/errors";
import { hasPermission, type RoleKey } from "@/lib/permissions";
import type { SessionUser } from "@/lib/session";
import {
  archiveCompany,
  archiveContact,
  createAccess,
  createCompany,
  createContact,
  deleteAccess,
  deleteBillingAddress,
  deleteBrand,
  deleteCompanyFact,
  confirmCompanyFact,
  findCompanyDuplicates,
  knownFacts,
  looksLikeSecret,
  nameMatch,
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
import {
  acceptInvitation,
  inviteContact,
  inviteUser,
  lookupInvitation,
  portalAccessOf,
  requestInvitationRenewal,
  resendInvitation,
  revokeInvitation,
  setPortalAccess,
} from "@/server/invitations";
import { setOrderContact } from "@/server/order-admin";
import type { BaseData } from "../prisma/seed/base";
import { createCustomer, SECOND_CUSTOMER, type Customer } from "../prisma/seed/scenario";
import { actor, db, freshBase, mainOrder, type MainOrder } from "./helpers";

// Kundenakte und Einladungen: dieselben Fachfunktionen, die die Oberfläche unter /kunden und
// /einladung aufruft.

let base: BaseData;
let main: MainOrder;
let second: Customer;

const PASSWORD = "Gartenzaun-Morgenrot-27";

function sessionUser(slot: keyof BaseData["users"], role: RoleKey): SessionUser {
  const u = base.users[slot];
  return { id: u.id, name: u.name, email: u.email, role, title: null, extraPermissions: [], deniedPermissions: [], twoFactorEnabled: false, contactId: null, companyId: null, uiPrefs: {} };
}

/** Führt aus und liefert die fachliche Ablehnung; alles andere ist ein Fehler im Test. */
async function rejected(run: () => Promise<unknown>): Promise<ActionError> {
  try {
    await run();
  } catch (error) {
    if (error instanceof ActionError) return error;
    throw error;
  }
  throw new Error("Erwartet war eine Ablehnung – die Funktion lief aber durch.");
}

async function contactAccess(contactId: string, now = new Date()) {
  const contact = await db.contact.findUniqueOrThrow({ where: { id: contactId }, include: { user: { select: { active: true, lastSeenAt: true } } } });
  const invitations = await db.invitation.findMany({ where: { contactId } });
  return portalAccessOf({ user: contact.user, invitations }, now);
}

const audits = (entityId: string, action: string) => db.auditLog.count({ where: { entityId, action } });

beforeAll(async () => {
  base = await freshBase();
  main = await mainOrder(base);
  second = await createCustomer({ ...SECOND_CUSTOMER, accountManagerId: base.users.owner.id });
});

describe("Dubletten", () => {
  it("erkennt gleiche und ähnliche Firmennamen, aber keine bloßen Branchenwörter", () => {
    expect(nameMatch("Lindgrün Garten- und Landschaftsbau", "Lindgrün Garten- und Landschaftsbau GmbH")).toBe("gleich");
    expect(nameMatch("Lindgrün Gartenbau", "Lindgrün Garten- und Landschaftsbau GmbH")).toBe("aehnlich");
    // Zusammengesetzte Wörter: „Rösterei“ steckt in „Kaffeerösterei“.
    expect(nameMatch("Rösterei Morgenrot", "Kaffeerösterei Morgenrot OHG")).toBe("aehnlich");
    expect(nameMatch("Hotel Seeblick", "Hotel Alpenhof")).toBeNull();
    expect(nameMatch("Praxis Dr. Albers", "Praxis Dr. Brandt")).toBeNull();
    expect(nameMatch("Zahnarztpraxis Albers", "Praxis Brandt")).toBeNull();
    expect(nameMatch("Bäckerei Müller", "Autohaus Müller")).toBeNull();
    expect(nameMatch("Gartenbau Schmitz", "Lindgrün Garten- und Landschaftsbau GmbH")).toBeNull();
    expect(nameMatch("GmbH", "Lindgrün GmbH")).toBeNull();
  });

  it("findet vorhandene Kunden über Name, Website, Kontaktadresse und Firmen-Domain", async () => {
    const byName = await findCompanyDuplicates({ name: "Lindgrün Gartenbau" });
    expect(byName.map((d) => [d.id, d.reasons])).toEqual([[main.customer.company.id, ["ähnlicher Name"]]]);

    const byWebsite = await findCompanyDuplicates({ name: "Ganz anders", website: "www.lindgruen-gartenbau.example/kontakt" });
    expect(byWebsite.map((d) => d.id)).toEqual([main.customer.company.id]);
    expect(byWebsite[0].reasons[0]).toBe("gleiche Website (lindgruen-gartenbau.example)");

    const byContact = await findCompanyDuplicates({ email: "M.Hofstetter@Lindgruen-Gartenbau.example" });
    expect(byContact[0].reasons).toContain("Kontakt mit derselben E-Mail-Adresse");

    const byDomain = await findCompanyDuplicates({ email: "neu@roesterei-morgenrot.example" });
    expect(byDomain.map((d) => d.id)).toEqual([second.company.id]);

    // Sammelanbieter sagen nichts über die Firma, und die eigene Akte ist keine Dublette.
    expect(await findCompanyDuplicates({ name: "Ganz anders", email: "jemand@gmail.com" })).toEqual([]);
    expect(await findCompanyDuplicates({ name: "Lindgrün Gartenbau", excludeCompanyId: main.customer.company.id })).toEqual([]);
    expect(await findCompanyDuplicates({ name: "  " })).toEqual([]);
  });
});

describe("Kunde anlegen und Stammdaten", () => {
  let companyId: string;

  it("legt einen ähnlichen Kunden nur nach bewusster Bestätigung an", async () => {
    const before = await db.company.count();
    const error = await rejected(() => createCompany({ name: "Lindgrün Gartenbau" }, actor(base.users.lead)));
    expect(error.message).toContain("Lindgrün Garten- und Landschaftsbau GmbH");
    expect(error.message).toContain(main.customer.company.number);
    expect(await db.company.count()).toBe(before);

    const created = await createCompany({ name: "Lindgrün Gartenbau", acceptDuplicates: true }, actor(base.users.lead));
    expect(created.status).toBe("PROSPECT");
    // Ohne Anschrift entstehen weder Standort noch Rechnungsadresse.
    expect(await db.location.count({ where: { companyId: created.id } })).toBe(0);
    expect(await db.billingAddress.count({ where: { companyId: created.id } })).toBe(0);
    await archiveCompany(created.id, actor(base.users.lead));
  });

  it("verlangt eine vollständige Anschrift oder gar keine", async () => {
    const before = await db.company.count();
    const error = await rejected(() => createCompany({ name: "Tischlerei Hobelwerk GmbH", street: "Werkstattweg 3" }, actor(base.users.lead)));
    expect(error.fieldErrors).toEqual({ zip: "Postleitzahl fehlt.", city: "Ort fehlt." });
    expect(await db.company.count()).toBe(before);
  });

  it("legt Kunde, Kundennummer, Hauptsitz, Rechnungsadresse und ersten Ansprechpartner zusammen an", async () => {
    const error = await rejected(() => createCompany({ name: "Tischlerei Hobelwerk GmbH", accountManagerId: main.customer.contacts.owner.userId }, actor(base.users.lead)));
    expect(error.fieldErrors).toHaveProperty("accountManagerId");

    const company = await createCompany(
      {
        name: "Tischlerei Hobelwerk GmbH",
        legalName: "Hobelwerk Tischlerei GmbH",
        website: "https://hobelwerk.example",
        accountManagerId: base.users.lead.id,
        street: "Werkstattweg 3",
        zip: "50823",
        city: "Köln",
        contact: { salutation: "Herr", firstName: "Arne", lastName: "Petersen", email: "  Arne@Hobelwerk.example ", position: "Inhaber" },
      },
      actor(base.users.lead),
    );
    companyId = company.id;
    expect(company.number).toMatch(/^K-\d{5}$/);
    expect(company.status).toBe("PROSPECT");
    const [locations, addresses, contacts] = await Promise.all([
      db.location.findMany({ where: { companyId } }),
      db.billingAddress.findMany({ where: { companyId } }),
      db.contact.findMany({ where: { companyId } }),
    ]);
    expect(locations.map((l) => [l.name, l.city, l.isMain])).toEqual([["Hauptsitz", "Köln", true]]);
    expect(addresses.map((a) => [a.recipient, a.zip, a.isDefault])).toEqual([["Hobelwerk Tischlerei GmbH", "50823", true]]);
    expect(contacts.map((c) => [c.lastName, c.email, c.isPrimary])).toEqual([["Petersen", "arne@hobelwerk.example", true]]);
    expect(await audits(companyId, "company.created")).toBe(1);
    expect(await db.activity.count({ where: { companyId, title: "Kunde angelegt" } })).toBe(1);
  });

  it("vereinheitlicht die USt-IdNr. und schreibt nur echte Änderungen ins Protokoll", async () => {
    const error = await rejected(() => updateCompany({ companyId, patch: { vatId: "123" } }, actor(base.users.lead)));
    expect(error.fieldErrors).toHaveProperty("vatId");

    const updated = await updateCompany({ companyId, patch: { vatId: "de 123 456 789", paymentTermDays: 21 } }, actor(base.users.lead));
    expect(updated.vatId).toBe("DE123456789");
    expect(updated.paymentTermDays).toBe(21);
    expect(await audits(companyId, "company.updated")).toBe(1);

    await updateCompany({ companyId, patch: { vatId: "DE123456789", paymentTermDays: 21 } }, actor(base.users.lead));
    expect(await audits(companyId, "company.updated")).toBe(1);
  });

  it("überschreibt keinen Stand, den inzwischen jemand anderes gespeichert hat", async () => {
    const opened = await db.company.findUniqueOrThrow({ where: { id: companyId } });
    await updateCompany({ companyId, patch: { industry: "Tischlerei" }, expectedUpdatedAt: opened.updatedAt.getTime() }, actor(base.users.owner));
    await expect(updateCompany({ companyId, patch: { industry: "Möbelbau" }, expectedUpdatedAt: opened.updatedAt.getTime() }, actor(base.users.lead))).rejects.toBeInstanceOf(ConflictError);
    expect((await db.company.findUniqueOrThrow({ where: { id: companyId } })).industry).toBe("Tischlerei");
  });

  it("archiviert nur Kunden ohne laufende Aufträge und stellt sie wieder her", async () => {
    const order = await db.order.findUniqueOrThrow({ where: { id: main.orderId } });
    const blocked = await rejected(() => archiveCompany(main.customer.company.id, actor(base.users.lead)));
    expect(blocked.message).toContain(order.number);
    const status = await rejected(() => updateCompany({ companyId: main.customer.company.id, patch: { status: "FORMER" } }, actor(base.users.lead)));
    expect(status.fieldErrors).toHaveProperty("status");

    const archived = await archiveCompany(companyId, actor(base.users.lead));
    expect(archived.status).toBe("ARCHIVED");
    expect(archived.archivedAt).toBeInstanceOf(Date);
    await archiveCompany(companyId, actor(base.users.lead));
    expect(await audits(companyId, "company.archived")).toBe(1);
    const locked = await rejected(() => updateCompany({ companyId, patch: { industry: "Möbelbau" } }, actor(base.users.lead)));
    expect(locked.message).toContain("archiviert");

    const restored = await restoreCompany(companyId, actor(base.users.lead));
    expect([restored.status, restored.archivedAt]).toEqual(["PROSPECT", null]);
  });
});

describe("Ansprechpartner", () => {
  it("führt genau einen Hauptansprechpartner und bereinigt die Eingabe", async () => {
    const companyId = second.company.id;
    const missing = await rejected(() => createContact({ companyId, firstName: " ", lastName: "" }, actor(base.users.lead)));
    expect(missing.fieldErrors).toEqual({ lastName: "Name fehlt." });

    const contact = await createContact(
      { companyId, salutation: "Frau", firstName: "Mira", lastName: "Castellanos", email: " Mira@Roesterei-Morgenrot.example", responsibilities: ["Material", " Material ", "", "Inhalte"], isPrimary: true },
      actor(base.users.lead),
    );
    expect(contact.email).toBe("mira@roesterei-morgenrot.example");
    expect(contact.responsibilities).toEqual(["Material", "Inhalte"]);
    const primaries = await db.contact.findMany({ where: { companyId, isPrimary: true } });
    expect(primaries.map((c) => c.id)).toEqual([contact.id]);

    // Eine Kontakt-ID einer anderen Firma ist kein Zugriffsnachweis.
    const foreign = await rejected(() => updateContact({ companyId: main.customer.company.id, contactId: contact.id, firstName: "Mira", lastName: "Castellanos" }, actor(base.users.lead)));
    expect(foreign.message).toBe("Der Ansprechpartner wurde nicht gefunden.");
  });

  it("ändert die Anmeldeadresse eines Kontakts mit Portalzugang nicht nebenbei", async () => {
    const owner = main.customer.contacts.owner;
    const error = await rejected(() => updateContact({ companyId: main.customer.company.id, contactId: owner.id, firstName: "Marlene", lastName: "Hofstetter", email: "neu@lindgruen-gartenbau.example" }, actor(base.users.lead)));
    expect(error.fieldErrors).toHaveProperty("email");

    await updateContact({ companyId: main.customer.company.id, contactId: owner.id, salutation: "Frau", firstName: "Marlene", lastName: "Hofstetter-Lang", email: owner.email, position: "Geschäftsführerin", responsibilities: ["Geschäftsführung", "Freigaben", "Budget"] }, actor(base.users.lead));
    // Der Name im Portal folgt dem Namen des Kontakts.
    expect((await db.user.findUniqueOrThrow({ where: { id: owner.userId! } })).name).toBe("Marlene Hofstetter-Lang");
    await updateContact({ companyId: main.customer.company.id, contactId: owner.id, salutation: "Frau", firstName: "Marlene", lastName: "Hofstetter", email: owner.email, position: "Geschäftsführerin", responsibilities: ["Geschäftsführung", "Freigaben", "Budget"] }, actor(base.users.lead));
  });

  it("archiviert keinen Kontakt, der als einziger im laufenden Auftrag handeln kann", async () => {
    const { owner, marketing, accounting } = main.customer.contacts;
    const companyId = main.customer.company.id;
    const rightsOff = { portalAccess: false, canProvideMaterial: false, canApprove: false, canApproveBudget: false, receivesInvoices: false, seesReports: false };
    await setOrderContact({ orderId: main.orderId, contactId: marketing.id, rights: rightsOff }, actor(base.users.lead));
    await setOrderContact({ orderId: main.orderId, contactId: accounting.id, rights: { ...rightsOff, receivesInvoices: true } }, actor(base.users.lead));

    const error = await rejected(() => archiveContact({ companyId, contactId: owner.id }, actor(base.users.lead)));
    expect(error.message).toContain("einzige Kontakt mit Portalzugang");
    expect((await db.contact.findUniqueOrThrow({ where: { id: owner.id } })).archivedAt).toBeNull();

    // Archivieren beendet den Zugang sofort: Sitzungen enden, die Portalsicht entfällt.
    await db.session.create({ data: { userId: marketing.userId!, token: `sitzung-${marketing.id}`, expiresAt: new Date(Date.now() + 3_600_000) } });
    const archived = await archiveContact({ companyId, contactId: marketing.id }, actor(base.users.lead));
    expect(archived.archivedAt).toBeInstanceOf(Date);
    expect(await db.session.count({ where: { userId: marketing.userId! } })).toBe(0);
    await archiveContact({ companyId, contactId: marketing.id }, actor(base.users.lead));
    expect(await audits(marketing.id, "contact.archived")).toBe(1);
    const invite = await rejected(() => inviteContact({ companyId, contactId: marketing.id }, actor(base.users.lead)));
    expect(invite.message).toContain("archiviert");

    const restored = await restoreContact({ companyId, contactId: marketing.id }, actor(base.users.lead));
    expect(restored.archivedAt).toBeNull();
  });
});

describe("Einladung ins Kundenportal", () => {
  let token: string;
  let invitationId: string;
  const henrik = () => second.contacts.shop;

  it("speichert nur den Hash des Kennzeichens; der Link steht allein in der E-Mail", async () => {
    const lead = actor(base.users.lead);
    expect((await rejected(() => inviteContact({ companyId: second.company.id, contactId: henrik().id }, { userId: null, label: "Regel" }))).message).toContain("angemeldete Person");
    expect((await rejected(() => inviteContact({ companyId: main.customer.company.id, contactId: henrik().id }, lead))).message).toBe("Der Ansprechpartner wurde nicht gefunden.");
    expect((await rejected(() => inviteContact({ companyId: main.customer.company.id, contactId: main.customer.contacts.owner.id }, lead))).message).toContain("hat bereits einen Zugang");

    const before = Date.now();
    const result = await inviteContact({ companyId: second.company.id, contactId: henrik().id }, lead);
    token = result.token;
    invitationId = result.invitation.id;
    expect(result.testMode).toBe(true);
    expect(result.invitation.tokenHash).toBe(hashToken(token));
    expect(result.invitation.tokenHash).not.toContain(token);
    expect(result.invitation.role).toBe("CLIENT");
    expect(result.invitation.invitedById).toBe(base.users.lead.id);
    // Frist aus den Sicherheitseinstellungen: sieben Tage.
    const days = (result.invitation.expiresAt.getTime() - before) / 86_400_000;
    expect(days).toBeGreaterThan(6.99);
    expect(days).toBeLessThan(7.01);

    const mails = await db.outboxMessage.findMany({ where: { relatedType: "Invitation", relatedId: invitationId } });
    expect(mails).toHaveLength(1);
    expect(mails[0].toEmail).toBe("henrik@roesterei-morgenrot.example");
    expect([mails[0].mode, mails[0].status]).toEqual(["TEST", "TEST_CAPTURED"]);
    expect(mails[0].bodyText).toContain(`http://localhost:3000/einladung/${token}`);
    expect(mails[0].bodyText).toContain("Guten Tag Herr Dahlmann,");
    expect(mails[0].bodyText).not.toMatch(/\{[a-z_]+\}/);

    // Weder Protokoll noch Verlauf kennen das Kennzeichen.
    const log = await db.auditLog.findMany({ where: { entityId: invitationId } });
    expect(log.map((l) => l.action)).toEqual(["invitation.sent"]);
    expect(JSON.stringify(log)).not.toContain(token);
    expect(JSON.stringify(await db.activity.findMany({ where: { companyId: second.company.id } }))).not.toContain(token);

    expect((await contactAccess(henrik().id)).state).toBe("INVITED");
    expect(await db.user.count({ where: { contactId: henrik().id } })).toBe(0);
  });

  it("erklärt den Stand eines Links, ohne etwas über fremde Links zu verraten", async () => {
    expect(await lookupInvitation("kurz")).toEqual({ state: "INVALID" });
    expect(await lookupInvitation("x".repeat(43))).toEqual({ state: "INVALID" });
    const found = await lookupInvitation(token);
    expect(found).toMatchObject({ state: "PENDING", email: "henrik@roesterei-morgenrot.example", name: "Henrik Dahlmann", role: "CLIENT", companyName: "Kaffeerösterei Morgenrot OHG", replaced: false, accountActive: false, renewalRequested: false });
  });

  it("lässt nach erneutem Senden nur den neuesten Link gelten", async () => {
    const again = await resendInvitation({ invitationId, companyId: second.company.id }, actor(base.users.lead));
    expect(again.token).not.toBe(token);
    expect(await lookupInvitation(token)).toMatchObject({ state: "REVOKED", replaced: true });
    expect((await rejected(() => acceptInvitation({ token, password: PASSWORD }))).message).toContain("zurückgezogen");
    expect(await db.invitation.count({ where: { contactId: henrik().id, acceptedAt: null, revokedAt: null } })).toBe(1);

    const wrongCompany = await rejected(() => resendInvitation({ invitationId: again.invitation.id, companyId: main.customer.company.id }, actor(base.users.lead)));
    expect(wrongCompany.message).toBe("Die Einladung gehört nicht zu diesem Kunden.");
    token = again.token;
    invitationId = again.invitation.id;
  });

  it("nimmt eine abgelaufene Einladung nicht an und meldet die Bitte um eine neue genau einmal", async () => {
    const invitation = await db.invitation.findUniqueOrThrow({ where: { id: invitationId } });
    const later = new Date(invitation.expiresAt.getTime() + 60_000);
    expect(await lookupInvitation(token, later)).toMatchObject({ state: "EXPIRED", replaced: false, renewalRequested: false });
    expect((await contactAccess(henrik().id, later)).state).toBe("EXPIRED");
    expect((await rejected(() => acceptInvitation({ token, password: PASSWORD }, later))).message).toContain("abgelaufen");
    expect(await db.user.count({ where: { contactId: henrik().id } })).toBe(0);

    // Solange der Link gilt, gibt es nichts zu erneuern.
    expect((await rejected(() => requestInvitationRenewal(token))).message).toContain("gilt noch");

    const [first, parallel] = await Promise.all([requestInvitationRenewal(token, later), requestInvitationRenewal(token, later)]);
    expect([first.requested, parallel.requested].sort()).toEqual([false, true]);
    expect(await requestInvitationRenewal(token, later)).toEqual({ requested: false });

    // Wer eingeladen hat (Projektleitung) und wer den Kunden betreut (Inhaberin), erfährt es je einmal.
    const notes = await db.notification.findMany({ where: { groupKey: `einladung-erneuern:${invitationId}` } });
    expect(notes.map((n) => n.userId).sort()).toEqual([base.users.lead.id, base.users.owner.id].sort());
    expect(notes.every((n) => n.count === 1 && n.title === "Henrik Dahlmann bittet um eine neue Einladung")).toBe(true);
    expect(notes[0].link).toBe(`/kunden/${second.company.id}/kontakte#kontakt-${henrik().id}`);
    expect(await audits(invitationId, "invitation.renewal_requested")).toBe(1);
    expect(await lookupInvitation(token, later)).toMatchObject({ state: "EXPIRED", renewalRequested: true });
    // Die Bitte allein erzeugt keinen neuen Link.
    expect(await db.invitation.count({ where: { contactId: henrik().id } })).toBe(2);
  });

  it("lässt die eingeladene Person ihr Passwort selbst setzen – genau einmal", async () => {
    const short = await rejected(() => acceptInvitation({ token, password: "zu kurz" }));
    expect(short.fieldErrors).toHaveProperty("password");
    expect((await rejected(() => acceptInvitation({ token: "y".repeat(43), password: PASSWORD }))).message).toContain("nicht gültig");

    // Zwei gleichzeitige Annahmen: nur eine gewinnt, es entsteht ein Konto.
    const results = await Promise.allSettled([acceptInvitation({ token, password: PASSWORD }), acceptInvitation({ token, password: PASSWORD })]);
    const won = results.filter((r) => r.status === "fulfilled");
    const lost = results.filter((r) => r.status === "rejected");
    expect([won.length, lost.length]).toEqual([1, 1]);
    expect((lost[0] as PromiseRejectedResult).reason).toBeInstanceOf(ActionError);
    const account = (won[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof acceptInvitation>>>).value;
    expect(account).toMatchObject({ email: "henrik@roesterei-morgenrot.example", role: "CLIENT", name: "Henrik Dahlmann" });

    const users = await db.user.findMany({ where: { contactId: henrik().id }, include: { accounts: true } });
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({ id: account.userId, role: "CLIENT", active: true, emailVerified: true });
    // Gespeichert ist ein Hash, mit dem die Anmeldung das Passwort prüft – nie das Passwort selbst.
    const stored = users[0].accounts[0].password!;
    expect(stored).not.toContain(PASSWORD);
    const ctx = await auth.$context;
    expect(await ctx.password.verify({ hash: stored, password: PASSWORD })).toBe(true);
    expect(await ctx.password.verify({ hash: stored, password: `${PASSWORD}x` })).toBe(false);

    expect((await rejected(() => acceptInvitation({ token, password: PASSWORD }))).message).toContain("bereits verwendet");
    expect(await lookupInvitation(token)).toMatchObject({ state: "ACCEPTED", accountActive: true });
    expect((await contactAccess(henrik().id)).state).toBe("ACTIVE");
    expect((await rejected(() => revokeInvitation({ invitationId, companyId: second.company.id }, actor(base.users.lead)))).message).toContain("bereits angenommen");

    // Die einladende Person erfährt es im Eingang; Protokoll und Verlauf nennen den Kontakt als Handelnden.
    const note = await db.notification.findFirst({ where: { userId: base.users.lead.id, title: "Henrik Dahlmann hat den Zugang zum Kundenportal eingerichtet" } });
    expect(note?.link).toBe(`/kunden/${second.company.id}/kontakte#kontakt-${henrik().id}`);
    const accepted = await db.auditLog.findFirstOrThrow({ where: { entityId: invitationId, action: "invitation.accepted" } });
    expect([accepted.actorContactId, accepted.actorUserId]).toEqual([henrik().id, null]);
    expect(JSON.stringify(await db.auditLog.findMany({ where: { companyId: second.company.id } }))).not.toContain(PASSWORD);
  });

  it("sperrt den Zugang sofort und öffnet ihn nur über eine neue Einladung mit neuem Passwort", async () => {
    const lead = actor(base.users.lead);
    const user = await db.user.findFirstOrThrow({ where: { contactId: henrik().id } });
    await db.session.create({ data: { userId: user.id, token: `sitzung-${user.id}`, expiresAt: new Date(Date.now() + 3_600_000) } });

    await setPortalAccess({ companyId: second.company.id, contactId: henrik().id, active: false }, lead);
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).active).toBe(false);
    expect(await db.session.count({ where: { userId: user.id } })).toBe(0);
    expect((await contactAccess(henrik().id)).state).toBe("LOCKED");
    await setPortalAccess({ companyId: second.company.id, contactId: henrik().id, active: false }, lead);
    expect(await audits(henrik().id, "portal_access.locked")).toBe(1);

    // Neue Adresse nach der Sperre: Freigeben würde die alte Anmeldung wieder öffnen – also neu einladen.
    await updateContact({ companyId: second.company.id, contactId: henrik().id, salutation: "Herr", firstName: "Henrik", lastName: "Dahlmann", email: "h.dahlmann@roesterei-morgenrot.example", position: "Onlineshop", responsibilities: ["Material"] }, lead);
    expect((await rejected(() => setPortalAccess({ companyId: second.company.id, contactId: henrik().id, active: true }, lead))).message).toContain("neu ein");

    const invited = await inviteContact({ companyId: second.company.id, contactId: henrik().id }, lead);
    expect((await contactAccess(henrik().id)).state).toBe("INVITED");
    const account = await acceptInvitation({ token: invited.token, password: "Neues-Passwort-fuer-Henrik" });
    // Dasselbe Konto, neue Anmeldung – Freigaben und Nachrichten des Kontakts bleiben zugeordnet.
    expect(account.userId).toBe(user.id);
    const reopened = await db.user.findUniqueOrThrow({ where: { id: user.id }, include: { accounts: true } });
    expect([reopened.active, reopened.email]).toEqual([true, "h.dahlmann@roesterei-morgenrot.example"]);
    expect(reopened.accounts).toHaveLength(1);
    const ctx = await auth.$context;
    expect(await ctx.password.verify({ hash: reopened.accounts[0].password!, password: PASSWORD })).toBe(false);
    expect(await ctx.password.verify({ hash: reopened.accounts[0].password!, password: "Neues-Passwort-fuer-Henrik" })).toBe(true);

    const mira = await db.contact.findFirstOrThrow({ where: { companyId: second.company.id, lastName: "Castellanos" } });
    const none = await rejected(() => setPortalAccess({ companyId: second.company.id, contactId: mira.id, active: false }, lead));
    expect(none.message).toContain("noch keinen Zugang");
  });

  it("zieht eine offene Einladung zurück und verlangt eine eigene Adresse je Person", async () => {
    const lead = actor(base.users.lead);
    const mira = await db.contact.findFirstOrThrow({ where: { companyId: second.company.id, lastName: "Castellanos" } });
    const invited = await inviteContact({ companyId: second.company.id, contactId: mira.id }, lead);
    expect((await rejected(() => revokeInvitation({ invitationId: invited.invitation.id, companyId: main.customer.company.id }, lead))).message).toBe("Die Einladung gehört nicht zu diesem Kunden.");
    await revokeInvitation({ invitationId: invited.invitation.id, companyId: second.company.id }, lead);
    await revokeInvitation({ invitationId: invited.invitation.id, companyId: second.company.id }, lead);
    expect(await audits(invited.invitation.id, "invitation.revoked")).toBe(1);
    expect(await lookupInvitation(invited.token)).toMatchObject({ state: "REVOKED", replaced: false, accountActive: false });
    expect((await rejected(() => acceptInvitation({ token: invited.token, password: PASSWORD }))).message).toContain("zurückgezogen");
    expect((await contactAccess(mira.id)).state).toBe("NONE");

    await updateContact({ companyId: second.company.id, contactId: mira.id, firstName: "Mira", lastName: "Castellanos", email: "selin@roesterei-morgenrot.example" }, lead);
    expect((await rejected(() => inviteContact({ companyId: second.company.id, contactId: mira.id }, lead))).message).toContain("bereits ein anderes Konto");
    await updateContact({ companyId: second.company.id, contactId: mira.id, firstName: "Mira", lastName: "Castellanos", email: null }, lead);
    expect((await rejected(() => inviteContact({ companyId: second.company.id, contactId: mira.id }, lead))).message).toContain("keine E-Mail-Adresse");
  });
});

describe("Einladung in die Agentursoftware", () => {
  it("macht eine freie Mitarbeiterin mit der Annahme zum Mitglied genau ihres Auftrags", async () => {
    const owner = actor(base.users.owner);
    expect((await rejected(() => inviteUser({ email: "x@shield-digital.example", name: "X", role: "CLIENT" }, owner))).message).toContain("Kundenakte");
    expect((await rejected(() => inviteUser({ email: base.users.staff.email.toUpperCase(), name: "Lea", role: "STAFF" }, owner))).fieldErrors).toHaveProperty("email");

    const invited = await inviteUser({ email: " Nora.Feld@Freie-Texte.example ", name: "Nora Feld", role: "FREELANCER", orderId: main.orderId }, owner);
    expect(await lookupInvitation(invited.token)).toMatchObject({ state: "PENDING", role: "FREELANCER", companyName: null, email: "nora.feld@freie-texte.example" });
    const mail = await db.outboxMessage.findFirstOrThrow({ where: { relatedId: invited.invitation.id } });
    expect(mail.bodyText).toContain(`/einladung/${invited.token}`);
    expect(mail.bodyText).toContain("Freelancer");

    const account = await acceptInvitation({ token: invited.token, password: PASSWORD });
    expect(account.role).toBe("FREELANCER");
    const members = await db.orderMember.findMany({ where: { userId: account.userId } });
    expect(members.map((m) => m.orderId)).toEqual([main.orderId]);

    // Sichtbar ist genau die Firma dieses Auftrags – und keine Finanzzahl.
    const nora: SessionUser = { ...sessionUser("freelancer", "FREELANCER"), id: account.userId, name: account.name, email: account.email };
    const visible = await db.company.findMany({ where: companyScope(nora), select: { id: true } });
    expect(visible.map((c) => c.id)).toEqual([main.customer.company.id]);
    await assertCompanyAccess(nora, main.customer.company.id);
    expect((await rejected(() => assertCompanyAccess(nora, second.company.id))).message).toContain("nicht freigeschaltet");
    for (const permission of ["customers.view", "customers.manage", "finance.view", "finance.margins", "sales.view"] as const) expect(hasPermission(nora, permission)).toBe(false);
  });

  it("gibt Mitarbeit und Buchhaltung die Akte zum Lesen, nicht zum Ändern", async () => {
    const staff = sessionUser("staff", "STAFF");
    const accounting = sessionUser("accounting", "ACCOUNTING");
    const lead = sessionUser("lead", "PROJECT_LEAD");
    await assertCompanyAccess(staff, second.company.id);
    expect([hasPermission(staff, "customers.view"), hasPermission(staff, "customers.manage"), hasPermission(staff, "finance.view")]).toEqual([true, false, false]);
    expect([hasPermission(accounting, "customers.view"), hasPermission(accounting, "customers.manage"), hasPermission(accounting, "finance.view")]).toEqual([true, false, true]);
    expect([hasPermission(lead, "customers.view"), hasPermission(lead, "customers.manage")]).toEqual([true, true]);
    // Ohne Mitgliedschaft sieht ein Freelancer keinen einzigen Kunden.
    expect(await db.company.count({ where: companyScope(sessionUser("freelancer", "FREELANCER")) })).toBe(0);
  });
});

describe("Rechnungsadressen", () => {
  it("führt genau eine Standardadresse und prüft Leitweg-ID und Länderkürzel", async () => {
    const lead = actor(base.users.lead);
    const companyId = second.company.id;
    const address = { recipient: "Stadt Münster – Amt für Wirtschaft", street: "Klemensstraße 10", zip: "48143", city: "Münster" };
    expect((await rejected(() => saveBillingAddress({ companyId, ...address, leitwegId: "05515" }, lead))).fieldErrors).toHaveProperty("leitwegId");
    expect((await rejected(() => saveBillingAddress({ companyId, ...address, countryCode: "DEU" }, lead))).fieldErrors).toHaveProperty("countryCode");
    expect((await rejected(() => saveBillingAddress({ companyId, ...address, city: " " }, lead))).message).toContain("Empfänger, Straße, Postleitzahl und Ort");

    const publicBody = await saveBillingAddress({ companyId, label: "Öffentlicher Auftraggeber", ...address, leitwegId: "05515000-ABC1234-27", vatId: "de 811 569 869", isDefault: true }, lead);
    expect([publicBody.leitwegId, publicBody.vatId, publicBody.countryCode]).toEqual(["05515000-ABC1234-27", "DE811569869", "DE"]);
    const defaults = async () => (await db.billingAddress.findMany({ where: { companyId, isDefault: true } })).map((a) => a.id);
    expect(await defaults()).toEqual([publicBody.id]);

    await setDefaultBillingAddress({ companyId, addressId: second.billingAddressId }, lead);
    expect(await defaults()).toEqual([second.billingAddressId]);
    expect((await rejected(() => setDefaultBillingAddress({ companyId: main.customer.company.id, addressId: publicBody.id }, lead))).message).toBe("Die Rechnungsadresse wurde nicht gefunden.");

    // Entfällt die Standardadresse, rückt die verbleibende nach.
    await deleteBillingAddress({ companyId, addressId: second.billingAddressId }, lead);
    expect(await defaults()).toEqual([publicBody.id]);

    // Die Adresse eines laufenden Auftrags bleibt.
    const order = await db.order.findUniqueOrThrow({ where: { id: main.orderId } });
    expect(order.billingAddressId).toBe(main.customer.billingAddressId);
    expect((await rejected(() => deleteBillingAddress({ companyId: main.customer.company.id, addressId: main.customer.billingAddressId }, lead))).message).toContain(order.number);
  });
});

describe("Marken, Standorte und Markenbibliothek", () => {
  it("hält Markennamen eindeutig und entfernt keine verwendete Marke", async () => {
    const lead = actor(base.users.lead);
    const companyId = main.customer.company.id;
    const existing = await db.brand.findUniqueOrThrow({ where: { id: main.customer.brandId } });
    expect((await rejected(() => saveBrand({ companyId, name: existing.name.toUpperCase() }, lead))).fieldErrors).toHaveProperty("name");
    expect((await rejected(() => deleteBrand({ companyId, brandId: existing.id }, lead))).message).toContain("verwendet");

    const sub = await saveBrand({ companyId, name: "Lindgrün Poolbau", tonality: "Hochwertig", isDefault: true }, lead);
    expect((await db.brand.findMany({ where: { companyId, isDefault: true } })).map((b) => b.id)).toEqual([sub.id]);
    await deleteBrand({ companyId, brandId: sub.id }, lead);
    expect((await db.brand.findMany({ where: { companyId, isDefault: true } })).map((b) => b.id)).toEqual([existing.id]);

    const branch = await saveLocation({ companyId, name: "Filiale Siegburg", street: "Kaiserstraße 80", zip: "53721", city: "Siegburg", isMain: true }, lead);
    expect((await db.location.findMany({ where: { companyId, isMain: true } })).map((l) => l.id)).toEqual([branch.id]);
  });

  it("nimmt Farben, Aussagen und Dateien nur vollständig und nur vom eigenen Kunden auf", async () => {
    const lead = actor(base.users.lead);
    const companyId = main.customer.company.id;
    expect((await rejected(() => saveBrandAsset({ companyId, kind: "COLOR", title: "Blattgrün", value: "grün" }, lead))).fieldErrors).toHaveProperty("value");
    const color = await saveBrandAsset({ companyId, kind: "COLOR", title: "Blattgrün", value: "1f6b3a", brandId: main.customer.brandId }, lead);
    expect(color.value).toBe("#1F6B3A");
    expect((await saveBrandAsset({ companyId, assetId: color.id, kind: "COLOR", title: "Blattgrün", value: "#abc" }, lead)).value).toBe("#AABBCC");

    expect((await rejected(() => saveBrandAsset({ companyId, kind: "CLAIM", title: "Leitsatz" }, lead))).fieldErrors).toHaveProperty("value");
    expect((await rejected(() => saveBrandAsset({ companyId, kind: "LOGO", title: "Logo" }, lead))).fieldErrors).toHaveProperty("fileId");
    expect((await rejected(() => saveBrandAsset({ companyId, kind: "CLAIM", title: "Leitsatz", value: "Gärten, die bleiben.", brandId: second.brandId }, lead))).fieldErrors).toHaveProperty("brandId");

    // Eine Datei eines anderen Kunden lässt sich nicht einhängen – die ID allein genügt nicht.
    const foreign = await db.fileAsset.create({ data: { storageKey: "test/fremdes-logo.svg", originalName: "logo.svg", mimeType: "image/svg+xml", sizeBytes: 120, sha256: "0".repeat(64), companyId: second.company.id } });
    expect((await rejected(() => saveBrandAsset({ companyId, kind: "LOGO", title: "Logo", fileId: foreign.id }, lead))).message).toContain("gehört nicht zu diesem Kunden");
    const own = await db.fileAsset.create({ data: { storageKey: "test/eigenes-foto.jpg", originalName: "team.jpg", mimeType: "image/jpeg", sizeBytes: 2400, sha256: "1".repeat(64), companyId } });
    const expires = new Date(Date.UTC(2027, 5, 30));
    const photo = await saveBrandAsset({ companyId, kind: "PHOTO", title: "Teamfoto 2026", fileId: own.id, usageScope: "Website und Anzeigen, nicht für Print", expiresAt: expires }, lead);
    expect([photo.fileId, photo.usageScope, photo.expiresAt?.toISOString()]).toEqual([own.id, "Website und Anzeigen, nicht für Print", expires.toISOString()]);
    expect((await rejected(() => deleteBrand({ companyId: second.company.id, brandId: main.customer.brandId }, lead))).message).toBe("Die Marke wurde nicht gefunden.");
  });
});

describe("Zugänge", () => {
  it("erkennt eingetragene Zugangsdaten, nicht aber die Rede über Zugänge", () => {
    for (const text of ["Passwort: Sommer2026!", "Das Kennwort lautet Rosenbeet", "pw=abc123", "Login: admin / geheim", "Zugangsdaten: siehe unten"]) expect(looksLikeSecret(text), text).toBe(true);
    for (const text of ["Einladung an projektleitung@shield-digital.example angefragt", "Login läuft über die Einladung des Kunden", "Passwort wird nie geteilt", "", null]) expect(looksLikeSecret(text), String(text)).toBe(false);
  });

  it("führt Zugänge als Zuständigkeit und Stand – nie als Passwort", async () => {
    const lead = actor(base.users.lead);
    const companyId = main.customer.company.id;
    const before = await db.accessGrant.count({ where: { companyId } });
    const secret = await rejected(() => createAccess({ companyId, kind: "HOSTING", label: "Hosting", notes: "Passwort: Sommer2026!" }, lead));
    expect(secret.message).toBe(NO_SECRETS_MESSAGE);
    expect(await db.accessGrant.count({ where: { companyId } })).toBe(before);
    expect(JSON.stringify(await db.auditLog.findMany({ where: { companyId } }))).not.toContain("Sommer2026");

    expect((await rejected(() => createAccess({ companyId, kind: "DOMAIN", label: "Domain", responsibleContactId: second.contacts.owner.id }, lead))).fieldErrors).toHaveProperty("responsibleContactId");
    const foreignOrder = await rejected(() => createAccess({ companyId: second.company.id, kind: "DOMAIN", label: "Domain", orderId: main.orderId }, lead));
    expect(foreignOrder.fieldErrors).toHaveProperty("orderId");

    const grant = await createAccess({ companyId, kind: "DOMAIN", label: "Domain lindgruen-gartenbau.example", ownerLabel: "Lindgrün (Vertrag beim Anbieter)", responsibleContactId: main.customer.contacts.owner.id, notes: "Zugriff läuft über eine Einladung im Kundenkonto des Anbieters." }, lead);
    expect([grant.status, grant.required, grant.orderId]).toEqual(["NOT_REQUESTED", false, null]);
    expect((await rejected(() => deleteAccess({ companyId: second.company.id, accessGrantId: grant.id }, lead))).message).toBe("Der Zugang wurde nicht gefunden.");
    await deleteAccess({ companyId, accessGrantId: grant.id }, lead);
    expect(await db.accessGrant.count({ where: { id: grant.id } })).toBe(0);
  });
});

describe("Gemeinsame Angaben", () => {
  it("lässt nur Angaben nachtragen, die ein Briefing auch wiederfindet", async () => {
    const lead = actor(base.users.lead);
    const companyId = second.company.id;
    const known = await knownFacts();
    expect(known.map((f) => f.key)).toEqual(expect.arrayContaining(["company.summary", "company.target_group", "brand.tonality"]));
    // Dateien werden über das Material des Auftrags gepflegt, nicht von Hand.
    expect(known.map((f) => f.key)).not.toContain("brand.logo");

    expect((await rejected(() => setCompanyFact({ companyId, key: "frei.erfunden", value: "x" }, lead))).fieldErrors).toHaveProperty("key");
    expect((await rejected(() => setCompanyFact({ companyId, key: "brand.tonality", value: "Flapsig" }, lead))).fieldErrors).toHaveProperty("value");
    expect((await rejected(() => setCompanyFact({ companyId, key: "company.summary", value: "Shop-Login: admin" }, lead))).message).toBe(NO_SECRETS_MESSAGE);

    const fact = await setCompanyFact({ companyId, key: "brand.tonality", value: "Persönlich" }, lead);
    expect([fact.value, fact.sourceType, fact.updatedBy]).toEqual(["Persönlich", "MANUAL", base.users.lead.name]);
    expect(fact.label).toBe(known.find((f) => f.key === "brand.tonality")!.label);
    expect(fact.confirmedAt).toBeInstanceOf(Date);

    // Erneutes Speichern ändert denselben Eintrag.
    const changed = await setCompanyFact({ companyId, key: "brand.tonality", value: "Hochwertig" }, actor(base.users.owner));
    expect([changed.id, changed.value, changed.updatedBy]).toEqual([fact.id, "Hochwertig", base.users.owner.name]);
    expect(await db.companyFact.count({ where: { companyId, key: "brand.tonality" } })).toBe(1);

    expect((await rejected(() => confirmCompanyFact({ companyId: main.customer.company.id, factId: fact.id }, lead))).message).toBe("Die Angabe wurde nicht gefunden.");
    expect((await rejected(() => deleteCompanyFact({ companyId: main.customer.company.id, factId: fact.id }, lead))).message).toBe("Die Angabe wurde nicht gefunden.");
    await deleteCompanyFact({ companyId, factId: fact.id }, lead);
    expect(await db.companyFact.count({ where: { companyId, key: "brand.tonality" } })).toBe(0);
  });
});
