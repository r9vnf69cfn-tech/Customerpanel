import "server-only";
import { db } from "@/lib/db";
import { ActionError } from "@/lib/errors";
import { storeFile } from "@/lib/storage";
import { logActivity } from "@/server/activity";
import { buildQuoteDocument } from "@/server/documents/build";
import { documentFileName, renderDocumentPdf } from "@/server/documents/pdf";

// Auftragsbestätigung: das Dokument zur bestätigten Angebotsversion mit der Auswahl des Kunden.
// Sie wird je Auftrag einmal erzeugt und danach unverändert aufbewahrt.

export async function ensureOrderConfirmation(orderId: string, actor: { userId: string | null; label: string }) {
  const order = await db.order.findUnique({ where: { id: orderId }, include: { quoteVersion: true } });
  if (!order) throw new ActionError("Der Auftrag wurde nicht gefunden.");
  const existing = await db.fileAsset.findFirst({ where: { orderId, category: "ORDER_CONFIRMATION", deletedAt: null }, orderBy: { createdAt: "asc" } });
  if (existing) return { file: existing, created: false };
  if (!order.quoteVersion) throw new ActionError("Dieser Auftrag ist nicht aus einem Angebot entstanden – eine Auftragsbestätigung gibt es dazu nicht.");
  const selection = Array.isArray(order.quoteVersion.acceptanceSelection) ? (order.quoteVersion.acceptanceSelection as string[]) : null;
  const document = await buildQuoteDocument(db, order.quoteVersion.id, { kind: "ORDER_CONFIRMATION", orderNumber: order.number, selection });
  const pdf = await renderDocumentPdf(document);
  // Zweiter, paralleler Aufruf: lieber die vorhandene Datei zurückgeben als eine zweite ablegen.
  const raced = await db.fileAsset.findFirst({ where: { orderId, category: "ORDER_CONFIRMATION", deletedAt: null } });
  if (raced) return { file: raced, created: false };
  const file = await storeFile({
    name: documentFileName({ title: "Auftragsbestätigung", number: order.number }),
    type: "application/pdf",
    buffer: pdf,
    category: "ORDER_CONFIRMATION",
    visibility: "CLIENT",
    companyId: order.companyId,
    orderId: order.id,
    uploadedByUserId: actor.userId,
    uploaderLabel: actor.label,
    trusted: true,
  });
  await logActivity({ type: "FILE", title: `Auftragsbestätigung ${order.number} bereitgestellt`, orderId: order.id, authorUserId: actor.userId, authorLabel: actor.label, clientVisible: true, linkUrl: `/api/dateien/${file.id}`, linkLabel: "PDF öffnen" });
  return { file, created: true };
}
