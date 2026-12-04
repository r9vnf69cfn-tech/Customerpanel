// Kleine Ausgabehilfen ohne Serverbezug (auch in Browserkomponenten nutzbar).

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${new Intl.NumberFormat("de-DE", { maximumFractionDigits: 0 }).format(bytes / 1024)} KB`;
  return `${new Intl.NumberFormat("de-DE", { maximumFractionDigits: 1 }).format(bytes / 1024 / 1024)} MB`;
}

/** „Marlene Hofstetter“ → „MH“ */
export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

export type FileKind = "image" | "video" | "pdf" | "other";

export function fileKind(mimeType: string): FileKind {
  if (mimeType.startsWith("image/")) return "image";
  if (mimeType.startsWith("video/")) return "video";
  if (mimeType === "application/pdf") return "pdf";
  return "other";
}

/** „1 Aufgabe“ / „3 Aufgaben“ */
export function plural(n: number, one: string, many: string): string {
  return `${new Intl.NumberFormat("de-DE").format(n)} ${n === 1 ? one : many}`;
}
