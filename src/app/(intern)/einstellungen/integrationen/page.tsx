import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { Dialog, DialogActions } from "@/components/ui/dialog";
import {
  ActionButton,
  ActionForm,
  CheckField,
  Field,
  SubmitButton,
} from "@/components/ui/form";
import { PageHeader, Section, State, type Tone } from "@/components/ui/page";
import { formatInstant } from "@/lib/dates";
import { hasPermission } from "@/lib/permissions";
import { requirePermission } from "@/lib/session";
import { getAgency } from "@/lib/settings";
import {
  adsAccountsOverview,
  adsIntegrationView,
  assistantKeySet,
  inboundView,
  schedulerView,
  smtpView,
  type AdsIntegrationView,
  type IntegrationStatus,
} from "@/server/integrations";
import { mailReadiness } from "@/server/settings";
import {
  checkAdsAction,
  checkSmtpAction,
  removeAdsCredentialsAction,
  runTickAction,
  saveAdsCredentialsAction,
  saveSmtpAction,
  sendTestMailAction,
  setMailModeAction,
  syncAdsAccountAction,
} from "./actions";

export const metadata: Metadata = { title: "Integrationen" };

const STATUS: Record<IntegrationStatus, { label: string; tone: Tone }> = {
  NOT_CONFIGURED: { label: "nicht eingerichtet", tone: "open" },
  CONFIGURED: { label: "hinterlegt, nicht geprüft", tone: "warn" },
  CONNECTED: { label: "verbunden", tone: "ok" },
  ERROR: { label: "gestört", tone: "bad" },
};

const ACCOUNT_STATE: Record<string, { label: string; tone: Tone }> = {
  NOT_CONNECTED: { label: "nicht verbunden", tone: "open" },
  CONNECTED: { label: "verbunden", tone: "ok" },
  ERROR: { label: "Abruf gestört", tone: "bad" },
};

interface OverviewRow {
  href: string;
  name: string;
  state: { label: string; tone: Tone };
  lastSuccessAt: Date | null;
  lastError: string | null;
  lastErrorAt: Date | null;
  next: ReactNode;
}

function Secret({ set }: { set: boolean }) {
  return (
    <State tone={set ? "ok" : "open"}>{set ? "hinterlegt" : "fehlt"}</State>
  );
}

export default async function IntegrationsPage() {
  const user = await requirePermission("settings.integrations");
  const [agency, smtp, readiness, inbound, google, meta, accounts, scheduler] =
    await Promise.all([
      getAgency(),
      smtpView(),
      mailReadiness(),
      inboundView(),
      adsIntegrationView("google_ads"),
      adsIntegrationView("meta_ads"),
      adsAccountsOverview(),
      schedulerView(),
    ]);
  const assistant = assistantKeySet();
  const tz = agency.timezone;
  const at = (d: Date | null) => (d ? formatInstant(d, tz) : "–");

  const schedulerFailed = scheduler.steps.some((s) => !s.ok);
  const schedulerState: { label: string; tone: Tone } = !scheduler.lastRunAt
    ? { label: "noch nie gelaufen", tone: "open" }
    : schedulerFailed
      ? { label: "letzter Lauf mit Fehlern", tone: "bad" }
      : scheduler.stale
        ? { label: "überfällig", tone: "warn" }
        : { label: "läuft", tone: "ok" };
  const inboundState: { label: string; tone: Tone } = !inbound.secretSet
    ? STATUS.NOT_CONFIGURED
    : inbound.lastSuccessAt
      ? { label: "empfängt", tone: "ok" }
      : { label: "bereit, noch nichts empfangen", tone: "info" };

  const adsNext = (view: AdsIntegrationView): ReactNode =>
    view.status === "NOT_CONFIGURED"
      ? `Zugangsdaten hinterlegen (fehlt: ${view.missing.join(", ")}). Bis dahin: Werte von Hand oder per CSV pflegen.`
      : view.status === "CONFIGURED"
        ? "„Verbindung prüfen“ – erst danach gilt die Anbindung als verbunden."
        : view.status === "ERROR"
          ? "Zugangsdaten beim Anbieter prüfen und erneut hinterlegen."
          : accounts.some((a) => a.platform === view.platform && !a.externalId)
            ? "Bei Konten ohne Kontonummer die Nummer in der Auftragsakte nachtragen."
            : "–";

  const rows: OverviewRow[] = [
    {
      href: "#email-versand",
      name: "E-Mail-Versand (SMTP)",
      state: STATUS[smtp.status],
      lastSuccessAt: smtp.lastSuccessAt,
      lastError: smtp.lastError,
      lastErrorAt: smtp.lastErrorAt,
      next:
        smtp.status === "NOT_CONFIGURED"
          ? "SMTP-Server und Zugangsdaten hinterlegen."
          : smtp.status === "CONFIGURED"
            ? "„Verbindung prüfen“."
            : smtp.status === "ERROR"
              ? "Angaben berichtigen und erneut prüfen."
              : readiness.testMode
                ? (readiness.missing[0] ?? "–")
                : "–",
    },
    {
      href: "#eingehend",
      name: "Eingehende E-Mails",
      state: inboundState,
      lastSuccessAt: inbound.lastSuccessAt,
      lastError: inbound.lastError,
      lastErrorAt: inbound.lastErrorAt,
      next: !inbound.secretSet ? (
        "Der Betreiber setzt INBOUND_EMAIL_SECRET."
      ) : inbound.needsReview > 0 ? (
        <Link href="/eingang/e-mails" className="link">
          {inbound.needsReview === 1
            ? "Eine E-Mail zuordnen"
            : `${inbound.needsReview} E-Mails zuordnen`}
        </Link>
      ) : inbound.lastSuccessAt ? (
        "–"
      ) : (
        "Webhook-Adresse beim Postfach-Anbieter eintragen."
      ),
    },
    {
      href: "#werbekonten",
      name: "Google Ads (nur lesend)",
      state: STATUS[google.status],
      lastSuccessAt: google.lastSuccessAt,
      lastError: google.lastError,
      lastErrorAt: google.lastErrorAt,
      next: adsNext(google),
    },
    {
      href: "#werbekonten",
      name: "Meta Ads (nur lesend)",
      state: STATUS[meta.status],
      lastSuccessAt: meta.lastSuccessAt,
      lastError: meta.lastError,
      lastErrorAt: meta.lastErrorAt,
      next: adsNext(meta),
    },
    {
      href: "#zeitgeber",
      name: "Zeitgeber",
      state: schedulerState,
      lastSuccessAt: scheduler.lastSuccessAt,
      lastError: scheduler.lastError,
      lastErrorAt: scheduler.lastErrorAt,
      next: scheduler.stale
        ? scheduler.secretSet
          ? "Regelmäßigen Aufruf einrichten (alle 5 bis 15 Minuten)."
          : "Der Betreiber setzt CRON_SECRET oder INTERNAL_SCHEDULER=1."
        : schedulerFailed
          ? "Fehlgeschlagenen Auftrag unten ansehen."
          : "–",
    },
    {
      href: "#assistent",
      name: "Assistent (KI-Anbieter)",
      state: assistant
        ? { label: "Schlüssel hinterlegt", tone: "ok" }
        : STATUS.NOT_CONFIGURED,
      lastSuccessAt: null,
      lastError: null,
      lastErrorAt: null,
      next: assistant
        ? "–"
        : "Optional. Ohne Schlüssel arbeitet der Assistent mit festen Prüfregeln.",
    },
  ];

  return (
    <div className="max-w-4xl">
      <PageHeader
        title="Integrationen"
        description="Verbindungen zu anderen Systemen. „Verbunden“ steht hier nur, wenn eine Prüfung gegen den Anbieter zuletzt gelungen ist. Passwörter und Token werden verschlüsselt gespeichert und nie wieder angezeigt."
      />

      <div className="-mx-1 overflow-x-auto px-1">
        <table className="tbl w-full min-w-[44rem] text-sm">
          <thead>
            <tr>
              <th>Anbindung</th>
              <th>Stand</th>
              <th>Letzter Erfolg</th>
              <th>Letzter Fehler</th>
              <th>Nächster Schritt</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.name} className="align-top">
                <td>
                  <a
                    href={row.href}
                    className="font-medium text-ink hover:underline"
                  >
                    {row.name}
                  </a>
                </td>
                <td>
                  <State tone={row.state.tone}>{row.state.label}</State>
                </td>
                <td className="num text-ink-soft">{at(row.lastSuccessAt)}</td>
                <td className="max-w-[14rem] text-ink-soft [overflow-wrap:anywhere]">
                  {row.lastError
                    ? `${row.lastErrorAt ? `${at(row.lastErrorAt)}: ` : ""}${row.lastError}`
                    : "–"}
                </td>
                <td className="max-w-[16rem] text-ink-soft [overflow-wrap:anywhere]">
                  {row.next}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <Section
        id="email-versand"
        title="E-Mail-Versand"
        className="mt-10 scroll-mt-20 border-t border-line-strong pt-5"
        description="Rechnungen, Briefings, Freigaben und Erinnerungen gehen über Ihren eigenen SMTP-Anbieter hinaus."
        actions={
          <State tone={STATUS[smtp.status].tone}>
            {STATUS[smtp.status].label}
          </State>
        }
      >
        <div
          className={`notice ${readiness.testMode ? "notice-info" : "notice-ok"} mb-5 text-sm`}
        >
          <div className="min-w-0">
            <p className="font-medium">
              {readiness.testMode
                ? "Testbetrieb: Es verlässt keine E-Mail das System."
                : "Produktivbetrieb: E-Mails werden wirklich versendet."}
            </p>
            {readiness.testMode ? (
              <>
                <p className="mt-1">
                  Alle Nachrichten liegen im{" "}
                  <Link href="/einstellungen/testpostfach" className="link">
                    Testpostfach
                  </Link>
                  . Für echten Versand fehlt noch:
                </p>
                <ol className="mt-1 list-decimal space-y-0.5 pl-5">
                  {readiness.missing.map((m) => (
                    <li key={m}>{m}</li>
                  ))}
                </ol>
              </>
            ) : (
              <p className="mt-1">
                Automatische Nachrichten beachten Ruhezeit und Feiertage.
                Fehlgeschlagene Zustellungen stehen im{" "}
                <Link href="/einstellungen/testpostfach" className="link">
                  Postausgang
                </Link>{" "}
                und werden mit wachsendem Abstand erneut versucht – ohne den
                Vorgang dahinter zu wiederholen.
              </p>
            )}
          </div>
        </div>

        <ActionForm
          action={saveSmtpAction}
          key={`${smtp.host}:${smtp.port}:${smtp.user}:${smtp.passwordSet}:${smtp.secure}`}
        >
          <div className="grid gap-x-4 gap-y-3 sm:grid-cols-[minmax(0,1fr)_7rem]">
            <Field
              name="host"
              label="SMTP-Server"
              defaultValue={smtp.host}
              required
              maxLength={200}
              placeholder="smtp.anbieter.de"
              autoComplete="off"
              spellCheck={false}
            />
            <Field
              name="port"
              label="Port"
              type="number"
              inputMode="numeric"
              min={1}
              max={65535}
              defaultValue={smtp.port}
              required
            />
            <Field
              name="user"
              label="Benutzername"
              defaultValue={smtp.user}
              maxLength={200}
              autoComplete="off"
              spellCheck={false}
              hint="Leer, wenn der Server keine Anmeldung verlangt."
              className="sm:col-span-2"
            />
            <Field
              name="password"
              label="Passwort"
              type="password"
              autoComplete="new-password"
              maxLength={2000}
              placeholder={
                smtp.passwordSet
                  ? "hinterlegt – leer lassen, um es zu behalten"
                  : ""
              }
              hint={
                smtp.passwordSet
                  ? "Ein Passwort ist hinterlegt. Es wird nicht angezeigt."
                  : "Noch kein Passwort hinterlegt."
              }
              className="sm:col-span-2"
            />
          </div>
          <div className="mt-3 space-y-1.5">
            <CheckField
              name="secure"
              label="Verbindung von Beginn an verschlüsseln (TLS, üblich bei Port 465)"
              hint="Ohne Häkchen wird STARTTLS verwendet, sobald der Server es anbietet (üblich bei Port 587)."
              defaultChecked={smtp.secure}
            />
            {smtp.passwordSet && (
              <CheckField
                name="removePassword"
                label="Hinterlegtes Passwort entfernen"
              />
            )}
          </div>
          <dl className="mt-4 grid gap-x-8 gap-y-1 border-l-2 border-line-strong pl-3 text-sm text-ink-soft sm:grid-cols-[auto_minmax(0,1fr)]">
            <dt className="text-ink-mute">Absender</dt>
            <dd className="[overflow-wrap:anywhere]">
              {agency.emailFromAddress
                ? `${agency.emailFromName ? `${agency.emailFromName} · ` : ""}${agency.emailFromAddress}`
                : "–"}
              {!readiness.senderSet && " (Beispieladresse)"}
              {hasPermission(user, "settings.agency") && (
                <>
                  {" · "}
                  <Link href="/einstellungen/agentur" className="link">
                    in den Stammdaten ändern
                  </Link>
                </>
              )}
            </dd>
          </dl>
          <div className="mt-4">
            <SubmitButton
              className="btn btn-primary"
              pendingLabel="Wird gespeichert …"
            >
              Zugangsdaten speichern
            </SubmitButton>
          </div>
        </ActionForm>

        <div className="mt-6 grid gap-x-10 gap-y-5 border-t border-line pt-4 sm:grid-cols-2">
          <div>
            <h3 className="label mb-2">Verbindung prüfen</h3>
            <p className="mb-2 text-sm text-ink-mute">
              Meldet sich mit den gespeicherten Angaben am Server an, ohne etwas
              zu senden.
            </p>
            <ActionButton
              action={checkSmtpAction}
              className="btn btn-secondary"
              disabled={!smtp.host}
              title={smtp.host ? undefined : "Erst Zugangsdaten speichern"}
            >
              Verbindung prüfen
            </ActionButton>
            <p className="mt-2 text-sm text-ink-soft [overflow-wrap:anywhere]">
              {smtp.status === "ERROR" && smtp.lastError ? (
                <span className="text-red">
                  Letzte Prüfung am {at(smtp.lastErrorAt)}: {smtp.lastError}
                </span>
              ) : smtp.lastSuccessAt ? (
                `Zuletzt gelungen am ${at(smtp.lastSuccessAt)}.`
              ) : (
                "Noch nie geprüft."
              )}
            </p>
          </div>
          <div>
            <h3 className="label mb-2">Test-E-Mail senden</h3>
            <ActionForm
              action={sendTestMailAction}
              className="flex flex-wrap items-end gap-2"
            >
              <Field
                name="to"
                label="Empfänger"
                type="email"
                defaultValue={user.email}
                required
                size="sm"
                className="min-w-0 flex-1 basis-48"
              />
              <SubmitButton
                className="btn btn-secondary btn-sm"
                pendingLabel="Wird gesendet …"
                disabled={!smtp.host}
              >
                Test-E-Mail senden
              </SubmitButton>
            </ActionForm>
            <p className="mt-2 text-sm text-ink-mute">
              Geht auch im Testbetrieb wirklich hinaus – sie prüft den Server
              und steht danach im Postausgang.
            </p>
          </div>
        </div>

        <div className="mt-6 flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-t border-line pt-4">
          <p className="min-w-0 flex-1 basis-64 text-sm text-ink-soft">
            {readiness.mailLive
              ? "Echter Versand ist eingeschaltet."
              : "Echter Versand ist ausgeschaltet: Neue E-Mails bleiben im Testpostfach."}
            {readiness.mailLive &&
              !readiness.appLive &&
              " Die Installation läuft aber im Testbetrieb (APP_MODE) – es wird weiterhin nichts versendet."}
          </p>
          {readiness.mailLive ? (
            <ActionButton
              action={setMailModeAction}
              fields={{ live: false }}
              className="btn btn-secondary"
              confirm="Den echten Versand ausschalten? Neue E-Mails bleiben dann im Testpostfach."
            >
              Auf Testpostfach zurückstellen
            </ActionButton>
          ) : (
            <ActionButton
              action={setMailModeAction}
              fields={{ live: true }}
              className="btn btn-secondary"
              disabled={smtp.status !== "CONNECTED"}
              title={
                smtp.status !== "CONNECTED"
                  ? "Erst wenn „Verbindung prüfen“ gelungen ist"
                  : undefined
              }
              confirm="Echten Versand einschalten? Ab dann gehen Rechnungen, Briefings und Erinnerungen wirklich an Kunden."
            >
              Echten Versand einschalten
            </ActionButton>
          )}
        </div>
      </Section>

      <Section
        id="eingehend"
        title="Eingehende E-Mails"
        className="mt-10 scroll-mt-20 border-t border-line-strong pt-5"
        description="Ihr Postfach-Anbieter stellt Antworten von Kunden per Webhook zu. Eindeutige Nachrichten landen im Verlauf des Auftrags, alle anderen warten auf Ihre Zuordnung."
        actions={<State tone={inboundState.tone}>{inboundState.label}</State>}
      >
        <dl className="grid gap-x-6 gap-y-2 text-base sm:grid-cols-[10rem_minmax(0,1fr)]">
          <dt className="label sm:pt-1">Webhook-Adresse</dt>
          <dd>
            <code className="block rounded-sm border border-line bg-well px-2 py-1 text-sm [overflow-wrap:anywhere]">
              POST {inbound.url}
            </code>
          </dd>
          <dt className="label sm:pt-0.5">Geheimnis</dt>
          <dd className="text-ink-soft">
            <Secret set={inbound.secretSet} />
            <span className="mt-0.5 block text-sm text-ink-mute">
              {inbound.secretSet
                ? "Der Anbieter sendet es im Kopf „x-inbound-secret“. Es steht in der Umgebung der Installation (INBOUND_EMAIL_SECRET) und wird hier nicht angezeigt."
                : "Der Betreiber setzt INBOUND_EMAIL_SECRET (mindestens 8 Zeichen). Ohne Geheimnis nimmt die Adresse nichts an."}
            </span>
          </dd>
          <dt className="label sm:pt-0.5">Erwartet</dt>
          <dd className="text-sm text-ink-soft">
            JSON mit messageId, from, subject und text (wahlweise html,
            fromName, to, receivedAt). Dieselbe messageId ein zweites Mal legt
            nichts doppelt an.
          </dd>
          <dt className="label sm:pt-0.5">Bisher</dt>
          <dd className="text-ink-soft">
            <span className="num">{inbound.received}</span> empfangen,{" "}
            <span className="num">{inbound.needsReview}</span> zu prüfen ·{" "}
            <Link href="/eingang/e-mails" className="link">
              E-Mails ansehen
            </Link>
          </dd>
        </dl>
      </Section>

      <Section
        id="werbekonten"
        title="Werbekonten"
        className="mt-10 scroll-mt-20 border-t border-line-strong pt-5"
        description="Lesende Verbindung: Tageswerte je Kampagne werden abgerufen, im Werbekonto wird nichts geändert. Ohne Verbindung pflegen Sie Werte von Hand oder per CSV in der Auftragsakte."
      >
        <div className="grid gap-x-10 gap-y-8 sm:grid-cols-2">
          {[google, meta].map((view) => (
            <div key={view.key} className="min-w-0">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <h3 className="font-medium text-ink">{view.label}</h3>
                <State tone={STATUS[view.status].tone}>
                  {STATUS[view.status].label}
                </State>
              </div>
              <ul className="border-t border-line text-sm">
                {view.fields.map((f) => (
                  <li
                    key={f.key}
                    className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 border-b border-line py-1.5"
                  >
                    <span className="min-w-0 text-ink-soft [overflow-wrap:anywhere]">
                      {f.label}
                      {!f.secret && f.value && (
                        <span className="num ml-2 text-ink-mute">
                          {f.value}
                        </span>
                      )}
                    </span>
                    <Secret set={f.set} />
                  </li>
                ))}
              </ul>
              <p className="mt-2 text-sm text-ink-soft [overflow-wrap:anywhere]">
                {view.status === "NOT_CONFIGURED" &&
                  "Nicht verbunden. Die Zugangsdaten stammen aus Ihrem Konto beim Anbieter; ohne sie wird nichts abgerufen und kein Wert erfunden."}
                {view.status === "CONFIGURED" &&
                  "Zugangsdaten sind hinterlegt, aber noch nicht gegen den Anbieter geprüft."}
                {view.status === "CONNECTED" &&
                  `Zuletzt gelungen am ${at(view.lastSuccessAt)}.`}
                {view.status === "ERROR" && (
                  <span className="text-red">
                    Fehler am {at(view.lastErrorAt)}: {view.lastError}
                  </span>
                )}
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                <Dialog
                  trigger={
                    view.fields.some((f) => f.set)
                      ? "Zugangsdaten ändern …"
                      : "Zugangsdaten hinterlegen …"
                  }
                  triggerClassName="btn btn-secondary btn-sm"
                  title={`${view.label}: Zugangsdaten`}
                  description="Geheime Angaben werden verschlüsselt gespeichert und nie wieder angezeigt. Leere Felder lassen das Hinterlegte stehen."
                >
                  <ActionForm action={saveAdsCredentialsAction}>
                    <input type="hidden" name="key" value={view.key} />
                    <div className="space-y-3">
                      {view.fields.map((f, index) => (
                        <Field
                          key={f.key}
                          name={f.key}
                          label={f.label}
                          type={f.secret ? "password" : "text"}
                          autoComplete={f.secret ? "new-password" : "off"}
                          spellCheck={false}
                          maxLength={2000}
                          defaultValue={f.secret ? undefined : (f.value ?? "")}
                          placeholder={
                            f.secret && f.set
                              ? "hinterlegt – leer lassen, um es zu behalten"
                              : ""
                          }
                          hint={f.hint}
                          data-autofocus={index === 0 ? true : undefined}
                        />
                      ))}
                    </div>
                    <DialogActions>
                      <SubmitButton pendingLabel="Wird gespeichert …">
                        Zugangsdaten speichern
                      </SubmitButton>
                    </DialogActions>
                  </ActionForm>
                </Dialog>
                <ActionButton
                  action={checkAdsAction}
                  fields={{ key: view.key }}
                  className="btn btn-secondary btn-sm"
                  disabled={view.status === "NOT_CONFIGURED"}
                  title={
                    view.status === "NOT_CONFIGURED"
                      ? "Erst Zugangsdaten hinterlegen"
                      : undefined
                  }
                >
                  Verbindung prüfen
                </ActionButton>
                {view.fields.some((f) => f.set) && (
                  <ActionButton
                    action={removeAdsCredentialsAction}
                    fields={{ key: view.key }}
                    className="btn btn-quiet btn-sm"
                    confirm={`Zugangsdaten für ${view.label} entfernen? Die Konten stehen danach auf „nicht verbunden“. Bereits vorhandene Werte bleiben erhalten.`}
                  >
                    Entfernen
                  </ActionButton>
                )}
              </div>
            </div>
          ))}
        </div>

        <h3 className="label mb-2 mt-8">Konten und Zuordnung</h3>
        {accounts.length === 0 ? (
          <p className="border-y border-line py-4 text-sm text-ink-mute">
            Es ist noch kein Werbekonto angelegt. Konten legen Sie in der
            Auftragsakte unter „Google Ads“ oder „Meta Ads“ an – dort wird das
            Konto dem Kunden und der Leistung zugeordnet.
          </p>
        ) : (
          <ul className="border-t border-line-strong">
            {accounts.map((account) => {
              const view =
                account.platform === "GOOGLE_ADS"
                  ? google
                  : account.platform === "META_ADS"
                    ? meta
                    : null;
              const state = ACCOUNT_STATE[account.connection] ?? {
                label: account.connection,
                tone: "neutral" as Tone,
              };
              const tab =
                account.platform === "GOOGLE_ADS" ? "google-ads" : "meta-ads";
              const orders = account.links
                .map((l) => l.orderItem.order)
                .filter(
                  (o, i, all) => all.findIndex((x) => x.id === o.id) === i,
                );
              return (
                <li
                  key={account.id}
                  className="grid gap-x-6 gap-y-1 border-b border-line py-2.5 sm:grid-cols-[minmax(0,1fr)_auto]"
                >
                  <div className="min-w-0">
                    <p className="font-medium text-ink [overflow-wrap:anywhere]">
                      {account.name}{" "}
                      <span className="num ml-1 text-sm font-normal text-ink-mute">
                        {account.externalId ?? "ohne Kontonummer"}
                      </span>
                    </p>
                    <p className="text-sm text-ink-soft [overflow-wrap:anywhere]">
                      {view?.label ?? account.platform} ·{" "}
                      <Link
                        href={`/kunden/${account.company.id}`}
                        className="link"
                      >
                        {account.company.name}
                      </Link>
                      {orders.length === 0
                        ? " · keinem Auftrag zugeordnet"
                        : orders.map((o) => (
                            <span key={o.id}>
                              {" · "}
                              <Link
                                href={`/auftraege/${o.id}/${tab}`}
                                className="link"
                              >
                                {o.number}
                              </Link>
                            </span>
                          ))}
                    </p>
                    <p className="mt-0.5 text-sm text-ink-mute [overflow-wrap:anywhere]">
                      {account.lastSyncStatus === "ERROR" ? (
                        <span className="text-red">
                          {account.syncAttempts}. Fehlversuch:{" "}
                          {account.lastSyncError}{" "}
                          {account.nextRetryAt
                            ? `Nächster Versuch am ${at(account.nextRetryAt)}.`
                            : "Kein weiterer automatischer Versuch – bitte von Hand abrufen."}
                        </span>
                      ) : account.lastSyncAt ? (
                        `Zuletzt abgerufen am ${at(account.lastSyncAt)}; der Zeitgeber ruft alle sechs Stunden ab.`
                      ) : view && view.status !== "NOT_CONFIGURED" ? (
                        "Noch nicht abgerufen. Der Zeitgeber holt die letzten 14 Tage."
                      ) : (
                        "Kein Abruf: Die Anbindung ist nicht eingerichtet. Werte stammen aus Handeingabe oder CSV-Import."
                      )}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-start gap-x-3 gap-y-1.5 sm:flex-col sm:items-end">
                    <State tone={state.tone}>{state.label}</State>
                    {view &&
                      view.status !== "NOT_CONFIGURED" &&
                      account.externalId && (
                        <ActionButton
                          action={syncAdsAccountAction}
                          fields={{ accountId: account.id }}
                          className="btn btn-secondary btn-sm"
                        >
                          Jetzt abrufen
                        </ActionButton>
                      )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        <p className="mt-3 text-sm text-ink-mute">
          Für Google Analytics 4 und die Search Console gibt es in dieser
          Version keine Kontoverbindung; Website-Werte werden in der
          Auftragsakte gepflegt.
        </p>
      </Section>

      <Section
        id="zeitgeber"
        title="Zeitgeber"
        className="mt-10 scroll-mt-20 border-t border-line-strong pt-5"
        description="Löst alles aus, was von der Uhr abhängt: zeitgesteuerte Regeln, Monatslauf, fällige Positionen, E-Mail-Versand und den Abruf verbundener Werbekonten. Mehrfache und gleichzeitige Aufrufe richten nichts doppelt an."
        actions={
          <ActionButton
            action={runTickAction}
            className="btn btn-secondary btn-sm"
          >
            Jetzt ausführen
          </ActionButton>
        }
      >
        <dl className="grid gap-x-6 gap-y-2 text-base sm:grid-cols-[10rem_minmax(0,1fr)]">
          <dt className="label sm:pt-0.5">Letzter Lauf</dt>
          <dd className="text-ink-soft">
            <span className="num">{at(scheduler.lastRunAt)}</span>{" "}
            <State tone={schedulerState.tone} className="ml-2">
              {schedulerState.label}
            </State>
          </dd>
          <dt className="label sm:pt-1">Aufruf von außen</dt>
          <dd>
            <code className="block rounded-sm border border-line bg-well px-2 py-1 text-sm [overflow-wrap:anywhere]">
              POST {scheduler.url}
            </code>
            <span className="mt-1 block text-sm text-ink-mute">
              Mit dem Kopf „x-cron-secret“, alle 5 bis 15 Minuten. Geheimnis
              (CRON_SECRET): <Secret set={scheduler.secretSet} />
            </span>
          </dd>
          <dt className="label sm:pt-0.5">Interner Zeitgeber</dt>
          <dd className="text-ink-soft">
            {scheduler.internal
              ? "Eingeschaltet (INTERNAL_SCHEDULER=1): alle fünf Minuten ein Lauf im Serverprozess."
              : "Ausgeschaltet. Der Betreiber kann ihn mit INTERNAL_SCHEDULER=1 einschalten, wenn kein Aufruf von außen möglich ist."}
          </dd>
        </dl>
        {scheduler.steps.length > 0 && (
          <ol className="mt-4 border-t border-line text-sm">
            {scheduler.steps.map((step) => (
              <li
                key={step.key}
                className="grid gap-x-4 gap-y-0.5 border-b border-line py-1.5 sm:grid-cols-[14rem_minmax(0,1fr)]"
              >
                <div className="min-w-0">
                  <p className="font-medium text-ink">{step.label}</p>
                  <State tone={step.ok ? "ok" : "bad"}>
                    {step.ok ? "erledigt" : "fehlgeschlagen"}
                  </State>
                </div>
                <p
                  className={`min-w-0 [overflow-wrap:anywhere] ${step.ok ? "text-ink-soft" : "text-red"}`}
                >
                  {step.detail}
                </p>
              </li>
            ))}
          </ol>
        )}
        {hasPermission(user, "automation.manage") && (
          <p className="mt-3">
            <Link href="/einstellungen/automationen" className="link text-sm">
              Regeln ansehen
            </Link>
          </p>
        )}
      </Section>

      <Section
        id="assistent"
        title="Assistent (KI-Anbieter)"
        className="mt-10 scroll-mt-20 border-t border-line-strong pt-5"
        description="Optional. Alle Prüfungen und Zusammenstellungen funktionieren auch ohne KI-Anbieter."
      >
        <p className="text-base text-ink-soft">
          Schlüssel hinterlegt:{" "}
          <State tone={assistant ? "ok" : "open"} className="ml-1">
            {assistant ? "ja" : "nein"}
          </State>
        </p>
        <p className="mt-1 text-sm text-ink-mute">
          {assistant
            ? "Der Schlüssel steht in der Umgebung der Installation (ANTHROPIC_API_KEY) und wird hier nicht angezeigt. Ob der Anbieter erreichbar ist, zeigt sich bei der ersten Anfrage."
            : "Der Betreiber setzt ANTHROPIC_API_KEY in der Umgebung der Installation. Bis dahin arbeitet der Assistent ausschließlich mit festen Prüfregeln – es wird nichts an einen Anbieter gesendet."}
        </p>
      </Section>
    </div>
  );
}
