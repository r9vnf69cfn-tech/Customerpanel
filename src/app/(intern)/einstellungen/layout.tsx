import type { Metadata } from "next";
import type { ReactNode } from "react";
import { requireStaff } from "@/lib/session";
import { visibleSettings } from "./sections";
import { SettingsNav } from "./settings-nav";

export const metadata: Metadata = { title: "Einstellungen" };

export default async function SettingsLayout({ children }: { children: ReactNode }) {
  const user = await requireStaff();
  return (
    <div className="grid gap-x-12 lg:grid-cols-[13.5rem_minmax(0,1fr)]">
      <aside className="lg:border-r lg:border-line lg:pr-6">
        <p className="mb-5 hidden text-2xl font-semibold lg:block">Einstellungen</p>
        <SettingsNav groups={visibleSettings(user)} />
      </aside>
      <div className="min-w-0">{children}</div>
    </div>
  );
}
