import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ActionForm, CheckField, Field, SubmitButton } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { getAgency } from "@/lib/settings";
import { MIN_PASSWORD_LENGTH } from "@/server/invitations";
import { portalMailPrefs, portalOrderRights, portalProfile } from "@/server/portal";
import { getViewer } from "../data";
import { changePasswordAction, saveNotificationsAction, updateProfileAction } from "./actions";

export const metadata: Metadata = { title: "Konto" };

function rightsText(rights: { canProvideMaterial: boolean; canApprove: boolean; canApproveBudget: boolean; receivesInvoices: boolean; seesReports: boolean }): string {
  const parts = [
    rights.canProvideMaterial ? "Briefing ausfüllen, Material liefern und Zugänge einrichten" : null,
    rights.canApprove ? "Entwürfe freigeben" : null,
    rights.canApproveBudget ? "Angebote und Nachträge bestätigen" : null,
    rights.receivesInvoices ? "Rechnungen erhalten" : null,
    rights.seesReports ? "Berichte ansehen" : null,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : "Stand und Verlauf ansehen";
}

/**
 * Eigenes Konto im Kundenportal: Angaben zur Person, Passwort und abschaltbare Benachrichtigungen.
 * In der Vorschau eines internen Benutzers ist alles zu sehen, aber nichts zu ändern.
 */
export default async function PortalAccountPage() {
  const viewer = await getViewer();
  const [profile, prefs, orders, agency] = await Promise.all([portalProfile(viewer), portalMailPrefs(viewer), portalOrderRights(viewer), getAgency()]);
  if (!profile) notFound();
  const locked = viewer.preview;

  return (
    <div className="max-w-xl">
      <Link href="/portal" className="-ml-1 inline-flex h-8 items-center gap-1.5 rounded-sm px-1 text-base text-ink-mute hover:text-ink">
        <Icon name="arrow-left" size={13} />
        Übersicht
      </Link>
      <header className="mt-3">
        <h1 className="text-2xl sm:text-3xl">Konto</h1>
        <p className="mt-1 text-ink-soft [overflow-wrap:anywhere]">
          {profile.firstName} {profile.lastName} · {profile.company}
        </p>
      </header>

      {locked && (
        <p className="notice notice-info mt-5">
          <Icon name="eye" className="mt-0.5 flex-none" />
          <span className="min-w-0">In der Vorschau sehen Sie das Konto so, wie es der Kontakt sieht. Ändern lässt sich hier nichts.</span>
        </p>
      )}

      <section aria-labelledby="angaben" className="mt-8">
        <h2 id="angaben" className="border-b border-line-strong pb-1.5 text-lg">
          Ihre Angaben
        </h2>
        <ActionForm action={updateProfileAction} className="mt-4 space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Vorname" name="firstName" required size="lg" maxLength={80} defaultValue={profile.firstName} autoComplete="given-name" disabled={locked} />
            <Field label="Nachname" name="lastName" required size="lg" maxLength={80} defaultValue={profile.lastName} autoComplete="family-name" disabled={locked} />
          </div>
          <Field label="Funktion im Unternehmen" name="position" size="lg" maxLength={120} defaultValue={profile.position ?? ""} autoComplete="organization-title" disabled={locked} />
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Telefon" name="phone" type="tel" size="lg" maxLength={40} defaultValue={profile.phone ?? ""} autoComplete="tel" disabled={locked} />
            <Field label="Mobil" name="mobile" type="tel" size="lg" maxLength={40} defaultValue={profile.mobile ?? ""} autoComplete="tel" disabled={locked} />
          </div>
          <div>
            <p className="mb-1 text-sm font-medium text-ink-soft">E-Mail-Adresse und Anmeldung</p>
            <p className="text-md text-ink [overflow-wrap:anywhere]">{profile.email ?? "–"}</p>
            <p className="mt-1 text-sm text-ink-mute">Mit dieser Adresse melden Sie sich an. Wenn sie sich ändert, schreiben Sie uns bitte{agency.email ? ` an ${agency.email}` : ""} – wir stellen Ihren Zugang um.</p>
          </div>
          {!locked && (
            <SubmitButton pendingLabel="Wird gespeichert …" className="btn btn-primary btn-lg w-full sm:w-auto">
              Angaben speichern
            </SubmitButton>
          )}
        </ActionForm>
      </section>

      <section aria-labelledby="passwort" className="mt-10">
        <h2 id="passwort" className="border-b border-line-strong pb-1.5 text-lg">
          Passwort ändern
        </h2>
        <ActionForm action={changePasswordAction} resetOnSuccess className="mt-4 space-y-4">
          {/* Hilft Passwortverwaltungen, den Eintrag dem richtigen Konto zuzuordnen. */}
          <input type="text" name="username" autoComplete="username" defaultValue={profile.email ?? ""} readOnly hidden disabled={locked} />
          <Field label="Bisheriges Passwort" name="currentPassword" type="password" required size="lg" autoComplete="current-password" disabled={locked} />
          <Field label="Neues Passwort" name="newPassword" type="password" required size="lg" autoComplete="new-password" minLength={MIN_PASSWORD_LENGTH} hint={`Mindestens ${MIN_PASSWORD_LENGTH} Zeichen. Ein Satz aus mehreren Wörtern ist sicher und gut zu merken.`} disabled={locked} />
          <Field label="Neues Passwort wiederholen" name="newPasswordRepeat" type="password" required size="lg" autoComplete="new-password" disabled={locked} />
          {!locked && (
            <>
              <SubmitButton pendingLabel="Wird geändert …" className="btn btn-secondary btn-lg w-full sm:w-auto">
                Passwort ändern
              </SubmitButton>
              <p className="text-sm text-ink-mute">Danach bleiben Sie auf diesem Gerät angemeldet; auf allen anderen Geräten werden Sie abgemeldet.</p>
            </>
          )}
        </ActionForm>
      </section>

      <section aria-labelledby="benachrichtigungen" className="mt-10">
        <h2 id="benachrichtigungen" className="border-b border-line-strong pb-1.5 text-lg">
          Benachrichtigungen per E-Mail
        </h2>
        <p className="mt-3 text-base text-ink-soft">Rückfragen, Freigaben, Angebote, Nachträge und Rechnungen senden wir Ihnen immer – daran hängen Termine. Diese beiden Nachrichten können Sie abbestellen:</p>
        <ActionForm action={saveNotificationsAction} className="mt-4 space-y-4">
          <CheckField label="Erinnerungen an offenes Material" name="reminders" defaultChecked={prefs.reminders} disabled={locked} hint="Eine gesammelte Nachricht, wenn Unterlagen oder Bilder noch fehlen. Ohne Erinnerung sehen Sie Offenes weiterhin hier im Portal." />
          <CheckField label="Bitte um Rückmeldung nach dem Abschluss" name="feedback" defaultChecked={prefs.feedback} disabled={locked} hint="Eine kurze Frage, wie zufrieden Sie mit dem Auftrag waren." />
          {agency.testMode && <p className="text-sm text-ink-mute">Testbetrieb: Im Moment werden keine E-Mails versendet.</p>}
          {!locked && (
            <SubmitButton pendingLabel="Wird gespeichert …" className="btn btn-secondary btn-lg w-full sm:w-auto">
              Benachrichtigungen speichern
            </SubmitButton>
          )}
        </ActionForm>
      </section>

      <section aria-labelledby="befugnisse" className="mt-10">
        <h2 id="befugnisse" className="border-b border-line-strong pb-1.5 text-lg">
          Was Sie im Portal tun können
        </h2>
        {orders.length > 0 ? (
          <ul>
            {orders.map((order) => (
              <li key={order.orderId} className="border-b border-line py-3">
                <Link href={`/portal/auftraege/${order.orderId}`} className="font-semibold text-ink underline decoration-line-strong underline-offset-4 [overflow-wrap:anywhere] hover:decoration-ink">
                  {order.title}
                </Link>
                <p className="mt-0.5 text-base text-ink-soft">{rightsText(order.rights)}</p>
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-3 text-base text-ink-mute">Für Sie ist noch kein Auftrag freigeschaltet.</p>
        )}
        <p className="mt-2.5 text-sm text-ink-mute">Die Befugnisse legt Ihr Unternehmen gemeinsam mit uns je Auftrag fest. Soll sich etwas ändern, genügt eine kurze Nachricht an Ihre Ansprechperson.</p>
      </section>
    </div>
  );
}
