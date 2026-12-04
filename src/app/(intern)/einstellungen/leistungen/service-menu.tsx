"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTransition } from "react";
import { Spinner } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { Menu, menuItemClass } from "@/components/ui/menu";
import { toast } from "@/components/ui/toast";
import type { ActionResult, FormActionFn } from "@/lib/action-types";
import { archiveServiceAction, duplicateServiceAction, restoreServiceAction } from "./actions";

/**
 * Weitere Aktionen zu einer Leistung: duplizieren, archivieren, wiederherstellen.
 * In der Katalogliste als „…“ je Zeile, in der Akte als beschriftete Schaltfläche.
 */
export function ServiceMenu({ serviceId, name, archived, variant = "row" }: { serviceId: string; name: string; archived: boolean; variant?: "row" | "file" }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();

  const run = (action: FormActionFn, question?: string) => {
    if (pending) return;
    if (question && !window.confirm(question)) return;
    const formData = new FormData();
    formData.set("serviceId", serviceId);
    startTransition(async () => {
      let result: ActionResult;
      try {
        result = await action(null, formData);
      } catch {
        result = { ok: false, error: "Die Aktion konnte nicht übertragen werden. Bitte versuchen Sie es erneut." };
      }
      if (!result) return;
      if (!result.ok) {
        toast.error(result.error);
        return;
      }
      if (result.message) toast.ok(result.message);
      const href = (result.data as { href?: string } | undefined)?.href;
      if (href) router.push(href);
    });
  };

  return (
    <Menu
      label={`Weitere Aktionen für ${name}`}
      trigger={
        variant === "file" ? (
          <>
            {pending ? <Spinner size={13} /> : <Icon name="more" size={14} />} Weitere Aktionen
          </>
        ) : pending ? (
          <Spinner size={13} />
        ) : (
          <Icon name="more" size={15} />
        )
      }
      triggerClassName={variant === "file" ? "btn btn-quiet btn-sm" : "btn btn-quiet btn-sm btn-icon"}
    >
      {variant === "row" && !archived && (
        <Link href={`/einstellungen/leistungen/${serviceId}/preis`} role="menuitem" className={menuItemClass}>
          <Icon name="euro" size={14} /> Preis ändern
        </Link>
      )}
      <button type="button" role="menuitem" className={menuItemClass} onClick={() => run(duplicateServiceAction)}>
        <Icon name="copy" size={14} /> Duplizieren
      </button>
      {archived ? (
        <button type="button" role="menuitem" className={menuItemClass} onClick={() => run(restoreServiceAction)}>
          <Icon name="refresh" size={14} /> Wiederherstellen
        </button>
      ) : (
        <button
          type="button"
          role="menuitem"
          className={menuItemClass}
          onClick={() =>
            run(
              archiveServiceAction,
              `„${name}“ archivieren?\n\nDie Leistung lässt sich dann nicht mehr in neue Angebote einfügen und wird aus Paketen entfernt. Bestehende Angebote, Aufträge und Belege bleiben unverändert. Sie können die Leistung jederzeit wiederherstellen.`,
            )
          }
        >
          <Icon name="archive" size={14} /> Archivieren
        </button>
      )}
    </Menu>
  );
}
