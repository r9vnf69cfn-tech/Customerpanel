import { beforeAll, describe, expect, it } from "vitest";
import { ActionError } from "@/lib/errors";
import type { RoleKey } from "@/lib/permissions";
import type { SessionUser } from "@/lib/session";
import { assignInboundEmail, discardInboundEmail, htmlToText, inboundScopeFor, orderNumbersIn, parseCandidates, receiveInboundEmail, restoreInboundEmail } from "@/server/inbound";
import type { BaseData } from "../prisma/seed/base";
import { db, freshBase, mainOrder, type MainOrder } from "./helpers";

let base: BaseData;
let main: MainOrder;
let orderNumber: string;
let contactEmail: string;

async function sessionUser(slot: keyof BaseData["users"]): Promise<SessionUser> {
  const u = await db.user.findUniqueOrThrow({ where: { id: base.users[slot].id } });
  return { id: u.id, name: u.name, email: u.email, role: u.role as RoleKey, title: u.title, extraPermissions: u.extraPermissions, deniedPermissions: u.deniedPermissions, twoFactorEnabled: !!u.twoFactorEnabled, contactId: null, companyId: null, uiPrefs: {} };
}

const emailActivities = () => db.activity.findMany({ where: { type: "EMAIL_IN", orderId: main.orderId } });

beforeAll(async () => {
  base = await freshBase();
  main = await mainOrder(base);
  orderNumber = (await db.order.findUniqueOrThrow({ where: { id: main.orderId } })).number;
  const contact = await db.orderContact.findFirstOrThrow({ where: { orderId: main.orderId, contact: { email: { not: null } } }, include: { contact: true } });
  contactEmail = contact.contact.email!;
});

describe("Eingehende E-Mails", () => {
  it("erkennt Auftragsnummern und macht aus HTML lesbaren Text", () => {
    expect(orderNumbersIn("AW: AU-2026-0002 Logo und au-2026-0002")).toEqual(["AU-2026-0002"]);
    expect(htmlToText("<p>Hallo<br>Welt</p><script>alert(1)</script><div>Gruß &amp; Dank</div>")).toBe("Hallo\nWelt\nGruß & Dank");
  });

  it("bekannter Absender mit genau einem laufenden Auftrag: wird interner Verlaufseintrag", async () => {
    const { email, duplicate } = await receiveInboundEmail({ messageId: "<m1@lindgruen.example>", from: contactEmail.toUpperCase(), fromName: "Martina Hofstetter", subject: "Logo kommt morgen", text: "Guten Tag,\ndas Logo schicke ich morgen.", receivedAt: new Date("2026-12-03T09:15:00.000Z") });
    expect(duplicate).toBe(false);
    expect(email.status).toBe("ASSIGNED");
    expect(email.orderId).toBe(main.orderId);
    expect(email.fromEmail).toBe(contactEmail.toLowerCase());
    const activities = await emailActivities();
    expect(activities).toHaveLength(1);
    expect(activities[0]).toMatchObject({ id: email.activityId, visibility: "INTERNAL", title: "E-Mail: Logo kommt morgen", companyId: main.customer.company.id });
    expect(activities[0].publishedAt).toBeNull();
    expect(activities[0].authorContactId).toBe(email.contactId);
  });

  it("dieselbe Nachricht ein zweites Mal – nacheinander oder gleichzeitig – legt nichts doppelt an", async () => {
    const again = await receiveInboundEmail({ messageId: "<m1@lindgruen.example>", from: contactEmail, subject: "Logo kommt morgen", text: "…" });
    expect(again.duplicate).toBe(true);
    expect(await db.inboundEmail.count({ where: { messageId: "<m1@lindgruen.example>" } })).toBe(1);
    expect(await emailActivities()).toHaveLength(1);

    const input = { messageId: "<m2@lindgruen.example>", from: contactEmail, subject: `AW: ${orderNumber} Texte`, text: "Die Texte sind fertig." };
    const both = await Promise.all([receiveInboundEmail(input), receiveInboundEmail(input)]);
    expect(both.map((r) => r.email.id)[0]).toBe(both.map((r) => r.email.id)[1]);
    expect(both.filter((r) => !r.duplicate)).toHaveLength(1);
    expect(await db.inboundEmail.count({ where: { messageId: "<m2@lindgruen.example>" } })).toBe(1);
    expect(await emailActivities()).toHaveLength(2);
  });

  it("unbekannter Absender bleibt zu prüfen – mit Vorschlag aus dem Betreff, ohne Verlaufseintrag", async () => {
    const { email } = await receiveInboundEmail({ messageId: "<m3@fremd.example>", from: "info@druckerei-fremd.example", subject: `Angebot zu ${orderNumber}`, html: "<p>Unser Angebot im Anhang.</p>" });
    expect(email.status).toBe("NEEDS_REVIEW");
    expect(email.orderId).toBeNull();
    expect(email.activityId).toBeNull();
    expect(email.bodyText).toBe("Unser Angebot im Anhang.");
    expect(parseCandidates(email.candidates).map((c) => c.orderId)).toEqual([main.orderId]);
    expect(await emailActivities()).toHaveLength(2);
    const spam = await receiveInboundEmail({ messageId: "<m4@fremd.example>", from: "newsletter@werbung.example", subject: "Jetzt sparen", text: "…" });
    expect(parseCandidates(spam.email.candidates)).toEqual([]);
    await expect(receiveInboundEmail({ messageId: "<m5@x.example>", from: "kein-absender", subject: "x", text: "x" })).rejects.toBeInstanceOf(ActionError);
  });

  it("zuordnen erzeugt genau einen Verlaufseintrag; verwerfen und zurückholen sind nachvollziehbar", async () => {
    const owner = await sessionUser("owner");
    const scope = await inboundScopeFor(owner);
    const pending = await db.inboundEmail.findUniqueOrThrow({ where: { messageId: "<m3@fremd.example>" } });
    const first = await assignInboundEmail({ id: pending.id, orderId: main.orderId }, owner, scope);
    expect(first.changed).toBe(true);
    expect(first.email).toMatchObject({ status: "ASSIGNED", orderId: main.orderId, assignedById: owner.id });
    const second = await assignInboundEmail({ id: pending.id, orderId: main.orderId }, owner, scope);
    expect(second.changed).toBe(false);
    expect(await emailActivities()).toHaveLength(3);
    // Zugeordnetes lässt sich nicht mehr verwerfen.
    await expect(discardInboundEmail({ id: pending.id }, owner, scope)).rejects.toThrow(/bereits einem Auftrag zugeordnet/);

    const spam = await db.inboundEmail.findUniqueOrThrow({ where: { messageId: "<m4@fremd.example>" } });
    await discardInboundEmail({ id: spam.id }, owner, scope);
    await discardInboundEmail({ id: spam.id }, owner, scope);
    expect((await db.inboundEmail.findUniqueOrThrow({ where: { id: spam.id } })).status).toBe("DISCARDED");
    await restoreInboundEmail({ id: spam.id }, owner, scope);
    expect((await db.inboundEmail.findUniqueOrThrow({ where: { id: spam.id } })).status).toBe("NEEDS_REVIEW");
    expect(await db.auditLog.count({ where: { entityType: "InboundEmail", entityId: spam.id } })).toBe(2);
  });

  it("sichtbar nur mit Zugriff auf den Auftrag: ein Freelancer ohne Auftrag sieht nichts und kann nichts zuordnen", async () => {
    const freelancer = await sessionUser("freelancer");
    const scope = await inboundScopeFor(freelancer);
    expect(await db.inboundEmail.count({ where: scope })).toBe(0);
    const spam = await db.inboundEmail.findUniqueOrThrow({ where: { messageId: "<m4@fremd.example>" } });
    await expect(assignInboundEmail({ id: spam.id, orderId: main.orderId }, freelancer, scope)).rejects.toThrow(/nicht gefunden/);
    await expect(discardInboundEmail({ id: spam.id }, freelancer, scope)).rejects.toThrow(/nicht gefunden/);
    // Mit Freischaltung für den Auftrag: die zugeordneten E-Mails dieses Auftrags, nicht die unzugeordneten.
    await db.orderMember.create({ data: { orderId: main.orderId, userId: freelancer.id } });
    const visible = await db.inboundEmail.findMany({ where: await inboundScopeFor(freelancer) });
    expect(visible.length).toBe(3);
    expect(visible.every((e) => e.orderId === main.orderId)).toBe(true);
    // Die Mitarbeit sieht alle Aufträge und damit auch, was noch zuzuordnen ist.
    expect(await db.inboundEmail.count({ where: await inboundScopeFor(await sessionUser("staff")) })).toBe(4);
  });
});
