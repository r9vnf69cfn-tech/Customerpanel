import "server-only";
import { orderScope } from "@/lib/access";
import { seesAmounts } from "@/lib/activity-view";
import { db } from "@/lib/db";
import { formatMoney } from "@/lib/money";
import { hasPermission } from "@/lib/permissions";
import type { SessionUser } from "@/lib/session";

// Prüfung vor dem Projektstart: Wer entscheidet beim Kunden, was genau wird geliefert, wie wird
// abgerechnet? Jede Zeile nennt die Stelle, an der sich der Punkt klären lässt. Die Prüfung
// liest nur – sie ändert nichts und startet nichts.

export type CheckArea = "entscheider" | "liefergegenstaende" | "zahlungsplan";

export interface CheckPoint {
  key: string;
  area: CheckArea;
  ok: boolean;
  text: string;
  detail: string | null;
  href: string;
  hrefLabel: string;
}

export interface StartCheck {
  kind: "start";
  order: { id: string; number: string; title: string; status: string };
  points: CheckPoint[];
  /** Offene Punkte je Bereich. */
  open: Record<CheckArea, number>;
  /** Der Zahlungsplan wird nur mit dem Recht „Finanzen ansehen“ geprüft. */
  financeChecked: boolean;
}

export const CHECK_AREAS: Record<CheckArea, string> = {
  entscheider: "Entscheider und Zuständige",
  liefergegenstaende: "Liefergegenstände",
  zahlungsplan: "Zahlungsplan",
};

const VAGUE = /^(diverses?|sonstiges?|allgemein(es)?|tbd|todo|offen|nach absprache|wird (noch )?(geklärt|festgelegt)|folgt|n\.?\s?n\.?|\?+|-+|x+)\.?$/i;

/** Ein Titel, der nicht sagt, was der Kunde bekommt. */
export function isVagueTitle(title: string): boolean {
  const t = title.trim();
  return t.length < 4 || VAGUE.test(t) || /\b(etc\.?|usw\.?|o\.\s?ä\.?|oder ähnlich(es)?)$/i.test(t);
}

export async function startCheck(user: SessionUser, orderId: string): Promise<StartCheck | null> {
  const order = await db.order.findFirst({
    where: { id: orderId, ...orderScope(user) },
    select: {
      id: true,
      number: true,
      title: true,
      status: true,
      companyId: true,
      promisedOutcome: true,
      targetDate: true,
      leadUser: { select: { name: true, active: true } },
      contacts: { select: { canApprove: true, canApproveBudget: true, receivesInvoices: true, portalAccess: true, contact: { select: { id: true, firstName: true, lastName: true, archivedAt: true, email: true, user: { select: { id: true } } } } } },
      items: {
        where: { status: { not: "CANCELLED" } },
        orderBy: { sortOrder: "asc" },
        select: {
          id: true,
          title: true,
          billing: true,
          costKind: true,
          mediaPayer: true,
          netCents: true,
          includedRevisions: true,
          deliverables: { select: { id: true, title: true } },
          contract: { select: { id: true } },
          billables: { where: { status: { not: "CANCELLED" }, sourceType: { in: ["PAYMENT_PLAN", "CHANGE_REQUEST"] } }, select: { netCents: true, trigger: true, milestoneId: true } },
        },
      },
    },
  });
  if (!order) return null;
  const finance = seesAmounts(user);
  const customers = hasPermission(user, "customers.view");
  const base = `/auftraege/${order.id}`;
  const team = { href: `${base}/team`, hrefLabel: "Team und Befugnisse" };
  const umfang = { href: `${base}/umfang`, hrefLabel: "Umfang" };
  const finanzen = { href: `${base}/finanzen`, hrefLabel: "Finanzen des Auftrags" };
  const points: CheckPoint[] = [];
  const add = (area: CheckArea, key: string, ok: boolean, text: string, detail: string | null, link: { href: string; hrefLabel: string }) => points.push({ key, area, ok, text, detail, ...link });
  const name = (c: { firstName: string; lastName: string }) => `${c.firstName} ${c.lastName}`.trim();

  // ── Entscheider ──
  const contacts = order.contacts.filter((c) => !c.contact.archivedAt);
  const approvers = contacts.filter((c) => c.canApprove);
  if (!order.leadUser) add("entscheider", "verantwortlich", false, "In der Agentur ist niemand für den Auftrag verantwortlich.", "Ohne verantwortliche Person bleiben Rückfragen und Freigaben liegen.", { href: base, hrefLabel: "Kopfdaten des Auftrags" });
  else add("entscheider", "verantwortlich", order.leadUser.active, order.leadUser.active ? `Verantwortlich in der Agentur: ${order.leadUser.name}.` : `${order.leadUser.name} ist verantwortlich, aber nicht mehr aktiv.`, null, { href: base, hrefLabel: "Kopfdaten des Auftrags" });
  if (contacts.length === 0) add("entscheider", "kontakte", false, "Dem Auftrag ist kein Ansprechpartner des Kunden zugeordnet.", "Legen Sie fest, wer Material liefert und wer freigibt.", team);
  if (approvers.length === 0) add("entscheider", "freigabe", false, "Niemand beim Kunden darf Entwürfe freigeben.", "Ohne Freigabeberechtigten bleibt jede Freigabe unverbindlich.", team);
  else add("entscheider", "freigabe", true, `Freigaben erteilt: ${approvers.map((c) => name(c.contact)).join(", ")}.`, null, team);
  for (const c of approvers) {
    if (c.contact.user && c.portalAccess) continue;
    const link = customers ? { href: `/kunden/${order.companyId}/kontakte#kontakt-${c.contact.id}`, hrefLabel: "Kontakt in der Kundenakte" } : team;
    add("entscheider", `zugang-${c.contact.id}`, false, `${name(c.contact)} darf freigeben, hat aber keinen Portalzugang.`, c.contact.email ? "Eine Einladung ins Kundenportal steht noch aus." : "Es ist keine E-Mail-Adresse hinterlegt.", link);
  }
  const needsBudget = order.items.some((i) => i.costKind === "MEDIA_BUDGET");
  const budgetApprovers = contacts.filter((c) => c.canApproveBudget);
  if (needsBudget && budgetApprovers.length === 0) add("entscheider", "budget", false, "Niemand beim Kunden darf Werbebudgets bestätigen.", "Der Auftrag enthält ein Werbebudget – Änderungen daran brauchen eine bestätigende Person.", team);
  else if (needsBudget) add("entscheider", "budget", true, `Budgets bestätigt: ${budgetApprovers.map((c) => name(c.contact)).join(", ")}.`, null, team);
  const fee = order.items.filter((i) => i.costKind !== "MEDIA_BUDGET");
  const invoiceTo = contacts.filter((c) => c.receivesInvoices);
  if (fee.length > 0 && invoiceTo.length === 0) add("entscheider", "rechnung", false, "Kein Ansprechpartner erhält die Rechnungen.", "Rechnungen gehen sonst nur an die allgemeine Rechnungsadresse.", team);
  else if (fee.length > 0) add("entscheider", "rechnung", true, `Rechnungen gehen an: ${invoiceTo.map((c) => name(c.contact)).join(", ")}.`, null, team);

  // ── Liefergegenstände ──
  if (!order.promisedOutcome.trim()) add("liefergegenstaende", "ergebnis", false, "Das vereinbarte Ergebnis ist nicht formuliert.", "Ein Satz dazu, was der Kunde am Ende in der Hand hat.", { href: base, hrefLabel: "Kopfdaten des Auftrags" });
  else add("liefergegenstaende", "ergebnis", true, "Das vereinbarte Ergebnis ist formuliert.", null, { href: base, hrefLabel: "Auftrag" });
  const projectItems = order.items.filter((i) => i.costKind === "FEE" && i.billing === "ONE_TIME");
  if (order.items.length === 0) add("liefergegenstaende", "leistungen", false, "Der Auftrag enthält keine Leistung.", null, umfang);
  for (const item of projectItems) {
    if (item.deliverables.length === 0) {
      add("liefergegenstaende", `ohne-${item.id}`, false, `„${item.title}“ hat keinen Liefergegenstand.`, "Es ist nicht festgehalten, was genau übergeben wird.", umfang);
      continue;
    }
    const vague = item.deliverables.filter((d) => isVagueTitle(d.title));
    if (vague.length) add("liefergegenstaende", `unklar-${item.id}`, false, `„${item.title}“: ${vague.length === 1 ? "ein Liefergegenstand ist" : `${vague.length} Liefergegenstände sind`} unklar benannt.`, vague.map((d) => `„${d.title}“`).join(", "), umfang);
    else add("liefergegenstaende", `klar-${item.id}`, true, `„${item.title}“: ${item.deliverables.length} ${item.deliverables.length === 1 ? "Liefergegenstand" : "Liefergegenstände"} benannt.`, null, umfang);
    if (item.includedRevisions === 0) add("liefergegenstaende", `korrektur-${item.id}`, false, `„${item.title}“: Die Zahl der Korrekturrunden ist nicht geregelt.`, "Ohne Regelung ist offen, ab wann Änderungen ein Nachtrag sind.", umfang);
  }
  if (projectItems.length > 0 && !order.targetDate) add("liefergegenstaende", "zieltermin", false, "Für das Projekt ist kein Zieltermin festgelegt.", null, { href: base, hrefLabel: "Kopfdaten des Auftrags" });

  // ── Zahlungsplan ── (nur mit Finanzrecht; die Prüfung nennt sonst keine Zahl und keinen Befund)
  if (finance) {
    for (const item of projectItems) {
      if (item.netCents <= 0) {
        add("zahlungsplan", `preis-${item.id}`, false, `„${item.title}“ hat keinen vereinbarten Preis.`, null, umfang);
        continue;
      }
      const planned = item.billables.reduce((sum, b) => sum + b.netCents, 0);
      if (item.billables.length === 0) add("zahlungsplan", `plan-${item.id}`, false, `Für „${item.title}“ ist keine Abrechnung geplant.`, `Vereinbart sind ${formatMoney(item.netCents)} netto, im Zahlungsplan steht nichts.`, finanzen);
      else if (planned !== item.netCents) add("zahlungsplan", `plan-${item.id}`, false, `Der Zahlungsplan zu „${item.title}“ ist unvollständig.`, `Geplant sind ${formatMoney(planned)} von ${formatMoney(item.netCents)} netto.`, finanzen);
      else add("zahlungsplan", `plan-${item.id}`, true, `„${item.title}“: Der Zahlungsplan deckt den vereinbarten Betrag (${item.billables.length} ${item.billables.length === 1 ? "Rechnung" : "Rechnungen"}).`, null, finanzen);
      if (item.billables.some((b) => b.trigger === "MILESTONE" && !b.milestoneId)) add("zahlungsplan", `meilenstein-${item.id}`, false, `Ein Schritt im Zahlungsplan zu „${item.title}“ hängt an keinem Meilenstein.`, "Er würde nie abrechenbar.", finanzen);
    }
    for (const item of order.items.filter((i) => i.costKind === "FEE" && i.billing === "MONTHLY")) {
      if (!item.contract) add("zahlungsplan", `vertrag-${item.id}`, false, `Für „${item.title}“ fehlt der Betreuungsvertrag.`, "Ohne Vertrag entsteht keine monatliche Abrechnung.", { href: `${base}/betreuung`, hrefLabel: "Betreuung" });
      else add("zahlungsplan", `vertrag-${item.id}`, true, `„${item.title}“ wird über den Betreuungsvertrag monatlich abgerechnet.`, null, { href: `${base}/betreuung`, hrefLabel: "Betreuung" });
    }
    for (const item of order.items.filter((i) => i.costKind === "MEDIA_BUDGET")) {
      if (!item.mediaPayer) add("zahlungsplan", `budget-${item.id}`, false, `Bei „${item.title}“ ist nicht festgelegt, wer das Werbebudget zahlt.`, null, umfang);
      else add("zahlungsplan", `budget-${item.id}`, true, `„${item.title}“: ${item.mediaPayer === "CLIENT_DIRECT" ? "Der Kunde zahlt direkt an die Plattform." : "Das Budget läuft über die Agentur."}`, null, umfang);
    }
  }

  const open: Record<CheckArea, number> = { entscheider: 0, liefergegenstaende: 0, zahlungsplan: 0 };
  for (const p of points) if (!p.ok) open[p.area]++;
  return { kind: "start", order: { id: order.id, number: order.number, title: order.title, status: order.status }, points, open, financeChecked: finance };
}
