import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ActionButton, ActionForm, SelectField, SubmitButton } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { PageHeader, Pagination, Section, State } from "@/components/ui/page";
import { orderScope } from "@/lib/access";
import { formatInstant } from "@/lib/dates";
import { db } from "@/lib/db";
import { hrefWith, pageParam, param, paramOf, type RawParams } from "@/lib/params";
import { requirePermission } from "@/lib/session";
import { getAgency } from "@/lib/settings";
import { parseRunLog, RECIPIENT_LABELS, ruleConditions, ruleDefinition, ruleRecipients, type RecipientToken, type RunLogEntry } from "@/server/automation";
import type { Prisma } from "@/generated/prisma/client";
import { retryRunAction, saveRuleAction, testRuleAction, toggleRuleAction } from "../actions";
import { loadConsiderations, ruleSentence, RUN_STATUS, STEP_STATUS } from "../data";

export const metadata: Metadata = { title: "Regel" };

const PAGE_SIZE = 15;
const FILTERS = ["alle", "fehlgeschlagen", "uebersprungen", "probe"] as const;
const FILTER_LABEL: Record<(typeof FILTERS)[number], string> = { alle: "Alle Läufe", fehlgeschlagen: "Fehlgeschlagen", uebersprungen: "Übersprungen", probe: "Probeläufe" };
const TOKENS: RecipientToken[] = ["LEAD", "TEAM", "OWNER", "ACCOUNTING"];

function StepLog({ entries }: { entries: RunLogEntry[] }) {
  if (entries.length === 0) return <p className="text-sm text-ink-mute">Zu diesem Lauf gibt es keine Schritte.</p>;
  return (
    <ol className="border-t border-line text-sm">
      {entries.map((entry, index) => {
        const status = STEP_STATUS[entry.status] ?? { label: entry.status, tone: "neutral" as const };
        return (
          <li key={index} className="grid gap-x-4 gap-y-0.5 border-b border-line py-1.5 sm:grid-cols-[14rem_minmax(0,1fr)]">
            <div className="min-w-0">
              <p className="font-medium text-ink [overflow-wrap:anywhere]">{entry.label}</p>
              <State tone={status.tone}>{status.label}</State>
            </div>
            <p className="min-w-0 text-ink-soft [overflow-wrap:anywhere]">{entry.detail}</p>
          </li>
        );
      })}
    </ol>
  );
}

export default async function RulePage({ params, searchParams }: { params: Promise<{ key: string }>; searchParams: Promise<RawParams> }) {
  const user = await requirePermission("automation.manage");
  const { key } = await params;
  const query = await searchParams;
  const def = ruleDefinition(key);
  const rule = def ? await db.automationRule.findUnique({ where: { key } }) : null;
  if (!def || !rule) notFound();

  const filter = paramOf(query, "zustand", FILTERS, "alle");
  const page = pageParam(query);
  const testId = param(query, "lauf");
  const where: Prisma.AutomationRunWhereInput = {
    ruleId: rule.id,
    ...(filter === "fehlgeschlagen" ? { status: "FAILED", isTest: false } : filter === "uebersprungen" ? { status: "SKIPPED", isTest: false } : filter === "probe" ? { isTest: true } : { isTest: false }),
  };
  const [agency, frame, total, runs, failedCount, testRun, orders] = await Promise.all([
    getAgency(),
    loadConsiderations(),
    db.automationRun.count({ where }),
    db.automationRun.findMany({ where, orderBy: { startedAt: "desc" }, skip: (page - 1) * PAGE_SIZE, take: PAGE_SIZE }),
    db.automationRun.count({ where: { ruleId: rule.id, status: "FAILED", isTest: false } }),
    testId ? db.automationRun.findFirst({ where: { id: testId, ruleId: rule.id, isTest: true } }) : null,
    db.order.findMany({ where: { AND: [orderScope(user), { status: { in: ["PREPARING", "ACTIVE", "PAUSED", "COMPLETED"] } }] }, orderBy: { createdAt: "desc" }, take: 60, select: { id: true, number: true, title: true, company: { select: { name: true } } } }),
  ]);
  const orderIds = [...new Set([...runs, ...(testRun ? [testRun] : [])].map((r) => r.orderId).filter((id): id is string => !!id))];
  const runOrders = orderIds.length ? await db.order.findMany({ where: { AND: [orderScope(user), { id: { in: orderIds } }] }, select: { id: true, number: true, company: { select: { name: true } } } }) : [];
  const orderOf = (id: string | null) => runOrders.find((o) => o.id === id);

  const sentence = ruleSentence(rule, def);
  const conditions = ruleConditions(rule, def);
  const recipients = ruleRecipients(rule, def);
  const path = `/einstellungen/automationen/${rule.key}`;
  const sendsToClients = ["material_incomplete", "quote_accepted", "contingent_low", "project_finished"].includes(rule.key);

  return (
    <div className="max-w-4xl">
      <PageHeader
        eyebrow={
          <Link href="/einstellungen/automationen" className="inline-flex items-center gap-1 hover:text-ink">
            <Icon name="chevron-left" size={12} /> Regeln
          </Link>
        }
        title={rule.name}
        description={def.description}
        actions={
          <>
            <State tone={rule.enabled ? "ok" : "open"}>{rule.enabled ? "läuft" : "pausiert"}</State>
            <ActionButton action={toggleRuleAction} fields={{ key: rule.key, enabled: !rule.enabled }} className="btn btn-secondary">
              <Icon name={rule.enabled ? "pause" : "play"} size={14} />
              {rule.enabled ? "Regel pausieren" : "Regel fortsetzen"}
            </ActionButton>
          </>
        }
      />

      {!rule.enabled && (
        <p className="notice notice-info mb-6 text-sm">
          Die Regel ist pausiert und führt nichts aus. {def.pausedHint} Vorgänge aus dieser Zeit stehen im Protokoll als „übersprungen“ und lassen sich einzeln nachholen.
        </p>
      )}

      <dl className="grid gap-x-6 gap-y-3 border-y border-line-strong py-4 sm:grid-cols-[8rem_minmax(0,1fr)]">
        <dt className="label sm:pt-0.5">Auslöser</dt>
        <dd className="text-ink">{sentence.trigger}</dd>
        <dt className="label sm:pt-0.5">Bedingung</dt>
        <dd className="text-ink-soft [overflow-wrap:anywhere]">{sentence.condition}</dd>
        <dt className="label sm:pt-0.5">Aktion</dt>
        <dd>
          <ol className="list-decimal space-y-0.5 pl-5 text-ink-soft">
            {sentence.steps.map((s) => (
              <li key={s.key} className={s.enabled ? "" : "text-ink-mute line-through decoration-line-strong"}>
                {s.label}
              </li>
            ))}
          </ol>
        </dd>
        <dt className="label sm:pt-0.5">Empfänger</dt>
        <dd className="text-ink-soft">{sentence.recipients.join(", ") || "–"}</dd>
      </dl>

      <Section title="Regel ändern" className="mt-8" description="Änderungen gelten für künftige Vorgänge. Bereits gelaufene Vorgänge bleiben, wie sie sind.">
        <ActionForm action={saveRuleAction} key={rule.updatedAt.toISOString()}>
          <input type="hidden" name="key" value={rule.key} />
          <div className="grid gap-x-10 gap-y-6 sm:grid-cols-2">
            {def.conditionFields.length > 0 && (
              <fieldset className="sm:col-span-2">
                <legend className="label mb-2">Bedingung</legend>
                <ul className="space-y-2">
                  {def.conditionFields.map((field) => (
                    <li key={field.key} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-ink-soft">
                      <label htmlFor={`condition-${field.key}`}>{field.label}</label>
                      <input id={`condition-${field.key}`} name={`condition-${field.key}`} type="number" inputMode="numeric" min={field.min} max={field.max} step={1} defaultValue={Number(conditions[field.key] ?? 0)} required className="input input-sm num w-20" />
                      <span>{field.unit}</span>
                    </li>
                  ))}
                </ul>
              </fieldset>
            )}
            <fieldset>
              <legend className="label mb-2">Schritte</legend>
              <ul className="space-y-1.5">
                {sentence.steps.map((s) => (
                  <li key={s.key}>
                    <label className="flex items-start gap-2.5 text-ink-soft">
                      <input type="checkbox" name={`step-${s.key}`} defaultChecked={s.enabled} className="check mt-0.5" />
                      <span>{s.label}</span>
                    </label>
                  </li>
                ))}
              </ul>
              <p className="mt-2 text-sm text-ink-mute">Ein ausgeschalteter Schritt bleibt von Hand möglich.</p>
            </fieldset>
            <fieldset>
              <legend className="label mb-2">Wer informiert wird</legend>
              <ul className="space-y-1.5">
                {TOKENS.map((token) => (
                  <li key={token}>
                    <label className="flex items-center gap-2.5 text-ink-soft">
                      <input type="checkbox" name={`recipient-${token}`} defaultChecked={recipients.includes(token)} className="check" />
                      {RECIPIENT_LABELS[token]}
                    </label>
                  </li>
                ))}
              </ul>
              <p className="mt-2 text-sm text-ink-mute">Ist beim Auftrag niemand zuständig, geht die Meldung an die Inhaber.</p>
            </fieldset>
            <div className="sm:col-span-2">
              <label className="flex items-start gap-2.5 text-ink-soft">
                <input type="checkbox" name="respectQuietHours" defaultChecked={rule.respectQuietHours} className="check mt-0.5" />
                <span>
                  Ruhezeit, arbeitsfreie Tage und Feiertage beachten
                  <span className="block text-sm text-ink-mute">
                    {sendsToClients ? `Nachrichten an Kunden warten bis zum nächsten zulässigen Zeitpunkt (${frame.quietText}${frame.freeDays ? `, nicht an: ${frame.freeDays}` : ""}).` : "Diese Regel schreibt nicht an Kunden; die Angabe wirkt sich hier nicht aus."}
                    {sendsToClients && frame.optedOut > 0 && ` ${frame.optedOut} ${frame.optedOut === 1 ? "Kontakt hat" : "Kontakte haben"} Erinnerungen abbestellt und ${frame.optedOut === 1 ? "erhält" : "erhalten"} keine.`}
                    {rule.key === "new_care_month" && frame.pausedContracts > 0 && ` ${frame.pausedContracts} ${frame.pausedContracts === 1 ? "Vertrag ist" : "Verträge sind"} pausiert – dafür entsteht kein Monat.`}
                  </span>
                </span>
              </label>
            </div>
          </div>
          <div className="mt-5">
            <SubmitButton className="btn btn-primary" pendingLabel="Wird gespeichert …">
              Regel speichern
            </SubmitButton>
          </div>
        </ActionForm>
      </Section>

      <Section id="probelauf" title="Probelauf" className="mt-10 scroll-mt-20 border-t border-line-strong pt-5" description="Zeigt an einem echten Vorgang, was die Regel tun würde – ohne etwas anzulegen, zu ändern oder zu versenden. Es gilt der gespeicherte Stand der Regel.">
        <ActionForm action={testRuleAction} className="flex flex-wrap items-end gap-x-3 gap-y-2">
          <input type="hidden" name="key" value={rule.key} />
          <SelectField name="orderId" label="An welchem Auftrag" size="sm" className="w-full min-w-0 sm:w-96" defaultValue={testRun?.orderId ?? ""}>
            <option value="">Jüngsten passenden Vorgang suchen</option>
            {orders.map((o) => (
              <option key={o.id} value={o.id}>
                {o.number} · {o.company.name.length > 40 ? `${o.company.name.slice(0, 39)}…` : o.company.name}
              </option>
            ))}
          </SelectField>
          <SubmitButton className="btn btn-secondary btn-sm" pendingLabel="Probelauf läuft …">
            Probelauf starten
          </SubmitButton>
        </ActionForm>
        {testRun && (
          <div className="mt-4" aria-live="polite">
            <p className="mb-2 text-sm text-ink-soft">
              Probelauf vom <span className="num">{formatInstant(testRun.startedAt, agency.timezone)}</span>
              {orderOf(testRun.orderId) && (
                <>
                  {" "}
                  an{" "}
                  <Link href={`/auftraege/${testRun.orderId}`} className="link">
                    {orderOf(testRun.orderId)!.number}
                  </Link>{" "}
                  ({orderOf(testRun.orderId)!.company.name})
                </>
              )}
              . Es wurde nichts verändert.
            </p>
            <StepLog entries={parseRunLog(testRun.log)} />
            {testRun.error && <p className="notice notice-bad mt-2 text-sm">Der Probelauf ist abgebrochen: {testRun.error}</p>}
          </div>
        )}
      </Section>

      <Section
        id="protokoll"
        title="Protokoll"
        className="mt-10 scroll-mt-20 border-t border-line-strong pt-5"
        description="Jeder Vorgang löst die Regel genau einmal aus. Eine Wiederholung führt nur aus, was beim ersten Versuch nicht gelungen ist."
        actions={
          <nav aria-label="Protokoll filtern" className="flex flex-wrap gap-1">
            {FILTERS.map((f) => (
              <Link key={f} href={`${hrefWith(path, {}, { zustand: f === "alle" ? null : f })}#protokoll`} className={`btn btn-sm ${f === filter ? "btn-secondary" : "btn-quiet"}`} aria-current={f === filter ? "true" : undefined}>
                {FILTER_LABEL[f]}
                {f === "fehlgeschlagen" && failedCount > 0 && <span className="num text-red">{failedCount}</span>}
              </Link>
            ))}
          </nav>
        }
      >
        {runs.length === 0 ? (
          <p className="border-y border-line py-4 text-sm text-ink-mute">
            {filter === "alle" ? "Diese Regel ist noch nie ausgelöst worden. Mit einem Probelauf sehen Sie, was sie tun würde." : filter === "fehlgeschlagen" ? "Kein Lauf ist fehlgeschlagen." : filter === "uebersprungen" ? "Während einer Pause wurde kein Vorgang übersprungen." : "Es gibt noch keinen Probelauf."}
          </p>
        ) : (
          <ul className="border-t border-line-strong">
            {runs.map((run) => {
              const status = RUN_STATUS[run.status] ?? { label: run.status, tone: "neutral" as const };
              const order = orderOf(run.orderId);
              const log = parseRunLog(run.log);
              const retryable = !run.isTest && (run.status === "FAILED" || run.status === "SKIPPED");
              return (
                <li key={run.id} id={`lauf-${run.id}`} className="border-b border-line py-2.5">
                  <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-4 gap-y-1">
                    <div className="min-w-0">
                      <p className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
                        <span className="num text-sm text-ink-soft">{formatInstant(run.startedAt, agency.timezone)}</span>
                        <State tone={status.tone}>{status.label}</State>
                        {run.attempts > 1 && <span className="num text-sm text-ink-mute">{run.attempts} Versuche</span>}
                      </p>
                      <p className="mt-0.5 text-sm text-ink-soft [overflow-wrap:anywhere]">
                        {order ? (
                          <>
                            <Link href={`/auftraege/${order.id}`} className="link">
                              {order.number}
                            </Link>{" "}
                            · {order.company.name}
                          </>
                        ) : (
                          <span className="text-ink-mute">{run.orderId ? "Auftrag außerhalb Ihres Zugriffs" : "Ohne Auftrag"}</span>
                        )}
                      </p>
                      {run.error && <p className="mt-1 text-sm text-red [overflow-wrap:anywhere]">Fehler: {run.error}</p>}
                    </div>
                    {retryable && (
                      <ActionButton
                        action={retryRunAction}
                        fields={{ runId: run.id }}
                        className="btn btn-secondary btn-sm"
                        confirm={run.status === "SKIPPED" ? "Diesen übersprungenen Vorgang jetzt nachholen? Die Regel führt ihre Schritte für ihn aus." : undefined}
                        disabled={run.status === "SKIPPED" && !rule.enabled}
                        title={run.status === "SKIPPED" && !rule.enabled ? "Erst die Regel fortsetzen" : undefined}
                      >
                        <Icon name="refresh" size={12} />
                        {run.status === "SKIPPED" ? "Nachholen" : "Wiederholen"}
                      </ActionButton>
                    )}
                  </div>
                  <details className="group mt-1.5 text-sm">
                    <summary className="inline-flex list-none items-center gap-1 text-ink-mute hover:text-ink [&::-webkit-details-marker]:hidden">
                      <Icon name="chevron-right" size={12} className="transition-transform group-open:rotate-90" />
                      <span className="underline decoration-line-strong underline-offset-2">
                        {log.length} {log.length === 1 ? "Schritt" : "Schritte"} ansehen
                      </span>
                    </summary>
                    <div className="mt-2">
                      <StepLog entries={log} />
                    </div>
                  </details>
                </li>
              );
            })}
          </ul>
        )}
        <Pagination page={page} pageSize={PAGE_SIZE} total={total} hrefFor={(p) => `${hrefWith(path, query, { seite: p, lauf: null })}#protokoll`} />
      </Section>
    </div>
  );
}
