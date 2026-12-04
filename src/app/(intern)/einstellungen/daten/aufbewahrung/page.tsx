import Link from "next/link";
import { ActionForm, CheckField, Field, SubmitButton } from "@/components/ui/form";
import { Section } from "@/components/ui/page";
import { formatDay, formatInstant } from "@/lib/dates";
import { db } from "@/lib/db";
import { requirePermission } from "@/lib/session";
import { RETENTION_LIMITS, retentionPreview } from "@/server/retention";
import { runRetentionAction, saveRetentionAction } from "../actions";

const range = (key: keyof typeof RETENTION_LIMITS) => ({ min: RETENTION_LIMITS[key].min, max: RETENTION_LIMITS[key].max });

export default async function RetentionPage() {
  await requirePermission("settings.agency");
  const [preview, runs] = await Promise.all([retentionPreview(db), db.auditLog.findMany({ where: { action: "retention.run" }, orderBy: { at: "desc" }, take: 5 })]);
  const { config, documents } = preview;
  const due = preview.rules.filter((rule) => rule.count > 0);

  return (
    <div className="grid gap-10">
      <Section title="Fristen" description="Die Fristen legen fest, ab wann etwas gelöscht oder anonymisiert werden darf. Gelöscht wird erst, wenn Sie unten einen Lauf bestätigen.">
        <ActionForm action={saveRetentionAction} className="grid max-w-3xl gap-x-6 gap-y-4 border-t border-line-strong pt-4 sm:grid-cols-2">
          <Field name="documentYears" label="Belege und Angebote (Jahre)" type="number" inputMode="numeric" defaultValue={config.documentYears} {...range("documentYears")} required hint="Gesetzliche Aufbewahrung, mindestens 8 Jahre. Belege werden nie durch einen Lauf gelöscht; die Frist bestimmt, ab wann ein archivierter Kunde anonymisiert werden darf." />
          <Field name="projectFileYears" label="Projektdateien (Jahre nach Abschluss)" type="number" inputMode="numeric" defaultValue={config.projectFileYears} {...range("projectFileYears")} required hint="Material, Entwürfe und Arbeitsdateien abgeschlossener Aufträge." />
          <Field name="leadMonths" label="Anfragen ohne Auftrag (Monate)" type="number" inputMode="numeric" defaultValue={config.leadMonths} {...range("leadMonths")} required hint="Danach werden Name und Kontaktdaten der Anfrage entfernt." />
          <Field name="outboxDays" label="E-Mail-Kopien (Tage)" type="number" inputMode="numeric" defaultValue={config.outboxDays} {...range("outboxDays")} required hint="Postausgang und Testpostfach." />
          <Field name="exportDays" label="Exportdateien (Tage)" type="number" inputMode="numeric" defaultValue={config.exportDays} {...range("exportDays")} required hint="ZIP-Dateien aus Kunden- und Buchhaltungsexport." />
          <div className="sm:col-span-2">
            <SubmitButton>Fristen speichern</SubmitButton>
          </div>
        </ActionForm>
      </Section>

      <Section title="Vorschau: Was ein Lauf jetzt träfe" description={`Stand ${formatInstant(new Date())}. Die Zahlen werden beim Bestätigen noch einmal geprüft; haben sie sich geändert, geschieht nichts.`}>
        <ActionForm action={runRetentionAction} className="grid gap-0">
          <ul className="border-t border-line-strong">
            {preview.rules.map((rule) => (
              <li key={rule.key} className="grid gap-x-6 gap-y-1 border-b border-line py-3 sm:grid-cols-[1.25rem_minmax(0,1fr)_7rem]">
                <input type="hidden" name={`expected_${rule.key}`} value={rule.count} />
                <input type="checkbox" name="rules[]" value={rule.key} disabled={rule.count === 0} className="check mt-1" aria-label={`${rule.label} in den Lauf aufnehmen`} />
                <div className="min-w-0">
                  <p className="font-semibold text-ink">{rule.label}</p>
                  <p className="text-sm text-ink-mute">
                    {rule.period} · Stichtag <span className="num">{formatDay(rule.cutoff)}</span>
                  </p>
                  <p className="mt-1 max-w-2xl text-sm text-ink-soft">{rule.effect}</p>
                  {rule.samples.length > 0 && (
                    <ul className="mt-1.5 text-sm text-ink-mute">
                      {rule.samples.map((sample, index) => (
                        <li key={index} className="[overflow-wrap:anywhere]">
                          {sample}
                        </li>
                      ))}
                      {rule.count > rule.samples.length && rule.key !== "outbox" && <li>und {rule.count - rule.samples.length} weitere</li>}
                    </ul>
                  )}
                </div>
                <p className="text-sm sm:text-right">
                  <span className={`num text-md font-semibold ${rule.count > 0 ? "text-ink" : "text-ink-mute"}`}>{rule.count.toLocaleString("de-DE")}</span>
                  <span className="ml-1.5 text-ink-mute">{rule.count === 0 ? "nichts fällig" : "betroffen"}</span>
                </p>
              </li>
            ))}
          </ul>
          {due.length === 0 ? (
            <p className="py-4 text-sm text-ink-mute">Derzeit ist nichts fällig. Ein Lauf ist nicht nötig.</p>
          ) : (
            <div className="grid gap-3 pt-4">
              <CheckField name="confirmed" label="Ich habe die Vorschau geprüft. Die gewählten Datensätze sollen endgültig gelöscht oder anonymisiert werden." hint="Das lässt sich nur über eine Datensicherung rückgängig machen. Der Lauf steht im Änderungsprotokoll." />
              <div>
                <SubmitButton className="btn btn-danger" pendingLabel="Lauf wird ausgeführt …">
                  Gewählte Regeln jetzt ausführen
                </SubmitButton>
              </div>
            </div>
          )}
        </ActionForm>
      </Section>

      <Section title="Belege" description="Rechnungen, Stornos und Gutschriften mit PDF und E-Rechnung sind nach dem Ausstellen unveränderlich.">
        <dl className="grid max-w-3xl gap-x-8 gap-y-2 border-t border-line-strong pt-3 text-sm sm:grid-cols-3">
          <div>
            <dt className="label">Ausgestellte Belege</dt>
            <dd className="num text-md text-ink">{documents.issued.toLocaleString("de-DE")}</dd>
          </div>
          <div>
            <dt className="label">Ältester Beleg</dt>
            <dd className="num text-md text-ink">{formatDay(documents.oldest)}</dd>
          </div>
          <div>
            <dt className="label">Älter als {config.documentYears} Jahre</dt>
            <dd className="num text-md text-ink">{documents.pastPeriod.toLocaleString("de-DE")}</dd>
          </div>
        </dl>
        <p className="mt-3 max-w-3xl text-sm text-ink-mute">
          Kein Lauf und kein Offboarding löscht ausgestellte Belege – auch nicht nach Ablauf der Frist. Wer sie danach entfernen will, entscheidet das außerhalb der Anwendung zusammen mit der Steuerberatung.
        </p>
      </Section>

      <Section
        title="Bestätigte Läufe"
        actions={
          <Link href="/einstellungen/protokoll?q=Aufbewahrung" className="link text-sm">
            Im Änderungsprotokoll ansehen
          </Link>
        }
      >
        {runs.length === 0 ? (
          <p className="border-t border-line py-4 text-sm text-ink-mute">Noch kein Lauf bestätigt.</p>
        ) : (
          <ul className="border-t border-line-strong">
            {runs.map((run) => (
              <li key={run.id} className="grid gap-x-5 gap-y-0.5 border-b border-line py-2.5 text-sm sm:grid-cols-[9.5rem_minmax(0,1fr)]">
                <span className="num text-ink-mute">{formatInstant(run.at)}</span>
                <span className="text-ink [overflow-wrap:anywhere]">
                  {run.summary.replace(/^Aufbewahrungslauf bestätigt: /, "")} <span className="text-ink-mute">· {run.actorLabel ?? "–"}</span>
                </span>
              </li>
            ))}
          </ul>
        )}
      </Section>
    </div>
  );
}
