import type { Metadata } from "next";
import Link from "next/link";
import { PageHeader, Section } from "@/components/ui/page";
import { db } from "@/lib/db";
import { requirePermission } from "@/lib/session";
import { listSequences, sequenceYear } from "@/server/settings";
import { AuditEntries, loadAuditContext } from "../protokoll/entries";
import { SequenceDialog } from "./sequence-dialog";

export const metadata: Metadata = { title: "Nummernkreise" };

const ROW = "lg:grid-cols-[minmax(0,1fr)_11rem_10rem_9rem_5rem]";

export default async function SequencesPage() {
  const user = await requirePermission("settings.agency");
  const [sequences, year, log] = await Promise.all([
    listSequences(),
    sequenceYear(),
    db.auditLog.findMany({ where: { entityType: "NumberSequence" }, orderBy: [{ at: "desc" }, { id: "desc" }], take: 5 }),
  ]);
  const context = await loadAuditContext(user, log);
  return (
    <div>
      <PageHeader
        title="Nummernkreise"
        description={`Muster und nächste Nummer für Angebote, Aufträge, Belege und weitere Vorgänge. Jede Nummer wird genau einmal vergeben; eine Änderung, die zu einer doppelten Nummer führen könnte, wird nicht gespeichert. Laufendes Jahr: ${year}.`}
      />

      <div className={`hidden gap-x-5 border-b border-line-strong pb-1.5 lg:grid ${ROW}`}>
        <span className="label">Nummernkreis</span>
        <span className="label">Muster</span>
        <span className="label">Nächste Nummer</span>
        <span className="label">Neubeginn</span>
        <span className="sr-only">Aktion</span>
      </div>
      <ul className="border-t border-line-strong lg:border-t-0">
        {sequences.map((sequence) => (
          <li key={sequence.key} className={`grid gap-x-5 gap-y-1 border-b border-line py-3 lg:items-baseline ${ROW}`}>
            <div className="min-w-0">
              <p className="font-semibold text-ink">{sequence.label}</p>
              <p className="text-sm text-ink-mute">{sequence.use}</p>
            </div>
            <p className="text-sm [overflow-wrap:anywhere]">
              <span className="mr-2 text-ink-mute lg:hidden">Muster</span>
              <code className="text-ink">{sequence.pattern}</code>
            </p>
            <div className="min-w-0 text-sm">
              <p>
                <span className="mr-2 text-ink-mute lg:hidden">Nächste Nummer</span>
                <span className="num font-medium text-ink">{sequence.nextNumber}</span>
              </p>
              <p className="text-xs text-ink-mute [overflow-wrap:anywhere]">{sequence.lastIssued ? `zuletzt ${sequence.lastIssued}` : sequence.issuedCount > 0 ? "in diesem Jahr noch keine" : "noch keine vergeben"}</p>
            </div>
            <p className="text-sm text-ink-soft">{sequence.yearlyReset ? `jährlich, wieder am 1.1.${year + 1}` : "fortlaufend"}</p>
            <div className="lg:text-right">
              <SequenceDialog sequence={{ key: sequence.key, label: sequence.label, use: sequence.use, pattern: sequence.pattern, nextValue: sequence.nextValue, yearlyReset: sequence.yearlyReset, lastIssued: sequence.lastIssued }} year={year} />
            </div>
          </li>
        ))}
      </ul>
      <p className="mt-3 max-w-3xl text-sm text-ink-mute">
        Rechnungsnummern sind lückenlos: Eine Nummer wird erst beim Ausstellen vergeben. Rechnungen sowie Stornos und Korrekturen brauchen unterschiedliche Muster, weil beide auf Belegen derselben Art stehen.
      </p>

      {log.length > 0 && (
        <Section
          title="Letzte Änderungen"
          className="mt-10"
          actions={
            <Link href="/einstellungen/protokoll?bereich=agentur" className="link text-sm">
              Im Änderungsprotokoll ansehen
            </Link>
          }
        >
          <AuditEntries rows={log} context={context} showArea={false} />
        </Section>
      )}
    </div>
  );
}
