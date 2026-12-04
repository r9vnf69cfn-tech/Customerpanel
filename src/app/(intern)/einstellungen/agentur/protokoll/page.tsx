import Link from "next/link";
import { EmptyState, Pagination } from "@/components/ui/page";
import { db } from "@/lib/db";
import { hrefWith, pageParam, type RawParams } from "@/lib/params";
import { requirePermission } from "@/lib/session";
import { AuditEntries, loadAuditContext } from "../../protokoll/entries";

const PAGE_SIZE = 20;
const PATH = "/einstellungen/agentur/protokoll";

export default async function AgencyLogPage({ searchParams }: { searchParams: Promise<RawParams> }) {
  const user = await requirePermission("settings.agency");
  const params = await searchParams;
  const page = pageParam(params);
  const where = { entityType: "AgencySettings" };
  const [total, rows] = await Promise.all([
    db.auditLog.count({ where }),
    db.auditLog.findMany({ where, orderBy: [{ at: "desc" }, { id: "desc" }], skip: (page - 1) * PAGE_SIZE, take: PAGE_SIZE }),
  ]);
  if (rows.length === 0) {
    return (
      <EmptyState icon="history" title="Noch keine veröffentlichte Änderung.">
        Sobald ein Entwurf veröffentlicht wird, steht hier, wer wann was geändert hat – mit dem vorherigen Wert.
      </EmptyState>
    );
  }
  const context = await loadAuditContext(user, rows);
  return (
    <div>
      <p className="mb-4 text-sm text-ink-mute">
        Veröffentlichte Änderungen an Stammdaten, Dokumenten, Arbeits- und Ruhezeiten.{" "}
        <Link href="/einstellungen/protokoll?bereich=agentur" className="link">
          Im gesamten Änderungsprotokoll filtern
        </Link>
      </p>
      <AuditEntries rows={rows} context={context} showArea={false} />
      <Pagination page={page} pageSize={PAGE_SIZE} total={total} hrefFor={(p) => hrefWith(PATH, params, { seite: p > 1 ? p : null })} />
    </div>
  );
}
