import "server-only";

// Optionaler KI-Anbieter. Ohne Schlüssel (`ANTHROPIC_API_KEY`) gibt es keinen Anbieter und keinen
// Aufruf – der Assistent arbeitet dann vollständig regelbasiert. Der Schlüssel bleibt auf dem
// Server; er erscheint weder in Antworten noch in Protokollen.
//
// Der Aufruf geht direkt an die Messages-Schnittstelle: Das offizielle SDK (`@anthropic-ai/sdk`)
// ist in diesem Projekt nicht installiert. Kommt es als Abhängigkeit dazu, wird nur `complete`
// in dieser Datei ersetzt.

export interface AssistantRequest {
  system: string;
  prompt: string;
}

export interface AssistantProvider {
  /** Anzeigename, z. B. für den Hinweis „KI-Text von …“. */
  label: string;
  complete(request: AssistantRequest): Promise<string>;
}

export class ProviderError extends Error {}

const MODEL = "claude-opus-5-5";
const ENDPOINT = "https://api.anthropic.com/v1/messages";

interface MessagesResponse {
  stop_reason?: string | null;
  content?: { type: string; text?: string }[];
}

function anthropicProvider(apiKey: string): AssistantProvider {
  return {
    label: "Claude (Anthropic)",
    async complete({ system, prompt }) {
      let response: Response;
      try {
        response = await fetch(ENDPOINT, {
          method: "POST",
          headers: { "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01", "anthropic-beta": "server-side-fallback-2026-07-01" },
          // Kurze Zusammenfassung: geringe Denktiefe genügt. Lehnt das Modell ab, übernimmt serverseitig das Ausweichmodell.
          body: JSON.stringify({ model: MODEL, max_tokens: 16000, output_config: { effort: "low" }, fallbacks: "default", system, messages: [{ role: "user", content: prompt }] }),
          signal: AbortSignal.timeout(120_000),
        });
      } catch {
        throw new ProviderError("Der KI-Anbieter ist nicht erreichbar.");
      }
      if (response.status === 401 || response.status === 403) throw new ProviderError("Der KI-Anbieter lehnt den hinterlegten Schlüssel ab.");
      if (response.status === 429) throw new ProviderError("Der KI-Anbieter nimmt gerade keine weiteren Anfragen an. Bitte später erneut versuchen.");
      if (!response.ok) throw new ProviderError(`Der KI-Anbieter meldet einen Fehler (HTTP ${response.status}).`);
      const data = (await response.json()) as MessagesResponse;
      if (data.stop_reason === "refusal") throw new ProviderError("Der KI-Anbieter hat die Zusammenfassung abgelehnt.");
      const text = (data.content ?? []).filter((block) => block.type === "text" && block.text).map((block) => block.text).join("\n").trim();
      if (!text) throw new ProviderError("Der KI-Anbieter hat keinen Text geliefert.");
      return text;
    },
  };
}

let override: AssistantProvider | null | undefined;

/** Nur für Tests: ersetzt den Anbieter (oder schaltet ihn mit `null` ab). `undefined` stellt die Umgebung wieder her. */
export function setAssistantProvider(provider: AssistantProvider | null | undefined): void {
  override = provider;
}

/** Der eingerichtete Anbieter – `null`, wenn kein Schlüssel hinterlegt ist. */
export function assistantProvider(): AssistantProvider | null {
  if (override !== undefined) return override;
  const key = (process.env.ANTHROPIC_API_KEY ?? "").trim();
  return key ? anthropicProvider(key) : null;
}

export function assistantConfigured(): boolean {
  return assistantProvider() !== null;
}
