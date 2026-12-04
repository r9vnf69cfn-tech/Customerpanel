import { db } from "@/lib/db";
import { readStoredFile } from "@/lib/storage";

// Das Agenturlogo ist öffentlich (Anmeldeseite, E-Mails). Es wird nur ausgeliefert,
// wenn es in den Einstellungen als Logo hinterlegt ist.
export async function GET() {
  const agency = await db.agencySettings.findUnique({ where: { id: "agency" }, select: { logoFileId: true } });
  if (!agency?.logoFileId) return new Response("Kein Logo hinterlegt", { status: 404 });
  const file = await db.fileAsset.findUnique({ where: { id: agency.logoFileId } });
  if (!file || !["image/png", "image/jpeg"].includes(file.mimeType)) return new Response("Kein Logo hinterlegt", { status: 404 });
  try {
    const buffer = await readStoredFile(file.storageKey);
    return new Response(new Uint8Array(buffer), {
      headers: { "Content-Type": file.mimeType, "Cache-Control": "public, max-age=300", "X-Content-Type-Options": "nosniff" },
    });
  } catch {
    return new Response("Kein Logo hinterlegt", { status: 404 });
  }
}
