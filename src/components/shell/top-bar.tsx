"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Brand, type BrandIdentity } from "@/components/ui/brand";
import { Icon, type IconName } from "@/components/ui/icons";
import { Menu, menuItemClass } from "@/components/ui/menu";
import { authClient } from "@/lib/auth-client";

export interface NavEntry {
  href: string;
  label: string;
  icon: IconName;
}

interface TopBarProps {
  identity: BrandIdentity;
  main: NavEntry[];
  more: NavEntry[];
  user: { name: string; roleLabel: string; email: string };
  unread: number;
  testMode: boolean;
  tools: React.ReactNode;
}

function isActive(pathname: string, href: string): boolean {
  return pathname === href || pathname.startsWith(href + "/");
}

export function TopBar({ identity, main, more, user, unread, testMode, tools }: TopBarProps) {
  const pathname = usePathname();
  const initials = user.name
    .split(/\s+/)
    .map((part) => part[0])
    .slice(0, 2)
    .join("")
    .toUpperCase();

  const signOut = async () => {
    await authClient.signOut();
    // Bewusst als vollständiger Seitenwechsel: Der Rahmen wird mit der neuen Sitzung frisch geladen.
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination
    window.location.assign("/anmelden");
  };

  return (
    <header className="sticky top-0 z-40 border-b border-line bg-paper/95 backdrop-blur-[2px]">
      {testMode && (
        <div className="border-b border-amber-line bg-amber-wash px-4 py-1 text-center text-xs text-amber">
          <span className="font-semibold">Testbetrieb.</span> E-Mails werden nicht versendet, sondern im{" "}
          <Link href="/einstellungen/testpostfach" className="underline underline-offset-2">
            Testpostfach
          </Link>{" "}
          gesammelt.
        </div>
      )}
      <div className="mx-auto flex h-[3.25rem] max-w-[92rem] items-center gap-4 px-4 lg:px-6">
        <Brand identity={identity} href="/heute" />
        <nav aria-label="Hauptnavigation" className="ml-4 hidden h-full lg:block">
          <ul className="flex h-full items-stretch gap-5">
            {main.map((entry) => {
              const active = isActive(pathname, entry.href);
              return (
                <li key={entry.href} className="flex">
                  <Link
                    href={entry.href}
                    aria-current={active ? "page" : undefined}
                    className={`relative flex items-center text-base transition-colors ${active ? "font-semibold text-ink" : "text-ink-mute hover:text-ink"}`}
                  >
                    {entry.label}
                    {active && <span className="absolute inset-x-0 -bottom-px h-0.5 bg-cobalt" aria-hidden="true" />}
                  </Link>
                </li>
              );
            })}
          </ul>
        </nav>
        <div className="ml-auto flex items-center gap-1">
          {tools}
          <Link href="/eingang" className="btn btn-quiet btn-icon relative" aria-label={unread > 0 ? `Eingang, ${unread} ungelesen` : "Eingang"} title="Eingang">
            <Icon name="inbox" />
            {unread > 0 && (
              <span className="num absolute -right-0.5 -top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-cobalt px-1 text-[10px] font-semibold leading-none text-white">
                {unread > 99 ? "99+" : unread}
              </span>
            )}
          </Link>
          {more.length > 0 && (
            <Menu trigger={<Icon name="sliders" />} triggerClassName="btn btn-quiet btn-icon" label="Weitere Bereiche">
              {more.map((entry) => (
                <Link key={entry.href} href={entry.href} role="menuitem" className={menuItemClass}>
                  <Icon name={entry.icon} className="text-ink-mute" />
                  {entry.label}
                </Link>
              ))}
            </Menu>
          )}
          <Menu
            trigger={<span className="flex h-7 w-7 items-center justify-center rounded-full bg-ink text-xs font-semibold text-paper">{initials}</span>}
            triggerClassName="ml-1 rounded-full"
            label={`Konto von ${user.name}`}
          >
            <div className="border-b border-line px-2.5 pb-2 pt-1.5">
              <p className="truncate text-base font-semibold">{user.name}</p>
              <p className="truncate text-xs text-ink-mute">
                {user.roleLabel} · {user.email}
              </p>
            </div>
            <div className="pt-1">
              <Link href="/einstellungen/konto" role="menuitem" className={menuItemClass}>
                <Icon name="user" className="text-ink-mute" /> Mein Konto
              </Link>
              <button type="button" role="menuitem" className={menuItemClass} onClick={signOut}>
                <Icon name="logout" className="text-ink-mute" /> Abmelden
              </button>
            </div>
          </Menu>
        </div>
      </div>
      {/* Schmale Bildschirme: Hauptnavigation als scrollbare Zeile */}
      <nav aria-label="Hauptnavigation" className="scrollbar-thin overflow-x-auto border-t border-line lg:hidden">
        <ul className="flex min-w-max gap-5 px-4">
          {main.map((entry) => {
            const active = isActive(pathname, entry.href);
            return (
              <li key={entry.href}>
                <Link
                  href={entry.href}
                  aria-current={active ? "page" : undefined}
                  className={`flex h-10 items-center border-b-2 text-base ${active ? "border-cobalt font-semibold text-ink" : "border-transparent text-ink-mute"}`}
                >
                  {entry.label}
                </Link>
              </li>
            );
          })}
        </ul>
      </nav>
    </header>
  );
}
