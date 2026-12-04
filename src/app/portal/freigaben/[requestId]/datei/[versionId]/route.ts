import { getPortalViewer } from "@/lib/access";
import { proofFileResponse, proofPageResponse } from "@/server/proof-files";
import { portalProofFile } from "../../../data";

const notFound = () => new Response("Nicht gefunden", { status: 404 });

// Datei einer vorgelegten Entwurfsversion für das Kundenportal: das Original (Bild, Video mit
// Teilabrufen, Download), mit `?seite=N` das Bild einer PDF-Seite oder mit `?bild=<Kommentar>` der
// Screenshot eines sichtbaren Kommentars. Geprüft wird bei jedem Abruf: Der Betrachter sieht den
// Auftrag im Portal, die Version gehört zu einem Ergebnis dieser Freigabe und wurde dem Kunden
// vorgelegt. Interne Zwischenstände, fremde Freigaben und unbekannte Adressen antworten gleich (404).
export async function GET(request: Request, ctx: { params: Promise<{ requestId: string; versionId: string }> }) {
  const { requestId, versionId } = await ctx.params;
  const viewer = await getPortalViewer();
  if (!viewer) return new Response("Nicht angemeldet", { status: 401 });

  const query = new URL(request.url).searchParams;
  const screenshotOf = query.get("bild");
  const file = await portalProofFile(viewer, requestId, versionId, screenshotOf);
  if (!file) return notFound();

  const page = query.get("seite");
  if (page !== null && screenshotOf === null) return proofPageResponse(file, Number(page));
  return proofFileResponse(request, file, { download: query.get("download") === "1" });
}
