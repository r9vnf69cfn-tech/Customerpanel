import { portalOrderScope, portalQuoteScope, type PortalViewer } from "@/lib/access";
import { db } from "@/lib/db";
import { ActionError } from "@/lib/errors";
import { reconcileWonLeads } from "@/server/leads";
import { looksLikePassword, NO_PASSWORDS } from "@/server/portal";
import { acceptQuote, askQuoteQuestion, declineQuote, type Actor } from "@/server/quotes";

// Angebote aus Sicht des Kunden. Jede Funktion prüft zuerst, ob der Kontakt das Angebot sehen
// darf (`portalQuoteScope`): nur die eigene Firma, nur versandte Fassungen. Annehmen und Ablehnen
// darf, wer als Empfänger benannt ist oder Budgetverantwortung trägt.

export type PortalQuoteState = "OPEN" | "EXPIRED" | "ACCEPTED" | "DECLINED" | "SUPERSEDED" | "WITHDRAWN";

/** Zustand einer Fassung, wie ihn der Kunde sieht. Nur „OPEN“ lässt sich annehmen. */
export function portalQuoteState(quote: { status: string }, version: { status: string; validUntil: Date | null }, now: Date): PortalQuoteState {
  if (version.status === "ACCEPTED") return "ACCEPTED";
  if (quote.status === "WITHDRAWN") return "WITHDRAWN";
  if (version.status === "DECLINED") return "DECLINED";
  if (version.status === "SUPERSEDED") return "SUPERSEDED";
  if (version.validUntil && version.validUntil < now) return "EXPIRED";
  return "OPEN";
}

/** Angebot mit allen versandten Fassungen – oder null, wenn der Kontakt es nicht sehen darf. */
export async function portalQuote(viewer: PortalViewer, quoteId: string) {
  return db.quote.findFirst({
    where: { id: quoteId, ...portalQuoteScope(viewer) },
    include: {
      contact: { select: { id: true, firstName: true, lastName: true } },
      versions: {
        where: { status: { not: "DRAFT" } },
        orderBy: { versionNo: "desc" },
        include: { items: { orderBy: [{ sortOrder: "asc" }, { id: "asc" }] }, questions: { orderBy: { createdAt: "asc" } } },
      },
    },
  });
}

/** Angebote der Firma, die der Kontakt sehen darf, neueste zuerst. */
export async function portalQuotes(viewer: PortalViewer) {
  return db.quote.findMany({
    where: portalQuoteScope(viewer),
    orderBy: { createdAt: "desc" },
    take: 100,
    select: { id: true, number: true, title: true, status: true, versions: { where: { status: { not: "DRAFT" } }, orderBy: { versionNo: "desc" }, select: { versionNo: true, status: true, validUntil: true, sentAt: true, acceptedAt: true } } },
  });
}

/** Verbindlich annehmen darf der benannte Empfänger oder ein Kontakt mit Budgetverantwortung. */
export async function portalMayAccept(viewer: PortalViewer, quote: { companyId: string; contactId: string | null }): Promise<boolean> {
  if (quote.companyId !== viewer.companyId) return false;
  if (quote.contactId === viewer.contactId) return true;
  const contact = await db.contact.findFirst({
    where: { id: viewer.contactId, companyId: viewer.companyId, archivedAt: null },
    select: { responsibilities: true, orderContacts: { where: { canApproveBudget: true, portalAccess: true, order: { companyId: viewer.companyId } }, select: { id: true }, take: 1 } },
  });
  if (!contact) return false;
  return contact.responsibilities.some((r) => /budget/i.test(r)) || contact.orderContacts.length > 0;
}

const MAY_NOT_ACCEPT = "Über dieses Angebot entscheidet die Person, an die es gerichtet ist, oder jemand mit Budgetverantwortung. Sie können es ansehen und Fragen stellen.";

async function versionFor(viewer: PortalViewer, versionId: string) {
  const version = await db.quoteVersion.findFirst({
    where: { id: versionId, status: { not: "DRAFT" }, quote: { is: portalQuoteScope(viewer) } },
    select: { id: true, quoteId: true, versionNo: true, status: true, validUntil: true, quote: { select: { id: true, companyId: true, contactId: true, status: true } } },
  });
  if (!version) throw new ActionError("Das Angebot wurde nicht gefunden.");
  return version;
}

async function actorOf(viewer: PortalViewer): Promise<Actor> {
  const user = await db.user.findFirst({ where: { contactId: viewer.contactId }, select: { id: true } });
  return { userId: user?.id ?? null, contactId: viewer.contactId, label: viewer.name };
}

export interface PortalAcceptInput {
  versionId: string;
  /** Gewählte optionale Positionen und Varianten. */
  selectedIds: string[];
  /** Name, mit dem die Person bestätigt. */
  name: string;
  /** Beträge, wie sie beim Bestätigen angezeigt wurden – der Server rechnet nach. */
  shownOneTimeGrossCents?: number | null;
  shownMonthlyNetCents?: number | null;
}

/**
 * Nimmt eine Fassung im Namen des Kontakts an. Die Auswahl und die bestätigten Beträge werden
 * an der Fassung gespeichert, der Auftrag entsteht über die Regel „Angebot angenommen“. Eine
 * zweite Bestätigung (Doppelklick, zweites Gerät) ändert nichts: Es bleibt bei einer Annahme
 * und einem Auftrag.
 */
export async function portalAcceptQuote(viewer: PortalViewer, input: PortalAcceptInput): Promise<{ quoteId: string; versionNo: number; orderId: string | null; already: boolean }> {
  const version = await versionFor(viewer, input.versionId);
  if (!(await portalMayAccept(viewer, version.quote))) throw new ActionError(MAY_NOT_ACCEPT);
  const name = input.name.trim();
  if (!name) throw new ActionError("Bitte geben Sie Ihren Namen an.", { name: "Bitte geben Sie Ihren Namen an." });
  let already = version.status === "ACCEPTED";
  if (!already) {
    if (version.quote.status === "WITHDRAWN") throw new ActionError("Dieses Angebot wurde zurückgezogen und kann nicht mehr angenommen werden.");
    try {
      await acceptQuote({ versionId: version.id, selectedIds: input.selectedIds, name, shownOneTimeGrossCents: input.shownOneTimeGrossCents, shownMonthlyNetCents: input.shownMonthlyNetCents }, await actorOf(viewer));
    } catch (error) {
      // Fast gleichzeitig ein zweites Mal bestätigt: Die erste Annahme gilt.
      const current = await db.quoteVersion.findUnique({ where: { id: version.id }, select: { status: true } });
      if (current?.status !== "ACCEPTED") throw error;
      already = true;
    }
  }
  // Die Anfrage, aus der das Angebot entstand, gilt damit als gewonnen.
  await reconcileWonLeads({ quoteId: version.quoteId });
  const order = await db.order.findFirst({ where: { quoteVersionId: version.id, ...portalOrderScope(viewer) }, select: { id: true } });
  return { quoteId: version.quoteId, versionNo: version.versionNo, orderId: order?.id ?? null, already };
}

/** Lehnt die offene Fassung ab. Wer annehmen darf, darf auch ablehnen. */
export async function portalDeclineQuote(viewer: PortalViewer, input: { versionId: string; reason?: string | null }): Promise<{ quoteId: string; already: boolean }> {
  const version = await versionFor(viewer, input.versionId);
  if (!(await portalMayAccept(viewer, version.quote))) throw new ActionError(MAY_NOT_ACCEPT);
  if (version.status === "DECLINED") return { quoteId: version.quoteId, already: true };
  if (version.quote.status === "WITHDRAWN" || version.status !== "SENT") throw new ActionError("Dieses Angebot ist nicht mehr offen.");
  await declineQuote({ versionId: version.id, reason: input.reason?.trim() || null }, await actorOf(viewer));
  return { quoteId: version.quoteId, already: false };
}

/** Rückfrage zum Angebot oder zu einer einzelnen Position. */
export async function portalAskQuoteQuestion(viewer: PortalViewer, input: { versionId: string; itemId?: string | null; body: string }): Promise<{ questionId: string; created: boolean }> {
  const version = await versionFor(viewer, input.versionId);
  if (version.status !== "SENT" || version.quote.status === "WITHDRAWN") throw new ActionError("Zu dieser Fassung können keine Fragen mehr gestellt werden. Bitte sprechen Sie uns direkt an.");
  const body = input.body.trim();
  if (!body) throw new ActionError("Bitte schreiben Sie Ihre Frage.", { body: "Bitte schreiben Sie Ihre Frage." });
  if (looksLikePassword(body)) throw new ActionError(NO_PASSWORDS, { body: NO_PASSWORDS });
  // Dieselbe Frage kurz hintereinander (doppelt gesendet) entsteht nur einmal.
  const same = await db.quoteQuestion.findFirst({
    where: { quoteVersionId: version.id, quoteItemId: input.itemId ?? null, authorContactId: viewer.contactId, body, createdAt: { gte: new Date(Date.now() - 10 * 60_000) } },
    select: { id: true },
  });
  if (same) return { questionId: same.id, created: false };
  const question = await askQuoteQuestion({ versionId: version.id, itemId: input.itemId ?? null, body }, await actorOf(viewer));
  return { questionId: question.id, created: true };
}
