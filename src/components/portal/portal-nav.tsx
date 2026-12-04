"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

/** Ziele des Portals als ruhige Zeile unter dem Kopf; auf schmalen Bildschirmen waagerecht rollbar. */
export function PortalNav({ destinations }: { destinations: { href: string; label: string }[] }) {
  const pathname = usePathname();
  return (
    <nav aria-label="Bereiche" className="scrollbar-thin overflow-x-auto border-t border-line">
      <ul className="mx-auto flex min-w-max max-w-5xl gap-6 px-4 sm:px-6">
        {destinations.map((d) => {
          const active = d.href === "/portal" ? pathname === "/portal" || pathname.startsWith("/portal/auftraege") : pathname === d.href || pathname.startsWith(`${d.href}/`);
          return (
            <li key={d.href}>
              <Link href={d.href} aria-current={active ? "page" : undefined} className={`-mb-px flex h-11 items-center border-b-2 ${active ? "border-cobalt font-semibold text-ink" : "border-transparent text-ink-mute hover:text-ink"}`}>
                {d.label}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
