import type { Metadata } from "next";
import Link from "next/link";
import { Icon } from "@/components/ui/icons";
import { EmptyState, PageHeader } from "@/components/ui/page";
import { param, type RawParams } from "@/lib/params";
import { requireStaff } from "@/lib/session";
import { searchAll } from "@/server/search";

export const metadata: Metadata = { title: "Suche" };

export default async function SearchPage({ searchParams }: { searchParams: Promise<RawParams> }) {
  const user = await requireStaff();
  const q = (param(await searchParams, "q") ?? "").trim();
  const groups = q.length >= 2 ? await searchAll(user, q, 20) : [];
  const total = groups.reduce((sum, g) => sum + g.hits.length, 0);

  return (
    <div className="max-w-4xl">
      <PageHeader title="Suche" description="Kunden, Ansprechpartner, Aufträge, Angebote, Rechnungsnummern, Dateien und Entscheidungen – soweit Sie darauf Zugriff haben." />
      <form action="/suche" method="get" role="search" className="mb-6 flex gap-2">
        <label className="relative min-w-0 flex-1">
          <span className="sr-only">Suchbegriff</span>
          <Icon name="search" className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-ink-mute" />
          <input type="search" name="q" defaultValue={q} placeholder="Name, Nummer oder Stichwort" className="input input-lg pl-9" autoFocus={!q} minLength={2} />
        </label>
        <button type="submit" className="btn btn-primary btn-lg">
          Suchen
        </button>
      </form>

      {q.length < 2 ? (
        <p className="text-sm text-ink-mute">Geben Sie mindestens zwei Zeichen ein.</p>
      ) : total === 0 ? (
        <EmptyState icon="search" title={`Keine Treffer für „${q}“.`}>
          Prüfen Sie die Schreibweise oder suchen Sie nach einer Nummer, etwa „AU-2026“ oder „RE-2026-0007“.
        </EmptyState>
      ) : (
        <div className="space-y-8">
          {groups.map((group) => (
            <section key={group.key} aria-label={group.label}>
              <h2 className="label flex items-baseline gap-2 border-b border-line-strong pb-1.5">
                {group.label}
                <span className="num font-normal text-ink-faint">
                  {group.hits.length}
                  {group.more ? "+" : ""}
                </span>
              </h2>
              <ul>
                {group.hits.map((hit) => (
                  <li key={hit.id} className="border-b border-line">
                    <Link href={hit.href} className="block py-2.5 hover:bg-ink/[0.025] focus-visible:bg-ink/[0.025]">
                      <span className="block font-medium text-ink [overflow-wrap:anywhere]">{hit.title}</span>
                      {hit.sub && <span className="block text-sm text-ink-mute [overflow-wrap:anywhere]">{hit.sub}</span>}
                    </Link>
                  </li>
                ))}
              </ul>
              {group.more && <p className="mt-1.5 text-xs text-ink-mute">Weitere Treffer – bitte den Suchbegriff eingrenzen.</p>}
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
