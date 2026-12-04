import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import { ActionButton } from "@/components/ui/form";
import { NavTabs } from "@/components/ui/nav-tabs";
import { PageHeader, State } from "@/components/ui/page";
import { formatDay, formatInstant } from "@/lib/dates";
import { DOMAIN } from "@/lib/labels";
import { requirePermission } from "@/lib/session";
import { discardTemplateDraftAction } from "../actions";
import { getCandidates, getSuggestions, getTemplateState } from "./data";

export const metadata: Metadata = { title: "Vorlage" };

export default async function TemplateLayout({ children, params }: { children: ReactNode; params: Promise<{ id: string }> }) {
  await requirePermission("templates.manage");
  const { id } = await params;
  const state = await getTemplateState(id);
  if (!state) notFound();
  const [candidates, { suggestions }] = await Promise.all([getCandidates(id), getSuggestions(id)]);
  const { template, published, draft } = state;
  const changes = draft ? draft.diff.reduce((n, g) => n + g.added.length + g.removed.length + g.changed.length, 0) : 0;
  const base = `/vorlagen/${template.id}`;
  return (
    <div>
      <PageHeader
        eyebrow={
          <>
            <Link href="/vorlagen" className="link">
              Vorlagen
            </Link>{" "}
            · {DOMAIN[template.domain] ?? template.domain}
          </>
        }
        title={template.name}
        description={state.services.length ? `Arbeitsablauf für: ${state.services.map((s) => s.name).join(", ")}` : "Noch keiner Leistung zugeordnet – die Zuordnung steht im Leistungskatalog."}
      >
        <p className="mt-2 text-sm">
          {published ? (
            <State tone="ok">
              <span>
                Fassung <span className="num">{published.versionNo}</span> veröffentlicht am <span className="num">{formatDay(published.at)}</span>
              </span>
            </State>
          ) : (
            <State tone="open">Noch nichts veröffentlicht</State>
          )}
          {template.archivedAt && <span className="ml-3 text-ink-mute">Archiviert</span>}
        </p>
      </PageHeader>
      {draft && (
        <div className="notice notice-info mb-5 flex-col sm:flex-row sm:items-center sm:justify-between" role="status">
          <div className="min-w-0">
            <p className="font-medium text-ink">
              Entwurf für Fassung {draft.versionNo} – {changes === 1 ? "1 Änderung" : `${changes} Änderungen`}, noch nicht veröffentlicht
            </p>
            <p>
              Zuletzt gespeichert am {formatInstant(draft.updatedAt)}. Neue Aufträge verwenden weiter {published ? `Fassung ${published.versionNo}` : "keine Vorlage"}.
              {draft.issues.length > 0 && <span className="font-medium text-red"> {draft.issues.length === 1 ? "1 Fehler ist" : `${draft.issues.length} Fehler sind`} noch zu beheben.</span>}
            </p>
          </div>
          <div className="flex flex-none flex-wrap items-center gap-2">
            <Link href={`${base}/testen`} className="btn btn-secondary btn-sm">
              Testen
            </Link>
            <Link href={`${base}/veroeffentlichen`} className="btn btn-primary btn-sm">
              Prüfen und veröffentlichen
            </Link>
            <ActionButton action={discardTemplateDraftAction} fields={{ templateId: template.id }} confirm="Entwurf verwerfen? Die noch nicht veröffentlichten Änderungen gehen verloren." className="btn btn-quiet btn-sm">
              Entwurf verwerfen
            </ActionButton>
          </div>
        </div>
      )}
      <NavTabs
        label="Vorlage"
        items={[
          { href: base, label: "Bearbeiten", exact: true },
          { href: `${base}/testen`, label: "Testen" },
          { href: `${base}/veroeffentlichen`, label: "Veröffentlichen", count: draft?.issues.length, tone: "bad" },
          { href: `${base}/auftraege`, label: "Laufende Aufträge", count: candidates.filter((c) => c.pieces.length > 0).length },
          { href: `${base}/vorschlaege`, label: "Vorschläge", count: suggestions.length },
        ]}
      />
      <div className="pt-6">{children}</div>
    </div>
  );
}
