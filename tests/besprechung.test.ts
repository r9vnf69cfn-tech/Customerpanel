import { beforeAll, describe, expect, it } from "vitest";
import { addDays, isoDay, today as todayFn } from "@/lib/dates";
import { ActionError } from "@/lib/errors";
import { discardClientUpdate, publishClientUpdate, saveClientUpdate } from "@/server/client-updates";
import { addAgendaPoint, addOutcome, cancelMeeting, concludeMeeting, createMeeting, parseAgenda, parseOutcomes, prepareMeetingUpdate, removeOutcome, setAgendaPointDone, updateProtocol } from "@/server/meetings";
import type { BaseData } from "../prisma/seed/base";
import { actor, db, freshBase, mainOrder, type MainOrder } from "./helpers";

// Besprechungsmodus: Ergebnisse festhalten, abschließen (genau einmal), Protokoll, Kundenupdate.

let base: BaseData;
let main: MainOrder;
const today = todayFn();

beforeAll(async () => {
  base = await freshBase();
  main = await mainOrder(base);
});

async function planned(title: string, extra: { orderId?: string | null } = {}) {
  return createMeeting(
    { title, orderId: extra.orderId === undefined ? main.orderId : extra.orderId, day: today, time: "10:00", durationMinutes: 45, location: "Videotermin", userIds: [base.users.lead.id, base.users.staff.id], contactIds: [main.customer.contacts.owner.id], agenda: ["Leistungsseiten", "Referenzen", "Termin für den Launch"], customerVisible: true },
    actor(base.users.lead),
  );
}

describe("Besprechungsmodus", () => {
  it("hält Ergebnisse an Gesprächspunkten fest und prüft die Angaben", async () => {
    const meeting = await planned("Abstimmung Unterseiten");
    await setAgendaPointDone(meeting.id, 0, true);
    await addAgendaPoint(meeting.id, "Karriere-Seite");
    await expect(addAgendaPoint(meeting.id, "Karriere-Seite")).rejects.toThrow(/gibt es schon/);
    await expect(setAgendaPointDone(meeting.id, 9, true)).rejects.toBeInstanceOf(ActionError);

    const decision = await addOutcome(meeting.id, { kind: "DECISION", text: " Start mit drei Leistungen ", topic: "Leistungsseiten" });
    expect(decision).toMatchObject({ kind: "DECISION", text: "Start mit drei Leistungen", topic: "Leistungsseiten", assigneeId: null, dueDate: null });
    const task = await addOutcome(meeting.id, { kind: "TASK", text: "Texte gegenlesen", topic: "Leistungsseiten", assigneeId: base.users.staff.id, dueDate: addDays(today, 6) });
    expect(task).toMatchObject({ assigneeName: "Lea Sommer", dueDate: isoDay(addDays(today, 6)) });
    // Ein unbekannter Gesprächspunkt wird nicht übernommen, eine Zusage braucht einen Termin.
    expect((await addOutcome(meeting.id, { kind: "NOTE", text: "Kundin ist ab dem 21. im Urlaub", topic: "Gibt es nicht" })).topic).toBeNull();
    await expect(addOutcome(meeting.id, { kind: "COMMITMENT", text: "Referenzliste schicken" })).rejects.toThrow(/braucht einen Termin/);
    await expect(addOutcome(meeting.id, { kind: "TASK", text: "  " })).rejects.toBeInstanceOf(ActionError);
    const extra = await addOutcome(meeting.id, { kind: "NOTE", text: "Versehentlich notiert" });
    await removeOutcome(meeting.id, extra.id);

    const stored = await db.meeting.findUniqueOrThrow({ where: { id: meeting.id } });
    expect(parseAgenda(stored.agenda).map((p) => [p.title, p.done])).toEqual([["Leistungsseiten", true], ["Referenzen", false], ["Termin für den Launch", false], ["Karriere-Seite", false]]);
    expect(parseOutcomes(stored.outcomes).map((o) => o.kind)).toEqual(["DECISION", "TASK", "NOTE"]);
    // Vor dem Abschluss ist nichts entstanden.
    expect(await db.task.count({ where: { sourceType: "MEETING" } })).toBe(0);
  });

  it("legt beim Abschluss Aufgaben, Zusagen und Entscheidungen genau einmal an und erzeugt Protokoll und Entwurf", async () => {
    const meeting = await db.meeting.findFirstOrThrow({ where: { title: "Abstimmung Unterseiten" } });
    await addOutcome(meeting.id, { kind: "COMMITMENT", text: "Referenzliste schicken", topic: "Referenzen", assigneeId: base.users.lead.id, dueDate: addDays(today, 3) });
    const who = actor(base.users.lead);
    const mailsBefore = await db.outboxMessage.count();

    const first = await concludeMeeting(meeting.id, { clientUpdate: true }, who);
    expect(first.fresh).toBe(true);
    expect(first.meeting.status).toBe("HELD");
    const second = await concludeMeeting(meeting.id, { clientUpdate: true }, who);
    expect(second.fresh).toBe(false);

    const tasks = await db.task.findMany({ where: { sourceType: "MEETING", sourceId: { startsWith: `${meeting.id}:` } } });
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ title: "Texte gegenlesen", orderId: main.orderId, assigneeId: base.users.staff.id, dueDate: addDays(today, 6) });
    const commitments = await db.activity.findMany({ where: { orderId: main.orderId, type: "COMMITMENT", title: "Referenzliste schicken" } });
    expect(commitments).toHaveLength(1);
    expect(commitments[0]).toMatchObject({ ownerUserId: base.users.lead.id, dueDate: addDays(today, 3), visibility: "INTERNAL", linkUrl: `/kalender/termin/${meeting.id}` });
    expect(await db.activity.count({ where: { orderId: main.orderId, type: "DECISION", title: "Start mit drei Leistungen" } })).toBe(1);
    expect(await db.activity.count({ where: { orderId: main.orderId, type: "MEETING", title: "Besprechung gehalten: Abstimmung Unterseiten" } })).toBe(1);
    // Die zuständige Person erfährt von ihrer Aufgabe.
    expect(await db.notification.count({ where: { userId: base.users.staff.id, title: "Neue Aufgabe: Texte gegenlesen" } })).toBe(1);

    const outcomes = parseOutcomes(first.meeting.outcomes);
    expect(outcomes.find((o) => o.kind === "TASK")?.taskId).toBe(tasks[0].id);
    expect(outcomes.find((o) => o.kind === "COMMITMENT")?.activityId).toBe(commitments[0].id);
    expect(outcomes.find((o) => o.kind === "NOTE")).toMatchObject({ taskId: null, activityId: null });

    const protocol = first.meeting.protocol;
    expect(protocol).toContain("Besprechung: Abstimmung Unterseiten");
    expect(protocol).toContain("1. Leistungsseiten\n   – Entscheidung: Start mit drei Leistungen\n   – Aufgabe: Texte gegenlesen (Lea Sommer, bis ");
    expect(protocol).toContain("2. Referenzen – nicht besprochen");
    expect(protocol).toContain("Weitere Ergebnisse\n– Notiz: Kundin ist ab dem 21. im Urlaub");
    expect(protocol).toContain("Marlene Hofstetter (Lindgrün Garten- und Landschaftsbau GmbH); ");

    // Das Kundenupdate ist ein Entwurf: nichts im Portal, keine E-Mail, keine internen Notizen.
    const update = await db.clientUpdate.findUniqueOrThrow({ where: { id: first.meeting.clientUpdateId! } });
    expect(update).toMatchObject({ status: "DRAFT", kind: "MEETING", orderId: main.orderId, publishedAt: null });
    expect(update.body).toContain("Entschieden\n– Start mit drei Leistungen");
    expect(update.body).toContain("Das übernehmen wir\n– Texte gegenlesen (bis ");
    expect(update.body).toContain("Offen geblieben\n– Referenzen");
    expect(update.body).not.toContain("Urlaub");
    expect(await db.clientUpdate.count()).toBe(1);
    expect(await db.activity.count({ where: { orderId: main.orderId, visibility: "CLIENT", title: update.title } })).toBe(0);
    expect(await db.outboxMessage.count({ where: { relatedType: "ClientUpdate" } })).toBe(0);
    expect(await db.outboxMessage.count()).toBe(mailsBefore);

    // Nach dem Abschluss lässt sich nichts mehr ergänzen.
    await expect(addOutcome(meeting.id, { kind: "NOTE", text: "Nachtrag" })).rejects.toThrow(/bereits abgeschlossen/);
    await expect(setAgendaPointDone(meeting.id, 1, true)).rejects.toThrow(/bereits abgeschlossen/);
    await expect(cancelMeeting(meeting.id, "", who)).rejects.toBeInstanceOf(ActionError);
  });

  it("hält Änderungen am Protokoll mit vorherigem Text fest", async () => {
    const meeting = await db.meeting.findFirstOrThrow({ where: { title: "Abstimmung Unterseiten" } });
    const who = actor(base.users.lead);
    await updateProtocol(meeting.id, `${meeting.protocol}\n\nNachtrag: Der Launch-Termin folgt.`, who);
    const log = await db.auditLog.findFirst({ where: { entityId: meeting.id, action: "meeting.protocol_edited" } });
    expect((log?.before as { protocol: string }).protocol).toBe(meeting.protocol);
    expect((log?.after as { protocol: string }).protocol).toContain("Nachtrag: Der Launch-Termin folgt.");
    await expect(updateProtocol(meeting.id, "   ", who)).rejects.toBeInstanceOf(ActionError);
    // Unveränderter Text erzeugt keinen weiteren Protokolleintrag.
    await updateProtocol(meeting.id, `${meeting.protocol}\n\nNachtrag: Der Launch-Termin folgt.`, who);
    expect(await db.auditLog.count({ where: { entityId: meeting.id, action: "meeting.protocol_edited" } })).toBe(1);
  });

  it("veröffentlicht das Kundenupdate nur bewusst – einmal, mit Verlaufseintrag und E-Mail an Portalkontakte", async () => {
    const meeting = await db.meeting.findFirstOrThrow({ where: { title: "Abstimmung Unterseiten" } });
    const who = actor(base.users.lead);
    const updateId = meeting.clientUpdateId!;
    await expect(saveClientUpdate(updateId, { title: " ", body: "Text" }, who)).rejects.toBeInstanceOf(ActionError);
    const saved = await saveClientUpdate(updateId, { title: "Zusammenfassung unserer Abstimmung", body: "Guten Tag,\n\nwir starten mit drei Leistungsseiten.\n\nViele Grüße\nJonas Meier" }, who);
    expect(saved.status).toBe("DRAFT");

    const portalContacts = await db.orderContact.count({ where: { orderId: main.orderId, portalAccess: true, contact: { archivedAt: null, email: { not: null } } } });
    expect(portalContacts).toBeGreaterThan(0);
    const published = await publishClientUpdate(updateId, who);
    expect(published).toMatchObject({ status: "PUBLISHED", publishedById: base.users.lead.id });
    await publishClientUpdate(updateId, who);

    const entries = await db.activity.findMany({ where: { orderId: main.orderId, title: "Zusammenfassung unserer Abstimmung" } });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ type: "MEETING", visibility: "CLIENT", linkUrl: null });
    expect(entries[0].body).toContain("wir starten mit drei Leistungsseiten");
    const mails = await db.outboxMessage.findMany({ where: { relatedType: "ClientUpdate", relatedId: updateId } });
    expect(mails).toHaveLength(portalContacts);
    expect(mails[0].subject).toContain("Zusammenfassung unserer Abstimmung");
    expect(mails[0].bodyText).toContain(`/portal/auftraege/${main.orderId}`);
    expect(await db.auditLog.count({ where: { entityId: updateId, action: "client_update.published" } })).toBe(1);

    // Veröffentlichtes bleibt, wie der Kunde es erhalten hat.
    await expect(saveClientUpdate(updateId, { title: "Neu", body: "Neu" }, who)).rejects.toThrow(/bereits veröffentlicht/);
    await expect(discardClientUpdate(updateId, who)).rejects.toBeInstanceOf(ActionError);
  });

  it("bereitet ein Kundenupdate nachträglich vor und verwirft Entwürfe", async () => {
    const who = actor(base.users.lead);
    const meeting = await planned("Kurzabstimmung Bilder");
    await expect(prepareMeetingUpdate(meeting.id, who)).rejects.toThrow(/erst nach der Besprechung/);
    const held = await concludeMeeting(meeting.id, { clientUpdate: false }, who);
    expect(held.meeting.clientUpdateId).toBeNull();
    expect(held.meeting.protocol).toContain("1. Leistungsseiten – nicht besprochen");

    const withDraft = await prepareMeetingUpdate(meeting.id, who);
    expect(withDraft.clientUpdateId).not.toBeNull();
    expect((await prepareMeetingUpdate(meeting.id, who)).clientUpdateId).toBe(withDraft.clientUpdateId);
    await discardClientUpdate(withDraft.clientUpdateId!, who);
    expect((await db.meeting.findUniqueOrThrow({ where: { id: meeting.id } })).clientUpdateId).toBeNull();
    expect(await db.clientUpdate.count({ where: { id: withDraft.clientUpdateId! } })).toBe(0);
    expect(await discardClientUpdate(withDraft.clientUpdateId!, who)).toBeNull();
  });

  it("führt interne Besprechungen ohne Auftrag: Aufgabe und Zusage entstehen, kein Kundenupdate", async () => {
    const who = actor(base.users.lead);
    const meeting = await createMeeting({ title: "Wochenplanung", day: today, time: "09:00", durationMinutes: 30, userIds: [base.users.lead.id], agenda: [] }, who);
    await addOutcome(meeting.id, { kind: "TASK", text: "Vorlage für Angebote überarbeiten", assigneeId: base.users.lead.id });
    await addOutcome(meeting.id, { kind: "DECISION", text: "Freitags keine Kundentermine" });
    await addOutcome(meeting.id, { kind: "COMMITMENT", text: "Urlaubsplan abstimmen", dueDate: addDays(today, 5) });
    const held = await concludeMeeting(meeting.id, { clientUpdate: true }, who);
    expect(held.meeting.clientUpdateId).toBeNull();
    expect(await db.task.count({ where: { sourceType: "MEETING", sourceId: { startsWith: `${meeting.id}:` }, orderId: null } })).toBe(1);
    // Zusagen ohne zuständige Person gehören der Person, die abschließt.
    expect(await db.activity.count({ where: { type: "COMMITMENT", title: "Urlaubsplan abstimmen", ownerUserId: base.users.lead.id, orderId: null } })).toBe(1);
    // Ohne Vorgang gibt es keinen Verlauf – die Entscheidung steht im Protokoll.
    expect(await db.activity.count({ where: { type: "DECISION", title: "Freitags keine Kundentermine" } })).toBe(0);
    expect(held.meeting.protocol).toContain("Ergebnisse\n– Aufgabe: Vorlage für Angebote überarbeiten (Jonas Meier)\n– Entscheidung: Freitags keine Kundentermine");
    await expect(prepareMeetingUpdate(meeting.id, who)).rejects.toThrow(/braucht einen Auftrag/);
  });
});
