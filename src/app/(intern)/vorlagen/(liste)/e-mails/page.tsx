import Link from "next/link";
import { EmptyState, Section, State } from "@/components/ui/page";
import { formatInstant } from "@/lib/dates";
import { hasPermission } from "@/lib/permissions";
import { requirePermission } from "@/lib/session";
import { getAgency } from "@/lib/settings";
import { listEmailTemplates } from "@/server/templates";

export default async function EmailTemplatesPage() {
  const user = await requirePermission("templates.manage");
  const [rows, agency] = await Promise.all([listEmailTemplates(), getAgency()]);
  const mayAgency = hasPermission(user, "settings.agency");
  return (
    <div className="grid gap-10 xl:grid-cols-[minmax(0,1fr)_22rem]">
      <Section title="E-Mail-Vorlagen" description="Betreff und Text der Nachrichten, die aus Vorgängen heraus an Kunden gehen. Signatur und Absender stehen in den Stammdaten.">
        {rows.length === 0 ? (
          <EmptyState icon="mail" title="Keine E-Mail-Vorlagen vorhanden">
            E-Mail-Vorlagen werden mit den Stammdaten der Anwendung angelegt.
          </EmptyState>
        ) : (
          <ul className="border-b border-line">
            {rows.map((row) => (
              <li key={row.key} className="grid gap-x-6 gap-y-1 border-t border-line py-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_auto]">
                <div className="min-w-0">
                  <Link href={`/vorlagen/e-mails/${row.key}`} className="link font-medium [overflow-wrap:anywhere]">
                    {row.name}
                  </Link>
                  <p className="text-sm text-ink-mute">{row.description}</p>
                </div>
                <p className="min-w-0 text-sm text-ink-soft [overflow-wrap:anywhere]">{row.published.subject}</p>
                <p className="text-sm">
                  {row.draft ? <State tone="info">Entwurf, gespeichert {formatInstant(row.updatedAt)}</State> : <span className="text-ink-mute">veröffentlicht</span>}
                </p>
              </li>
            ))}
          </ul>
        )}
      </Section>
      <Section title="Texte im Kundenportal">
        <div className="space-y-4 text-sm">
          <div>
            <p className="label mb-1">Einleitung über dem Briefing</p>
            <p className="text-ink-soft">{agency.portalTexts.briefingIntro || "–"}</p>
            <p className="mt-1.5 text-ink-mute">
              Gilt für alle Aufträge.{" "}
              {mayAgency ? (
                <Link href="/einstellungen/agentur#portal" className="link">
                  Als Entwurf bearbeiten
                </Link>
              ) : (
                "Geändert wird sie in den Stammdaten der Agentur."
              )}
            </p>
          </div>
          <div className="border-t border-line pt-3">
            <p className="label mb-1">Fragen, Hilfetexte und Beispiele</p>
            <p className="text-ink-mute">
              Was Kunden im Briefing lesen, steht in der Vorlage der jeweiligen Leistung unter{" "}
              <Link href="/vorlagen" className="link">
                Arbeitsabläufe
              </Link>
              .
            </p>
          </div>
        </div>
      </Section>
    </div>
  );
}
