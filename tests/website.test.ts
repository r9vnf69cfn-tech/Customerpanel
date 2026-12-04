import { beforeAll, describe, expect, it } from "vitest";
import type { PortalViewer } from "@/lib/access";
import { addDays, today } from "@/lib/dates";
import { storeFile } from "@/lib/storage";
import {
  acceptSitePage,
  addChecklistItem,
  addStandardLaunchPoints,
  archiveSitePage,
  createSitePage,
  launchReadiness,
  moveSitePage,
  pageTree,
  parseFields,
  planWebsiteStage,
  portalContentPages,
  portalSaveContent,
  portalSubmitContent,
  releaseLaunch,
  restoreSitePage,
  reviewContent,
  savePageField,
  setChecklistResult,
  setWebsiteStageDone,
  updateSitePage,
  websiteStages,
} from "@/server/website";
import type { BaseData } from "../prisma/seed/base";
import { createCustomer, SECOND_CUSTOMER, type Customer } from "../prisma/seed/scenario";
import { actor, db, freshBase, mainOrder, type MainOrder } from "./helpers";

// Website-Arbeitsbereich: Seiteninventar (anlegen, verschachteln, ordnen, archivieren), Inhalte
// vom Kunden (Zwischenstand, Senden, Rückmeldung), Launch-Prüfliste mit Freigabe, Meilensteine.

let base: BaseData;
let main: MainOrder;
let itemId: string;
let marlene: PortalViewer;
let ingrid: PortalViewer;
let stranger: PortalViewer;

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
const lea = () => actor(base.users.staff);
const jonas = () => actor(base.users.lead);

function viewerOf(customer: Customer, slot: string): PortalViewer {
  const c = customer.contacts[slot];
  return { contactId: c.id, companyId: customer.company.id, name: `${c.firstName} ${c.lastName}`, email: c.email ?? "", preview: false };
}

const pages = () => db.sitePage.findMany({ where: { orderItemId: itemId }, orderBy: { sortOrder: "asc" } });
const pageByPath = async (path: string) => db.sitePage.findFirstOrThrow({ where: { orderItemId: itemId, path } });

beforeAll(async () => {
  base = await freshBase();
  main = await mainOrder(base);
  const other = await createCustomer({ ...SECOND_CUSTOMER, accountManagerId: base.users.lead.id });
  marlene = viewerOf(main.customer, "owner");
  ingrid = viewerOf(main.customer, "accounting");
  stranger = viewerOf(other, "owner");
  itemId = (await db.orderItem.findFirstOrThrow({ where: { orderId: main.orderId, domain: "WEBSITE", costKind: "FEE" } })).id;
});

describe("Seiteninventar", () => {
  it("entsteht aus dem Angebot mit sechs Unterseiten und den Inhaltsfeldern der Vorlage", async () => {
    const all = await pages();
    expect(all).toHaveLength(6);
    expect(all.every((p) => parseFields(p.contentFields).length > 0)).toBe(true);
    expect(all.every((p) => p.contentStatus === "REQUESTED" && p.acceptanceStatus === "OPEN")).toBe(true);
  });

  it("legt Seiten an, verschachtelt sie über die Adresse und lehnt doppelte Adressen ab", async () => {
    const services = await pageByPath("/leistungen");
    const child = await createSitePage({ orderItemId: itemId, title: "Gartenpflege & Rückschnitt", parentId: services.id, goal: "Anfragen für Pflegeverträge", ownerUserId: base.users.staff.id }, lea());
    expect(child.path).toBe("/leistungen/gartenpflege-und-rueckschnitt");
    expect(child.ownerUserId).toBe(base.users.staff.id);
    expect(parseFields(child.contentFields).length).toBeGreaterThan(0);
    await expect(createSitePage({ orderItemId: itemId, title: "Gartenpflege & Rückschnitt", parentId: services.id }, lea())).rejects.toThrow(/gibt es bereits/);
    const row = pageTree(await pages()).find((r) => r.page.id === child.id)!;
    expect(row.depth).toBe(1);
    expect(row.parentId).toBe(services.id);
    // Zieht die übergeordnete Seite um, ziehen ihre Unterseiten mit.
    await updateSitePage({ orderId: main.orderId, pageId: services.id, patch: { slug: "angebot", seoTitle: "Gartenbau in Köln" } }, lea());
    expect((await db.sitePage.findUniqueOrThrow({ where: { id: child.id } })).path).toBe("/angebot/gartenpflege-und-rueckschnitt");
    expect((await db.sitePage.findUniqueOrThrow({ where: { id: services.id } })).seoTitle).toBe("Gartenbau in Köln");
    await expect(updateSitePage({ orderId: main.orderId, pageId: services.id, patch: { parentId: child.id } }, lea())).rejects.toThrow(/unter sich selbst/);
  });

  it("ordnet Geschwister um und prüft, dass die Seite zum Auftrag gehört", async () => {
    const before = pageTree(await pages()).filter((r) => r.depth === 0).map((r) => r.page.title);
    const second = await db.sitePage.findFirstOrThrow({ where: { orderItemId: itemId, title: before[1] } });
    expect((await moveSitePage({ orderId: main.orderId, pageId: second.id, direction: "up" })).moved).toBe(true);
    const after = pageTree(await pages()).filter((r) => r.depth === 0).map((r) => r.page.title);
    expect(after.slice(0, 2)).toEqual([before[1], before[0]]);
    expect((await moveSitePage({ orderId: main.orderId, pageId: second.id, direction: "up" })).moved).toBe(false);
    await expect(moveSitePage({ orderId: "fremder-auftrag", pageId: second.id, direction: "down" })).rejects.toThrow(/nicht gefunden/);
  });

  it("archiviert mit Begründung, schützt Seiten mit Unterseiten und holt Seiten zurück", async () => {
    const parent = await pageByPath("/angebot");
    const child = await pageByPath("/angebot/gartenpflege-und-rueckschnitt");
    await expect(archiveSitePage({ orderId: main.orderId, pageId: parent.id, reason: "entfällt" }, jonas())).rejects.toThrow(/Unterseiten/);
    await expect(archiveSitePage({ orderId: main.orderId, pageId: child.id, reason: " " }, jonas())).rejects.toThrow(/begründen/);
    await archiveSitePage({ orderId: main.orderId, pageId: child.id, reason: "Wird Teil der Leistungsseite" }, jonas());
    expect((await db.sitePage.findUniqueOrThrow({ where: { id: child.id } })).acceptanceStatus).toBe("DROPPED");
    expect((await portalContentPages(marlene, main.orderId))!.pages.some((p) => p.id === child.id)).toBe(false);
    await restoreSitePage({ orderId: main.orderId, pageId: child.id }, jonas());
    expect((await db.sitePage.findUniqueOrThrow({ where: { id: child.id } })).acceptanceStatus).toBe("OPEN");
    await archiveSitePage({ orderId: main.orderId, pageId: child.id, reason: "Wird Teil der Leistungsseite" }, jonas());
  });
});

describe("Inhalte vom Kunden", () => {
  it("speichert Zwischenstände, die erst mit dem Senden bei der Agentur ankommen", async () => {
    const home = await pageByPath("/");
    const ref = { orderId: main.orderId, pageId: home.id };
    await portalSaveContent(marlene, { ...ref, fieldKey: "headline", value: "Gärten, die bleiben" });
    let content = await db.pageContent.findUniqueOrThrow({ where: { sitePageId_fieldKey: { sitePageId: home.id, fieldKey: "headline" } } });
    expect(content.status).toBe("DRAFT");
    expect((await db.sitePage.findUniqueOrThrow({ where: { id: home.id } })).contentStatus).toBe("PARTIAL");
    // Ein Zwischenstand lässt sich noch nicht prüfen.
    await expect(reviewContent({ ...ref, fieldKey: "headline", decision: "ACCEPTED" }, lea())).rejects.toThrow(/Zwischenstand/);
    const first = await portalSubmitContent(marlene, ref);
    expect(first.submitted).toBe(1);
    expect(first.missing).toContain("Einleitung");
    content = await db.pageContent.findUniqueOrThrow({ where: { id: content.id } });
    expect(content.status).toBe("SUBMITTED");
    // Erneutes Senden ohne neue Eingaben ändert nichts und schreibt keinen zweiten Verlaufseintrag.
    const again = await portalSubmitContent(marlene, ref);
    expect(again.submitted).toBe(0);
    expect(await db.activity.count({ where: { orderId: main.orderId, title: `Inhalte geliefert: ${home.title}` } })).toBe(1);
    await portalSaveContent(marlene, { ...ref, fieldKey: "intro", value: "Wir planen, bauen und pflegen Gärten im Kölner Umland." });
    const second = await portalSubmitContent(marlene, ref);
    expect(second.missing).toEqual([]);
    expect(second.status).toBe("DELIVERED");
  });

  it("gibt je Feld Rückmeldung: annehmen oder mit Hinweis zurückgeben", async () => {
    const home = await pageByPath("/");
    const ref = { orderId: main.orderId, pageId: home.id };
    await reviewContent({ ...ref, fieldKey: "headline", decision: "ACCEPTED" }, lea());
    await expect(reviewContent({ ...ref, fieldKey: "intro", decision: "REVISE", feedback: " " }, lea())).rejects.toThrow(/was er ändern soll/);
    const revise = await reviewContent({ ...ref, fieldKey: "intro", decision: "REVISE", feedback: "Bitte zwei Sätze zu Ihrem Einzugsgebiet ergänzen." }, lea());
    expect(revise.status).toBe("REVISION");
    expect(revise.mailed).toBeGreaterThan(0);
    // Dieselbe Rückmeldung ein zweites Mal ändert nichts und verschickt nichts.
    expect((await reviewContent({ ...ref, fieldKey: "intro", decision: "REVISE", feedback: "Bitte zwei Sätze zu Ihrem Einzugsgebiet ergänzen." }, lea())).changed).toBe(false);
    const seen = (await portalContentPages(marlene, main.orderId))!.pages.find((p) => p.id === home.id)!;
    expect(seen.contents.find((c) => c.fieldKey === "intro")?.feedback).toMatch(/Einzugsgebiet/);
    // Angenommenes kann der Kunde nicht mehr überschreiben, das Zurückgegebene schon.
    await expect(portalSaveContent(marlene, { ...ref, fieldKey: "headline", value: "Neu" })).rejects.toThrow(/bereits angenommen/);
    await portalSaveContent(marlene, { ...ref, fieldKey: "intro", value: "Wir planen, bauen und pflegen Gärten in Köln, Hürth und Brühl." });
    await portalSubmitContent(marlene, ref);
    const done = await reviewContent({ ...ref, fieldKey: "intro", decision: "ACCEPTED" }, lea());
    expect(done.status).toBe("COMPLETE");
    expect((await db.pageContent.findUniqueOrThrow({ where: { sitePageId_fieldKey: { sitePageId: home.id, fieldKey: "intro" } } })).feedback).toBeNull();
  });

  it("nimmt Bilder nur aus dem eigenen Upload zum selben Auftrag an", async () => {
    const home = await pageByPath("/");
    const field = await savePageField({ orderId: main.orderId, pageId: home.id, field: { label: "Titelbild", type: "image", example: "Querformat, mindestens 2000 px breit", required: false } }, lea());
    const own = await storeFile({ name: "garten.png", type: "image/png", buffer: PNG, category: "MATERIAL", visibility: "INTERNAL", orderId: main.orderId, companyId: marlene.companyId, uploadedByContactId: marlene.contactId, uploaderLabel: marlene.name });
    const foreign = await storeFile({ name: "fremd.png", type: "image/png", buffer: PNG, category: "MATERIAL", visibility: "INTERNAL", orderId: null, companyId: stranger.companyId, uploadedByContactId: stranger.contactId, uploaderLabel: stranger.name });
    const ref = { orderId: main.orderId, pageId: home.id, fieldKey: field.key };
    await expect(portalSaveContent(marlene, { ...ref, fileId: foreign.id })).rejects.toThrow(/nicht gefunden/);
    await portalSaveContent(marlene, { ...ref, fileId: own.id });
    const stored = await db.fileAsset.findUniqueOrThrow({ where: { id: own.id } });
    expect(stored.visibility).toBe("CLIENT");
    expect(stored.category).toBe("CONTENT");
  });

  it("lässt nur Kontakte liefern, die den Auftrag sehen und Material liefern dürfen", async () => {
    const home = await pageByPath("/");
    const ref = { orderId: main.orderId, pageId: home.id, fieldKey: "body", value: "Text" };
    await expect(portalSaveContent(stranger, ref)).rejects.toThrow(/nicht vorhanden oder für Sie nicht freigeschaltet/);
    expect(await portalContentPages(stranger, main.orderId)).toBeNull();
    const link = await db.orderContact.findFirst({ where: { orderId: main.orderId, contactId: ingrid.contactId } });
    if (link && link.portalAccess && !link.canProvideMaterial) await expect(portalSaveContent(ingrid, ref)).rejects.toThrow(/andere Kontakte/);
  });
});

describe("Launch-Prüfliste", () => {
  it("gibt den Launch erst frei, wenn jeder Punkt bestanden ist oder begründet entfällt", async () => {
    await addStandardLaunchPoints(itemId, lea());
    expect((await addStandardLaunchPoints(itemId, lea())).added).toBe(0);
    const own = await addChecklistItem({ orderItemId: itemId, title: "Newsletter-Anmeldung getestet" }, lea());
    const before = await launchReadiness(itemId);
    expect(before.ready).toBe(false);
    expect(before.missingStandard).toEqual([]);
    expect(before.missing).toContain("Newsletter-Anmeldung getestet");
    await expect(releaseLaunch(itemId, jonas())).rejects.toThrow(/noch nicht freigegeben werden/);

    const points = await db.checklistItem.findMany({ where: { orderItemId: itemId, listKey: "launch" } });
    await expect(setChecklistResult({ orderId: main.orderId, itemId: own.id, result: "NOT_APPLICABLE", note: "" }, lea())).rejects.toThrow(/begründen/);
    for (const p of points) {
      if (p.id === own.id) await setChecklistResult({ orderId: main.orderId, itemId: p.id, result: "NOT_APPLICABLE", note: "Kein Newsletter vereinbart", responsibleId: base.users.staff.id }, lea());
      else await setChecklistResult({ orderId: main.orderId, itemId: p.id, result: "PASSED", responsibleId: base.users.staff.id }, lea());
    }
    const checked = await db.checklistItem.findUniqueOrThrow({ where: { id: points[0].id } });
    expect(checked.checkedAt).not.toBeNull();
    expect(checked.checkedByLabel).toBe(base.users.staff.name);
    expect(checked.responsibleId).toBe(base.users.staff.id);

    const ready = await launchReadiness(itemId);
    expect(ready.ready).toBe(true);
    const results = await Promise.all([releaseLaunch(itemId, jonas()), releaseLaunch(itemId, jonas())]);
    expect(results.filter((r) => !r.already)).toHaveLength(1);
    expect(await db.checklistItem.count({ where: { orderItemId: itemId, listKey: "launch-release" } })).toBe(1);
    expect(await db.activity.count({ where: { orderId: main.orderId, title: "Launch freigegeben" } })).toBe(1);
  });

  it("hebt die Freigabe auf, sobald ein Punkt wieder offen oder nicht bestanden ist", async () => {
    const point = await db.checklistItem.findFirstOrThrow({ where: { orderItemId: itemId, listKey: "launch", key: "forms" } });
    const result = await setChecklistResult({ orderId: main.orderId, itemId: point.id, result: "FAILED", note: "Formular sendet an die alte Adresse" }, lea());
    expect(result.revoked).toBe(true);
    const state = await launchReadiness(itemId);
    expect(state.release).toBeNull();
    expect(state.failed).toBe(1);
    await expect(setWebsiteStageDone({ orderItemId: itemId, stage: "launch", done: true }, jonas())).rejects.toThrow(/noch nicht freigegeben/);
  });
});

describe("Meilensteine und Abnahme", () => {
  it("zeigt sieben Abschnitte mit Stand und legt fehlende Meilensteine genau einmal an", async () => {
    const stages = await websiteStages(itemId);
    expect(stages.map((s) => s.title)).toEqual(["Struktur", "Design", "Umsetzung", "Inhaltsprüfung", "Abnahme", "Launch", "Übergabe"]);
    expect(stages.find((s) => s.key === "acceptance")?.signal).toMatch(/0 von 6 Seiten abgenommen/);
    const day = addDays(today(), 30);
    await Promise.all([planWebsiteStage({ orderItemId: itemId, stage: "handover", plannedDate: day }, jonas()), planWebsiteStage({ orderItemId: itemId, stage: "handover", plannedDate: day }, jonas())]);
    expect(await db.milestone.count({ where: { orderItemId: itemId, key: "handover" } })).toBe(1);
    await expect(planWebsiteStage({ orderItemId: itemId, stage: "gibt-es-nicht", plannedDate: day }, jonas())).rejects.toThrow(/Abschnitt/);
  });

  it("hält die Abnahme einer Seite mit Namen fest", async () => {
    const home = await pageByPath("/");
    await expect(acceptSitePage({ orderId: main.orderId, pageId: home.id, acceptedBy: "" }, jonas())).rejects.toThrow(/wer die Seite abgenommen hat/);
    const first = await acceptSitePage({ orderId: main.orderId, pageId: home.id, acceptedBy: "Marlene Hofstetter", note: "telefonisch" }, jonas());
    expect(first.already).toBe(false);
    expect((await acceptSitePage({ orderId: main.orderId, pageId: home.id, acceptedBy: "Marlene Hofstetter" }, jonas())).already).toBe(true);
    expect((await websiteStages(itemId)).find((s) => s.key === "acceptance")?.signal).toMatch(/1 von 6 Seiten abgenommen/);
  });
});
