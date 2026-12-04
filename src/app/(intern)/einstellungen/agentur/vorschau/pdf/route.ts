import { hasPermission, isInternal } from "@/lib/permissions";
import { getSessionUser } from "@/lib/session";
import { renderDocumentPdf } from "@/server/documents/pdf";
import { loadAgencyState, sampleDocument } from "@/server/settings";

// Beispielbeleg als PDF – mit dem Entwurf der Agenturdaten, falls es einen gibt.
// Nur mit dem Recht „Agentureinstellungen ändern“; gespeichert wird nichts.
export async function GET(request: Request) {
  const user = await getSessionUser();
  if (!user) return new Response("Nicht angemeldet", { status: 401 });
  if (!isInternal(user) || !hasPermission(user, "settings.agency")) return new Response("Für diese Vorschau fehlt die Berechtigung.", { status: 403 });
  const quote = new URL(request.url).searchParams.get("beleg") === "angebot";
  const state = await loadAgencyState();
  const doc = await sampleDocument(state.preview, quote ? "QUOTE" : "INVOICE");
  const pdf = await renderDocumentPdf(doc);
  return new Response(new Uint8Array(pdf), {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `inline; filename="Beispiel-${quote ? "Angebot" : "Rechnung"}.pdf"`,
      "Cache-Control": "private, no-store",
    },
  });
}
