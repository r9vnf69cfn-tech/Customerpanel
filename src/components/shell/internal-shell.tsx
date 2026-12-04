import type { ReactNode } from "react";
import type { CaptureKind } from "@/components/shell/capture-kinds";
import { CommandPalette, type PaletteLink } from "@/components/shell/command-palette";
import { QuickCapture } from "@/components/shell/quick-capture";
import { TimerChip } from "@/components/shell/timer-chip";
import { TopBar, type NavEntry } from "@/components/shell/top-bar";
import { isoDay, today } from "@/lib/dates";
import { db } from "@/lib/db";
import { hasPermission, ROLE_LABELS } from "@/lib/permissions";
import type { SessionUser } from "@/lib/session";
import { getAgency } from "@/lib/settings";
import { runningTimer, timerMinutes } from "@/server/time";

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

/** Was eine Rolle über die Schnellerfassung anlegen darf. Die Aktionen prüfen dasselbe noch einmal. */
export function captureKindsFor(user: SessionUser): CaptureKind[] {
  const kinds: CaptureKind[] = ["call", "task"];
  if (hasPermission(user, "time.track")) kinds.push("time");
  kinds.push("request");
  if (hasPermission(user, "finance.prepare")) kinds.push("expense");
  if (hasPermission(user, "finance.finalize")) kinds.push("payment");
  return kinds;
}

export async function InternalShell({ user, children }: { user: SessionUser; children: ReactNode }) {
  const [agency, unread, timer] = await Promise.all([
    getAgency(),
    db.notification.count({ where: { userId: user.id, readAt: null } }),
    // Die eigene laufende Zeitmessung bleibt auf jeder Seite sichtbar und stoppbar.
    hasPermission(user, "time.track") ? runningTimer(db, user.id) : null,
  ]);
  const { main, more } = navigationFor(user);
  const captures = captureKindsFor(user);
  const links: PaletteLink[] = [
    ...main,
    ...more,
    { href: "/eingang", label: "Eingang", icon: "inbox", keywords: "benachrichtigungen postfach" },
    { href: "/assistent", label: "Assistent", icon: "sparkle", keywords: "versprochen zusagen gespräch vorbereiten notizen startklar prüfung vorlage" },
    { href: "/einstellungen/konto", label: "Mein Konto", icon: "user", keywords: "passwort anmeldung profil" },
  ];
  return (
    <div className="min-h-dvh">
      <TopBar
        identity={{ name: agency.name, logoUrl: agency.logoFileId ? `/api/agentur/logo?v=${agency.logoFileId.slice(-6)}` : null }}
        main={main}
        more={more}
        user={{ name: user.name, roleLabel: ROLE_LABELS[user.role], email: user.email }}
        unread={unread}
        testMode={agency.testMode}
        tools={
          <>
            {timer?.startedAt && (
              <TimerChip
                key={timer.id}
                startedAt={timer.startedAt.toISOString()}
                elapsedMinutes={timerMinutes(timer.startedAt)}
                label={[timer.description, timer.order?.number].filter(Boolean).join(" · ") || "ohne Beschreibung"}
              />
            )}
            <CommandPalette links={links} captures={captures} />
            <QuickCapture kinds={captures} today={isoDay(today())} userId={user.id} />
          </>
        }
      />
      <main id="inhalt" className="mx-auto max-w-[92rem] px-4 pb-24 pt-6 lg:px-6 lg:pt-8">
        {children}
      </main>
    </div>
  );
}
