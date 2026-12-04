import Link from "next/link";
import type { ReactNode } from "react";
import { Brand, type BrandIdentity } from "@/components/ui/brand";
import { ActionButton } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import type { FormActionFn } from "@/lib/action-types";
import { AccountMenu } from "./account-menu";
import { PortalNav } from "./portal-nav";

export interface PortalDestination {
  href: string;
  label: string;
}

interface PortalShellProps {
  identity: BrandIdentity;
  viewer: { name: string; email: string | null; company: string; preview: boolean; previewBy?: string };
  /** Ziele des Portals. Die Zeile erscheint erst ab zwei Zielen – bis dahin führt das Logo zur Übersicht. */
  destinations: PortalDestination[];
  agency: { name: string; phone: string | null; email: string | null; testMode: boolean };
  endPreview: FormActionFn;
  children: ReactNode;
}

/**
 * Rahmen des Kundenportals: ruhig, wenige Ziele, eine Spalte. In der Vorschau eines internen
 * Benutzers steht darüber dauerhaft, wessen Sicht gezeigt wird – und dass nichts geändert wird.
 */
export function PortalShell({ identity, viewer, destinations, agency, endPreview, children }: PortalShellProps) {
  return (
    <div className="flex min-h-dvh flex-col bg-paper text-md">
      {viewer.preview && (
        <div className="sticky top-0 z-40 bg-ink text-paper" role="status">
          <div className="mx-auto flex max-w-5xl flex-wrap items-center gap-x-4 gap-y-1.5 px-4 py-2 sm:px-6">
            <p className="flex min-w-0 flex-1 items-start gap-2 text-sm">
              <Icon name="eye" size={15} className="mt-0.5 flex-none" />
              <span className="min-w-0 [overflow-wrap:anywhere]">
                <span className="font-semibold">Vorschau als {viewer.name}</span> – nur lesend. So sieht {viewer.company} das Portal; Eingaben und Uploads sind gesperrt.
              </span>
            </p>
            <ActionButton action={endPreview} className="btn btn-sm flex-none border-paper/50 text-paper hover:bg-paper/15">
              Vorschau beenden
            </ActionButton>
          </div>
        </div>
      )}
      <header className="border-b border-line">
        <div className="mx-auto flex h-14 max-w-5xl items-center gap-3 px-4 sm:px-6">
          <Brand identity={identity} href="/portal" />
          <div className="ml-auto flex min-w-0 items-center">
            {viewer.preview ? (
              <Link href="/portal/konto" className="btn btn-quiet min-w-0">
                <Icon name="user" className="flex-none text-ink-mute" />
                <span className="truncate">Konto</span>
              </Link>
            ) : (
              <AccountMenu name={viewer.name} company={viewer.company} email={viewer.email} />
            )}
          </div>
        </div>
        {destinations.length > 1 && <PortalNav destinations={destinations} />}
      </header>
      <main id="inhalt" className="mx-auto w-full max-w-5xl flex-1 px-4 pb-16 pt-6 sm:px-6 sm:pt-9">
        {children}
      </main>
      <footer className="border-t border-line">
        <div className="mx-auto flex max-w-5xl flex-wrap items-baseline gap-x-5 gap-y-1 px-4 py-5 text-sm text-ink-mute sm:px-6">
          <span className="font-medium text-ink-soft">{agency.name}</span>
          {agency.phone && (
            <a href={`tel:${agency.phone.replace(/[^\d+]/g, "")}`} className="num hover:text-ink">
              {agency.phone}
            </a>
          )}
          {agency.email && (
            <a href={`mailto:${agency.email}`} className="[overflow-wrap:anywhere] hover:text-ink">
              {agency.email}
            </a>
          )}
          {agency.testMode && <span className="sm:ml-auto">Testbetrieb – es werden keine E-Mails versendet.</span>}
        </div>
      </footer>
    </div>
  );
}
