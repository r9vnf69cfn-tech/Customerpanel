import { getPortalViewer } from "@/lib/access";
import { db } from "@/lib/db";
import { fileHeaders } from "@/lib/files";
import { hasPermission, isInternal } from "@/lib/permissions";
import { getSessionUser } from "@/lib/session";
import { documentFileName, renderDocumentPdf } from "@/server/documents/pdf";
import { buildReportDocument, portalReportScope, REPORT_INCLUDE, reportScope, reportView } from "@/server/reports";

// PDF eines Berichts. Rechte wie auf den Seiten: Kundenkontakte erhalten nur veröffentlichte
// Berichte der eigenen Firma, wenn sie Berichte sehen dürfen; intern braucht es das Recht
// „Kundenberichte erstellen“ und Zugriff auf Kunde und Auftrag. Entwürfe gibt es nur intern und
// nur mit Wasserzeichen. Unbekannt und nicht erlaubt sind von außen nicht unterscheidbar (404).
export async function GET(request: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const user = await getSessionUser();
  if (!user) return new Response("Nicht angemeldet", { status: 401 });
  const notFound = new Response("Nicht gefunden", { status: 404 });
  const url = new URL(request.url);

  const viewer = await getPortalViewer();
  let report;
  if (viewer && (!isInternal(user) || url.searchParams.get("als") === "kunde")) {
    report = await db.report.findFirst({ where: { id, ...portalReportScope(viewer) }, include: REPORT_INCLUDE });
  } else {
    if (!isInternal(user) || !hasPermission(user, "reports.clients")) return notFound;
    report = await db.report.findFirst({ where: { id, ...reportScope(user) }, include: REPORT_INCLUDE });
  }
  if (!report) return notFound;

  const view = await reportView(report);
  const document = await buildReportDocument(view, report.companyId);
  const buffer = await renderDocumentPdf(document);
  const name = documentFileName({ title: "Bericht", number: `${report.order?.number ?? "Kunde"}-${view.metrics.from}` });
  const headers = fileHeaders({ originalName: name, mimeType: "application/pdf", sizeBytes: buffer.length }, url.searchParams.get("download") === "1");
  headers.set("Content-Length", String(buffer.length));
  headers.set("Cache-Control", "private, no-store");
  return new Response(new Uint8Array(buffer), { status: 200, headers });
}
