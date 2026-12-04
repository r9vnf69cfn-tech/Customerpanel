import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Icon } from "@/components/ui/icons";
import { PageHeader, State } from "@/components/ui/page";
import { db } from "@/lib/db";
import { can, requirePermission } from "@/lib/session";
import { knownFacts } from "@/server/customers";
import { parseGuideQuestions } from "@/server/leads";
import { saveGuideAction } from "../../actions";
import { GuideEditor } from "../guide-editor";

export const metadata: Metadata = { title: "Gesprächsleitfaden" };

export default async function GuidePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const isNew = id === "neu";
  const user = await requirePermission(isNew ? "sales.manage" : "sales.view");
  const guide = isNew ? null : await db.callGuide.findUnique({ where: { id }, include: { _count: { select: { sessions: true } } } });
  if (!isNew && !guide) notFound();
  const mayManage = can(user, "sales.manage");
  const questions = parseGuideQuestions(guide?.questions);
  const facts = await knownFacts();
  const factLabel = (key: string | null | undefined) => (key ? (facts.find((f) => f.key === key)?.label ?? key) : null);

  return (
    <div className="max-w-4xl">
      <Link href="/vertrieb/leitfaeden" className="mb-4 inline-flex items-center gap-1.5 text-sm text-ink-mute hover:text-ink">
        <Icon name="arrow-left" size={12} /> Gesprächsleitfäden
      </Link>
      <PageHeader
        eyebrow={
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span>Gesprächsleitfaden</span>
            {guide && !guide.active && <State tone="neutral">Archiviert</State>}
          </span>
        }
        title={guide?.name ?? "Neuer Leitfaden"}
        description={guide && guide._count.sessions > 0 ? `${guide._count.sessions} ${guide._count.sessions === 1 ? "Gespräch wurde" : "Gespräche wurden"} mit diesem Leitfaden geführt. Sie behalten den Stand, mit dem sie geführt wurden.` : "Änderungen gelten für künftige Gespräche."}
      />
      {mayManage ? (
        <GuideEditor
          action={saveGuideAction}
          guideId={guide?.id ?? null}
          name={guide?.name ?? ""}
          description={guide?.description ?? ""}
          questions={questions.map((q) => ({ key: q.key, label: q.label, type: q.type, options: (q.options ?? []).join("\n"), factKey: q.factKey ?? "" }))}
          facts={facts.map((f) => ({ key: f.key, label: f.label }))}
        />
      ) : (
        <ol className="border-t border-line">
          {questions.map((q, index) => (
            <li key={q.key} className="border-b border-line py-3">
              <p className="text-md text-ink [overflow-wrap:anywhere]">
                <span className="num text-ink-mute">{index + 1}.</span> {q.label}
              </p>
              {q.type === "select" && <p className="text-sm text-ink-mute [overflow-wrap:anywhere]">Auswahl: {(q.options ?? []).join(" · ")}</p>}
              {q.factKey && <p className="text-sm text-ink-mute [overflow-wrap:anywhere]">Geht in die Kundenakte: {factLabel(q.factKey)}</p>}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
