import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { Brand, SIGNET_PATHS } from "@/components/ui/brand";
import { ActionForm, SubmitButton } from "@/components/ui/form";
import { formatDay, formatInstant, toDay } from "@/lib/dates";
import { ROLE_LABELS } from "@/lib/permissions";
import { getSessionUser } from "@/lib/session";
import { getAgency } from "@/lib/settings";
import { lookupInvitation, MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from "@/server/invitations";
import { AcceptForm } from "./accept-form";
import { requestRenewalAction } from "./actions";

// Der Link trägt das Kennzeichen der Einladung: nicht indexieren, nicht als Herkunft weitergeben.
export const metadata: Metadata = { title: "Einladung", referrer: "no-referrer", robots: { index: false, follow: false } };

function Frame({ agencyName, logoUrl, children }: { agencyName: string; logoUrl: string | null; children: ReactNode }) {
  return (
    <main id="inhalt" className="mx-auto grid min-h-dvh max-w-5xl items-center gap-10 px-5 py-10 md:grid-cols-[minmax(0,26rem)_minmax(0,1fr)] md:gap-16 md:px-8">
      <div className="min-w-0">
        <Brand identity={{ name: agencyName, logoUrl }} size="lg" />
        {children}
      </div>
      <aside className="hidden self-stretch border-l border-line pl-16 md:flex md:flex-col md:justify-center" aria-hidden="true">
        <svg viewBox="0 0 24 24" className="h-auto w-full max-w-[19rem]" fill="none">
          <path d={SIGNET_PATHS.upper} stroke="var(--color-ink)" strokeWidth="0.35" />
          <path d={SIGNET_PATHS.lower} stroke="var(--color-cobalt)" strokeWidth="0.35" />
          <path d={SIGNET_PATHS.upper} stroke="var(--color-ink)" strokeWidth="3" opacity="0.06" />
          <path d={SIGNET_PATHS.lower} stroke="var(--color-cobalt)" strokeWidth="3" opacity="0.1" />
        </svg>
      </aside>
    </main>
  );
}

/** Erklärt, warum die Einladung nicht (mehr) gilt, und nennt den nächsten Schritt. */
function Explained({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
  return (
    <>
      <h1 className="statement mt-10 text-3xl [overflow-wrap:anywhere]">{title}</h1>
      <div className="mt-3 space-y-3 text-md text-ink-soft">{children}</div>
      {action && <div className="mt-7 flex flex-wrap items-center gap-3">{action}</div>}
    </>
  );
}

export default async function InvitationPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const [agency, invitation, sessionUser] = await Promise.all([getAgency(), lookupInvitation(token), getSessionUser()]);
  const frame = { agencyName: agency.name, logoUrl: agency.logoFileId ? "/api/agentur/logo" : null };
  const contactLine = agency.email ? (
    <>
      Sie erreichen {agency.name} unter{" "}
      <a href={`mailto:${agency.email}`} className="underline decoration-line-strong underline-offset-2 hover:text-ink">
        {agency.email}
      </a>
      {agency.phone ? ` oder ${agency.phone}` : ""}.
    </>
  ) : null;
  const toLogin = sessionUser ? (
    <Link href="/" className="btn btn-primary btn-lg">
      {sessionUser.role === "CLIENT" ? "Zum Kundenportal" : "Zur Agentursoftware"}
    </Link>
  ) : (
    <Link href="/anmelden" className="btn btn-primary btn-lg">
      Zur Anmeldung
    </Link>
  );

  if (invitation.state === "INVALID") {
    return (
      <Frame {...frame}>
        <Explained title="Dieser Link ist nicht gültig" action={<Link href="/anmelden" className="btn btn-secondary btn-lg">Zur Anmeldung</Link>}>
          <p>Zu diesem Link gibt es keine Einladung. Manche E-Mail-Programme umbrechen lange Links – bitte öffnen Sie den Link aus der E-Mail noch einmal vollständig oder kopieren Sie ihn in die Adresszeile.</p>
          {contactLine && <p>{contactLine}</p>}
        </Explained>
      </Frame>
    );
  }

  if (invitation.state === "ACCEPTED" || (invitation.state !== "PENDING" && invitation.accountActive)) {
    return (
      <Frame {...frame}>
        <Explained title="Ihr Zugang ist eingerichtet" action={toLogin}>
          <p>
            {invitation.state === "ACCEPTED" ? "Diese Einladung wurde bereits verwendet – der Link gilt nur einmal." : "Dieser Link gilt nicht mehr, Ihr Zugang besteht aber bereits."} Melden Sie sich mit Ihrer E-Mail-Adresse und Ihrem Passwort an.
          </p>
        </Explained>
      </Frame>
    );
  }

  if (invitation.state !== "PENDING" && invitation.replaced) {
    return (
      <Frame {...frame}>
        <Explained title="Es gibt eine neuere Einladung">
          <p>Dieser Link wurde durch eine neuere Einladung ersetzt. Bitte verwenden Sie den Link aus der zuletzt erhaltenen E-Mail – es gilt immer nur der neueste.</p>
          {contactLine && <p>{contactLine}</p>}
        </Explained>
      </Frame>
    );
  }

  if (invitation.state === "REVOKED") {
    return (
      <Frame {...frame}>
        <Explained title="Diese Einladung wurde zurückgezogen">
          <p>Der Link gilt nicht mehr. Wenn Sie den Zugang weiterhin brauchen, wenden Sie sich bitte an Ihre Ansprechperson bei {agency.name}.</p>
          {contactLine && <p>{contactLine}</p>}
        </Explained>
      </Frame>
    );
  }

  if (invitation.state === "EXPIRED") {
    return (
      <Frame {...frame}>
        <Explained title="Diese Einladung ist abgelaufen">
          <p>
            Der Link galt bis zum <span className="num">{formatDay(toDay(invitation.expiresAt))}</span>. Einladungen gelten aus Sicherheitsgründen nur für kurze Zeit.
          </p>
          {invitation.renewalRequested ? (
            <p className="notice notice-ok">Ihre Bitte um eine neue Einladung ist bei {agency.name} angekommen. Sie erhalten eine neue E-Mail, sobald sie erneuert ist.</p>
          ) : (
            <p>Bitten Sie um eine neue – {agency.name} erfährt es sofort und sendet Ihnen einen neuen Link.</p>
          )}
          {!invitation.renewalRequested && (
            <ActionForm action={requestRenewalAction} className="pt-2" closeOnSuccess={false}>
              <input type="hidden" name="token" value={token} />
              <SubmitButton className="btn btn-primary btn-lg" pendingLabel="Wird übermittelt …">
                Neue Einladung anfordern
              </SubmitButton>
            </ActionForm>
          )}
          {contactLine && <p className="text-base text-ink-mute">{contactLine}</p>}
        </Explained>
      </Frame>
    );
  }

  return (
    <Frame {...frame}>
      <h1 className="statement mt-10 text-4xl">{invitation.role === "CLIENT" ? "Ihr Zugang zum Kundenportal" : "Ihr Zugang zur Agentursoftware"}</h1>
      <p className="mt-2 text-md text-ink-mute [overflow-wrap:anywhere]">
        {invitation.name && <span className="block text-ink-soft">Guten Tag {invitation.name},</span>}
        {invitation.role === "CLIENT"
          ? `${agency.name} hat für Sie${invitation.companyName ? ` als Ansprechperson von ${invitation.companyName}` : ""} einen Zugang vorbereitet.`
          : `Sie wurden zur Agentursoftware von ${agency.name} eingeladen (${ROLE_LABELS[invitation.role]}).`}{" "}
        Legen Sie Ihr Passwort fest – danach sind Sie angemeldet.
      </p>
      {sessionUser && (
        <p className="notice notice-warn mt-5">
          In diesem Browser ist gerade {sessionUser.name} angemeldet. Wenn Sie das Passwort festlegen, endet diese Anmeldung und Sie sind als {invitation.name ?? invitation.email} angemeldet.
        </p>
      )}
      <div className="mt-7">
        <AcceptForm token={token} email={invitation.email} minLength={MIN_PASSWORD_LENGTH} maxLength={MAX_PASSWORD_LENGTH} />
      </div>
      <p className="mt-5 text-sm text-ink-mute">
        Die Einladung gilt bis <span className="num">{formatInstant(invitation.expiresAt)}</span> und lässt sich nur einmal verwenden. {agency.name} kennt Ihr Passwort nicht und fragt nie danach.
      </p>
    </Frame>
  );
}
