import { beforeAll, describe, expect, it } from "vitest";
import type { RoleKey } from "@/lib/permissions";
import type { SessionUser } from "@/lib/session";
import { logActivity } from "@/server/activity";
import { setOrderMember } from "@/server/order-admin";
import { searchAll } from "@/server/search";
import type { BaseData } from "../prisma/seed/base";
import { createCustomer, SECOND_CUSTOMER, type Customer } from "../prisma/seed/scenario";
import { actor, freshBase, mainOrder, type MainOrder } from "./helpers";

// Die globale Suche zeigt nur, was der Benutzer auch öffnen dürfte.

let base: BaseData;
let main: MainOrder;
let other: Customer;

function sessionUser(slot: keyof BaseData["users"], role: RoleKey): SessionUser {
  const u = base.users[slot];
  return { id: u.id, name: u.name, email: u.email, role, title: null, extraPermissions: [], deniedPermissions: [], twoFactorEnabled: false, contactId: null, companyId: null, uiPrefs: {} };
}

const keys = (groups: Awaited<ReturnType<typeof searchAll>>) => groups.map((g) => g.key);
const ids = (groups: Awaited<ReturnType<typeof searchAll>>, key: string) => groups.find((g) => g.key === key)?.hits.map((h) => h.id) ?? [];

beforeAll(async () => {
  base = await freshBase();
  main = await mainOrder(base);
  other = await createCustomer({ ...SECOND_CUSTOMER, accountManagerId: base.users.lead.id });
});

describe("Globale Suche", () => {
  it("findet für die Inhaberin Kunden, Ansprechpartner, Auftrag und Angebot", async () => {
    const owner = sessionUser("owner", "OWNER");
    const groups = await searchAll(owner, "Lindgrün");
    expect(keys(groups)).toEqual(expect.arrayContaining(["kunden", "auftraege", "angebote"]));
    expect(ids(groups, "kunden")).toEqual([main.customer.company.id]);
    expect(ids(groups, "auftraege")).toEqual([main.orderId]);
    expect(ids(await searchAll(owner, "marlene hofstetter"), "kontakte")).toEqual([main.customer.contacts.owner.id]);
    const second = await searchAll(owner, "Morgenrot");
    expect(ids(second, "kunden")).toEqual([other.company.id]);
  });

  it("findet Entscheidungen aus Aufträgen auch mit vollem Zugriff", async () => {
    // Ein leerer Zugriffsfilter (voller Zugriff) darf in der ODER-Verknüpfung nicht als „nie“ zählen.
    await logActivity({ type: "DECISION", title: "Startseite ohne Bildlauf", body: "Entschieden im Kickoff.", orderId: main.orderId, authorUserId: base.users.lead.id, authorLabel: "Jonas Meier" });
    await logActivity({ type: "DECISION", title: "Bildlauf nur auf der Referenzseite", companyId: main.customer.company.id, authorUserId: base.users.lead.id, authorLabel: "Jonas Meier" });
    const groups = await searchAll(sessionUser("owner", "OWNER"), "Bildlauf");
    expect(groups.find((g) => g.key === "entscheidungen")?.hits).toHaveLength(2);
    // Ohne Zugriff auf den Auftrag bleibt beides verborgen.
    expect(await searchAll(sessionUser("freelancer", "FREELANCER"), "Bildlauf")).toEqual([]);
  });

  it("zeigt freien Mitarbeitenden nichts außerhalb ihres Auftrags", async () => {
    const freelancer = sessionUser("freelancer", "FREELANCER");
    expect(await searchAll(freelancer, "Lindgrün")).toEqual([]);
    expect(await searchAll(freelancer, "Morgenrot")).toEqual([]);

    await setOrderMember({ orderId: main.orderId, userId: freelancer.id, role: "Umsetzung" }, actor(base.users.owner));
    const groups = await searchAll(freelancer, "Lindgrün");
    expect(ids(groups, "auftraege")).toEqual([main.orderId]);
    expect(ids(groups, "kunden")).toEqual([main.customer.company.id]);
    // Angebote und Rechnungen bleiben ohne Vertriebs- und Finanzrecht verborgen.
    expect(keys(groups)).not.toContain("angebote");
    expect(keys(groups)).not.toContain("rechnungen");
    // Der zweite Kunde bleibt unsichtbar.
    expect(await searchAll(freelancer, "Morgenrot")).toEqual([]);
  });

  it("liefert Kundenkontakten und zu kurzen Anfragen nichts", async () => {
    const client: SessionUser = { ...sessionUser("owner", "CLIENT"), contactId: main.customer.contacts.owner.id, companyId: main.customer.company.id };
    expect(await searchAll(client, "Lindgrün")).toEqual([]);
    expect(await searchAll(sessionUser("owner", "OWNER"), "L")).toEqual([]);
  });

  it("begrenzt die Treffer je Gruppe und meldet weitere", async () => {
    const groups = await searchAll(sessionUser("owner", "OWNER"), "example", 2);
    const contacts = groups.find((g) => g.key === "kontakte");
    expect(contacts?.hits.length).toBe(2);
    expect(contacts?.more).toBe(true);
  });
});
