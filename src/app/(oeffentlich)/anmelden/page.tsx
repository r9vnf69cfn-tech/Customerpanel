import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { Brand } from "@/components/ui/brand";
import { db } from "@/lib/db";
import { ROLE_LABELS, type RoleKey } from "@/lib/permissions";
import { getSessionUser } from "@/lib/session";
import { LoginForm } from "./login-form";

export const metadata: Metadata = { title: "Anmelden" };

export default async function LoginPage() {
  const user = await getSessionUser();
  if (user) redirect(user.role === "CLIENT" ? "/portal" : "/heute");

  const agency = await db.agencySettings.findUnique({ where: { id: "agency" }, select: { name: true, logoFileId: true, mailMode: true } });
  const testMode = (process.env.APP_MODE ?? "test") !== "live" || agency?.mailMode !== "LIVE";
  // Demozugänge werden nur im Testbetrieb und nur für die mitgelieferten Beispielkonten angezeigt.
  const demoUsers = testMode
    ? await db.user.findMany({
        where: { email: { endsWith: ".example" }, active: true },
        select: { email: true, name: true, role: true, title: true, contact: { select: { company: { select: { name: true } } } } },
        orderBy: [{ role: "asc" }, { name: "asc" }],
      })
    : [];

  return (
    <main id="inhalt" className="mx-auto grid min-h-dvh max-w-5xl items-center gap-10 px-5 py-10 md:grid-cols-[minmax(0,26rem)_minmax(0,1fr)] md:gap-16 md:px-8">
      <div>
        <Brand identity={{ name: agency?.name ?? "Shield Digital", logoUrl: agency?.logoFileId ? "/api/agentur/logo" : null }} size="lg" />
        <h1 className="statement mt-10 text-4xl">Anmelden</h1>
        <p className="mt-2 text-md text-ink-mute">Agentursoftware und Kundenportal. Der Zugang entsteht über eine Einladung.</p>
        <div className="mt-7">
          <LoginForm
            demoAccounts={demoUsers.map((u) => ({
              email: u.email,
              name: u.name,
              role: ROLE_LABELS[u.role as RoleKey],
              detail: u.contact?.company.name ?? u.title ?? "",
            }))}
          />
        </div>
      </div>
      <aside className="hidden self-stretch border-l border-line pl-16 md:flex md:flex-col md:justify-center" aria-hidden="true">
        <svg viewBox="0 0 24 24" className="h-auto w-full max-w-[19rem]" fill="none">
          <path d="M19 5.5H6.5V12H12" stroke="var(--color-ink)" strokeWidth="0.35" />
          <path d="M12 12h5.5v6.5H5" stroke="var(--color-cobalt)" strokeWidth="0.35" />
          <path d="M19 5.5H6.5V12H12" stroke="var(--color-ink)" strokeWidth="3" opacity="0.06" />
          <path d="M12 12h5.5v6.5H5" stroke="var(--color-cobalt)" strokeWidth="3" opacity="0.1" />
        </svg>
      </aside>
    </main>
  );
}
