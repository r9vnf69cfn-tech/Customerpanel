"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

export interface TabItem {
  href: string;
  label: string;
  /** Kleine Zahl hinter dem Reiter, z. B. offene Punkte. */
  count?: number;
  /** Markiert den Reiter auch auf Unterseiten als aktiv. */
  exact?: boolean;
  tone?: "warn" | "bad";
}

/** Reiter mit stabilen Adressen. Auf schmalen Bildschirmen horizontal scrollbar. */
export function NavTabs({ items, label }: { items: TabItem[]; label: string }) {
  const pathname = usePathname();
  return (
    <nav aria-label={label} className="scrollbar-thin -mx-4 overflow-x-auto border-b border-line px-4 sm:mx-0 sm:px-0">
      <ul className="flex min-w-max gap-5">
        {items.map((item) => {
          const active = item.exact ? pathname === item.href : pathname === item.href || pathname.startsWith(item.href + "/");
          return (
            <li key={item.href}>
              <Link
                href={item.href}
                aria-current={active ? "page" : undefined}
                className={`relative -mb-px flex h-10 items-center gap-1.5 border-b-2 text-base transition-colors ${
                  active ? "border-cobalt font-semibold text-ink" : "border-transparent text-ink-mute hover:text-ink"
                }`}
              >
                {item.label}
                {item.count !== undefined && item.count > 0 && (
                  <span
                    className={`num text-xs font-semibold ${item.tone === "bad" ? "text-red" : item.tone === "warn" ? "text-amber" : "text-ink-mute"}`}
                    aria-label={`${item.count} offen`}
                  >
                    {item.count}
                  </span>
                )}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
