import Link from "next/link";
import { notFound } from "next/navigation";
import { ActionForm, SubmitButton, TextArea } from "@/components/ui/form";
import { Section, State } from "@/components/ui/page";
import { orderScope } from "@/lib/access";
import { formatDay } from "@/lib/dates";
import { requirePermission } from "@/lib/session";
import type { DiffEntry, DiffGroup } from "@/server/template-types";
import { listTemplates } from "@/server/templates";
import { publishTemplateAction } from "../../actions";
import { getTemplateState } from "../data";

const AREA_OF: Record<string, string> = { briefing: "Briefing", materials: "Material", access: "Zugänge", milestones: "Meilensteine", tasks: "Aufgaben", checklists: "Prüflisten", approval: "Freigabe und Fristen" };

function Entries({ label, tone, entries }: { label: string; tone: "ok" | "bad" | "info"; entries: DiffEntry[] }) {
  if (entries.length === 0) return null;
  return (
    <div className="grid gap-x-5 gap-y-1 border-t border-line py-2 sm:grid-cols-[7.5rem_minmax(0,1fr)]">
      <p>
        <State tone={tone}>{label}</State>
      </p>
      <ul className="min-w-0 space-y-1">
        {entries.map((entry) => (
          <li key={entry.key} className="[overflow-wrap:anywhere]">
            {entry.title || "(ohne Titel)"}
            {entry.details && (
              <ul className="text-ink-mute">
                {entry.details.map((d) => (
                  <li key={d}>{d}</li>
                ))}
              </ul>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

function Diff({ groups }: { groups: DiffGroup[] }) {
  return (
    <div className="space-y-6 text-sm">
      {groups.map((group) => (
        <div key={group.area}>
          <h3 className="label mb-1">{group.label}</h3>
          <div className="border-b border-line">
            <Entries label="Kommt hinzu" tone="ok" entries={group.added} />
            <Entries label="Entfällt" tone="bad" entries={group.removed} />
            <Entries label="Ändert sich" tone="info" entries={group.changed} />
          </div>
        </div>
      ))}
    </div>
  );
}

export default async function TemplatePublishPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requirePermission("templates.manage");
  const { id } = await params;
  const state = await getTemplateState(id);
  if (!state) notFound();
  const { draft, published } = state;
  const row = (await listTemplates(orderScope(user))).find((t) => t.id === id);
  const ordersOf = new Map((row?.orders ?? []).map((o) => [o.versionNo, o]));
  const running = (row?.orders ?? []).reduce((n, o) => n + o.running, 0);
  const base = `/vorlagen/${id}`;
  return (
    <div className="grid gap-x-10 gap-y-10 xl:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
      <div className="min-w-0">
        {!draft ? (
          <Section title="Kein Entwurf">
            <p className="border-y border-line py-4 text-sm text-ink-mute">
              Es gibt nichts zu veröffentlichen. Änderungen beginnen unter{" "}
              <Link href={base} className="link">
                Bearbeiten
              </Link>{" "}
              und werden dort als Entwurf gespeichert.
            </p>
          </Section>
        ) : (
          <>
            <Section title={published ? `Fassung ${draft.versionNo} gegenüber Fassung ${published.versionNo}` : `Erste Fassung`} description="Was sich für neue Aufträge ändert.">
              {draft.diff.length === 0 ? <p className="border-y border-line py-4 text-sm text-ink-mute">Der Entwurf unterscheidet sich nicht von der veröffentlichten Fassung.</p> : <Diff groups={draft.diff} />}
            </Section>

            {draft.issues.length > 0 ? (
              <Section title="Vor der Veröffentlichung zu beheben" className="mt-9">
                <ul className="notice notice-bad flex-col">
                  {draft.issues.map((issue) => (
                    <li key={issue.path + issue.message}>
                      <span className="font-medium">{AREA_OF[issue.path.split(".")[0]] ?? "Vorlage"}:</span> {issue.message}
                    </li>
                  ))}
                </ul>
                <p className="mt-3">
                  <Link href={base} className="btn btn-secondary">
                    Im Editor beheben
                  </Link>
                </p>
              </Section>
            ) : (
              draft.diff.length > 0 && (
                <Section title={`Fassung ${draft.versionNo} veröffentlichen`} className="mt-9 border-t border-line-strong pt-5">
                  <p className="mb-4 max-w-2xl text-sm text-ink-soft">
                    Ab der Veröffentlichung verwenden neue Aufträge diese Fassung.{" "}
                    {running > 0 ? `${running === 1 ? "Ein laufender Auftrag behält" : `${running} laufende Aufträge behalten`} die Fassung, mit der ${running === 1 ? "er" : "sie"} angelegt wurde${running === 1 ? "" : "n"}; Neues lässt sich danach gezielt übernehmen.` : "Bestehende Aufträge behalten ihre Fassung."}
                    {typeof draft.definition.approval.includedRevisions === "number" && state.services.some((s) => s.costKind === "FEE" && s.includedRevisions !== draft.definition.approval.includedRevisions) && (
                      <> Die Vorgabe „{draft.definition.approval.includedRevisions} Korrekturrunden“ wird in die zugeordneten Leistungen übernommen und gilt für neue Angebote und Aufträge.</>
                    )}
                  </p>
                  <ActionForm action={publishTemplateAction} className="max-w-2xl">
                    <input type="hidden" name="templateId" value={id} />
                    <input type="hidden" name="version" value={draft.lockVersion} />
                    <TextArea label="Änderungsvermerk" name="changeNote" required rows={2} maxLength={400} hint="Ein Satz für die Fassungsliste: Was ändert sich und warum?" />
                    <div className="mt-4 flex flex-wrap items-center gap-3">
                      <SubmitButton pendingLabel="Wird veröffentlicht …">Fassung {draft.versionNo} veröffentlichen</SubmitButton>
                      <Link href={`${base}/testen`} className="btn btn-quiet">
                        Vorher testen
                      </Link>
                    </div>
                  </ActionForm>
                </Section>
              )
            )}
          </>
        )}
      </div>

      <Section title="Fassungen">
        <ol className="border-b border-line text-sm">
          {state.versions.map((v) => {
            const used = ordersOf.get(v.versionNo);
            return (
              <li key={v.id} className="border-t border-line py-2.5">
                <p className="flex flex-wrap items-baseline justify-between gap-x-4">
                  <span className="font-medium">
                    Fassung <span className="num">{v.versionNo}</span>
                  </span>
                  {v.status === "PUBLISHED" ? <State tone="ok">gilt für neue Aufträge</State> : v.status === "DRAFT" ? <State tone="info">Entwurf</State> : <State>abgelöst</State>}
                </p>
                {v.note && <p className="text-ink-soft [overflow-wrap:anywhere]">{v.note}</p>}
                <p className="text-ink-mute">
                  {v.publishedAt ? (
                    <>
                      veröffentlicht am <span className="num">{formatDay(v.publishedAt)}</span>
                      {v.publishedBy ? ` von ${v.publishedBy}` : ""}
                    </>
                  ) : (
                    "noch nicht veröffentlicht"
                  )}
                  {used ? (
                    <>
                      {" "}
                      · <span className="num">{used.count}</span> {used.count === 1 ? "Auftrag" : "Aufträge"}
                      {used.running ? `, ${used.running} laufend` : ""}
                    </>
                  ) : null}
                </p>
              </li>
            );
          })}
        </ol>
      </Section>
    </div>
  );
}
