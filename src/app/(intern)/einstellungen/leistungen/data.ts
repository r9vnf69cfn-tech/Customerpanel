import "server-only";
import { notFound } from "next/navigation";
import { cache } from "react";
import { today } from "@/lib/dates";
import { db } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import { requirePermission } from "@/lib/session";

/**
 * Akte einer Leistung. Je Anfrage einmal geladen und von Rahmen und Reitern gemeinsam genutzt.
 * Der Katalog gehört zu den Einstellungen: ohne das Recht „Leistungen und Preise ändern“
 * gibt es keinen Zugriff – auch nicht lesend und auch nicht über die direkte Adresse.
 */
export const loadService = cache(async (serviceId: string) => {
  const user = await requirePermission("catalog.manage");
  const service = await db.service.findUnique({
    where: { id: serviceId },
    include: { priceVersions: { orderBy: { validFrom: "asc" } }, template: { select: { id: true, name: true, archivedAt: true } } },
  });
  if (!service) notFound();
  const now = today();
  const current = service.priceVersions.filter((v) => v.validFrom <= now).pop() ?? null;
  const upcoming = service.priceVersions.filter((v) => v.validFrom > now);
  return {
    user,
    service,
    today: now,
    /** Preisfassung, die heute gilt. */
    current,
    /** Geplante Preisfassungen, die früheste zuerst. */
    upcoming,
    perms: {
      margins: hasPermission(user, "finance.margins"),
      sales: hasPermission(user, "sales.view"),
      customers: hasPermission(user, "customers.view"),
      orders: hasPermission(user, "orders.view_all"),
      templates: hasPermission(user, "templates.manage"),
    },
  };
});

export type ServiceFile = Awaited<ReturnType<typeof loadService>>;
