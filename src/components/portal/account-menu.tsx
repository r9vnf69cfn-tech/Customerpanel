"use client";

import Link from "next/link";
import { Icon } from "@/components/ui/icons";
import { Menu, menuItemClass } from "@/components/ui/menu";
import { Avatar } from "@/components/ui/person";
import { authClient } from "@/lib/auth-client";

/** Konto und Abmelden. Der Name steht ab Tabletbreite neben dem Kürzel. */
export function AccountMenu({ name, company, email }: { name: string; company: string; email: string | null }) {
  const signOut = async () => {
    await authClient.signOut();
    // Bewusst als vollständiger Seitenwechsel: Nach dem Abmelden bleibt nichts vom Portal im Speicher des Browsers.
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination
    window.location.assign("/anmelden");
  };
  return (
    <Menu
      label={`Konto von ${name}`}
      width="w-64"
      triggerClassName="flex min-w-0 items-center gap-2 rounded-full py-1 pl-1 pr-1 text-base text-ink-soft hover:text-ink sm:pr-2.5"
      trigger={
        <>
          <Avatar name={name} size={30} tone="client" />
          <span className="hidden max-w-[14rem] truncate sm:inline">{name}</span>
          <Icon name="chevron-down" size={12} className="hidden text-ink-mute sm:inline" />
        </>
      }
    >
      <div className="border-b border-line px-2.5 pb-2 pt-1.5">
        <p className="truncate text-base font-semibold">{name}</p>
        <p className="truncate text-xs text-ink-mute">{company}</p>
        {email && <p className="truncate text-xs text-ink-mute">{email}</p>}
      </div>
      <div className="pt-1">
        <Link href="/portal" role="menuitem" className={menuItemClass}>
          <Icon name="home" className="text-ink-mute" /> Übersicht
        </Link>
        <Link href="/portal/konto" role="menuitem" className={menuItemClass}>
          <Icon name="user" className="text-ink-mute" /> Konto und Benachrichtigungen
        </Link>
        <button type="button" role="menuitem" className={menuItemClass} onClick={signOut}>
          <Icon name="logout" className="text-ink-mute" /> Abmelden
        </button>
      </div>
    </Menu>
  );
}
