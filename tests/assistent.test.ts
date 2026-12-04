import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { addDays, day, isoDay, today as todayFn } from "@/lib/dates";
import { ActionError } from "@/lib/errors";
import type { RoleKey } from "@/lib/permissions";
import type { SessionUser } from "@/lib/session";
import { completeCommitment, logActivity } from "@/server/activity";
import { meetingBriefing } from "@/server/assistant/briefing";
import { closingHints } from "@/server/assistant/closing";
import { resolveContext } from "@/server/assistant/context";
import { adoptChangeSuggestion, adoptTaskSuggestion, findDueDate, suggestFromNotes } from "@/server/assistant/notes";
import { customerPromises } from "@/server/assistant/promises";
import { assistantConfigured, assistantProvider, setAssistantProvider, type AssistantRequest } from "@/server/assistant/provider";
import { isVagueTitle, startCheck } from "@/server/assistant/start-check";
import { buildMaterial, summarize } from "@/server/assistant/summary";
import { addOutcome, concludeMeeting, createMeeting } from "@/server/meetings";
import { createManualOrder, setOrderContact, setOrderMember } from "@/server/order-admin";
import { createOrderTask } from "@/server/tasks";
import type { BaseData } from "../prisma/seed/base";
import { SECOND_CUSTOMER, createCustomer, type Customer } from "../prisma/seed/scenario";
import { actor, db, freshBase, mainOrder, type MainOrder } from "./helpers";

// Assistent: regelbasierte Zusammenstellungen mit Quellen, dieselben Rechte wie die Oberfläche,
// Vorschläge erst nach bewusster Übernahme, KI-Anbieter nur mit Schlüssel und nur mit erlaubten Daten.

let base: BaseData;
let main: MainOrder;
let other: Customer;
let otherOrderId: string;
const today = todayFn();
const AMOUNT = /\d[\d.]*,\d{2}\s?€/;

const as = (slot: keyof BaseData["users"], role: RoleKey): SessionUser => ({ id: base.users[slot].id, name: base.users[slot].name, email: base.users[slot].email, role, title: null, extraPermissions: [], deniedPermissions: [], twoFactorEnabled: false, contactId: null, companyId: null, uiPrefs: {} });
const lead = () => as("lead", "PROJECT_LEAD");
const staff = () => as("staff", "STAFF");
const freelancer = () => as("freelancer", "FREELANCER");
const texts = (groups: { entries: { text: string; detail: string | null; cents: number | null }[] }[]) => groups.flatMap((g) => g.entries);

beforeAll(async () => {
  base = await freshBase();
  main = await mainOrder(base);
  other = await createCustomer({ ...SECOND_CUSTOMER, accountManagerId: base.users.owner.id });
  const created = await createManualOrder({ companyId: other.company.id, title: "Website für den zweiten Kunden", startDate: today, leadUserId: base.users.owner.id, items: [{ serviceId: base.services["website"].id }] }, actor(base.users.owner));
  otherOrderId = created.id;
  await setOrderMember({ orderId: main.orderId, userId: base.users.freelancer.id, role: "Entwicklung" }, actor(base.users.lead));

  await logActivity({ type: "COMMITMENT", title: "Zwischenstand zeigen", body: "Zugesagt: Vorschau-Link, Nachlass von 200,00 € auf die Karriere-Seite.", orderId: main.orderId, authorUserId: base.users.lead.id, authorLabel: base.users.lead.name, ownerUserId: base.users.lead.id, dueDate: addDays(today, 4) });
  await logActivity({ type: "COMMITMENT", title: "Angebot für Fotos nachreichen", orderId: main.orderId, authorUserId: base.users.lead.id, ownerUserId: base.users.staff.id, dueDate: addDays(today, -3) });
  const doneOne = await logActivity({ type: "COMMITMENT", title: "Zugang zum Testsystem schicken", orderId: main.orderId, authorUserId: base.users.lead.id, dueDate: addDays(today, -10) });
  await completeCommitment(doneOne.id, actor(base.users.lead));
  await logActivity({ type: "DECISION", title: "Seitenstruktur bestätigt", body: "Sechs Seiten, Karriere-Seite ist nicht enthalten.", orderId: main.orderId, authorUserId: base.users.lead.id, clientVisible: true });
  await logActivity({ type: "CUSTOMER_REQUEST", title: "Kundenwunsch: zusätzliche Karriere-Seite", body: "Budget laut Kundin höchstens 480,00 €.", orderId: main.orderId, authorUserId: base.users.lead.id });
  await logActivity({ type: "COMMITMENT", title: "Geheime Zusage an den zweiten Kunden", body: "Nur für den zweiten Kunden.", orderId: otherOrderId, authorUserId: base.users.owner.id, dueDate: addDays(today, 2) });
});

afterEach(() => setAssistantProvider(undefined));

describe("Assistent – Zugriff", () => {
  it("lädt Kunde und Aufträge nur im Rahmen der eigenen Rechte", async () => {
    const full = await resolveContext(lead(), { companyId: main.customer.company.id });
    expect(full).toMatchObject({ full: true, order: null });
    expect(full!.focusIds).toEqual([main.orderId]);
    // Freelancer: sieht seinen Auftrag, aber weder den fremden Auftrag noch den fremden Kunden.
    const own = await resolveContext(freelancer(), { orderId: main.orderId });
    expect(own).toMatchObject({ full: false });
    expect(own!.order!.id).toBe(main.orderId);
    expect(await resolveContext(freelancer(), { orderId: otherOrderId })).toBeNull();
    expect(await resolveContext(freelancer(), { companyId: other.company.id })).toBeNull();
    expect(await startCheck(freelancer(), otherOrderId)).toBeNull();
    expect(await closingHints(freelancer(), otherOrderId)).toBeNull();
    // Eine fremde Auftrags-ID zusammen mit dem eigenen Kunden hilft nicht.
    expect(await resolveContext(freelancer(), { orderId: otherOrderId, companyId: main.customer.company.id })).toBeNull();
  });
});

describe("Assistent – Was haben wir versprochen?", () => {
  it("listet Zusagen, Umfang, Termine und Entscheidungen mit Quelle", async () => {
    const ctx = (await resolveContext(lead(), { orderId: main.orderId }))!;
    const digest = await customerPromises(lead(), ctx, today);
    const group = (key: string) => digest.groups.find((g) => g.key === key)!;
    const open = group("zusagen-offen").entries;
    expect(open.map((e) => e.text)).toEqual(["Angebot für Fotos nachreichen", "Zwischenstand zeigen"]);
    expect(open[0]).toMatchObject({ tone: "bad", note: `überfällig · zuständig: ${base.users.staff.name}` });
    expect(open[1].detail).toContain("200,00 €");
    expect(isoDay(open[1].day!)).toBe(isoDay(addDays(today, 4)));
    expect(open[1].source.href).toMatch(new RegExp(`^/auftraege/${main.orderId}/verlauf\\?eintrag=(\\w+)#eintrag-\\1$`));
    expect(group("zusagen-erledigt").entries.map((e) => e.text)).toEqual(["Zugang zum Testsystem schicken"]);
    expect(group("zusagen-erledigt").entries[0].note).toMatch(/^erledigt am /);

    const scope = group("umfang").entries;
    const website = scope.find((e) => e.text === "Website mit sechs Unterseiten")!;
    expect(website.cents).toBe(480000);
    expect(website.detail).toContain("2 Korrekturrunden enthalten");
    expect(website.source.href).toMatch(/^\/vertrieb\/angebote\//);
    expect(scope.find((e) => e.text.startsWith("Werbebudget"))!.detail).toContain("zahlt der Kunde direkt");
    expect(group("entscheidungen").entries.map((e) => e.text)).toContain("Seitenstruktur bestätigt");
    expect(group("termine").entries.length).toBeGreaterThan(1);
    // Jede Zeile nennt eine Quelle innerhalb der Anwendung.
    for (const entry of digest.groups.flatMap((g) => g.entries)) expect(entry.source.href).toMatch(/^\/(auftraege|kunden|vertrieb|kalender)\//);
    // Nichts vom zweiten Kunden.
    expect(JSON.stringify(digest)).not.toContain("Geheime Zusage");
  });

  it("zeigt Mitarbeit und Freelancer dieselben Vorgänge ohne Beträge und ohne Links in den Vertrieb", async () => {
    for (const who of [staff(), freelancer()]) {
      const ctx = (await resolveContext(who, { orderId: main.orderId }))!;
      const digest = await customerPromises(who, ctx, today);
      const all = texts(digest.groups);
      expect(all.every((e) => e.cents === null)).toBe(true);
      expect(JSON.stringify(digest)).not.toMatch(AMOUNT);
      const open = digest.groups.find((g) => g.key === "zusagen-offen")!.entries;
      expect(open.find((e) => e.text === "Zwischenstand zeigen")!.detail).toContain("(Betrag)");
      expect(digest.groups.flatMap((g) => g.entries).some((e) => e.source.href.startsWith("/vertrieb") || e.source.href.startsWith("/finanzen"))).toBe(false);
      expect(digest.groups.find((g) => g.key === "umfang")!.entries.find((e) => e.text === "Website mit sechs Unterseiten")!.source.href).toBe(`/auftraege/${main.orderId}/umfang`);
    }
    // Wer den Kunden ganz sieht, bekommt auch Einträge ohne Auftrag (hier: Angebot angenommen) – der Freelancer nicht.
    const leadCtx = (await resolveContext(lead(), { companyId: main.customer.company.id }))!;
    const freeCtx = (await resolveContext(freelancer(), { companyId: main.customer.company.id }))!;
    const count = async (who: SessionUser, ctx: typeof leadCtx) => (await customerPromises(who, ctx, today)).groups.find((g) => g.key === "entscheidungen")!.entries.length;
    expect(await count(lead(), leadCtx)).toBeGreaterThan(await count(freelancer(), freeCtx));
  });

  it("nimmt Entscheidungen aus Besprechungen auf und nennt die Besprechung als Quelle", async () => {
    const meeting = await createMeeting({ title: "Abstimmung Inhalte", orderId: main.orderId, day: today, time: "10:00", durationMinutes: 30, location: "Videotermin", userIds: [base.users.lead.id], contactIds: [], agenda: ["Inhalte"] }, actor(base.users.lead));
    await addOutcome(meeting.id, { kind: "DECISION", text: "Launch erst nach der Messe" });
    await concludeMeeting(meeting.id, { clientUpdate: false }, actor(base.users.lead));
    const ctx = (await resolveContext(lead(), { orderId: main.orderId }))!;
    const decisions = (await customerPromises(lead(), ctx, today)).groups.find((g) => g.key === "entscheidungen")!.entries;
    const hits = decisions.filter((e) => e.text.includes("Launch erst nach der Messe"));
    // Genau einmal – nicht doppelt als Verlaufseintrag und als Besprechungsergebnis.
    expect(hits).toHaveLength(1);
    expect(hits[0].source.href).toMatch(/^\/(kalender\/termin|auftraege)\//);
  });
});

describe("Assistent – Gespräch vorbereiten", () => {
  it("stellt offene Anliegen, Entscheidungen und den nächsten Termin zusammen", async () => {
    const next = await createMeeting({ title: "Jour fixe", orderId: main.orderId, day: addDays(today, 5), time: "09:00", durationMinutes: 30, location: "Videotermin", userIds: [base.users.lead.id], contactIds: [], agenda: [] }, actor(base.users.lead));
    const ctx = (await resolveContext(lead(), { orderId: main.orderId }))!;
    const briefing = await meetingBriefing(lead(), ctx, today);
    expect(briefing.next).toMatchObject({ id: next.id, title: "Jour fixe" });
    expect(briefing.last?.title).toBe("Abstimmung Inhalte");
    const concerns = briefing.groups.find((g) => g.key === "anliegen")!.entries;
    expect(concerns.map((e) => e.text)).toEqual(expect.arrayContaining(["Kundenwunsch: zusätzliche Karriere-Seite", "Unsere Zusage: Zwischenstand zeigen"]));
    expect(concerns.some((e) => e.text.startsWith("Material fehlt:"))).toBe(true);
    expect(concerns.find((e) => e.text.startsWith("Kundenwunsch"))!.detail).toContain("480,00 €");
    // Ohne Finanzrecht ohne Betrag.
    const freeCtx = (await resolveContext(freelancer(), { orderId: main.orderId }))!;
    const forFreelancer = await meetingBriefing(freelancer(), freeCtx, today);
    expect(JSON.stringify(forFreelancer.groups)).not.toMatch(AMOUNT);
    expect(JSON.stringify(forFreelancer)).not.toContain("Geheime Zusage");
  });
});

describe("Assistent – Prüfung vor dem Projektstart", () => {
  it("erkennt unklare Titel", () => {
    expect(["Diverses", "tbd", "nach Absprache", "?", "Texte usw."].every(isVagueTitle)).toBe(true);
    expect(["Startseite", "Unterseite Leistungen", "Logo als Vektordatei"].some(isVagueTitle)).toBe(false);
  });

  it("meldet fehlende Entscheider, unklare Liefergegenstände und unvollständige Zahlungspläne", async () => {
    const clean = (await startCheck(lead(), main.orderId))!;
    expect(clean.financeChecked).toBe(true);
    expect(clean.points.find((p) => p.key === "freigabe")).toMatchObject({ ok: true });
    expect(clean.points.filter((p) => p.area === "zahlungsplan" && p.key.startsWith("plan-")).every((p) => p.ok)).toBe(true);

    // Jetzt den Hauptauftrag verschlechtern: Freigaberecht weg, Liefergegenstand unklar, Zahlungsplan gekürzt.
    const contact = await db.orderContact.findFirstOrThrow({ where: { orderId: main.orderId, canApprove: true } });
    await setOrderContact({ orderId: main.orderId, contactId: contact.contactId, rights: { roleLabel: contact.roleLabel, portalAccess: contact.portalAccess, canProvideMaterial: contact.canProvideMaterial, canApprove: false, canApproveBudget: false, receivesInvoices: contact.receivesInvoices, seesReports: contact.seesReports } }, actor(base.users.lead));
    const website = await db.orderItem.findFirstOrThrow({ where: { orderId: main.orderId, billing: "ONE_TIME", costKind: "FEE" }, include: { deliverables: true, billables: true } });
    await db.deliverable.update({ where: { id: website.deliverables[0].id }, data: { title: "Diverses" } });
    const final = website.billables.find((b) => b.status === "PLANNED")!;
    await db.billableItem.update({ where: { id: final.id }, data: { status: "CANCELLED" } });

    const check = (await startCheck(lead(), main.orderId))!;
    const open = check.points.filter((p) => !p.ok);
    expect(open.find((p) => p.key === "freigabe")!.text).toBe("Niemand beim Kunden darf Entwürfe freigeben.");
    expect(open.find((p) => p.key === "budget")!.text).toContain("Werbebudgets");
    expect(open.find((p) => p.key === `unklar-${website.id}`)!.detail).toBe("„Diverses“");
    const plan = open.find((p) => p.key === `plan-${website.id}`)!;
    expect(plan.text).toContain("unvollständig");
    expect(plan.detail).toMatch(/von 4\.800,00\s€ netto/);
    expect(plan.href).toBe(`/auftraege/${main.orderId}/finanzen`);
    expect(check.open).toMatchObject({ entscheider: expect.any(Number), liefergegenstaende: expect.any(Number), zahlungsplan: 1 });
    for (const p of check.points) expect(p.href.startsWith("/auftraege/") || p.href.startsWith("/kunden/")).toBe(true);

    // Ohne Finanzrecht: kein Befund und keine Zahl zum Zahlungsplan.
    const forStaff = (await startCheck(staff(), main.orderId))!;
    expect(forStaff.financeChecked).toBe(false);
    expect(forStaff.points.some((p) => p.area === "zahlungsplan")).toBe(false);
    expect(JSON.stringify(forStaff)).not.toMatch(AMOUNT);
    expect(forStaff.points.find((p) => p.key === "freigabe")).toMatchObject({ ok: false });

    await db.billableItem.update({ where: { id: final.id }, data: { status: "PLANNED" } });
  });
});

describe("Assistent – Vorschläge aus Notizen", () => {
  const monday = day(2026, 12, 7);

  it("erkennt Fristen", () => {
    expect(isoDay(findDueDate("bis 12.12. schicken", monday))).toBe("2026-12-12");
    expect(isoDay(findDueDate("am 05.01. besprechen", monday))).toBe("2027-01-05");
    expect(isoDay(findDueDate("Termin 08.12.2026", monday))).toBe("2026-12-08");
    expect(isoDay(findDueDate("bis Freitag liefern", monday))).toBe("2026-12-11");
    expect(isoDay(findDueDate("morgen anrufen", monday))).toBe("2026-12-08");
    expect(isoDay(findDueDate("nächste Woche klären", monday))).toBe("2026-12-18");
    expect(findDueDate("Version 2.1 ist online", monday)).toBeNull();
    expect(findDueDate("am 31.02. liefern", monday)).toBeNull();
  });

  it("macht aus Sätzen mit Handlungsverb, Frist oder „zusätzlich“ Vorschläge – und aus dem Rest nichts", () => {
    const notes = ["- Texte für die Leistungsseite bis 12.12. schicken", "Kundin war mit dem Entwurf zufrieden.", "Frau Hofstetter möchte zusätzlich eine Karriere-Seite, das ist nicht im Angebot", "Der Plan für den Launch steht.", "Prüfen, ob das Logo als Vektordatei vorliegt. Kunde liefert die Teamfotos bis Freitag", "", "TODO: Hosting klären"].join("\n");
    const { suggestions, ignored } = suggestFromNotes(notes, monday);
    expect(suggestions.map((s) => [s.kind, s.title, s.dueDate])).toEqual([
      ["TASK", "Texte für die Leistungsseite bis 12.12. schicken", "2026-12-12"],
      ["CHANGE", "Frau Hofstetter möchte zusätzlich eine Karriere-Seite, das ist nicht im Angebot", null],
      ["TASK", "Prüfen, ob das Logo als Vektordatei vorliegt", null],
      ["TASK", "Kunde liefert die Teamfotos bis Freitag", "2026-12-11"],
      ["TASK", "Hosting klären", null],
    ]);
    expect(ignored).toBe(2);
    expect(suggestions[0].reason).toContain("Handlungsverb „schicken“");
    expect(suggestions[1].reason).toContain("zusätzlich");
    expect(suggestions[3].customerSide).toBe(true);
    expect(suggestFromNotes("Alles in Ordnung.\nSchönes Gespräch.\nDas passt und es gibt nichts Neues.", monday)).toEqual({ suggestions: [], ignored: 3 });
    // Trennbare Verben und reine Fristen.
    expect(suggestFromNotes("Teamfotos beim Kunden anfragen\nFreigabe der Startseite bis 14.12.", monday).suggestions.map((s) => [s.kind, s.dueDate, s.reason])).toEqual([
      ["TASK", null, "Handlungsverb „anfragen“"],
      ["TASK", "2026-12-14", "Satz mit Frist · Frist 14.12.2026"],
    ]);
  });

  it("legt erst bei der Übernahme etwas an – genau einmal, intern und als Entwurf", async () => {
    const tasksBefore = await db.task.count({ where: { orderId: main.orderId } });
    const changesBefore = await db.changeRequest.count({ where: { orderId: main.orderId } });
    const { suggestions } = suggestFromNotes("Texte bis 12.12. schicken\nZusätzlich eine Karriere-Seite", monday);
    // Das Vorschlagen allein speichert nichts.
    expect(await db.task.count({ where: { orderId: main.orderId } })).toBe(tasksBefore);

    const who = actor(base.users.lead);
    const first = await adoptTaskSuggestion({ orderId: main.orderId, title: "Texte für die Leistungsseite schicken", origin: suggestions[0].origin, dueDate: day(2026, 12, 12) }, who);
    const again = await adoptTaskSuggestion({ orderId: main.orderId, title: "Anderer Titel, derselbe Satz", origin: suggestions[0].origin }, who);
    expect(first.created).toBe(true);
    expect(again).toMatchObject({ created: false, task: { id: first.task.id } });
    expect(await db.task.count({ where: { orderId: main.orderId } })).toBe(tasksBefore + 1);
    const task = await db.task.findUniqueOrThrow({ where: { id: first.task.id } });
    expect(task).toMatchObject({ title: "Texte für die Leistungsseite schicken", customerVisible: false, assigneeId: null, sourceType: "MANUAL", status: "TODO" });
    expect(isoDay(task.dueDate)).toBe("2026-12-12");
    expect(task.description).toContain("Aus Gesprächsnotizen");

    const change = await adoptChangeSuggestion({ orderId: main.orderId, title: "Karriere-Seite", origin: suggestions[1].origin }, who);
    const changeAgain = await adoptChangeSuggestion({ orderId: main.orderId, title: "Karriere-Seite", origin: suggestions[1].origin }, who);
    expect(change.created).toBe(true);
    expect(changeAgain).toMatchObject({ created: false, change: { id: change.change.id } });
    expect(await db.changeRequest.count({ where: { orderId: main.orderId } })).toBe(changesBefore + 1);
    // Entwurf ohne Preis: nicht angeboten, nichts abrechenbar, kein Umfang geändert.
    const stored = await db.changeRequest.findUniqueOrThrow({ where: { id: change.change.id } });
    expect(stored).toMatchObject({ status: "DRAFT", unitPriceCents: 0, offeredAt: null, customerWish: "Zusätzlich eine Karriere-Seite" });
    expect(await db.orderItem.count({ where: { sourceChangeRequestId: stored.id } })).toBe(0);

    await expect(adoptTaskSuggestion({ orderId: main.orderId, title: "  ", origin: "x" }, who)).rejects.toBeInstanceOf(ActionError);
    await expect(adoptTaskSuggestion({ orderId: main.orderId, title: "Fremde Person", origin: "Fremde Person zuweisen", assigneeId: base.users.accounting.id }, who)).rejects.toThrow(/gehört nicht zum Team/);
  });
});

describe("Assistent – Vorlage verbessern beim Abschluss", () => {
  it("schlägt wiederholt ergänzte Aufgaben vor und vergleicht nur mit sichtbaren Aufträgen", async () => {
    // Der Hauptauftrag nutzt mehrere Vorlagen: Die Aufgabe zählt für die Vorlage ihrer Leistung.
    const item = await db.orderItem.findFirstOrThrow({ where: { orderId: main.orderId, serviceId: base.services["website"].id } });
    await createOrderTask({ orderId: main.orderId, orderItemId: item.id, title: "DNS-Umstellung vorbereiten" }, actor(base.users.lead));
    await createOrderTask({ orderId: main.orderId, orderItemId: item.id, title: "Cookie-Hinweis abstimmen" }, actor(base.users.lead));
    await createOrderTask({ orderId: otherOrderId, title: "dns-umstellung  vorbereiten" }, actor(base.users.owner));
    const hints = (await closingHints(lead(), main.orderId))!;
    const website = hints.templates.find((t) => t.repeated.length > 0)!;
    expect(website.repeated.map((r) => r.title)).toEqual(["DNS-Umstellung vorbereiten"]);
    expect(website.repeated[0].others.map((o) => o.id)).toEqual([otherOrderId]);
    expect(website.single).toContain("Cookie-Hinweis abstimmen");
    expect(website.href).toBe(`/vorlagen/${website.templateId}/vorschlaege`);
    expect(hints.canEditTemplates).toBe(true);
    // Der Freelancer sieht den zweiten Auftrag nicht – für ihn ist es kein wiederholter Fall.
    const forFreelancer = (await closingHints(freelancer(), main.orderId))!;
    expect(forFreelancer.templates.flatMap((t) => t.repeated)).toEqual([]);
    expect(JSON.stringify(forFreelancer)).not.toContain(otherOrderId);
    expect(forFreelancer.canEditTemplates).toBe(false);
    // Die Vorlage selbst bleibt unverändert.
    expect(await db.workflowTemplateVersion.count({ where: { templateId: website.templateId, status: "DRAFT" } })).toBe(0);
  });
});

describe("Assistent – optionaler KI-Anbieter", () => {
  it("ruft ohne Schlüssel nichts auf", async () => {
    const saved = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    const realFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      throw new Error("kein Netz im Test");
    }) as typeof fetch;
    try {
      expect(assistantProvider()).toBeNull();
      expect(assistantConfigured()).toBe(false);
      await expect(summarize(lead(), { topic: "versprechen", orderId: main.orderId })).rejects.toThrow(/nicht eingerichtet/);
      expect(calls).toBe(0);
    } finally {
      globalThis.fetch = realFetch;
      if (saved !== undefined) process.env.ANTHROPIC_API_KEY = saved;
    }
  });

  it("gibt dem Anbieter nur, was die anfragende Person sehen darf", async () => {
    const seen: AssistantRequest[] = [];
    setAssistantProvider({ label: "Testanbieter", complete: async (request) => (seen.push(request), "Offen ist der Zwischenstand [1].") });

    const forLead = await summarize(lead(), { topic: "versprechen", orderId: main.orderId });
    expect(forLead).toMatchObject({ text: "Offen ist der Zwischenstand [1].", provider: "Testanbieter" });
    expect(seen[0].prompt).toContain("4.800,00");
    expect(seen[0].prompt).toContain("[1] Angebot für Fotos nachreichen");
    expect(forLead.sources[0].href).toContain(`/auftraege/${main.orderId}/verlauf?eintrag=`);
    expect(seen[0].system).toContain("ausschließlich die Angaben aus der Liste");

    const forFreelancer = await summarize(freelancer(), { topic: "versprechen", orderId: main.orderId });
    expect(seen[1].prompt).toContain("Zwischenstand zeigen");
    expect(seen[1].prompt).not.toMatch(AMOUNT);
    expect(seen[1].prompt).toContain("(Betrag)");
    expect(seen[1].prompt).not.toContain("Geheime Zusage");
    expect(forFreelancer.sources.some((s) => s.href.startsWith("/vertrieb") || s.href.startsWith("/finanzen"))).toBe(false);
    for (const request of seen) expect(request.prompt).not.toMatch(/sk-ant|passwor|ANTHROPIC/i);

    // Kein Zugriff, kein Aufruf.
    await expect(summarize(freelancer(), { topic: "versprechen", orderId: otherOrderId })).rejects.toThrow(/nicht freigeschaltet/);
    await expect(summarize(freelancer(), { topic: "gespraech", companyId: other.company.id })).rejects.toThrow(/nicht freigeschaltet/);
    expect(seen).toHaveLength(2);

    // Die Zusammenfassung legt nichts an.
    const before = await db.task.count();
    await summarize(lead(), { topic: "gespraech", orderId: main.orderId });
    expect(await db.task.count()).toBe(before);
    expect(seen[2].prompt).toContain("Offene Anliegen:");
  });

  it("nummeriert die Zeilen und nennt leere Gruppen ausdrücklich", () => {
    const material = buildMaterial("Frage?", "Beispiel GmbH", [
      { key: "a", title: "Offene Zusagen", empty: "Keine offene Zusage.", entries: [] },
      { key: "b", title: "Umfang", empty: "–", entries: [{ id: "1", text: "Website", detail: null, day: null, note: null, tone: "neutral", cents: null, source: { label: "Umfang AU-1", href: "/auftraege/x/umfang" } }] },
    ]);
    expect(material.prompt).toContain("(Keine offene Zusage.)");
    expect(material.prompt).toContain("[1] Website (Quelle: Umfang AU-1)");
    expect(material.sources).toEqual([{ label: "Umfang AU-1", href: "/auftraege/x/umfang" }]);
  });
});
