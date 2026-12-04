import { beforeAll, describe, expect, it } from "vitest";
import { daysBetween } from "@/lib/dates";
import { ActionError, ConflictError } from "@/lib/errors";
import { hasPermission, type RoleKey } from "@/lib/permissions";
import type { SessionUser } from "@/lib/session";
import { loadAgency } from "@/lib/settings";
import { addManualLine, createInvoiceDraft, createManualInvoiceDraft, finalizeInvoice } from "@/server/billing";
import { acceptInvitation, inviteUser, lookupInvitation, resendInvitation, revokeInvitation } from "@/server/invitations";
import { notify } from "@/server/notify";
import {
  addHoliday,
  copyHolidays,
  discardAgencyDraft,
  easterSunday,
  listSequences,
  loadAgencyState,
  mailReadiness,
  outboxScope,
  publishAgencyDraft,
  redeliverMessage,
  saveAgencyDraft,
  updateSequence,
} from "@/server/settings";
import {
  changeUserRole,
  deactivateUser,
  describeDevice,
  grantFreelancerOrder,
  listDeviceSessions,
  parseInboxPrefs,
  reactivateUser,
  recordAccountEvent,
  revokeDeviceSession,
  revokeOtherDeviceSessions,
  saveInboxPrefs,
  setUserPermissions,
  updateOwnProfile,
} from "@/server/users";
import type { BaseData } from "../prisma/seed/base";
import { actor, db, freshBase, mainOrder, type MainOrder } from "./helpers";

// Einstellungen: dieselben Fachfunktionen, die die Seiten unter /einstellungen aufrufen.

let base: BaseData;
let main: MainOrder;
let owner: { userId: string; label: string };
let accounting: { userId: string; label: string };

const PASSWORD = "Gartenzaun-Morgenrot-27";

beforeAll(async () => {
  base = await freshBase();
  main = await mainOrder(base);
  owner = actor(base.users.owner);
  accounting = actor(base.users.accounting);
});

async function sessionUser(slot: keyof BaseData["users"]): Promise<SessionUser> {
  const u = await db.user.findUniqueOrThrow({ where: { id: base.users[slot].id } });
  return { id: u.id, name: u.name, email: u.email, role: u.role as RoleKey, title: u.title, extraPermissions: u.extraPermissions, deniedPermissions: u.deniedPermissions, twoFactorEnabled: !!u.twoFactorEnabled, contactId: null, companyId: null, uiPrefs: {} };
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

describe("Agenturdaten: Entwurf und Veröffentlichung", () => {
  let issuedId: string;
  let snapshotBefore: string;
  let dueBefore: Date | null;

  it("speichert Änderungen nur als Entwurf – der veröffentlichte Stand bleibt", async () => {
    const deposit = await db.billableItem.findFirstOrThrow({ where: { orderId: main.orderId, kind: "DEPOSIT" } });
    const draft = await createInvoiceDraft({ billableIds: [deposit.id] }, accounting);
    const issued = await finalizeInvoice({ invoiceId: draft.id }, accounting);
    issuedId = issued.invoice.id;
    const invoice = await db.invoice.findUniqueOrThrow({ where: { id: issuedId } });
    snapshotBefore = JSON.stringify(invoice.snapshot);
    dueBefore = invoice.dueDate;

    const state = await loadAgencyState();
    expect(state.changes).toEqual([]);
    const termBefore = state.agency.paymentTermDays;
    const result = await saveAgencyDraft({ values: { ...state.values, paymentTermDays: termBefore + 7, street: "Neue Werft 3" }, expectedVersion: state.version, expectedDraftStamp: state.draftStamp }, owner);
    expect(result.changes).toBe(2);

    const after = await loadAgencyState();
    expect(after.agency.paymentTermDays).toBe(termBefore);
    expect(after.preview.paymentTermDays).toBe(termBefore + 7);
    expect(after.preview.street).toBe("Neue Werft 3");
    expect(after.changes.map((c) => c.key).sort()).toEqual(["paymentTermDays", "street"]);
    expect((await loadAgency()).street).not.toBe("Neue Werft 3");
  });

  it("erkennt einen veralteten Entwurfsstand und prüft die Eingaben", async () => {
    const state = await loadAgencyState();
    await expect(saveAgencyDraft({ values: state.values, expectedVersion: state.version, expectedDraftStamp: "2020-01-01T00:00:00.000Z" }, owner)).rejects.toBeInstanceOf(ConflictError);
    await expect(publishAgencyDraft({ expectedVersion: state.version + 5, expectedDraftStamp: state.draftStamp }, owner)).rejects.toBeInstanceOf(ConflictError);
    const invalid = await rejected(() => saveAgencyDraft({ values: { ...state.values, paymentTermDays: "viele" }, expectedVersion: state.version, expectedDraftStamp: state.draftStamp }, owner));
    expect(invalid.fieldErrors).toHaveProperty("paymentTermDays");
  });

  it("veröffentlicht mit Protokoll; der ausgestellte Beleg bleibt unverändert, neue Belege nehmen den neuen Stand", async () => {
    const state = await loadAgencyState();
    const termBefore = state.agency.paymentTermDays;
    const streetBefore = state.agency.street;
    const result = await publishAgencyDraft({ expectedVersion: state.version, expectedDraftStamp: state.draftStamp }, owner);
    expect(result.published).toBe(2);

    const agency = await loadAgency();
    expect(agency.paymentTermDays).toBe(termBefore + 7);
    expect(agency.street).toBe("Neue Werft 3");
    expect((await loadAgencyState()).changes).toEqual([]);

    const log = await db.auditLog.findFirstOrThrow({ where: { action: "agency.published" }, orderBy: { at: "desc" } });
    expect(log.actorUserId).toBe(base.users.owner.id);
    expect(log.before).toMatchObject({ paymentTermDays: termBefore, street: streetBefore });
    expect(log.after).toMatchObject({ paymentTermDays: termBefore + 7, street: "Neue Werft 3" });

    const issued = await db.invoice.findUniqueOrThrow({ where: { id: issuedId } });
    expect(JSON.stringify(issued.snapshot)).toBe(snapshotBefore);
    expect(issued.dueDate).toEqual(dueBefore);
    expect(snapshotBefore).not.toContain("Neue Werft 3");

    const draft = await createManualInvoiceDraft({ companyId: main.customer.company.id }, accounting);
    await addManualLine({ invoiceId: draft.id, line: { title: "Beratung", quantityMilli: 1000, unit: "Pauschal", unitPriceCents: 12000, taxRateBp: 1900 } }, accounting);
    const fresh = (await finalizeInvoice({ invoiceId: draft.id }, accounting)).invoice;
    const stored = await db.invoice.findUniqueOrThrow({ where: { id: fresh.id } });
    expect(JSON.stringify(stored.snapshot)).toContain("Neue Werft 3");
    expect(daysBetween(stored.issueDate!, stored.dueDate!)).toBe(termBefore + 7);

    // Ohne Entwurf gibt es nichts zu veröffentlichen; Verwerfen ist dann folgenlos.
    expect((await rejected(() => publishAgencyDraft({}, owner))).message).toContain("keinen Entwurf");
    await discardAgencyDraft(owner);
  });
});

describe("Nummernkreise", () => {
  it("lehnt eine nächste Nummer ab, die eine vergebene Nummer doppelt erzeugen würde", async () => {
    const invoice = (await listSequences()).find((s) => s.key === "INVOICE")!;
    expect(invoice.lastIssued).toMatch(/^RE-\d{4}-0002$/);
    expect(invoice.nextValue).toBe(3);
    const back = await rejected(() => updateSequence({ key: "INVOICE", pattern: invoice.pattern, nextValue: 1, yearlyReset: invoice.yearlyReset }, owner));
    expect(back.fieldErrors).toHaveProperty("nextValue");
    expect((await rejected(() => updateSequence({ key: "INVOICE", pattern: "RE-OHNE-ZAEHLER", nextValue: 3, yearlyReset: true }, owner))).fieldErrors).toHaveProperty("pattern");
    expect((await listSequences()).find((s) => s.key === "INVOICE")!.nextValue).toBe(3);
  });

  it("erkennt eine zwischenzeitlich vergebene Nummer und vergibt nach der Änderung lückenlos weiter", async () => {
    const invoice = (await listSequences()).find((s) => s.key === "INVOICE")!;
    await expect(updateSequence({ key: "INVOICE", pattern: invoice.pattern, nextValue: 40, yearlyReset: true, expected: { pattern: invoice.pattern, nextValue: 2 } }, owner)).rejects.toBeInstanceOf(ConflictError);
    await updateSequence({ key: "INVOICE", pattern: invoice.pattern, nextValue: 40, yearlyReset: true, expected: { pattern: invoice.pattern, nextValue: invoice.nextValue } }, owner);
    expect((await listSequences()).find((s) => s.key === "INVOICE")!.nextNumber).toMatch(/^RE-\d{4}-0040$/);

    const draft = await createManualInvoiceDraft({ companyId: main.customer.company.id }, accounting);
    await addManualLine({ invoiceId: draft.id, line: { title: "Pflege", quantityMilli: 1000, unit: "Pauschal", unitPriceCents: 5000, taxRateBp: 1900 } }, accounting);
    const issued = await finalizeInvoice({ invoiceId: draft.id }, accounting);
    expect(issued.invoice.number).toMatch(/^RE-\d{4}-0040$/);
    // Zurück unter die höchste vergebene Nummer geht nicht mehr.
    expect((await rejected(() => updateSequence({ key: "INVOICE", pattern: "RE-{JJJJ}-{0000}", nextValue: 40, yearlyReset: true }, owner))).fieldErrors).toHaveProperty("nextValue");
    const numbers = (await db.invoice.findMany({ where: { number: { not: null } }, select: { number: true } })).map((i) => i.number);
    expect(new Set(numbers).size).toBe(numbers.length);
    expect(await db.auditLog.count({ where: { entityType: "NumberSequence" } })).toBe(1);
  });
});

describe("Einladung interner Personen", () => {
  let token: string;

  it("läuft ab, wird durch erneutes Senden ersetzt und lässt sich widerrufen", async () => {
    const first = await inviteUser({ email: "Nora.Feld@shield-digital.example", name: "Nora Feld", role: "STAFF" }, owner);
    expect(first.testMode).toBe(true);
    expect(await db.outboxMessage.count({ where: { templateKey: "invitation.staff", toEmail: "nora.feld@shield-digital.example" } })).toBe(1);
    const later = new Date(first.invitation.expiresAt.getTime() + 60_000);
    expect(await lookupInvitation(first.token, later)).toMatchObject({ state: "EXPIRED" });
    expect((await rejected(() => acceptInvitation({ token: first.token, password: PASSWORD }, later))).message).toContain("abgelaufen");

    const second = await resendInvitation({ invitationId: first.invitation.id }, owner);
    expect(second.token).not.toBe(first.token);
    expect(await lookupInvitation(first.token)).toMatchObject({ state: "REVOKED", replaced: true });
    await rejected(() => acceptInvitation({ token: first.token, password: PASSWORD }));

    await revokeInvitation({ invitationId: second.invitation.id }, owner);
    expect((await rejected(() => acceptInvitation({ token: second.token, password: PASSWORD }))).message).toContain("zurückgezogen");
    expect(await db.user.count({ where: { email: "nora.feld@shield-digital.example" } })).toBe(0);

    token = (await inviteUser({ email: "nora.feld@shield-digital.example", name: "Nora Feld", role: "STAFF" }, owner)).token;
    expect((await rejected(() => inviteUser({ email: base.users.staff.email, name: "Doppelt", role: "STAFF" }, owner))).fieldErrors).toHaveProperty("email");
  });

  it("wird genau einmal angenommen; die Annahme setzt das Passwort und legt das Konto mit der Rolle an", async () => {
    const results = await Promise.allSettled([acceptInvitation({ token, password: PASSWORD }), acceptInvitation({ token, password: PASSWORD })]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const user = await db.user.findUniqueOrThrow({ where: { email: "nora.feld@shield-digital.example" } });
    expect([user.role, user.active]).toEqual(["STAFF", true]);
    expect(await db.account.count({ where: { userId: user.id, password: { not: null } } })).toBe(1);
    await rejected(() => acceptInvitation({ token, password: "Ein-ganz-anderes-Passwort-9" }));
    expect(await lookupInvitation(token)).toMatchObject({ state: "ACCEPTED" });
    // Weder Passwort noch Kennzeichen stehen im Protokoll.
    const logs = JSON.stringify(await db.auditLog.findMany({ where: { entityType: { in: ["Invitation", "User"] } } }));
    expect(logs).not.toContain(PASSWORD);
    expect(logs).not.toContain(token);
  });

  it("schaltet einen eingeladenen Freelancer für genau den genannten Auftrag frei", async () => {
    const invited = await inviteUser({ email: "frei@shield-digital.example", name: "Ole Frei", role: "FREELANCER", orderId: main.orderId }, owner);
    await acceptInvitation({ token: invited.token, password: PASSWORD });
    const user = await db.user.findUniqueOrThrow({ where: { email: "frei@shield-digital.example" } });
    expect((await db.orderMember.findMany({ where: { userId: user.id } })).map((m) => m.orderId)).toEqual([main.orderId]);
    expect((await grantFreelancerOrder({ userId: user.id, orderId: main.orderId, exclusive: true }, owner)).removed).toBe(0);
    expect((await rejected(() => grantFreelancerOrder({ userId: base.users.staff.id, orderId: main.orderId, exclusive: true }, owner))).message).toContain("Nur Freelancer");
  });
});

describe("Rollen, Zusatzrechte und Schutz der letzten Inhaberin", () => {
  it("lässt die letzte Inhaberin weder herabstufen noch deaktivieren", async () => {
    const lead = actor(base.users.lead);
    expect((await rejected(() => changeUserRole({ userId: base.users.owner.id, role: "STAFF" }, owner))).message).toContain("letzte aktive Person");
    expect((await rejected(() => deactivateUser({ userId: base.users.owner.id }, lead))).message).toContain("letzte aktive Person");
    expect((await rejected(() => deactivateUser({ userId: base.users.owner.id }, owner))).message).toContain("eigene Konto");
    expect((await rejected(() => setUserPermissions({ userId: base.users.owner.id, extra: [], denied: ["settings.users"] }, owner))).message).toContain("Benutzer und Rollen verwalten");
    expect((await db.user.findUniqueOrThrow({ where: { id: base.users.owner.id } })).role).toBe("OWNER");
  });

  it("wechselt Rollen mit Historie und erkennt einen veralteten Stand", async () => {
    await expect(changeUserRole({ userId: base.users.lead.id, role: "OWNER", expectedRole: "STAFF" }, owner)).rejects.toBeInstanceOf(ConflictError);
    expect(await changeUserRole({ userId: base.users.lead.id, role: "OWNER", expectedRole: "PROJECT_LEAD" }, owner)).toEqual({ changed: true });
    expect(await changeUserRole({ userId: base.users.lead.id, role: "OWNER" }, owner)).toEqual({ changed: false });
    // Mit zwei Inhabern darf eine der beiden die Rolle abgeben.
    expect(await changeUserRole({ userId: base.users.lead.id, role: "PROJECT_LEAD" }, owner)).toEqual({ changed: true });
    const history = await db.auditLog.findMany({ where: { action: "user.role_changed", entityId: base.users.lead.id }, orderBy: { at: "asc" } });
    expect(history.map((h) => [(h.before as { role: string }).role, (h.after as { role: string }).role])).toEqual([
      ["PROJECT_LEAD", "OWNER"],
      ["OWNER", "PROJECT_LEAD"],
    ]);
    expect(history.every((h) => h.actorUserId === base.users.owner.id)).toBe(true);
    expect(await db.notification.count({ where: { userId: base.users.lead.id, type: "SYSTEM", title: { startsWith: "Ihre Rolle wurde geändert" } } })).toBe(2);
  });

  it("gibt und entzieht einzelne Rechte; ein Rollenwechsel räumt Unpassendes ab", async () => {
    const staffId = base.users.staff.id;
    expect(hasPermission(await sessionUser("staff"), "finance.view")).toBe(false);
    await setUserPermissions({ userId: staffId, extra: ["finance.view", "tasks.manage"], denied: ["approvals.manage", "finance.finalize"], note: "Vertretung Buchhaltung" }, owner);
    const staff = await sessionUser("staff");
    // Gespeichert wird nur, was von der Rolle abweicht.
    expect(staff.extraPermissions).toEqual(["finance.view"]);
    expect(staff.deniedPermissions).toEqual(["approvals.manage"]);
    expect([hasPermission(staff, "finance.view"), hasPermission(staff, "approvals.manage"), hasPermission(staff, "tasks.manage")]).toEqual([true, false, true]);
    const log = await db.auditLog.findFirstOrThrow({ where: { action: "user.permissions_changed", entityId: staffId } });
    expect(log.before).toMatchObject({ extraPermissions: [], deniedPermissions: [] });
    expect(log.after).toMatchObject({ extraPermissions: ["finance.view"], note: "Vertretung Buchhaltung" });
    expect(await setUserPermissions({ userId: staffId, extra: ["finance.view"], denied: ["approvals.manage"] }, owner)).toEqual({ changed: false });
    expect((await rejected(() => setUserPermissions({ userId: staffId, extra: ["gibt.es.nicht"], denied: [] }, owner))).message).toContain("nicht bekannt");

    await changeUserRole({ userId: staffId, role: "ACCOUNTING" }, owner);
    const asAccounting = await sessionUser("staff");
    expect([asAccounting.extraPermissions, asAccounting.deniedPermissions]).toEqual([[], []]);
    await changeUserRole({ userId: staffId, role: "STAFF" }, owner);

    const blocked = await rejected(() => setUserPermissions({ userId: base.users.freelancer.id, extra: ["finance.view"], denied: [] }, owner));
    expect(blocked.message).toContain("Freelancer");
    await setUserPermissions({ userId: base.users.freelancer.id, extra: ["tasks.manage"], denied: [] }, owner);
    expect(hasPermission(await sessionUser("freelancer"), "tasks.manage")).toBe(true);
  });

  it("deaktiviert mit sofortiger Abmeldung und reaktiviert wieder", async () => {
    const staffId = base.users.staff.id;
    await db.session.create({ data: { userId: staffId, token: "sitzung-staff-1", expiresAt: new Date(Date.now() + 3600_000) } });
    expect(await deactivateUser({ userId: staffId }, owner)).toEqual({ changed: true });
    expect(await db.session.count({ where: { userId: staffId } })).toBe(0);
    expect(await deactivateUser({ userId: staffId }, owner)).toEqual({ changed: false });
    expect(await reactivateUser({ userId: staffId }, owner)).toEqual({ changed: true });
    expect((await db.user.findUniqueOrThrow({ where: { id: staffId } })).active).toBe(true);
  });
});

describe("Eigenes Konto", () => {
  it("ändert Name und Telefon, meldet Geräte ab und protokolliert ohne Geheimnisse", async () => {
    const me = base.users.accounting;
    expect(await updateOwnProfile({ userId: me.id, name: "  Petra Winkler-Haas ", phone: "0221 555 01 44" })).toEqual({ changed: true });
    expect(await updateOwnProfile({ userId: me.id, name: "Petra Winkler-Haas", phone: "0221 555 01 44" })).toEqual({ changed: false });
    expect((await rejected(() => updateOwnProfile({ userId: me.id, name: " ", phone: null }))).fieldErrors).toHaveProperty("name");

    const expiresAt = new Date(Date.now() + 3600_000);
    const here = await db.session.create({ data: { userId: me.id, token: "sitzung-hier", expiresAt, userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36" } });
    const phone = await db.session.create({ data: { userId: me.id, token: "sitzung-telefon", expiresAt, userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 Version/19.0 Mobile/15E148 Safari/604.1" } });
    await db.session.create({ data: { userId: me.id, token: "sitzung-abgelaufen", expiresAt: new Date(Date.now() - 1000) } });
    const foreign = await db.session.create({ data: { userId: base.users.owner.id, token: "sitzung-fremd", expiresAt } });

    const sessions = await listDeviceSessions(me.id);
    expect(sessions.map((s) => s.device).sort()).toEqual(["Chrome unter Windows", "Safari unter iPhone"]);
    expect(JSON.stringify(sessions)).not.toContain("sitzung-");
    expect(describeDevice(null)).toBe("Unbekanntes Gerät");

    expect((await rejected(() => revokeDeviceSession({ userId: me.id, sessionId: here.id, currentSessionId: here.id }))).message).toContain("gerade arbeiten");
    // Eine fremde Sitzung lässt sich über die Kennung nicht beenden.
    expect(await revokeDeviceSession({ userId: me.id, sessionId: foreign.id, currentSessionId: here.id })).toEqual({ changed: false });
    expect(await db.session.count({ where: { id: foreign.id } })).toBe(1);
    expect(await revokeDeviceSession({ userId: me.id, sessionId: phone.id, currentSessionId: here.id })).toEqual({ changed: true });
    await db.session.create({ data: { userId: me.id, token: "sitzung-tablet", expiresAt } });
    expect((await revokeOtherDeviceSessions({ userId: me.id, currentSessionId: here.id })).removed).toBe(2);
    expect((await db.session.findMany({ where: { userId: me.id } })).map((s) => s.id)).toEqual([here.id]);

    await recordAccountEvent({ id: me.id, name: "Petra Winkler-Haas" }, "two_factor_enabled");
    const log = await db.auditLog.findFirstOrThrow({ where: { action: "user.two_factor_enabled", entityId: me.id } });
    expect(log.after).toEqual({ twoFactorEnabled: true });
  });

  it("stellt Arten von Benachrichtigungen ab – Systemhinweise kommen weiter an", async () => {
    const me = base.users.accounting.id;
    await db.user.update({ where: { id: me }, data: { notificationPrefs: { mail: { digest: true } } } });
    await saveInboxPrefs(me, { ASSIGNMENT: false, REPLY: true, MENTION: true, DECISION: true });
    const stored = (await db.user.findUniqueOrThrow({ where: { id: me } })).notificationPrefs;
    expect(parseInboxPrefs(stored)).toEqual({ ASSIGNMENT: false, REPLY: true, MENTION: true, DECISION: true });
    expect(stored).toMatchObject({ mail: { digest: true } });
    const before = await db.notification.count({ where: { userId: me } });
    await notify({ userId: me, type: "ASSIGNMENT", title: "Neue Aufgabe" });
    expect(await db.notification.count({ where: { userId: me } })).toBe(before);
    await notify({ userId: me, type: "SYSTEM", title: "Versand fehlgeschlagen" });
    await notify({ userId: me, type: "REPLY", title: "Antwort" });
    expect(await db.notification.count({ where: { userId: me } })).toBe(before + 2);
  });
});

describe("Testpostfach und Feiertage", () => {
  it("zeigt Einladungen nur Berechtigten und stellt nichts doppelt zu", async () => {
    const message = await db.outboxMessage.findFirstOrThrow({ where: { templateKey: "invitation.staff" }, orderBy: { createdAt: "desc" } });
    expect([message.mode, message.status]).toEqual(["TEST", "TEST_CAPTURED"]);
    const staffScope = await outboxScope(await sessionUser("staff"));
    expect(await db.outboxMessage.findFirst({ where: { AND: [staffScope, { id: message.id }] } })).toBeNull();
    expect(await outboxScope(await sessionUser("owner"))).toEqual({});
    expect((await rejected(async () => redeliverMessage({ id: message.id }, await sessionUser("staff")))).message).toContain("nicht gefunden");

    const readiness = await mailReadiness();
    expect(readiness.testMode).toBe(true);
    expect(readiness.missing.length).toBeGreaterThan(0);
    expect(JSON.stringify(readiness)).not.toMatch(/passwor[dt]"\s*:\s*"[^"]/i);
    // Im Testbetrieb wird nichts zugestellt.
    expect((await rejected(async () => redeliverMessage({ id: message.id }, await sessionUser("owner")))).message).toContain("Testbetrieb");

    // Produktivbetrieb: Es entsteht eine Kopie der E-Mail – keine neue Einladung, kein neues Konto.
    const mode = process.env.APP_MODE;
    process.env.APP_MODE = "live";
    await db.agencySettings.update({ where: { id: "agency" }, data: { mailMode: "LIVE" } });
    try {
      const counts = async () => [await db.invitation.count(), await db.user.count(), await db.invoice.count()];
      const before = await counts();
      const result = await redeliverMessage({ id: message.id }, await sessionUser("owner"));
      expect(result.status).toBe("copied");
      const copy = await db.outboxMessage.findUniqueOrThrow({ where: { id: result.id } });
      expect([copy.status, copy.mode, copy.bodyText, copy.dedupeKey]).toEqual(["QUEUED", "LIVE", message.bodyText, null]);
      expect((await db.outboxMessage.findUniqueOrThrow({ where: { id: message.id } })).status).toBe("TEST_CAPTURED");
      expect(await counts()).toEqual(before);
      expect((await rejected(async () => redeliverMessage({ id: copy.id }, await sessionUser("owner")))).message).toContain("wartet bereits");
      expect(await db.auditLog.count({ where: { action: "mail.redelivered" } })).toBe(1);
    } finally {
      await db.outboxMessage.deleteMany({ where: { status: "QUEUED" } });
      await db.agencySettings.update({ where: { id: "agency" }, data: { mailMode: "TEST" } });
      if (mode === undefined) delete process.env.APP_MODE;
      else process.env.APP_MODE = mode;
    }
  });

  it("übernimmt Feiertage in ein anderes Jahr, ohne sie zu verdoppeln", async () => {
    expect(easterSunday(2027).toISOString().slice(0, 10)).toBe("2027-03-28");
    await db.holiday.deleteMany({});
    await addHoliday({ date: new Date(Date.UTC(2026, 0, 1)), name: "Neujahr" }, owner);
    await addHoliday({ date: new Date(Date.UTC(2026, 3, 3)), name: "Karfreitag" }, owner);
    await rejected(() => addHoliday({ date: new Date(Date.UTC(2026, 0, 1)), name: "Neujahr" }, owner));
    const first = await copyHolidays({ fromYear: 2026, toYear: 2027 }, owner);
    expect(first.created).toBe(2);
    expect((await copyHolidays({ fromYear: 2026, toYear: 2027 }, owner)).created).toBe(0);
    const days = (await db.holiday.findMany({ where: { date: { gte: new Date(Date.UTC(2027, 0, 1)) } }, orderBy: { date: "asc" } })).map((h) => h.date.toISOString().slice(0, 10));
    // Karfreitag wandert mit Ostern: 26.03.2027.
    expect(days).toEqual(["2027-01-01", "2027-03-26"]);
  });
});
