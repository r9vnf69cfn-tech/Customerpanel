// Creative-Pipeline für Meta Ads: Stationen eines Anzeigenmotivs, Formate und was daraus folgt.
// Reine Regeln ohne Datenbank – Oberfläche, Fachfunktionen und Tests verwenden dieselben.

/** Stationen in der Reihenfolge, in der ein Motiv sie durchläuft. */
export const PIPELINE = ["IDEA", "SCRIPT", "RAW", "PRODUCTION", "EDIT", "INTERNAL_REVIEW", "CLIENT_APPROVAL", "APPROVED", "LIVE", "EVALUATION", "ARCHIVED"] as const;
export type PipelineStage = (typeof PIPELINE)[number];

/** Arbeit vor der ersten Fassung: Hier lässt sich ein Motiv frei vor- und zurückstellen. */
export const EARLY_STAGES: readonly PipelineStage[] = ["IDEA", "SCRIPT", "RAW", "PRODUCTION", "EDIT"];
/** Einsatzbereit: vom Kunden freigegeben, noch nicht ausgewertet oder abgelegt. */
export const READY_STAGES: readonly PipelineStage[] = ["APPROVED", "LIVE"];

const STAGE_SET = new Set<string>(PIPELINE);

/** Gespeicherte Station als Station der Pipeline. Ältere Schreibweisen werden zugeordnet. */
export function pipelineStage(creative: { stage: string; archivedAt?: Date | null }): PipelineStage {
  if (creative.archivedAt) return "ARCHIVED";
  if (creative.stage === "BRIEFING") return "SCRIPT";
  return STAGE_SET.has(creative.stage) && creative.stage !== "ARCHIVED" ? (creative.stage as PipelineStage) : "IDEA";
}

export function stageIndex(stage: PipelineStage): number {
  return PIPELINE.indexOf(stage);
}

// ── Formate ─────────────────────────────────────────────────────────────────

export const FORMATS = [
  { key: "FEED", label: "Feed", ratio: "1:1", value: "Feed 1:1" },
  { key: "STORY", label: "Story", ratio: "9:16", value: "Story 9:16" },
  { key: "REEL", label: "Reel", ratio: "9:16", value: "Reels 9:16" },
] as const;
export type FormatKey = (typeof FORMATS)[number]["key"];
export const FORMAT_KEYS: readonly FormatKey[] = FORMATS.map((f) => f.key);

export function formatOf(key: FormatKey) {
  return FORMATS.find((f) => f.key === key)!;
}

/** Ordnet eine freie Angabe („Feed 1:1“, „Reels 9:16“, „story“) einem Format zu. */
export function formatKeyOf(text: string | null | undefined): FormatKey | null {
  const value = (text ?? "").trim().toLowerCase();
  if (!value) return null;
  if (value.startsWith("feed")) return "FEED";
  if (value.startsWith("stor")) return "STORY";
  if (value.startsWith("reel")) return "REEL";
  return null;
}

export function plannedFormats(formats: string[]): FormatKey[] {
  const keys = new Set(formats.map(formatKeyOf).filter((k): k is FormatKey => !!k));
  return FORMAT_KEYS.filter((k) => keys.has(k));
}

/** Stand eines Formats: was liegt vor, was fehlt, worauf wird gewartet. */
export type SlotState = "UNPLANNED" | "MISSING" | "INTERNAL" | "AT_CLIENT" | "CHANGES" | "APPROVED";

export const SLOT_LABEL: Record<SlotState, { label: string; tone: "neutral" | "info" | "ok" | "warn" | "bad" | "open" }> = {
  UNPLANNED: { label: "nicht geplant", tone: "neutral" },
  MISSING: { label: "fehlt", tone: "bad" },
  INTERNAL: { label: "intern", tone: "open" },
  AT_CLIENT: { label: "beim Kunden", tone: "warn" },
  CHANGES: { label: "Änderung verlangt", tone: "bad" },
  APPROVED: { label: "freigegeben", tone: "ok" },
};

export interface SlotProof<V> {
  id: string;
  placement: string | null;
  status: string;
  /** Neueste Fassung zuerst oder zuletzt – verwendet wird die mit der höchsten Nummer. */
  versions: V[];
}

export interface FormatSlot<P> {
  key: FormatKey;
  planned: boolean;
  state: SlotState;
  proof: P | null;
}

/**
 * Feed, Story und Reel eines Motivs nebeneinander: Für jedes Format der zugehörige Entwurf mit
 * seinem Stand. Ein geplantes Format ohne Fassung „fehlt“; ein Entwurf ohne Fassung ebenso.
 */
export function formatSlots<V, P extends SlotProof<V>>(formats: string[], proofs: P[]): FormatSlot<P>[] {
  const planned = new Set(plannedFormats(formats));
  return FORMAT_KEYS.map((key) => {
    const proof = proofs.find((p) => formatKeyOf(p.placement) === key) ?? null;
    const hasVersion = !!proof && proof.versions.length > 0;
    let state: SlotState;
    if (!hasVersion) state = planned.has(key) || proof ? "MISSING" : "UNPLANNED";
    else if (proof!.status === "APPROVED") state = "APPROVED";
    else if (proof!.status === "IN_REVIEW") state = "AT_CLIENT";
    else if (proof!.status === "CHANGES_REQUESTED") state = "CHANGES";
    else state = "INTERNAL";
    return { key, planned: planned.has(key) || !!proof, state, proof };
  });
}

/**
 * Station, wie sie aus den Tatsachen folgt. Die Entscheidung des Kunden fällt je Format – ein
 * Motiv mit Feed und Story kann zugleich eine Freigabe und einen Änderungswunsch haben. Deshalb
 * zählt für alles zwischen Schnitt und Einsatz der Stand der Fassungen, nicht der zuletzt
 * gespeicherte Wert: liegt etwas beim Kunden, wartet das Motiv dort; ist etwas zurückgegeben,
 * ist es in Überarbeitung; ist etwas freigegeben, ist es einsatzbereit.
 */
export function effectiveStage(creative: { stage: string; archivedAt?: Date | null }, slots: { state: SlotState }[]): PipelineStage {
  const stored = pipelineStage(creative);
  if (stored === "ARCHIVED" || stored === "LIVE" || stored === "EVALUATION") return stored;
  const has = (state: SlotState) => slots.some((s) => s.state === state);
  if (has("AT_CLIENT")) return "CLIENT_APPROVAL";
  if (has("CHANGES")) return "EDIT";
  if (has("APPROVED")) return "APPROVED";
  // Eine Fassung liegt intern vor: Sie wird geprüft – es sei denn, das Motiv wurde bewusst zurück in den Schnitt gestellt.
  if (has("INTERNAL")) return stored === "PRODUCTION" || stored === "EDIT" ? stored : "INTERNAL_REVIEW";
  // Ohne Fassung gibt es nichts zu prüfen oder freizugeben.
  return stored === "INTERNAL_REVIEW" || stored === "CLIENT_APPROVAL" || stored === "APPROVED" ? "PRODUCTION" : stored;
}

/** Kurzfassung für Listen: welche Formate fehlen, welche Freigaben stehen aus. */
export function slotSummary(slots: { key: FormatKey; state: SlotState }[]): { missing: FormatKey[]; pending: FormatKey[]; changes: FormatKey[]; approved: FormatKey[]; internal: FormatKey[] } {
  const pick = (state: SlotState) => slots.filter((s) => s.state === state).map((s) => s.key);
  return { missing: pick("MISSING"), pending: pick("AT_CLIENT"), changes: pick("CHANGES"), approved: pick("APPROVED"), internal: pick("INTERNAL") };
}

// ── Schritte ────────────────────────────────────────────────────────────────

export interface MoveContext {
  /** Es gibt mindestens eine Fassung (Datei) zu diesem Motiv. */
  hasVersion: boolean;
  /** Eine Fassung liegt dem Kunden gerade zur Entscheidung vor. */
  atClient: boolean;
  /** Mindestens ein Format ist vom Kunden freigegeben. */
  hasApproved: boolean;
  /** Nutzungsrechte sind abgelaufen (Stichtag heute). */
  rightsExpired: boolean;
  /** Die Auswertung ist festgehalten. */
  hasEvaluation: boolean;
}

/**
 * Darf ein Motiv von Hand an diese Station? Liefert `null`, wenn ja – sonst den Grund in einem
 * Satz. Die Kundenfreigabe entsteht nie von Hand, sondern durch das Vorlegen im Freigabecenter;
 * dessen Entscheidung stellt das Motiv auf „einsatzbereit“ oder „Überarbeitung“.
 */
export function moveBlocker(from: PipelineStage, to: PipelineStage, ctx: MoveContext): string | null {
  if (from === to) return null;
  if (from === "ARCHIVED") return "Das Motiv ist archiviert. Holen Sie es zuerst zurück.";
  if (ctx.atClient && to !== "CLIENT_APPROVAL") return "Das Motiv liegt dem Kunden zur Freigabe vor. Ziehen Sie die Freigabe zurück, bevor Sie es weiterführen.";
  if (to === "CLIENT_APPROVAL") return "Zum Kunden geht ein Motiv über „Zur Freigabe vorlegen“ – erst damit kann er entscheiden.";
  if (to === "INTERNAL_REVIEW" && !ctx.hasVersion) return "Für die interne Prüfung fehlt eine Fassung. Laden Sie zuerst eine Datei hoch.";
  if ((to === "IDEA" || to === "SCRIPT" || to === "RAW") && ctx.hasVersion) return "Zu diesem Motiv gibt es bereits eine Fassung. Zurück geht es in den Schnitt, nicht an den Anfang.";
  if (EARLY_STAGES.includes(to) || to === "INTERNAL_REVIEW") {
    if (from === "APPROVED" || from === "LIVE" || from === "EVALUATION") return "Das Motiv ist freigegeben. Für eine Überarbeitung laden Sie eine neue Fassung hoch – sie braucht eine eigene Freigabe.";
  }
  if (to === "APPROVED" && !ctx.hasApproved) return "Einsatzbereit ist ein Motiv erst, wenn der Kunde mindestens ein Format freigegeben hat.";
  if (to === "LIVE") {
    if (!ctx.hasApproved) return "Im Einsatz kann nur sein, was der Kunde freigegeben hat.";
    if (ctx.rightsExpired) return "Die Nutzungsrechte sind abgelaufen. Verlängern Sie die Rechte, bevor das Motiv wieder läuft.";
  }
  if (to === "EVALUATION" && from !== "LIVE" && from !== "APPROVED") return "Ausgewertet wird, was im Einsatz war.";
  if (to === "ARCHIVED") {
    if (from === "LIVE") return "Das Motiv ist im Einsatz. Nehmen Sie es zuerst aus dem Einsatz oder werten Sie es aus.";
    if (from === "EVALUATION" && !ctx.hasEvaluation) return "Bitte halten Sie vor dem Archivieren fest, was das Motiv gezeigt hat.";
  }
  return null;
}

/** Der naheliegende nächste Schritt von Hand – oder `null`, wenn er nicht von Hand geschieht. */
export function nextStage(from: PipelineStage): PipelineStage | null {
  switch (from) {
    case "IDEA":
      return "SCRIPT";
    case "SCRIPT":
      return "RAW";
    case "RAW":
      return "PRODUCTION";
    case "PRODUCTION":
    case "EDIT":
      return "INTERNAL_REVIEW";
    case "APPROVED":
      return "LIVE";
    case "LIVE":
      return "EVALUATION";
    case "EVALUATION":
      return "ARCHIVED";
    default:
      return null;
  }
}

/** Stationen, an die sich ein Motiv von Hand stellen lässt (Voraussetzungen prüft `moveBlocker`). */
export function manualTargets(from: PipelineStage): PipelineStage[] {
  switch (from) {
    case "ARCHIVED":
    case "CLIENT_APPROVAL":
      return [];
    case "APPROVED":
      return ["LIVE"];
    case "LIVE":
      return ["EVALUATION", "APPROVED"];
    case "EVALUATION":
      return ["LIVE"];
    default:
      return (["IDEA", "SCRIPT", "RAW", "PRODUCTION", "INTERNAL_REVIEW"] as PipelineStage[]).filter((t) => t !== from);
  }
}

// ── Nutzungsrechte und Bestand ──────────────────────────────────────────────

/** Ende der Nutzungserlaubnis: das frühere aus Motiv und Vertrag. `null` = unbefristet oder nicht hinterlegt. */
export function rightsEnd(creative: { usageRightsUntil: Date | null; creatorContract?: { usageEnd: Date | null } | null }): Date | null {
  const dates = [creative.usageRightsUntil, creative.creatorContract?.usageEnd ?? null].filter((d): d is Date => !!d);
  if (dates.length === 0) return null;
  return dates.reduce((a, b) => (a.getTime() <= b.getTime() ? a : b));
}

export function rightsExpired(end: Date | null, today: Date): boolean {
  return !!end && end.getTime() < today.getTime();
}

export const DEFAULT_MIN_READY = 3;
export const DEFAULT_RIGHTS_WARN_DAYS = 30;

export interface CreativePlan {
  /** So viele einsatzbereite Motive sollen mindestens vorliegen. */
  minReady: number;
  /** So viele Tage vor Ablauf einer Nutzungserlaubnis erscheint der Hinweis. */
  rightsWarnDays: number;
}

export function parseCreativePlan(raw: unknown): CreativePlan {
  const plan = raw && typeof raw === "object" ? ((raw as { creativePlan?: unknown }).creativePlan as Partial<CreativePlan> | undefined) : undefined;
  const int = (value: unknown, fallback: number, max: number) => (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= max ? value : fallback);
  return { minReady: int(plan?.minReady, DEFAULT_MIN_READY, 50), rightsWarnDays: int(plan?.rightsWarnDays, DEFAULT_RIGHTS_WARN_DAYS, 365) };
}

// ── Creator und Tests ───────────────────────────────────────────────────────

export const CREATOR_STATUSES = ["ANGEFRAGT", "BEAUFTRAGT", "GELIEFERT", "ABGESCHLOSSEN", "ABGESAGT"] as const;
export type CreatorStatus = (typeof CREATOR_STATUSES)[number];
export const CREATOR_STATUS: Record<CreatorStatus, { label: string; tone: "neutral" | "info" | "ok" | "warn" | "bad" | "open" }> = {
  ANGEFRAGT: { label: "Angefragt", tone: "open" },
  BEAUFTRAGT: { label: "Beauftragt", tone: "info" },
  GELIEFERT: { label: "Geliefert", tone: "ok" },
  ABGESCHLOSSEN: { label: "Abgeschlossen", tone: "neutral" },
  ABGESAGT: { label: "Abgesagt", tone: "neutral" },
};
export const CREATOR_KINDS = ["Creator", "Fotografie", "Videoproduktion", "Schnitt", "Sprecherin oder Sprecher", "Modell", "Sonstige Produktion"] as const;

export const TEST_STATUSES = ["PLANNED", "RUNNING", "DECIDED", "CANCELLED"] as const;
export type TestStatus = (typeof TEST_STATUSES)[number];
export const TEST_STATUS: Record<TestStatus, { label: string; tone: "neutral" | "info" | "ok" | "warn" | "bad" | "open" }> = {
  PLANNED: { label: "Geplant", tone: "open" },
  RUNNING: { label: "Läuft", tone: "info" },
  DECIDED: { label: "Entschieden", tone: "ok" },
  CANCELLED: { label: "Abgesagt", tone: "neutral" },
};

/** Überschneiden sich zwei Zeiträume (jeweils einschließlich)? Offene Enden gelten als unbegrenzt. */
export function periodsOverlap(a: { from: Date | null; to: Date | null }, b: { from: Date | null; to: Date | null }): boolean {
  const startA = a.from?.getTime() ?? -Infinity;
  const endA = a.to?.getTime() ?? Infinity;
  const startB = b.from?.getTime() ?? -Infinity;
  const endB = b.to?.getTime() ?? Infinity;
  return startA <= endB && startB <= endA;
}

// ── Varianten ───────────────────────────────────────────────────────────────

/** Merkmale, nach denen Varianten geordnet und gefiltert werden. */
export const VARIANT_DIMENSIONS = [
  { key: "hook", label: "Hook", param: "hook" },
  { key: "message", label: "Botschaft", param: "botschaft" },
  { key: "format", label: "Format", param: "format" },
  { key: "offer", label: "Angebot", param: "angebot" },
  { key: "cta", label: "Handlungsaufforderung", param: "cta" },
  { key: "audience", label: "Zielgruppe", param: "zielgruppe" },
] as const;
export type VariantDimension = (typeof VARIANT_DIMENSIONS)[number]["key"];

/** Werte eines Motivs in einem Merkmal. Formate können mehrere sein; alles andere ist ein Text. */
export function variantValues(creative: { hook: string; message: string; offer: string; cta: string; audience: string; formats: string[] }, dimension: VariantDimension): string[] {
  if (dimension === "format") return plannedFormats(creative.formats).map((k) => formatOf(k).label);
  const value = creative[dimension].trim();
  return value ? [value] : [];
}
