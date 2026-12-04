// Freigabecenter: Sichtmodell des Betrachters, Zustand einer Version und Ortsangaben von
// Kommentaren. Ohne Serverbezug – gilt für Agenturoberfläche und Kundenportal gleichermaßen.

import type { Tone } from "@/lib/labels";

export type ProofKindKey = "IMAGE" | "PDF" | "VIDEO" | "URL" | "TEXT";

export const PROOF_KIND: Record<ProofKindKey, string> = {
  IMAGE: "Bild",
  PDF: "PDF",
  VIDEO: "Video",
  URL: "Adresse",
  TEXT: "Text",
};

// ── Zustand einer Version ───────────────────────────────────────────────────

export type VersionStateKey = "WORK" | "REVIEWED" | "PRESENTED" | "APPROVED" | "CHANGES" | "REPLACED";

export const VERSION_STATE: Record<VersionStateKey, { label: string; tone: Tone }> = {
  WORK: { label: "In Arbeit", tone: "open" },
  REVIEWED: { label: "Intern geprüft", tone: "info" },
  PRESENTED: { label: "Beim Kunden", tone: "warn" },
  APPROVED: { label: "Freigegeben", tone: "ok" },
  CHANGES: { label: "Änderung verlangt", tone: "bad" },
  REPLACED: { label: "Ersetzt", tone: "neutral" },
};

/** Dieselben Zustände aus Sicht des Kunden. */
export const PORTAL_VERSION_STATE: Record<VersionStateKey, { label: string; tone: Tone }> = {
  WORK: { label: "In Arbeit", tone: "open" },
  REVIEWED: { label: "In Arbeit", tone: "open" },
  PRESENTED: { label: "Wartet auf Ihre Entscheidung", tone: "warn" },
  APPROVED: { label: "Freigegeben", tone: "ok" },
  CHANGES: { label: "Änderung verlangt", tone: "bad" },
  REPLACED: { label: "Ersetzt", tone: "neutral" },
};

export interface VersionStateInput {
  /** Die jüngste Version des Entwurfs. */
  isLatest: boolean;
  /** Intern geprüft (gilt nur, solange die Version nicht vorgelegt ist). */
  reviewed: boolean;
  items: { decision: "PENDING" | "APPROVED" | "CHANGES_REQUESTED"; decidedAt: Date | null; requestStatus: "DRAFT" | "OPEN" | "COMPLETED" | "WITHDRAWN" }[];
}

/**
 * Zustand einer Version. Eine Freigabe gilt immer nur für die Version, zu der sie gegeben wurde:
 * Liegt sie beim Kunden, zählt das; sonst die jüngste Entscheidung zu genau dieser Version.
 */
export function versionState(v: VersionStateInput): VersionStateKey {
  if (v.items.some((i) => i.decision === "PENDING" && i.requestStatus === "OPEN")) return "PRESENTED";
  const decided = v.items.filter((i) => i.decision !== "PENDING").sort((a, b) => (b.decidedAt?.getTime() ?? 0) - (a.decidedAt?.getTime() ?? 0));
  if (decided[0]) return decided[0].decision === "APPROVED" ? "APPROVED" : "CHANGES";
  if (!v.isLatest) return "REPLACED";
  return v.reviewed ? "REVIEWED" : "WORK";
}

// ── Ort eines Kommentars ────────────────────────────────────────────────────

export interface AnchorView {
  /** Bild oder PDF-Seite: Position in Prozent der Breite und Höhe. */
  x?: number;
  y?: number;
  /** PDF: Seitenzahl. */
  page?: number;
  /** Video: Zeitpunkt in Sekunden. */
  time?: number;
  /** Website: Adresse und Ansichtsgröße. */
  url?: string;
  viewport?: string;
  /** Angehängter Screenshot (nur beim Schreiben). */
  screenshotFileId?: string;
}

export const VIEWPORTS = ["Desktop", "Tablet", "Smartphone"] as const;

/** „0:14“ */
export function formatTime(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

/** „1:05“ oder „65“ → Sekunden; null bei unlesbarer Eingabe. */
export function parseTime(input: string): number | null {
  const value = input.trim();
  if (!value) return null;
  const clock = /^(\d{1,3}):([0-5]?\d)$/.exec(value);
  if (clock) return Number(clock[1]) * 60 + Number(clock[2]);
  const plain = /^\d{1,5}([.,]\d)?$/.exec(value);
  return plain ? Number(value.replace(",", ".")) : null;
}

/** Ortsangabe in Worten: „Seite 2 · an markierter Stelle“, „bei 0:14“. */
export function anchorText(anchor: AnchorView | null | undefined): string | null {
  if (!anchor) return null;
  const parts: string[] = [];
  if (anchor.page) parts.push(`Seite ${anchor.page}`);
  if (anchor.time !== undefined) parts.push(`bei ${formatTime(anchor.time)}`);
  if (anchor.x !== undefined && anchor.y !== undefined) parts.push("an markierter Stelle");
  if (anchor.viewport) parts.push(anchor.viewport);
  return parts.join(" · ") || null;
}

export function hasPosition(anchor: AnchorView | null | undefined): anchor is AnchorView & { x: number; y: number } {
  return !!anchor && anchor.x !== undefined && anchor.y !== undefined;
}

// ── Sichtmodell ─────────────────────────────────────────────────────────────

export interface AdTextView {
  headlines: string[];
  descriptions: string[];
  path1: string;
  path2: string;
  finalUrl: string;
}

export function parseAdText(raw: unknown): AdTextView | null {
  if (!raw || typeof raw !== "object") return null;
  const t = raw as Record<string, unknown>;
  const list = (v: unknown) => (Array.isArray(v) ? v.filter((s): s is string => typeof s === "string" && s.trim() !== "") : []);
  const text = (v: unknown) => (typeof v === "string" ? v : "");
  const out: AdTextView = { headlines: list(t.headlines), descriptions: list(t.descriptions), path1: text(t.path1), path2: text(t.path2), finalUrl: text(t.finalUrl) };
  return out.headlines.length || out.descriptions.length ? out : null;
}

/** Was der Betrachter von einer Version zeigt. Alle Adressen führen auf Routen, die den Zugriff prüfen. */
export interface MediaView {
  versionId: string;
  versionNo: number;
  kind: ProofKindKey;
  /** Titel des Ergebnisses (auch Alternativtext). */
  title: string;
  /** Bild- oder Videodatei. */
  src: string | null;
  /** Dieselbe Datei zum Herunterladen. */
  download: string | null;
  fileName: string | null;
  sizeLabel: string | null;
  /** PDF: Seitenbilder unter `base + Seitenzahl`. Null, wenn der Server keine Seitenbilder erzeugen kann. */
  pages: { count: number; base: string } | null;
  /** PDF ohne Seitenbilder: bekannte Seitenzahl (für die Ortsangabe), sonst null. */
  pageCount: number | null;
  url: string | null;
  text: AdTextView | null;
  /** Ansichtsgröße oder Format der Version, z. B. „Desktop“. */
  viewport: string | null;
  /** Hinweis der Agentur zu dieser Version. */
  note: string | null;
}

export interface CommentView {
  id: string;
  /** Kennzeichen im Entwurf: sichtbare Kommentare zählen 1, 2, 3 …, interne A, B, C … */
  mark: string;
  body: string;
  author: string;
  fromClient: boolean;
  /** Vom Betrachter selbst geschrieben. */
  own: boolean;
  /** Zeitpunkt, fertig formatiert. */
  at: string;
  anchor: AnchorView | null;
  screenshot: { href: string; name: string } | null;
  internal: boolean;
  resolved: boolean;
  /** Aus dem Kommentar entstandene Aufgabe. */
  task: { href: string; done: boolean } | null;
  /** Nummer der Korrekturrunde, zu der der Kommentar zählt. */
  round: number | null;
}

/** Vergibt die Kennzeichen in der Reihenfolge der Kommentare. */
export function markComments<T extends { internal: boolean }>(comments: T[]): (T & { mark: string })[] {
  let visible = 0;
  let internal = 0;
  return comments.map((c) => ({ ...c, mark: c.internal ? letter(internal++) : String(++visible) }));
}

function letter(index: number): string {
  let out = "";
  let n = index;
  do {
    out = String.fromCharCode(65 + (n % 26)) + out;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return out;
}
