import "server-only";
import { createHash } from "node:crypto";
import { addDays, day, isoDay, startOfWeek, today as currentDay } from "@/lib/dates";
import { db } from "@/lib/db";
import { ActionError } from "@/lib/errors";
import { audit } from "@/lib/audit";
import { createChangeRequest } from "@/server/changes";
import { createTask } from "@/server/tasks";

// Aus Gesprächsnotizen werden Vorschläge – nach festen Regeln, ohne Anbieter: Sätze mit
// Handlungsverb oder Frist werden zu Aufgabenvorschlägen, Sätze mit „zusätzlich“, „extra“ oder
// „nicht im Angebot“ zu Vorschlägen für einen Nachtrag. Ein Vorschlag ist nur Text; angelegt
// wird erst, wenn ein Mensch ihn einzeln übernimmt.

export interface NoteSuggestion {
  id: string;
  kind: "TASK" | "CHANGE";
  /** Vorschlag für den Titel – der Satz aus der Notiz, gekürzt um Aufzählungszeichen. */
  title: string;
  /** Der Satz, wie er in den Notizen steht. */
  origin: string;
  /** Erkannte Frist als ISO-Tag. */
  dueDate: string | null;
  /** Warum dieser Satz vorgeschlagen wird. */
  reason: string;
  /** Der Satz beschreibt etwas, das der Kunde liefert oder klärt. */
  customerSide: boolean;
}

const EXTRA = /\b(zusätzlich\w*|extra|zusatz\w*|mehraufwand|nicht (im|teil des|teil vom) (angebot|umfang|auftrag)\w*|außerhalb des (angebots|umfangs|auftrags)|über den umfang hinaus|darüber hinaus|obendrauf|nachtrag\w*|kostet (das )?extra|weitere[rsn]? (unter)?seiten?|neue (unter)?seite)\b/i;
const VERBS = [
  "schick", "send", "liefer", "prüf", "klär", "erstell", "anpass", "änder", "einricht", "richt", "nachreich", "einreich", "vorbereit", "abstimm", "einbau", "bau", "korrigier", "hochlad", "lad", "anleg", "leg", "meld", "nachfass", "fass", "anruf", "ruf", "zeig",
  "überarbeit", "ergänz", "austausch", "tausch", "test", "plan", "buch", "schreib", "formulier", "übergeb", "einhol", "hol", "bestell", "aktualisier", "umsetz", "setz", "fertigstell", "stell", "erinner", "besorg", "organisier", "recherchier", "vereinbar", "freischalt", "schalt", "übernehm", "übernimm", "kümmer", "mach", "bring", "frag",
];
// Trennbare Vorsilben: „anfragen“, „zurückrufen“, „nachliefern“.
const PREFIX = "(?:an|ab|auf|aus|ein|nach|vor|zu|zurück|um|durch|weiter|bereit|frei|hoch)?";
// Verben stehen klein – außer am Satzanfang als Grundform („Prüfen, ob …“). So bleiben Hauptwörter wie „Plan“ oder „Test“ außen vor.
const VERB_INSIDE = new RegExp(`(?<![\\p{L}])${PREFIX}(${VERBS.join("|")})(e|en|t|st|et|te|ten|n)?(?![\\p{L}])`, "u");
const VERB_START = new RegExp(`^(${VERBS.map((v) => v.charAt(0).toUpperCase() + v.slice(1)).join("|")})(en|n)(?![\\p{L}])`, "u");
const findVerb = (sentence: string) => sentence.match(VERB_START) ?? sentence.match(VERB_INSIDE);
const MARKER = /\b(todo|to do|aufgabe|muss|müssen|soll|sollen|sollte|bitte|bis (zum|spätestens|ende|montag|dienstag|mittwoch|donnerstag|freitag|morgen|übermorgen|nächste)|wir (kümmern|übernehmen|liefern|schicken|prüfen|klären)|kunde (schickt|liefert|sendet|klärt|prüft|gibt|meldet|reicht))\b/i;
const CUSTOMER = /^(der |die )?(kunde|kundin|kundschaft|frau|herr|hr\.|fr\.)\b[^.]*\b(schickt|liefert|sendet|reicht|klärt|prüft|gibt|meldet|bringt|stellt|lädt|entscheidet|bestätigt)\b/i;
const WEEKDAYS = ["sonntag", "montag", "dienstag", "mittwoch", "donnerstag", "freitag", "samstag"];

/** Sucht eine Frist im Satz: „bis 12.12.“, „am 08.12.2026“, „bis Freitag“, „morgen“, „nächste Woche“. */
export function findDueDate(text: string, today: Date): Date | null {
  const iso = text.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
  if (iso) {
    const d = day(Number(iso[1]), Number(iso[2]), Number(iso[3]));
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const dmy = text.match(/(?<!\d)(\d{1,2})\.\s?(\d{1,2})\.(?:\s?(\d{4}|\d{2}))?(?!\d)/);
  if (dmy) {
    const dd = Number(dmy[1]);
    const mm = Number(dmy[2]);
    if (dd >= 1 && dd <= 31 && mm >= 1 && mm <= 12) {
      const explicit = dmy[3] ? Number(dmy[3].length === 2 ? `20${dmy[3]}` : dmy[3]) : null;
      let d = day(explicit ?? today.getUTCFullYear(), mm, dd);
      if (d.getUTCMonth() !== mm - 1) return null;
      // Ohne Jahr ist der nächste solche Tag gemeint.
      if (!explicit && d < today) d = day(today.getUTCFullYear() + 1, mm, dd);
      return d;
    }
  }
  const lower = text.toLowerCase();
  if (/\bübermorgen\b/.test(lower)) return addDays(today, 2);
  if (/\bmorgen\b/.test(lower) && !/\bmorgens\b/.test(lower)) return addDays(today, 1);
  if (/\bheute\b/.test(lower)) return today;
  if (/\b(ende der woche|ende dieser woche|diese woche)\b/.test(lower)) return addDays(startOfWeek(today), 4);
  if (/\b(nächste|kommende)r? woche\b/.test(lower)) return addDays(startOfWeek(today), 11);
  const wd = lower.match(/\b(?:bis|am|ab|spätestens)\s+(?:zum\s+|nächsten\s+|kommenden\s+)?(sonntag|montag|dienstag|mittwoch|donnerstag|freitag|samstag)\b/);
  if (wd) {
    const target = WEEKDAYS.indexOf(wd[1]);
    const diff = (target - today.getUTCDay() + 7) % 7 || 7;
    return addDays(today, diff);
  }
  return null;
}

function segments(notes: string): string[] {
  return notes
    .replace(/\r/g, "")
    .split(/\n+/)
    // Satzgrenzen: Punkt, Ausrufe- oder Fragezeichen vor Leerzeichen und Großbuchstabe – nicht nach Ziffern („12.12. Text“ bleibt ein Datum).
    .flatMap((line) => line.split(/(?<=[^\d\s][.!?])\s+(?=[A-ZÄÖÜ])/u))
    .map((s) => s.replace(/^\s*(?:[-–—*•·]|\d{1,2}[.)]|\[[ x]?\])\s*/i, "").replace(/^(todo|to do|aufgabe)\s*[:–-]\s*/i, "").trim())
    .filter((s) => s.length >= 8);
}

export interface NoteSuggestions {
  suggestions: NoteSuggestion[];
  /** Zahl der Sätze, zu denen es keinen Vorschlag gibt. */
  ignored: number;
}

export function suggestFromNotes(notes: string, today: Date = currentDay()): NoteSuggestions {
  const out: NoteSuggestion[] = [];
  let ignored = 0;
  const seen = new Set<string>();
  for (const sentence of segments(notes.slice(0, 20000))) {
    const extra = sentence.match(EXTRA);
    const verb = findVerb(sentence);
    const marker = sentence.match(MARKER);
    const due = findDueDate(sentence, today);
    const deadline = due && /\b(bis|spätestens)\b/i.test(sentence);
    if (!extra && !verb && !marker && !deadline) {
      ignored++;
      continue;
    }
    const title = sentence.replace(/[.;,\s]+$/, "").slice(0, 200);
    const key = title.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const reasons: string[] = [];
    if (extra) reasons.push(`Hinweis auf Zusatzleistung: „${extra[0]}“`);
    else if (verb) reasons.push(`Handlungsverb „${verb[0]}“`);
    else if (marker) reasons.push(`Formulierung „${marker[0]}“`);
    else reasons.push("Satz mit Frist");
    if (due) reasons.push(`Frist ${isoDay(due).split("-").reverse().join(".")}`);
    out.push({ id: `v${out.length + 1}`, kind: extra ? "CHANGE" : "TASK", title, origin: sentence.slice(0, 1000), dueDate: due ? isoDay(due) : null, reason: reasons.join(" · "), customerSide: CUSTOMER.test(sentence) });
    if (out.length >= 40) break;
  }
  return { suggestions: out, ignored };
}

// ── Übernehmen ───────────────────────────────────────────────────────────────

export interface AdoptActor {
  userId: string;
  label: string;
}

/** Schlüssel eines Vorschlags: derselbe Satz im selben Auftrag wird nur einmal übernommen. */
export function suggestionKey(orderId: string, kind: "TASK" | "CHANGE", origin: string): string {
  return `assistent:${createHash("sha256").update(`${orderId}|${kind}|${origin.trim().toLowerCase().replace(/\s+/g, " ")}`).digest("hex").slice(0, 24)}`;
}

async function openOrder(tx: { order: typeof db.order; $queryRaw: typeof db.$queryRaw }, orderId: string) {
  await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${orderId} FOR UPDATE`;
  const order = await tx.order.findUnique({ where: { id: orderId }, select: { id: true, number: true, status: true } });
  if (!order) throw new ActionError("Der Auftrag wurde nicht gefunden.");
  if (order.status === "COMPLETED" || order.status === "CANCELLED") throw new ActionError("Der Auftrag ist abgeschlossen. Hier lässt sich nichts mehr anlegen.");
  return order;
}

/**
 * Übernimmt einen Vorschlag als Aufgabe des Auftrags – nicht für den Kunden sichtbar, ohne
 * zuständige Person, sofern keine gewählt wurde. Ein zweiter Aufruf mit demselben Satz legt
 * nichts doppelt an.
 */
export async function adoptTaskSuggestion(input: { orderId: string; title: string; origin: string; dueDate?: Date | null; assigneeId?: string | null }, actor: AdoptActor) {
  const title = input.title.trim();
  if (!title) throw new ActionError("Bitte die Aufgabe benennen.", { title: "Titel fehlt." });
  const key = suggestionKey(input.orderId, "TASK", input.origin || title);
  return db.$transaction(async (tx) => {
    const order = await openOrder(tx, input.orderId);
    const existing = await tx.task.findFirst({ where: { orderId: order.id, sourceType: "MANUAL", sourceId: key }, select: { id: true, title: true, orderId: true } });
    if (existing) return { task: existing, created: false };
    if (input.assigneeId) {
      const inTeam = await tx.order.findFirst({ where: { id: order.id, OR: [{ leadUserId: input.assigneeId }, { members: { some: { userId: input.assigneeId } } }] }, select: { id: true } });
      if (!inTeam) throw new ActionError("Diese Person gehört nicht zum Team des Auftrags.", { assigneeId: "Bitte eine Person aus dem Team wählen." });
    }
    const description = input.origin.trim() && input.origin.trim() !== title ? `Aus Gesprächsnotizen: ${input.origin.trim()}` : "Aus Gesprächsnotizen übernommen.";
    const task = await createTask({ orderId: order.id, title: title.slice(0, 200), description, dueDate: input.dueDate ?? null, assigneeId: input.assigneeId ?? null, sourceType: "MANUAL", sourceId: key }, actor, tx);
    await audit({ actorUserId: actor.userId, actorLabel: actor.label, action: "task.created", entityType: "Task", entityId: task.id, summary: `Aufgabe „${task.title}“ aus Gesprächsnotizen angelegt`, after: { dueDate: task.dueDate, assigneeId: task.assigneeId, source: "assistent" }, orderId: order.id }, tx);
    return { task: { id: task.id, title: task.title, orderId: task.orderId }, created: true };
  });
}

/**
 * Bereitet aus einem Vorschlag einen Nachtrag vor: ein Entwurf ohne Preis, der dem Kunden nicht
 * vorliegt. Angeboten wird er erst im Umfang des Auftrags, bewusst und mit Preis.
 */
export async function adoptChangeSuggestion(input: { orderId: string; title: string; origin: string }, actor: AdoptActor) {
  const title = input.title.trim();
  if (!title) throw new ActionError("Bitte den Nachtrag benennen.", { title: "Titel fehlt." });
  const key = suggestionKey(input.orderId, "CHANGE", input.origin || title);
  const existing = await db.changeRequest.findFirst({ where: { orderId: input.orderId, sourceType: "ASSISTANT", sourceId: key }, select: { id: true, number: true, orderId: true, status: true } });
  if (existing) return { change: existing, created: false };
  const change = await createChangeRequest({ orderId: input.orderId, title: title.slice(0, 160), customerWish: input.origin.trim() || title, sourceType: "ASSISTANT", sourceId: key }, actor);
  return { change: { id: change.id, number: change.number, orderId: change.orderId, status: change.status }, created: true };
}
