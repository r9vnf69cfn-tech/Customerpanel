import type { Metadata } from "next";
import Link from "next/link";
import { ActionButton } from "@/components/ui/form";
import { Icon } from "@/components/ui/icons";
import { EmptyState, PageHeader, State } from "@/components/ui/page";
import { formatDay, toDay } from "@/lib/dates";
import { db } from "@/lib/db";
import { can, requirePermission } from "@/lib/session";
import { parseGuideQuestions } from "@/server/leads";
import { setGuideActiveAction } from "../actions";
import { SalesNav } from "../nav";

export const metadata: Metadata = { title: "Gesprächsleitfäden" };

export default async function GuidesPage() {
  const user = await requirePermission("sales.view");
  const mayManage = can(user, "sales.manage");
  const guides = await db.callGuide.findMany({ orderBy: [{ active: "desc" }, { name: "asc" }], include: { _count: { select: { sessions: true } } } });
  return (
    <div>
      <SalesNav />
      <PageHeader
        title="Gesprächsleitfäden"
        description="Fragen für Erstgespräche. Antworten mit einer Angabe der Kundenakte gehen dorthin – das Briefing bietet sie später zur Bestätigung an, statt neu zu fragen."
        actions={
          mayManage && (
            <Link href="/vertrieb/leitfaeden/neu" className="btn btn-primary">
              <Icon name="plus" size={14} /> Leitfaden anlegen
            </Link>
          )
        }
      />
      {guides.length === 0 ? (
        <EmptyState icon="list" title="Noch kein Gesprächsleitfaden." action={mayManage ? <Link href="/vertrieb/leitfaeden/neu" className="btn btn-primary">Ersten Leitfaden anlegen</Link> : undefined}>
          Ein Leitfaden hält fest, was Sie im Erstgespräch erfahren möchten.
        </EmptyState>
      ) : (
        <ul className="max-w-4xl border-t border-line">
          {guides.map((guide) => {
            const questions = parseGuideQuestions(guide.questions);
            const toFile = questions.filter((q) => q.factKey).length;
            return (
              <li key={guide.id} className="flex flex-wrap items-start justify-between gap-x-6 gap-y-2 border-b border-line py-3.5">
                <div className="min-w-0 flex-1">
                  <p className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    <Link href={`/vertrieb/leitfaeden/${guide.id}`} className="font-semibold text-ink [overflow-wrap:anywhere] hover:underline">
                      {guide.name}
                    </Link>
                    {!guide.active && <State tone="neutral">Archiviert</State>}
                  </p>
                  {guide.description && <p className="text-sm text-ink-soft [overflow-wrap:anywhere]">{guide.description}</p>}
                  <p className="num mt-0.5 whitespace-normal text-sm text-ink-mute">
                    {questions.length} {questions.length === 1 ? "Frage" : "Fragen"} · {toFile === 0 ? "keine geht" : toFile === 1 ? "eine geht" : `${toFile} gehen`} in die Kundenakte · {guide._count.sessions} {guide._count.sessions === 1 ? "Gespräch" : "Gespräche"} · geändert am {formatDay(toDay(guide.updatedAt))}
                  </p>
                </div>
                {mayManage && (
                  <div className="flex flex-none items-center gap-1">
                    <Link href={`/vertrieb/leitfaeden/${guide.id}`} className="btn btn-quiet btn-sm">
                      <Icon name="edit" size={13} /> Bearbeiten
                    </Link>
                    <ActionButton action={setGuideActiveAction} fields={{ guideId: guide.id, active: guide.active ? "false" : "true" }} className="btn btn-quiet btn-sm" confirm={guide.active ? `„${guide.name}“ archivieren? Geführte Gespräche bleiben erhalten.` : undefined}>
                      {guide.active ? "Archivieren" : "Wieder aktivieren"}
                    </ActionButton>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
