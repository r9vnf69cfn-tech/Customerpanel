import { getPortalViewer, portalQuoteScope } from "@/lib/access";
import { db } from "@/lib/db";
import { fileHeaders } from "@/lib/files";
import { hasPermission, isInternal } from "@/lib/permissions";
import { getSessionUser } from "@/lib/session";
import { readStoredFile } from "@/lib/storage";
import { buildQuoteDocument } from "@/server/documents/build";
import { renderDocumentPdf } from "@/server/documents/pdf";
import type { DocumentData } from "@/server/documents/types";
import { quoteScope } from "@/app/(intern)/vertrieb/angebote/data";

const notFound = () => new Response("Nicht gefunden", { status: 404 });

// PDF einer Angebotsversion. Versandte Fassungen kommen unverändert aus dem privaten Speicher –
// so, wie sie beim Versand festgehalten wurden. Entwürfe werden nur intern und nur als Vorschau
// mit Wasserzeichen erzeugt. Unbekannte Fassungen und fehlende Berechtigung sind von außen nicht
// unterscheidbar (404).
export async function GET(request: Request, ctx: { params: Promise<{ versionId: string }> }) {
  const { versionId } = await ctx.params;
  const user = await getSessionUser();
  if (!user) return new Response("Nicht angemeldet", { status: 401 });
  const url = new URL(request.url);
  const download = url.searchParams.get("download") === "1";

  const viewer = await getPortalViewer();
  const asClient = !!viewer && (!isInternal(user) || url.searchParams.get("als") === "kunde");
  let version;
  if (asClient && viewer) {
    // Kundenkontakt: nur versandte Fassungen von Angeboten, die an ihn gerichtet sind.
    version = await db.quoteVersion.findFirst({ where: { id: versionId, status: { not: "DRAFT" }, quote: portalQuoteScope(viewer) }, include: { quote: { select: { number: true } } } });
  } else if (isInternal(user) && hasPermission(user, "sales.view")) {
    version = await db.quoteVersion.findFirst({ where: { id: versionId, quote: quoteScope(user) }, include: { quote: { select: { number: true } } } });
  }
  if (!version) return notFound();

  if (version.status === "DRAFT") {
    const preview = await buildQuoteDocument(db, version.id, { watermark: "Entwurf" });
    return pdfResponse(await renderDocumentPdf(preview), `Angebot ${version.quote.number} Version ${version.versionNo} Entwurf.pdf`, download);
  }

  const file = version.pdfFileId ? await db.fileAsset.findUnique({ where: { id: version.pdfFileId } }) : null;
  if (file && !file.deletedAt) {
    try {
      const buffer = await readStoredFile(file.storageKey);
      const headers = fileHeaders(file, download);
      headers.set("Content-Length", String(buffer.length));
      return new Response(new Uint8Array(buffer), { status: 200, headers });
    } catch {
      // Datei fehlt im Speicher: unten aus dem festgehaltenen Stand neu erzeugen.
    }
  }
  const snapshot = version.snapshot as unknown as DocumentData | null;
  if (!snapshot) return new Response("Das Angebot ist im Speicher nicht mehr vorhanden.", { status: 410 });
  return pdfResponse(await renderDocumentPdf(snapshot), `Angebot ${version.quote.number} Version ${version.versionNo}.pdf`, download);
}

function pdfResponse(buffer: Buffer, name: string, download: boolean): Response {
  const headers = fileHeaders({ originalName: name, mimeType: "application/pdf", sizeBytes: buffer.length }, download);
  headers.set("Content-Length", String(buffer.length));
  return new Response(new Uint8Array(buffer), { status: 200, headers });
}
