// Signet und Wortmarke von Shield Digital.
//
// Das Signet ist ein rechtwinkliges S aus zwei ineinandergreifenden Winkeln:
// der obere in Tinte, der untere in Kobalt. Es steht für zwei Seiten, die sich
// verzahnen – Agentur und Kunde – und funktioniert einfarbig, in 20 px, auf der
// Rechnung und als Favicon.

export const SIGNET_PATHS = {
  upper: "M19 5.5H6.5V12H12",
  lower: "M12 12h5.5v6.5H5",
};

export function Signet({ size = 20, tone = "color", className }: { size?: number; tone?: "color" | "ink" | "paper"; className?: string }) {
  const upper = tone === "paper" ? "#fbf9f4" : "var(--color-ink, #131b2b)";
  const lower = tone === "ink" ? "var(--color-ink, #131b2b)" : tone === "paper" ? "#8fa5f0" : "var(--color-cobalt, #1f45c9)";
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" role="img" aria-label="Shield Digital" className={className}>
      <path d={SIGNET_PATHS.upper} stroke={upper} strokeWidth="3" strokeLinecap="butt" strokeLinejoin="miter" />
      <path d={SIGNET_PATHS.lower} stroke={lower} strokeWidth="3" strokeLinecap="butt" strokeLinejoin="miter" />
    </svg>
  );
}

export interface BrandIdentity {
  name: string;
  /** URL des hochgeladenen Agenturlogos; ersetzt Signet und Wortmarke. */
  logoUrl?: string | null;
}

export function Wordmark({ name = "Shield Digital", className }: { name?: string; className?: string }) {
  const [first, ...rest] = name.split(" ");
  return (
    <span className={`whitespace-nowrap tracking-[-0.015em] ${className ?? ""}`}>
      <span className="font-semibold">{first}</span>
      {rest.length > 0 && <span className="font-normal text-ink-soft"> {rest.join(" ")}</span>}
    </span>
  );
}

export function Brand({ identity, size = "md", href }: { identity: BrandIdentity; size?: "sm" | "md" | "lg"; href?: string }) {
  const dims = { sm: { signet: 18, text: "text-base", logo: 20 }, md: { signet: 20, text: "text-md", logo: 24 }, lg: { signet: 28, text: "text-xl", logo: 36 } }[size];
  const content = identity.logoUrl ? (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={identity.logoUrl} alt={identity.name} style={{ height: dims.logo, width: "auto", maxWidth: 180 }} className="block object-contain" />
  ) : (
    <span className="inline-flex items-center gap-2">
      <Signet size={dims.signet} />
      <Wordmark name={identity.name} className={dims.text} />
    </span>
  );
  if (href) {
    return (
      <a href={href} className="inline-flex items-center rounded-sm" aria-label={`${identity.name} – Startseite`}>
        {content}
      </a>
    );
  }
  return content;
}
