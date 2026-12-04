"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import type { SettingsGroup } from "./sections";

/** Seitliche Gliederung der Einstellungen; auf dem Smartphone eine Auswahl. */
export function SettingsNav({ groups }: { groups: SettingsGroup[] }) {
  const pathname = usePathname();
  const router = useRouter();
  const isActive = (href: string) => pathname === href || pathname.startsWith(href + "/");
  const current = groups.flatMap((g) => g.entries).find((e) => isActive(e.href));
  return (
    <>
      <label className="mb-5 block lg:hidden">
        <span className="label mb-1 block">Bereich</span>
        <select className="input" value={current?.href ?? ""} onChange={(event) => router.push(event.target.value)}>
          {!current && <option value="">Bereich wählen</option>}
          {groups.map((group) => (
            <optgroup key={group.title} label={group.title}>
              {group.entries.map((entry) => (
                <option key={entry.href} value={entry.href}>
                  {entry.label}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
      </label>
      <nav aria-label="Einstellungen" className="hidden lg:block">
        {groups.map((group) => (
          <div key={group.title} className="mb-5">
            <p className="label mb-1.5">{group.title}</p>
            <ul>
              {group.entries.map((entry) => {
                const active = isActive(entry.href);
                return (
                  <li key={entry.href}>
                    <Link
                      href={entry.href}
                      aria-current={active ? "page" : undefined}
                      className={`-ml-2.5 block border-l-2 py-1 pl-2 pr-2 text-base ${active ? "border-cobalt font-semibold text-ink" : "border-transparent text-ink-soft hover:text-ink"}`}
                    >
                      {entry.label}
                    </Link>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </nav>
    </>
  );
}
