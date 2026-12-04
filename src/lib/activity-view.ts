import { hasPermission, type PermissionSubject } from "@/lib/permissions";

// Verlaufstexte so, wie eine Person sie lesen darf. Der Vorgang bleibt sichtbar, interne Beträge
// nicht: Wer keine Finanzen sieht, liest in Einträgen aus Abrechnung und Vertrieb keinen Text mit
// Beträgen und in allen anderen Einträgen „(Betrag)“ statt der Zahl. Links in Bereiche ohne
// Zugriff entfallen. Eigene Einträge bleiben, wie man sie geschrieben hat.

const AMOUNT = /(?:\d{1,3}(?:\.\d{3})+|\d+)(?:,\d{1,2})?\s?(?:€|EUR\b|Euro\b)/;
const AMOUNTS = new RegExp(AMOUNT.source, "g");
const PLACEHOLDER = "(Betrag)";

type Viewer = PermissionSubject & { id?: string };

export interface ViewableEntry {
  title: string;
  body?: string | null;
  linkUrl?: string | null;
  linkLabel?: string | null;
  authorUserId?: string | null;
}

function linkArea(url: string | null | undefined): "finance" | "sales" | null {
  if (!url) return null;
  if (url.startsWith("/finanzen") || url.startsWith("/api/dokumente/rechnung")) return "finance";
  if (url.startsWith("/vertrieb") || url.startsWith("/api/dokumente/angebot")) return "sales";
  return null;
}

/** Darf diese Person Beträge in Verlaufstexten lesen? */
export function seesAmounts(viewer: Viewer | null): boolean {
  return hasPermission(viewer, "finance.view");
}

/** Einzelner Text (Titel einer Zusage, Auszug, Treffer in der Suche). */
export function redactText(viewer: Viewer | null, text: string): string {
  return seesAmounts(viewer) ? text : text.replace(AMOUNTS, PLACEHOLDER);
}

export function redactEntry<T extends ViewableEntry>(viewer: Viewer | null, item: T): T {
  const amounts = seesAmounts(viewer);
  const sales = hasPermission(viewer, "sales.view");
  if (amounts && sales) return item;
  const area = linkArea(item.linkUrl);
  const blocked = (area === "finance" && !amounts) || (area === "sales" && !sales);
  const own = !!viewer?.id && item.authorUserId === viewer.id;
  let title = item.title;
  let body = item.body;
  if (!amounts && !own) {
    title = title.replace(AMOUNTS, PLACEHOLDER);
    if (typeof body === "string") body = area && AMOUNT.test(body) ? "" : body.replace(AMOUNTS, PLACEHOLDER);
  }
  if (!blocked && title === item.title && body === item.body) return item;
  return { ...item, title, body, ...(blocked ? { linkUrl: null, linkLabel: null } : {}) };
}

export function redactEntries<T extends ViewableEntry>(viewer: Viewer | null, items: T[]): T[] {
  if (seesAmounts(viewer) && hasPermission(viewer, "sales.view")) return items;
  return items.map((item) => redactEntry(viewer, item));
}
