"use client";

import { usePathname } from "next/navigation";
import { useEffect } from "react";

/**
 * Markiert das Element, auf das die Adresse zeigt (`#material-…`, `#zugang-…`, `#rueckfrage-…`),
 * mit `data-hash-target` – auch beim Wechsel innerhalb des Portals, bei dem der Browser
 * `:target` nicht neu setzt. Die Ansichten heben den markierten Eintrag ruhig hervor.
 */
export function HashTarget() {
  const pathname = usePathname();
  useEffect(() => {
    const mark = () => {
      document.querySelectorAll("[data-hash-target]").forEach((el) => el.removeAttribute("data-hash-target"));
      let id = window.location.hash.slice(1);
      try {
        id = decodeURIComponent(id);
      } catch {
        /* Adresse unverändert verwenden */
      }
      if (!id) return;
      document.getElementById(id)?.setAttribute("data-hash-target", "");
    };
    mark();
    window.addEventListener("hashchange", mark);
    return () => window.removeEventListener("hashchange", mark);
  }, [pathname]);
  return null;
}
