import type { Metadata } from "next";
import Link from "next/link";
import type { Prisma } from "@/generated/prisma/client";
import { FilterBar, FilterReset, FilterSearch, FilterSelect } from "@/components/ui/filter-bar";
import { ActionButton, ActionForm, Field, SubmitButton } from "@/components/ui/form";
import { EmptyState, PageHeader, Pagination, Section, State } from "@/components/ui/page";
import { formatInstant } from "@/lib/dates";
import { db } from "@/lib/db";
import { hrefWith, pageParam, param, paramOf, type RawParams } from "@/lib/params";
import { ROLE_DESCRIPTIONS, ROLE_LABELS, type RoleKey } from "@/lib/permissions";
import { requirePermission } from "@/lib/session";
import { getAgency } from "@/lib/settings";
import { invitationState } from "@/server/invitations";
import { INTERNAL_ROLES } from "@/server/users";
import { resendInvitationAction, revokeInvitationAction, saveInvitationDaysAction } from "./actions";
import { InviteDialog } from "./invite-dialog";

export const metadata: Metadata = { title: "Benutzer und Rollen" };

const PAGE_SIZE = 50;
const PATH = "/einstellungen/benutzer";
const ROW = "lg:grid-cols-[minmax(0,1fr)_12rem_10rem_10rem]";

export default async function UsersPage({ searchParams }: { searchParams: Promise<RawParams> }) {
  const viewer = await requirePermission("settings.users");
  const params = await searchParams;
  const q = param(params, "q");
  const role = INTERNAL_ROLES.find((r) => r === param(params, "rolle"));
  const status = paramOf(params, "status", ["aktiv", "deaktiviert", "alle"] as const, "aktiv");
  const page = pageParam(params);
  const now = new Date();

  const where: Prisma.UserWhereInput = {
    AND: [
      { role: role ?? { not: "CLIENT" } },
      status === "alle" ? {} : { active: status === "aktiv" },
      q ? { OR: [{ name: { contains: q, mode: "insensitive" } }, { email: { contains: q, mode: "insensitive" } }, { title: { contains: q, mode: "insensitive" } }] } : {},
    ],
  };
  const [agency, total, users, activeUsers, inactiveCount, invitations, orders] = await Promise.all([
    getAgency(),
    db.user.count({ where }),
    db.user.findMany({
      where,
      orderBy: [{ active: "desc" }, { name: "asc" }],
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      select: { id: true, name: true, email: true, title: true, role: true, active: true, twoFactorEnabled: true, lastSeenAt: true, extraPermissions: true, deniedPermissions: true },
    }),
    db.user.findMany({ where: { role: { not: "CLIENT" }, active: true }, select: { twoFactorEnabled: true } }),
    db.user.count({ where: { role: { not: "CLIENT" }, active: false } }),
    db.invitation.findMany({ where: { role: { not: "CLIENT" }, contactId: null, acceptedAt: null, revokedAt: null }, orderBy: { createdAt: "desc" }, take: 50 }),
    db.order.findMany({ orderBy: { createdAt: "desc" }, take: 200, select: { id: true, number: true, title: true, company: { select: { name: true } } } }),
  ]);
  const inviters = invitations.length ? await db.user.findMany({ where: { id: { in: [...new Set(invitations.map((i) => i.invitedById))] } }, select: { id: true, name: true } }) : [];
  const inviterName = new Map(inviters.map((u) => [u.id, u.name]));
  const passwordOnly = activeUsers.filter((u) => !u.twoFactorEnabled).length;
  const filtered = !!(q || role || status !== "aktiv");
  const invite = (
    <InviteDialog
      roles={INTERNAL_ROLES.map((r) => ({ value: r, label: ROLE_LABELS[r], description: ROLE_DESCRIPTIONS[r] }))}
      orders={orders.map((o) => ({ id: o.id, label: `${o.number} · ${o.title} – ${o.company.name}` }))}
      days={agency.security.invitationDays}
    />
  );

  return (
    <div>
      <PageHeader
        title="Benutzer und Rollen"
        description="Wer in der Agentur arbeitet und was die Person darf. Kundenkontakte erhalten ihren Zugang zum Portal in der jeweiligen Kundenakte."
        actions={invite}
      />

      <FilterBar label="Benutzer filtern" className="mb-2">
        <FilterSearch placeholder="Name, E-Mail oder Funktion" defaultValue={q} />
        <FilterSelect name="rolle" label="Rolle" defaultValue={role} allLabel="Alle Rollen" options={INTERNAL_ROLES.map((r) => ({ value: r, label: ROLE_LABELS[r] }))} />
        <FilterSelect
          name="status"
          label="Konten"
          defaultValue={status === "aktiv" ? "" : status}
          allLabel="Aktive Konten"
          options={[
            { value: "deaktiviert", label: `Deaktivierte Konten (${inactiveCount})` },
            { value: "alle", label: "Alle Konten" },
          ]}
        />
        <FilterReset href={PATH} active={filtered} />
      </FilterBar>
      <p className="mb-4 text-sm text-ink-mute">
        {activeUsers.length} aktive {activeUsers.length === 1 ? "Konto" : "Konten"}
        {passwordOnly > 0 ? ` · ${passwordOnly === activeUsers.length ? "alle melden" : `${passwordOnly} ${passwordOnly === 1 ? "meldet" : "melden"}`} sich nur mit dem Passwort an, ohne zweiten Schritt` : " · alle mit Anmeldung in zwei Schritten"}
      </p>

      {users.length === 0 ? (
        <EmptyState icon="users" title={filtered ? "Kein Konto passt zu dieser Auswahl." : "Noch keine Konten."}>
          {filtered ? "Ändern Sie die Suche oder setzen Sie die Filter zurück." : "Laden Sie die erste Person ein."}
        </EmptyState>
      ) : (
        <>
          <div className={`hidden gap-x-5 border-b border-line-strong pb-1.5 lg:grid ${ROW}`}>
            <span className="label">Person</span>
            <span className="label">Rolle</span>
            <span className="label">Anmeldung</span>
            <span className="label">Zuletzt aktiv</span>
          </div>
          <ul className="border-t border-line-strong lg:border-t-0">
            {users.map((user) => {
              const extras = user.extraPermissions.length;
              const denied = user.deniedPermissions.length;
              return (
                <li key={user.id} className="border-b border-line">
                  <Link href={`${PATH}/${user.id}`} className={`grid gap-x-5 gap-y-0.5 py-2.5 hover:bg-ink/[0.025] focus-visible:bg-ink/[0.025] lg:items-baseline ${ROW} ${user.active ? "" : "text-ink-mute"}`}>
                    <div className="min-w-0">
                      <p className={`font-semibold [overflow-wrap:anywhere] ${user.active ? "text-ink" : ""}`}>
                        {user.name}
                        {user.id === viewer.id && <span className="ml-2 text-sm font-normal text-ink-mute">(Sie)</span>}
                      </p>
                      <p className="text-sm text-ink-mute [overflow-wrap:anywhere]">{[user.title, user.email].filter(Boolean).join(" · ")}</p>
                    </div>
                    <div className="min-w-0 text-sm">
                      <p className="text-ink-soft">{ROLE_LABELS[user.role as RoleKey]}</p>
                      {(extras > 0 || denied > 0) && (
                        <p className="text-xs text-ink-mute">{[extras ? `${extras} ${extras === 1 ? "Zusatzrecht" : "Zusatzrechte"}` : null, denied ? `${denied} entzogen` : null].filter(Boolean).join(" · ")}</p>
                      )}
                    </div>
                    <p className="text-sm text-ink-soft">{!user.active ? <State tone="bad">Deaktiviert</State> : user.twoFactorEnabled ? "in zwei Schritten" : "nur Passwort"}</p>
                    <p className="num text-sm text-ink-mute">
                      <span className="mr-2 lg:hidden">Zuletzt aktiv</span>
                      {user.lastSeenAt ? formatInstant(user.lastSeenAt, agency.timezone) : "noch nie"}
                    </p>
                  </Link>
                </li>
              );
            })}
          </ul>
          <Pagination page={page} pageSize={PAGE_SIZE} total={total} hrefFor={(p) => hrefWith(PATH, params, { seite: p > 1 ? p : null })} />
        </>
      )}

      <Section id="einladungen" title="Offene Einladungen" description="Eine Einladung endet mit der Annahme, mit dem Ablauf oder wenn Sie sie zurückziehen. „Erneut senden“ erstellt einen neuen Link; der alte gilt dann nicht mehr." className="mt-10 scroll-mt-20">
        {invitations.length === 0 ? (
          <p className="border-y border-line py-4 text-sm text-ink-mute">Keine offene Einladung.</p>
        ) : (
          <ul className="border-t border-line-strong">
            {invitations.map((invitation) => {
              const expired = invitationState(invitation, now) === "EXPIRED";
              return (
                <li key={invitation.id} className="grid gap-x-5 gap-y-1 border-b border-line py-2.5 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
                  <div className="min-w-0">
                    <p className="font-medium text-ink [overflow-wrap:anywhere]">
                      {invitation.name ?? invitation.email} <span className="font-normal text-ink-mute">· {ROLE_LABELS[invitation.role as RoleKey]}</span>
                    </p>
                    <p className="text-sm text-ink-mute [overflow-wrap:anywhere]">
                      {invitation.email} · eingeladen von {inviterName.get(invitation.invitedById) ?? "unbekannt"} am {formatInstant(invitation.createdAt, agency.timezone)}
                    </p>
                    <p className="text-sm">
                      {expired ? <State tone="warn">Abgelaufen am {formatInstant(invitation.expiresAt, agency.timezone)}</State> : <span className="text-ink-soft">Link gilt bis {formatInstant(invitation.expiresAt, agency.timezone)}</span>}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-1">
                    <ActionButton action={resendInvitationAction} fields={{ id: invitation.id }} className="btn btn-secondary btn-sm" ariaLabel={`Einladung an ${invitation.email} erneut senden`}>
                      Erneut senden
                    </ActionButton>
                    <ActionButton action={revokeInvitationAction} fields={{ id: invitation.id }} confirm={`Einladung an ${invitation.email} zurückziehen? Der Link gilt danach nicht mehr.`} className="btn btn-quiet btn-sm" ariaLabel={`Einladung an ${invitation.email} zurückziehen`}>
                      Zurückziehen
                    </ActionButton>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        <ActionForm action={saveInvitationDaysAction} className="mt-4 flex flex-wrap items-end gap-x-3 gap-y-2">
          <Field name="days" label="Gültigkeit neuer Einladungen (Tage)" defaultValue={String(agency.security.invitationDays)} inputMode="numeric" maxLength={2} required size="sm" className="w-56" />
          <SubmitButton className="btn btn-secondary btn-sm" pendingLabel="Wird gespeichert …">
            Gültigkeit speichern
          </SubmitButton>
        </ActionForm>
      </Section>

      <Section title="Rollen im Überblick" description="Die Rolle legt die Grundrechte fest. Einzelne Rechte geben oder entziehen Sie am jeweiligen Konto." className="mt-10">
        <dl className="border-t border-line-strong">
          {INTERNAL_ROLES.map((r) => (
            <div key={r} className="grid gap-x-5 border-b border-line py-2 sm:grid-cols-[11rem_minmax(0,1fr)]">
              <dt className="font-medium text-ink">{ROLE_LABELS[r]}</dt>
              <dd className="text-sm text-ink-soft">{ROLE_DESCRIPTIONS[r]}</dd>
            </div>
          ))}
        </dl>
      </Section>
    </div>
  );
}
