import "server-only";
import { db } from "@/lib/db";
import { companyScope, orderScope, portalOrderScope, type PortalViewer } from "@/lib/access";
import { hasPermission } from "@/lib/permissions";
import type { SessionUser } from "@/lib/session";

// Wer darf welche Datei sehen? Diese Prüfung gilt für Vorschau und Download gleichermaßen.

const FINANCE_CATEGORIES = new Set(["INVOICE_PDF", "EINVOICE", "RECEIPT", "QUOTE_PDF", "EXPORT"]);

export interface FileForAccess {
  id: string;
  category: string;
  visibility: "INTERNAL" | "CLIENT";
  publishedAt: Date | null;
  companyId: string | null;
  orderId: string | null;
  uploadedByUserId: string | null;
  uploadedByContactId: string | null;
  deletedAt: Date | null;
}

export async function canUserViewFile(user: SessionUser, file: FileForAccess): Promise<boolean> {
  if (file.deletedAt) return false;
  if (user.role === "CLIENT") return false;
  if (file.category === "AGENCY_LOGO") return true;
  if (FINANCE_CATEGORIES.has(file.category)) {
    if (file.category === "EXPORT") return hasPermission(user, "data.export") && file.uploadedByUserId === user.id;
    if (file.category === "QUOTE_PDF") return hasPermission(user, "sales.view") || hasPermission(user, "finance.view");
    return hasPermission(user, "finance.view");
  }
  // Die Auftragsbestätigung nennt Preise: intern nur mit Finanz- oder Vertriebsrecht.
  if (file.category === "ORDER_CONFIRMATION" && !hasPermission(user, "finance.view") && !hasPermission(user, "sales.view")) return false;
  if (file.orderId) {
    const order = await db.order.findFirst({ where: { id: file.orderId, ...orderScope(user) }, select: { id: true } });
    return !!order;
  }
  if (file.companyId) {
    const company = await db.company.findFirst({ where: { id: file.companyId, ...companyScope(user) }, select: { id: true } });
    return !!company;
  }
  return file.uploadedByUserId === user.id || hasPermission(user, "settings.agency");
}

export async function canViewerViewFile(viewer: PortalViewer, file: FileForAccess): Promise<boolean> {
  if (file.deletedAt) return false;
  if (file.category === "AGENCY_LOGO") return true;
  if (FINANCE_CATEGORIES.has(file.category)) return false; // Belege laufen über eigene, gesondert geprüfte Routen
  if (file.uploadedByContactId && file.uploadedByContactId === viewer.contactId) return true;
  if (file.visibility !== "CLIENT" || !file.publishedAt) return false;
  if (file.orderId) {
    // Die Auftragsbestätigung nennt Preise: im Portal nur für Kontakte, die über Budget entscheiden
    // oder Rechnungen erhalten – nicht für jeden, der Material liefert.
    const priced = file.category === "ORDER_CONFIRMATION";
    const order = await db.order.findFirst({
      where: {
        AND: [
          { id: file.orderId },
          portalOrderScope(viewer),
          priced ? { contacts: { some: { contactId: viewer.contactId, portalAccess: true, OR: [{ canApproveBudget: true }, { receivesInvoices: true }] } } } : {},
        ],
      },
      select: { id: true },
    });
    return !!order;
  }
  if (file.category === "ORDER_CONFIRMATION") return false;
  return file.companyId === viewer.companyId;
}

export function fileUrl(id: string, opts: { download?: boolean } = {}): string {
  return `/api/dateien/${id}${opts.download ? "?download=1" : ""}`;
}

const INLINE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif", "application/pdf", "video/mp4", "video/webm", "video/quicktime"]);

/** Antwort-Header für die Auslieferung einer gespeicherten Datei. */
export function fileHeaders(file: { originalName: string; mimeType: string; sizeBytes: number }, download: boolean): Headers {
  const inline = !download && INLINE_TYPES.has(file.mimeType);
  const encoded = encodeURIComponent(file.originalName).replace(/['()]/g, escape);
  const ascii = file.originalName.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "'");
  return new Headers({
    "Content-Type": file.mimeType,
    "Content-Disposition": `${inline ? "inline" : "attachment"}; filename="${ascii}"; filename*=UTF-8''${encoded}`,
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    // Hochgeladene Inhalte dürfen im Browser nichts ausführen.
    "Content-Security-Policy": "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; sandbox",
    "Accept-Ranges": "bytes",
  });
}
