import "server-only";
import { audit } from "@/lib/audit";
import { portalOrderScope, type PortalViewer } from "@/lib/access";
import { isoDay, today } from "@/lib/dates";
import { db, type Db } from "@/lib/db";
import { ActionError } from "@/lib/errors";
import { logActivity } from "@/server/activity";
import { queueMail } from "@/server/mail";
import { notifyMany, orderTeamIds } from "@/server/notify";
import { parseTemplate, type ContentFieldDef } from "@/server/template-types";

// Website-Arbeitsbereich eines Auftrags: Seiteninventar, Inhalte je Unterseite (vom Kunden
// geliefert, von der Agentur geprüft), Launch-Prüfliste mit Freigabe.
//
// Im Datenmodell gibt es für Unterseiten weder ein Feld „übergeordnete Seite“ noch ein
// Archivfeld. Die Verschachtelung ergibt sich deshalb aus der Adresse (`/leistungen/pflege` liegt
// unter `/leistungen`), „archiviert“ ist der Abnahmezustand `DROPPED`.
//
// Die Zugriffsprüfung auf den Auftrag ist Sache des Aufrufers (Aktion bzw. Portalfunktion);
// jede Funktion prüft, dass Seite, Feld oder Prüfpunkt zu genau der genannten Leistung gehören.

export interface SiteActor {
  userId: string | null;
  contactId?: string | null;
  label: string;
}

export const APP_URL = () => (process.env.APP_URL ?? "http://localhost:3000").replace(/\/$/, "");

// ── Felder und Adressen ────────────────────────────────────────────────────

export function parseFields(raw: unknown): ContentFieldDef[] {
  if (!Array.isArray(raw)) return [];
  const out: ContentFieldDef[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const f = entry as Partial<ContentFieldDef>;
    if (typeof f.key !== "string" || !f.key || typeof f.label !== "string") continue;
    const type = f.type === "longtext" || f.type === "image" ? f.type : "text";
    out.push({ key: f.key, label: f.label, type, example: typeof f.example === "string" && f.example ? f.example : undefined, required: !!f.required });
  }
  return out;
}

function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue").replace(/ß/g, "ss")
    .replace(/&/g, " und ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

/** Bringt eine eingegebene Adresse in die Form `/abschnitt/unterseite`. Die Startseite ist `/`. */
export function normalizePath(input: string): string {
  const parts = input
    .trim()
    .replace(/^https?:\/\/[^/]+/i, "")
    .split("/")
    .map((part) => slug(part))
    .filter(Boolean);
  return `/${parts.join("/")}`;
}

export interface TreeRow<T> {
  page: T;
  depth: number;
  parentId: string | null;
  /** Position unter den Geschwistern – für „nach oben“ und „nach unten“. */
  first: boolean;
  last: boolean;
}

/** Ordnet Seiten nach ihrer Adresse zu einem Baum und gibt ihn flach in Lesereihenfolge zurück. */
export function pageTree<T extends { id: string; path: string; sortOrder: number }>(pages: T[]): TreeRow<T>[] {
  const byPath = new Map<string, T>();
  for (const page of pages) if (!byPath.has(page.path)) byPath.set(page.path, page);
  const parentOf = (page: T): T | null => {
    let path = page.path;
    for (;;) {
      const cut = path.lastIndexOf("/");
      if (cut <= 0) return null;
      path = path.slice(0, cut);
      const parent = byPath.get(path);
      if (parent && parent.id !== page.id) return parent;
    }
  };
  const children = new Map<string | null, T[]>();
  const parentId = new Map<string, string | null>();
  for (const page of pages) {
    const parent = parentOf(page)?.id ?? null;
    parentId.set(page.id, parent);
    children.set(parent, [...(children.get(parent) ?? []), page]);
  }
  const out: TreeRow<T>[] = [];
  const walk = (parent: string | null, depth: number) => {
    const list = [...(children.get(parent) ?? [])].sort((a, b) => a.sortOrder - b.sortOrder || a.path.localeCompare(b.path));
    list.forEach((page, index) => {
      out.push({ page, depth, parentId: parent, first: index === 0, last: index === list.length - 1 });
      walk(page.id, depth + 1);
    });
  };
  walk(null, 0);
  return out;
}

// ── Seiteninventar ─────────────────────────────────────────────────────────

const ACTIVE_PAGE = { acceptanceStatus: { not: "DROPPED" } } as const;

async function websiteItem(orderItemId: string, client: Db = db) {
  const item = await client.orderItem.findUnique({ where: { id: orderItemId }, select: { id: true, orderId: true, domain: true, status: true, title: true, includedRevisions: true, templateVersion: { select: { definition: true } }, order: { select: { companyId: true, status: true, number: true, title: true } } } });
  if (!item || item.domain !== "WEBSITE") throw new ActionError("Die Website-Leistung wurde nicht gefunden.");
  if (item.status === "CANCELLED") throw new ActionError("Diese Leistung ist entfallen.");
  return item;
}

/** Seite samt Leistung und Auftrag – die Seite muss zum genannten Auftrag gehören. */
async function pageOf(pageId: string, orderId: string, client: Db = db) {
  const page = await client.sitePage.findFirst({ where: { id: pageId, orderItem: { orderId, domain: "WEBSITE" } }, include: { orderItem: { select: { id: true, orderId: true, order: { select: { companyId: true, number: true, title: true } } } } } });
  if (!page) throw new ActionError("Die Unterseite wurde nicht gefunden. Möglicherweise wurde sie inzwischen entfernt.");
  return page;
}

async function assertOwner(ownerUserId: string | null | undefined): Promise<string | null> {
  if (!ownerUserId) return null;
  const user = await db.user.findFirst({ where: { id: ownerUserId, active: true, role: { not: "CLIENT" } }, select: { id: true } });
  if (!user) throw new ActionError("Die verantwortliche Person wurde nicht gefunden.", { ownerUserId: "Bitte neu wählen." });
  return user.id;
}

export interface PageInput {
  title: string;
  /** Übergeordnete Seite – die Adresse entsteht daraus. */
  parentId?: string | null;
  /** Eigener Adressteil; leer = aus dem Titel gebildet. */
  slug?: string | null;
  goal?: string | null;
  ownerUserId?: string | null;
}

/** Legt eine Unterseite im Inventar an. Sie übernimmt die Inhaltsfelder der Vorlage. */
export async function createSitePage(input: PageInput & { orderItemId: string }, actor: SiteActor) {
  const item = await websiteItem(input.orderItemId);
  const title = input.title.trim();
  if (!title) throw new ActionError("Bitte einen Seitennamen angeben.", { title: "Name fehlt." });
  const pages = await db.sitePage.findMany({ where: { orderItemId: item.id }, orderBy: { sortOrder: "asc" } });
  const parent = input.parentId ? pages.find((p) => p.id === input.parentId && p.acceptanceStatus !== "DROPPED") : null;
  if (input.parentId && !parent) throw new ActionError("Die übergeordnete Seite wurde nicht gefunden.", { parentId: "Bitte neu wählen." });
  const own = slug(input.slug?.trim() || title);
  if (!own) throw new ActionError("Aus diesem Namen lässt sich keine Adresse bilden.", { slug: "Bitte Buchstaben oder Ziffern verwenden." });
  const path = `${parent && parent.path !== "/" ? parent.path : ""}/${own}`;
  if (pages.some((p) => p.path === path && p.acceptanceStatus !== "DROPPED")) throw new ActionError(`Unter der Adresse ${path} gibt es bereits eine Seite.`, { slug: "Diese Adresse ist vergeben." });
  const ownerUserId = await assertOwner(input.ownerUserId);
  const template = pages.find((p) => parseFields(p.contentFields).length > 0)?.contentFields ?? parseTemplate(item.templateVersion?.definition).pageFields;
  const page = await db.sitePage.create({
    data: { orderItemId: item.id, title, path, goal: input.goal?.trim() ?? "", ownerUserId, contentFields: template as object, sortOrder: (pages.at(-1)?.sortOrder ?? -1) + 1 },
  });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "website.page.created", entityType: "SitePage", entityId: page.id, summary: `Unterseite „${title}“ (${path}) angelegt`, after: { title, path }, companyId: item.order.companyId, orderId: item.orderId });
  await logActivity({ type: "STATUS", title: `Unterseite angelegt: ${title}`, body: `Adresse ${path}. Nicht Teil der vereinbarten Liefergegenstände – zusätzliche Seiten mit Aufwand gehören in einen Nachtrag.`, orderId: item.orderId, authorUserId: actor.userId, authorLabel: actor.label, linkUrl: `/auftraege/${item.orderId}/website/seite/${page.id}`, linkLabel: "Seite öffnen" });
  return page;
}

export interface PagePatch {
  title?: string;
  parentId?: string | null;
  slug?: string | null;
  goal?: string;
  ownerUserId?: string | null;
  seoTitle?: string;
  seoDescription?: string;
  notes?: string;
}

/** Ändert die Angaben einer Unterseite. Mit der Adresse einer Seite ziehen ihre Unterseiten um. */
export async function updateSitePage(input: { orderId: string; pageId: string; patch: PagePatch }, actor: SiteActor) {
  const page = await pageOf(input.pageId, input.orderId);
  const { patch } = input;
  const title = patch.title !== undefined ? patch.title.trim() : page.title;
  if (!title) throw new ActionError("Bitte einen Seitennamen angeben.", { title: "Name fehlt." });
  const siblings = await db.sitePage.findMany({ where: { orderItemId: page.orderItemId } });
  let path = page.path;
  if (patch.slug !== undefined || patch.parentId !== undefined) {
    const tree = pageTree(siblings.filter((p) => p.acceptanceStatus !== "DROPPED" || p.id === page.id));
    const currentParentId = tree.find((row) => row.page.id === page.id)?.parentId ?? null;
    const parentId = patch.parentId !== undefined ? patch.parentId : currentParentId;
    const parent = parentId ? siblings.find((p) => p.id === parentId && p.acceptanceStatus !== "DROPPED") : null;
    if (parentId && !parent) throw new ActionError("Die übergeordnete Seite wurde nicht gefunden.", { parentId: "Bitte neu wählen." });
    if (parent && (parent.id === page.id || parent.path === page.path || parent.path.startsWith(`${page.path}/`))) throw new ActionError("Eine Seite kann nicht unter sich selbst liegen.", { parentId: "Bitte eine andere Seite wählen." });
    const home = page.path === "/" && patch.slug === undefined && !parent;
    if (!home) {
      const own = slug((patch.slug ?? "").trim() || (patch.slug === undefined ? page.path.split("/").pop() || title : title));
      if (!own) throw new ActionError("Aus dieser Eingabe lässt sich keine Adresse bilden.", { slug: "Bitte Buchstaben oder Ziffern verwenden." });
      path = `${parent && parent.path !== "/" ? parent.path : ""}/${own}`;
    }
    if (path !== page.path && siblings.some((p) => p.id !== page.id && p.path === path && p.acceptanceStatus !== "DROPPED")) throw new ActionError(`Unter der Adresse ${path} gibt es bereits eine Seite.`, { slug: "Diese Adresse ist vergeben." });
  }
  const ownerUserId = patch.ownerUserId !== undefined ? await assertOwner(patch.ownerUserId) : page.ownerUserId;
  const data = {
    title,
    path,
    goal: patch.goal !== undefined ? patch.goal.trim() : page.goal,
    ownerUserId,
    seoTitle: patch.seoTitle !== undefined ? patch.seoTitle.trim() : page.seoTitle,
    seoDescription: patch.seoDescription !== undefined ? patch.seoDescription.trim() : page.seoDescription,
    notes: patch.notes !== undefined ? patch.notes.trim() : page.notes,
  };
  const changed = (Object.keys(data) as (keyof typeof data)[]).filter((key) => data[key] !== page[key]);
  if (changed.length === 0) return page;
  const updated = await db.$transaction(async (tx) => {
    if (path !== page.path && page.path !== "/") {
      // Unterseiten ziehen mit um: gleiche Adresse, neuer Anfang.
      for (const child of siblings.filter((p) => p.id !== page.id && p.path.startsWith(`${page.path}/`))) {
        await tx.sitePage.update({ where: { id: child.id }, data: { path: `${path}${child.path.slice(page.path.length)}` } });
      }
    }
    return tx.sitePage.update({ where: { id: page.id }, data });
  });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "website.page.updated", entityType: "SitePage", entityId: page.id, summary: `Unterseite „${title}“ geändert (${changed.join(", ")})`, before: Object.fromEntries(changed.map((k) => [k, page[k]])), after: Object.fromEntries(changed.map((k) => [k, data[k]])), companyId: page.orderItem.order.companyId, orderId: page.orderItem.orderId });
  return updated;
}

/** Verschiebt eine Seite unter ihren Geschwistern um einen Platz. */
export async function moveSitePage(input: { orderId: string; pageId: string; direction: "up" | "down" }): Promise<{ moved: boolean }> {
  const page = await pageOf(input.pageId, input.orderId);
  const pages = await db.sitePage.findMany({ where: { orderItemId: page.orderItemId, ...ACTIVE_PAGE } });
  const tree = pageTree(pages);
  const row = tree.find((r) => r.page.id === page.id);
  if (!row) return { moved: false };
  const siblings = tree.filter((r) => r.parentId === row.parentId).map((r) => r.page);
  const index = siblings.findIndex((p) => p.id === page.id);
  const target = siblings[input.direction === "up" ? index - 1 : index + 1];
  if (!target) return { moved: false };
  // Die Reihenfolge der Geschwister wird neu durchgezählt – gleiche Werte aus der Anlage stören dann nicht.
  const order = [...siblings];
  order.splice(index, 1);
  order.splice(input.direction === "up" ? index - 1 : index + 1, 0, page);
  const slots = siblings.map((p) => p.sortOrder).sort((a, b) => a - b);
  for (let i = 1; i < slots.length; i++) if (slots[i] <= slots[i - 1]) slots[i] = slots[i - 1] + 1;
  await db.$transaction(order.map((p, i) => db.sitePage.update({ where: { id: p.id }, data: { sortOrder: slots[i] } })));
  return { moved: true };
}

/** Nimmt eine Seite aus dem Inventar. Inhalte und Entwürfe bleiben erhalten, die Seite lässt sich zurückholen. */
export async function archiveSitePage(input: { orderId: string; pageId: string; reason: string }, actor: SiteActor) {
  const page = await pageOf(input.pageId, input.orderId);
  if (page.acceptanceStatus === "DROPPED") return page;
  const reason = input.reason.trim();
  if (!reason) throw new ActionError("Bitte kurz begründen, warum die Seite entfällt.", { reason: "Begründung fehlt." });
  if (page.path !== "/") {
    const children = await db.sitePage.count({ where: { orderItemId: page.orderItemId, ...ACTIVE_PAGE, path: { startsWith: `${page.path}/` } } });
    if (children > 0) throw new ActionError("Unter dieser Seite liegen noch Unterseiten. Bitte verschieben oder archivieren Sie diese zuerst.");
  }
  const updated = await db.sitePage.update({ where: { id: page.id }, data: { acceptanceStatus: "DROPPED", acceptedAt: null } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "website.page.archived", entityType: "SitePage", entityId: page.id, summary: `Unterseite „${page.title}“ archiviert: ${reason}`, before: { acceptanceStatus: page.acceptanceStatus }, after: { acceptanceStatus: "DROPPED", reason }, companyId: page.orderItem.order.companyId, orderId: page.orderItem.orderId });
  await logActivity({ type: "STATUS", title: `Unterseite archiviert: ${page.title}`, body: reason, orderId: page.orderItem.orderId, authorUserId: actor.userId, authorLabel: actor.label, linkUrl: `/auftraege/${page.orderItem.orderId}/website?archiv=1`, linkLabel: "Inventar ansehen" });
  return updated;
}

export async function restoreSitePage(input: { orderId: string; pageId: string }, actor: SiteActor) {
  const page = await pageOf(input.pageId, input.orderId);
  if (page.acceptanceStatus !== "DROPPED") return page;
  const taken = await db.sitePage.findFirst({ where: { orderItemId: page.orderItemId, ...ACTIVE_PAGE, path: page.path }, select: { title: true } });
  if (taken) throw new ActionError(`Die Adresse ${page.path} gehört inzwischen zur Seite „${taken.title}“. Bitte ändern Sie dort die Adresse, bevor Sie diese Seite zurückholen.`);
  const updated = await db.sitePage.update({ where: { id: page.id }, data: { acceptanceStatus: "OPEN" } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "website.page.restored", entityType: "SitePage", entityId: page.id, summary: `Unterseite „${page.title}“ wieder ins Inventar genommen`, companyId: page.orderItem.order.companyId, orderId: page.orderItem.orderId });
  return updated;
}

/** Hält die Abnahme einer umgesetzten Seite fest – wer sie abgenommen hat, steht im Verlauf. */
export async function acceptSitePage(input: { orderId: string; pageId: string; acceptedBy: string; note?: string | null }, actor: SiteActor) {
  const page = await pageOf(input.pageId, input.orderId);
  if (page.acceptanceStatus === "DROPPED") throw new ActionError("Die Seite ist archiviert.");
  if (page.acceptanceStatus === "ACCEPTED") return { page, already: true };
  const by = input.acceptedBy.trim();
  if (!by) throw new ActionError("Bitte angeben, wer die Seite abgenommen hat.", { acceptedBy: "Name fehlt." });
  const updated = await db.sitePage.update({ where: { id: page.id }, data: { acceptanceStatus: "ACCEPTED", acceptedAt: new Date() } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "website.page.accepted", entityType: "SitePage", entityId: page.id, summary: `Unterseite „${page.title}“ abgenommen durch ${by}`, after: { acceptedBy: by, note: input.note ?? null }, companyId: page.orderItem.order.companyId, orderId: page.orderItem.orderId });
  await logActivity({ type: "DECISION", title: `Seite abgenommen: ${page.title}`, body: `Abgenommen durch ${by}.${input.note?.trim() ? ` ${input.note.trim()}` : ""}`, orderId: page.orderItem.orderId, authorUserId: actor.userId, authorLabel: actor.label, linkUrl: `/auftraege/${page.orderItem.orderId}/website/seite/${page.id}`, linkLabel: "Seite öffnen", meta: { acceptedBy: by } });
  return { page: updated, already: false };
}

export async function reopenSitePage(input: { orderId: string; pageId: string; reason: string }, actor: SiteActor) {
  const page = await pageOf(input.pageId, input.orderId);
  if (page.acceptanceStatus !== "ACCEPTED") return page;
  const reason = input.reason.trim();
  if (!reason) throw new ActionError("Bitte kurz begründen, warum die Abnahme zurückgenommen wird.", { reason: "Begründung fehlt." });
  const updated = await db.sitePage.update({ where: { id: page.id }, data: { acceptanceStatus: "OPEN", acceptedAt: null } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "website.page.reopened", entityType: "SitePage", entityId: page.id, summary: `Abnahme der Unterseite „${page.title}“ zurückgenommen: ${reason}`, companyId: page.orderItem.order.companyId, orderId: page.orderItem.orderId });
  await logActivity({ type: "STATUS", title: `Abnahme zurückgenommen: ${page.title}`, body: reason, orderId: page.orderItem.orderId, authorUserId: actor.userId, authorLabel: actor.label, linkUrl: `/auftraege/${page.orderItem.orderId}/website/seite/${page.id}`, linkLabel: "Seite öffnen" });
  return updated;
}

// ── Inhaltsfelder einer Seite ──────────────────────────────────────────────

export interface FieldInput {
  label: string;
  type: "text" | "longtext" | "image";
  example?: string | null;
  required: boolean;
}

/** Fügt einer Seite ein Inhaltsfeld hinzu oder ändert Bezeichnung, Beispiel und Pflicht eines vorhandenen. */
export async function savePageField(input: { orderId: string; pageId: string; fieldKey?: string | null; field: FieldInput }, actor: SiteActor) {
  const page = await pageOf(input.pageId, input.orderId);
  const fields = parseFields(page.contentFields);
  const label = input.field.label.trim();
  if (!label) throw new ActionError("Bitte das Feld benennen.", { label: "Bezeichnung fehlt." });
  const example = input.field.example?.trim() || undefined;
  let key = input.fieldKey ?? null;
  if (key) {
    const existing = fields.find((f) => f.key === key);
    if (!existing) throw new ActionError("Das Feld wurde nicht gefunden.");
    if (existing.type !== input.field.type && (await db.pageContent.count({ where: { sitePageId: page.id, fieldKey: key, OR: [{ value: { not: "" } }, { fileId: { not: null } }] } })) > 0) {
      throw new ActionError("Zu diesem Feld liegt bereits Inhalt vor – die Art lässt sich nicht mehr ändern.", { type: "Nicht änderbar." });
    }
    Object.assign(existing, { label, type: input.field.type, example, required: input.field.required });
  } else {
    const baseKey = slug(label).replace(/-/g, "_") || "feld";
    key = baseKey;
    for (let i = 2; fields.some((f) => f.key === key); i++) key = `${baseKey}_${i}`;
    fields.push({ key, label, type: input.field.type, example, required: input.field.required });
  }
  await db.sitePage.update({ where: { id: page.id }, data: { contentFields: fields as unknown as object } });
  await recomputeContentStatus(page.id);
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "website.field.saved", entityType: "SitePage", entityId: page.id, summary: `Inhaltsfeld „${label}“ der Seite „${page.title}“ gespeichert`, after: { key, ...input.field }, companyId: page.orderItem.order.companyId, orderId: page.orderItem.orderId });
  return { key };
}

/** Entfernt ein Feld – nur solange dazu nichts geliefert wurde. */
export async function removePageField(input: { orderId: string; pageId: string; fieldKey: string }, actor: SiteActor) {
  const page = await pageOf(input.pageId, input.orderId);
  const fields = parseFields(page.contentFields);
  const field = fields.find((f) => f.key === input.fieldKey);
  if (!field) return { removed: false };
  const content = await db.pageContent.findUnique({ where: { sitePageId_fieldKey: { sitePageId: page.id, fieldKey: field.key } } });
  if (content && (content.value.trim() || content.fileId)) throw new ActionError(`Zu „${field.label}“ liegt bereits Inhalt vor. Das Feld bleibt, damit nichts verloren geht.`);
  await db.$transaction([
    db.pageContent.deleteMany({ where: { sitePageId: page.id, fieldKey: field.key } }),
    db.sitePage.update({ where: { id: page.id }, data: { contentFields: fields.filter((f) => f.key !== field.key) as unknown as object } }),
  ]);
  await recomputeContentStatus(page.id);
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "website.field.removed", entityType: "SitePage", entityId: page.id, summary: `Inhaltsfeld „${field.label}“ der Seite „${page.title}“ entfernt`, companyId: page.orderItem.order.companyId, orderId: page.orderItem.orderId });
  return { removed: true };
}

// ── Inhalte ────────────────────────────────────────────────────────────────

const filled = (content: { value: string; fileId: string | null } | undefined | null) => !!content && (content.value.trim() !== "" || !!content.fileId);

/** Stand der Inhalte einer Seite aus ihren Feldern. */
export function contentStatusOf(fields: ContentFieldDef[], contents: { fieldKey: string; value: string; fileId: string | null; status: string }[]): "REQUESTED" | "PARTIAL" | "DELIVERED" | "REVISION" | "COMPLETE" {
  const byKey = new Map(contents.map((c) => [c.fieldKey, c]));
  const known = fields.map((f) => ({ field: f, content: byKey.get(f.key) }));
  const present = known.filter((k) => filled(k.content));
  if (known.some((k) => k.content?.status === "REVISE")) return "REVISION";
  const required = known.filter((k) => k.field.required);
  const requiredDone = (ok: (status: string) => boolean) => required.every((k) => filled(k.content) && ok(k.content!.status));
  const pending = present.some((k) => k.content!.status === "SUBMITTED");
  if (fields.length > 0 && requiredDone((s) => s === "ACCEPTED") && !pending && (required.length > 0 || present.some((k) => k.content!.status === "ACCEPTED"))) return "COMPLETE";
  if (pending && requiredDone((s) => s === "ACCEPTED" || s === "SUBMITTED")) return "DELIVERED";
  if (present.length > 0) return "PARTIAL";
  return "REQUESTED";
}

async function recomputeContentStatus(pageId: string, client: Db = db): Promise<string> {
  const page = await client.sitePage.findUnique({ where: { id: pageId }, include: { contents: true } });
  if (!page) return "REQUESTED";
  const status = contentStatusOf(parseFields(page.contentFields), page.contents);
  if (status !== page.contentStatus) await client.sitePage.update({ where: { id: pageId }, data: { contentStatus: status } });
  return status;
}

/**
 * Speichert den Inhalt eines Feldes. Vom Kunden ist es ein Zwischenstand, bis er die Seite
 * sendet; trägt die Agentur selbst etwas ein, gilt es als angenommen.
 */
export async function saveContent(input: { orderId: string; pageId: string; fieldKey: string; value?: string | null; fileId?: string | null }, actor: SiteActor) {
  const page = await pageOf(input.pageId, input.orderId);
  if (page.acceptanceStatus === "DROPPED") throw new ActionError("Die Seite ist archiviert.");
  const field = parseFields(page.contentFields).find((f) => f.key === input.fieldKey);
  if (!field) throw new ActionError("Dieses Feld gibt es auf der Seite nicht mehr. Bitte laden Sie die Seite neu.");
  const byCustomer = !!actor.contactId;
  const current = await db.pageContent.findUnique({ where: { sitePageId_fieldKey: { sitePageId: page.id, fieldKey: field.key } } });
  if (byCustomer && current?.status === "ACCEPTED") throw new ActionError(`„${field.label}“ ist bereits angenommen. Wenn sich daran etwas ändern soll, schreiben Sie uns bitte kurz.`);
  let value = current?.value ?? "";
  let fileId = current?.fileId ?? null;
  if (field.type === "image") {
    if (input.fileId !== undefined) {
      if (input.fileId) {
        const file = await db.fileAsset.findFirst({
          where: { id: input.fileId, deletedAt: null, orderId: page.orderItem.orderId, ...(byCustomer ? { uploadedByContactId: actor.contactId } : {}) },
          select: { id: true, mimeType: true },
        });
        if (!file) throw new ActionError("Die hochgeladene Datei wurde nicht gefunden. Bitte laden Sie sie erneut hoch.");
        if (!file.mimeType.startsWith("image/")) throw new ActionError("Hier wird ein Bild erwartet (JPG, PNG, WebP oder SVG).");
        // Was der Kunde für die Seite liefert, sehen auch die anderen Kontakte des Auftrags.
        if (byCustomer) await db.fileAsset.updateMany({ where: { id: file.id, visibility: "INTERNAL" }, data: { visibility: "CLIENT", publishedAt: new Date(), category: "CONTENT" } });
      }
      fileId = input.fileId || null;
    }
    if (input.value !== undefined) value = (input.value ?? "").trim().slice(0, 300);
  } else if (input.value !== undefined) {
    value = (input.value ?? "").replace(/\r\n/g, "\n").trimEnd();
    const max = field.type === "text" ? 300 : 12000;
    if (value.length > max) throw new ActionError(`„${field.label}“ ist zu lang (höchstens ${max} Zeichen).`);
  }
  if (current && current.value === value && current.fileId === fileId && (byCustomer || current.status === "ACCEPTED")) return { content: current, status: page.contentStatus };
  const status = byCustomer ? "DRAFT" : "ACCEPTED";
  const content = await db.pageContent.upsert({
    where: { sitePageId_fieldKey: { sitePageId: page.id, fieldKey: field.key } },
    create: { sitePageId: page.id, fieldKey: field.key, value, fileId, status, updatedBy: actor.label },
    // Die Rückmeldung bleibt beim Feld stehen, bis die neue Fassung gesendet und geprüft ist.
    update: { value, fileId, status, updatedBy: actor.label, ...(byCustomer ? {} : { feedback: null }) },
  });
  const pageStatus = await recomputeContentStatus(page.id);
  if (!byCustomer) {
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "website.content.entered", entityType: "SitePage", entityId: page.id, summary: `Inhalt „${field.label}“ der Seite „${page.title}“ von der Agentur eingetragen`, companyId: page.orderItem.order.companyId, orderId: page.orderItem.orderId });
  }
  return { content, status: pageStatus };
}

/** Sendet die Zwischenstände einer Seite an die Agentur. Wiederholtes Senden ohne neue Eingaben ändert nichts. */
export async function submitPageContent(input: { orderId: string; pageId: string }, actor: SiteActor): Promise<{ submitted: number; missing: string[]; status: string }> {
  const page = await pageOf(input.pageId, input.orderId);
  if (page.acceptanceStatus === "DROPPED") throw new ActionError("Die Seite ist archiviert.");
  const fields = parseFields(page.contentFields);
  const contents = await db.pageContent.findMany({ where: { sitePageId: page.id } });
  const byKey = new Map(contents.map((c) => [c.fieldKey, c]));
  const drafts = contents.filter((c) => c.status === "DRAFT" && filled(c) && fields.some((f) => f.key === c.fieldKey));
  const missing = fields.filter((f) => f.required && !filled(byKey.get(f.key))).map((f) => f.label);
  if (drafts.length === 0) {
    if (contents.every((c) => !filled(c))) throw new ActionError("Auf dieser Seite ist noch nichts eingetragen.");
    return { submitted: 0, missing, status: page.contentStatus };
  }
  await db.pageContent.updateMany({ where: { id: { in: drafts.map((d) => d.id) }, status: "DRAFT" }, data: { status: "SUBMITTED" } });
  const status = await recomputeContentStatus(page.id);
  const labels = drafts.map((d) => fields.find((f) => f.key === d.fieldKey)?.label ?? d.fieldKey);
  await logActivity({
    type: "FILE",
    title: `Inhalte geliefert: ${page.title}`,
    body: `${labels.join(", ")}${missing.length ? ` · noch offen: ${missing.join(", ")}` : ""}`,
    orderId: page.orderItem.orderId,
    authorUserId: actor.contactId ? null : actor.userId,
    authorContactId: actor.contactId ?? null,
    authorLabel: actor.label,
    clientVisible: !!actor.contactId,
    linkUrl: `/auftraege/${page.orderItem.orderId}/website/seite/${page.id}`,
    linkLabel: "Inhalte prüfen",
  });
  if (actor.contactId) {
    const team = await orderTeamIds(page.orderItem.orderId);
    await notifyMany([page.ownerUserId, ...team], { type: "REPLY", title: `Inhalte geliefert: ${page.title}`, body: `${actor.label} · ${page.orderItem.order.number} ${page.orderItem.order.title}`, link: `/auftraege/${page.orderItem.orderId}/website/seite/${page.id}`, groupKey: `website-inhalte:${page.orderItem.orderId}`, groupTitle: "{n} Lieferungen von Seiteninhalten" });
  }
  return { submitted: drafts.length, missing, status };
}

/** Rückmeldung der Agentur zu einem gelieferten Feld: annehmen oder mit Hinweis zurückgeben. */
export async function reviewContent(input: { orderId: string; pageId: string; fieldKey: string; decision: "ACCEPTED" | "REVISE"; feedback?: string | null }, actor: SiteActor) {
  const page = await pageOf(input.pageId, input.orderId);
  const field = parseFields(page.contentFields).find((f) => f.key === input.fieldKey);
  if (!field) throw new ActionError("Dieses Feld gibt es auf der Seite nicht mehr.");
  const content = await db.pageContent.findUnique({ where: { sitePageId_fieldKey: { sitePageId: page.id, fieldKey: field.key } } });
  if (!content || !filled(content)) throw new ActionError(`Zu „${field.label}“ liegt noch nichts vor.`);
  if (content.status === "DRAFT") throw new ActionError(`„${field.label}“ ist ein Zwischenstand – der Kunde hat ihn noch nicht gesendet.`);
  const feedback = input.feedback?.trim() || null;
  if (input.decision === "REVISE" && !feedback) throw new ActionError("Bitte schreiben Sie dem Kunden, was er ändern soll.", { feedback: "Hinweis fehlt." });
  if (content.status === input.decision && (content.feedback ?? null) === (input.decision === "REVISE" ? feedback : null)) return { changed: false, status: page.contentStatus, mailed: 0 };
  await db.pageContent.update({ where: { id: content.id }, data: { status: input.decision, feedback: input.decision === "REVISE" ? feedback : null } });
  const status = await recomputeContentStatus(page.id);
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: input.decision === "ACCEPTED" ? "website.content.accepted" : "website.content.revise", entityType: "SitePage", entityId: page.id, summary: `${input.decision === "ACCEPTED" ? "Inhalt angenommen" : "Überarbeitung erbeten"}: „${field.label}“ der Seite „${page.title}“`, after: { fieldKey: field.key, feedback }, companyId: page.orderItem.order.companyId, orderId: page.orderItem.orderId });
  let mailed = 0;
  if (input.decision === "REVISE") {
    const portalUrl = `/portal/auftraege/${page.orderItem.orderId}/inhalte#seite-${page.id}`;
    await logActivity({ type: "NOTE", title: `Bitte überarbeiten: ${field.label} (${page.title})`, body: feedback ?? "", orderId: page.orderItem.orderId, authorUserId: actor.userId, authorLabel: actor.label, clientVisible: true, linkUrl: portalUrl, linkLabel: "Inhalte öffnen" });
    // Eine Nachricht je Seite und Tag – nicht für jedes einzelne Feld.
    const contacts = await db.orderContact.findMany({ where: { orderId: page.orderItem.orderId, portalAccess: true, canProvideMaterial: true, contact: { archivedAt: null, email: { not: null } } }, select: { contact: { select: { firstName: true, lastName: true, email: true } } } });
    for (const { contact } of contacts) {
      if (!contact.email) continue;
      const mail = await queueMail({
        to: contact.email,
        toName: `${contact.firstName} ${contact.lastName}`,
        subject: `Bitte überarbeiten: Inhalte für „${page.title}“`,
        body: `Guten Tag ${contact.firstName} ${contact.lastName},\n\nzu den Inhalten der Seite „${page.title}“ haben wir eine Rückmeldung. Sie steht direkt am jeweiligen Feld:\n\n${APP_URL()}${portalUrl}\n\nVielen Dank.`,
        dedupeKey: `website.revise:${page.id}:${contact.email}:${isoDay(today())}`,
        relatedType: "SitePage",
        relatedId: page.id,
        companyId: page.orderItem.order.companyId,
        orderId: page.orderItem.orderId,
        createdById: actor.userId,
      });
      if (mail) mailed++;
    }
  }
  return { changed: true, status, mailed };
}

// ── Launch-Prüfliste ───────────────────────────────────────────────────────

export const LAUNCH_LIST = "launch";
const RELEASE_LIST = "launch-release";

/**
 * Punkte, die vor jedem Launch geprüft sein müssen. Fehlen sie in der Prüfliste eines Auftrags
 * (ältere Vorlage), lassen sie sich mit einem Klick ergänzen. `covers` nennt Schlüssel der
 * Vorlage, die denselben Punkt bereits abdecken.
 */
export const STANDARD_LAUNCH_POINTS: { key: string; title: string; covers: string[] }[] = [
  { key: "forms", title: "Formulare senden an die richtige Adresse", covers: ["forms"] },
  { key: "mobile", title: "Darstellung auf Smartphone und Tablet geprüft", covers: ["mobile"] },
  { key: "links", title: "Interne und externe Links geprüft", covers: ["links"] },
  { key: "redirects", title: "Weiterleitungen der alten Adressen eingerichtet", covers: ["redirects"] },
  { key: "tracking", title: "Tracking und Einwilligung funktionieren", covers: ["tracking", "consent"] },
  { key: "backup", title: "Sicherung vor dem Umschalten angelegt", covers: ["backup"] },
  { key: "domain", title: "Domainumschaltung vorbereitet (DNS, Zeitfenster, Ansprechperson)", covers: ["domain"] },
  { key: "customer_approval", title: "Kundenfreigabe für den Launch liegt vor", covers: ["customer_approval"] },
];

export interface LaunchReadiness {
  total: number;
  passed: number;
  notApplicable: number;
  failed: number;
  open: number;
  /** Titel der Punkte, die einer Freigabe entgegenstehen. */
  missing: string[];
  ready: boolean;
  /** Standardpunkte, die in dieser Prüfliste fehlen. */
  missingStandard: { key: string; title: string }[];
  release: { at: Date; by: string | null } | null;
}

export async function launchReadiness(orderItemId: string, client: Db = db): Promise<LaunchReadiness> {
  const items = await client.checklistItem.findMany({ where: { orderItemId, listKey: { in: [LAUNCH_LIST, RELEASE_LIST] } }, orderBy: { sortOrder: "asc" } });
  const points = items.filter((i) => i.listKey === LAUNCH_LIST);
  const release = items.find((i) => i.listKey === RELEASE_LIST && i.result === "PASSED");
  const count = (result: string) => points.filter((p) => p.result === result).length;
  const blocking = points.filter((p) => p.result === "OPEN" || p.result === "FAILED");
  const keys = new Set(points.map((p) => p.key));
  return {
    total: points.length,
    passed: count("PASSED"),
    notApplicable: count("NOT_APPLICABLE"),
    failed: count("FAILED"),
    open: count("OPEN"),
    missing: blocking.map((p) => p.title),
    ready: points.length > 0 && blocking.length === 0,
    missingStandard: STANDARD_LAUNCH_POINTS.filter((s) => !s.covers.some((k) => keys.has(k))).map((s) => ({ key: s.key, title: s.title })),
    release: release?.checkedAt ? { at: release.checkedAt, by: release.checkedByLabel } : null,
  };
}

async function checkItemOf(itemId: string, orderId: string) {
  const item = await db.checklistItem.findFirst({ where: { id: itemId, listKey: LAUNCH_LIST, orderItem: { orderId } }, include: { orderItem: { select: { id: true, orderId: true, order: { select: { companyId: true } } } } } });
  if (!item) throw new ActionError("Der Prüfpunkt wurde nicht gefunden.");
  return item;
}

/** Ergänzt die Standardpunkte, die in der Prüfliste dieses Auftrags fehlen. Wiederholung legt nichts doppelt an. */
export async function addStandardLaunchPoints(orderItemId: string, actor: SiteActor): Promise<{ added: number }> {
  const item = await websiteItem(orderItemId);
  const readiness = await launchReadiness(item.id);
  if (readiness.missingStandard.length === 0) return { added: 0 };
  const last = await db.checklistItem.findFirst({ where: { orderItemId: item.id, listKey: LAUNCH_LIST }, orderBy: { sortOrder: "desc" }, select: { sortOrder: true } });
  let sort = (last?.sortOrder ?? -1) + 1;
  const result = await db.checklistItem.createMany({ data: readiness.missingStandard.map((s) => ({ orderItemId: item.id, listKey: LAUNCH_LIST, key: s.key, title: s.title, sortOrder: sort++ })), skipDuplicates: true });
  if (result.count > 0) {
    await revokeRelease(item.id, item.orderId, actor, "Die Prüfliste wurde um Punkte ergänzt");
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "website.checklist.extended", entityType: "OrderItem", entityId: item.id, summary: `Launch-Prüfliste um ${result.count} Standardpunkte ergänzt`, after: { keys: readiness.missingStandard.map((s) => s.key) }, companyId: item.order.companyId, orderId: item.orderId });
  }
  return { added: result.count };
}

/** Eigener Prüfpunkt für diesen Auftrag. */
export async function addChecklistItem(input: { orderItemId: string; title: string }, actor: SiteActor) {
  const item = await websiteItem(input.orderItemId);
  const title = input.title.trim();
  if (!title) throw new ActionError("Bitte den Prüfpunkt benennen.", { title: "Bezeichnung fehlt." });
  const existing = await db.checklistItem.findMany({ where: { orderItemId: item.id, listKey: LAUNCH_LIST }, select: { key: true, title: true, sortOrder: true } });
  if (existing.some((e) => e.title.toLowerCase() === title.toLowerCase())) throw new ActionError("Diesen Punkt gibt es bereits.", { title: "Schon vorhanden." });
  const baseKey = `x-${slug(title) || "punkt"}`;
  let key = baseKey;
  for (let i = 2; existing.some((e) => e.key === key); i++) key = `${baseKey}-${i}`;
  const created = await db.checklistItem.create({ data: { orderItemId: item.id, listKey: LAUNCH_LIST, key, title, sortOrder: Math.max(-1, ...existing.map((e) => e.sortOrder)) + 1 } });
  await revokeRelease(item.id, item.orderId, actor, `Neuer Prüfpunkt „${title}“`);
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "website.checklist.added", entityType: "ChecklistItem", entityId: created.id, summary: `Prüfpunkt „${title}“ ergänzt`, companyId: item.order.companyId, orderId: item.orderId });
  return created;
}

/** Entfernt einen selbst ergänzten, noch ungeprüften Punkt. Punkte aus der Vorlage bleiben. */
export async function removeChecklistItem(input: { orderId: string; itemId: string }, actor: SiteActor) {
  const item = await checkItemOf(input.itemId, input.orderId);
  if (!item.key.startsWith("x-")) throw new ActionError("Punkte aus der Vorlage lassen sich nicht entfernen. Trifft einer nicht zu, markieren Sie ihn mit Begründung als „entfällt“.");
  if (item.result !== "OPEN") throw new ActionError("Der Punkt ist bereits geprüft und bleibt in der Liste.");
  await db.checklistItem.delete({ where: { id: item.id } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "website.checklist.removed", entityType: "ChecklistItem", entityId: item.id, summary: `Prüfpunkt „${item.title}“ entfernt`, companyId: item.orderItem.order.companyId, orderId: item.orderItem.orderId });
}

async function revokeRelease(orderItemId: string, orderId: string, actor: SiteActor, reason: string): Promise<boolean> {
  const removed = await db.checklistItem.deleteMany({ where: { orderItemId, listKey: RELEASE_LIST } });
  if (removed.count === 0) return false;
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "website.launch.release_revoked", entityType: "OrderItem", entityId: orderItemId, summary: `Launch-Freigabe aufgehoben: ${reason}`, orderId });
  await logActivity({ type: "STATUS", title: "Launch-Freigabe aufgehoben", body: `${reason}.`, orderId, authorUserId: actor.userId, authorLabel: actor.label, linkUrl: `/auftraege/${orderId}/website/launch`, linkLabel: "Prüfliste öffnen" });
  return true;
}

/**
 * Hält das Ergebnis eines Prüfpunkts fest – mit Person und Zeitpunkt. „Nicht bestanden“ und
 * „Entfällt“ brauchen eine Begründung. Fällt ein Punkt nach der Freigabe wieder auf offen oder
 * nicht bestanden, ist die Launch-Freigabe aufgehoben.
 */
export async function setChecklistResult(input: { orderId: string; itemId: string; result: "OPEN" | "PASSED" | "FAILED" | "NOT_APPLICABLE"; note?: string | null; responsibleId?: string | null }, actor: SiteActor) {
  const item = await checkItemOf(input.itemId, input.orderId);
  const note = input.note === undefined ? item.note : (input.note ?? "").trim();
  if ((input.result === "FAILED" || input.result === "NOT_APPLICABLE") && !note) throw new ActionError(input.result === "FAILED" ? "Bitte notieren, was nicht in Ordnung ist." : "Bitte begründen, warum der Punkt entfällt.", { note: "Begründung fehlt." });
  const responsibleId = input.responsibleId === undefined ? item.responsibleId : await assertOwner(input.responsibleId);
  if (item.result === input.result && item.note === note && item.responsibleId === responsibleId) return { item, revoked: false };
  const resultChanged = item.result !== input.result;
  const checked = input.result === "OPEN" ? { checkedAt: null, checkedById: null, checkedByLabel: null } : resultChanged ? { checkedAt: new Date(), checkedById: actor.userId, checkedByLabel: actor.label } : {};
  const updated = await db.checklistItem.update({ where: { id: item.id }, data: { result: input.result, note, responsibleId, ...checked } });
  if (resultChanged) await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "website.checklist.checked", entityType: "ChecklistItem", entityId: item.id, summary: `Prüfpunkt „${item.title}“: ${input.result}`, before: { result: item.result }, after: { result: input.result, note }, companyId: item.orderItem.order.companyId, orderId: item.orderItem.orderId });
  const revoked = resultChanged && (input.result === "OPEN" || input.result === "FAILED") ? await revokeRelease(item.orderItemId, item.orderItem.orderId, actor, `Punkt „${item.title}“ ist ${input.result === "OPEN" ? "wieder offen" : "nicht bestanden"}`) : false;
  return { item: updated, revoked };
}

/**
 * Gibt den Launch frei – nur, wenn jeder Punkt bestanden ist oder begründet entfällt. Die
 * Freigabe ist je Leistung eindeutig; ein zweiter Aufruf ändert nichts.
 */
export async function releaseLaunch(orderItemId: string, actor: SiteActor): Promise<{ already: boolean; at: Date }> {
  const item = await websiteItem(orderItemId);
  const readiness = await launchReadiness(item.id);
  if (readiness.release) return { already: true, at: readiness.release.at };
  if (readiness.total === 0) throw new ActionError("Für diese Leistung gibt es keine Prüfliste. Ergänzen Sie zuerst die Prüfpunkte.");
  if (!readiness.ready) {
    const shown = readiness.missing.slice(0, 5).join("; ");
    throw new ActionError(`Der Launch kann noch nicht freigegeben werden. ${readiness.missing.length === 1 ? "Ein Punkt ist" : `${readiness.missing.length} Punkte sind`} nicht bestanden: ${shown}${readiness.missing.length > 5 ? " …" : ""}.`);
  }
  const at = new Date();
  const created = await db.checklistItem.createMany({ data: [{ orderItemId: item.id, listKey: RELEASE_LIST, key: "release", title: "Launch freigegeben", result: "PASSED", checkedAt: at, checkedById: actor.userId, checkedByLabel: actor.label }], skipDuplicates: true });
  if (created.count === 0) {
    const existing = await launchReadiness(item.id);
    return { already: true, at: existing.release?.at ?? at };
  }
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "website.launch.released", entityType: "OrderItem", entityId: item.id, summary: `Launch freigegeben (${readiness.passed} Punkte bestanden${readiness.notApplicable ? `, ${readiness.notApplicable} entfallen` : ""})`, after: { passed: readiness.passed, notApplicable: readiness.notApplicable }, companyId: item.order.companyId, orderId: item.orderId });
  await logActivity({ type: "DECISION", title: "Launch freigegeben", body: `Alle Punkte der Prüfliste sind bestanden${readiness.notApplicable ? ` (${readiness.notApplicable} entfallen begründet)` : ""}.`, orderId: item.orderId, authorUserId: actor.userId, authorLabel: actor.label, linkUrl: `/auftraege/${item.orderId}/website/launch`, linkLabel: "Prüfliste öffnen" });
  await notifyMany(await orderTeamIds(item.orderId), { type: "DECISION", title: `Launch freigegeben: ${item.order.number} ${item.order.title}`, body: `Durch ${actor.label}.`, link: `/auftraege/${item.orderId}/website/launch` });
  return { already: false, at };
}

// ── Portal ─────────────────────────────────────────────────────────────────

const MISSING = "Diese Seite ist nicht vorhanden oder für Sie nicht freigeschaltet.";

async function portalPage(viewer: PortalViewer, orderId: string, pageId: string) {
  const link = await db.orderContact.findFirst({ where: { contactId: viewer.contactId, portalAccess: true, order: { id: orderId, ...portalOrderScope(viewer) } }, select: { canProvideMaterial: true } });
  if (!link) throw new ActionError(MISSING);
  if (!link.canProvideMaterial) throw new ActionError("Inhalte liefern können für diesen Auftrag andere Kontakte Ihres Unternehmens.");
  return pageOf(pageId, orderId);
}

const portalActorOf = (viewer: PortalViewer): SiteActor => ({ userId: null, contactId: viewer.contactId, label: viewer.name });

/** Zwischenstand eines Feldes aus dem Kundenportal. */
export async function portalSaveContent(viewer: PortalViewer, input: { orderId: string; pageId: string; fieldKey: string; value?: string | null; fileId?: string | null }) {
  await portalPage(viewer, input.orderId, input.pageId);
  return saveContent(input, portalActorOf(viewer));
}

/** Der Kunde sendet die Inhalte einer Unterseite. */
export async function portalSubmitContent(viewer: PortalViewer, input: { orderId: string; pageId: string }) {
  await portalPage(viewer, input.orderId, input.pageId);
  return submitPageContent(input, portalActorOf(viewer));
}

/** Unterseiten eines Auftrags, wie der Kunde sie zum Liefern sieht – `null`, wenn er den Auftrag nicht sehen darf. */
export async function portalContentPages(viewer: PortalViewer, orderId: string) {
  const link = await db.orderContact.findFirst({ where: { contactId: viewer.contactId, portalAccess: true, order: { id: orderId, ...portalOrderScope(viewer) } }, select: { canProvideMaterial: true } });
  if (!link) return null;
  const pages = await db.sitePage.findMany({
    where: { orderItem: { orderId, domain: "WEBSITE", status: { not: "CANCELLED" }, order: portalOrderScope(viewer) }, ...ACTIVE_PAGE },
    orderBy: { sortOrder: "asc" },
    select: { id: true, title: true, path: true, goal: true, sortOrder: true, contentStatus: true, contentFields: true, contents: { select: { fieldKey: true, value: true, fileId: true, status: true, feedback: true, updatedAt: true, updatedBy: true } } },
  });
  return { canProvide: link.canProvideMaterial, pages: pageTree(pages).map((row) => ({ ...row.page, depth: row.depth, fields: parseFields(row.page.contentFields) })) };
}

/** Offene Punkte für den Kunden: Pflichtfelder ohne Inhalt, ungesendete Zwischenstände, erbetene Überarbeitungen. */
export function openContentPoints(page: { contentFields: unknown; contents: { fieldKey: string; value: string; fileId: string | null; status: string }[] }): { missing: number; drafts: number; revise: number } {
  const fields = parseFields(page.contentFields);
  const byKey = new Map(page.contents.map((c) => [c.fieldKey, c]));
  let missing = 0;
  let drafts = 0;
  let revise = 0;
  for (const field of fields) {
    const content = byKey.get(field.key);
    if (content?.status === "REVISE") revise++;
    else if (content?.status === "DRAFT" && filled(content)) drafts++;
    else if (field.required && !filled(content)) missing++;
  }
  return { missing, drafts, revise };
}

// ── Meilensteine der Website ───────────────────────────────────────────────

/**
 * Die sieben Abschnitte einer Website-Erstellung. `keys` nennt die Kennungen, unter denen ein
 * Meilenstein der Leistung zu diesem Abschnitt gehört (Vorlagen verwenden teils ältere Kennungen).
 */
export const WEBSITE_STAGES = [
  { key: "structure", title: "Struktur", keys: ["structure", "sitemap"] },
  { key: "design", title: "Design", keys: ["design"] },
  { key: "build", title: "Umsetzung", keys: ["build"] },
  { key: "content_review", title: "Inhaltsprüfung", keys: ["content_review", "content"] },
  { key: "acceptance", title: "Abnahme", keys: ["acceptance"] },
  { key: "launch", title: "Launch", keys: ["launch"] },
  { key: "handover", title: "Übergabe", keys: ["handover"] },
] as const;

export type WebsiteStageKey = (typeof WEBSITE_STAGES)[number]["key"];

export interface WebsiteStage {
  key: WebsiteStageKey;
  title: string;
  milestone: { id: string; title: string; plannedDate: Date | null; baselineDate: Date | null; doneAt: Date | null } | null;
  done: boolean;
  /** Was die Daten über den Abschnitt sagen, z. B. „4 von 6 Seiten freigegeben“ – `null`, wenn es dazu nichts Messbares gibt. */
  signal: string | null;
}

/** Stand der sieben Abschnitte: der Meilenstein (Termin, erreicht) und was die Daten dazu sagen. */
export async function websiteStages(orderItemId: string, client: Db = db): Promise<WebsiteStage[]> {
  const [milestones, pages, readiness] = await Promise.all([
    client.milestone.findMany({ where: { orderItemId, status: { not: "CANCELLED" }, key: { not: null } }, orderBy: { sortOrder: "asc" } }),
    client.sitePage.findMany({ where: { orderItemId, ...ACTIVE_PAGE }, select: { designStatus: true, contentStatus: true, acceptanceStatus: true } }),
    launchReadiness(orderItemId, client),
  ]);
  const n = pages.length;
  const of = (count: number, word: string) => (n === 0 ? null : `${count} von ${n} ${n === 1 ? "Seite" : "Seiten"} ${word}`);
  const signals: Record<WebsiteStageKey, string | null> = {
    structure: n === 0 ? "Noch keine Seite im Inventar" : `${n} ${n === 1 ? "Seite" : "Seiten"} im Inventar`,
    design: of(pages.filter((p) => p.designStatus === "APPROVED").length, "freigegeben"),
    build: null,
    content_review: of(pages.filter((p) => p.contentStatus === "COMPLETE").length, "mit vollständigem Inhalt"),
    acceptance: of(pages.filter((p) => p.acceptanceStatus === "ACCEPTED").length, "abgenommen"),
    launch: readiness.release ? "Launch freigegeben" : readiness.total === 0 ? "Keine Prüfliste" : `${readiness.passed + readiness.notApplicable} von ${readiness.total} Prüfpunkten erledigt`,
    handover: null,
  };
  return WEBSITE_STAGES.map((stage) => {
    const m = milestones.find((x) => (stage.keys as readonly string[]).includes(x.key ?? "")) ?? null;
    return { key: stage.key, title: stage.title, milestone: m ? { id: m.id, title: m.title, plannedDate: m.plannedDate, baselineDate: m.baselineDate, doneAt: m.doneAt } : null, done: m?.status === "DONE", signal: signals[stage.key] };
  });
}

async function stageMilestone(orderItemId: string, stageKey: string, actor: SiteActor) {
  const stage = WEBSITE_STAGES.find((s) => s.key === stageKey);
  if (!stage) throw new ActionError("Diesen Abschnitt gibt es nicht.");
  const item = await websiteItem(orderItemId);
  const milestone = await db.$transaction(async (tx) => {
    // Zeilensperre auf der Leistung: Zwei gleichzeitige Aufrufe legen den Meilenstein nur einmal an.
    await tx.$queryRaw`SELECT id FROM "OrderItem" WHERE id = ${item.id} FOR UPDATE`;
    const existing = await tx.milestone.findFirst({ where: { orderItemId: item.id, key: { in: [...stage.keys] }, status: { not: "CANCELLED" } }, orderBy: { sortOrder: "asc" } });
    if (existing) return existing;
    const last = await tx.milestone.findFirst({ where: { orderId: item.orderId }, orderBy: { sortOrder: "desc" }, select: { sortOrder: true } });
    const created = await tx.milestone.create({ data: { orderId: item.orderId, orderItemId: item.id, key: stage.key, title: stage.title, sortOrder: (last?.sortOrder ?? -1) + 1 } });
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "website.stage.created", entityType: "Milestone", entityId: created.id, summary: `Meilenstein „${stage.title}“ für die Website angelegt`, companyId: item.order.companyId, orderId: item.orderId }, tx);
    return created;
  });
  return { stage, item, milestone };
}

/** Setzt oder ändert den Termin eines Abschnitts. Fehlt der Meilenstein, entsteht er – genau einmal. */
export async function planWebsiteStage(input: { orderItemId: string; stage: string; plannedDate: Date | null }, actor: SiteActor) {
  const { stage, item, milestone } = await stageMilestone(input.orderItemId, input.stage, actor);
  if (milestone.status === "DONE") throw new ActionError(`„${stage.title}“ ist bereits erreicht. Der Termin lässt sich nicht mehr ändern.`);
  if (isoDay(milestone.plannedDate) === isoDay(input.plannedDate)) return { milestone, changed: false };
  const updated = await db.milestone.update({ where: { id: milestone.id }, data: { plannedDate: input.plannedDate, ...(milestone.baselineDate || !input.plannedDate ? {} : { baselineDate: input.plannedDate }) } });
  await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "website.stage.planned", entityType: "Milestone", entityId: milestone.id, summary: `Termin für „${stage.title}“: ${input.plannedDate ? isoDay(input.plannedDate) : "offen"}`, before: { plannedDate: milestone.plannedDate }, after: { plannedDate: input.plannedDate }, companyId: item.order.companyId, orderId: item.orderId });
  return { milestone: updated, changed: true };
}

/**
 * Vermerkt einen Abschnitt als erreicht oder öffnet ihn wieder. Der Launch gilt erst als erreicht,
 * wenn er über die Prüfliste freigegeben ist. Abrechnung und Verlauf übernimmt die allgemeine
 * Meilensteinfunktion – derselbe Weg wie im Reiter „Aufgaben“.
 */
export async function setWebsiteStageDone(input: { orderItemId: string; stage: string; done: boolean }, actor: SiteActor): Promise<{ changed: boolean }> {
  const { stage, milestone } = await stageMilestone(input.orderItemId, input.stage, actor);
  const { completeMilestone, reopenMilestone } = await import("@/server/tasks");
  if (!input.done) {
    if (milestone.status !== "DONE") return { changed: false };
    await reopenMilestone(milestone.id, actor);
    return { changed: true };
  }
  if (milestone.status === "DONE") return { changed: false };
  if (stage.key === "launch" && !(await launchReadiness(input.orderItemId)).release) throw new ActionError("Der Launch ist noch nicht freigegeben. Geben Sie ihn zuerst über die Prüfliste frei.");
  const result = await completeMilestone({ milestoneId: milestone.id }, actor);
  return { changed: result.changed };
}
