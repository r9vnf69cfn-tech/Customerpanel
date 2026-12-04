import type { ReactNode } from "react";
import { loadMetaAds, loadTests } from "./data";
import { MetaSubNav } from "./subnav";

// Rahmen des Arbeitsbereichs Meta Ads. Der Zugriff auf den Auftrag ist in `loadMetaAds` geprüft;
// jede Unterseite prüft ihn über dieselbe Abfrage noch einmal.
export default async function MetaAdsLayout({ children, params }: { children: ReactNode; params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { creatives, supply } = await loadMetaAds(id);
  const tests = await loadTests(id);
  const rights = supply.alerts.filter((a) => a.kind !== "LOW_STOCK").length;
  return (
    <div>
      <MetaSubNav
        base={`/auftraege/${id}/meta-ads`}
        items={[
          { path: "", label: "Motive", count: creatives.filter((c) => c.stage !== "ARCHIVED").length },
          { path: "/creator", label: "Creator und Produktion", count: rights, tone: "warn" },
          { path: "/tests", label: "Testkalender", count: tests.filter((t) => t.awaitingDecision).length, tone: "warn" },
          { path: "/ergebnisse", label: "Ergebnisse" },
        ]}
      />
      {children}
    </div>
  );
}
