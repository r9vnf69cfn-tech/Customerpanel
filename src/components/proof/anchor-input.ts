import { ActionError } from "@/lib/errors";
import { zOptionalId, zOptionalInt, zOptionalText, zUrlOptional } from "@/lib/validation";
import { VIEWPORTS, parseTime, type AnchorView } from "./state";

// Ortsangabe eines Kommentars, wie sie das Formular des Betrachters sendet. Agenturoberfläche und
// Kundenportal lesen sie mit denselben Feldern und derselben Prüfung.

export const anchorFields = {
  /** Markierte Stelle und PDF-Seite, vom Prüftisch als JSON gesetzt. */
  anchor: zOptionalText(400),
  /** PDF ohne Seitenbilder: von Hand genannte Seite. */
  page: zOptionalInt(1, 400),
  /** Video: Zeitpunkt als „0:14“. */
  time: zOptionalText(12),
  viewport: zOptionalText(40),
  url: zUrlOptional,
  screenshotFileId: zOptionalId,
};

type AnchorForm = { anchor: string; page: number | null; time: string; viewport: string; url: string | null; screenshotFileId?: string };

/** Setzt die Ortsangabe aus den Formularfeldern zusammen; null, wenn der Kommentar für den ganzen Entwurf gilt. */
export function anchorFromForm(data: AnchorForm): AnchorView | null {
  const out: AnchorView = {};
  if (data.anchor) {
    let raw: unknown;
    try {
      raw = JSON.parse(data.anchor);
    } catch {
      throw new ActionError("Die markierte Stelle konnte nicht gelesen werden. Bitte markieren Sie sie erneut.");
    }
    if (raw && typeof raw === "object") {
      const a = raw as Record<string, unknown>;
      const percent = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100;
      if (percent(a.x) && percent(a.y)) {
        out.x = a.x;
        out.y = a.y;
      }
      if (typeof a.page === "number" && Number.isInteger(a.page) && a.page >= 1 && a.page <= 400) out.page = a.page;
    }
  }
  if (data.page) out.page = data.page;
  if (data.time) {
    const seconds = parseTime(data.time);
    if (seconds === null) throw new ActionError("Bitte prüfen Sie den Zeitpunkt.", { time: "Bitte als Minuten:Sekunden angeben, zum Beispiel 0:14." });
    out.time = seconds;
  }
  if (data.viewport && (VIEWPORTS as readonly string[]).includes(data.viewport)) out.viewport = data.viewport;
  if (data.url) out.url = data.url;
  if (data.screenshotFileId) out.screenshotFileId = data.screenshotFileId;
  return Object.keys(out).length ? out : null;
}
