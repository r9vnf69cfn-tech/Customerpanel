import { beforeAll, describe, expect, it } from "vitest";
import { isAnswered as isAnsweredInBrowser, isVisible as isVisibleInBrowser } from "@/components/portal/briefing-logic";
import type { PortalViewer } from "@/lib/access";
import { today } from "@/lib/dates";
import { storeFile } from "@/lib/storage";
import { askQuery, briefingProgress, briefingSections, checkMaterial, isAnswered, isVisible, remindOpenMaterial, sendBriefing, updateAccess } from "@/server/onboarding";
import type { MergedQuestion } from "@/server/orders";
import {
  looksLikePassword,
  NO_PASSWORDS,
  portalAccessInvited,
  portalAnswerQuery,
  portalAskQuestion,
  portalConfirmAnswer,
  portalDeliverMaterial,
  portalMailPrefs,
  portalMaterialUnavailable,
  portalOrderAccess,
  portalOrderRights,
  portalPoints,
  portalProfile,
  portalQueryHref,
  portalQueryScope,
  portalSaveAnswer,
  portalSaveMailPrefs,
  portalSubmitBriefing,
  portalUpdateProfile,
} from "@/server/portal";
import type { BaseData } from "../prisma/seed/base";
import { createCustomer, draftMetaQuote, SECOND_CUSTOMER, sendAndAccept, type Customer } from "../prisma/seed/scenario";
import { actor, db, freshBase, mainOrder, type MainOrder } from "./helpers";

// Kundenportal: offene Punkte, Briefing, Material, Zugänge, Rückfragen und Konto – so, wie die
// Portalseiten die Fachfunktionen aufrufen. Die Tests bauen aufeinander auf (ein Auftrag, ein Ablauf).

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
const MISSING = /nicht vorhanden oder für Sie nicht freigeschaltet/;

let base: BaseData;
let main: MainOrder;
let other: Customer;
let marlene: PortalViewer;
let tobias: PortalViewer;
let ingrid: PortalViewer;
let stranger: PortalViewer;
let briefingId: string;
let questions: MergedQuestion[];

function viewerOf(customer: Customer, slot: string): PortalViewer {
  const c = customer.contacts[slot];
  return { contactId: c.id, companyId: customer.company.id, name: `${c.firstName} ${c.lastName}`, email: c.email ?? "", preview: false };
}

const jonas = () => actor(base.users.lead);

/** Schlüssel einer Briefingfrage anhand ihres Kurznamens aus der Vorlage. */
function key(short: string): string {
  const question = questions.find((q) => q.key.endsWith(`.${short}`));
  if (!question) throw new Error(`Frage ${short} fehlt im Briefing.`);
  return question.key;
}

/** Datei so, wie sie der Upload im Portal ablegt: intern, dem Kontakt zugeordnet. */
async function uploadAs(viewer: PortalViewer, name: string, category: "BRIEFING" | "MATERIAL", orderId: string | null = main.orderId) {
  return storeFile({ name, type: "image/png", buffer: PNG, category, visibility: "INTERNAL", orderId, companyId: viewer.companyId, uploadedByContactId: viewer.contactId, uploaderLabel: viewer.name });
}

async function answerOf(short: string) {
  return db.briefingAnswer.findUnique({ where: { briefingId_questionKey: { briefingId, questionKey: key(short) } } });
}

const pointKeys = (points: { mine: { key: string }[]; others: { key: string }[] }) => [...points.mine, ...points.others].map((p) => p.key);

beforeAll(async () => {
  base = await freshBase();
  main = await mainOrder(base);
  other = await createCustomer({ ...SECOND_CUSTOMER, accountManagerId: base.users.lead.id });
  marlene = viewerOf(main.customer, "owner");
  tobias = viewerOf(main.customer, "marketing");
  ingrid = viewerOf(main.customer, "accounting");
  stranger = viewerOf(other, "owner");
  const briefing = await db.briefing.findFirstOrThrow({ where: { orderId: main.orderId } });
  briefingId = briefing.id;
  questions = briefingSections(briefing.definition).flatMap((s) => s.questions);
});

describe("Kundenportal – offene Punkte", () => {
  it("nennt zuerst, worauf Arbeit am frühesten wartet, und Freiwilliges zuletzt", async () => {
    const { mine } = await portalPoints(marlene);
    expect(mine.map((p) => p.kind)).toEqual(expect.arrayContaining(["BRIEFING", "MATERIAL"]));
    const firstOptional = mine.findIndex((p) => p.optional);
    if (firstOptional >= 0) expect(mine.slice(firstOptional).every((p) => p.optional)).toBe(true);
    const dated = mine.filter((p) => !p.optional && p.urgency).map((p) => p.urgency!.getTime());
    expect(dated).toEqual([...dated].sort((a, b) => a - b));
    for (const point of mine) expect(point.href).toMatch(/^\/portal\//);
    const briefing = mine.find((p) => p.kind === "BRIEFING")!;
    expect(briefing.title).toBe("Briefing ausfüllen");
    expect(briefing.href).toBe(`/portal/auftraege/${main.orderId}/briefing`);
    // Für einen einzelnen Auftrag gilt dieselbe Reihenfolge.
    const single = await portalPoints(marlene, { orderId: main.orderId });
    expect(single.mine.map((p) => p.key)).toEqual(mine.filter((p) => p.orderId === main.orderId).map((p) => p.key));
  });

  it("zeigt, was ausdrücklich bei einer Kollegin oder einem Kollegen liegt, getrennt", async () => {
    const material = await db.materialRequest.findFirstOrThrow({ where: { orderId: main.orderId, factKey: null }, orderBy: { sortOrder: "asc" } });
    await db.materialRequest.update({ where: { id: material.id }, data: { responsibleContactId: tobias.contactId } });
    const forMarlene = await portalPoints(marlene);
    expect(forMarlene.mine.map((p) => p.key)).not.toContain(`MATERIAL:${material.id}`);
    expect(forMarlene.others.find((p) => p.key === `MATERIAL:${material.id}`)?.waitingFor).toBe("Tobias Reuter");
    const forTobias = await portalPoints(tobias);
    expect(forTobias.mine.map((p) => p.key)).toContain(`MATERIAL:${material.id}`);
    await db.materialRequest.update({ where: { id: material.id }, data: { responsibleContactId: null } });
  });

  it("gesammelte Erinnerungen gehen nicht an Kontakte, die sie abbestellt haben", async () => {
    expect(await portalMailPrefs(marlene)).toEqual({ reminders: true, feedback: true });
    await portalSaveMailPrefs(marlene, { reminders: false, feedback: true });
    expect(await portalMailPrefs(marlene)).toEqual({ reminders: false, feedback: true });
    const result = await remindOpenMaterial(main.orderId, jonas(), { dedupe: "portal-test", respectQuietHours: false });
    expect(result.open).toBeGreaterThan(0);
    expect(result.optedOut).toBe(1);
    const reminders = await db.outboxMessage.findMany({ where: { templateKey: "material.reminder", orderId: main.orderId }, select: { toEmail: true } });
    expect(reminders.length).toBeGreaterThan(0);
    expect(reminders.map((r) => r.toEmail)).not.toContain(marlene.email);
    expect(await db.auditLog.count({ where: { action: "contact.notifications", actorContactId: marlene.contactId } })).toBe(1);
    // Unverändert speichern schreibt kein zweites Protokoll.
    await portalSaveMailPrefs(marlene, { reminders: false, feedback: true });
    expect(await db.auditLog.count({ where: { action: "contact.notifications", actorContactId: marlene.contactId } })).toBe(1);
  });
});

describe("Kundenportal – Abgrenzung", () => {
  it("öffnet fremden Kunden und Kontakten ohne Auftragsbezug nichts", async () => {
    const colleague = await db.contact.create({ data: { companyId: main.customer.company.id, firstName: "Nora", lastName: "Ohne-Auftrag", email: "nora@lindgruen-gartenbau.example" } });
    const unlinked: PortalViewer = { contactId: colleague.id, companyId: main.customer.company.id, name: "Nora Ohne-Auftrag", email: colleague.email!, preview: false };
    const material = await db.materialRequest.findFirstOrThrow({ where: { orderId: main.orderId } });
    const grant = await db.accessGrant.findFirstOrThrow({ where: { orderId: main.orderId } });
    const query = await askQuery({ orderId: main.orderId, subject: "Öffnungszeiten", body: "Welche Zeiten sollen auf der Website stehen?" }, jonas());
    const before = await db.activity.count({ where: { orderId: main.orderId } });

    for (const viewer of [stranger, unlinked]) {
      expect(await portalOrderAccess(viewer, main.orderId)).toBeNull();
      expect(await portalPoints(viewer)).toEqual({ mine: [], others: [] });
      expect(await portalPoints(viewer, { orderId: main.orderId })).toEqual({ mine: [], others: [] });
      expect(await portalOrderRights(viewer)).toEqual([]);
      expect(await db.query.count({ where: { orderId: main.orderId, ...portalQueryScope(viewer, { canProvideMaterial: true }) } })).toBe(0);
      await expect(portalSaveAnswer(viewer, { briefingId, questionKey: key("company_summary"), value: "Fremde Angabe" })).rejects.toThrow(MISSING);
      await expect(portalConfirmAnswer(viewer, { briefingId, questionKey: key("company_summary") })).rejects.toThrow(MISSING);
      await expect(portalSubmitBriefing(viewer, briefingId)).rejects.toThrow(MISSING);
      await expect(portalDeliverMaterial(viewer, { materialRequestId: material.id, fileIds: ["x"] })).rejects.toThrow(MISSING);
      await expect(portalMaterialUnavailable(viewer, { materialRequestId: material.id, note: "Gibt es nicht." })).rejects.toThrow(MISSING);
      await expect(portalAccessInvited(viewer, { accessGrantId: grant.id })).rejects.toThrow(MISSING);
      await expect(portalAnswerQuery(viewer, { queryId: query.id, answer: "Fremde Antwort" })).rejects.toThrow(MISSING);
      await expect(portalAskQuestion(viewer, { orderId: main.orderId, subject: "Fremd", body: "Fremde Frage" })).rejects.toThrow(MISSING);
    }
    expect(await answerOf("company_summary")).toBeNull();
    expect(await db.activity.count({ where: { orderId: main.orderId } })).toBe(before);
    expect((await db.query.findUniqueOrThrow({ where: { id: query.id } })).status).toBe("OPEN");
    expect((await db.briefing.findUniqueOrThrow({ where: { id: briefingId } })).status).toBe("SENT");
    // Das eigene Profil ist immer nur das des Kontakts aus der Sitzung.
    expect((await portalProfile(stranger))?.company).toBe(other.company.name);
    await portalAnswerQuery(marlene, { queryId: query.id, answer: "Montag bis Freitag, 8 bis 17 Uhr." });
  });

  it("lässt in der Vorschau eines internen Benutzers keine Änderung zu", async () => {
    const preview: PortalViewer = { ...marlene, preview: true, previewBy: base.users.owner.name };
    const material = await db.materialRequest.findFirstOrThrow({ where: { orderId: main.orderId } });
    const grant = await db.accessGrant.findFirstOrThrow({ where: { orderId: main.orderId } });
    const locked = /Vorschau/;
    await expect(portalSaveAnswer(preview, { briefingId, questionKey: key("company_summary"), value: "Vorschau" })).rejects.toThrow(locked);
    await expect(portalConfirmAnswer(preview, { briefingId, questionKey: key("company_summary") })).rejects.toThrow(locked);
    await expect(portalSubmitBriefing(preview, briefingId)).rejects.toThrow(locked);
    await expect(portalDeliverMaterial(preview, { materialRequestId: material.id, fileIds: ["x"] })).rejects.toThrow(locked);
    await expect(portalMaterialUnavailable(preview, { materialRequestId: material.id, note: "Gibt es nicht." })).rejects.toThrow(locked);
    await expect(portalAccessInvited(preview, { accessGrantId: grant.id })).rejects.toThrow(locked);
    await expect(portalAskQuestion(preview, { orderId: main.orderId, subject: "Vorschau", body: "Frage" })).rejects.toThrow(locked);
    await expect(portalUpdateProfile(preview, { firstName: "Marlene", lastName: "Geändert" })).rejects.toThrow(locked);
    await expect(portalSaveMailPrefs(preview, { reminders: true, feedback: false })).rejects.toThrow(locked);
    // Lesen bleibt möglich – die Vorschau zeigt, was der Kontakt sieht.
    expect((await portalPoints(preview)).mine.length).toBeGreaterThan(0);
  });
});

describe("Kundenportal – Briefing", () => {
  it("fragt gemeinsame Angaben nur einmal und rechnet Sichtbarkeit im Browser wie auf dem Server", () => {
    const factKeys = questions.map((q) => q.factKey).filter((k): k is string => !!k);
    expect(new Set(factKeys).size).toBe(factKeys.length);
    expect(questions.some((q) => q.sources.length > 1)).toBe(true);
    const samples: Record<string, unknown>[] = [{}, { [key("existing_site")]: "ja" }, { [key("existing_site")]: true }, { [key("existing_site")]: "Nein" }, { [key("ads_account")]: ["ja"] }, { [key("ads_account")]: false }];
    for (const sample of samples) {
      const map = new Map(Object.entries(sample));
      for (const question of questions) expect(isVisibleInBrowser(question, sample)).toBe(isVisible(question, map));
    }
    for (const value of [null, undefined, "", "  ", "a", 0, false, [], ["x"]]) expect(isAnsweredInBrowser(value)).toBe(isAnswered(value));
  });

  it("speichert einzelne Antworten in der Form ihrer Fragenart und weist Passwörter ab", async () => {
    const saved = await portalSaveAnswer(marlene, { briefingId, questionKey: key("company_summary"), value: "  Wir planen, bauen und pflegen Privatgärten.  " });
    expect(saved.value).toBe("Wir planen, bauen und pflegen Privatgärten.");
    expect((await db.briefing.findUniqueOrThrow({ where: { id: briefingId } })).status).toBe("IN_PROGRESS");
    expect((await portalPoints(marlene)).mine.find((p) => p.kind === "BRIEFING")?.title).toBe("Briefing fortsetzen");

    await expect(portalSaveAnswer(marlene, { briefingId, questionKey: key("liked_sites"), value: "Zugang zum alten System – Passwort: Gartenzwerg2026" })).rejects.toMatchObject({ message: NO_PASSWORDS, fieldErrors: { [key("liked_sites")]: NO_PASSWORDS } });
    expect(await answerOf("liked_sites")).toBeNull();
    expect(looksLikePassword("Unser Passwort ändern wir regelmäßig.")).toBe(false);
    expect(looksLikePassword("PW=Sommer!23")).toBe(true);

    expect((await portalSaveAnswer(marlene, { briefingId, questionKey: key("existing_site"), value: true })).value).toBe("ja");
    await expect(portalSaveAnswer(marlene, { briefingId, questionKey: key("existing_url"), value: "lindgruen-gartenbau.example" })).rejects.toMatchObject({ fieldErrors: { [key("existing_url")]: expect.any(String) } });
    expect((await portalSaveAnswer(marlene, { briefingId, questionKey: key("existing_url"), value: "https://lindgruen-gartenbau.example" })).value).toBe("https://lindgruen-gartenbau.example");
    expect((await portalSaveAnswer(marlene, { briefingId, questionKey: key("lead_value"), value: "1.250,50" })).value).toBe(1250.5);
    await expect(portalSaveAnswer(marlene, { briefingId, questionKey: key("tonality"), value: "Laut" })).rejects.toThrow(/steht nicht zur Verfügung/);
    await expect(portalSaveAnswer(marlene, { briefingId, questionKey: "gibt.es.nicht", value: "x" })).rejects.toThrow(/gehört nicht zum Briefing/);
    // Leeren ist erlaubt: Die Angabe gilt dann wieder als offen.
    expect((await portalSaveAnswer(marlene, { briefingId, questionKey: key("lead_value"), value: "" })).value).toBeNull();
  });

  it("eine Rückfrage führt genau zum betroffenen Feld; die Antwort berichtigt die Angabe", async () => {
    const target = key("target_group");
    await portalSaveAnswer(tobias, { briefingId, questionKey: target, value: "Eigenheimbesitzer im Raum Bonn." });
    const query = await askQuery({ orderId: main.orderId, subject: "Gehören Gewerbekunden dazu?", body: "Sollen wir auch Hausverwaltungen ansprechen?", toContactId: marlene.contactId, dueDate: today(), briefingId, questionKey: target }, jonas());
    const internal = await askQuery({ orderId: main.orderId, subject: "Aufwand für Texte prüfen", body: "Reicht das Kontingent?", toUserId: base.users.staff.id }, jonas());

    const href = `/portal/auftraege/${main.orderId}/briefing?frage=${encodeURIComponent(target)}#frage-${encodeURIComponent(target)}`;
    expect(portalQueryHref(query)).toBe(href);
    const forMarlene = await portalPoints(marlene);
    const point = forMarlene.mine.find((p) => p.key === `QUERY:${query.id}`)!;
    expect(point.href).toBe(href);
    expect(point.dueDate?.getTime()).toBe(today().getTime());
    // An Marlene gerichtet: Tobias liefert mit und sieht, bei wem die Rückfrage liegt.
    const forTobias = await portalPoints(tobias);
    expect(forTobias.others.find((p) => p.key === `QUERY:${query.id}`)?.waitingFor).toBe("Marlene Hofstetter");

    // Rückfragen unter Mitarbeitenden der Agentur gibt es im Portal nicht.
    expect(pointKeys(forMarlene)).not.toContain(`QUERY:${internal.id}`);
    expect(pointKeys(forTobias)).not.toContain(`QUERY:${internal.id}`);
    const visible = await db.query.findMany({ where: { orderId: main.orderId, ...portalQueryScope(marlene, { canProvideMaterial: true }) }, select: { id: true } });
    expect(visible.map((q) => q.id)).toContain(query.id);
    expect(visible.map((q) => q.id)).not.toContain(internal.id);
    await expect(portalAnswerQuery(marlene, { queryId: internal.id, answer: "Das geht mich nichts an." })).rejects.toThrow(MISSING);
    expect((await db.query.findUniqueOrThrow({ where: { id: internal.id } })).status).toBe("OPEN");

    await expect(portalAnswerQuery(marlene, { queryId: query.id, answer: "  " })).rejects.toMatchObject({ fieldErrors: { answer: expect.any(String) } });
    await expect(portalAnswerQuery(marlene, { queryId: query.id, answer: "Kennwort: Rasen123" })).rejects.toMatchObject({ fieldErrors: { answer: NO_PASSWORDS } });
    await portalAnswerQuery(marlene, { queryId: query.id, answer: "Ja, Hausverwaltungen gehören dazu.", newValue: "Eigenheimbesitzer und Hausverwaltungen im Raum Bonn." });
    const answered = await db.query.findUniqueOrThrow({ where: { id: query.id } });
    expect(answered).toMatchObject({ status: "ANSWERED", answer: "Ja, Hausverwaltungen gehören dazu.", answeredByLabel: "Marlene Hofstetter" });
    expect((await answerOf("target_group"))?.value).toBe("Eigenheimbesitzer und Hausverwaltungen im Raum Bonn.");
    await expect(portalAnswerQuery(marlene, { queryId: query.id, answer: "Noch einmal." })).rejects.toThrow(/bereits beantwortet/);
    expect(pointKeys(await portalPoints(marlene))).not.toContain(`QUERY:${query.id}`);
  });

  it("eine Datei im Briefing geht bei der Materialanforderung ein – und umgekehrt", async () => {
    const logo = await db.materialRequest.findFirstOrThrow({ where: { orderId: main.orderId, factKey: "brand.logo" } });
    const logoKey = questions.find((q) => q.type === "file" && q.factKey === "brand.logo")!.key;
    const foreign = await uploadAs(stranger, "fremd.png", "BRIEFING", null);

    // Tobias liefert das Logo beim Material: Die Dateifrage im Briefing gilt damit als beantwortet.
    const fromTobias = await uploadAs(tobias, "logo-tobias.png", "MATERIAL");
    await expect(portalDeliverMaterial(marlene, { materialRequestId: logo.id, fileIds: [fromTobias.id] })).rejects.toThrow(/nicht gefunden/);
    await expect(portalDeliverMaterial(tobias, { materialRequestId: logo.id, fileIds: [foreign.id] })).rejects.toThrow(/nicht gefunden/);
    await expect(portalDeliverMaterial(tobias, { materialRequestId: logo.id, fileIds: [fromTobias.id], note: "pwd: abc123" })).rejects.toMatchObject({ fieldErrors: { note: NO_PASSWORDS } });
    expect(await portalDeliverMaterial(tobias, { materialRequestId: logo.id, fileIds: [fromTobias.id], note: "Vektordatei folgt." })).toEqual({ files: 1 });
    expect((await db.materialRequest.findUniqueOrThrow({ where: { id: logo.id } })).status).toBe("RECEIVED");
    expect((await db.briefingAnswer.findUniqueOrThrow({ where: { briefingId_questionKey: { briefingId, questionKey: logoKey } } })).value).toEqual([fromTobias.id]);
    expect(await db.fileAsset.findUniqueOrThrow({ where: { id: fromTobias.id } })).toMatchObject({ visibility: "CLIENT", materialRequestId: logo.id, category: "MATERIAL" });
    // Dieselbe Lieferung noch einmal (doppelt abgeschickt) ändert nichts.
    const received = () => db.activity.count({ where: { orderId: main.orderId, title: `Material eingegangen: ${logo.title}` } });
    expect(await received()).toBe(1);
    expect(await portalDeliverMaterial(tobias, { materialRequestId: logo.id, fileIds: [fromTobias.id] })).toEqual({ files: 1 });
    expect(await received()).toBe(1);

    // Marlene ergänzt im Briefing eine eigene Datei: Sie geht ebenfalls beim Material ein.
    const fromMarlene = await uploadAs(marlene, "logo-marlene.png", "BRIEFING");
    await expect(portalSaveAnswer(marlene, { briefingId, questionKey: logoKey, value: [foreign.id] })).rejects.toMatchObject({ fieldErrors: { [logoKey]: expect.any(String) } });
    const saved = await portalSaveAnswer(marlene, { briefingId, questionKey: logoKey, value: [fromTobias.id, fromMarlene.id, foreign.id] });
    expect(saved.value).toEqual([fromTobias.id, fromMarlene.id]);
    const files = await db.fileAsset.findMany({ where: { materialRequestId: logo.id, deletedAt: null }, select: { id: true, visibility: true, publishedAt: true } });
    expect(files.map((f) => f.id).sort()).toEqual([fromTobias.id, fromMarlene.id].sort());
    expect(files.every((f) => f.visibility === "CLIENT" && f.publishedAt)).toBe(true);
    expect(await received()).toBe(2);
    // Der Hinweis aus der ersten Lieferung bleibt stehen.
    expect((await db.materialRequest.findUniqueOrThrow({ where: { id: logo.id } })).statusNote).toBe("Vektordatei folgt.");
    // Die fremde Datei bleibt unberührt.
    expect(await db.fileAsset.findUniqueOrThrow({ where: { id: foreign.id } })).toMatchObject({ orderId: null, visibility: "INTERNAL", materialRequestId: null });
    // Erneutes Speichern derselben Antwort verbucht nichts doppelt.
    await portalSaveAnswer(marlene, { briefingId, questionKey: logoKey, value: [fromTobias.id, fromMarlene.id] });
    expect(await received()).toBe(2);
    expect(pointKeys(await portalPoints(marlene))).not.toContain(`MATERIAL:${logo.id}`);
  });

  it("sendet erst ab, wenn alle Pflichtangaben vorliegen – und nur einmal", async () => {
    const failed = await portalSubmitBriefing(marlene, briefingId).catch((error: unknown) => error as { message: string; fieldErrors?: Record<string, string> });
    expect(failed).toMatchObject({ fieldErrors: { [key("tonality")]: expect.any(String), [key("ads_goal")]: expect.any(String) } });
    expect((failed as { fieldErrors: Record<string, string> }).fieldErrors[key("company_summary")]).toBeUndefined();
    expect((await db.briefing.findUniqueOrThrow({ where: { id: briefingId } })).status).toBe("IN_PROGRESS");

    // Alle noch offenen, sichtbaren Pflichtfragen beantworten.
    const values = new Map((await db.briefingAnswer.findMany({ where: { briefingId } })).map((a) => [a.questionKey, a.value as unknown]));
    for (const question of questions) {
      if (!question.required || !isVisible(question, values) || isAnswered(values.get(question.key))) continue;
      const value = question.type === "select" ? question.options![0] : question.type === "multiselect" ? [question.options![0]] : question.type === "yesno" ? "nein" : question.type === "url" ? "https://lindgruen-gartenbau.example" : question.type === "number" ? "12" : question.type === "date" ? "2026-12-04" : "Angabe aus dem Test";
      const saved = await portalSaveAnswer(marlene, { briefingId, questionKey: question.key, value });
      values.set(question.key, saved.value);
    }
    expect((await portalPoints(marlene)).mine.find((p) => p.kind === "BRIEFING")).toMatchObject({ title: "Briefing absenden", action: "Prüfen und absenden" });

    expect(await portalSubmitBriefing(tobias, briefingId)).toEqual({ orderId: main.orderId, already: false });
    expect(await portalSubmitBriefing(marlene, briefingId)).toEqual({ orderId: main.orderId, already: true });
    expect(await db.briefing.findUniqueOrThrow({ where: { id: briefingId } })).toMatchObject({ status: "SUBMITTED", submittedByContactId: tobias.contactId });
    expect(await db.activity.count({ where: { orderId: main.orderId, title: "Briefing abgesendet" } })).toBe(1);
    expect((await db.companyFact.findUnique({ where: { companyId_key: { companyId: marlene.companyId, key: "company.target_group" } } }))?.value).toBe("Eigenheimbesitzer und Hausverwaltungen im Raum Bonn.");
    await expect(portalSaveAnswer(marlene, { briefingId, questionKey: key("company_summary"), value: "Nachträglich geändert" })).rejects.toThrow(/bereits abgesendet/);
    expect((await portalPoints(marlene)).mine.some((p) => p.kind === "BRIEFING" && p.orderId === main.orderId)).toBe(false);
  });

  it("übernimmt gemeinsame Angaben in den Folgeauftrag – sie zählen erst nach der Bestätigung", async () => {
    const order = await sendAndAccept(base, main.customer, await draftMetaQuote(base, main.customer));
    let briefing = await db.briefing.findFirstOrThrow({ where: { orderId: order.id }, include: { answers: true } });
    if (briefing.status === "DRAFT") {
      await sendBriefing(briefing.id, jonas());
      briefing = await db.briefing.findFirstOrThrow({ where: { orderId: order.id }, include: { answers: true } });
    }
    const sections = briefingSections(briefing.definition);
    const prefilled = briefing.answers.filter((a) => a.prefilled);
    expect(prefilled.length).toBeGreaterThan(0);
    expect(prefilled.every((a) => !a.confirmed)).toBe(true);
    expect(briefingProgress(sections, briefing.answers).toConfirm).toBe(prefilled.length);
    // Ein fremder Kunde kann die übernommene Angabe weder bestätigen noch überschreiben.
    await expect(portalConfirmAnswer(stranger, { briefingId: briefing.id, questionKey: prefilled[0].questionKey })).rejects.toThrow(MISSING);

    await portalConfirmAnswer(marlene, { briefingId: briefing.id, questionKey: prefilled[0].questionKey });
    const after = await db.briefing.findUniqueOrThrow({ where: { id: briefing.id }, include: { answers: true } });
    expect(after.status).toBe("IN_PROGRESS");
    expect(briefingProgress(sections, after.answers).toConfirm).toBe(prefilled.length - 1);
    expect(after.answers.find((a) => a.questionKey === prefilled[0].questionKey)).toMatchObject({ confirmed: true, value: prefilled[0].value });
    // Zwei Aufträge, zwei Briefings: Die Übersicht führt beide Aufträge.
    expect((await portalOrderRights(marlene)).map((o) => o.orderId).sort()).toEqual([main.orderId, order.id].sort());
  });
});

describe("Kundenportal – Material, Zugänge und Fragen", () => {
  it("„Liegt nicht vor“ braucht eine Begründung und hält danach nichts mehr auf", async () => {
    const material = await db.materialRequest.findFirstOrThrow({ where: { orderId: main.orderId, status: "REQUESTED", factKey: null }, orderBy: { sortOrder: "asc" } });
    await expect(portalMaterialUnavailable(marlene, { materialRequestId: material.id, note: "  " })).rejects.toMatchObject({ fieldErrors: { note: expect.any(String) } });
    await expect(portalMaterialUnavailable(marlene, { materialRequestId: material.id, note: "Passwort: nichtDa1" })).rejects.toMatchObject({ fieldErrors: { note: NO_PASSWORDS } });
    await portalMaterialUnavailable(marlene, { materialRequestId: material.id, note: "Ein Teamfoto gibt es noch nicht." });
    await portalMaterialUnavailable(marlene, { materialRequestId: material.id, note: "Ein Teamfoto gibt es noch nicht." });
    expect(await db.materialRequest.findUniqueOrThrow({ where: { id: material.id } })).toMatchObject({ status: "NOT_AVAILABLE", statusNote: "Ein Teamfoto gibt es noch nicht." });
    expect(await db.activity.count({ where: { orderId: main.orderId, title: `Liegt nicht vor: ${material.title}` } })).toBe(1);
    expect(pointKeys(await portalPoints(marlene))).not.toContain(`MATERIAL:${material.id}`);
  });

  it("unbrauchbares Material steht mit dem Hinweis der Agentur wieder oben; Geprüftes ist abgeschlossen", async () => {
    const material = await db.materialRequest.findFirstOrThrow({ where: { orderId: main.orderId, status: "REQUESTED", factKey: null }, orderBy: { sortOrder: "asc" } });
    const first = await uploadAs(tobias, "unterlagen.png", "MATERIAL");
    await portalDeliverMaterial(tobias, { materialRequestId: material.id, fileIds: [first.id] });
    await expect(portalMaterialUnavailable(tobias, { materialRequestId: material.id, note: "Doch nicht vorhanden." })).rejects.toThrow(/liegt bereits Material vor/);
    await checkMaterial({ materialRequestId: material.id, result: "UNSUITABLE", note: "Bitte in höherer Auflösung liefern." }, jonas());
    const point = (await portalPoints(tobias)).mine.find((p) => p.key === `MATERIAL:${material.id}`)!;
    expect(point).toMatchObject({ title: `${material.title} neu hochladen`, detail: "Bitte in höherer Auflösung liefern.", href: `/portal/auftraege/${main.orderId}/material#material-${material.id}` });
    const second = await uploadAs(tobias, "unterlagen-neu.png", "MATERIAL");
    await portalDeliverMaterial(tobias, { materialRequestId: material.id, fileIds: [second.id] });
    await checkMaterial({ materialRequestId: material.id, result: "CHECKED" }, jonas());
    const third = await uploadAs(tobias, "unterlagen-spaet.png", "MATERIAL");
    await expect(portalDeliverMaterial(tobias, { materialRequestId: material.id, fileIds: [third.id] })).rejects.toThrow(/bereits geprüft/);
    expect(pointKeys(await portalPoints(tobias))).not.toContain(`MATERIAL:${material.id}`);
  });

  it("ein Zugang wird als Einladung gemeldet – ohne Passwort und nur einmal", async () => {
    const grant = await db.accessGrant.findFirstOrThrow({ where: { orderId: main.orderId }, orderBy: { createdAt: "asc" } });
    await expect(portalAccessInvited(marlene, { accessGrantId: grant.id })).rejects.toThrow(/nichts zu tun/);
    await updateAccess({ accessGrantId: grant.id, status: "REQUESTED" }, jonas());
    const point = (await portalPoints(marlene)).mine.find((p) => p.key === `ACCESS:${grant.id}`)!;
    expect(point.href).toBe(`/portal/auftraege/${main.orderId}/material#zugang-${grant.id}`);
    expect(point.detail).toMatch(/kein Passwort/);
    await expect(portalAccessInvited(marlene, { accessGrantId: grant.id, note: "Passwort: Sommer2026!" })).rejects.toMatchObject({ fieldErrors: { note: NO_PASSWORDS } });
    await expect(portalAccessInvited(marlene, { accessGrantId: grant.id, externalId: "pw=abc" })).rejects.toMatchObject({ fieldErrors: { externalId: NO_PASSWORDS } });
    await portalAccessInvited(marlene, { accessGrantId: grant.id, externalId: "123-456-7890", note: "Die Einladung kam von unserer Büroadresse." });
    await portalAccessInvited(marlene, { accessGrantId: grant.id, externalId: "999" });
    expect(await db.accessGrant.findUniqueOrThrow({ where: { id: grant.id } })).toMatchObject({ status: "INVITED", externalId: "123-456-7890" });
    expect(await db.activity.count({ where: { orderId: main.orderId, title: `Einladung verschickt: ${grant.label}` } })).toBe(1);
    expect(pointKeys(await portalPoints(marlene))).not.toContain(`ACCESS:${grant.id}`);
  });

  it("wer nicht mitliefert, sieht und beantwortet nur, was an ihn gerichtet ist – und kann selbst fragen", async () => {
    await db.orderContact.updateMany({ where: { orderId: main.orderId, contactId: ingrid.contactId }, data: { canProvideMaterial: false } });
    const material = await db.materialRequest.findFirstOrThrow({ where: { orderId: main.orderId, status: "REQUESTED" } });
    const toTobias = await askQuery({ orderId: main.orderId, subject: "Bildrechte", body: "Liegen die Rechte an den Fotos bei Ihnen?", toContactId: tobias.contactId, materialRequestId: material.id }, jonas());
    const toIngrid = await askQuery({ orderId: main.orderId, subject: "Rechnungsanschrift", body: "Stimmt die Anschrift noch?", toContactId: ingrid.contactId }, jonas());
    expect(portalQueryHref(toTobias)).toBe(`/portal/auftraege/${main.orderId}/material#rueckfrage-${toTobias.id}`);
    expect(portalQueryHref(toIngrid)).toBe(`/portal/auftraege/${main.orderId}#rueckfrage-${toIngrid.id}`);

    const points = await portalPoints(ingrid, { orderId: main.orderId });
    expect(points.mine.filter((p) => p.kind !== "INVOICE").map((p) => p.key)).toEqual([`QUERY:${toIngrid.id}`]);
    expect(points.others.some((p) => p.kind === "QUERY")).toBe(false);
    const visible = async () => (await db.query.findMany({ where: { orderId: main.orderId, ...portalQueryScope(ingrid, { canProvideMaterial: false }) }, select: { id: true } })).map((q) => q.id);
    expect(await visible()).toEqual([toIngrid.id]);

    await expect(portalAnswerQuery(ingrid, { queryId: toTobias.id, answer: "Ich antworte für ihn." })).rejects.toThrow(/Kollegin oder einen Kollegen/);
    await expect(portalDeliverMaterial(ingrid, { materialRequestId: material.id, fileIds: ["x"] })).rejects.toThrow(/andere Kontakte/);
    await expect(portalMaterialUnavailable(ingrid, { materialRequestId: material.id, note: "Gibt es nicht." })).rejects.toThrow(/andere Kontakte/);
    await portalAnswerQuery(ingrid, { queryId: toIngrid.id, answer: "Ja, die Anschrift stimmt." });
    // Wer mitliefert, darf auch eine Rückfrage an die Kollegin beantworten.
    await portalAnswerQuery(marlene, { queryId: toTobias.id, answer: "Ja, alle Fotos sind von uns." });

    await expect(portalAskQuestion(ingrid, { orderId: main.orderId, subject: " ", body: "Text" })).rejects.toMatchObject({ fieldErrors: { subject: expect.any(String) } });
    await expect(portalAskQuestion(ingrid, { orderId: main.orderId, subject: "Zugang", body: "Kennwort: Buch2026" })).rejects.toMatchObject({ fieldErrors: { body: NO_PASSWORDS } });
    const { queryId } = await portalAskQuestion(ingrid, { orderId: main.orderId, subject: "Leistungszeitraum", body: "Welcher Zeitraum steht auf der ersten Rechnung?" });
    const asked = await db.query.findUniqueOrThrow({ where: { id: queryId } });
    expect(asked).toMatchObject({ fromContactId: ingrid.contactId, fromUserId: null, toUserId: expect.any(String), status: "OPEN" });
    expect(await visible()).toEqual(expect.arrayContaining([toIngrid.id, queryId]));
    // Die eigene Frage ist kein offener Punkt des Kunden – am Zug ist die Agentur.
    expect(pointKeys(await portalPoints(ingrid))).not.toContain(`QUERY:${queryId}`);
    expect(await db.activity.count({ where: { orderId: main.orderId, title: "Frage gestellt: Leistungszeitraum", visibility: "CLIENT" } })).toBe(1);
  });
});

describe("Kundenportal – Konto", () => {
  it("der Kontakt ändert die eigenen Angaben; der Name im Portalkonto folgt", async () => {
    const before = await portalProfile(tobias);
    expect(before).toMatchObject({ firstName: "Tobias", lastName: "Reuter", email: tobias.email, company: main.customer.company.name });
    await expect(portalUpdateProfile(tobias, { firstName: " ", lastName: "Reuter" })).rejects.toMatchObject({ fieldErrors: { firstName: expect.any(String) } });
    await expect(portalUpdateProfile(tobias, { firstName: "Tobias", lastName: "Reuter", phone: "ruf mich an" })).rejects.toMatchObject({ fieldErrors: { phone: expect.any(String) } });

    expect(await portalUpdateProfile(tobias, { firstName: "Tobias", lastName: "Reuter-Lang", position: "Marketing", phone: "+49 228 555 01 23", mobile: "" })).toEqual({ name: "Tobias Reuter-Lang", changed: true });
    expect(await db.contact.findUniqueOrThrow({ where: { id: tobias.contactId } })).toMatchObject({ lastName: "Reuter-Lang", position: "Marketing", phone: "+49 228 555 01 23", mobile: null, email: tobias.email });
    expect((await db.user.findUniqueOrThrow({ where: { contactId: tobias.contactId } })).name).toBe("Tobias Reuter-Lang");
    const log = await db.auditLog.findMany({ where: { action: "contact.updated", entityId: tobias.contactId, actorContactId: tobias.contactId } });
    expect(log).toHaveLength(1);
    expect(log[0].companyId).toBe(tobias.companyId);
    // Unverändert speichern ändert nichts und schreibt kein Protokoll.
    expect((await portalUpdateProfile(tobias, { firstName: "Tobias", lastName: "Reuter-Lang", position: "Marketing", phone: "+49 228 555 01 23" })).changed).toBe(false);
    expect(await db.auditLog.count({ where: { action: "contact.updated", entityId: tobias.contactId } })).toBe(1);
    // Andere Kontakte bleiben unberührt.
    expect((await portalProfile(marlene))?.lastName).toBe("Hofstetter");
  });

  it("zeigt je Auftrag, was der Kontakt tun darf", async () => {
    const rights = await portalOrderRights(ingrid);
    expect(rights.find((o) => o.orderId === main.orderId)?.rights).toMatchObject({ canProvideMaterial: false, receivesInvoices: true });
    expect((await portalOrderAccess(marlene, main.orderId))?.rights).toMatchObject({ canApprove: true, canApproveBudget: true });
  });
});
