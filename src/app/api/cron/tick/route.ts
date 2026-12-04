import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { runTick } from "@/server/jobs";

// Zeitgeber von außen: POST /api/cron/tick mit dem Kopf „x-cron-secret“ (CRON_SECRET).
// Die Antwort nennt nur, welche Aufträge gelaufen sind – nie Geheimnisse oder Kundendaten.

export const dynamic = "force-dynamic";
export const maxDuration = 300;

function matches(given: string | null, expected: string): boolean {
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function POST(request: Request) {
  const secret = process.env.CRON_SECRET ?? "";
  if (secret.length < 8) return NextResponse.json({ ok: false, error: "Der Zeitgeber ist nicht eingerichtet: CRON_SECRET fehlt oder ist kürzer als 8 Zeichen." }, { status: 503 });
  if (!matches(request.headers.get("x-cron-secret"), secret)) return NextResponse.json({ ok: false, error: "Nicht berechtigt." }, { status: 401 });
  try {
    const result = await runTick();
    if (!result.ran) return NextResponse.json({ ok: true, ran: false, hinweis: "Ein anderer Lauf ist gerade aktiv." }, { status: 202 });
    return NextResponse.json({ ok: result.ok, ran: true, dauerMs: Date.parse(result.finishedAt) - Date.parse(result.startedAt), schritte: result.steps.map((s) => ({ auftrag: s.label, ok: s.ok, ergebnis: s.ok ? s.detail : "Fehlgeschlagen – Einzelheiten unter Einstellungen → Integrationen." })) }, { status: result.ok ? 200 : 500 });
  } catch {
    return NextResponse.json({ ok: false, error: "Der Lauf ist fehlgeschlagen." }, { status: 500 });
  }
}
