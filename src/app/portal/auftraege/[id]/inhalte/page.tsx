import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { EmptyState } from "@/components/ui/page";
import { db } from "@/lib/db";
import { getAgency } from "@/lib/settings";
import { openContentPoints, portalContentPages } from "@/server/website";
import { getOrder } from "../../../data";
import { PageContentForm, type ContentFieldView } from "./content-form";

export const metadata: Metadata = { title: "Inhalte liefern" };

/**
 * Inhalte für die Website, Unterseite für Unterseite: Der Kunde trägt Texte ein und lädt Bilder
 * hoch, speichert Zwischenstände und sendet eine Seite, wenn sie fertig ist. Rückmeldungen der
 * Agentur stehen direkt am betroffenen Feld.
 */
export default async function PortalContentPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const order = await getOrder(id);
  const { viewer } = order;
  const data = await portalContentPages(viewer, order.id);
  if (!data) notFound();
  const base = `/portal/auftraege/${order.id}`;
  if (data.pages.length === 0) {
    return (
      <EmptyState icon="layers" title="Im Moment brauchen wir keine Inhalte von Ihnen" action={<Link href={base} className="btn btn-secondary">Zur Auftragsübersicht</Link>}>
        Sobald die Seitenstruktur steht, finden Sie hier jede Unterseite mit den Texten und Bildern, die wir dafür brauchen.
      </EmptyState>
    );
  }
  const fileIds = data.pages.flatMap((p) => p.contents.map((c) => c.fileId)).filter((x): x is string => !!x);
  const [files, agency] = await Promise.all([
    fileIds.length
      ? db.fileAsset.findMany({
          where: { id: { in: fileIds }, orderId: order.id, deletedAt: null, OR: [{ uploadedByContactId: viewer.contactId }, { visibility: "CLIENT", publishedAt: { not: null } }] },
          select: { id: true, originalName: true, mimeType: true, sizeBytes: true },
        })
      : [],
    getAgency(),
  ]);
  const fileOf = new Map(files.map((f) => [f.id, f]));
  const mayAct = data.canProvide && !viewer.preview;
  const points = data.pages.map((p) => openContentPoints(p));
  const openPages = points.filter((p) => p.missing + p.drafts + p.revise > 0).length;
  const revise = points.reduce((sum, p) => sum + p.revise, 0);
  const firstOpen = points.findIndex((p) => p.revise > 0) >= 0 ? points.findIndex((p) => p.revise > 0) : points.findIndex((p) => p.missing + p.drafts > 0);

  return (
    <div className="max-w-2xl">
      <p className="text-ink-soft">
        {openPages === 0
          ? "Zu allen Seiten liegt uns alles vor. Danke."
          : `${openPages === 1 ? "Für 1 Seite" : `Für ${openPages} Seiten`} fehlt noch etwas von Ihnen.${revise > 0 ? ` Zu ${revise === 1 ? "einem Feld" : `${revise} Feldern`} haben wir eine Rückmeldung.` : ""} Sie können jederzeit zwischenspeichern und später weitermachen.`}
        {!data.canProvide && " Sie sehen hier den Stand; liefern können andere Kontakte Ihres Unternehmens."}
        {viewer.preview && " In der Vorschau lässt sich nichts ändern."}
      </p>
      <div className="mt-6 border-t border-line-strong">
        {data.pages.map((page, index) => {
          const byKey = new Map(page.contents.map((c) => [c.fieldKey, c]));
          const fields: ContentFieldView[] = page.fields.map((f) => {
            const c = byKey.get(f.key);
            const file = c?.fileId ? fileOf.get(c.fileId) : undefined;
            const has = !!c && (c.value.trim() !== "" || !!c.fileId);
            return { key: f.key, label: f.label, type: f.type, example: f.example ?? null, required: f.required, value: c?.value ?? "", status: has ? c!.status : "EMPTY", feedback: c?.status === "REVISE" ? (c.feedback ?? null) : null, file: file ? { id: file.id, name: file.originalName } : null };
          });
          return (
            <PageContentForm
              key={page.id}
              orderId={order.id}
              page={{ id: page.id, title: page.title, path: page.path, goal: page.goal, depth: page.depth, status: page.contentStatus }}
              fields={fields}
              points={points[index]}
              mayAct={mayAct}
              preview={viewer.preview}
              agencyName={agency.name}
              defaultOpen={index === firstOpen}
            />
          );
        })}
      </div>
    </div>
  );
}
