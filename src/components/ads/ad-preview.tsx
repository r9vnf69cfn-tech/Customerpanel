import { GOOGLE_SEARCH_LIMITS, isHttpUrl, type CopyDraft } from "@/lib/ad-limits";

// Vorschau einer Suchanzeige. Sie zeigt eine mögliche Kombination – Google stellt Titel und
// Beschreibungen selbst zusammen. Die Vorschau ist ein Bild der Planung, keine Anzeige im Konto.

function hostOf(url: string): string | null {
  if (!isHttpUrl(url)) return null;
  try {
    return new URL(url).host.replace(/^www\./, "");
  } catch {
    return null;
  }
}

export function AdPreview({ copy, className }: { copy: CopyDraft; className?: string }) {
  const headlines = copy.headlines.map((h) => h.trim()).filter(Boolean).slice(0, 3);
  const descriptions = copy.descriptions.map((d) => d.trim()).filter(Boolean).slice(0, 2);
  const host = hostOf(copy.finalUrl.trim());
  const path = [copy.path1.trim(), copy.path2.trim()].filter(Boolean).slice(0, GOOGLE_SEARCH_LIMITS.path.max);
  return (
    <figure className={`min-w-0 ${className ?? ""}`}>
      <div className="rounded-sm border border-line bg-sheet px-3.5 py-3">
        <p className="flex flex-wrap items-baseline gap-x-1.5 text-xs text-ink-mute">
          <span className="font-semibold text-ink-soft">Anzeige</span>
          <span className="[overflow-wrap:anywhere]">{host ? [host, ...path].join(" › ") : "Zielseite fehlt"}</span>
        </p>
        <p className="mt-1 text-md font-medium text-cobalt [overflow-wrap:anywhere]">{headlines.length ? headlines.join(" | ") : <span className="text-ink-faint">Noch kein Anzeigentitel</span>}</p>
        <p className="mt-1 text-base text-ink-soft [overflow-wrap:anywhere]">{descriptions.length ? descriptions.join(" ") : <span className="text-ink-faint">Noch keine Beschreibung</span>}</p>
      </div>
      <figcaption className="mt-1.5 text-xs text-ink-mute">Vorschau einer möglichen Kombination. Google stellt Titel und Beschreibungen selbst zusammen.</figcaption>
    </figure>
  );
}
