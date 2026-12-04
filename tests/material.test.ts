import { beforeAll, describe, expect, it } from "vitest";
import { storeFile } from "@/lib/storage";
import { isPublishableActivity, logActivity, publishActivity, unpublishActivity } from "@/server/activity";
import { openBlockers, startReadiness } from "@/server/blockers";
import { addMaterialRequest, answerQuery, askQuery, checkMaterial, markMaterialUnavailable, receiveMaterial, remindOpenMaterial, updateAccess, updateMaterialRequest } from "@/server/onboarding";
import type { BaseData } from "../prisma/seed/base";
import { createCustomer, SECOND_CUSTOMER, type Customer } from "../prisma/seed/scenario";
import { actor, db, freshBase, mainOrder, type MainOrder } from "./helpers";

// Reiter „Material“ der Auftragsakte: Materialprüfung und Blockierungen, gesammelte Erinnerung,
// Rückfragen an Kolleginnen, Zugänge ohne Passwörter, Sichtbarkeit von Verlaufseinträgen.
// Die Tests bauen aufeinander auf (ein Auftrag, ein Ablauf).

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

let base: BaseData;
let main: MainOrder;
let other: Customer;
/** Das Material, das der erste Test prüft – die folgenden bauen darauf auf. */
let checkedId: string;

const jonas = () => actor(base.users.lead);
const lea = () => actor(base.users.staff);

async function staffUpload(name: string) {
  return storeFile({ name, type: "image/png", buffer: PNG, category: "MATERIAL", orderId: main.orderId, companyId: main.customer.company.id, uploadedByUserId: base.users.staff.id, uploaderLabel: base.users.staff.name });
}

/** Offene Blockierungen je Ursache, z. B. „MATERIAL:<id>“ → Anzahl. */
async function openByCause() {
  const blockers = await openBlockers(db, { orderId: main.orderId });
  const map = new Map<string, number>();
  for (const b of blockers) map.set(`${b.kind}:${b.targetId}`, (map.get(`${b.kind}:${b.targetId}`) ?? 0) + 1);
  return map;
}

const reminders = () => db.outboxMessage.findMany({ where: { templateKey: "material.reminder", orderId: main.orderId }, orderBy: { createdAt: "asc" } });

beforeAll(async () => {
  base = await freshBase();
  main = await mainOrder(base);
  other = await createCustomer({ ...SECOND_CUSTOMER, accountManagerId: base.users.lead.id });
});

describe("Material – Prüfung und Blockierungen", () => {
  it("eingegangen genügt nicht: Erst die Prüfung löst die Blockierung – und nur die dieses Materials", async () => {
    const before = await openByCause();
    const blocking = [...before.keys()].filter((key) => key.startsWith("MATERIAL:"));
    expect(blocking.length).toBeGreaterThanOrEqual(2);
    expect([...before.keys()].some((key) => key.startsWith("ACCESS:"))).toBe(true);
    checkedId = blocking[0].slice("MATERIAL:".length);
    const own = before.get(blocking[0])!;

    // Ohne Datei gibt es nichts zu prüfen.
    await expect(checkMaterial({ materialRequestId: checkedId, result: "CHECKED" }, lea())).rejects.toThrow(/noch keine Datei/);

    const file = await staffUpload("logo.png");
    await receiveMaterial({ materialRequestId: checkedId, fileIds: [file.id], note: "Per E-Mail erhalten." }, lea());
    expect((await db.materialRequest.findUniqueOrThrow({ where: { id: checkedId } })).status).toBe("RECEIVED");
    // Ungeprüft hält das Material weiter auf – jetzt wartet die Arbeit auf uns.
    const received = await openBlockers(db, { orderId: main.orderId });
    const mine = received.filter((b) => b.targetId === checkedId);
    expect(mine).toHaveLength(own);
    expect(mine.every((b) => b.waitingOn === "AGENCY")).toBe(true);
    expect(mine[0].href).toBe(`/auftraege/${main.orderId}/material#material-${checkedId}`);

    const result = await checkMaterial({ materialRequestId: checkedId, result: "CHECKED" }, lea());
    expect(result.resolvedBlockers).toBe(own);
    const after = await openByCause();
    expect(after.has(blocking[0])).toBe(false);
    // Alles andere bleibt unberührt: übriges Material, Zugänge, Briefing.
    for (const [key, count] of before) if (key !== blocking[0]) expect(after.get(key), key).toBe(count);
    expect(after.size).toBe(before.size - 1);

    const material = await db.materialRequest.findUniqueOrThrow({ where: { id: checkedId } });
    expect(material.status).toBe("CHECKED");
    expect(material.checkedById).toBe(base.users.staff.id);
    // Geprüftes Material nimmt keine weitere Datei an – dafür gibt es „Ersatz anfordern“.
    const late = await staffUpload("logo-neu.png");
    await expect(receiveMaterial({ materialRequestId: checkedId, fileIds: [late.id] }, lea())).rejects.toThrow(/bereits geprüft/);
  });

  it("„Ersatz anfordern“ braucht einen Grund, öffnet die Blockierung wieder und informiert den Kunden", async () => {
    const open = (await openByCause()).size;
    await expect(checkMaterial({ materialRequestId: checkedId, result: "REPLACEMENT_REQUESTED", note: "  " }, lea())).rejects.toThrow(/was am Material nicht passt/);
    expect((await openByCause()).size).toBe(open);

    await checkMaterial({ materialRequestId: checkedId, result: "REPLACEMENT_REQUESTED", note: "Nur 180 Pixel breit – bitte als Vektordatei." }, lea());
    const after = await openBlockers(db, { orderId: main.orderId });
    const mine = after.filter((b) => b.targetId === checkedId);
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.every((b) => b.waitingOn === "CLIENT")).toBe(true);
    const mails = await db.outboxMessage.findMany({ where: { templateKey: "material.replacement", relatedId: checkedId } });
    expect(mails.length).toBeGreaterThan(0);
    expect(mails[0].bodyText).toContain("Vektordatei");
    const updated = await db.materialRequest.findUniqueOrThrow({ where: { id: checkedId } });
    expect(updated.status).toBe("REPLACEMENT_REQUESTED");
    expect(updated.statusNote).toMatch(/Vektordatei/);
  });

  it("ein fehlender Werbekontozugriff hält nur die Leistung auf, die von ihm abhängt", async () => {
    const readiness = await startReadiness(db, main.orderId);
    const grant = await db.accessGrant.findFirstOrThrow({ where: { orderId: main.orderId, kind: "GOOGLE_ADS" } });
    const href = `/auftraege/${main.orderId}/material#zugang-${grant.id}`;
    const dependent = new Set((await db.blocker.findMany({ where: { accessGrantId: grant.id }, select: { orderItemId: true } })).map((b) => b.orderItemId));
    const waiting = readiness.filter((r) => r.missing.some((m) => m.href === href));
    expect(waiting.length).toBeGreaterThan(0);
    expect(waiting.map((r) => r.orderItemId).sort()).toEqual([...dependent].sort());
    // Die Website hängt nicht am Werbekonto: Dort wird der Zugang nicht als fehlend genannt.
    expect(readiness.length).toBeGreaterThan(waiting.length);
    for (const item of readiness) {
      expect(item.ready).toBe(item.missing.length === 0);
      // Jeder genannte Punkt führt in diesen Auftrag.
      for (const missing of item.missing) expect(missing.href.startsWith(`/auftraege/${main.orderId}/`)).toBe(true);
    }
    // Auch in der betroffenen Leistung warten nur die Aufgaben, die den Zugang wirklich brauchen.
    expect(waiting[0].unblockedTasks).toBeGreaterThan(0);
  });

  it("eine ergänzte Anforderung hält die gewählte Aufgabe auf, bis sie geprüft ist", async () => {
    const task = await db.task.findFirstOrThrow({ where: { orderId: main.orderId, status: "TODO" }, orderBy: { sortOrder: "asc" } });
    const contact = main.customer.contacts.marketing;
    const material = await addMaterialRequest({ orderId: main.orderId, title: "Fotos vom neuen Firmensitz", description: "Querformat, mindestens 2000 Pixel breit.", required: true, responsibleContactId: contact.id, blocksTaskIds: [task.id], orderItemId: task.orderItemId }, jonas());
    const blocker = (await openBlockers(db, { orderId: main.orderId })).find((b) => b.targetId === material.id);
    expect(blocker?.taskId).toBe(task.id);
    expect(blocker?.href).toBe(`/auftraege/${main.orderId}/material#material-${material.id}`);

    // Zuständig sein kann nur ein Kontakt dieses Kunden.
    await expect(updateMaterialRequest({ materialRequestId: material.id, title: material.title, responsibleContactId: other.contacts.owner.id }, jonas())).rejects.toThrow(/gehört nicht zum Kunden/);
    const updated = await updateMaterialRequest({ materialRequestId: material.id, title: "Fotos vom neuen Firmensitz (außen)", description: material.description, responsibleContactId: contact.id }, jonas());
    expect(updated.title).toMatch(/außen/);
    expect(updated.status).toBe("REQUESTED");
    expect(await db.auditLog.count({ where: { action: "material.updated", entityId: material.id } })).toBe(1);

    const file = await staffUpload("firmensitz.png");
    await receiveMaterial({ materialRequestId: material.id, fileIds: [file.id] }, lea());
    const result = await checkMaterial({ materialRequestId: material.id, result: "CHECKED" }, lea());
    expect(result.resolvedBlockers).toBe(1);
    expect((await openBlockers(db, { orderId: main.orderId })).some((b) => b.targetId === material.id)).toBe(false);
  });
});

describe("Material – gesammelte Erinnerung", () => {
  it("nennt nur, was noch offen ist, und geht am selben Tag kein zweites Mal hinaus", async () => {
    const open = await db.materialRequest.findMany({ where: { orderId: main.orderId, status: { in: ["REQUESTED", "REPLACEMENT_REQUESTED", "UNSUITABLE"] } } });
    const done = await db.materialRequest.findMany({ where: { orderId: main.orderId, status: { in: ["CHECKED", "RECEIVED", "NOT_AVAILABLE"] } } });
    expect(open.length).toBeGreaterThan(1);
    expect(done.length).toBeGreaterThan(0);

    const first = await remindOpenMaterial(main.orderId, jonas(), { dedupe: "hand:test-1", respectQuietHours: false });
    expect(first.open).toBe(open.length);
    expect(first.sent).toBeGreaterThan(0);
    expect(first.already).toBe(0);
    const mails = await reminders();
    expect(mails).toHaveLength(first.sent);
    for (const mail of mails) {
      // Eine Nachricht je Kontakt mit allen offenen Punkten – und nichts, was erledigt ist.
      for (const material of open) expect(mail.bodyText).toContain(`• ${material.title}`);
      for (const material of done) expect(mail.bodyText).not.toContain(material.title);
      // Im Testbetrieb landet die Nachricht im Testpostfach und geht nicht hinaus.
      expect(mail.mode).toBe("TEST");
      expect(mail.status).toBe("TEST_CAPTURED");
    }
    // Der Grund für den angeforderten Ersatz steht dabei.
    expect(mails[0].bodyText).toContain("Vektordatei");
    expect(new Set(mails.map((m) => m.toEmail)).size).toBe(mails.length);

    // Zweiter Versuch am selben Tag – auch mit anderem Schlüssel (Regel statt Hand): nichts Neues.
    const second = await remindOpenMaterial(main.orderId, jonas(), { dedupe: "regel:test-2", respectQuietHours: false });
    expect(second.sent).toBe(0);
    expect(second.already).toBe(first.sent);
    expect(await reminders()).toHaveLength(first.sent);

    // Am nächsten Tag (die bisherigen Nachrichten sind von gestern) geht wieder genau eine je Kontakt hinaus.
    await db.outboxMessage.updateMany({ where: { templateKey: "material.reminder", orderId: main.orderId }, data: { createdAt: new Date(Date.now() - 36 * 3_600_000) } });
    const nextDay = await remindOpenMaterial(main.orderId, jonas(), { dedupe: "hand:test-3", respectQuietHours: false });
    expect(nextDay.sent).toBe(first.sent);
    expect(nextDay.already).toBe(0);
    expect(await reminders()).toHaveLength(first.sent * 2);
  });

  it("ohne offenes Material gibt es nichts zu erinnern", async () => {
    const open = await db.materialRequest.findMany({ where: { orderId: main.orderId, status: { in: ["REQUESTED", "REPLACEMENT_REQUESTED", "UNSUITABLE"] } } });
    for (const material of open) await markMaterialUnavailable({ materialRequestId: material.id, note: "Liegt beim Kunden nicht vor." }, jonas());
    // „Liegt nicht vor“ hält nichts mehr auf.
    expect([...(await openByCause()).keys()].some((key) => key.startsWith("MATERIAL:"))).toBe(false);
    const before = (await reminders()).length;
    const result = await remindOpenMaterial(main.orderId, jonas(), { dedupe: "hand:test-4", respectQuietHours: false });
    expect(result).toEqual({ sent: 0, open: 0, optedOut: 0, already: 0 });
    expect(await reminders()).toHaveLength(before);
  });
});

describe("Rückfragen", () => {
  it("eine Rückfrage an eine Kollegin bleibt intern: keine E-Mail an den Kunden, nichts im Portal", async () => {
    const task = await db.task.findFirstOrThrow({ where: { orderId: main.orderId, status: "TODO" }, orderBy: { sortOrder: "asc" } });
    const mailsBefore = await db.outboxMessage.count({ where: { orderId: main.orderId } });
    const query = await askQuery({ orderId: main.orderId, subject: "Welche Bildgröße für die Startseite?", body: "Reichen 1600 Pixel Breite?", toUserId: base.users.staff.id, taskId: task.id, blocksTaskId: task.id }, jonas());
    expect(query.toUserId).toBe(base.users.staff.id);
    expect(query.toContactId).toBeNull();
    expect(query.contextLabel).toBe(`Aufgabe: ${task.title}`);
    expect(await db.outboxMessage.count({ where: { orderId: main.orderId } })).toBe(mailsBefore);
    const link = `/auftraege/${main.orderId}/material#rueckfrage-${query.id}`;
    expect(await db.notification.count({ where: { userId: base.users.staff.id, link } })).toBe(1);
    // Die Aufgabe wartet, bis die Kollegin geantwortet hat – am Zug ist die Agentur.
    const blocker = (await openBlockers(db, { orderId: main.orderId })).find((b) => b.kind === "QUERY" && b.targetId === query.id);
    expect(blocker?.taskId).toBe(task.id);
    expect(blocker?.waitingOn).toBe("AGENCY");
    expect(blocker?.href).toBe(link);

    await answerQuery({ queryId: query.id, answer: "Ja, 1600 Pixel reichen." }, lea());
    // Die Antwort selbst löst die Blockierung – ohne dass der Aufrufer nachrechnen muss.
    expect((await openBlockers(db, { orderId: main.orderId })).some((b) => b.targetId === query.id)).toBe(false);
    expect((await db.blocker.findFirstOrThrow({ where: { queryId: query.id } })).resolvedAt).not.toBeNull();
    const entry = await db.activity.findFirstOrThrow({ where: { orderId: main.orderId, linkUrl: link } });
    expect(entry.visibility).toBe("INTERNAL");
    await expect(answerQuery({ queryId: query.id, answer: "Noch einmal." }, lea())).rejects.toThrow(/bereits beantwortet/);
  });

  it("eine Rückfrage an den Kunden nennt keine internen Aufgaben und geht per E-Mail hinaus", async () => {
    const task = await db.task.findFirstOrThrow({ where: { orderId: main.orderId, status: "TODO" }, orderBy: { sortOrder: "asc" } });
    const contact = main.customer.contacts.owner;
    const query = await askQuery({ orderId: main.orderId, subject: "Gehören Gewerbekunden zur Zielgruppe?", body: "Das ändert die Texte der Leistungsseite.", toContactId: contact.id, taskId: task.id, dueDate: new Date(Date.UTC(2030, 0, 15)) }, jonas());
    expect(query.contextLabel).toBeNull();
    const mails = await db.outboxMessage.findMany({ where: { templateKey: "query.asked", relatedId: query.id } });
    expect(mails).toHaveLength(1);
    expect(mails[0].toEmail).toBe(contact.email!.toLowerCase());
    expect(mails[0].bodyText).not.toContain(task.title);
    expect(mails[0].bodyText).toContain("15.01.2030");

    await answerQuery({ queryId: query.id, answer: "Ja, auch Hausverwaltungen." }, { userId: null, contactId: contact.id, label: `${contact.firstName} ${contact.lastName}` });
    const entry = await db.activity.findFirstOrThrow({ where: { orderId: main.orderId, linkUrl: `/auftraege/${main.orderId}/material#rueckfrage-${query.id}` } });
    expect(entry.visibility).toBe("CLIENT");
    expect(entry.authorContactId).toBe(contact.id);
  });

  it("Bezug und Empfänger müssen zum Auftrag gehören", async () => {
    const to = main.customer.contacts.owner.id;
    const count = await db.query.count({ where: { orderId: main.orderId } });
    await expect(askQuery({ orderId: main.orderId, subject: "x", body: "y", toUserId: "gibt-es-nicht" }, jonas())).rejects.toThrow(/gehört nicht zur Agentur/);
    await expect(askQuery({ orderId: main.orderId, subject: "x", body: "y", toContactId: to, materialRequestId: "fremd" }, jonas())).rejects.toThrow(/Material wurde nicht gefunden/);
    await expect(askQuery({ orderId: main.orderId, subject: "x", body: "y", toContactId: to, taskId: "fremd" }, jonas())).rejects.toThrow(/Aufgabe wurde nicht gefunden/);
    await expect(askQuery({ orderId: main.orderId, subject: "x", body: "y", toContactId: to, orderItemId: "fremd" }, jonas())).rejects.toThrow(/Leistung wurde nicht gefunden/);
    expect(await db.query.count({ where: { orderId: main.orderId } })).toBe(count);
  });
});

describe("Zugänge", () => {
  it("speichern Stand, Inhaber und Prüfung – aber niemals ein Passwort", async () => {
    const grant = await db.accessGrant.findFirstOrThrow({ where: { orderId: main.orderId, kind: "GOOGLE_ADS" } });
    const blockers = await db.blocker.count({ where: { accessGrantId: grant.id } });
    expect(blockers).toBeGreaterThan(0);
    const openOfGrant = async () => (await openBlockers(db, { orderId: main.orderId })).filter((b) => b.kind === "ACCESS" && b.targetId === grant.id).length;
    expect(await openOfGrant()).toBe(blockers);

    await expect(updateAccess({ accessGrantId: grant.id, status: "REQUESTED", notes: "Login: admin, Passwort: Sommer2026!" }, jonas())).rejects.toThrow(/Passwörter werden hier nicht gespeichert/);
    await expect(updateAccess({ accessGrantId: grant.id, status: "REQUESTED", externalId: "pw=geheim" }, jonas())).rejects.toThrow(/Passwörter werden hier nicht gespeichert/);
    const untouched = await db.accessGrant.findUniqueOrThrow({ where: { id: grant.id } });
    expect(untouched.status).toBe(grant.status);
    expect(untouched.notes).toBe(grant.notes);
    // Ein Hinweis, der das Wort nur erwähnt, ist erlaubt.
    await updateAccess({ accessGrantId: grant.id, status: grant.status, notes: "Kein Passwort nötig – der Kunde lädt uns als Verwalter ein." }, jonas());

    // Zuständig sein kann nur ein Kontakt dieses Kunden.
    await expect(updateAccess({ accessGrantId: grant.id, status: "REQUESTED", responsibleContactId: other.contacts.owner.id }, jonas())).rejects.toThrow(/gehört nicht zum Kunden/);

    const requested = await updateAccess({ accessGrantId: grant.id, status: "REQUESTED", ownerLabel: "Bisherige Agentur", responsibleContactId: main.customer.contacts.marketing.id, notes: "Herr Reuter lädt uns als Verwalter ein." }, jonas());
    expect(requested.requestedAt).not.toBeNull();
    expect(requested.lastCheckedAt).toBeNull();
    expect(requested.ownerLabel).toBe("Bisherige Agentur");
    expect(await openOfGrant()).toBe(blockers);

    const active = await updateAccess({ accessGrantId: grant.id, status: "ACTIVE", checked: true }, lea());
    expect(active.lastCheckedById).toBe(base.users.staff.id);
    expect(active.lastCheckedAt).not.toBeNull();
    // Die übrigen Angaben bleiben beim schnellen Schritt unberührt.
    expect(active.ownerLabel).toBe("Bisherige Agentur");
    expect(active.responsibleContactId).toBe(main.customer.contacts.marketing.id);
    expect(active.notes).toMatch(/Verwalter/);
    expect(await openOfGrant()).toBe(0);

    // Gestörter Zugriff hält die abhängige Arbeit wieder auf.
    await updateAccess({ accessGrantId: grant.id, status: "PROBLEM", checked: true }, lea());
    expect(await openOfGrant()).toBe(blockers);
    expect(await db.auditLog.count({ where: { action: "access.updated", entityId: grant.id } })).toBe(4);
  });
});

describe("Verlauf – Sichtbarkeit für den Kunden", () => {
  it("neue Einträge sind intern; sichtbar wird nur Geeignetes, bewusst und mit Protokoll", async () => {
    const note = await logActivity({ type: "DECISION", title: "Kontaktformular bleibt einspaltig", orderId: main.orderId, authorUserId: base.users.lead.id, authorLabel: base.users.lead.name });
    expect(note.visibility).toBe("INTERNAL");
    expect(note.publishedAt).toBeNull();
    const published = await publishActivity(note.id, jonas());
    expect(published.visibility).toBe("CLIENT");
    expect(published.publishedById).toBe(base.users.lead.id);
    expect(published.publishedAt).not.toBeNull();
    expect(await db.auditLog.count({ where: { action: "activity.published", entityId: note.id } })).toBe(1);
    // Wiederholen ändert nichts und schreibt kein zweites Protokoll.
    await publishActivity(note.id, lea());
    expect((await db.activity.findUniqueOrThrow({ where: { id: note.id } })).publishedById).toBe(base.users.lead.id);
    expect(await db.auditLog.count({ where: { action: "activity.published", entityId: note.id } })).toBe(1);

    const back = await unpublishActivity(note.id, jonas());
    expect(back.visibility).toBe("INTERNAL");
    expect(back.publishedAt).toBeNull();
    expect(await db.auditLog.count({ where: { action: "activity.unpublished", entityId: note.id } })).toBe(1);
  });

  it("Telefonnotizen, E-Mails und Einträge zu Rechnungen bleiben intern", async () => {
    const call = await logActivity({ type: "CALL", title: "Anruf von Frau Hofstetter", orderId: main.orderId, authorUserId: base.users.lead.id, authorLabel: base.users.lead.name });
    await expect(publishActivity(call.id, jonas())).rejects.toThrow(/bleiben intern/);
    const invoice = await logActivity({ type: "STATUS", title: "Rechnung ausgestellt", orderId: main.orderId, linkUrl: "/finanzen/rechnungen/abc", authorUserId: base.users.accounting.id, authorLabel: base.users.accounting.name });
    expect(isPublishableActivity(invoice)).toBe(false);
    await expect(publishActivity(invoice.id, jonas())).rejects.toThrow(/bleiben intern/);
    expect((await db.activity.findUniqueOrThrow({ where: { id: invoice.id } })).visibility).toBe("INTERNAL");
    expect(isPublishableActivity({ type: "CUSTOMER_REQUEST", linkUrl: null })).toBe(true);
    expect(isPublishableActivity({ type: "EMAIL_OUT", linkUrl: null })).toBe(false);
    // Einträge der Dateiablage folgen der Datei – sichtbar wird sie nur über ihre Veröffentlichung.
    expect(isPublishableActivity({ type: "FILE", linkUrl: `/auftraege/${main.orderId}/dateien?datei=abc` })).toBe(false);
    expect(isPublishableActivity({ type: "FILE", linkUrl: "/api/dateien/abc" })).toBe(false);
    expect(isPublishableActivity({ type: "FILE", linkUrl: `/auftraege/${main.orderId}/material#material-abc` })).toBe(true);
  });

  it("was der Kunde selbst geschrieben hat, lässt sich ihm nicht entziehen", async () => {
    const contact = main.customer.contacts.owner;
    const own = await logActivity({ type: "NOTE", title: "Rückmeldung zum Entwurf", orderId: main.orderId, authorContactId: contact.id, authorLabel: `${contact.firstName} ${contact.lastName}`, clientVisible: true });
    await expect(unpublishActivity(own.id, jonas())).rejects.toThrow(/selbst geschrieben/);
    expect((await db.activity.findUniqueOrThrow({ where: { id: own.id } })).visibility).toBe("CLIENT");
  });
});
