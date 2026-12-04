import { notFound } from "next/navigation";
import { requirePermission } from "@/lib/session";
import type { TemplateDefinition } from "@/server/template-types";
import { getTemplateState } from "./data";
import { TemplateEditor } from "./editor";

function keysOf(def: TemplateDefinition): string[] {
  return [
    ...def.briefing.flatMap((s) => s.questions.map((q) => `question:${q.key}`)),
    ...def.materials.map((m) => `material:${m.key}`),
    ...def.milestones.map((m) => `milestone:${m.key}`),
    ...def.tasks.map((t) => `task:${t.key}`),
  ];
}

export default async function TemplateEditPage({ params }: { params: Promise<{ id: string }> }) {
  await requirePermission("templates.manage");
  const { id } = await params;
  const state = await getTemplateState(id);
  if (!state) notFound();
  if (state.template.archivedAt) {
    return <p className="notice">Diese Vorlage ist archiviert und lässt sich nicht mehr bearbeiten. Aufträge, die mit ihr angelegt wurden, behalten ihren Stand.</p>;
  }
  return (
    <TemplateEditor
      key={state.published?.id ?? "neu"}
      templateId={state.template.id}
      initial={state.working}
      draftVersion={state.draft?.lockVersion ?? null}
      publishedKeys={state.published ? keysOf(state.published.definition) : []}
      services={state.services.filter((s) => s.costKind === "FEE").map((s) => ({ name: s.name, includedRevisions: s.includedRevisions }))}
    />
  );
}
