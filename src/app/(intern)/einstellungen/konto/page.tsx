import type { Metadata } from "next";
import { headers } from "next/headers";
import Link from "next/link";
import { ActionButton, ActionForm, CheckField, Field, SubmitButton } from "@/components/ui/form";
import { PageHeader, Section } from "@/components/ui/page";
import { auth } from "@/lib/auth";
import { formatInstant } from "@/lib/dates";
import { db } from "@/lib/db";
import { param, type RawParams } from "@/lib/params";
import { hasPermission, PERMISSIONS, ROLE_DESCRIPTIONS, ROLE_LABELS, type Permission } from "@/lib/permissions";
import { requireStaff } from "@/lib/session";
import { getAgency } from "@/lib/settings";
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from "@/server/invitations";
import { INBOX_CHOICES, type InboxChoice } from "@/server/notify";
import { listDeviceSessions, parseInboxPrefs } from "@/server/users";
import { changePasswordAction, revokeOtherSessionsAction, revokeSessionAction, saveNotificationsAction, updateProfileAction } from "./actions";
import { TwoFactorSettings } from "./two-factor";

export const metadata: Metadata = { title: "Mein Konto" };

const INBOX_TEXT: Record<InboxChoice, { label: string; hint: string }> = {
  ASSIGNMENT: { label: "Zuweisungen", hint: "Jemand weist Ihnen eine Aufgabe, eine Anfrage oder einen Auftrag zu." },
  REPLY: { label: "Antworten", hint: "Ein Kunde oder jemand aus dem Team antwortet auf etwas, an dem Sie beteiligt sind." },
  MENTION: { label: "Erwähnungen", hint: "Jemand nennt Sie in einem Kommentar." },
  DECISION: { label: "Entscheidungen", hint: "Ein Kunde gibt frei, lehnt ab oder bestätigt ein Angebot oder einen Nachtrag." },
};


/**
 * Eigenes Konto: Angaben, Passwort, Anmeldung in zwei Schritten, angemeldete Geräte und
 * persönliche Benachrichtigungen. Alles hier gilt nur für die angemeldete Person.
 */
export default async function AccountPage({ searchParams }: { searchParams: Promise<RawParams> }) {
  const user = await requireStaff();
  const stand = param(await searchParams, "stand");
  const requestHeaders = await headers();
  const [agency, account, sessions, session] = await Promise.all([
    getAgency(),
    db.user.findUnique({ where: { id: user.id }, select: { phone: true, notificationPrefs: true } }),
    listDeviceSessions(user.id),
    auth.api.getSession({ headers: requestHeaders }),
  ]);
  const currentId = session?.session.id ?? null;
  const prefs = parseInboxPrefs(account?.notificationPrefs);
  const others = sessions.filter((s) => s.id !== currentId);
  const extras = user.extraPermissions.filter((p) => p in PERMISSIONS && hasPermission(user, p as Permission)) as Permission[];
  const denied = user.deniedPermissions.filter((p) => p in PERMISSIONS) as Permission[];
  const managesUsers = hasPermission(user, "settings.users");

  return (
    <div className="max-w-2xl">
      <PageHeader title="Mein Konto" description="Diese Einstellungen gelten nur für Sie. Was für die ganze Agentur gilt, steht in den übrigen Bereichen der Einstellungen." />

      {agency.security.requireTwoFactor && !user.twoFactorEnabled && (
        <p className="notice notice-warn mb-6">Die Agentur erwartet von allen internen Konten die Anmeldung in zwei Schritten. Bitte richten Sie sie unten ein.</p>
      )}

      <Section id="angaben" title="Ihre Angaben" className="scroll-mt-20">
        <ActionForm action={updateProfileAction} className={`grid gap-4 border-t border-line-strong pt-4`}>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Name" name="name" required maxLength={80} defaultValue={user.name} autoComplete="name" hint="So erscheinen Sie in Aufträgen, Kommentaren und E-Mails an Kunden." />
            <Field label="Telefon" name="phone" type="tel" maxLength={40} defaultValue={account?.phone ?? ""} autoComplete="tel" />
          </div>
          <dl className="grid gap-x-8 gap-y-3 text-base sm:grid-cols-2">
            <div className="min-w-0">
              <dt className="label">E-Mail-Adresse und Anmeldung</dt>
              <dd className="mt-0.5 text-ink [overflow-wrap:anywhere]">{user.email}</dd>
            </div>
            <div className="min-w-0">
              <dt className="label">Rolle</dt>
              <dd className="mt-0.5 text-ink">
                {ROLE_LABELS[user.role]}
                {user.title ? <span className="text-ink-mute"> · {user.title}</span> : null}
              </dd>
              <dd className="text-sm text-ink-mute">{ROLE_DESCRIPTIONS[user.role]}</dd>
            </div>
            {(extras.length > 0 || denied.length > 0) && (
              <div className="min-w-0 sm:col-span-2">
                <dt className="label">Abweichend von der Rolle</dt>
                {extras.length > 0 && <dd className="mt-0.5 text-sm text-ink-soft">Zusätzlich: {extras.map((p) => PERMISSIONS[p].label).join(", ")}</dd>}
                {denied.length > 0 && <dd className="mt-0.5 text-sm text-ink-soft">Entzogen: {denied.map((p) => PERMISSIONS[p].label).join(", ")}</dd>}
              </div>
            )}
          </dl>
          <p className="text-sm text-ink-mute">
            E-Mail-Adresse, Rolle und Rechte ändert die Benutzerverwaltung
            {managesUsers ? (
              <>
                {" "}
                – unter{" "}
                <Link href={`/einstellungen/benutzer/${user.id}`} className="link">
                  Benutzer und Rollen
                </Link>
                .
              </>
            ) : (
              "."
            )}
          </p>
          <div>
            <SubmitButton pendingLabel="Wird gespeichert …">Angaben speichern</SubmitButton>
          </div>
        </ActionForm>
      </Section>

      <Section id="passwort" title="Passwort" description="Nach der Änderung werden Sie auf allen anderen Geräten abgemeldet." className="mt-10 scroll-mt-20">
        <div className="border-t border-line-strong pt-4">
          {stand === "passwort" && <p className="notice notice-ok mb-4">Ihr Passwort ist geändert. Auf anderen Geräten wurden Sie abgemeldet.</p>}
        <ActionForm action={changePasswordAction} resetOnSuccess className="grid max-w-sm gap-4">
          <Field label="Bisheriges Passwort" name="currentPassword" type="password" required autoComplete="current-password" maxLength={MAX_PASSWORD_LENGTH} />
          <Field label="Neues Passwort" name="newPassword" type="password" required minLength={MIN_PASSWORD_LENGTH} maxLength={MAX_PASSWORD_LENGTH} autoComplete="new-password" hint={`Mindestens ${MIN_PASSWORD_LENGTH} Zeichen. Ein längerer Satz ist sicherer als ein kurzes Wort mit Sonderzeichen.`} />
          <Field label="Neues Passwort wiederholen" name="newPasswordRepeat" type="password" required maxLength={MAX_PASSWORD_LENGTH} autoComplete="new-password" />
          <div>
            <SubmitButton className="btn btn-secondary" pendingLabel="Wird geändert …">
              Passwort ändern
            </SubmitButton>
          </div>
        </ActionForm>
        </div>
      </Section>

      <Section id="zwei-schritte" title="Anmeldung in zwei Schritten" className="mt-10 scroll-mt-20">
        <div className="border-t border-line-strong pt-4">
          <TwoFactorSettings
            enabled={user.twoFactorEnabled}
            notice={stand === "eingeschaltet" && user.twoFactorEnabled ? "Die Anmeldung in zwei Schritten ist eingeschaltet." : stand === "abgeschaltet" && !user.twoFactorEnabled ? "Die Anmeldung in zwei Schritten ist abgeschaltet. Es genügt wieder das Passwort." : null}
          />
        </div>
      </Section>

      <Section
        id="geraete"
        title="Angemeldete Geräte"
        description="Jede Anmeldung bleibt sieben Tage bestehen, solange sie benutzt wird."
        className="mt-10 scroll-mt-20"
        actions={
          others.length > 0 ? (
            <ActionButton action={revokeOtherSessionsAction} className="btn btn-secondary btn-sm" confirm={`${others.length === 1 ? "Das andere Gerät" : `Alle ${others.length} anderen Geräte`} abmelden?`}>
              Alle anderen abmelden
            </ActionButton>
          ) : undefined
        }
      >
        <ul className="border-t border-line-strong">
          {sessions.map((s) => (
            <li key={s.id} className="grid gap-x-5 gap-y-1 border-b border-line py-2.5 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
              <div className="min-w-0">
                <p className="font-medium text-ink">
                  {s.device}
                  {s.id === currentId && <span className="ml-2 text-sm font-normal text-ink-mute">dieses Gerät</span>}
                </p>
                <p className="text-sm text-ink-mute">
                  Angemeldet <span className="num">{formatInstant(s.createdAt, agency.timezone)}</span> · zuletzt bestätigt <span className="num">{formatInstant(s.lastUsedAt, agency.timezone)}</span>
                  {s.ipAddress ? (
                    <>
                      {" "}
                      · IP <span className="num">{s.ipAddress}</span>
                    </>
                  ) : null}
                </p>
              </div>
              {s.id !== currentId && (
                <ActionButton action={revokeSessionAction} fields={{ sessionId: s.id }} className="btn btn-quiet btn-sm justify-self-start" ariaLabel={`${s.device}, angemeldet ${formatInstant(s.createdAt, agency.timezone)}, abmelden`}>
                  Abmelden
                </ActionButton>
              )}
            </li>
          ))}
        </ul>
        {others.length === 0 && <p className="mt-2 text-sm text-ink-mute">Sie sind nur an diesem Gerät angemeldet.</p>}
      </Section>

      <Section id="benachrichtigungen" title="Benachrichtigungen" description="Was in Ihrem Eingang erscheint. Systemhinweise – etwa eine geänderte Rolle oder ein fehlgeschlagener Versand – kommen immer an." className="mt-10 scroll-mt-20">
        <ActionForm action={saveNotificationsAction} className={`grid gap-3 border-t border-line-strong pt-4`}>
          {INBOX_CHOICES.map((key) => (
            <CheckField key={key} name={key} label={INBOX_TEXT[key].label} hint={INBOX_TEXT[key].hint} defaultChecked={prefs[key]} />
          ))}
          <div className="mt-1">
            <SubmitButton className="btn btn-secondary" pendingLabel="Wird gespeichert …">
              Benachrichtigungen speichern
            </SubmitButton>
          </div>
        </ActionForm>
      </Section>
    </div>
  );
}
