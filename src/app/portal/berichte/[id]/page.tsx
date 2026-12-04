import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Icon } from "@/components/ui/icons";
import { db } from "@/lib/db";
import { portalQueryHref } from "@/server/portal";
import { DECISION_KIND, portalReportScope, REPORT_INCLUDE, reportView, stillOpen, type DecisionPoint } from "@/server/reports";
import { getViewer } from "../../data";
import { ReportSheet, type DecisionLink } from "../sheet";

export const metadata: Metadata = { title: "Bericht" };

/**
 * Ein veröffentlichter Bericht in der Sicht des Kunden. Text und Zahlen stammen aus dem bei der
 * Veröffentlichung festgehaltenen Stand; nur ob eine Entscheidung noch offen ist, wird aktuell
 * geprüft – damit die Schaltfläche nie zu etwas bereits Erledigtem führt.
 */
export default async function PortalReportPage({ params }: { params: Promise<{ id: string }> }) {
  const viewer = await getViewer();
  const { id } = await params;
  const report = await db.report.findFirst({ where: { id, ...portalReportScope(viewer) }, include: REPORT_INCLUDE });
  if (!report) notFound();
  const view = await reportView(report);

  // Wohin eine Entscheidung führt, hängt von den Befugnissen des Kontakts im Auftrag ab.
  const points = view.decisionPoints;
  const orderIds = [...new Set(points.map((p) => p.orderId))];
  const [open, links, queries] = await Promise.all([
    stillOpen(points),
    orderIds.length ? db.orderContact.findMany({ where: { contactId: viewer.contactId, portalAccess: true, orderId: { in: orderIds }, order: { companyId: viewer.companyId } }, select: { orderId: true, canApprove: true, canApproveBudget: true } }) : [],
    db.query.findMany({ where: { id: { in: points.filter((p) => p.kind === "QUERY").map((p) => p.id) }, order: { companyId: viewer.companyId } }, select: { id: true, orderId: true, briefingId: true, questionKey: true, materialRequestId: true } }),
  ]);
  const rights = new Map(links.map((l) => [l.orderId, l]));
  const target = (p: DecisionPoint): { href: string | null; action: string } => {
    const mine = rights.get(p.orderId);
    if (!mine) return { href: null, action: "" };
    if (p.kind === "APPROVAL") return { href: mine.canApprove ? `/portal/freigaben/${p.id}` : null, action: "Entwurf prüfen" };
    if (p.kind === "CHANGE") return { href: mine.canApproveBudget ? `/portal/auftraege/${p.orderId}/nachtraege/${p.id}` : null, action: "Nachtrag ansehen" };
    const query = queries.find((q) => q.id === p.id);
    return { href: query ? portalQueryHref(query) : null, action: "Rückfrage beantworten" };
  };
  const decisions: DecisionLink[] = points.map((p) => ({ key: `${p.kind}:${p.id}`, kind: DECISION_KIND[p.kind], title: p.title, ...target(p), done: !open.has(`${p.kind}:${p.id}`) }));
  const pdf = `/api/dokumente/bericht/${report.id}${viewer.preview ? "?als=kunde" : ""}`;

  return (
    <div className="max-w-2xl">
      <Link href="/portal/berichte" className="-ml-1 inline-flex h-8 items-center gap-1.5 rounded-sm px-1 text-base text-ink-mute hover:text-ink">
        <Icon name="arrow-left" size={13} />
        Berichte
      </Link>
      <div className="mt-3">
        <ReportSheet
          view={view}
          decisions={decisions}
          footer={
            <a href={pdf} target="_blank" rel="noreferrer" className="btn btn-secondary">
              <Icon name="download" size={14} /> Bericht als PDF
            </a>
          }
        />
      </div>
    </div>
  );
}
