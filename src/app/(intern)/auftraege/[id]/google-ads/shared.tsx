import type { ReactNode } from "react";
import { formatDay, parseDay } from "@/lib/dates";
import type { AdsContext } from "@/server/ads-data";
import type { OrderFile } from "../data";

// Gemeinsames der Bereiche des Arbeitsbereichs Google Ads.

export interface AreaProps {
  orderId: string;
  /** Betreuende Leistung, an der Plan, Budget und Messwerte hängen. */
  item: NonNullable<AdsContext["workItem"]>;
  context: AdsContext;
  today: Date;
  perms: OrderFile["perms"];
  /** Arbeitsinhalte ändern (Recht `tasks.manage`, Auftrag nicht storniert). */
  mayEdit: boolean;
  /** Budgetplan ändern (Recht `orders.manage`). */
  mayManage: boolean;
  members: { id: string; name: string }[];
}

export const areaHref = (orderId: string, area: string, extra = "") => `/auftraege/${orderId}/google-ads${area === "stand" ? (extra ? `?${extra.replace(/^&/, "")}` : "") : `?bereich=${area}${extra}`}`;

export const isoToDay = (iso: string | null | undefined) => formatDay(parseDay(iso));

export function Ids({ orderId, itemId, children }: { orderId: string; itemId?: string; children?: ReactNode }) {
  return (
    <>
      <input type="hidden" name="orderId" value={orderId} />
      {itemId && <input type="hidden" name="orderItemId" value={itemId} />}
      {children}
    </>
  );
}

/** Zeile aus Bezeichnung und Wert, mit feiner Linie – für Aufstellungen statt Kacheln. */
export function Row({ label, children, hint }: { label: ReactNode; children: ReactNode; hint?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 py-2">
      <dt className="text-base text-ink-soft">{label}</dt>
      <dd className="text-base">{children}</dd>
      {hint && <p className="basis-full text-xs text-ink-mute">{hint}</p>}
    </div>
  );
}
