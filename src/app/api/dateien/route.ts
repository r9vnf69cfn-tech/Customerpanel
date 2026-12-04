import { NextResponse } from "next/server";
import { getPortalViewer, orderScope, companyScope, portalOrderScope } from "@/lib/access";
import { db } from "@/lib/db";
import { hasPermission, isInternal } from "@/lib/permissions";
import { getSessionUser } from "@/lib/session";
import { storeFile, UploadError, MAX_UPLOAD_BYTES } from "@/lib/storage";

// Nimmt eine Datei entgegen, prüft Berechtigung, Typ und Größe und legt sie im privaten Speicher ab.
// Die fachliche Verknüpfung (Material, Entwurf, Beleg) übernimmt anschließend die jeweilige Aktion.

const CATEGORIES = new Set(["ATTACHMENT", "MATERIAL", "BRIEFING", "DESIGN", "DOCUMENT", "BRAND", "RECEIPT", "HANDOVER", "SCREENSHOT", "REPORT", "CONTENT"]);

function fail(status: number, error: string) {
  return NextResponse.json({ ok: false, error }, { status });
}

export async function POST(request: Request) {
  const user = await getSessionUser();
  if (!user) return fail(401, "Ihre Sitzung ist abgelaufen. Bitte melden Sie sich erneut an.");

  const length = Number(request.headers.get("content-length") ?? 0);
  if (length > MAX_UPLOAD_BYTES + 1024 * 1024) return fail(413, `Die Datei ist zu groß (maximal ${MAX_UPLOAD_BYTES / 1024 / 1024} MB).`);

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return fail(400, "Der Upload wurde unterbrochen. Bitte versuchen Sie es erneut.");
  }
  const file = form.get("file");
  if (!(file instanceof File)) return fail(400, "Es wurde keine Datei übertragen.");
  const orderId = (form.get("orderId") as string | null) || null;
  let companyId = (form.get("companyId") as string | null) || null;
  const categoryRaw = (form.get("category") as string | null) || "ATTACHMENT";
  const category = CATEGORIES.has(categoryRaw) ? categoryRaw : "ATTACHMENT";

  let uploadedByUserId: string | null = null;
  let uploadedByContactId: string | null = null;
  let uploaderLabel = user.name;

  if (isInternal(user)) {
    uploadedByUserId = user.id;
    if (orderId) {
      const order = await db.order.findFirst({ where: { id: orderId, ...orderScope(user) }, select: { companyId: true } });
      if (!order) return fail(403, "Für diesen Auftrag fehlt die Berechtigung.");
      companyId = order.companyId;
    } else if (companyId) {
      // Dateien an der Kundenakte selbst (Markenunterlagen) pflegt nur, wer Kunden bearbeiten darf.
      if (!hasPermission(user, "customers.manage")) return fail(403, "Für Dateien an der Kundenakte fehlt die Berechtigung.");
      const company = await db.company.findFirst({ where: { id: companyId, ...companyScope(user) }, select: { id: true } });
      if (!company) return fail(403, "Für diesen Kunden fehlt die Berechtigung.");
    }
  } else {
    const viewer = await getPortalViewer();
    if (!viewer || viewer.preview) return fail(403, "Für diesen Upload fehlt die Berechtigung.");
    uploadedByContactId = viewer.contactId;
    uploaderLabel = viewer.name;
    companyId = viewer.companyId;
    if (orderId) {
      const order = await db.order.findFirst({ where: { id: orderId, ...portalOrderScope(viewer) }, select: { id: true } });
      if (!order) return fail(403, "Für diesen Auftrag fehlt die Berechtigung.");
    }
  }

  try {
    const buffer = Buffer.from(await file.arrayBuffer());
    const stored = await storeFile({
      name: file.name,
      type: file.type,
      buffer,
      category,
      visibility: "INTERNAL",
      orderId,
      companyId,
      uploadedByUserId,
      uploadedByContactId,
      uploaderLabel,
    });
    return NextResponse.json({ ok: true, file: { id: stored.id, name: stored.originalName, sizeBytes: stored.sizeBytes, mimeType: stored.mimeType } });
  } catch (error) {
    if (error instanceof UploadError) return fail(422, error.message);
    console.error("[Upload fehlgeschlagen]", error);
    return fail(500, "Die Datei konnte nicht gespeichert werden. Bitte versuchen Sie es erneut.");
  }
}
