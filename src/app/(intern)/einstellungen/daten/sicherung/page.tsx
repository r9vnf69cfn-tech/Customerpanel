import { Section } from "@/components/ui/page";
import { db } from "@/lib/db";
import { formatFileSize } from "@/lib/format";
import { requirePermission } from "@/lib/session";

// Die Sicherung selbst läuft außerhalb der Anwendung (scripts/backup.sh). Diese Seite zeigt den
// Bestand, mit dem sich eine Wiederherstellung vergleichen lässt – dieselben Zahlen schreibt
// das Sicherungsskript in sein Verzeichnis und prüft das Wiederherstellungsskript.

export default async function BackupPage() {
  await requirePermission("settings.agency");
  const [companies, orders, invoices, payments, tasks, audits, files, fileBytes] = await Promise.all([
    db.company.count(),
    db.order.count(),
    db.invoice.count(),
    db.payment.count(),
    db.task.count(),
    db.auditLog.count(),
    db.fileAsset.count({ where: { deletedAt: null } }),
    db.fileAsset.aggregate({ where: { deletedAt: null }, _sum: { sizeBytes: true } }),
  ]);
  const rows: [string, string, number][] = [
    ["Kunden", "Company", companies],
    ["Aufträge", "Order", orders],
    ["Belege (mit Entwürfen)", "Invoice", invoices],
    ["Zahlungen", "Payment", payments],
    ["Aufgaben", "Task", tasks],
    ["Protokolleinträge", "AuditLog", audits],
    ["Dateien im Speicher", "FileAsset", files],
  ];
  return (
    <div className="grid gap-10">
      <Section title="So wird gesichert" description="Datenbank und Dateispeicher gehören zusammen und werden gemeinsam gesichert.">
        <div className="max-w-3xl border-t border-line-strong pt-3 text-sm text-ink-soft">
          <p>
            Die Sicherung ist ein Skript auf dem Server und wird dort regelmäßig ausgeführt (zum Beispiel nachts per Cron). Die Anwendung kann nicht sehen, ob und wann zuletzt gesichert wurde – das prüfen Sie am Ablageort der Archive.
          </p>
          <dl className="mt-4 grid gap-y-3">
            <div>
              <dt className="label">Sichern</dt>
              <dd className="mt-1 overflow-x-auto rounded bg-well px-3 py-2 font-mono text-xs text-ink">scripts/backup.sh /pfad/zu/sicherungen</dd>
            </div>
            <div>
              <dt className="label">Wiederherstellen (in eine leere Datenbank und einen leeren Ordner)</dt>
              <dd className="mt-1 overflow-x-auto rounded bg-well px-3 py-2 font-mono text-xs text-ink">scripts/restore.sh &lt;archiv.tar.gz&gt; &lt;ziel-datenbank-url&gt; &lt;ziel-ordner&gt;</dd>
            </div>
          </dl>
          <p className="mt-4">Der vollständige Ablauf mit Prüfung steht in der Betriebsanleitung (docs/betrieb.md, Abschnitt „Sicherung und Wiederherstellung“). Üben Sie die Wiederherstellung, bevor Sie sie brauchen.</p>
        </div>
      </Section>

      <Section title="Aktueller Bestand" description="Zum Vergleich nach einer Wiederherstellung: Das Wiederherstellungsskript gibt dieselben Zahlen aus und prüft die Prüfsummen der Dateien.">
        <table className="tbl max-w-xl">
          <thead>
            <tr>
              <th>Bereich</th>
              <th>Tabelle</th>
              <th className="text-right">Zeilen</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(([label, table, count]) => (
              <tr key={table}>
                <td>{label}</td>
                <td className="font-mono text-xs text-ink-mute">{table}</td>
                <td className="num text-right">{count.toLocaleString("de-DE")}</td>
              </tr>
            ))}
            <tr>
              <td>Umfang der Dateien</td>
              <td className="text-ink-mute">–</td>
              <td className="num text-right">{formatFileSize(fileBytes._sum.sizeBytes ?? 0)}</td>
            </tr>
          </tbody>
        </table>
      </Section>
    </div>
  );
}
