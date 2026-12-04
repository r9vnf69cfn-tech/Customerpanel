import type { Metadata } from "next";
import Link from "next/link";
import { Dialog } from "@/components/ui/dialog";
import { FileChip } from "@/components/ui/file-chip";
import { ActionButton } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { EmptyState, Section, State } from "@/components/ui/page";
import { formatDay, toDay } from "@/lib/dates";
import { db } from "@/lib/db";
import { knownFacts } from "@/server/customers";
import { confirmFactAction, deleteFactAction } from "../actions";
import { loadCompanyFile } from "../data";
import { FactForm } from "./fact-form";

export const metadata: Metadata = { title: "Wissen" };

function fileIdsOf(value: unknown): string[] {
  if (value && typeof value === "object" && !Array.isArray(value) && Array.isArray((value as { fileIds?: unknown }).fileIds)) {
    return (value as { fileIds: unknown[] }).fileIds.map(String);
  }
  return [];
}

function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  if (typeof value === "boolean") return value ? "Ja" : "Nein";
  if (Array.isArray(value)) return value.map(String).join(", ");
  return "";
}

export default async function CompanyKnowledgePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { company, perms, orders } = await loadCompanyFile(id);
  const editable = perms.manage && !company.archivedAt;
  const orderById = new Map(orders.map((o) => [o.id, o]));

  const facts = await db.companyFact.findMany({ where: { companyId: id }, orderBy: [{ label: "asc" }, { key: "asc" }] });
  const idsOf = (type: string) => facts.filter((f) => f.sourceType === type && f.sourceId).map((f) => f.sourceId!);
  const allFileIds = facts.flatMap((f) => fileIdsOf(f.value));
  const [briefings, materials, files, call, known] = await Promise.all([
    db.briefing.findMany({ where: { id: { in: idsOf("BRIEFING") } }, select: { id: true, orderId: true } }),
    db.materialRequest.findMany({ where: { id: { in: idsOf("MATERIAL") } }, select: { id: true, orderId: true } }),
    allFileIds.length
      ? db.fileAsset.findMany({
          // Dateien bleiben am Auftrag: sichtbar nur, wenn der Auftrag sichtbar ist.
          where: { id: { in: allFileIds }, deletedAt: null, companyId: id, OR: [{ orderId: { in: orders.map((o) => o.id) } }, ...(perms.full ? [{ orderId: null }] : [])] },
          select: { id: true, originalName: true, mimeType: true, sizeBytes: true },
        })
      : [],
    perms.sales ? db.callSession.findFirst({ where: { companyId: id, leadId: { not: null } }, orderBy: { conductedAt: "desc" }, select: { leadId: true } }) : null,
    editable ? knownFacts() : [],
  ]);
  const briefingOrder = new Map(briefings.map((b) => [b.id, b.orderId]));
  const materialOrder = new Map(materials.map((m) => [m.id, m.orderId]));
  const fileById = new Map(files.map((f) => [f.id, f]));
  const missing = known.filter((entry) => !facts.some((f) => f.key === entry.key));

  const origin = (fact: (typeof facts)[number]) => {
    if (fact.sourceType === "BRIEFING") {
      const order = fact.sourceId ? orderById.get(briefingOrder.get(fact.sourceId) ?? "") : undefined;
      return order ? { text: "Aus dem Briefing zu", link: { href: `/auftraege/${order.id}/material#briefing`, label: order.number } } : { text: "Aus einem Briefing", link: null };
    }
    if (fact.sourceType === "MATERIAL") {
      const order = fact.sourceId ? orderById.get(materialOrder.get(fact.sourceId) ?? "") : undefined;
      return order ? { text: "Aus geprüftem Material zu", link: { href: `/auftraege/${order.id}/material#material-${fact.sourceId}`, label: order.number } } : { text: "Aus geprüftem Material", link: null };
    }
    if (fact.sourceType === "CALL") return { text: "Aus dem", link: call?.leadId ? { href: `/vertrieb/anfragen/${call.leadId}`, label: "Erstgespräch" } : null, tail: call?.leadId ? "" : "Erstgespräch" };
    return { text: "Von der Agentur eingetragen", link: null };
  };

  const add = editable && missing.length > 0 && (
    <Dialog trigger={<><Icon name="plus" size={13} /> Angabe nachtragen</>} triggerClassName="btn btn-primary btn-sm" title="Angabe nachtragen">
      <FactForm companyId={company.id} known={missing} />
    </Dialog>
  );

  return (
    <Section
      title="Was wir über den Kunden wissen"
      description="Antworten, die der Kunde einmal gegeben hat. Im Briefing eines Folgeauftrags stehen sie schon drin – der Kunde bestätigt sie nur noch, statt alles neu zu beantworten."
      actions={facts.length > 0 ? add : undefined}
    >
      {facts.length === 0 ? (
        <EmptyState icon="note" title="Noch keine gemeinsamen Angaben" action={add || undefined}>
          Sie entstehen, sobald der Kunde ein Briefing absendet oder Material geprüft ist. Was Sie schon aus Gesprächen wissen, können Sie nachtragen.
        </EmptyState>
      ) : (
        <ul className="border-t border-line-strong">
          {facts.map((fact) => {
            const source = origin(fact);
            const ids = fileIdsOf(fact.value);
            const text = textOf(fact.value);
            const shownFiles = ids.map((fileId) => fileById.get(fileId)).filter((f): f is NonNullable<typeof f> => !!f);
            const isText = typeof fact.value === "string";
            return (
              <li key={fact.id} className="grid gap-x-8 gap-y-2 border-b border-line py-4 lg:grid-cols-[minmax(0,5fr)_minmax(0,8fr)]">
                <div className="min-w-0">
                  <p className="text-base font-medium text-ink [overflow-wrap:anywhere]">{fact.label ?? fact.key}</p>
                  <p className="mt-0.5 text-xs text-ink-faint [overflow-wrap:anywhere]" title="Fachliche Kennung: Fragen mit dieser Kennung werden je Kunde nur einmal gestellt.">
                    Kennung <span className="num">{fact.key}</span>
                  </p>
                </div>
                <div className="min-w-0">
                  {ids.length > 0 ? (
                    shownFiles.length > 0 ? (
                      <div className="flex flex-wrap gap-2">
                        {shownFiles.map((file) => (
                          <FileChip key={file.id} file={file} />
                        ))}
                      </div>
                    ) : (
                      <p className="text-sm text-ink-mute">{ids.length === 1 ? "1 Datei" : `${ids.length} Dateien`} – am Auftrag abgelegt.</p>
                    )
                  ) : (
                    <p className="prose-plain max-w-3xl text-base text-ink">{text || "–"}</p>
                  )}
                  <p className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-ink-mute">
                    <span className="[overflow-wrap:anywhere]">
                      {source.text}
                      {source.link && (
                        <>
                          {" "}
                          <Link href={source.link.href} className="underline decoration-line-strong underline-offset-2 hover:text-ink">
                            {source.link.label}
                          </Link>
                        </>
                      )}
                      {"tail" in source && source.tail ? ` ${source.tail}` : ""}
                      {fact.updatedBy && fact.sourceType !== "MANUAL" ? ` · ${fact.updatedBy}` : fact.updatedBy ? ` (${fact.updatedBy})` : ""}
                    </span>
                    {fact.confirmedAt ? (
                      <span>
                        bestätigt am <span className="num">{formatDay(toDay(fact.confirmedAt))}</span>
                      </span>
                    ) : (
                      <State tone="warn">Noch nicht bestätigt</State>
                    )}
                  </p>
                  {editable && (
                    <div className="-ml-2 mt-1.5 flex flex-wrap items-center gap-1">
                      {!fact.confirmedAt && (
                        <ActionButton action={confirmFactAction} fields={{ companyId: company.id, factId: fact.id }} className="btn btn-secondary btn-sm ml-2" title="Die Angabe stimmt so – zum Beispiel nach Rückfrage beim Kunden.">
                          <Icon name="check" size={12} /> Bestätigen
                        </ActionButton>
                      )}
                      {isText && (
                        <Dialog trigger={<><Icon name="edit" size={12} /> Ändern</>} triggerClassName="btn btn-quiet btn-sm" triggerLabel={`Angabe „${fact.label ?? fact.key}“ ändern`} title="Angabe ändern">
                          <FactForm companyId={company.id} known={known} current={{ key: fact.key, label: fact.label ?? fact.key, value: text }} />
                        </Dialog>
                      )}
                      <ActionButton
                        action={deleteFactAction}
                        fields={{ companyId: company.id, factId: fact.id }}
                        className="btn btn-quiet btn-sm"
                        ariaLabel={`Angabe „${fact.label ?? fact.key}“ entfernen`}
                        confirm="Angabe entfernen? Das nächste Briefing stellt die Frage dann wieder."
                      >
                        <Icon name="trash" size={12} /> Entfernen
                      </ActionButton>
                    </div>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </Section>
  );
}
