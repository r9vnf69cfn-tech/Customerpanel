import { beforeAll, describe, expect, it } from "vitest";
import { today } from "@/lib/dates";
import { composeMail } from "@/server/mail";
import { createManualOrder, previewManualOrder, type ManualOrderInput } from "@/server/order-admin";
import type { MergedSection } from "@/server/orders";
import { diffTemplates, templateIssues, type TemplateDefinition } from "@/server/template-types";
import {
  adoptSuggestion,
  applyTransfer,
  discardEmailDraft,
  listTemplates,
  loadEmailTemplate,
  loadTemplateState,
  publishEmailDraft,
  publishTemplateDraft,
  saveEmailDraft,
  saveTemplateDraft,
  sendTestEmail,
  templateSuggestions,
  testTemplate,
  transferCandidates,
  transferPreview,
} from "@/server/templates";
import type { BaseData } from "../prisma/seed/base";
import { MAIN_CUSTOMER, SECOND_CUSTOMER, createCustomer, type Customer } from "../prisma/seed/scenario";
import { actor, db, freshBase } from "./helpers";

// Vorlagen: Entwurf → Test → Veröffentlichung. Neue Aufträge nehmen die neue Fassung,
// bestehende behalten ihre (Abnahme 14). Gezielte Übernahme ergänzt nur Ausgewähltes.

let base: BaseData;
let first: Customer;
let second: Customer;
let templateId: string;
let existingOrderId: string;
let existingItemId: string;
let v1: TemplateDefinition;

const owner = () => actor(base.users.owner);
const orderInput = (customer: Customer, title: string): ManualOrderInput => ({
  companyId: customer.company.id,
  title,
  startDate: today(),
  leadUserId: base.users.lead.id,
  items: [{ serviceId: base.services["website"].id }],
});
const questionsOf = async (orderId: string) => {
  const briefing = await db.briefing.findFirstOrThrow({ where: { orderId } });
  return ((briefing.definition as unknown as { sections: MergedSection[] }).sections ?? []).flatMap((s) => s.questions);
};

/** Fassung 2: eine neue Frage, eine geänderte Frage, neues Material, neue Aufgabe, drei Korrekturrunden. */
function changed(def: TemplateDefinition): TemplateDefinition {
  const next = structuredClone(def);
  next.briefing[0].questions[0].label = `${next.briefing[0].questions[0].label} (bitte ausführlich)`;
  next.briefing[0].questions.push({ key: "barrierefrei", label: "Soll die Website barrierefrei nach WCAG umgesetzt werden?", type: "yesno", required: true, help: "Öffentliche Stellen sind dazu verpflichtet." });
  next.briefing[0].questions.push({ key: "barrierefrei_stufe", label: "Welche Stufe wird verlangt?", type: "select", options: ["AA", "AAA"], required: false, dependsOn: { key: "barrierefrei", equals: ["ja"] } });
  next.materials.push({ key: "styleguide", title: "Gestaltungsrichtlinie", required: false });
  next.tasks.push({ key: "a11y_check", title: "Barrierefreiheit prüfen", role: "UNASSIGNED", offsetDays: 36, estimateMinutes: 120, dependsOn: ["build_pages"], blockedByMaterial: ["styleguide"] });
  next.approval.includedRevisions = 3;
  return next;
}

beforeAll(async () => {
  base = await freshBase();
  first = await createCustomer({ ...MAIN_CUSTOMER, accountManagerId: base.users.lead.id });
  second = await createCustomer({ ...SECOND_CUSTOMER, accountManagerId: base.users.lead.id });
  templateId = base.templates["website"].id;
  const order = await createManualOrder(orderInput(first, "Bestehende Website"), actor(base.users.lead));
  existingOrderId = order.id;
  existingItemId = (await db.orderItem.findFirstOrThrow({ where: { orderId: order.id } })).id;
  v1 = (await loadTemplateState(templateId))!.working;
});

describe("Prüfung einer Vorlage", () => {
  it("findet doppelte Kennungen, fehlende Abhängigkeiten und Kreise – jeweils am Feld", () => {
    expect(templateIssues(v1)).toEqual([]);
    const broken = structuredClone(v1);
    broken.briefing[0].questions.push({ ...broken.briefing[0].questions[0] });
    broken.briefing[0].questions.push({ key: "folge", label: "Folgefrage", type: "text", required: false, dependsOn: { key: "gibt_es_nicht", equals: ["ja"] } });
    broken.tasks[0].dependsOn = [broken.tasks[1].key];
    broken.tasks[1].dependsOn = [broken.tasks[0].key];
    broken.tasks[2].milestoneKey = "unbekannt";
    const issues = templateIssues(broken);
    const n = broken.briefing[0].questions.length;
    expect(issues.find((i) => i.path === `briefing.0.questions.${n - 2}.key`)?.message).toMatch(/schon eine andere Frage/);
    expect(issues.find((i) => i.path === `briefing.0.questions.${n - 1}.dependsOn`)?.message).toMatch(/gibt es nicht/);
    expect(issues.filter((i) => /im Kreis/.test(i.message)).map((i) => i.path)).toEqual(["tasks.0.dependsOn", "tasks.1.dependsOn"]);
    expect(issues.find((i) => i.path === "tasks.2.milestoneKey")).toBeTruthy();
  });

  it("erkennt Fragen, die sich gegenseitig bedingen", () => {
    const loop = structuredClone(v1);
    loop.briefing[0].questions = [
      { key: "a", label: "A", type: "yesno", required: false, dependsOn: { key: "b", equals: ["ja"] } },
      { key: "b", label: "B", type: "yesno", required: false, dependsOn: { key: "a", equals: ["ja"] } },
    ];
    expect(templateIssues(loop).filter((i) => /im Kreis/.test(i.message))).toHaveLength(2);
  });
});

describe("Entwurf", () => {
  it("ohne Abweichung entsteht kein Entwurf", async () => {
    const result = await saveTemplateDraft({ templateId, definition: v1 }, owner());
    expect(result.draft).toBe(false);
    expect(await db.workflowTemplateVersion.count({ where: { templateId } })).toBe(1);
  });

  it("ein Entwurf mit Fehlern wird gespeichert, aber nicht veröffentlicht", async () => {
    const broken = changed(v1);
    broken.tasks[broken.tasks.length - 1].dependsOn = ["gibt_es_nicht"];
    const saved = await saveTemplateDraft({ templateId, definition: broken }, owner());
    expect(saved).toMatchObject({ draft: true, versionNo: 2 });
    expect(saved.issues.map((i) => i.path)).toEqual([`tasks.${broken.tasks.length - 1}.dependsOn`]);
    await expect(publishTemplateDraft({ templateId, changeNote: "Barrierefreiheit", expectedVersion: saved.lockVersion }, owner())).rejects.toThrow(/noch einen Fehler/);
    // Veralteter Stand eines zweiten Bearbeiters wird abgewiesen.
    await expect(saveTemplateDraft({ templateId, definition: changed(v1), expectedVersion: 99 }, owner())).rejects.toThrow();
    const fixed = await saveTemplateDraft({ templateId, definition: changed(v1), expectedVersion: saved.lockVersion }, owner());
    expect(fixed.issues).toEqual([]);
    expect(await db.workflowTemplateVersion.count({ where: { templateId } })).toBe(2);
  });

  it("wirkt nicht auf neue Aufträge, lässt sich aber testen, ohne etwas anzulegen", async () => {
    const before = { orders: await db.order.count(), tasks: await db.task.count(), briefings: await db.briefing.count() };
    const live = await previewManualOrder(db, orderInput(second, "Vorschau"));
    expect(live.items[0].templateVersionNo).toBe(1);
    expect(live.briefing.sections.flatMap((s) => s.questions).some((q) => q.key.endsWith(".barrierefrei"))).toBe(false);

    const test = (await testTemplate({ templateId }))!;
    expect(test.version).toEqual({ versionNo: 2, draft: true });
    expect(test.plan.items[0].templateVersionNo).toBe(2);
    const questions = test.plan.briefing.sections.flatMap((s) => s.questions);
    expect(questions.find((q) => q.key === "test.barrierefrei_stufe")?.dependsOn).toEqual({ key: "test.barrierefrei", equals: ["ja"] });
    expect(test.plan.items[0].tasks.map((t) => t.key)).toContain("a11y_check");
    expect(test.plan.materials.map((m) => m.key)).toContain("styleguide");
    expect({ orders: await db.order.count(), tasks: await db.task.count(), briefings: await db.briefing.count() }).toEqual(before);
  });

  it("zeigt im Vergleich, was hinzukommt und was sich ändert", async () => {
    const state = (await loadTemplateState(templateId))!;
    expect(state.published?.versionNo).toBe(1);
    const diff = diffTemplates(state.published!.definition, state.draft!.definition);
    const briefing = diff.find((g) => g.area === "briefing")!;
    expect(briefing.added.map((e) => e.key)).toEqual(["barrierefrei", "barrierefrei_stufe"]);
    expect(briefing.changed).toHaveLength(1);
    expect(diff.find((g) => g.area === "tasks")!.added.map((e) => e.key)).toEqual(["a11y_check"]);
    expect(diff.find((g) => g.area === "approval")!.changed[0].details?.[0]).toMatch(/Korrekturrunden: – → 3/);
  });
});

describe("Veröffentlichung (Abnahme 14)", () => {
  let newOrderId: string;

  it("verlangt einen Änderungsvermerk und macht den Entwurf zur gültigen Fassung", async () => {
    const draft = (await loadTemplateState(templateId))!.draft!;
    await expect(publishTemplateDraft({ templateId, changeNote: "  ", expectedVersion: draft.lockVersion }, owner())).rejects.toThrow(/was sich ändert/);
    const result = await publishTemplateDraft({ templateId, changeNote: "Barrierefreiheit abfragen, drei Korrekturrunden", expectedVersion: draft.lockVersion }, owner());
    expect(result.versionNo).toBe(2);
    expect(result.services).toEqual(["Website mit sechs Unterseiten"]);
    const versions = await db.workflowTemplateVersion.findMany({ where: { templateId }, orderBy: { versionNo: "asc" } });
    expect(versions.map((v) => v.status)).toEqual(["ARCHIVED", "PUBLISHED"]);
    expect(versions[1]).toMatchObject({ changeNote: "Barrierefreiheit abfragen, drei Korrekturrunden", publishedById: base.users.owner.id });
    expect((await db.service.findUniqueOrThrow({ where: { id: base.services["website"].id } })).includedRevisions).toBe(3);
    expect(await db.auditLog.count({ where: { action: "template.published", entityId: templateId } })).toBe(1);
    await expect(publishTemplateDraft({ templateId, changeNote: "noch einmal" }, owner())).rejects.toThrow(/keinen Entwurf/);
  });

  it("ein neuer Auftrag verwendet die neue Fassung", async () => {
    const order = await createManualOrder(orderInput(second, "Neue Website"), actor(base.users.lead));
    newOrderId = order.id;
    const item = await db.orderItem.findFirstOrThrow({ where: { orderId: order.id }, include: { templateVersion: true } });
    expect(item.templateVersion?.versionNo).toBe(2);
    expect(item.includedRevisions).toBe(3);
    expect((await questionsOf(order.id)).some((q) => q.key.endsWith(".barrierefrei"))).toBe(true);
    expect(await db.task.count({ where: { orderId: order.id, templateKey: "a11y_check" } })).toBe(1);
    expect(await db.materialRequest.count({ where: { orderId: order.id, key: "styleguide" } })).toBe(1);
  });

  it("der bestehende Auftrag behält seinen dokumentierten Stand", async () => {
    const item = await db.orderItem.findUniqueOrThrow({ where: { id: existingItemId }, include: { templateVersion: true } });
    expect(item.templateVersion?.versionNo).toBe(1);
    expect(item.includedRevisions).toBe(2);
    const questions = await questionsOf(existingOrderId);
    expect(questions.some((q) => q.key.endsWith(".barrierefrei"))).toBe(false);
    expect(questions[0].label).not.toMatch(/bitte ausführlich/);
    expect(await db.task.count({ where: { orderId: existingOrderId, templateKey: "a11y_check" } })).toBe(0);
    expect(await db.materialRequest.count({ where: { orderId: existingOrderId, key: "styleguide" } })).toBe(0);
  });

  it("die Übersicht zählt Aufträge je Fassung", async () => {
    const row = (await listTemplates({})).find((t) => t.id === templateId)!;
    expect(row.published?.versionNo).toBe(2);
    expect(row.draft).toBeNull();
    expect(row.orders).toEqual([
      { versionNo: 2, count: 1, running: 1 },
      { versionNo: 1, count: 1, running: 1 },
    ]);
    expect(newOrderId).toBeTruthy();
  });
});

describe("Gezielte Übernahme auf einen laufenden Auftrag", () => {
  it("die Vorschau nennt nur Neues und ändert nichts", async () => {
    const candidates = await transferCandidates(templateId, {});
    expect(candidates.map((c) => c.orderId)).toEqual([existingOrderId]);
    const preview = (await transferPreview(db, existingItemId))!;
    expect(preview).toMatchObject({ fromVersionNo: 1, toVersionNo: 2 });
    expect(preview.pieces.map((p) => p.id).sort()).toEqual(["material:styleguide", "question:barrierefrei", "question:barrierefrei_stufe", "task:a11y_check"]);
    expect(preview.untouched.changed.some((c) => c.startsWith("Briefingfragen:"))).toBe(true);
    expect(await db.task.count({ where: { orderId: existingOrderId, templateKey: "a11y_check" } })).toBe(0);
  });

  it("übernimmt nur das Ausgewählte und überschreibt nichts Erledigtes", async () => {
    const done = await db.task.findFirstOrThrow({ where: { orderId: existingOrderId, templateKey: "kickoff_call" } });
    await db.task.update({ where: { id: done.id }, data: { status: "DONE", completedAt: new Date(), title: "Kickoff durchgeführt (angepasst)" } });
    const before = await db.task.count({ where: { orderId: existingOrderId } });
    const questionsBefore = (await questionsOf(existingOrderId)).length;

    const result = await applyTransfer({ orderItemId: existingItemId, pick: ["task:a11y_check"] }, owner());
    expect(result).toMatchObject({ applied: 1, titles: ["Barrierefreiheit prüfen"] });
    expect(await db.task.count({ where: { orderId: existingOrderId } })).toBe(before + 1);
    const task = await db.task.findFirstOrThrow({ where: { orderId: existingOrderId, templateKey: "a11y_check" }, include: { dependsOn: true } });
    expect(task).toMatchObject({ sourceType: "TEMPLATE", estimateMinutes: 120, status: "TODO" });
    expect(task.dependsOn).toHaveLength(1);
    expect((await questionsOf(existingOrderId)).length).toBe(questionsBefore);
    expect(await db.materialRequest.count({ where: { orderId: existingOrderId, key: "styleguide" } })).toBe(0);
    expect(await db.task.findUniqueOrThrow({ where: { id: done.id } })).toMatchObject({ status: "DONE", title: "Kickoff durchgeführt (angepasst)" });
    // Der Auftrag bleibt bei seiner Fassung; die Übernahme ist protokolliert.
    expect((await db.orderItem.findUniqueOrThrow({ where: { id: existingItemId }, include: { templateVersion: true } })).templateVersion?.versionNo).toBe(1);
    expect(await db.auditLog.count({ where: { action: "template.transferred", orderId: existingOrderId } })).toBe(1);
    expect(await db.activity.count({ where: { orderId: existingOrderId, title: { contains: "übernommen" } } })).toBe(1);
  });

  it("ein zweiter Aufruf legt nichts doppelt an; Fragen kommen mit ihrer Bedingung ins Briefing", async () => {
    expect((await applyTransfer({ orderItemId: existingItemId, pick: ["task:a11y_check"] }, owner())).applied).toBe(0);
    expect(await db.task.count({ where: { orderId: existingOrderId, templateKey: "a11y_check" } })).toBe(1);
    await applyTransfer({ orderItemId: existingItemId, pick: ["question:barrierefrei", "question:barrierefrei_stufe"] }, owner());
    const questions = await questionsOf(existingOrderId);
    const main = questions.find((q) => q.key.endsWith(".barrierefrei"))!;
    const follow = questions.find((q) => q.key.endsWith(".barrierefrei_stufe"))!;
    expect(follow.dependsOn?.key).toBe(main.key);
    expect(new Set(questions.map((q) => q.key)).size).toBe(questions.length);
    expect((await transferPreview(db, existingItemId))!.pieces.map((p) => p.id)).toEqual(["material:styleguide"]);
  });
});

describe("Verbesserungsvorschläge", () => {
  it("schlägt Aufgaben vor, die in zwei abgeschlossenen Aufträgen von Hand ergänzt wurden", async () => {
    const orders = await db.order.findMany({ select: { id: true } });
    for (const order of orders) {
      await db.task.create({ data: { orderId: order.id, title: "Cookie-Hinweis abstimmen", sourceType: "MANUAL", estimateMinutes: 60, dueDate: today() } });
    }
    await db.task.create({ data: { orderId: orders[0].id, title: "Nur einmal ergänzt", sourceType: "MANUAL" } });
    expect((await templateSuggestions(templateId, {})).suggestions).toEqual([]);
    await db.order.updateMany({ data: { status: "COMPLETED" } });
    const { suggestions } = await templateSuggestions(templateId, {});
    expect(suggestions).toHaveLength(1);
    expect(suggestions[0]).toMatchObject({ title: "Cookie-Hinweis abstimmen", estimateMinutes: 60 });
    expect(suggestions[0].orders).toHaveLength(2);

    const adopted = await adoptSuggestion({ templateId, suggestionId: suggestions[0].id }, {}, owner());
    expect(adopted).toEqual({ added: true, title: "Cookie-Hinweis abstimmen" });
    const state = (await loadTemplateState(templateId))!;
    expect(state.draft?.versionNo).toBe(3);
    expect(state.draft?.definition.tasks.at(-1)).toMatchObject({ key: "cookie_hinweis_abstimmen", title: "Cookie-Hinweis abstimmen", estimateMinutes: 60 });
    expect(state.published?.versionNo).toBe(2);
    expect((await adoptSuggestion({ templateId, suggestionId: suggestions[0].id }, {}, owner())).added).toBe(false);
    expect((await templateSuggestions(templateId, {})).suggestions).toEqual([]);
  });
});

describe("E-Mail-Vorlagen", () => {
  const key = "briefing.sent";

  it("prüft Platzhalter und hält den Entwurf vom Versand fern", async () => {
    const state = (await loadEmailTemplate(key))!;
    expect(state.placeholders.map((p) => p.name)).toEqual(expect.arrayContaining(["agentur", "anrede", "auftrag", "anzahl", "link"]));
    await expect(saveEmailDraft({ key, subject: "Briefing {kunde}", body: state.published.body }, owner())).rejects.toMatchObject({ fieldErrors: { subject: expect.stringMatching(/Unbekannter Platzhalter \{kunde\}/) } });
    expect((await saveEmailDraft({ key, subject: state.published.subject, body: state.published.body }, owner())).draft).toBe(false);
    await saveEmailDraft({ key, subject: "Bitte ausfüllen: Briefing für „{auftrag}“", body: `${state.published.body}\n\nVielen Dank!`, expectedStamp: state.stamp }, owner());
    const sent = await composeMail({ templateKey: key, vars: { auftrag: "Website" } });
    expect(sent.subject).toBe("Ihr Briefing für „Website“");
    await expect(saveEmailDraft({ key, subject: "x", body: "y", expectedStamp: state.stamp }, owner())).rejects.toThrow(/inzwischen/);
  });

  it("schickt eine Test-E-Mail mit Beispielwerten ins Testpostfach und veröffentlicht bewusst", async () => {
    const test = await sendTestEmail({ key }, { ...owner(), email: base.users.owner.email });
    expect(test).toMatchObject({ mode: "TEST", draft: true, to: base.users.owner.email });
    const message = await db.outboxMessage.findFirstOrThrow({ where: { relatedType: "EmailTemplate", relatedId: key } });
    expect(message.status).toBe("TEST_CAPTURED");
    expect(message.subject).toBe("[Test] Bitte ausfüllen: Briefing für „Neue Website und Google Ads“");
    expect(message.bodyText).toContain("Vielen Dank!");
    expect(message.bodyText).not.toMatch(/\{\w+\}/);

    await publishEmailDraft({ key }, owner());
    expect((await composeMail({ templateKey: key, vars: { auftrag: "Website" } })).subject).toBe("Bitte ausfüllen: Briefing für „Website“");
    expect((await loadEmailTemplate(key))!.draft).toBeNull();
    await expect(publishEmailDraft({ key }, owner())).rejects.toThrow(/keinen Entwurf/);
    expect((await discardEmailDraft({ key }, owner())).discarded).toBe(false);
  });
});
