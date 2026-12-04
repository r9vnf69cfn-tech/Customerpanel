import { orderScope } from "@/lib/access";
import { db } from "@/lib/db";
import { isInternal } from "@/lib/permissions";
import { getSessionUser } from "@/lib/session";
import { proofFileResponse, proofPageResponse } from "@/server/proof-files";

const notFound = () => new Response("Nicht gefunden", { status: 404 });

// Datei einer Entwurfsversion für den Betrachter der Agentur: das Original (Bild, Video mit
// Teilabrufen, Download) oder mit `?seite=N` das Bild einer PDF-Seite. Geprüft wird bei jedem
// Abruf: angemeldet, intern, und der Auftrag dieser Version liegt im Sichtbereich des Benutzers.
// Fehlende Berechtigung und unbekannte Versionen sind von außen nicht unterscheidbar (404).
export async function GET(request: Request, ctx: { params: Promise<{ id: string; versionId: string }> }) {
  const { id, versionId } = await ctx.params;
  const user = await getSessionUser();
  if (!user) return new Response("Nicht angemeldet", { status: 401 });
  if (!isInternal(user)) return notFound();

  const version = await db.proofVersion.findFirst({
    where: { id: versionId, proof: { orderId: id, order: orderScope(user) } },
    select: { file: { select: { storageKey: true, originalName: true, mimeType: true, sizeBytes: true, sha256: true, deletedAt: true } } },
  });
  if (!version?.file || version.file.deletedAt) return notFound();

  const query = new URL(request.url).searchParams;
  const page = query.get("seite");
  if (page !== null) return proofPageResponse(version.file, Number(page));
  return proofFileResponse(request, version.file, { download: query.get("download") === "1" });
}
