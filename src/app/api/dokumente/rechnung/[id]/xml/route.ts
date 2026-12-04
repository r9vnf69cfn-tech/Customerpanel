import { db } from "@/lib/db";
import { fileHeaders } from "@/lib/files";
import { readStoredFile } from "@/lib/storage";
import { invoiceForDownload } from "../../access";

// E-Rechnung (XRechnung, XML) einer ausgestellten Rechnung. Die Datei entsteht bei der
// Ausstellung und nur, wenn die Pflichtangaben vollständig waren; sie wird nie nachträglich
// aus aktuellen Daten neu erzeugt.
export async function GET(request: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const access = await invoiceForDownload(request, id);
  if (access instanceof Response) return access;
  const { invoice } = access;
  if (invoice.status === "DRAFT" || !invoice.xmlFileId) return new Response("Zu diesem Beleg liegt keine E-Rechnung vor.", { status: 404 });

  const file = await db.fileAsset.findUnique({ where: { id: invoice.xmlFileId } });
  if (!file || file.deletedAt) return new Response("Zu diesem Beleg liegt keine E-Rechnung vor.", { status: 404 });
  let buffer: Buffer;
  try {
    buffer = await readStoredFile(file.storageKey);
  } catch {
    return new Response("Die Datei ist im Speicher nicht mehr vorhanden.", { status: 410 });
  }
  const headers = fileHeaders(file, true);
  headers.set("Content-Length", String(buffer.length));
  return new Response(new Uint8Array(buffer), { status: 200, headers });
}
