import Link from "next/link";
import { notFound } from "next/navigation";
import { ActionButton } from "@/components/ui/form";
import { EmptyState, Section } from "@/components/ui/page";
import { requirePermission } from "@/lib/session";
import { adoptSuggestionAction } from "../../actions";
import { getSuggestions, getTemplateState } from "../data";

const hours = (minutes: number) => `${(minutes / 60).toLocaleString("de-DE", { maximumFractionDigits: 2 })} Std.`;

export default async function SuggestionsPage({ params }: { params: Promise<{ id: string }> }) {
  await requirePermission("templates.manage");
  const { id } = await params;
  const state = await getTemplateState(id);
  if (!state) notFound();
  const { suggestions, feedback } = await getSuggestions(id);
  return (
    <div className="grid gap-10 xl:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
      <Section title="Wiederholt von Hand ergänzte Aufgaben" description="Regel: Eine Aufgabe, die in mindestens zwei abgeschlossenen Aufträgen dieser Vorlage von Hand angelegt wurde und in der Vorlage fehlt.">
        {suggestions.length === 0 ? (
          <EmptyState icon="layers" title="Kein Vorschlag">
            Sobald dieselbe Aufgabe in zwei abgeschlossenen Aufträgen von Hand ergänzt wurde, erscheint sie hier mit Verweis auf die Aufträge.
          </EmptyState>
        ) : (
          <ul className="border-b border-line">
            {suggestions.map((s) => (
              <li key={s.id} className="flex flex-wrap items-start justify-between gap-x-6 gap-y-2 border-t border-line py-3">
                <div className="min-w-0 flex-1 basis-64">
                  <p className="font-medium [overflow-wrap:anywhere]">{s.title}</p>
                  <p className="text-sm text-ink-mute">
                    In <span className="num">{s.orders.length}</span> Aufträgen ergänzt:{" "}
                    {s.orders.map((o, i) => (
                      <span key={o.id}>
                        {i > 0 && ", "}
                        <Link href={`/auftraege/${o.id}/aufgaben`} className="link num" title={o.title}>
                          {o.number}
                        </Link>
                      </span>
                    ))}
                    {s.estimateMinutes ? (
                      <>
                        {" "}
                        · üblicher Ansatz <span className="num">{hours(s.estimateMinutes)}</span>
                      </>
                    ) : null}
                  </p>
                </div>
                <ActionButton action={adoptSuggestionAction} fields={{ templateId: id, suggestionId: s.id }} className="btn btn-secondary btn-sm">
                  In Entwurf übernehmen
                </ActionButton>
              </li>
            ))}
          </ul>
        )}
      </Section>
      <Section title="Hinweise aus Projektabschlüssen" description="Was beim Abschluss eines Auftrags zu dieser Vorlage festgehalten wurde.">
        {feedback.length === 0 ? (
          <p className="border-y border-line py-4 text-sm text-ink-mute">Noch kein Hinweis. Beim Projektabschluss lässt sich je verwendeter Vorlage festhalten, was verbessert werden soll.</p>
        ) : (
          <ul className="border-b border-line text-sm">
            {feedback.map((f, i) => (
              <li key={i} className="border-t border-line py-2.5">
                <p className="whitespace-pre-line [overflow-wrap:anywhere]">{f.text}</p>
                <p className="mt-0.5 text-ink-mute">
                  <Link href={`/auftraege/${f.orderId}`} className="link num">
                    {f.orderNumber}
                  </Link>{" "}
                  · Fassung <span className="num">{f.versionNo || "–"}</span>
                </p>
              </li>
            ))}
          </ul>
        )}
      </Section>
    </div>
  );
}
