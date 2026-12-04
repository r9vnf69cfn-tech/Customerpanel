import { FilterBar, FilterReset, FilterSelect } from "@/components/ui/filter-bar";
import { EmptyState, Pagination } from "@/components/ui/page";
import { formatInstant } from "@/lib/dates";
import { db } from "@/lib/db";
import { hrefWith, pageParam, paramOf, type RawParams } from "@/lib/params";
import type { Prisma } from "@/generated/prisma/client";
import { ChangeLog, loadLogContext } from "../../../change-log";
import { loadService } from "../../../data";

const PAGE_SIZE = 25;
const KINDS = ["alle", "preise", "leistung"] as const;

/** Reiter „Protokoll“: jede Änderung an Leistung, Preisen und Kundenpreisen mit Person, Zeit und vorherigem Wert. */
export default async function ServiceLogPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<RawParams> }) {
  const { id } = await params;
  const { user, service } = await loadService(id);
  const query = await searchParams;
  const kind = paramOf(query, "art", KINDS, "alle");
  const page = pageParam(query);
  const path = `/einstellungen/leistungen/${service.id}/protokoll`;

  const base: Prisma.AuditLogWhereInput = { entityType: "Service", entityId: service.id };
  const where: Prisma.AuditLogWhereInput = {
    ...base,
    ...(kind === "preise" ? { OR: [{ action: { startsWith: "price." } }, { action: { startsWith: "customer_price." } }] } : kind === "leistung" ? { action: { startsWith: "service." } } : {}),
  };
  const [total, entries, all] = await Promise.all([
    db.auditLog.count({ where }),
    db.auditLog.findMany({ where, orderBy: [{ at: "desc" }, { id: "desc" }], skip: (page - 1) * PAGE_SIZE, take: PAGE_SIZE }),
    kind === "alle" ? null : db.auditLog.count({ where: base }),
  ]);
  const context = await loadLogContext(user, entries);
  const overall = all ?? total;

  if (overall === 0) {
    return (
      <EmptyState icon="info" title="Für diese Leistung ist noch keine Änderung protokolliert.">
        Sobald jemand einen Preis, die Angaben zur Leistung oder ihre Bedingungen ändert, steht es hier – mit Person, Zeitpunkt und vorherigem Wert. Die Leistung besteht seit dem {formatInstant(service.createdAt)}.
      </EmptyState>
    );
  }

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
        <div className="min-w-0">
          <h2 className="text-lg">Protokoll</h2>
          <p className="mt-0.5 max-w-2xl text-sm text-ink-mute">Wer wann was geändert hat. Einträge lassen sich nicht bearbeiten oder löschen.</p>
        </div>
        <FilterBar label="Protokoll filtern">
          <FilterSelect
            name="art"
            label="Art"
            defaultValue={kind === "alle" ? undefined : kind}
            allLabel="Alle Änderungen"
            options={[
              { value: "preise", label: "Preise und Kundenpreise" },
              { value: "leistung", label: "Leistung und Bedingungen" },
            ]}
          />
          <FilterReset href={path} active={kind !== "alle"} />
        </FilterBar>
      </div>

      {entries.length === 0 ? (
        <EmptyState icon="search" title="Zu dieser Auswahl gibt es keinen Eintrag.">
          Insgesamt sind {overall === 1 ? "eine Änderung" : `${overall} Änderungen`} protokolliert. Setzen Sie den Filter zurück, um sie zu sehen.
        </EmptyState>
      ) : (
        <ChangeLog entries={entries} context={context} />
      )}
      <Pagination page={page} pageSize={PAGE_SIZE} total={total} hrefFor={(n) => hrefWith(path, query, { seite: n === 1 ? null : n })} />
    </div>
  );
}
