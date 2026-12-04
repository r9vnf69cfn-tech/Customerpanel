import "server-only";
import { companyScope } from "@/lib/access";
import { db } from "@/lib/db";
import { quoteTotals, type CalcItem } from "@/lib/quote-calc";
import { ActionError, type SessionUser } from "@/lib/session";
import type { Prisma } from "@/generated/prisma/client";

/** Angebote gehören zu Kunden: sichtbar ist, was die Kundensicht des Benutzers umfasst. */
export function quoteScope(user: SessionUser): Prisma.QuoteWhereInput {
  return { company: companyScope(user) };
}

/** Für Aktionen: Zugriff auf genau dieses Angebot prüfen. */
export async function assertQuoteAccess(user: SessionUser, quoteId: string): Promise<void> {
  const found = await db.quote.findFirst({ where: { id: quoteId, ...quoteScope(user) }, select: { id: true } });
  if (!found) throw new ActionError("Dieses Angebot ist nicht vorhanden oder für Sie nicht freigeschaltet.");
}

/**
 * Maßgebliche Fassung eines Angebots: die angenommene; sonst die, die beim Kunden liegt;
 * sonst die jüngste.
 */
export function leadingVersion<T extends { versionNo: number; status: string }>(versions: T[]): T | null {
  if (versions.length === 0) return null;
  const sorted = [...versions].sort((a, b) => b.versionNo - a.versionNo);
  return sorted.find((v) => v.status === "ACCEPTED") ?? sorted.find((v) => v.status === "SENT") ?? sorted[0];
}

export interface VersionAmounts {
  oneTimeNetCents: number;
  monthlyNetCents: number;
  /** Werbebudget, das der Kunde direkt an die Plattform zahlt – kein Agenturhonorar. */
  mediaDirectMonthlyCents: number;
}

/** Beträge einer Fassung: bestätigte Werte, sobald angenommen, sonst die aktuelle Vorauswahl. */
export function versionAmounts(version: { status: string; confirmedNetCents: number | null; confirmedMonthlyNetCents: number | null; items: CalcItem[] }): VersionAmounts {
  const totals = quoteTotals(version.items);
  if (version.status === "ACCEPTED" && version.confirmedNetCents !== null) {
    return { oneTimeNetCents: version.confirmedNetCents, monthlyNetCents: version.confirmedMonthlyNetCents ?? 0, mediaDirectMonthlyCents: totals.mediaDirectMonthlyCents };
  }
  return { oneTimeNetCents: totals.oneTime.netCents, monthlyNetCents: totals.monthly.netCents, mediaDirectMonthlyCents: totals.mediaDirectMonthlyCents };
}
