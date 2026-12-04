"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

/** Unterseiten des Arbeitsbereichs als ruhige Zeile unter den Reitern der Akte. */
export function MetaSubNav({ base, items }: { base: string; items: { path: string; label: string; count?: number; tone?: "warn" | "bad" }[] }) {
  const pathname = usePathname();
  return (
    <nav aria-label="Bereiche in Meta Ads" className="scrollbar-thin -mx-4 mb-6 overflow-x-auto px-4 sm:mx-0 sm:px-0">
      <ul className="flex min-w-max items-center gap-1">
        {items.map((item) => {
          const href = `${base}${item.path}`;
          const active = item.path === "" ? pathname === base || pathname.startsWith(`${base}/motive`) : pathname.startsWith(href);
          return (
            <li key={item.path}>
              <Link href={href} aria-current={active ? "page" : undefined} className={`flex h-7 items-center gap-1.5 rounded-sm px-2.5 text-sm ${active ? "bg-ink text-paper" : "text-ink-soft hover:bg-well"}`}>
                {item.label}
                {item.count ? <span className={`num text-xs ${active ? "text-paper" : item.tone === "bad" ? "text-red" : item.tone === "warn" ? "text-amber" : "text-ink-mute"}`}>{item.count}</span> : null}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
