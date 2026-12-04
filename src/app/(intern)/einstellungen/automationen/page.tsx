import type { Metadata } from "next";
import Link from "next/link";
import { ActionButton } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { PageHeader, Section, State } from "@/components/ui/page";
import { formatInstant } from "@/lib/dates";
import { hasPermission } from "@/lib/permissions";
import { requirePermission } from "@/lib/session";
import { ensureDefaultRules } from "@/server/automation";
import { schedulerView } from "@/server/integrations";
import { toggleRuleAction } from "./actions";
import { loadConsiderations, loadRules } from "./data";

export const metadata: Metadata = { title: "Regeln" };

export default async function RulesPage() {
  const user = await requirePermission("automation.manage");
  let rules = await loadRules();
  if (rules.length === 0) {
    // Frische Installation: die vorbereiteten Regeln anlegen (bestehende bleiben unberührt).
    await ensureDefaultRules();
    rules = await loadRules();
  }
  const [frame, scheduler] = await Promise.all([
    loadConsiderations(),
    schedulerView(),
  ]);
  const failed = rules.reduce((sum, r) => sum + r.failed, 0);
  const paused = rules.filter((r) => !r.rule.enabled).length;
  const schedulerStale = scheduler.stale;

  return (
    <div className="max-w-4xl">
      <PageHeader
        title="Regeln"
        description="Was nach einem Vorgang von selbst geschieht. Jede Regel lässt sich ändern, an einem Auftrag testen und pausieren. Regeln bereiten vor und erinnern – Rechnungen ausstellen, Preise oder Budgets ändern und veröffentlichen bleibt Ihre Entscheidung."
      />

      {(failed > 0 || schedulerStale) && (
        <div className="notice notice-warn mb-6 text-sm">
          <div className="min-w-0 space-y-1">
            {failed > 0 && (
              <p>
                {failed === 1
                  ? "Ein Lauf ist fehlgeschlagen"
                  : `${failed} Läufe sind fehlgeschlagen`}{" "}
                und {failed === 1 ? "wartet" : "warten"} auf eine Wiederholung.
                Die betroffene Regel ist unten markiert.
              </p>
            )}
            {schedulerStale && (
              <p>
                Der Zeitgeber ist{" "}
                {scheduler.lastRunAt
                  ? `zuletzt am ${formatInstant(scheduler.lastRunAt, frame.timezone)} gelaufen`
                  : "noch nie gelaufen"}
                . Zeitabhängige Regeln (Materialerinnerung, neuer
                Betreuungsmonat, Kontingent) werden erst mit ihm ausgelöst.{" "}
                {hasPermission(user, "settings.integrations") ? (
                  <Link
                    href="/einstellungen/integrationen#zeitgeber"
                    className="link"
                  >
                    Zeitgeber ansehen
                  </Link>
                ) : (
                  "Der Zeitgeber steht unter Integrationen."
                )}
              </p>
            )}
          </div>
        </div>
      )}

      <ol className="border-t border-line-strong">
        {rules.map(({ rule, def, sentence, failed: ruleFailed }) => {
          const active = sentence.steps.filter((s) => s.enabled);
          const href = `/einstellungen/automationen/${rule.key}`;
          return (
            <li
              key={rule.id}
              className="grid gap-x-6 gap-y-2 border-b border-line py-4 sm:grid-cols-[minmax(0,1fr)_auto]"
            >
              <div className="min-w-0">
                <h2 className="text-md">
                  <Link href={href} className="hover:underline">
                    {rule.name}
                  </Link>
                </h2>
                <p
                  className={`mt-1 text-base [overflow-wrap:anywhere] ${rule.enabled ? "text-ink-soft" : "text-ink-mute"}`}
                >
                  <span className="text-ink-mute">Wenn</span>{" "}
                  {sentence.condition.replace(/\.$/, "")}
                  <span className="text-ink-mute">, dann:</span>{" "}
                  {active.map((s) => s.label).join(" · ")}.
                </p>
                <p className="mt-1 text-sm text-ink-mute">
                  Informiert: {sentence.recipients.join(", ")}
                  {sentence.steps.length > active.length &&
                    ` · ${sentence.steps.length - active.length} ${sentence.steps.length - active.length === 1 ? "Schritt" : "Schritte"} ausgeschaltet`}
                  {!rule.respectQuietHours && " · sendet auch in der Ruhezeit"}
                </p>
                {!rule.enabled && (
                  <p className="mt-1 text-sm text-ink-soft">
                    Solange pausiert: {def.pausedHint}
                  </p>
                )}
              </div>
              <div className="flex flex-wrap items-start gap-x-4 gap-y-2 sm:flex-col sm:items-end sm:gap-y-1.5">
                <State tone={rule.enabled ? "ok" : "open"}>
                  {rule.enabled ? "läuft" : "pausiert"}
                </State>
                {ruleFailed > 0 && (
                  <Link
                    href={`${href}?zustand=fehlgeschlagen#protokoll`}
                    className="state state-bad hover:underline"
                  >
                    {ruleFailed} fehlgeschlagen
                  </Link>
                )}
                <p className="num text-sm text-ink-mute">
                  {rule.lastRunAt
                    ? `zuletzt ${formatInstant(rule.lastRunAt, frame.timezone)}`
                    : "noch nie gelaufen"}
                </p>
                <div className="flex flex-wrap gap-2 sm:mt-1">
                  <Link href={href} className="btn btn-secondary btn-sm">
                    Ändern und testen
                  </Link>
                  <ActionButton
                    action={toggleRuleAction}
                    fields={{ key: rule.key, enabled: !rule.enabled }}
                    className="btn btn-quiet btn-sm"
                    ariaLabel={`${rule.name} ${rule.enabled ? "pausieren" : "fortsetzen"}`}
                  >
                    <Icon name={rule.enabled ? "pause" : "play"} size={12} />
                    {rule.enabled ? "Pausieren" : "Fortsetzen"}
                  </ActionButton>
                </div>
              </div>
            </li>
          );
        })}
      </ol>
      <p className="mt-2 text-sm text-ink-mute">
        {rules.length} Regeln,{" "}
        {paused === 0 ? "alle laufen" : `${paused} pausiert`}.
      </p>

      <Section
        title="Was jede Regel beachtet"
        className="mt-10 border-t border-line-strong pt-5"
        description="Automatische Nachrichten an Kunden halten sich an diese Vorgaben und an Absprachen mit einzelnen Kunden. Nachrichten, die Sie selbst auslösen, gehen sofort hinaus."
      >
        <dl className="grid gap-x-8 gap-y-3 text-base sm:grid-cols-2">
          <div>
            <dt className="label">Ruhezeit und Zeitzone</dt>
            <dd className="mt-0.5 text-ink-soft">
              {frame.quietText}
              {frame.freeDays ? `, nicht an: ${frame.freeDays}` : ""}. Zeitzone{" "}
              {frame.timezone}.
              <br />
              {frame.nextSend ? (
                <>
                  Eine Erinnerung, die jetzt fällig wird, ginge am{" "}
                  <span className="num text-ink">
                    {formatInstant(frame.nextSend, frame.timezone)}
                  </span>{" "}
                  hinaus.
                </>
              ) : (
                "Eine Erinnerung, die jetzt fällig wird, ginge sofort hinaus."
              )}
            </dd>
          </div>
          <div>
            <dt className="label">Feiertage</dt>
            <dd className="mt-0.5 text-ink-soft">
              {frame.nextHoliday
                ? `Nächster freier Tag: ${frame.nextHoliday}. In den nächsten 90 Tagen sind ${frame.holidaysAhead} eingetragen.`
                : "Es ist kein kommender Feiertag eingetragen – an Feiertagen würde daher gesendet."}
            </dd>
          </div>
          <div>
            <dt className="label">Abbestellte Erinnerungen</dt>
            <dd className="mt-0.5 text-ink-soft">
              {frame.optedOut === 0
                ? "Kein Kontakt hat Erinnerungen abbestellt."
                : `${frame.optedOut} ${frame.optedOut === 1 ? "Kontakt hat" : "Kontakte haben"} Erinnerungen im Portalkonto abbestellt und ${frame.optedOut === 1 ? "erhält" : "erhalten"} keine. Die Regel meldet das intern, statt zu senden.`}
            </dd>
          </div>
          <div>
            <dt className="label">Zahlungszusagen und Pausen</dt>
            <dd className="mt-0.5 text-ink-soft">
              {frame.pausedInvoices === 0
                ? "Zu keiner offenen Rechnung sind Erinnerungen pausiert."
                : `Zu ${frame.pausedInvoices} offenen ${frame.pausedInvoices === 1 ? "Rechnung" : "Rechnungen"} sind Erinnerungen pausiert${frame.promises ? ` (${frame.promises} mit Zahlungszusage)` : ""}.`}{" "}
              {frame.pausedContracts === 0
                ? "Kein Betreuungsvertrag ist pausiert."
                : `${frame.pausedContracts} ${frame.pausedContracts === 1 ? "Betreuungsvertrag ist" : "Betreuungsverträge sind"} pausiert – für sie entsteht kein Monat.`}
            </dd>
          </div>
        </dl>
        {hasPermission(user, "settings.agency") && (
          <p className="mt-4">
            <Link href="/einstellungen/arbeitszeiten" className="link text-sm">
              Arbeitszeiten, Ruhezeit und Feiertage ändern
            </Link>
          </p>
        )}
      </Section>
    </div>
  );
}
