import Link from "next/link";
import type { ReactNode } from "react";
import { Icon, type IconName } from "@/components/ui/icons";
import { formatMoney } from "@/lib/money";

export type Tone = "neutral" | "info" | "ok" | "warn" | "bad" | "open";

/** Zustandsmarke: kleines Quadrat mit Text. */
export function State({ tone = "neutral", children, className }: { tone?: Tone; children: ReactNode; className?: string }) {
  const toneClass = tone === "neutral" ? "" : `state-${tone}`;
  return <span className={`state ${toneClass} ${className ?? ""}`}>{children}</span>;
}

export function Money({ cents, className, fallback }: { cents: number | null | undefined; className?: string; fallback?: string }) {
  return <span className={`num ${className ?? ""}`}>{formatMoney(cents, fallback)}</span>;
}

interface PageHeaderProps {
  /** Kleine Zeile über dem Titel, z. B. Nummer oder Bereich. */
  eyebrow?: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
}

export function PageHeader({ eyebrow, title, description, actions, children }: PageHeaderProps) {
  return (
    <header className="mb-6">
      <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
        <div className="min-w-0 max-w-3xl">
          {eyebrow && <div className="label mb-1.5">{eyebrow}</div>}
          <h1 className="text-2xl [overflow-wrap:anywhere]">{title}</h1>
          {description && <p className="mt-1 text-base text-ink-mute">{description}</p>}
        </div>
        {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      </div>
      {children}
    </header>
  );
}

export function Section({
  title,
  description,
  actions,
  children,
  className,
  id,
}: {
  title?: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  id?: string;
}) {
  return (
    <section id={id} className={className}>
      {(title || actions) && (
        <div className="mb-3 flex flex-wrap items-end justify-between gap-x-4 gap-y-2">
          <div className="min-w-0">
            {title && <h2 className="text-md">{title}</h2>}
            {description && <p className="mt-0.5 text-sm text-ink-mute">{description}</p>}
          </div>
          {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
        </div>
      )}
      {children}
    </section>
  );
}

/** Leerer Zustand: sagt, was hier stehen wird, und bietet den ersten Schritt an. */
export function EmptyState({ icon = "inbox", title, children, action }: { icon?: IconName; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-start gap-2 rounded-md border border-dashed border-line-strong px-5 py-6">
      <Icon name={icon} className="text-ink-faint" size={18} />
      <div>
        <p className="font-medium text-ink">{title}</p>
        {children && <p className="mt-0.5 max-w-xl text-sm text-ink-mute">{children}</p>}
      </div>
      {action && <div className="mt-1">{action}</div>}
    </div>
  );
}

/** Beschriftete Angabe in einer Kopf- oder Detailzeile. */
export function Fact({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return (
    <div className={`min-w-0 ${className ?? ""}`}>
      <dt className="label">{label}</dt>
      <dd className="mt-0.5 text-base text-ink [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}

export function Pagination({ page, pageSize, total, hrefFor }: { page: number; pageSize: number; total: number; hrefFor: (page: number) => string }) {
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  if (total <= pageSize) return null;
  const from = (page - 1) * pageSize + 1;
  const to = Math.min(total, page * pageSize);
  return (
    <nav className="mt-4 flex items-center justify-between gap-4 text-sm text-ink-mute" aria-label="Seiten">
      <span className="num">
        {from}–{to} von {total}
      </span>
      <div className="flex items-center gap-1">
        {page > 1 ? (
          <Link href={hrefFor(page - 1)} className="btn btn-secondary btn-sm" rel="prev">
            <Icon name="chevron-left" size={12} /> Zurück
          </Link>
        ) : (
          <span className="btn btn-secondary btn-sm opacity-40" aria-disabled="true">
            <Icon name="chevron-left" size={12} /> Zurück
          </span>
        )}
        <span className="num px-2">
          Seite {page} / {pageCount}
        </span>
        {page < pageCount ? (
          <Link href={hrefFor(page + 1)} className="btn btn-secondary btn-sm" rel="next">
            Weiter <Icon name="chevron-right" size={12} />
          </Link>
        ) : (
          <span className="btn btn-secondary btn-sm opacity-40" aria-disabled="true">
            Weiter <Icon name="chevron-right" size={12} />
          </span>
        )}
      </div>
    </nav>
  );
}

/** Schmale Fortschrittsanzeige für Kontingente und Auslastung. */
export function Meter({ value, max, tone = "info", label }: { value: number; max: number; tone?: Tone; label: string }) {
  const pct = max > 0 ? Math.min(100, Math.max(0, (value / max) * 100)) : 0;
  const over = max > 0 && value > max;
  const color = over || tone === "bad" ? "bg-red" : tone === "warn" ? "bg-amber-mark" : tone === "ok" ? "bg-green" : "bg-cobalt";
  return (
    <div className="h-1.5 w-full overflow-hidden rounded-xs bg-well-deep" role="meter" aria-valuemin={0} aria-valuemax={max} aria-valuenow={value} aria-label={label}>
      <div className={`h-full ${color}`} style={{ width: `${pct}%` }} />
    </div>
  );
}

/** Auf-/zuklappbare Erläuterung, z. B. „So wird gerechnet“. */
export function Explain({ summary, children }: { summary: string; children: ReactNode }) {
  return (
    <details className="group text-sm">
      <summary className="inline-flex list-none items-center gap-1 text-ink-mute hover:text-ink [&::-webkit-details-marker]:hidden">
        <Icon name="chevron-right" size={12} className="transition-transform group-open:rotate-90" />
        <span className="underline decoration-line-strong underline-offset-2">{summary}</span>
      </summary>
      <div className="mt-2 rounded-sm border border-line bg-sheet px-3 py-2 text-ink-soft">{children}</div>
    </details>
  );
}
