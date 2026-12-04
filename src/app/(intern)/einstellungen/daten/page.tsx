import Link from "next/link";
import { FilterBar, FilterCheck, FilterReset, FilterSearch } from "@/components/ui/filter-bar";
import { ActionButton } from "@/components/ui/form";
import { EmptyState, Pagination, Section } from "@/components/ui/page";
import { companyScope } from "@/lib/access";
import { formatInstant } from "@/lib/dates";
import { db } from "@/lib/db";
import { formatFileSize } from "@/lib/format";
import { COMPANY_STATUS, labelOf } from "@/lib/labels";
import { hrefWith, pageParam, param, type RawParams } from "@/lib/params";
import { can, requirePermission } from "@/lib/session";
import { customerExportLog } from "@/server/data-export";
import type { Prisma } from "@/generated/prisma/client";
import { discardExportAction } from "./actions";
import { ExportDialog } from "./export-dialog";
import { DATA_PATH } from "./tabs";

const PAGE_SIZE = 12;
const ROW = "sm:grid-cols-[6.5rem_minmax(0,1fr)_9rem_auto]";

export default async function CustomerExportPage({ searchParams }: { searchParams: Promise<RawParams> }) {
  const user = await requirePermission("data.export");
  const params = await searchParams;
  const q = param(params, "q")?.trim();
  const withArchived = param(params, "archiv") === "1";
  const page = pageParam(params);

  // Nur Kunden, die diese Person sehen darf – auch der Export prüft den Zugriff noch einmal.
  const scope = companyScope(user);
  const where: Prisma.CompanyWhereInput = {
    AND: [scope, withArchived ? {} : { archivedAt: null }, q ? { OR: [{ name: { contains: q, mode: "insensitive" } }, { number: { contains: q, mode: "insensitive" } }] } : {}],
  };
  const [total, companies, visibleIds] = await Promise.all([
    db.company.count({ where }),
    db.company.findMany({ where, orderBy: { name: "asc" }, skip: (page - 1) * PAGE_SIZE, take: PAGE_SIZE, select: { id: true, number: true, name: true, status: true, archivedAt: true, _count: { select: { orders: true, invoices: true } } } }),
    Object.keys(scope).length ? db.company.findMany({ where: scope, select: { id: true } }).then((rows) => rows.map((r) => r.id)) : Promise.resolve(undefined),
  ]);
  const log = await customerExportLog(db, { companyIds: visibleIds, take: 12 });
  const seesAccounting = can(user, "finance.view");

  return (
    <div className="grid gap-10">
      <Section title="Kunde wählen" description="Ein Export enthält ausschließlich die Daten dieses einen Kunden.">
        <FilterBar label="Kunden filtern" className="mb-3">
          <FilterSearch placeholder="Name oder Kundennummer" defaultValue={q} />
          <FilterCheck name="archiv" label="Archivierte zeigen" defaultChecked={withArchived} />
          <FilterReset href={DATA_PATH} active={!!q || withArchived} />
        </FilterBar>
        {companies.length === 0 ? (
          <EmptyState icon="search" title={q ? "Kein Kunde passt zu dieser Suche." : "Noch keine Kunden."}>
            {q ? "Prüfen Sie die Schreibweise oder zeigen Sie auch archivierte Kunden." : "Sobald Kunden angelegt sind, lassen sich ihre Daten hier exportieren."}
          </EmptyState>
        ) : (
          <ul className="border-t border-line-strong">
            {companies.map((company) => (
              <li key={company.id} className={`grid items-baseline gap-x-5 gap-y-1 border-b border-line py-2.5 ${ROW}`}>
                <span className="num text-sm text-ink-mute">{company.number}</span>
                <div className="min-w-0">
                  <Link href={`/kunden/${company.id}`} className="font-semibold text-ink hover:text-cobalt [overflow-wrap:anywhere]">
                    {company.name}
                  </Link>
                  <p className="text-sm text-ink-mute">
                    {company.archivedAt ? "archiviert" : labelOf(COMPANY_STATUS, company.status)} · <span className="num">{company._count.orders}</span> {company._count.orders === 1 ? "Auftrag" : "Aufträge"}
                  </p>
                </div>
                <span className="hidden text-sm text-ink-mute sm:block">
                  <span className="num">{company._count.invoices}</span> {company._count.invoices === 1 ? "Beleg" : "Belege"}
                </span>
                <div className="sm:text-right">
                  <ExportDialog companyId={company.id} companyName={company.name} />
                </div>
              </li>
            ))}
          </ul>
        )}
        <Pagination page={page} pageSize={PAGE_SIZE} total={total} hrefFor={(p) => hrefWith(DATA_PATH, params, { seite: p })} />
      </Section>

      <Section
        title="Erstellte Exporte"
        description="Eine Exportdatei kann nur die Person abrufen, die sie erstellt hat. Nach Ablauf der Frist für Exportdateien entfernt ein bestätigter Aufbewahrungslauf die Datei; der Eintrag bleibt."
        actions={
          seesAccounting ? (
            <Link href="/finanzen/export" className="link text-sm">
              Zum Buchhaltungsexport
            </Link>
          ) : undefined
        }
      >
        {log.length === 0 ? (
          <p className="border-t border-line py-4 text-sm text-ink-mute">Noch kein Kundenexport erstellt.</p>
        ) : (
          <ul className="border-t border-line-strong">
            {log.map((row) => {
              const own = row.actorUserId === user.id;
              return (
                <li key={row.id} className="grid items-baseline gap-x-5 gap-y-1 border-b border-line py-2.5 sm:grid-cols-[9.5rem_minmax(0,1fr)_auto]">
                  <span className="num text-sm text-ink-mute">{formatInstant(row.createdAt)}</span>
                  <div className="min-w-0">
                    <p className="text-ink [overflow-wrap:anywhere]">{row.companyName ?? "–"}</p>
                    <p className="text-sm text-ink-mute">
                      {row.actorLabel ?? "–"} · {row.internal ? "mit internen Angaben" : "zur Übergabe"}
                      {row.sizeBytes != null && <> · {formatFileSize(row.sizeBytes)}</>}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 sm:justify-end">
                    {!row.fileAvailable ? (
                      <span className="text-sm text-ink-mute">Datei gelöscht</span>
                    ) : own ? (
                      <>
                        <a href={`/api/dateien/${row.fileId}?download=1`} className="btn btn-secondary btn-sm">
                          ZIP herunterladen
                        </a>
                        <ActionButton action={discardExportAction} fields={{ fileId: row.fileId }} className="btn btn-quiet btn-sm" confirm="Die Exportdatei aus dem Speicher löschen? Der Protokolleintrag bleibt.">
                          Datei löschen
                        </ActionButton>
                      </>
                    ) : (
                      <span className="text-sm text-ink-mute">nur für {row.actorLabel ?? "die erstellende Person"} abrufbar</span>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </Section>
    </div>
  );
}
