// Verlaufseinträge tragen Verweise in die Agenturoberfläche. Für den Kunden werden sie auf die
// entsprechende Stelle im Portal umgeschrieben – was es dort nicht gibt, bleibt ohne Verweis.

export interface PortalLink {
  href: string;
  label: string;
  /** Datei aus dem geprüften Dateiabruf (öffnet in neuem Fenster). */
  file?: boolean;
}

export function portalLink(linkUrl: string | null, linkLabel: string | null, ctx: { canApproveBudget: boolean; preview: boolean }): PortalLink | null {
  if (!linkUrl) return null;
  let match = /^\/auftraege\/([^/]+)\/material#material-(.+)$/.exec(linkUrl);
  if (match) return { href: `/portal/auftraege/${match[1]}/material#material-${match[2]}`, label: "Material ansehen" };
  match = /^\/auftraege\/([^/]+)\/material#zugang-(.+)$/.exec(linkUrl);
  if (match) return { href: `/portal/auftraege/${match[1]}/material#zugang-${match[2]}`, label: "Zugang ansehen" };
  match = /^\/auftraege\/([^/]+)\/material#rueckfrage-(.+)$/.exec(linkUrl);
  if (match) return { href: `/portal/auftraege/${match[1]}#rueckfrage-${match[2]}`, label: "Rückfrage ansehen" };
  match = /^\/auftraege\/([^/]+)\/material#briefing$/.exec(linkUrl);
  if (match) return { href: `/portal/auftraege/${match[1]}/briefing`, label: "Briefing ansehen" };
  match = /^\/auftraege\/([^/]+)\/freigaben\/([^/#?]+)$/.exec(linkUrl);
  if (match) return { href: `/portal/freigaben/${match[2]}`, label: "Freigabe ansehen" };
  match = /^\/auftraege\/([^/]+)\/umfang#nachtrag-(.+)$/.exec(linkUrl);
  if (match) return ctx.canApproveBudget ? { href: `/portal/auftraege/${match[1]}/nachtraege/${match[2]}`, label: "Nachtrag ansehen" } : null;
  match = /^\/api\/dateien\/([^/?#]+)$/.exec(linkUrl);
  if (match) return { href: `/api/dateien/${match[1]}${ctx.preview ? "?als=kunde" : ""}`, label: linkLabel || "Datei öffnen", file: true };
  if (linkUrl.startsWith("/portal/")) return { href: linkUrl, label: linkLabel || "Ansehen" };
  return null;
}

/** Verlaufseinträge zu Nachträgen nennen Preise – die sieht nur, wer über das Budget entscheidet. */
export function mentionsBudget(linkUrl: string | null): boolean {
  return !!linkUrl && /\/umfang#nachtrag-/.test(linkUrl);
}
