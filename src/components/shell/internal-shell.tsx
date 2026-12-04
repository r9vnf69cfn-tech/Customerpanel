import type { ReactNode } from "react";
import { TopBar, type NavEntry } from "@/components/shell/top-bar";
import { db } from "@/lib/db";
import { hasPermission, ROLE_LABELS } from "@/lib/permissions";
import type { SessionUser } from "@/lib/session";
import { getAgency } from "@/lib/settings";

/** Welche Bereiche eine Rolle in der Navigation sieht. */
export function navigationFor(user: SessionUser): { main: NavEntry[]; more: NavEntry[] } {
  const main: NavEntry[] = [{ href: "/heute", label: "Heute", icon: "today" }];
  if (hasPermission(user, "sales.view")) main.push({ href: "/vertrieb", label: "Vertrieb", icon: "target" });
  if (hasPermission(user, "customers.view")) main.push({ href: "/kunden", label: "Kunden", icon: "building" });
  main.push({ href: "/auftraege", label: "Aufträge", icon: "folder" });
  main.push({ href: "/kalender", label: "Kalender", icon: "calendar" });
  if (hasPermission(user, "finance.view")) main.push({ href: "/finanzen", label: "Finanzen", icon: "euro" });
  if (hasPermission(user, "reports.clients") || hasPermission(user, "reports.agency")) main.push({ href: "/berichte", label: "Berichte", icon: "chart" });

  const more: NavEntry[] = [];
  if (hasPermission(user, "time.track")) more.push({ href: "/zeiten", label: "Zeiten", icon: "timer" });
  if (hasPermission(user, "support.manage")) more.push({ href: "/support", label: "Support und Pflege", icon: "wrench" });
  if (hasPermission(user, "templates.manage") || hasPermission(user, "catalog.manage")) more.push({ href: "/vorlagen", label: "Vorlagen", icon: "layers" });
  more.push({ href: "/einstellungen", label: "Einstellungen", icon: "sliders" });
  return { main, more };
}

export async function InternalShell({ user, children, tools }: { user: SessionUser; children: ReactNode; tools?: ReactNode }) {
  const [agency, unread] = await Promise.all([getAgency(), db.notification.count({ where: { userId: user.id, readAt: null } })]);
  const { main, more } = navigationFor(user);
  return (
    <div className="min-h-dvh">
      <TopBar
        identity={{ name: agency.name, logoUrl: agency.logoFileId ? `/api/agentur/logo?v=${agency.logoFileId.slice(-6)}` : null }}
        main={main}
        more={more}
        user={{ name: user.name, roleLabel: ROLE_LABELS[user.role], email: user.email }}
        unread={unread}
        testMode={agency.testMode}
        tools={tools}
      />
      <main id="inhalt" className="mx-auto max-w-[92rem] px-4 pb-24 pt-6 lg:px-6 lg:pt-8">
        {children}
      </main>
    </div>
  );
}
