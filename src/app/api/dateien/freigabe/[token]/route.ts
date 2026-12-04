import { fileHeaders } from "@/lib/files";
import { readStoredFile } from "@/lib/storage";
import { redeemDownloadGrant } from "@/server/files";

// Abruf über einen Downloadlink – ohne Anmeldung, allein über das Kennzeichen in der Adresse.
// Jeder Abruf wird serverseitig geprüft und gezählt: Ablauf, Widerruf und Höchstzahl gelten
// bei jedem einzelnen Aufruf. Ausgeliefert wird nur auf ausdrückliche Bestätigung (POST) von
// der Seite /download/…, damit Vorschauen und Suchroboter keinen Abruf verbrauchen.
export async function POST(_request: Request, ctx: { params: Promise<{ token: string }> }) {
  const { token } = await ctx.params;
  const file = await redeemDownloadGrant(token);
  // Gilt der Link nicht (mehr), erklärt die Seite den Grund – hier wird nichts ausgeliefert.
  if (!file) return new Response(null, { status: 303, headers: { Location: `/download/${encodeURIComponent(token)}`, "Cache-Control": "no-store" } });

  let buffer: Buffer;
  try {
    buffer = await readStoredFile(file.storageKey);
  } catch {
    return new Response("Die Datei ist im Speicher nicht mehr vorhanden.", { status: 410, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  }
  const headers = fileHeaders(file, true);
  headers.delete("Accept-Ranges");
  headers.set("Content-Length", String(buffer.length));
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Robots-Tag", "noindex, nofollow");
  return new Response(new Uint8Array(buffer), { status: 200, headers });
}
