import { beforeAll, describe, expect, it } from "vitest";
import { versionState, type VersionStateKey } from "@/components/proof/state";
import type { PortalViewer } from "@/lib/access";
import { ActionError, ConflictError } from "@/lib/errors";
import { storeFile } from "@/lib/storage";
import {
  addComment,
  addProofVersion,
  bundleComments,
  createProof,
  decideItems,
  internalReviews,
  parseAnchor,
  portalApprovalAccess,
  portalComment,
  portalDecide,
  remindApproval,
  requestApproval,
  revisionOutlook,
  revisionStatus,
  setCommentVisibility,
  setInternalReview,
  setRoundCounting,
  withdrawApproval,
} from "@/server/approvals";
import type { BaseData } from "../prisma/seed/base";
import { createCustomer, SECOND_CUSTOMER, type Customer } from "../prisma/seed/scenario";
import { actor, db, freshBase, mainOrder, type MainOrder } from "./helpers";

// Freigabecenter: Versionen, verankerte Kommentare, Sammelfreigaben und Entscheidungen des Kunden.

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

let base: BaseData;
let main: MainOrder;
let other: Customer;
let websiteItemId: string;
let adsItemId: string;
let marlene: PortalViewer;
let tobias: PortalViewer;
let stranger: PortalViewer;

function viewerOf(customer: Customer, slot: string): PortalViewer {
  const c = customer.contacts[slot];
  return { contactId: c.id, companyId: customer.company.id, name: `${c.firstName} ${c.lastName}`, email: c.email, preview: false };
}

const lea = () => actor(base.users.staff);
const jonas = () => actor(base.users.lead);

async function upload(name: string) {
  return storeFile({ name, type: "image/png", buffer: PNG, orderId: main.orderId, category: "DESIGN", uploadedByUserId: base.users.staff.id, uploaderLabel: base.users.staff.name });
}

/** Entwurf mit erster Version. */
async function draft(title: string, orderItemId: string | null = websiteItemId) {
  const proof = await createProof({ orderId: main.orderId, orderItemId, title, kind: "IMAGE", placement: "Desktop" }, lea());
  const version = await addProofVersion({ proofId: proof.id, fileId: (await upload(`${title}-v1.png`)).id, note: "Erster Entwurf." }, lea());
  return { proofId: proof.id, v1: version.id };
}

async function nextVersion(proofId: string, label: string) {
  return (await addProofVersion({ proofId, fileId: (await upload(`${label}.png`)).id }, lea())).id;
}

async function itemsOf(requestId: string) {
  return db.approvalItem.findMany({ where: { approvalRequestId: requestId }, include: { proofVersion: { include: { proof: true } } }, orderBy: { proofVersion: { proof: { createdAt: "asc" } } } });
}

async function stateOf(versionId: string): Promise<VersionStateKey> {
  const version = await db.proofVersion.findUniqueOrThrow({ where: { id: versionId }, include: { proof: { include: { versions: { orderBy: { versionNo: "desc" }, take: 1 } } }, approvalItems: { include: { approvalRequest: true } } } });
  const reviewed = (await internalReviews([versionId])).has(versionId);
  return versionState({ isLatest: version.proof.versions[0].id === versionId, reviewed, items: version.approvalItems.map((i) => ({ decision: i.decision, decidedAt: i.decidedAt, requestStatus: i.approvalRequest.status })) });
}

beforeAll(async () => {
  base = await freshBase();
  main = await mainOrder(base);
  other = await createCustomer({ ...SECOND_CUSTOMER, accountManagerId: base.users.lead.id });
  const items = await db.orderItem.findMany({ where: { orderId: main.orderId } });
  websiteItemId = items.find((i) => i.domain === "WEBSITE")!.id;
  adsItemId = items.find((i) => i.domain === "GOOGLE_ADS" && i.costKind === "FEE")!.id;
  marlene = viewerOf(main.customer, "owner");
  tobias = viewerOf(main.customer, "marketing");
  stranger = viewerOf(other, "owner");
});

describe("Abnahme 5 – Änderung an Version 1, Freigabe von Version 2", () => {
  let proofId: string;
  let v1: string;
  let v2: string;
  let first: string;
  let second: string;

  it("lehnt einen Änderungswunsch ohne Kommentar ab und lässt die Position offen", async () => {
    ({ proofId, v1 } = await draft("Startseite"));
    first = (await requestApproval({ orderId: main.orderId, title: "Design der Startseite", proofVersionIds: [v1] }, jonas())).id;
    const [item] = await itemsOf(first);
    const attempt = portalDecide(marlene, { requestId: first, decisions: [{ itemId: item.id, decision: "CHANGES_REQUESTED", comment: "   ", expectedVersion: item.lockVersion }] });
    await expect(attempt).rejects.toBeInstanceOf(ActionError);
    await expect(attempt).rejects.toMatchObject({ fieldErrors: { [`comment-${item.id}`]: expect.any(String) } });
    const after = await db.approvalItem.findUniqueOrThrow({ where: { id: item.id } });
    expect(after.decision).toBe("PENDING");
    expect(after.lockVersion).toBe(item.lockVersion);
    expect(await stateOf(v1)).toBe("PRESENTED");
  });

  it("hält den Änderungswunsch an Version 1 fest – mit Person, Zeitpunkt, Kommentar und Korrekturrunde", async () => {
    const [item] = await itemsOf(first);
    const outcome = await portalDecide(marlene, { requestId: first, decisions: [{ itemId: item.id, decision: "CHANGES_REQUESTED", comment: "Bitte die Telefonnummer nach oben.", expectedVersion: item.lockVersion }] });
    expect(outcome.completed).toBe(true);
    expect(outcome.changeCount).toBe(1);
    const decided = await db.approvalItem.findUniqueOrThrow({ where: { id: item.id } });
    expect(decided.decision).toBe("CHANGES_REQUESTED");
    expect(decided.decidedByContactId).toBe(marlene.contactId);
    expect(decided.decidedByName).toBe("Marlene Hofstetter");
    expect(decided.decidedAt).toBeInstanceOf(Date);
    expect(decided.comment).toBe("Bitte die Telefonnummer nach oben.");
    expect((await db.proof.findUniqueOrThrow({ where: { id: proofId } })).status).toBe("CHANGES_REQUESTED");
    expect((await db.approvalRequest.findUniqueOrThrow({ where: { id: first } })).status).toBe("COMPLETED");
    expect(await stateOf(v1)).toBe("CHANGES");
    // Der Wunsch steht als Kommentar an genau dieser Version und zählt als erste von zwei Korrekturrunden.
    const comments = await db.proofComment.findMany({ where: { proofVersionId: v1 } });
    expect(comments.map((c) => c.body)).toEqual(["Bitte die Telefonnummer nach oben."]);
    expect(comments[0].roundId).toBeTruthy();
    const rounds = await revisionStatus(websiteItemId);
    expect([rounds.included, rounds.used, rounds.exceeded]).toEqual([2, 1, false]);
    // Die zuständigen Personen erfahren davon.
    const notes = await db.notification.findMany({ where: { link: `/auftraege/${main.orderId}/freigaben/${first}` } });
    expect(notes.length).toBeGreaterThan(0);
  });

  it("braucht für Version 2 eine eigene Freigabe; Version 1 behält ihre Entscheidung", async () => {
    v2 = await nextVersion(proofId, "Startseite-v2");
    expect((await db.proof.findUniqueOrThrow({ where: { id: proofId } })).status).toBe("DRAFT");
    expect(await stateOf(v2)).toBe("WORK");
    expect(await stateOf(v1)).toBe("CHANGES");
    // Die alte Version lässt sich nicht noch einmal vorlegen.
    await expect(requestApproval({ orderId: main.orderId, title: "Noch einmal Version 1", proofVersionIds: [v1] }, jonas())).rejects.toThrow(/neuere Version/);
    second = (await requestApproval({ orderId: main.orderId, title: "Design der Startseite – Version 2", proofVersionIds: [v2] }, jonas())).id;
    expect(await stateOf(v2)).toBe("PRESENTED");
    const [item] = await itemsOf(second);
    await portalDecide(marlene, { requestId: second, decisions: [{ itemId: item.id, decision: "APPROVED", comment: "So passt es.", expectedVersion: item.lockVersion }] });
    expect(await stateOf(v2)).toBe("APPROVED");
    expect(await stateOf(v1)).toBe("CHANGES");
    // Beide Entscheidungen bleiben nachvollziehbar: je eine Position mit eigener Version und ein Protokolleintrag.
    const history = await db.approvalItem.findMany({ where: { proofVersion: { proofId } }, include: { proofVersion: true }, orderBy: { decidedAt: "asc" } });
    expect(history.map((h) => [h.proofVersion.versionNo, h.decision, h.decidedByName])).toEqual([
      [1, "CHANGES_REQUESTED", "Marlene Hofstetter"],
      [2, "APPROVED", "Marlene Hofstetter"],
    ]);
    const audits = await db.auditLog.findMany({ where: { entityType: "ProofVersion", entityId: { in: [v1, v2] }, action: { startsWith: "approval." } }, orderBy: { at: "asc" } });
    expect(audits.map((a) => a.action)).toEqual(["approval.changes_requested", "approval.approved"]);
    expect(audits.every((a) => a.actorContactId === marlene.contactId)).toBe(true);
  });

  it("verliert die Freigabe mit einer neuen Version nicht rückwirkend, verlangt aber eine neue", async () => {
    const v3 = await nextVersion(proofId, "Startseite-v3");
    expect(await stateOf(v2)).toBe("APPROVED");
    expect(await stateOf(v3)).toBe("WORK");
    expect((await db.proof.findUniqueOrThrow({ where: { id: proofId } })).status).toBe("DRAFT");
    expect(await db.approvalItem.count({ where: { proofVersionId: v3 } })).toBe(0);
  });
});

describe("Sammelfreigabe – drei freigeben, eines zurückgeben", () => {
  let requestId: string;
  const proofs: { proofId: string; v1: string }[] = [];

  it("entscheidet jedes Ergebnis einzeln", async () => {
    for (const n of [1, 2, 3, 4]) proofs.push(await draft(`Anzeigenmotiv ${n}`, adsItemId));
    requestId = (await requestApproval({ orderId: main.orderId, title: "Vier Anzeigenmotive", proofVersionIds: proofs.map((p) => p.v1), message: "Bitte einzeln entscheiden." }, jonas())).id;
    const items = await itemsOf(requestId);
    expect(items).toHaveLength(4);
    const outcome = await portalDecide(marlene, {
      requestId,
      decisions: items.map((item, index) => (index === 3 ? { itemId: item.id, decision: "CHANGES_REQUESTED" as const, comment: "Das Bild ist zu dunkel.", expectedVersion: item.lockVersion } : { itemId: item.id, decision: "APPROVED" as const, expectedVersion: item.lockVersion })),
    });
    expect([outcome.approvedCount, outcome.changeCount, outcome.completed]).toEqual([3, 1, true]);
    const after = await itemsOf(requestId);
    expect(after.map((i) => i.decision)).toEqual(["APPROVED", "APPROVED", "APPROVED", "CHANGES_REQUESTED"]);
    expect(after.map((i) => i.proofVersion.proof.status)).toEqual(["APPROVED", "APPROVED", "APPROVED", "CHANGES_REQUESTED"]);
    expect((await db.approvalRequest.findUniqueOrThrow({ where: { id: requestId } })).status).toBe("COMPLETED");
    // Eine Entscheidung im Verlauf, nicht vier.
    expect(await db.activity.count({ where: { orderId: main.orderId, type: "DECISION", linkUrl: `/auftraege/${main.orderId}/freigaben/${requestId}` } })).toBe(1);
  });

  it("lässt Teilentscheidungen zu und schließt erst ab, wenn alles entschieden ist", async () => {
    const a = await draft("Banner A", adsItemId);
    const b = await draft("Banner B", adsItemId);
    const partial = (await requestApproval({ orderId: main.orderId, title: "Zwei Banner", proofVersionIds: [a.v1, b.v1] }, jonas())).id;
    const [first, second] = await itemsOf(partial);
    const one = await portalDecide(marlene, { requestId: partial, decisions: [{ itemId: first.id, decision: "APPROVED", expectedVersion: first.lockVersion }] });
    expect(one.completed).toBe(false);
    expect((await db.approvalRequest.findUniqueOrThrow({ where: { id: partial } })).status).toBe("OPEN");
    const two = await portalDecide(marlene, { requestId: partial, decisions: [{ itemId: second.id, decision: "APPROVED", expectedVersion: second.lockVersion }] });
    expect(two.completed).toBe(true);
  });

  it("legt nur das zurückgegebene Motiv in neuer Version erneut vor", async () => {
    const fourth = proofs[3];
    const v2 = await nextVersion(fourth.proofId, "Anzeigenmotiv-4-v2");
    const again = (await requestApproval({ orderId: main.orderId, title: "Anzeigenmotiv 4 – Version 2", proofVersionIds: [v2] }, jonas())).id;
    expect(await itemsOf(again)).toHaveLength(1);
    // Bereits freigegebene Motive lassen sich nicht noch einmal vorlegen.
    await expect(requestApproval({ orderId: main.orderId, title: "Doppelt", proofVersionIds: [proofs[0].v1] }, jonas())).rejects.toThrow(/bereits freigegeben/);
    // Solange Version 2 beim Kunden liegt, ersetzt sie niemand stillschweigend.
    await expect(nextVersion(fourth.proofId, "Anzeigenmotiv-4-v3")).rejects.toThrow(/zur Freigabe vor/);
    await withdrawApproval(again, jonas());
    expect(await stateOf(v2)).toBe("WORK");
    const v3 = await nextVersion(fourth.proofId, "Anzeigenmotiv-4-v3");
    expect(await stateOf(v2)).toBe("REPLACED");
    expect(await stateOf(v3)).toBe("WORK");
  });
});

describe("Entscheidung ist idempotent und überschreibt nichts", () => {
  let requestId: string;
  let itemId: string;
  let versionId: string;

  it("hält dieselbe Entscheidung bei doppeltem Absenden nur einmal fest", async () => {
    const d = await draft("Unterseite Leistungen");
    versionId = d.v1;
    requestId = (await requestApproval({ orderId: main.orderId, title: "Unterseite Leistungen", proofVersionIds: [d.v1] }, jonas())).id;
    const [item] = await itemsOf(requestId);
    itemId = item.id;
    const decision = { itemId, decision: "APPROVED" as const, comment: "Passt.", expectedVersion: item.lockVersion };
    const before = await db.notification.count();
    // Doppelklick: zwei gleichzeitige Aufrufe mit demselben Stand
    const [a, b] = await Promise.all([portalDecide(marlene, { requestId, decisions: [decision] }), portalDecide(marlene, { requestId, decisions: [decision] })]);
    expect([a.decided.length, b.decided.length].sort()).toEqual([0, 1]);
    expect((a.repeated ?? 0) + (b.repeated ?? 0)).toBe(1);
    // Später noch einmal vom zweiten Gerät: ebenfalls ohne Wirkung
    const again = await portalDecide(marlene, { requestId, decisions: [decision] });
    expect(again.decided).toHaveLength(0);
    expect(again.repeated).toBe(1);
    expect(await db.auditLog.count({ where: { entityType: "ProofVersion", entityId: versionId, action: "approval.approved" } })).toBe(1);
    expect(await db.activity.count({ where: { type: "DECISION", linkUrl: `/auftraege/${main.orderId}/freigaben/${requestId}` } })).toBe(1);
    const stored = await db.approvalItem.findUniqueOrThrow({ where: { id: itemId } });
    expect(stored.lockVersion).toBe(item.lockVersion + 1);
    // Benachrichtigt wurde einmal je Person, nicht je Versuch.
    const team = await db.notification.count();
    const again2 = await portalDecide(marlene, { requestId, decisions: [decision] });
    expect(again2.decided).toHaveLength(0);
    expect(await db.notification.count()).toBe(team);
    expect(team).toBeGreaterThan(before);
  });

  it("weist eine abweichende Entscheidung auf veraltetem Stand ab", async () => {
    const stale = portalDecide(marlene, { requestId, decisions: [{ itemId, decision: "CHANGES_REQUESTED", comment: "Doch lieber anders.", expectedVersion: 0 }] });
    await expect(stale).rejects.toBeInstanceOf(ConflictError);
    const stored = await db.approvalItem.findUniqueOrThrow({ where: { id: itemId } });
    expect(stored.decision).toBe("APPROVED");
    expect(stored.comment).toBe("Passt.");
    // Auch intern lässt sich eine Kundenentscheidung nicht überschreiben.
    await expect(decideItems({ decisions: [{ itemId, decision: "CHANGES_REQUESTED", comment: "Intern geändert." }] }, jonas())).rejects.toBeInstanceOf(ConflictError);
  });

  it("erkennt einen veralteten Stand auch bei offener Position", async () => {
    const d = await draft("Unterseite Kontakt");
    const open = (await requestApproval({ orderId: main.orderId, title: "Unterseite Kontakt", proofVersionIds: [d.v1] }, jonas())).id;
    const [item] = await itemsOf(open);
    await expect(portalDecide(marlene, { requestId: open, decisions: [{ itemId: item.id, decision: "APPROVED", expectedVersion: item.lockVersion + 7 }] })).rejects.toBeInstanceOf(ConflictError);
    expect((await db.approvalItem.findUniqueOrThrow({ where: { id: item.id } })).decision).toBe("PENDING");
    // Zwei Entscheidungen zum selben Ergebnis in einem Aufruf sind ein Fehler, keine Auswahl.
    await expect(portalDecide(marlene, { requestId: open, decisions: [{ itemId: item.id, decision: "APPROVED" }, { itemId: item.id, decision: "CHANGES_REQUESTED", comment: "x" }] })).rejects.toBeInstanceOf(ActionError);
    await withdrawApproval(open, jonas());
    await expect(portalDecide(marlene, { requestId: open, decisions: [{ itemId: item.id, decision: "APPROVED" }] })).rejects.toBeInstanceOf(ConflictError);
  });
});

describe("Wer entscheiden und was er sehen darf", () => {
  let requestId: string;
  let itemId: string;
  let versionId: string;

  beforeAll(async () => {
    const d = await draft("Unterseite Über uns");
    versionId = d.v1;
    requestId = (await requestApproval({ orderId: main.orderId, title: "Unterseite Über uns", proofVersionIds: [d.v1] }, jonas())).id;
    itemId = (await itemsOf(requestId))[0].id;
  });

  it("lässt nur Kontakte mit Freigaberecht entscheiden und kommentieren", async () => {
    const access = await portalApprovalAccess(tobias, requestId);
    expect(access?.canApprove).toBe(false);
    await expect(portalDecide(tobias, { requestId, decisions: [{ itemId, decision: "APPROVED" }] })).rejects.toThrow(/keine Freigaben/);
    await expect(portalComment(tobias, { requestId, proofVersionId: versionId, body: "Mir gefällt es." })).rejects.toBeInstanceOf(ActionError);
    expect((await db.approvalItem.findUniqueOrThrow({ where: { id: itemId } })).decision).toBe("PENDING");
  });

  it("zeigt die Freigabe keinem fremden Kunden", async () => {
    expect(await portalApprovalAccess(stranger, requestId)).toBeNull();
    await expect(portalDecide(stranger, { requestId, decisions: [{ itemId, decision: "APPROVED" }] })).rejects.toThrow(/nicht vorhanden/);
    await expect(portalComment(stranger, { requestId, proofVersionId: versionId, body: "Fremd." })).rejects.toThrow(/nicht vorhanden/);
    expect(await db.proofComment.count({ where: { proofVersionId: versionId } })).toBe(0);
  });

  it("nimmt keine Position aus einer anderen Freigabe an", async () => {
    const d = await draft("Unterseite Referenzen");
    const foreign = (await requestApproval({ orderId: main.orderId, title: "Unterseite Referenzen", proofVersionIds: [d.v1] }, jonas())).id;
    const foreignItem = (await itemsOf(foreign))[0];
    await expect(portalDecide(marlene, { requestId, decisions: [{ itemId: foreignItem.id, decision: "APPROVED" }] })).rejects.toThrow(/nicht vorhanden/);
    expect((await db.approvalItem.findUniqueOrThrow({ where: { id: foreignItem.id } })).decision).toBe("PENDING");
  });

  it("sperrt Änderungen in der Vorschau eines internen Benutzers", async () => {
    const preview: PortalViewer = { ...marlene, preview: true, previewBy: "Jonas Meier" };
    await expect(portalDecide(preview, { requestId, decisions: [{ itemId, decision: "APPROVED" }] })).rejects.toThrow(/Vorschau/);
    await expect(portalComment(preview, { requestId, proofVersionId: versionId, body: "Vorschau." })).rejects.toThrow(/Vorschau/);
  });

  it("erinnert höchstens einmal am Tag", async () => {
    const mails = await db.outboxMessage.count({ where: { relatedType: "ApprovalRequest", relatedId: requestId } });
    expect((await remindApproval(requestId, jonas())).sent).toBe(1);
    expect(await db.outboxMessage.count({ where: { relatedType: "ApprovalRequest", relatedId: requestId } })).toBe(mails + 1);
    await expect(remindApproval(requestId, jonas())).rejects.toThrow(/heute bereits/);
    expect(await db.outboxMessage.count({ where: { relatedType: "ApprovalRequest", relatedId: requestId } })).toBe(mails + 1);
  });
});

describe("Kommentare bleiben an ihrer Version", () => {
  let proofId: string;
  let v1: string;
  let requestId: string;

  it("verankert Kommentare an Bildstelle, PDF-Seite und Videozeitpunkt", () => {
    expect(parseAnchor({ x: 12.3456, y: 50 })).toEqual({ x: 12.35, y: 50 });
    expect(parseAnchor({ page: 2, x: 10, y: 20 })).toEqual({ page: 2, x: 10, y: 20 });
    expect(parseAnchor({ time: 14.26 })).toEqual({ time: 14.3 });
    expect(parseAnchor({ x: 140, y: 20 })).toBeNull();
    expect(parseAnchor({ page: 0 })).toBeNull();
  });

  it("hält Kundenkommentare an der vorgelegten Version und lässt interne intern", async () => {
    ({ proofId, v1 } = await draft("Unterseite Referenzen – Galerie"));
    const internal = await addComment({ proofVersionId: v1, body: "Bildrechte noch klären.", internal: true }, lea());
    requestId = (await requestApproval({ orderId: main.orderId, title: "Galerie", proofVersionIds: [v1] }, jonas())).id;
    const pinned = await portalComment(marlene, { requestId, proofVersionId: v1, body: "Dieses Bild bitte tauschen.", anchor: { x: 40.2, y: 61 } });
    const loose = await portalComment(marlene, { requestId, proofVersionId: v1, body: "Die Reihenfolge stimmt noch nicht." });
    expect(pinned.internal).toBe(false);
    expect(pinned.authorContactId).toBe(marlene.contactId);
    expect(pinned.anchor).toEqual({ x: 40.2, y: 61 });
    expect(internal.internal).toBe(true);
    // Der Kunde kann einen Kommentar nicht als intern einschleusen und nichts an fremden Versionen anbringen.
    const other2 = await draft("Nicht vorgelegt");
    await expect(portalComment(marlene, { requestId, proofVersionId: other2.v1, body: "Fremde Version." })).rejects.toThrow(/nicht vorhanden/);
    expect(await db.proofComment.count({ where: { proofVersionId: other2.v1 } })).toBe(0);

    // Zwei Einzelkommentare werden zu einer Korrekturrunde gebündelt – erneutes Bündeln ändert nichts.
    const before = await revisionStatus(websiteItemId);
    const bundled = await bundleComments({ orderId: main.orderId, commentIds: [pinned.id, loose.id], title: "Galerie überarbeiten" }, jonas());
    expect([bundled.created, bundled.added, bundled.round.number]).toEqual([true, 2, before.used + 1]);
    const repeat = await bundleComments({ orderId: main.orderId, commentIds: [pinned.id, loose.id] }, jonas());
    expect([repeat.created, repeat.added, repeat.round.id]).toEqual([false, 0, bundled.round.id]);
    await expect(bundleComments({ orderId: main.orderId, commentIds: [internal.id] }, jonas())).rejects.toThrow(/Interne Kommentare/);
    const status = await revisionStatus(websiteItemId);
    expect(status.used).toBe(before.used + 1);
    expect(status.openRound?.comments).toBe(2);
    // Kulanz: Die Runde zählt nicht gegen die vereinbarten zwei.
    await setRoundCounting({ roundId: bundled.round.id, counts: false }, jonas());
    expect((await revisionStatus(websiteItemId)).used).toBe(before.used);
    await setRoundCounting({ roundId: bundled.round.id, counts: true }, jonas());
    expect((await revisionStatus(websiteItemId)).used).toBe(before.used + 1);
  });

  it("nimmt Kommentare nicht in die nächste Version mit", async () => {
    const [item] = await itemsOf(requestId);
    await portalDecide(marlene, { requestId, decisions: [{ itemId: item.id, decision: "CHANGES_REQUESTED", comment: "Bitte die beiden Punkte ändern.", expectedVersion: item.lockVersion }] });
    // Nach der Entscheidung sind an dieser Version keine neuen Anmerkungen mehr möglich.
    await expect(portalComment(marlene, { requestId, proofVersionId: v1, body: "Nachtrag." })).rejects.toThrow(/bereits entschieden/);
    const v2 = await nextVersion(proofId, "Galerie-v2");
    const onV1 = await db.proofComment.findMany({ where: { proofVersionId: v1 }, orderBy: { createdAt: "asc" } });
    expect(onV1.map((c) => c.body)).toEqual(["Bildrechte noch klären.", "Dieses Bild bitte tauschen.", "Die Reihenfolge stimmt noch nicht.", "Bitte die beiden Punkte ändern."]);
    expect(await db.proofComment.count({ where: { proofVersionId: v2 } })).toBe(0);
    // Der Änderungswunsch zählt zur selben, noch offenen Runde – nicht als zusätzliche.
    const rounds = new Set(onV1.filter((c) => !c.internal).map((c) => c.roundId));
    expect(rounds.size).toBe(1);
  });

  it("macht Kommentare der Agentur bewusst sichtbar – Kundenkommentare bleiben es", async () => {
    const internal = await db.proofComment.findFirstOrThrow({ where: { proofVersionId: v1, internal: true } });
    const published = await setCommentVisibility({ commentId: internal.id, internal: false }, jonas());
    expect(published.internal).toBe(false);
    expect(await db.auditLog.count({ where: { entityType: "ProofComment", entityId: internal.id, action: "comment.published" } })).toBe(1);
    const client = await db.proofComment.findFirstOrThrow({ where: { proofVersionId: v1, authorContactId: marlene.contactId } });
    await expect(setCommentVisibility({ commentId: client.id, internal: true }, jonas())).rejects.toThrow(/sichtbar/);
  });
});

describe("Interne Prüfung", () => {
  it("gilt für genau eine Version und nur, solange sie nicht vorgelegt ist", async () => {
    const d = await draft("Impressum");
    expect(await stateOf(d.v1)).toBe("WORK");
    expect((await setInternalReview({ proofVersionId: d.v1, reviewed: true }, jonas())).changed).toBe(true);
    expect((await setInternalReview({ proofVersionId: d.v1, reviewed: true }, jonas())).changed).toBe(false);
    expect(await stateOf(d.v1)).toBe("REVIEWED");
    expect((await internalReviews([d.v1])).get(d.v1)?.by).toBe(base.users.lead.name);
    await setInternalReview({ proofVersionId: d.v1, reviewed: false }, jonas());
    expect(await stateOf(d.v1)).toBe("WORK");
    await setInternalReview({ proofVersionId: d.v1, reviewed: true }, jonas());
    const v2 = await nextVersion(d.proofId, "Impressum-v2");
    // Die Prüfung der alten Version gilt nicht für die neue.
    expect(await stateOf(v2)).toBe("WORK");
    await expect(setInternalReview({ proofVersionId: d.v1, reviewed: true }, jonas())).rejects.toThrow(/aktuelle Version/);
    await requestApproval({ orderId: main.orderId, title: "Impressum", proofVersionIds: [v2] }, jonas());
    await expect(setInternalReview({ proofVersionId: v2, reviewed: true }, jonas())).rejects.toThrow(/beim Kunden/);
  });
});

describe("Korrekturrunden aus Sicht des Kunden", () => {
  it("kündigt eine Zusatzrunde an, sobald die vereinbarten Runden verbraucht sind", async () => {
    const outlook = async () => (await revisionOutlook(main.orderId, [websiteItemId])).get(websiteItemId);
    const agreed = (await db.orderItem.findUniqueOrThrow({ where: { id: websiteItemId } })).includedRevisions;
    // Mit dem Vorlegen endet jede laufende Runde der Leistung.
    const d = await draft("Unterseite Kontakt");
    const first = (await requestApproval({ orderId: main.orderId, title: "Unterseite Kontakt", proofVersionIds: [d.v1] }, jonas())).id;
    const before = await revisionStatus(websiteItemId);
    expect(before.openRound).toBeNull();
    // Genau eine vereinbarte Runde ist noch frei.
    await db.orderItem.update({ where: { id: websiteItemId }, data: { includedRevisions: before.used + 1 } });
    expect(await outlook()).toMatchObject({ included: before.used + 1, used: before.used, openNumber: null, next: "included" });

    const [item] = await itemsOf(first);
    await portalDecide(marlene, { requestId: first, decisions: [{ itemId: item.id, decision: "CHANGES_REQUESTED", comment: "Bitte die Karte größer.", expectedVersion: item.lockVersion }] });
    // Die Runde läuft: Weitere Wünsche gehören zu ihr.
    const running = await outlook();
    expect(running).toMatchObject({ used: before.used + 1, next: "running" });
    expect(running?.openNumber).toBeGreaterThan(0);

    // Neue Version vorgelegt: Die Runde ist abgeschlossen, das Vereinbarte verbraucht.
    const v2 = await nextVersion(d.proofId, "Kontakt-v2");
    await requestApproval({ orderId: main.orderId, title: "Unterseite Kontakt – Version 2", proofVersionIds: [v2] }, jonas());
    expect(await outlook()).toMatchObject({ included: before.used + 1, used: before.used + 1, openNumber: null, next: "extra" });

    // Kulanz: Eine Runde zählt nicht mit – damit ist wieder eine vereinbarte frei.
    const round = await db.revisionRound.findFirstOrThrow({ where: { orderItemId: websiteItemId }, orderBy: { number: "desc" } });
    await setRoundCounting({ roundId: round.id, counts: false }, jonas());
    expect(await outlook()).toMatchObject({ used: before.used, next: "included" });
    await setRoundCounting({ roundId: round.id, counts: true }, jonas());

    // Ohne Vereinbarung und für fremde Aufträge gibt es keine Aussage.
    expect((await revisionOutlook("anderer-auftrag", [websiteItemId])).size).toBe(0);
    await db.orderItem.update({ where: { id: websiteItemId }, data: { includedRevisions: 0 } });
    expect(await outlook()).toBeUndefined();
    await db.orderItem.update({ where: { id: websiteItemId }, data: { includedRevisions: agreed } });
  });
});
