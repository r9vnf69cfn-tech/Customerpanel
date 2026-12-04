import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ActionButton, ActionForm, CheckField, Field, SelectField, SubmitButton } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { PageHeader, Section, State } from "@/components/ui/page";
import { formatInstant } from "@/lib/dates";
import { db } from "@/lib/db";
import { formatHoursDecimal, formatMoneyPlain } from "@/lib/money";
import { hasPermission, PERMISSIONS, ROLE_DESCRIPTIONS, ROLE_LABELS, ROLE_PERMISSIONS, type Permission, type RoleKey } from "@/lib/permissions";
import { requirePermission } from "@/lib/session";
import { getAgency } from "@/lib/settings";
import { FREELANCER_EXTRAS, INTERNAL_ROLES } from "@/server/users";
import { AuditEntries, loadAuditContext } from "../../protokoll/entries";
import { changeRoleAction, deactivateAction, grantOrderAction, reactivateAction, resetTwoFactorAction, revokeOrderAction, savePermissionsAction, saveProfileAction } from "../actions";

export const metadata: Metadata = { title: "Benutzerkonto" };

const PATH = "/einstellungen/benutzer";
const HISTORY = 30;

/**
 * Ein internes Konto: Angaben, Rolle, gezielte Zusatz- und Entzugsrechte mit ihrer Wirkung,
 * Freischaltung von Freelancern, Anmeldung, Sperre und die Historie aller Änderungen.
 */
export default async function UserPage({ params }: { params: Promise<{ id: string }> }) {
  const viewer = await requirePermission("settings.users");
  const { id } = await params;
  const user = await db.user.findUnique({
    where: { id },
    select: { id: true, name: true, email: true, role: true, active: true, title: true, phone: true, weeklyMinutes: true, costRateCents: true, extraPermissions: true, deniedPermissions: true, twoFactorEnabled: true, lastSeenAt: true, createdAt: true },
  });
  if (!user || user.role === "CLIENT") notFound();
  const role = user.role as RoleKey;
  const self = user.id === viewer.id;
  const seesCosts = hasPermission(viewer, "finance.margins");

  const [agency, memberships, orders, history, sessionCount] = await Promise.all([
    getAgency(),
    role === "FREELANCER" ? db.orderMember.findMany({ where: { userId: user.id }, select: { orderId: true, order: { select: { number: true, title: true, company: { select: { name: true } } } } }, orderBy: { order: { number: "asc" } } }) : [],
    role === "FREELANCER" ? db.order.findMany({ orderBy: { createdAt: "desc" }, take: 200, select: { id: true, number: true, title: true, company: { select: { name: true } } } }) : [],
    db.auditLog.findMany({ where: { entityType: "User", entityId: user.id }, orderBy: [{ at: "desc" }, { id: "desc" }], take: HISTORY + 1 }),
    db.session.count({ where: { userId: user.id, expiresAt: { gt: new Date() } } }),
  ]);
  const context = await loadAuditContext(viewer, history.slice(0, HISTORY));
  const byRole = ROLE_PERMISSIONS[role] as readonly string[];
  const subject = { role, extraPermissions: user.extraPermissions, deniedPermissions: user.deniedPermissions };
  const groups = new Map<string, Permission[]>();
  for (const key of Object.keys(PERMISSIONS) as Permission[]) {
    const group = PERMISSIONS[key].group;
    groups.set(group, [...(groups.get(group) ?? []), key]);
  }
  const grantedIds = new Set(memberships.map((m) => m.orderId));
  const openOrders = orders.filter((o) => !grantedIds.has(o.id));

  return (
    <div className="max-w-4xl">
      <Link href={PATH} className="-ml-1 mb-2 inline-flex h-8 items-center gap-1.5 rounded-sm px-1 text-base text-ink-mute hover:text-ink">
        <Icon name="arrow-left" size={13} />
        Benutzer und Rollen
      </Link>
      <PageHeader
        title={
          <>
            {user.name}
            {self && <span className="ml-2 text-base font-normal text-ink-mute">(Sie)</span>}
          </>
        }
        description={
          <span className="[overflow-wrap:anywhere]">
            {ROLE_LABELS[role]} · {user.email}
          </span>
        }
      >
        {!user.active && <p className="notice notice-bad mt-4">Dieses Konto ist deaktiviert. Die Person kann sich nicht anmelden; ihre bisherigen Einträge bleiben erhalten.</p>}
      </PageHeader>

      <Section id="angaben" title="Angaben" description="Wochenstunden sind die Grundlage der Auslastung." className="scroll-mt-20">
        <ActionForm action={saveProfileAction} className="grid gap-4 border-t border-line-strong pt-4">
          <input type="hidden" name="userId" value={user.id} />
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Name" name="name" required maxLength={80} defaultValue={user.name} autoComplete="off" />
            <Field label="Funktion" name="title" maxLength={80} defaultValue={user.title ?? ""} autoComplete="off" />
            <Field label="Telefon" name="phone" type="tel" maxLength={40} defaultValue={user.phone ?? ""} autoComplete="off" />
            <Field label="Wochenstunden" name="weeklyHours" required inputMode="decimal" maxLength={6} defaultValue={formatHoursDecimal(user.weeklyMinutes, "0")} hint="Zwischen 0 und 60." />
            {seesCosts && <Field label="Interner Kostensatz je Stunde (€)" name="costRate" inputMode="decimal" maxLength={10} defaultValue={formatMoneyPlain(user.costRateCents)} hint="Nur für die Kalkulation; für Kunden und Mitarbeitende ohne Kalkulationsrecht unsichtbar." />}
          </div>
          <div>
            <SubmitButton className="btn btn-secondary" pendingLabel="Wird gespeichert …">
              Angaben speichern
            </SubmitButton>
          </div>
        </ActionForm>
      </Section>

      <Section id="rolle" title="Rolle" description="Die Rolle legt die Grundrechte fest. Beim Wechsel entfallen Zusatz- und Entzugsrechte, die zur neuen Rolle nicht mehr passen." className="mt-10 scroll-mt-20">
        <ActionForm action={changeRoleAction} className="grid gap-3 border-t border-line-strong pt-4" confirm={`Rolle von ${user.name} wirklich ändern?`}>
          <input type="hidden" name="userId" value={user.id} />
          <input type="hidden" name="expectedRole" value={role} />
          <fieldset className="grid gap-1">
            <legend className="sr-only">Rolle wählen</legend>
            {INTERNAL_ROLES.map((r) => (
              <label key={r} className="grid cursor-pointer grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-3 border-b border-line py-2 has-[:checked]:bg-well/50">
                <input type="radio" name="role" value={r} defaultChecked={r === role} className="check translate-y-0.5 rounded-full" />
                <span className="min-w-0">
                  <span className="font-medium text-ink">{ROLE_LABELS[r]}</span>
                  {r === role && <span className="ml-2 text-sm text-ink-mute">aktuell</span>}
                  <span className="block text-sm text-ink-soft">{ROLE_DESCRIPTIONS[r]}</span>
                </span>
              </label>
            ))}
          </fieldset>
          <p className="text-sm text-ink-mute">Mindestens eine aktive Person muss Inhaber bleiben. Die Änderung gilt ab dem nächsten Seitenaufruf der Person und steht in der Historie.</p>
          <div>
            <SubmitButton className="btn btn-secondary" pendingLabel="Wird geändert …">
              Rolle ändern
            </SubmitButton>
          </div>
        </ActionForm>
      </Section>

      <Section
        id="rechte"
        title="Einzelne Rechte"
        description={`Abweichungen von der Rolle ${ROLE_LABELS[role]}: ein Recht zusätzlich geben oder trotz Rolle entziehen. Entzogen geht vor.${role === "FREELANCER" ? " Freelancern lassen sich nur Rechte geben, die innerhalb ihrer freigeschalteten Aufträge wirken." : ""}`}
        className="mt-10 scroll-mt-20"
      >
        <ActionForm action={savePermissionsAction} className="border-t border-line-strong">
          <input type="hidden" name="userId" value={user.id} />
          {[...groups.entries()].map(([group, keys]) => (
            <fieldset key={group} className="border-b border-line-strong pb-1 pt-3">
              <legend className="label float-left mb-1 w-full">{group}</legend>
              <ul className="clear-both">
                {keys.map((key) => {
                  const inRole = byRole.includes(key);
                  const choice = user.deniedPermissions.includes(key) ? "deny" : user.extraPermissions.includes(key) && !inRole ? "extra" : "";
                  const effective = hasPermission(subject, key);
                  const grantable = role !== "FREELANCER" || FREELANCER_EXTRAS.includes(key);
                  const locked = !inRole && !grantable;
                  return (
                    <li key={key} className="grid gap-x-5 gap-y-1 border-t border-line py-2 sm:grid-cols-[minmax(0,1fr)_13rem] sm:items-center">
                      <div className="min-w-0">
                        <p className="text-ink">
                          <span className="font-medium">{PERMISSIONS[key].label}</span>
                          <span className={`ml-2 text-sm ${effective ? "text-ink-soft" : "text-ink-mute"}`}>{effective ? "erlaubt" : "nicht erlaubt"}</span>
                        </p>
                        <p className="text-sm text-ink-mute">{PERMISSIONS[key].description}</p>
                      </div>
                      {locked ? (
                        <p className="text-sm text-ink-mute">Für Freelancer nicht vergebbar</p>
                      ) : (
                        <label className="block">
                          <span className="sr-only">{PERMISSIONS[key].label}</span>
                          <select name={`p:${key}`} defaultValue={choice} className="input input-sm">
                            <option value="">{inRole ? "Wie Rolle: erlaubt" : "Wie Rolle: nicht erlaubt"}</option>
                            {inRole ? <option value="deny">Entziehen</option> : <option value="extra">Zusätzlich geben</option>}
                          </select>
                        </label>
                      )}
                    </li>
                  );
                })}
              </ul>
            </fieldset>
          ))}
          <div className="grid gap-3 pt-4">
            <Field label="Anlass (für die Historie)" name="note" maxLength={300} autoComplete="off" hint="Zum Beispiel: Vertretung der Buchhaltung im Dezember." />
            <div>
              <SubmitButton className="btn btn-secondary" pendingLabel="Wird gespeichert …">
                Rechte speichern
              </SubmitButton>
            </div>
          </div>
        </ActionForm>
      </Section>

      {role === "FREELANCER" && (
        <Section id="auftraege" title="Freigeschaltete Aufträge" description="Ein Freelancer sieht ausschließlich diese Aufträge – ohne Preise, Kosten und Rechnungen." className="mt-10 scroll-mt-20">
          {memberships.length === 0 ? (
            <p className="border-y border-line py-3 text-sm text-ink-mute">Noch für keinen Auftrag freigeschaltet. Die Person sieht derzeit keine Aufträge.</p>
          ) : (
            <ul className="border-t border-line-strong">
              {memberships.map((m) => (
                <li key={m.orderId} className="flex flex-wrap items-center justify-between gap-x-5 gap-y-1 border-b border-line py-2">
                  <Link href={`/auftraege/${m.orderId}`} className="link min-w-0 [overflow-wrap:anywhere]">
                    <span className="num">{m.order.number}</span> · {m.order.title} – {m.order.company.name}
                  </Link>
                  <ActionButton action={revokeOrderAction} fields={{ userId: user.id, orderId: m.orderId }} className="btn btn-quiet btn-sm" confirm={`Freischaltung für ${m.order.number} beenden?`} ariaLabel={`Freischaltung für ${m.order.number} beenden`}>
                    Freischaltung beenden
                  </ActionButton>
                </li>
              ))}
            </ul>
          )}
          {openOrders.length > 0 && (
            <ActionForm action={grantOrderAction} resetOnSuccess className="mt-4 grid gap-3 sm:max-w-xl">
              <input type="hidden" name="userId" value={user.id} />
              <SelectField label="Auftrag freischalten" name="orderId" required defaultValue="">
                <option value="" disabled>
                  Bitte wählen
                </option>
                {openOrders.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.number} · {o.title} – {o.company.name}
                  </option>
                ))}
              </SelectField>
              <CheckField name="exclusive" label="Nur für diesen einen Auftrag" hint="Alle anderen Freischaltungen der Person enden. Geht nur, wenn dort keine offenen Aufgaben mehr bei ihr liegen." defaultChecked />
              <div>
                <SubmitButton className="btn btn-secondary" pendingLabel="Wird freigeschaltet …">
                  Für Auftrag freischalten
                </SubmitButton>
              </div>
            </ActionForm>
          )}
        </Section>
      )}

      <Section id="anmeldung" title="Anmeldung und Konto" className="mt-10 scroll-mt-20">
        <dl className="border-t border-line-strong">
          <div className="grid gap-x-5 gap-y-1 border-b border-line py-2.5 sm:grid-cols-[11rem_minmax(0,1fr)_auto] sm:items-center">
            <dt className="text-sm text-ink-mute">Zweiter Schritt</dt>
            <dd className="text-ink">{user.twoFactorEnabled ? "Eingerichtet – Passwort und Code aus der App" : "Nicht eingerichtet – nur Passwort"}</dd>
            <dd>
              {user.twoFactorEnabled && !self && (
                <ActionButton action={resetTwoFactorAction} fields={{ userId: user.id }} className="btn btn-quiet btn-sm" confirm={`Zweiten Schritt von ${user.name} zurücksetzen? Die Person wird überall abgemeldet und meldet sich danach nur mit dem Passwort an.`}>
                  Zurücksetzen
                </ActionButton>
              )}
              {self && (
                <Link href="/einstellungen/konto#zwei-schritte" className="link text-sm">
                  In „Mein Konto“ ändern
                </Link>
              )}
            </dd>
          </div>
          <div className="grid gap-x-5 gap-y-1 border-b border-line py-2.5 sm:grid-cols-[11rem_minmax(0,1fr)]">
            <dt className="text-sm text-ink-mute">Zuletzt aktiv</dt>
            <dd className="text-ink">
              <span className="num">{user.lastSeenAt ? formatInstant(user.lastSeenAt, agency.timezone) : "noch nie"}</span>
              <span className="ml-2 text-sm text-ink-mute">
                {sessionCount === 0 ? "derzeit nirgends angemeldet" : `an ${sessionCount} ${sessionCount === 1 ? "Gerät" : "Geräten"} angemeldet`} · Konto seit <span className="num">{formatInstant(user.createdAt, agency.timezone)}</span>
              </span>
            </dd>
          </div>
          <div className="grid gap-x-5 gap-y-1 border-b border-line py-2.5 sm:grid-cols-[11rem_minmax(0,1fr)_auto] sm:items-center">
            <dt className="text-sm text-ink-mute">Zugang</dt>
            <dd className="min-w-0">
              {user.active ? <span className="text-ink">Aktiv</span> : <State tone="bad">Deaktiviert</State>}
              <span className="block text-sm text-ink-mute">
                {user.active ? "Deaktivieren meldet die Person sofort überall ab. Aufgaben, Zeiten und Einträge bleiben erhalten." : "Reaktivieren lässt die Person wieder mit dem bisherigen Passwort anmelden."}
              </span>
            </dd>
            <dd>
              {user.active ? (
                self ? (
                  <span className="text-sm text-ink-mute">Das eigene Konto lässt sich nicht deaktivieren.</span>
                ) : (
                  <ActionButton action={deactivateAction} fields={{ userId: user.id }} className="btn btn-danger btn-sm" confirm={`Konto von ${user.name} deaktivieren? Die Person wird sofort abgemeldet.`}>
                    Konto deaktivieren
                  </ActionButton>
                )
              ) : (
                <ActionButton action={reactivateAction} fields={{ userId: user.id }} className="btn btn-secondary btn-sm">
                  Konto reaktivieren
                </ActionButton>
              )}
            </dd>
          </div>
        </dl>
      </Section>

      <Section id="historie" title="Historie" description="Rollen, Rechte, Sperren und Änderungen an der Anmeldung – mit Person, Zeitpunkt und vorherigem Wert." className="mt-10 scroll-mt-20">
        {history.length === 0 ? (
          <p className="border-y border-line py-3 text-sm text-ink-mute">Zu diesem Konto ist noch keine Änderung protokolliert.</p>
        ) : (
          <>
            <AuditEntries rows={history.slice(0, HISTORY)} context={context} showArea={false} />
            {history.length > HISTORY && (
              <p className="mt-3 text-sm">
                <Link href={`/einstellungen/protokoll?bereich=benutzer&q=${encodeURIComponent(user.name)}`} className="link">
                  Ältere Einträge im Änderungsprotokoll
                </Link>
              </p>
            )}
          </>
        )}
      </Section>
    </div>
  );
}
