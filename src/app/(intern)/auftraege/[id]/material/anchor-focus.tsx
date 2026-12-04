"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useEffect } from "react";

/**
 * Hebt den Eintrag hervor, auf den die Adresse zeigt (`#material-…`, `#zugang-…`,
 * `#rueckfrage-…`, `#eintrag-…`): Er erhält `data-hash-target`, eingeklappte Bereiche um ihn
 * werden geöffnet und er wird in den sichtbaren Bereich geholt. Das funktioniert auch beim
 * Wechsel innerhalb der Anwendung, bei dem der Browser `:target` nicht neu setzt.
 *
 * `pageParam`: Steht der Eintrag nicht auf der geladenen Seite einer seitenweisen Liste, wird
 * seine Kennung als Parameter übergeben – der Server lädt dann die Seite, auf der er steht.
 */
export function AnchorFocus({ pageParam, prefix }: { pageParam?: string; prefix?: string }) {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const router = useRouter();
  const query = searchParams.toString();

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
      const el = document.getElementById(id);
      if (!el) {
        if (pageParam && prefix && id.startsWith(prefix)) {
          const params = new URLSearchParams(query);
          const wanted = id.slice(prefix.length);
          if (params.get(pageParam) !== wanted) {
            params.set(pageParam, wanted);
            params.delete("seite");
            router.replace(`${pathname}?${params.toString()}#${encodeURIComponent(id)}`);
          }
        }
        return;
      }
      el.setAttribute("data-hash-target", "");
      let opened = false;
      for (let parent = el.parentElement; parent; parent = parent.parentElement) {
        if (parent instanceof HTMLDetailsElement && !parent.open) {
          parent.open = true;
          opened = true;
        }
      }
      if (el instanceof HTMLDetailsElement && !el.open) el.open = true;
      // Nach dem Aufklappen stimmt die Position nicht mehr, zu der der Browser gesprungen ist.
      const rect = el.getBoundingClientRect();
      if (opened || rect.top < 0 || rect.top > window.innerHeight * 0.8) el.scrollIntoView({ block: "start" });
    };
    mark();
    // Verweise der Anwendung auf dieselbe Seite ändern die Adresse ohne `hashchange`.
    let timer: number | undefined;
    const onClick = (event: MouseEvent) => {
      const link = event.target instanceof Element ? event.target.closest("a[href*='#']") : null;
      if (!link) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(mark, 80);
    };
    window.addEventListener("hashchange", mark);
    document.addEventListener("click", onClick);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("hashchange", mark);
      document.removeEventListener("click", onClick);
    };
  }, [pathname, query, pageParam, prefix, router]);

  return null;
}
