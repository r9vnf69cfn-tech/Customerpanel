import { beforeAll, describe, expect, it } from "vitest";
import { addDays, isoDay, today } from "@/lib/dates";
import { ConflictError } from "@/lib/errors";
import { quoteTotals } from "@/lib/quote-calc";
import { buildQuoteDocument } from "@/server/documents/build";
import { renderDocumentPdf } from "@/server/documents/pdf";
import { previewPriceListUpdate, resolvePrice, setListPrice } from "@/server/pricing";
import {
  acceptQuote,
  addFreeItem,
  addServiceItem,
  adoptPriceList,
  createNewVersion,
  createQuote,
  discardDraftVersion,
  duplicateItem,
  itemSection,
  moveItem,
  previewQuoteMail,
  resetItemPrice,
  sendProblems,
  sendQuote,
  updateItem,
  withdrawQuote,
} from "@/server/quotes";
import type { BaseData } from "../prisma/seed/base";
import { createCustomer, draftMainQuote, draftSingleQuote, quoteItems, SECOND_CUSTOMER, type Customer, type DraftQuote } from "../prisma/seed/scenario";
import { actor, db, freshBase, mainOrder, type MainOrder } from "./helpers";

let base: BaseData;
let main: MainOrder;
let second: Customer;
const T = today();

const lead = () => actor(base.users.lead);
const item = (id: string) => db.quoteItem.findUniqueOrThrow({ where: { id } });
const version = (id: string) => db.quoteVersion.findUniqueOrThrow({ where: { id }, include: { items: { orderBy: { sortOrder: "asc" } }, quote: { include: { contact: true } } } });
const audits = (action: string, entityId: string) => db.auditLog.count({ where: { action, entityId } });

beforeAll(async () => {
  base = await freshBase();
  // Bestehender Auftrag des Hauptkunden: Website für 4.800 €.
  main = await mainOrder(base);
  second = await createCustomer({ ...SECOND_CUSTOMER, accountManagerId: base.users.lead.id });
});

describe("Positionen im Entwurf bearbeiten", () => {
  let draft: DraftQuote;

  beforeAll(async () => {
    draft = await draftMainQuote(base, second, { title: "Website für die Rösterei" });
  });

  it("ein eingegebener Preis ist eine sichtbare Abweichung von der Liste und lässt sich zurücksetzen", async () => {
    const website = draft.items["website"].id;
    expect(await item(website)).toMatchObject({ unitPriceCents: 480000, listPriceCents: 480000, priceSource: "LIST" });

    await updateItem({ itemId: website, patch: { unitPriceCents: 450000 } }, lead());
    expect(await item(website)).toMatchObject({ unitPriceCents: 450000, listPriceCents: 480000, priceSource: "MANUAL" });
    expect(await audits("quote.price_override", website)).toBe(1);

    // Wer wieder den Listenpreis eintippt, hat keine Abweichung mehr.
    await updateItem({ itemId: website, patch: { unitPriceCents: 480000 } }, lead());
    expect(await item(website)).toMatchObject({ unitPriceCents: 480000, priceSource: "LIST" });

    await updateItem({ itemId: website, patch: { unitPriceCents: 399900 } }, lead());
    await resetItemPrice(website, lead());
    expect(await item(website)).toMatchObject({ unitPriceCents: 480000, listPriceCents: 480000, priceSource: "LIST" });
    expect(await audits("quote.price_reset", website)).toBe(1);
  });

  it("eine freie Position hat keinen Listenpreis", async () => {
    const free = await addFreeItem({ versionId: draft.versionId, title: "Fotoshooting vor Ort", billing: "ONE_TIME", costKind: "FEE" }, lead());
    await updateItem({ itemId: free.id, patch: { unitPriceCents: 90000 } }, lead());
    expect(await item(free.id)).toMatchObject({ unitPriceCents: 90000, priceSource: "MANUAL", listPriceCents: null });
    await expect(resetItemPrice(free.id, lead())).rejects.toThrow(/freie Position/);
  });

  it("der Staffelpreis folgt der Menge – ein manueller Preis bleibt stehen", async () => {
    const serviceId = base.services["meta-creatives"].id;
    const added = await addServiceItem({ versionId: draft.versionId, serviceId, quantityMilli: 1000 }, lead());
    const priceDate = (await version(draft.versionId)).priceDate;
    const priceFor = (quantityMilli: number) => resolvePrice(db, { serviceId, companyId: second.company.id, date: priceDate, quantityMilli });
    const single = await priceFor(1000);
    const four = await priceFor(4000);
    expect(four.unitPriceCents).not.toBe(single.unitPriceCents);

    await updateItem({ itemId: added.id, patch: { quantityMilli: 4000 } }, lead());
    expect(await item(added.id)).toMatchObject({ quantityMilli: 4000, unitPriceCents: four.unitPriceCents, priceSource: four.source });

    await updateItem({ itemId: added.id, patch: { unitPriceCents: 20000 } }, lead());
    await updateItem({ itemId: added.id, patch: { quantityMilli: 1000 } }, lead());
    expect(await item(added.id)).toMatchObject({ quantityMilli: 1000, unitPriceCents: 20000, priceSource: "MANUAL" });
    await expect(updateItem({ itemId: added.id, patch: { quantityMilli: 0 } }, lead())).rejects.toThrow(/größer als 0/);
  });

  it("gleichzeitiges Bearbeiten: eine andere Angabe stört nicht, dieselbe Angabe ergibt einen Konflikt", async () => {
    const extra = draft.items["website-extra-page"].id;
    const seen = (await version(draft.versionId)).lockVersion;

    await updateItem({ itemId: extra, patch: { quantityMilli: 2000 }, expectedVersion: seen, before: { quantityMilli: 1000 } }, lead());
    expect((await version(draft.versionId)).lockVersion).toBeGreaterThan(seen);

    // Zweites Fenster mit dem alten Stand: Der Rabatt wurde inzwischen nicht angefasst.
    await updateItem({ itemId: extra, patch: { discountBp: 500 }, expectedVersion: seen, before: { discountBp: 0 } }, lead());
    expect(await item(extra)).toMatchObject({ quantityMilli: 2000, discountBp: 500 });

    // Die Menge dagegen hat sich seit dem alten Stand geändert.
    await expect(updateItem({ itemId: extra, patch: { quantityMilli: 3000 }, expectedVersion: seen, before: { quantityMilli: 1000 } }, lead())).rejects.toThrow(ConflictError);
    // Ohne Angabe des gesehenen Stands gilt jede Änderung der Fassung als Konflikt.
    await expect(updateItem({ itemId: extra, patch: { discountBp: 0 }, expectedVersion: seen }, lead())).rejects.toThrow(ConflictError);
    expect(await item(extra)).toMatchObject({ quantityMilli: 2000, discountBp: 500 });
  });

  it("Varianten: höchstens eine Möglichkeit ist vorgewählt, in einer Pflichtvariante immer genau eine", async () => {
    const basic = draft.items["care-basic"].id;
    const plus = draft.items["care-plus"].id;
    expect(draft.items["care-basic"].optionGroup).toBeTruthy();
    expect(draft.items["care-plus"].optionGroup).toBe(draft.items["care-basic"].optionGroup);
    const selected = async () => [(await item(basic)).selected, (await item(plus)).selected];

    await updateItem({ itemId: basic, patch: { selected: true } }, lead());
    await updateItem({ itemId: plus, patch: { selected: true } }, lead());
    expect(await selected()).toEqual([false, true]);

    // Pflicht oder optional gilt für die ganze Variante.
    await updateItem({ itemId: basic, patch: { isOptional: false } }, lead());
    expect((await item(plus)).isOptional).toBe(false);
    await updateItem({ itemId: plus, patch: { selected: false } }, lead());
    expect((await selected()).filter(Boolean)).toHaveLength(1);

    // Eine feste Position ohne Variante lässt sich nicht abwählen.
    await updateItem({ itemId: draft.items["website"].id, patch: { selected: false } }, lead());
    expect((await item(draft.items["website"].id)).selected).toBe(true);
  });

  it("verschieben bleibt im Abschnitt des Angebots, eine Kopie steht direkt unter dem Original", async () => {
    const monthly = async () => (await version(draft.versionId)).items.filter((i) => itemSection(i) === "MONTHLY").map((i) => i.id);
    const before = await monthly();
    expect(before.length).toBeGreaterThanOrEqual(3);
    const last = before[before.length - 1];

    // Zwischen den monatlichen Leistungen steht das Werbebudget – es wird übersprungen.
    await moveItem(last, "up", lead(), { withinGroup: true });
    const after = await monthly();
    expect(after.indexOf(last)).toBe(before.length - 2);
    expect([...after].sort()).toEqual([...before].sort());

    const first = (await version(draft.versionId)).items[0];
    await moveItem(first.id, "up", lead(), { withinGroup: true });
    expect((await version(draft.versionId)).items[0].id).toBe(first.id);

    const copy = await duplicateItem(first.id, lead());
    const items = (await version(draft.versionId)).items;
    expect(items[1].id).toBe(copy.id);
    expect(items[1]).toMatchObject({ title: first.title, unitPriceCents: first.unitPriceCents, priceSource: first.priceSource });
    expect(items.map((i) => i.sortOrder)).toEqual(items.map((_, index) => index));
  });
});

describe("Abnahme 2 im Angebot – neue Preisliste und älterer Entwurf", () => {
  let oldDraft: DraftQuote;

  beforeAll(async () => {
    oldDraft = await draftMainQuote(base, second, { title: "Relaunch mit Betreuung" });
    await db.quoteVersion.update({ where: { id: oldDraft.versionId }, data: { priceDate: addDays(T, -21) } });
    await setListPrice(db, { serviceId: base.services["website"].id, validFrom: T, unitPriceCents: 540000, note: "Preisanpassung", userId: base.users.owner.id });
    await setListPrice(db, { serviceId: base.services["website-extra-page"].id, validFrom: T, unitPriceCents: 52000, note: "Preisanpassung", userId: base.users.owner.id });
  });

  it("der Entwurf bleibt beim alten Preis, bis die Differenz geprüft und übernommen ist", async () => {
    expect((await quoteItems(oldDraft.versionId))["website"].unitPriceCents).toBe(480000);
    const rows = await previewPriceListUpdate(db, oldDraft.versionId, T);
    expect(rows.filter((r) => r.changed).map((r) => r.itemId).sort()).toEqual([oldDraft.items["website"].id, oldDraft.items["website-extra-page"].id].sort());
    expect(rows.find((r) => r.itemId === oldDraft.items["website"].id)).toMatchObject({ currentCents: 480000, newCents: 540000, manual: false });
  });

  it("übernommen wird nur, was markiert ist – der Rest bleibt als Abweichung von der neuen Liste sichtbar", async () => {
    const website = oldDraft.items["website"].id;
    const extra = oldDraft.items["website-extra-page"].id;
    await expect(adoptPriceList({ versionId: oldDraft.versionId, itemIds: [website], date: T, expectedVersion: -1 }, lead())).rejects.toThrow(ConflictError);

    const result = await adoptPriceList({ versionId: oldDraft.versionId, itemIds: [website], date: T }, lead());
    expect(result.changes).toEqual([{ title: "Website mit sechs Unterseiten", before: 480000, after: 540000 }]);
    expect(result.kept).toEqual([{ title: "Zusätzliche Unterseite", unitPriceCents: 48000, listPriceCents: 52000 }]);

    expect(await item(website)).toMatchObject({ unitPriceCents: 540000, listPriceCents: 540000, priceSource: "LIST" });
    expect(await item(extra)).toMatchObject({ unitPriceCents: 48000, listPriceCents: 52000, priceSource: "MANUAL" });
    expect(isoDay((await version(oldDraft.versionId)).priceDate)).toBe(isoDay(T));
    expect(await audits("quote.prices_kept", oldDraft.versionId)).toBe(1);

    // Danach gibt es nichts mehr still zu übernehmen; die bewusste Abweichung ist gekennzeichnet.
    const rows = await previewPriceListUpdate(db, oldDraft.versionId, T);
    expect(rows.find((r) => r.itemId === website)).toMatchObject({ changed: false });
    expect(rows.find((r) => r.itemId === extra)).toMatchObject({ manual: true, currentCents: 48000 });

    await resetItemPrice(extra, lead());
    expect(await item(extra)).toMatchObject({ unitPriceCents: 52000, priceSource: "LIST" });
  });

  it("neue Angebote übernehmen 5.400 €, der bestehende Auftrag bleibt bei 4.800 €", async () => {
    const fresh = await draftSingleQuote(base, second, "website", "Zweite Website");
    expect(fresh.items["website"].unitPriceCents).toBe(540000);
    const ordered = await db.orderItem.findFirstOrThrow({ where: { orderId: main.orderId, serviceId: base.services["website"].id } });
    expect(ordered.unitPriceCents).toBe(480000);
    const accepted = await db.quoteItem.findFirstOrThrow({ where: { quoteVersionId: main.versionId, serviceId: base.services["website"].id } });
    expect(accepted.unitPriceCents).toBe(480000);
  });
});

describe("Versand, Versionen und Annahme", () => {
  it("ein leeres Angebot und eine Position ohne Preis sind nicht versandbereit", async () => {
    const quote = await createQuote({ companyId: second.company.id, contactId: second.contacts.owner.id, brandId: second.brandId, title: "Noch leer" }, lead());
    const versionId = quote.versions[0].id;
    expect(sendProblems(await version(versionId), T)).toEqual(["Das Angebot enthält noch keine Position."]);
    await expect(sendQuote({ versionId }, lead())).rejects.toThrow();

    await addFreeItem({ versionId, title: "Fotoshooting vor Ort", billing: "ONE_TIME", costKind: "FEE" }, lead());
    expect(sendProblems(await version(versionId), T)).toEqual(["„Fotoshooting vor Ort“ hat noch keinen Preis."]);
    await expect(sendQuote({ versionId }, lead())).rejects.toThrow();
    expect((await version(versionId)).status).toBe("DRAFT");
  });

  it("die versandte Fassung ist eingefroren; eine neue Version löst sie erst beim Versand ab", async () => {
    const draft = await draftSingleQuote(base, second, "consulting", "Beratungstag");
    const consulting = draft.items["consulting"].id;

    const mail = await previewQuoteMail(draft.versionId, "Bis Donnerstag.");
    const contact = await db.contact.findUniqueOrThrow({ where: { id: second.contacts.owner.id } });
    expect(mail).toMatchObject({ to: contact.email });
    expect(mail!.body).toContain(`/portal/angebote/${draft.quoteId}`);
    expect(mail!.body).toContain("Bis Donnerstag.");

    await sendQuote({ versionId: draft.versionId }, lead());
    const sent = await version(draft.versionId);
    expect(sent).toMatchObject({ status: "SENT", versionNo: 1 });
    expect(sent.snapshot).toBeTruthy();
    expect(sent.pdfFileId).toBeTruthy();
    await expect(updateItem({ itemId: consulting, patch: { unitPriceCents: 1 } }, lead())).rejects.toThrow(/bereits versandt/);
    await expect(resetItemPrice(consulting, lead())).rejects.toThrow(/bereits versandt/);

    const next = await createNewVersion(draft.quoteId, lead());
    expect(next).toMatchObject({ versionNo: 2, status: "DRAFT" });
    // Kein zweiter Entwurf neben dem ersten.
    expect((await createNewVersion(draft.quoteId, lead())).id).toBe(next.id);
    const copied = (await version(next.id)).items;
    expect(copied.map((i) => [i.title, i.unitPriceCents])).toEqual(sent.items.map((i) => [i.title, i.unitPriceCents]));
    // Solange der Entwurf nicht versandt ist, gilt Version 1 weiter.
    expect((await version(draft.versionId)).status).toBe("SENT");

    await updateItem({ itemId: copied[0].id, patch: { unitPriceCents: 11000 } }, lead());
    await sendQuote({ versionId: next.id }, lead());
    const first = await version(draft.versionId);
    expect(first.status).toBe("SUPERSEDED");
    expect(first.snapshot).toEqual(sent.snapshot);
    expect(first.items[0].unitPriceCents).toBe(sent.items[0].unitPriceCents);
    expect((await version(next.id)).status).toBe("SENT");

    const totals = quoteTotals(first.items);
    await expect(
      acceptQuote({ versionId: draft.versionId, selectedIds: [], name: "Selin Yıldız", shownOneTimeGrossCents: totals.oneTime.grossCents, shownMonthlyNetCents: totals.monthly.netCents }, lead()),
    ).rejects.toThrow(ConflictError);
  });

  it("ein verworfener Folgeentwurf lässt die versandte Fassung, wie sie ist", async () => {
    const draft = await draftSingleQuote(base, second, "workshop", "Strategie-Workshop");
    await expect(discardDraftVersion(draft.versionId, lead())).rejects.toThrow(/einzige Fassung/);

    await sendQuote({ versionId: draft.versionId }, lead());
    const next = await createNewVersion(draft.quoteId, lead());
    expect(await discardDraftVersion(next.id, lead())).toEqual({ quoteId: draft.quoteId, versionNo: 1 });
    const quote = await db.quote.findUniqueOrThrow({ where: { id: draft.quoteId }, include: { versions: true } });
    expect(quote.status).toBe("SENT");
    expect(quote.versions.map((v) => [v.versionNo, v.status])).toEqual([[1, "SENT"]]);
  });

  it("ein zurückgezogenes Angebot kann niemand mehr annehmen; mit einer neuen Version wird es wieder aufgenommen", async () => {
    const draft = await draftSingleQuote(base, second, "workshop", "Workshop im Frühjahr");
    await sendQuote({ versionId: draft.versionId }, lead());
    await withdrawQuote(draft.quoteId, lead());
    expect((await db.quote.findUniqueOrThrow({ where: { id: draft.quoteId } })).status).toBe("WITHDRAWN");
    const totals = quoteTotals((await version(draft.versionId)).items);
    await expect(
      acceptQuote({ versionId: draft.versionId, selectedIds: [], name: "Selin Yıldız", shownOneTimeGrossCents: totals.oneTime.grossCents, shownMonthlyNetCents: totals.monthly.netCents }, lead()),
    ).rejects.toThrow();

    const next = await createNewVersion(draft.quoteId, lead());
    expect(next).toMatchObject({ versionNo: 2, status: "DRAFT" });
    expect((await db.quote.findUniqueOrThrow({ where: { id: draft.quoteId } })).status).toBe("DRAFT");
  });

  it("die intern festgehaltene Annahme hält Auswahl, Betrag und Beleg fest und legt genau einen Auftrag an", async () => {
    const draft = await draftMainQuote(base, second, { title: "Website mit Zusatzseite" });
    await sendQuote({ versionId: draft.versionId }, lead());
    const extra = draft.items["website-extra-page"].id;
    const sent = await version(draft.versionId);
    const chosen = sent.items.map((i) => ({ ...i, selected: i.optionGroup || i.isOptional ? i.id === extra : true }));
    const totals = quoteTotals(chosen);

    await acceptQuote(
      { versionId: draft.versionId, selectedIds: [extra], name: "Selin Yıldız", method: "Telefonat am Montag", note: "Start im Januar", shownOneTimeGrossCents: totals.oneTime.grossCents, shownMonthlyNetCents: totals.monthly.netCents },
      lead(),
    );
    const accepted = await version(draft.versionId);
    expect(accepted).toMatchObject({ status: "ACCEPTED", acceptedByName: "Selin Yıldız", acceptedByContactId: null, confirmedNetCents: totals.oneTime.netCents, confirmedGrossCents: totals.oneTime.grossCents });
    expect(accepted.acceptanceSelection).toContain(extra);
    expect(accepted.acceptanceNote).toContain("Telefonat am Montag");
    expect(await db.order.count({ where: { quoteVersionId: draft.versionId } })).toBe(1);
    // Nach der Annahme gibt es keine weitere Version – Änderungen laufen über einen Nachtrag.
    await expect(createNewVersion(draft.quoteId, lead())).rejects.toThrow(/bereits angenommen/);
  });
});

describe("Angebotsdokument", () => {
  // Lange Texte dürfen das Dokument nicht zerstören – auch nicht über viele Seiten: Ab der zwölften
  // Seite brach die Erzeugung früher ab, weil die Zeilenhöhe der Seitenzahl je Seite weiterwuchs.
  it("sehr viele Positionen mit langen Texten und großen Beträgen ergeben ein vollständiges PDF über zwölf und mehr Seiten", async () => {
    const quote = await createQuote({ companyId: second.company.id, contactId: second.contacts.owner.id, brandId: second.brandId, title: "Gesamtpaket mit sehr vielen Positionen" }, lead());
    const versionId = quote.versions[0].id;
    const longWord = "Kundennummer_Projektbezeichnung_Aufnahmedatum_Motivnummer_Bearbeitungsstand_Freigabevermerk_".repeat(2);
    for (let n = 1; n <= 36; n++) {
      const free = await addFreeItem({ versionId, title: `Position ${n}: Fotoproduktion vor Ort mit Bildbearbeitung, Nutzungsrechten für Website, Social Media und Druck`, billing: n % 5 === 0 ? "MONTHLY" : "ONE_TIME", costKind: "FEE" }, lead());
      await updateItem(
        { itemId: free.id, patch: { unitPriceCents: 123456789, quantityMilli: 1500, description: `Ganztägige Produktion mit zwei Fotografinnen.\n\nEnthalten: Vorbesprechung, Aufnahmen, Auswahl und Bearbeitung.\nDateibezeichnung ${longWord}` } },
        lead(),
      );
    }
    const loaded = await version(versionId);
    expect(loaded.items).toHaveLength(36);
    expect(sendProblems(loaded, T)).toEqual([]);

    const doc = await buildQuoteDocument(db, versionId, { watermark: "Entwurf" });
    const pdf = await renderDocumentPdf(doc);
    expect(pdf.subarray(0, 5).toString("latin1")).toBe("%PDF-");
    const pages = pdf.toString("latin1").match(/\/Type\s*\/Page(?![a-zA-Z])/g) ?? [];
    expect(pages.length).toBeGreaterThanOrEqual(12);
  }, 60000);
});
