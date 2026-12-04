import { beforeAll, describe, expect, it } from "vitest";
import type { PortalViewer } from "@/lib/access";
import { addDays, today } from "@/lib/dates";
import { ActionError, ConflictError } from "@/lib/errors";
import { quoteTotals } from "@/lib/quote-calc";
import {
  addLeadEntry,
  applyCallSession,
  assignLeadCompany,
  createCompanyForLead,
  createLead,
  deleteStage,
  duplicateCounts,
  findLeadDuplicates,
  INQUIRY_SERVICES,
  inquiryFormAge,
  inquiryFormToken,
  leadMatchReasons,
  leadValues,
  mergeLeads,
  moveLead,
  reconcileWonLeads,
  reopenLead,
  resetInquiryLimits,
  saveCallSession,
  saveStage,
  stageSince,
  startCallSession,
  submitInquiry,
  type InquiryInput,
} from "@/server/leads";
import { looksLikePassword } from "@/server/portal";
import { portalAcceptQuote, portalAskQuoteQuestion, portalDeclineQuote, portalMayAccept, portalQuote, portalQuoteState } from "@/server/portal-quotes";
import { createNewVersion, createQuote, sendQuote, withdrawQuote } from "@/server/quotes";
import { loadSalesReport, reportLeadWhere, soldQuotes } from "@/server/sales-report";
import type { BaseData } from "../prisma/seed/base";
import { createCustomer, draftMainQuote, MAIN_CUSTOMER, SECOND_CUSTOMER, type Customer, type DraftQuote } from "../prisma/seed/scenario";
import { actor, db, freshBase } from "./helpers";

// Abnahme des Vertriebs: Anfrageformular, Dubletten, Pipeline, Gespräch nach Leitfaden,
// Annahme im Kundenportal und Auswertung – jeweils gegen die Fachfunktionen.

let base: BaseData;
let main: Customer;
let second: Customer;
/** Anfrage aus dem Formular (Tischlerei) – später Ziel der Zusammenführung. */
let formLeadId: string;

const T = today();
const lead = () => actor(base.users.lead);
const viewerOf = (customer: Customer, slot: string): PortalViewer => {
  const contact = customer.contacts[slot];
  return { contactId: contact.id, companyId: customer.company.id, name: `${contact.firstName} ${contact.lastName}`, email: contact.email, preview: false };
};
const versionOf = (id: string) => db.quoteVersion.findUniqueOrThrow({ where: { id }, include: { items: { orderBy: { sortOrder: "asc" } }, quote: true } });
const ordersOf = (versionId: string) => db.order.count({ where: { quoteVersionId: versionId } });

const websiteQuestion = INQUIRY_SERVICES.find((s) => s.key === "website")!.questions[0];
const websiteAnswer = websiteQuestion.options?.[0] ?? "Ja";

function inquiry(over: Partial<InquiryInput> = {}): InquiryInput {
  return {
    companyName: "Tischlerei Bergmann & Söhne",
    contactName: "Frieda Bergmann",
    email: "kontakt@tischlerei-bergmann.example",
    phone: null,
    website: "www.tischlerei-bergmann.example",
    services: ["website", "google-ads"],
    answers: { [websiteQuestion.key]: websiteAnswer },
    budgetRange: "3.000 bis 8.000 €",
    desiredStart: "in ein bis drei Monaten",
    origin: "Empfehlung",
    message: "Wir brauchen eine neue Website und möchten bei Google gefunden werden.",
    ...over,
  };
}

beforeAll(async () => {
  base = await freshBase();
  main = await createCustomer({ ...MAIN_CUSTOMER, accountManagerId: base.users.lead.id });
  second = await createCustomer(SECOND_CUSTOMER);
  resetInquiryLimits();
});

describe("Anfrageformular", () => {
  it("legt die Anfrage in der ersten offenen Phase an und benachrichtigt den Vertrieb", async () => {
    const result = await submitInquiry(inquiry(), { sender: "203.0.113.10" });
    expect(result.created).toBe(true);
    formLeadId = result.leadId;
    const created = await db.lead.findUniqueOrThrow({ where: { id: formLeadId } });
    expect(created.status).toBe("OPEN");
    expect(created.stageId).toBe(base.stages.new);
    expect(created.source).toBe("Empfehlung");
    expect(created.sourceDetail).toBe("Anfrageformular");
    expect(created.services).toEqual(["Website", "Google Ads"]);
    expect((created.answers as Record<string, string>)[websiteQuestion.label]).toBe(websiteAnswer);
    expect(created.ownerId).toBeNull();
    expect(created.companyId).toBeNull();
    expect(await db.activity.count({ where: { leadId: formLeadId } })).toBe(1);
    const link = `/vertrieb/anfragen/${formLeadId}`;
    expect(await db.notification.count({ where: { link, userId: { in: [base.users.owner.id, base.users.lead.id] } } })).toBe(2);
    expect(await db.notification.count({ where: { link, userId: base.users.staff.id } })).toBe(0);
  });

  it("dieselbe Anfrage noch einmal gesendet legt nichts doppelt an", async () => {
    const again = await submitInquiry(inquiry(), { sender: "203.0.113.10" });
    expect(again).toEqual({ leadId: formLeadId, created: false });
    expect(await db.lead.count({ where: { email: "kontakt@tischlerei-bergmann.example" } })).toBe(1);
  });

  it("verlangt Firma, Namen, E-Mail und eine Leistung oder ein Anliegen", async () => {
    await expect(submitInquiry(inquiry({ email: "neu@pruefung.example", services: [], message: null }))).rejects.toMatchObject({ fieldErrors: { services: expect.any(String) } });
    await expect(submitInquiry(inquiry({ email: "keine-adresse" }))).rejects.toMatchObject({ fieldErrors: { email: expect.any(String) } });
    await expect(submitInquiry(inquiry({ email: "neu@pruefung.example", companyName: " " }))).rejects.toMatchObject({ fieldErrors: { companyName: expect.any(String) } });
    expect(await db.lead.count({ where: { email: "neu@pruefung.example" } })).toBe(0);
  });

  it("begrenzt die Menge je Adresse und je Absender", async () => {
    for (let n = 1; n <= 3; n += 1) {
      const result = await submitInquiry(inquiry({ companyName: "Vielschreiber KG", email: "viel@vielschreiber.example", website: null, message: `Nachricht ${n}` }));
      expect(result.created).toBe(true);
    }
    await expect(submitInquiry(inquiry({ companyName: "Vielschreiber KG", email: "viel@vielschreiber.example", website: null, message: "Nachricht 4" }))).rejects.toBeInstanceOf(ActionError);
    expect(await db.lead.count({ where: { email: "viel@vielschreiber.example" } })).toBe(3);

    for (let n = 1; n <= 5; n += 1) {
      await submitInquiry(inquiry({ companyName: `Absenderfirma ${n}`, email: `kontakt@absender-${n}.example`, website: null }), { sender: "198.51.100.7" });
    }
    await expect(submitInquiry(inquiry({ companyName: "Absenderfirma 6", email: "kontakt@absender-6.example", website: null }), { sender: "198.51.100.7" })).rejects.toBeInstanceOf(ActionError);
    expect(await db.lead.count({ where: { email: "kontakt@absender-6.example" } })).toBe(0);
    resetInquiryLimits();
  });

  it("erkennt an der signierten Formularmarke zu schnelle und gefälschte Einsendungen", () => {
    const token = inquiryFormToken(1_800_000_000_000);
    expect(inquiryFormAge(token, 1_800_000_004_000)).toBe(4000);
    expect(inquiryFormAge(`1700000000000.${token.split(".")[1]}`, 1_800_000_004_000)).toBeNull();
    expect(inquiryFormAge("1800000000000", 1_800_000_004_000)).toBeNull();
    expect(inquiryFormAge(null)).toBeNull();
  });

  it("verrät nach außen nichts über bestehende Kunden – intern erscheint der Treffer", async () => {
    const result = await submitInquiry(inquiry({ companyName: "Lindgrün Gartenbau", contactName: "Marlene Hofstetter", email: main.contacts.owner.email!, website: null, message: "Wir möchten zusätzlich Anzeigen schalten." }));
    expect(Object.keys(result).sort()).toEqual(["created", "leadId"]);
    expect(result.created).toBe(true);
    const created = await db.lead.findUniqueOrThrow({ where: { id: result.leadId } });
    expect(created.companyId).toBeNull();
    const hits = await findLeadDuplicates(result.leadId);
    expect(hits.companies.map((c) => c.id)).toContain(main.company.id);
  });
});

describe("Dubletten erkennen und zusammenführen", () => {
  let earlierId: string;
  let quoteId: string;
  let sessionId: string;

  it("erkennt gleiche Adresse, gleiche Domain, ähnlichen Namen und gleiche Telefonnummer", () => {
    const one = { companyName: "Bäckerei Müller GmbH", email: "info@baeckerei-mueller.example", phone: "0251 555 01 23", website: null };
    expect(leadMatchReasons(one, { ...one })).toEqual(expect.arrayContaining(["gleiche E-Mail-Adresse", "gleicher Firmenname", "gleiche Telefonnummer"]));
    expect(leadMatchReasons(one, { companyName: "Ganz anders AG", email: "chef@baeckerei-mueller.example", phone: null, website: null })).toEqual(["gleiche Domain (baeckerei-mueller.example)"]);
    expect(leadMatchReasons(one, { companyName: "Ganz anders AG", email: null, phone: "+49 251 5550123", website: null })).toEqual(["gleiche Telefonnummer"]);
    expect(leadMatchReasons(one, { companyName: "Fahrschule Tempo", email: "post@fahrschule-tempo.example", phone: "0221 555 01 99", website: "fahrschule-tempo.example" })).toEqual([]);
  });

  it("zeigt die frühere Anfrage derselben Firma als mögliche Dublette", async () => {
    const earlier = await createLead({ companyName: "Tischlerei Bergmann", contactName: "Frieda Bergmann", email: "kontakt@tischlerei-bergmann.example", phone: "0251 555 01 77", source: "Telefon", services: ["Beratung"], message: "Erstkontakt am Telefon." }, lead());
    earlierId = earlier.id;
    const hits = await findLeadDuplicates(formLeadId);
    const hit = hits.leads.find((l) => l.id === earlierId);
    expect(hit?.reasons).toContain("gleiche E-Mail-Adresse");
    const counts = await duplicateCounts([formLeadId, earlierId]);
    expect(counts.get(formLeadId)).toBe(1);
    expect(counts.get(earlierId)).toBe(1);
  });

  it("führt zusammen und behält Verlauf, Notizen, Gespräche und Angebote", async () => {
    await addLeadEntry({ leadId: earlierId, type: "NOTE", body: "Rückruf für Dienstag vereinbart." }, lead());
    const guide = await db.callGuide.findFirstOrThrow();
    const { session } = await startCallSession({ leadId: earlierId, guideId: guide.id }, lead());
    sessionId = session.id;
    await saveCallSession({ sessionId, answers: { summary: "Tischlerei mit zwölf Mitarbeitenden." }, notes: "Sehr interessiert." });
    const company = await createCompanyForLead({ leadId: earlierId, acceptDuplicates: true }, lead());
    const quote = await createQuote({ companyId: company.id, leadId: earlierId, title: "Website für die Tischlerei" }, lead());
    quoteId = quote.id;
    const before = await db.activity.count({ where: { leadId: { in: [earlierId, formLeadId] } } });

    const result = await mergeLeads({ sourceId: earlierId, targetId: formLeadId }, lead());
    expect(result).toEqual({ targetId: formLeadId, merged: true });

    const source = await db.lead.findUniqueOrThrow({ where: { id: earlierId } });
    const target = await db.lead.findUniqueOrThrow({ where: { id: formLeadId } });
    expect(source.status).toBe("MERGED");
    expect(source.mergedIntoId).toBe(formLeadId);
    expect(target.status).toBe("OPEN");
    expect(target.companyId).toBe(company.id);
    expect(target.phone).toBe("0251 555 01 77");
    expect(target.services).toEqual(expect.arrayContaining(["Website", "Google Ads", "Beratung"]));
    // Nichts geht verloren: Alles hängt jetzt an der Zielanfrage, dazu der Eintrag über die Zusammenführung.
    expect(await db.activity.count({ where: { leadId: earlierId } })).toBe(0);
    expect(await db.activity.count({ where: { leadId: formLeadId } })).toBe(before + 1);
    expect(await db.activity.count({ where: { leadId: formLeadId, body: { contains: "Rückruf für Dienstag" } } })).toBe(1);
    expect((await db.quote.findUniqueOrThrow({ where: { id: quoteId } })).leadId).toBe(formLeadId);
    expect((await db.callSession.findUniqueOrThrow({ where: { id: sessionId } })).leadId).toBe(formLeadId);
    expect(await db.auditLog.count({ where: { action: "lead.merged", entityId: formLeadId } })).toBe(1);
    // Die zusammengeführte Anfrage gilt nicht mehr als Dublette.
    expect((await findLeadDuplicates(formLeadId)).leads.map((l) => l.id)).not.toContain(earlierId);
  });

  it("wirkt beim zweiten Mal nicht erneut und lässt sich nicht umkehren", async () => {
    const before = await db.activity.count({ where: { leadId: formLeadId } });
    expect(await mergeLeads({ sourceId: earlierId, targetId: formLeadId }, lead())).toEqual({ targetId: formLeadId, merged: false });
    expect(await db.activity.count({ where: { leadId: formLeadId } })).toBe(before);
    expect(await db.auditLog.count({ where: { action: "lead.merged", entityId: formLeadId } })).toBe(1);
    await expect(mergeLeads({ sourceId: formLeadId, targetId: earlierId }, lead())).rejects.toBeInstanceOf(ActionError);
    await expect(mergeLeads({ sourceId: formLeadId, targetId: formLeadId }, lead())).rejects.toBeInstanceOf(ActionError);
  });
});

describe("Pipeline", () => {
  let leadId: string;

  it("verschiebt eine Anfrage einmal und hält den Wechsel im Verlauf fest", async () => {
    const created = await createLead({ companyName: "Fahrschule Tempo", contactName: "Deniz Kaya", email: "post@fahrschule-tempo.example", source: "Messe", services: ["Meta Ads"], valueCents: 250000 }, lead());
    leadId = created.id;
    expect(created.stageId).toBe(base.stages.new);
    expect(await moveLead({ leadId, stageId: base.stages.qualified }, lead())).toEqual({ changed: true, status: "OPEN" });
    expect(await moveLead({ leadId, stageId: base.stages.qualified }, lead())).toEqual({ changed: false, status: "OPEN" });
    const moves = await db.activity.findMany({ where: { leadId, type: "STATUS", meta: { path: ["kind"], equals: "lead.stage" } } });
    expect(moves).toHaveLength(1);
    const since = await stageSince([{ id: leadId, createdAt: created.createdAt }]);
    expect(since.get(leadId)!.getTime()).toBeGreaterThanOrEqual(created.createdAt.getTime());
    const values = await leadValues([{ id: leadId, valueCents: 250000 }]);
    expect(values.get(leadId)).toMatchObject({ quote: null, estimateCents: 250000 });
  });

  it("verlangt für „verloren“ einen Verlustgrund", async () => {
    await expect(moveLead({ leadId, stageId: base.stages.lost }, lead())).rejects.toMatchObject({ fieldErrors: { lostReasonId: expect.any(String) } });
    expect((await db.lead.findUniqueOrThrow({ where: { id: leadId } })).status).toBe("OPEN");
    const reason = await db.lostReason.findFirstOrThrow({ where: { label: "Preis" } });
    expect(await moveLead({ leadId, stageId: base.stages.lost, lostReasonId: reason.id, lostNote: "Im Frühjahr noch einmal melden." }, lead())).toEqual({ changed: true, status: "LOST" });
    const lost = await db.lead.findUniqueOrThrow({ where: { id: leadId } });
    expect(lost.lostReasonId).toBe(reason.id);
    expect(lost.lostNote).toBe("Im Frühjahr noch einmal melden.");
    expect(lost.closedAt).not.toBeNull();
  });

  it("öffnet eine verlorene Anfrage wieder", async () => {
    await reopenLead(leadId, lead());
    const open = await db.lead.findUniqueOrThrow({ where: { id: leadId } });
    expect(open.status).toBe("OPEN");
    expect(open.closedAt).toBeNull();
    expect(open.lostReasonId).toBeNull();
    const reason = await db.lostReason.findFirstOrThrow({ where: { label: "Preis" } });
    await moveLead({ leadId, stageId: base.stages.lost, lostReasonId: reason.id }, lead());
  });

  it("legt Phasen an und löscht nur leere", async () => {
    const stage = await saveStage({ name: "Erstgespräch geführt" }, lead());
    expect(stage.kind).toBe("OPEN");
    await expect(saveStage({ name: "erstgespräch geführt" }, lead())).rejects.toBeInstanceOf(ActionError);
    await expect(deleteStage(base.stages.new, lead())).rejects.toBeInstanceOf(ActionError);
    await deleteStage(stage.id, lead());
    expect(await db.pipelineStage.findUnique({ where: { id: stage.id } })).toBeNull();
  });
});

describe("Gespräch nach Leitfaden", () => {
  it("übernimmt Antworten genau einmal in die Kundenakte", async () => {
    const guide = await db.callGuide.findFirstOrThrow();
    const created = await createLead({ companyName: "Lindgrün Garten- und Landschaftsbau", source: "Empfehlung", services: ["Website"] }, lead());
    const first = await startCallSession({ leadId: created.id, guideId: guide.id }, lead());
    const second = await startCallSession({ leadId: created.id, guideId: guide.id }, lead());
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.session.id).toBe(first.session.id);
    const sessionId = first.session.id;

    await expect(saveCallSession({ sessionId, answers: { budget: "sehr viel" } })).rejects.toMatchObject({ fieldErrors: { "a:budget": expect.any(String) } });
    await saveCallSession({ sessionId, answers: { summary: "Garten- und Landschaftsbau mit 25 Mitarbeitenden.", zielgruppe: "Hausbesitzer im Münsterland.", entscheider: "Frau Hofstetter", budget: "8.000 bis 15.000 €" }, notes: "Start im Frühjahr." });
    await expect(applyCallSession(sessionId, lead())).rejects.toBeInstanceOf(ActionError);

    await assignLeadCompany({ leadId: created.id, companyId: main.company.id }, lead());
    const applied = await applyCallSession(sessionId, lead());
    expect(applied).toMatchObject({ applied: 2, kept: 0, already: false, companyId: main.company.id });
    const facts = await db.companyFact.findMany({ where: { companyId: main.company.id, key: { in: ["company.summary", "company.target_group"] } } });
    expect(facts).toHaveLength(2);
    expect(facts.every((f) => f.sourceType === "CALL" && f.sourceId === sessionId)).toBe(true);
    expect(facts.find((f) => f.key === "company.summary")?.value).toBe("Garten- und Landschaftsbau mit 25 Mitarbeitenden.");

    expect(await applyCallSession(sessionId, lead())).toMatchObject({ applied: 0, already: true });
    expect(await db.companyFact.count({ where: { companyId: main.company.id, key: "company.summary" } })).toBe(1);
    expect(await db.auditLog.count({ where: { action: "call_session.applied", entityId: sessionId } })).toBe(1);
    await expect(saveCallSession({ sessionId, answers: { summary: "Nachträglich geändert." } })).rejects.toBeInstanceOf(ActionError);
  });

  it("überschreibt keine Angabe, die der Kunde oder das Team bereits gepflegt hat", async () => {
    const guide = await db.callGuide.findFirstOrThrow();
    await db.companyFact.create({ data: { companyId: second.company.id, key: "company.summary", label: "Kurzbeschreibung", value: "Rösterei mit eigenem Onlineshop.", sourceType: "MANUAL" } });
    const created = await createLead({ companyName: second.company.name, source: "Bestandskunde", services: ["Meta Ads"] }, lead());
    await assignLeadCompany({ leadId: created.id, companyId: second.company.id }, lead());
    const { session } = await startCallSession({ leadId: created.id, guideId: guide.id }, lead());
    await saveCallSession({ sessionId: session.id, answers: { summary: "Kaffee.", zielgruppe: "Kaffeeliebhaber." } });
    expect(await applyCallSession(session.id, lead())).toMatchObject({ applied: 1, kept: 1, already: false });
    expect((await db.companyFact.findUniqueOrThrow({ where: { companyId_key: { companyId: second.company.id, key: "company.summary" } } })).value).toBe("Rösterei mit eigenem Onlineshop.");
  });
});

describe("Angebot im Kundenportal", () => {
  let draft: DraftQuote;
  let leadId: string;
  let optionalId: string;
  let variantIds: string[];

  const totalsFor = async (versionId: string, chosen: string[]) => {
    const version = await versionOf(versionId);
    const set = new Set(chosen);
    return quoteTotals(version.items.map((i) => ({ ...i, selected: i.optionGroup || i.isOptional ? set.has(i.id) : true })));
  };

  beforeAll(async () => {
    const created = await createLead({ companyName: main.company.name, source: "Empfehlung", services: ["Website", "Google Ads"] }, lead());
    leadId = created.id;
    await assignLeadCompany({ leadId, companyId: main.company.id, contactId: main.contacts.owner.id }, lead());
    draft = await draftMainQuote(base, main);
    await db.quote.update({ where: { id: draft.quoteId }, data: { leadId } });
    optionalId = Object.values(draft.items).find((i) => i.isOptional && !i.optionGroup)!.id;
    variantIds = Object.values(draft.items)
      .filter((i) => i.optionGroup)
      .map((i) => i.id);
  });

  it("zeigt Entwürfe nie und versandte Fassungen nur Kontakten der eigenen Firma", async () => {
    expect(await portalQuote(viewerOf(main, "owner"), draft.quoteId)).toBeNull();
    await sendQuote({ versionId: draft.versionId }, lead());
    const seen = await portalQuote(viewerOf(main, "owner"), draft.quoteId);
    expect(seen?.versions).toHaveLength(1);
    expect(portalQuoteState(seen!, seen!.versions[0], T)).toBe("OPEN");
    // Fremder Kunde und ein Kontakt, an den das Angebot nicht gerichtet ist: nicht vorhanden.
    expect(await portalQuote(viewerOf(second, "owner"), draft.quoteId)).toBeNull();
    expect(await portalQuote(viewerOf(main, "marketing"), draft.quoteId)).toBeNull();
    const input = { versionId: draft.versionId, selectedIds: [], name: "Selin Yıldız" };
    await expect(portalAcceptQuote(viewerOf(second, "owner"), input)).rejects.toThrow("nicht gefunden");
    await expect(portalAcceptQuote(viewerOf(main, "marketing"), input)).rejects.toThrow("nicht gefunden");
    await expect(portalAskQuoteQuestion(viewerOf(second, "owner"), { versionId: draft.versionId, body: "Was kostet das?" })).rejects.toThrow("nicht gefunden");
    await expect(portalDeclineQuote(viewerOf(second, "owner"), { versionId: draft.versionId })).rejects.toThrow("nicht gefunden");
    expect((await versionOf(draft.versionId)).status).toBe("SENT");
  });

  it("nimmt Rückfragen zu einer Position auf – ohne Dopplung und ohne Passwörter", async () => {
    const viewer = viewerOf(main, "owner");
    const asked = await portalAskQuoteQuestion(viewer, { versionId: draft.versionId, itemId: optionalId, body: "Können wir die Zusatzseite später nachbuchen?" });
    expect(asked.created).toBe(true);
    expect(await portalAskQuoteQuestion(viewer, { versionId: draft.versionId, itemId: optionalId, body: "Können wir die Zusatzseite später nachbuchen?" })).toEqual({ questionId: asked.questionId, created: false });
    const question = await db.quoteQuestion.findUniqueOrThrow({ where: { id: asked.questionId } });
    expect(question).toMatchObject({ quoteVersionId: draft.versionId, quoteItemId: optionalId, authorContactId: viewer.contactId, answer: null });
    const secret = "Unser Zugang: Passwort: Sommer2026!";
    expect(looksLikePassword(secret)).toBe(true);
    await expect(portalAskQuoteQuestion(viewer, { versionId: draft.versionId, body: secret })).rejects.toMatchObject({ fieldErrors: { body: expect.any(String) } });
    await expect(portalAskQuoteQuestion(viewer, { versionId: draft.versionId, itemId: "fremde-position", body: "Gehört die dazu?" })).rejects.toBeInstanceOf(ActionError);
    expect(await db.quoteQuestion.count({ where: { quoteVersionId: draft.versionId } })).toBe(1);
  });

  it("weist eine Annahme mit veraltetem Betrag oder zwei Varianten zurück", async () => {
    const viewer = viewerOf(main, "owner");
    await expect(portalAcceptQuote(viewer, { versionId: draft.versionId, selectedIds: [optionalId], name: viewer.name, shownOneTimeGrossCents: 1, shownMonthlyNetCents: 1 })).rejects.toBeInstanceOf(ConflictError);
    await expect(portalAcceptQuote(viewer, { versionId: draft.versionId, selectedIds: variantIds, name: viewer.name })).rejects.toBeInstanceOf(ActionError);
    await expect(portalAcceptQuote(viewer, { versionId: draft.versionId, selectedIds: [], name: "  " })).rejects.toMatchObject({ fieldErrors: { name: expect.any(String) } });
    expect((await versionOf(draft.versionId)).status).toBe("SENT");
    expect(await ordersOf(draft.versionId)).toBe(0);
  });

  it("speichert Auswahl und bestätigten Betrag und legt genau einen Auftrag an", async () => {
    const viewer = viewerOf(main, "owner");
    const chosen = [optionalId, variantIds[1]];
    const totals = await totalsFor(draft.versionId, chosen);
    const without = await totalsFor(draft.versionId, []);
    expect(totals.oneTime.netCents).toBeGreaterThan(without.oneTime.netCents);
    expect(totals.monthly.netCents).toBeGreaterThan(without.monthly.netCents);

    const result = await portalAcceptQuote(viewer, { versionId: draft.versionId, selectedIds: chosen, name: "Marlene Hofstetter", shownOneTimeGrossCents: totals.oneTime.grossCents, shownMonthlyNetCents: totals.monthly.netCents });
    expect(result).toMatchObject({ quoteId: draft.quoteId, versionNo: 1, already: false });

    const version = await versionOf(draft.versionId);
    expect(version.status).toBe("ACCEPTED");
    expect(version.quote.status).toBe("ACCEPTED");
    expect(version.acceptedByContactId).toBe(viewer.contactId);
    expect(version.acceptedByName).toBe("Marlene Hofstetter");
    expect(version.confirmedNetCents).toBe(totals.oneTime.netCents);
    expect(version.confirmedGrossCents).toBe(totals.oneTime.grossCents);
    expect(version.confirmedMonthlyNetCents).toBe(totals.monthly.netCents);
    const expected = version.items.filter((i) => (i.optionGroup || i.isOptional ? chosen.includes(i.id) : true)).map((i) => i.id);
    expect([...(version.acceptanceSelection as string[])].sort()).toEqual([...expected].sort());
    expect(version.items.filter((i) => i.selected).map((i) => i.id).sort()).toEqual([...expected].sort());

    // Genau ein Auftrag, mit der gewählten Option und ohne die nicht gewählte Variante.
    expect(await ordersOf(draft.versionId)).toBe(1);
    const order = await db.order.findUniqueOrThrow({ where: { quoteVersionId: draft.versionId }, include: { items: true } });
    const titles = order.items.map((i) => i.title);
    const titleOf = (id: string) => version.items.find((i) => i.id === id)!.title;
    expect(titles).toContain(titleOf(optionalId));
    expect(titles).toContain(titleOf(variantIds[1]));
    expect(titles).not.toContain(titleOf(variantIds[0]));
    expect(result.orderId).toBe(order.id);

    // Die Anfrage dahinter gilt als gewonnen; ihr Wert kommt jetzt aus dem bestätigten Angebot.
    const won = await db.lead.findUniqueOrThrow({ where: { id: leadId } });
    expect(won.status).toBe("WON");
    expect(won.stageId).toBe(base.stages.won);
    const values = await leadValues([{ id: leadId, valueCents: null }]);
    expect(values.get(leadId)).toMatchObject({ oneTimeNetCents: totals.oneTime.netCents, monthlyNetCents: totals.monthly.netCents, quote: { confirmed: true } });
    expect(await reconcileWonLeads()).toBe(0);
  });

  it("eine zweite Bestätigung ändert nichts", async () => {
    const viewer = viewerOf(main, "owner");
    const before = await versionOf(draft.versionId);
    const again = await portalAcceptQuote(viewer, { versionId: draft.versionId, selectedIds: [], name: "Marlene Hofstetter" });
    expect(again.already).toBe(true);
    const after = await versionOf(draft.versionId);
    expect(after.acceptedAt).toEqual(before.acceptedAt);
    expect(after.confirmedNetCents).toBe(before.confirmedNetCents);
    expect(after.acceptanceSelection).toEqual(before.acceptanceSelection);
    expect(await ordersOf(draft.versionId)).toBe(1);
    expect(await db.auditLog.count({ where: { action: "quote.accepted", entityId: draft.versionId } })).toBe(1);
    expect(portalQuoteState(after.quote, after, T)).toBe("ACCEPTED");
    await expect(portalDeclineQuote(viewer, { versionId: draft.versionId })).rejects.toBeInstanceOf(ActionError);
    await expect(portalAskQuoteQuestion(viewer, { versionId: draft.versionId, body: "Noch eine Frage" })).rejects.toBeInstanceOf(ActionError);
  });

  it("annehmen darf der Empfänger oder ein Kontakt mit Budgetverantwortung", async () => {
    const other = await draftMainQuote(base, second, { title: "Website für die Rösterei" });
    await sendQuote({ versionId: other.versionId }, lead());
    const quote = await db.quote.findUniqueOrThrow({ where: { id: other.quoteId } });
    const shop = viewerOf(second, "shop");
    expect(await portalQuote(shop, other.quoteId)).toBeNull();
    // Als Hauptkontakt sieht er das Angebot, entscheiden darf er ohne Budgetverantwortung nicht.
    await db.contact.update({ where: { id: shop.contactId }, data: { isPrimary: true } });
    expect(await portalQuote(shop, other.quoteId)).not.toBeNull();
    expect(await portalMayAccept(shop, quote)).toBe(false);
    await expect(portalAcceptQuote(shop, { versionId: other.versionId, selectedIds: [], name: shop.name })).rejects.toThrow("Budgetverantwortung");
    await expect(portalDeclineQuote(shop, { versionId: other.versionId })).rejects.toThrow("Budgetverantwortung");
    expect((await portalAskQuoteQuestion(shop, { versionId: other.versionId, body: "Wer ist unser Ansprechpartner?" })).created).toBe(true);
    expect((await versionOf(other.versionId)).status).toBe("SENT");
    expect(await portalMayAccept(viewerOf(second, "owner"), quote)).toBe(true);
    await db.contact.update({ where: { id: shop.contactId }, data: { responsibilities: ["Material", "Budget"] } });
    expect(await portalMayAccept(shop, quote)).toBe(true);
    expect(await portalMayAccept(viewerOf(main, "owner"), quote)).toBe(false);

    // Zwei Bestätigungen zur selben Zeit: eine Annahme, ein Auftrag.
    const owner = viewerOf(second, "owner");
    const input = { versionId: other.versionId, selectedIds: [], name: owner.name };
    const results = await Promise.all([portalAcceptQuote(owner, input), portalAcceptQuote(shop, input)]);
    expect(results.map((r) => r.already).sort()).toEqual([false, true]);
    expect(await ordersOf(other.versionId)).toBe(1);
    expect(await db.auditLog.count({ where: { action: "quote.accepted", entityId: other.versionId } })).toBe(1);
  });

  it("abgelaufene, ersetzte, abgelehnte und zurückgezogene Fassungen lassen sich nicht annehmen", async () => {
    const viewer = viewerOf(main, "owner");
    const next = await draftMainQuote(base, main, { title: "Erweiterung der Website" });
    await sendQuote({ versionId: next.versionId }, lead());

    // Abgelaufen
    await db.quoteVersion.update({ where: { id: next.versionId }, data: { validUntil: addDays(T, -1) } });
    let version = await versionOf(next.versionId);
    expect(portalQuoteState(version.quote, version, T)).toBe("EXPIRED");
    await expect(portalAcceptQuote(viewer, { versionId: next.versionId, selectedIds: [], name: viewer.name })).rejects.toThrow("gültig");
    expect((await versionOf(next.versionId)).status).toBe("SENT");
    expect(await ordersOf(next.versionId)).toBe(0);
    expect((await portalAskQuoteQuestion(viewer, { versionId: next.versionId, body: "Können Sie das Angebot verlängern?" })).created).toBe(true);

    // Ersetzt durch eine neue Fassung
    await db.quoteVersion.update({ where: { id: next.versionId }, data: { validUntil: addDays(T, 14) } });
    await createNewVersion(next.quoteId, lead());
    const draftV2 = await db.quoteVersion.findFirstOrThrow({ where: { quoteId: next.quoteId, versionNo: 2 } });
    expect((await portalQuote(viewer, next.quoteId))?.versions.map((v) => v.versionNo)).toEqual([1]);
    await sendQuote({ versionId: draftV2.id }, lead());
    version = await versionOf(next.versionId);
    expect(portalQuoteState(version.quote, version, T)).toBe("SUPERSEDED");
    await expect(portalAcceptQuote(viewer, { versionId: next.versionId, selectedIds: [], name: viewer.name })).rejects.toBeInstanceOf(ConflictError);
    expect((await portalQuote(viewer, next.quoteId))?.versions.map((v) => v.versionNo)).toEqual([2, 1]);

    // Abgelehnt – ein zweites Mal ändert nichts
    expect(await portalDeclineQuote(viewer, { versionId: draftV2.id, reason: "Wir warten bis zum Frühjahr." })).toEqual({ quoteId: next.quoteId, already: false });
    expect(await portalDeclineQuote(viewer, { versionId: draftV2.id })).toEqual({ quoteId: next.quoteId, already: true });
    version = await versionOf(draftV2.id);
    expect(version.declineReason).toBe("Wir warten bis zum Frühjahr.");
    expect(portalQuoteState(version.quote, version, T)).toBe("DECLINED");
    await expect(portalAcceptQuote(viewer, { versionId: draftV2.id, selectedIds: [], name: viewer.name })).rejects.toBeInstanceOf(ActionError);

    // Zurückgezogen
    const withdrawn = await draftMainQuote(base, main, { title: "Zurückgezogenes Angebot" });
    await sendQuote({ versionId: withdrawn.versionId }, lead());
    await withdrawQuote(withdrawn.quoteId, lead());
    version = await versionOf(withdrawn.versionId);
    expect(portalQuoteState(version.quote, version, T)).toBe("WITHDRAWN");
    await expect(portalAcceptQuote(viewer, { versionId: withdrawn.versionId, selectedIds: [], name: viewer.name })).rejects.toThrow("zurückgezogen");
    expect(await db.order.count({ where: { quoteId: { in: [next.quoteId, withdrawn.quoteId] } } })).toBe(0);
  });
});

describe("Auswertung", () => {
  const period = { from: addDays(T, -30), to: T };

  it("zählt Anfragen nach Herkunft, Leistung und Verlustgrund – jede Zahl stimmt mit der Liste dahinter überein", async () => {
    const report = await loadSalesReport(period, {});
    const where = reportLeadWhere(period);
    expect(report.total.received).toBe(await db.lead.count({ where }));
    expect(report.total.open + report.total.won + report.total.lost).toBe(report.total.received);
    expect(report.total.won).toBe(await db.lead.count({ where: { AND: [where, { status: "WON" }] } }));
    expect(report.total.lost).toBe(1);
    expect(report.total.closeRateBp).toBe(Math.round((report.total.won * 10000) / (report.total.won + report.total.lost)));
    expect(report.bySource.reduce((sum, row) => sum + row.received, 0)).toBe(report.total.received);
    for (const row of report.bySource) expect(row.received).toBe(await db.lead.count({ where: { AND: [where, { source: row.key }] } }));
    // Zusammengeführte Anfragen zählen nicht mit.
    expect(await db.lead.count({ where: { status: "MERGED" } })).toBe(1);
    expect(report.bySource.find((r) => r.key === "Telefon")).toBeUndefined();
    // Nichts entschieden: Die Quote bleibt leer, nie 0 %.
    const messe = report.bySource.find((r) => r.key === "Messe");
    expect(messe).toMatchObject({ received: 1, lost: 1, won: 0, closeRateBp: 0 });
    const form = report.bySource.find((r) => r.key === "Bestandskunde");
    expect(form).toMatchObject({ received: 1, open: 1, closeRateBp: null });
    const website = report.byRequested.find((r) => r.key === "Website");
    expect(website?.received).toBe(await db.lead.count({ where: { AND: [where, { services: { has: "Website" } }] } }));
    expect(report.byReason).toEqual([{ key: (await db.lostReason.findFirstOrThrow({ where: { label: "Preis" } })).id, label: "Preis", count: 1 }]);
    expect(report.daysToClose).toMatchObject({ count: report.total.won, median: 0, shortest: 0, longest: 0 });
  });

  it("zeigt verkaufte Leistungen aus den angenommenen Fassungen und achtet auf den Kundenzugriff", async () => {
    const report = await loadSalesReport(period, {});
    expect(report.acceptedQuotes).toBe(2);
    const websiteRow = report.sold.find((row) => row.key === `s:${base.services["website"].id}`);
    expect(websiteRow?.quotes).toBe(2);
    const accepted = await db.quoteVersion.findMany({ where: { status: "ACCEPTED" }, select: { confirmedNetCents: true, confirmedMonthlyNetCents: true } });
    expect(report.sold.reduce((sum, row) => sum + row.oneTimeNetCents, 0)).toBe(accepted.reduce((sum, v) => sum + (v.confirmedNetCents ?? 0), 0));
    expect(report.sold.reduce((sum, row) => sum + row.monthlyNetCents, 0)).toBe(accepted.reduce((sum, v) => sum + (v.confirmedMonthlyNetCents ?? 0), 0));
    // Die gewählte Variante wurde einmal verkauft, die nicht gewählte gar nicht.
    const plus = report.sold.find((row) => row.key === `s:${base.services["care-plus"].id}`);
    expect(plus?.quotes).toBe(1);
    expect(report.sold.find((row) => row.key === `s:${base.services["care-basic"].id}`)).toBeUndefined();
    expect(await soldQuotes(period, {}, plus!.key)).toHaveLength(1);
    expect(await soldQuotes(period, {})).toHaveLength(2);

    // Wer nur einen Kunden sehen darf, sieht nur dessen Angebote.
    const scoped = await loadSalesReport(period, { company: { id: second.company.id } });
    expect(scoped.acceptedQuotes).toBe(1);
    expect(await soldQuotes(period, { company: { id: second.company.id } })).toHaveLength(1);
    // Außerhalb des Zeitraums: nichts, und nichts erfunden.
    const empty = await loadSalesReport({ from: addDays(T, -400), to: addDays(T, -370) }, {});
    expect(empty.total).toMatchObject({ received: 0, closeRateBp: null });
    expect(empty.sold).toEqual([]);
    expect(empty.daysToClose).toEqual({ count: 0, median: null, shortest: null, longest: null });
  });
});
