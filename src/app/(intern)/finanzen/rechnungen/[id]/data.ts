import "server-only";
import { notFound } from "next/navigation";
import { cache } from "react";
import { today } from "@/lib/dates";
import { db } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import { requirePermission } from "@/lib/session";
import { billableScope, invoiceScope } from "../../scope";

/**
 * Eine Rechnung mit allem, was Editor und Belegansicht brauchen. Je Anfrage einmal geladen.
 * Sichtbar nur mit dem Recht „Finanzen ansehen“ und Zugriff auf Kunde und Auftrag; sonst
 * „nicht gefunden“ – auch bei direktem Aufruf der Adresse.
 */
export const loadInvoice = cache(async (id: string) => {
  const user = await requirePermission("finance.view");
  const invoice = await db.invoice.findFirst({
    where: { id, ...invoiceScope(user) },
    include: {
      company: { select: { id: true, name: true, number: true } },
      order: { select: { id: true, number: true, title: true, billingAddressId: true, quote: { select: { id: true, number: true } } } },
      lines: {
        orderBy: { sortOrder: "asc" },
        include: { billableItem: { select: { id: true, kind: true, sourceType: true, sourceId: true, order: { select: { id: true, number: true } } } } },
      },
      relatedInvoice: { select: { id: true, number: true, title: true, type: true, issueDate: true } },
      followUps: { select: { id: true, number: true, title: true, type: true, status: true, grossCents: true, issueDate: true }, orderBy: { createdAt: "asc" } },
      allocations: { include: { payment: true }, orderBy: { createdAt: "asc" } },
      promises: { orderBy: { createdAt: "desc" } },
      reminders: { orderBy: { level: "asc" } },
    },
  });
  if (!invoice) notFound();
  const perms = {
    prepare: hasPermission(user, "finance.prepare"),
    finalize: hasPermission(user, "finance.finalize"),
    publish: hasPermission(user, "finance.finalize") || hasPermission(user, "portal.publish"),
    customers: hasPermission(user, "customers.view"),
    sales: hasPermission(user, "sales.view"),
  };
  return { user, invoice, perms, today: today() };
});

export type InvoiceFile = Awaited<ReturnType<typeof loadInvoice>>;
export type LoadedInvoice = InvoiceFile["invoice"];
export type LoadedLine = LoadedInvoice["lines"][number];

/** Abrechenbare Positionen desselben Kunden, die noch auf keinem gültigen Beleg stehen. */
export async function loadReadyBillables(user: InvoiceFile["user"], companyId: string) {
  return db.billableItem.findMany({
    where: {
      AND: [billableScope(user), { order: { companyId } }],
      status: "READY",
      invoiceLines: { none: { invoice: { status: { in: ["DRAFT", "ISSUED", "PARTIALLY_PAID", "PAID"] }, type: { not: "CANCELLATION" } } } },
    },
    orderBy: [{ order: { number: "asc" } }, { sortOrder: "asc" }],
    include: { order: { select: { id: true, number: true, title: true } } },
    take: 100,
  });
}

/** Belege, auf die sich diese Rechnung bezieht oder die sich auf sie beziehen. */
export async function loadRelations(invoice: LoadedInvoice) {
  const deductedIds = [...new Set(invoice.lines.map((l) => l.deductsInvoiceId).filter((v): v is string => !!v))];
  const changeIds = [...new Set(invoice.lines.map((l) => (l.billableItem?.sourceType === "CHANGE_REQUEST" ? l.billableItem.sourceId : null)).filter((v): v is string => !!v))];
  const [deducted, usedIn, changes, people, files] = await Promise.all([
    deductedIds.length ? db.invoice.findMany({ where: { id: { in: deductedIds } }, select: { id: true, number: true, title: true, netCents: true, issueDate: true } }) : [],
    invoice.status === "DRAFT"
      ? []
      : db.invoiceLine.findMany({
          where: { deductsInvoiceId: invoice.id, invoice: { status: { not: "CANCELLED" }, type: { not: "CANCELLATION" } } },
          select: { invoice: { select: { id: true, number: true, title: true, status: true } } },
        }),
    changeIds.length ? db.changeRequest.findMany({ where: { id: { in: changeIds } }, select: { id: true, number: true, title: true, confirmedAt: true, confirmedByName: true } }) : [],
    db.user.findMany({ where: { id: { in: [invoice.finalizedById, invoice.publishedById, invoice.createdById].filter((v): v is string => !!v) } }, select: { id: true, name: true } }),
    db.fileAsset.findMany({ where: { id: { in: [invoice.pdfFileId, invoice.xmlFileId].filter((v): v is string => !!v) } }, select: { id: true, originalName: true, sizeBytes: true, deletedAt: true } }),
  ]);
  const nameOf = (userId: string | null) => people.find((p) => p.id === userId)?.name ?? null;
  return {
    deducted,
    usedIn: [...new Map(usedIn.map((u) => [u.invoice.id, u.invoice])).values()],
    changes,
    finalizedBy: nameOf(invoice.finalizedById),
    publishedBy: nameOf(invoice.publishedById),
    createdBy: nameOf(invoice.createdById),
    pdfFile: files.find((f) => f.id === invoice.pdfFileId && !f.deletedAt) ?? null,
    xmlFile: files.find((f) => f.id === invoice.xmlFileId && !f.deletedAt) ?? null,
  };
}

/**
 * Protokoll des Belegs: wer hat wann was getan. Ein Stornobeleg entsteht mit dem Storno der
 * Ursprungsrechnung – dessen Eintrag gehört deshalb auch in sein Protokoll.
 */
export async function loadInvoiceLog(invoice: { id: string; type: string; relatedInvoiceId: string | null }) {
  const origin = invoice.type === "CANCELLATION" && invoice.relatedInvoiceId ? [{ entityId: invoice.relatedInvoiceId, action: "invoice.cancelled" }] : [];
  return db.auditLog.findMany({ where: { entityType: "Invoice", OR: [{ entityId: invoice.id }, ...origin] }, orderBy: { at: "desc" }, take: 30, select: { id: true, at: true, actorLabel: true, summary: true } });
}
