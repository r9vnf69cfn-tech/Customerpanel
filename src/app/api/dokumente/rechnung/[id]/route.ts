import { db } from "@/lib/db";
import { fileHeaders } from "@/lib/files";
import { readStoredFile } from "@/lib/storage";
import { buildInvoiceDocument } from "@/server/documents/build";
import { documentFileName, renderDocumentPdf } from "@/server/documents/pdf";
import type { InvoiceSnapshot } from "@/server/documents/types";
import { invoiceForDownload } from "../access";

// PDF einer Rechnung. Ausgestellte Belege kommen unverändert aus dem privaten Speicher – so, wie
// sie bei der Ausstellung festgehalten wurden. Entwürfe werden nur intern und nur als Vorschau
// mit Wasserzeichen erzeugt.
export async function GET(request: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const access = await invoiceForDownload(request, id);
  if (access instanceof Response) return access;
  const { invoice, internal } = access;
  const download = new URL(request.url).searchParams.get("download") === "1";

  if (invoice.status === "DRAFT") {
    if (!internal) return new Response("Nicht gefunden", { status: 404 });
    const preview = await buildInvoiceDocument(db, invoice.id, { watermark: "Entwurf" });
    return pdfResponse(await renderDocumentPdf(preview.document), documentFileName(preview.document), download);
  }

  const file = invoice.pdfFileId ? await db.fileAsset.findUnique({ where: { id: invoice.pdfFileId } }) : null;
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
  const snapshot = invoice.snapshot as unknown as InvoiceSnapshot | null;
  if (!snapshot?.document) return new Response("Der Beleg ist im Speicher nicht mehr vorhanden.", { status: 410 });
  return pdfResponse(await renderDocumentPdf(snapshot.document), documentFileName(snapshot.document), download);
}

function pdfResponse(buffer: Buffer, name: string, download: boolean): Response {
  const headers = fileHeaders({ originalName: name, mimeType: "application/pdf", sizeBytes: buffer.length }, download);
  headers.set("Content-Length", String(buffer.length));
  return new Response(new Uint8Array(buffer), { status: 200, headers });
}
