import Link from "next/link";
import { notFound } from "next/navigation";
import { ActionForm, SubmitButton } from "@/components/ui/form";
import { EmptyState, Section } from "@/components/ui/page";
import { requirePermission } from "@/lib/session";
import type { TransferKind, TransferPreview } from "@/server/templates";
import { applyTransferAction } from "../../actions";
import { getCandidates, getTemplateState } from "../data";

const KIND: Record<TransferKind, string> = { question: "Briefingfragen", material: "Material", milestone: "Meilensteine", task: "Aufgaben", checklist: "Prüfpunkte" };
const KIND_ORDER: TransferKind[] = ["question", "material", "milestone", "task", "checklist"];
const parts = (n: number) => `${n} ${n === 1 ? "neuer Teil" : "neue Teile"}`;

function Preview({ preview, templateId }: { preview: TransferPreview; templateId: string }) {
  if (preview.pieces.length === 0) {
    return <p className="py-3 text-sm text-ink-mute">In diesem Auftrag ist nichts zu ergänzen: Alles Neue aus Fassung {preview.toVersionNo} ist bereits vorhanden.</p>;
  }
  return (
    <ActionForm action={applyTransferAction} className="pb-4 pt-1" confirm={`Die ausgewählten Teile in ${preview.orderNumber} übernehmen?`}>
      <input type="hidden" name="templateId" value={templateId} />
      <input type="hidden" name="orderItemId" value={preview.orderItemId} />
      <p className="mb-3 max-w-2xl text-sm text-ink-soft">
        Das brächte Fassung {preview.toVersionNo} neu mit. Übernommen wird nur, was Sie ankreuzen; vorhandene Aufgaben, Antworten und Material bleiben unberührt. Fristen zählen ab dem Start des Auftrags, frühestens ab heute.
      </p>
      {KIND_ORDER.map((kind) => {
        const pieces = preview.pieces.filter((p) => p.kind === kind);
        if (pieces.length === 0) return null;
        return (
          <fieldset key={kind} className="mb-3">
            <legend className="label mb-1">{KIND[kind]}</legend>
            <ul className="border-b border-line">
              {pieces.map((p) => (
                <li key={p.id} className="border-t border-line py-1.5">
                  <label className="flex items-start gap-2.5">
                    <input type="checkbox" name="pick[]" value={p.id} defaultChecked className="check mt-[3px]" />
                    <span className="min-w-0 text-base [overflow-wrap:anywhere]">
                      {p.title}
                      {p.note && <span className="block text-sm text-ink-mute">{p.note}</span>}
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          </fieldset>
        );
      })}
      {(preview.untouched.changed.length > 0 || preview.untouched.removed.length > 0) && (
        <details className="mb-4 text-sm text-ink-mute">
          <summary className="cursor-pointer text-ink-soft">
            Bleibt im Auftrag, wie es ist ({preview.untouched.changed.length + preview.untouched.removed.length})
          </summary>
          <ul className="mt-1.5 space-y-0.5 pl-4">
            {preview.untouched.changed.map((c) => (
              <li key={`c${c}`} className="[overflow-wrap:anywhere]">In der Vorlage geändert – {c}</li>
            ))}
            {preview.untouched.removed.map((c) => (
              <li key={`r${c}`} className="[overflow-wrap:anywhere]">In der Vorlage entfallen – {c}</li>
            ))}
          </ul>
        </details>
      )}
      <SubmitButton pendingLabel="Wird übernommen …">Auf Auftrag {preview.orderNumber} übernehmen</SubmitButton>
    </ActionForm>
  );
}

export default async function TemplateOrdersPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ auftrag?: string }> }) {
  await requirePermission("templates.manage");
  const { id } = await params;
  const { auftrag } = await searchParams;
  const state = await getTemplateState(id);
  if (!state) notFound();
  const candidates = await getCandidates(id);
  const base = `/vorlagen/${id}/auftraege`;
  return (
    <Section
      title="Laufende Aufträge mit älterer Fassung"
      description={state.published ? `Diese Aufträge behalten ihre Fassung. Neues aus Fassung ${state.published.versionNo} lässt sich je Auftrag gezielt übernehmen – erst ansehen, dann entscheiden.` : undefined}
    >
      {candidates.length === 0 ? (
        <EmptyState icon="check" title="Kein laufender Auftrag mit älterer Fassung">
          Alle laufenden Aufträge, die Sie sehen dürfen, arbeiten mit der veröffentlichten Fassung – oder es gibt noch keinen Auftrag mit dieser Vorlage.
        </EmptyState>
      ) : (
        <ul className="border-b border-line">
          {candidates.map((c) => {
            const open = auftrag === c.orderItemId;
            return (
              <li key={c.orderItemId} id={`auftrag-${c.orderItemId}`} className="border-t border-line">
                <div className="grid gap-x-6 gap-y-1 py-3 md:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_auto] md:items-baseline">
                  <div className="min-w-0">
                    <Link href={`/auftraege/${c.orderId}`} className="link font-medium">
                      <span className="num">{c.orderNumber}</span>
                    </Link>{" "}
                    <span className="[overflow-wrap:anywhere]">{c.orderTitle}</span>
                    <p className="text-sm text-ink-mute [overflow-wrap:anywhere]">{c.companyName}</p>
                  </div>
                  <p className="min-w-0 text-sm text-ink-soft [overflow-wrap:anywhere]">
                    {c.itemTitle}
                    <span className="block text-ink-mute">
                      Fassung <span className="num">{c.fromVersionNo}</span> · aktuell ist <span className="num">{c.toVersionNo}</span>
                    </span>
                  </p>
                  <p className="text-sm">
                    {c.pieces.length === 0 ? (
                      <span className="text-ink-mute">nichts zu ergänzen</span>
                    ) : open ? (
                      <Link href={base} className="link" scroll={false}>
                        Vorschau schließen
                      </Link>
                    ) : (
                      <Link href={`${base}?auftrag=${c.orderItemId}`} className="link" scroll={false}>
                        {parts(c.pieces.length)} ansehen
                      </Link>
                    )}
                  </p>
                </div>
                {open && <Preview preview={c} templateId={id} />}
              </li>
            );
          })}
        </ul>
      )}
    </Section>
  );
}
