import type { ReactNode } from "react";
import { initials } from "@/lib/format";

/** Kürzel einer Person. Bewusst leise: Personen sind Zuordnung, kein Schmuck. */
export function Avatar({ name, size = 22, tone = "quiet" }: { name: string; size?: number; tone?: "quiet" | "ink" | "client" }) {
  const color = tone === "ink" ? "bg-ink text-paper" : tone === "client" ? "bg-cobalt-wash text-cobalt-deep" : "bg-well-deep text-ink-soft";
  return (
    <span
      className={`inline-flex flex-none select-none items-center justify-center rounded-full font-semibold ${color}`}
      style={{ width: size, height: size, fontSize: Math.max(9, Math.round(size * 0.42)), lineHeight: 1 }}
      aria-hidden="true"
    >
      {initials(name)}
    </span>
  );
}

/** Person mit Kürzel und optionaler zweiter Zeile (Rolle, Firma). */
export function Person({ name, sub, size = 22, tone }: { name: string; sub?: ReactNode; size?: number; tone?: "quiet" | "ink" | "client" }) {
  return (
    <span className="inline-flex min-w-0 max-w-full items-center gap-2 align-middle">
      <Avatar name={name} size={size} tone={tone} />
      <span className="min-w-0">
        <span className="block truncate">{name}</span>
        {sub && <span className="block truncate text-xs text-ink-mute">{sub}</span>}
      </span>
    </span>
  );
}

/** Überlappende Kürzel für ein Team; weitere Personen als Zahl. */
export function AvatarStack({ names, max = 4, size = 22 }: { names: string[]; max?: number; size?: number }) {
  const shown = names.slice(0, max);
  const rest = names.length - shown.length;
  return (
    <span className="inline-flex items-center" title={names.join(", ")}>
      {shown.map((name, index) => (
        <span key={`${name}-${index}`} className="-ml-1 rounded-full ring-2 ring-paper first:ml-0">
          <Avatar name={name} size={size} />
        </span>
      ))}
      {rest > 0 && <span className="num ml-1 text-xs text-ink-mute">+{rest}</span>}
      <span className="sr-only">{names.join(", ")}</span>
    </span>
  );
}
