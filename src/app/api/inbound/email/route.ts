import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { z } from "zod";
import { ActionError } from "@/lib/errors";
import { receiveInboundEmail } from "@/server/inbound";
import { recordInboundCall } from "@/server/integrations";

// Eingehende E-Mails per Webhook: POST /api/inbound/email, Kopf „x-inbound-secret“ oder
// „Authorization: Bearer …“ (INBOUND_EMAIL_SECRET). Dieselbe Message-ID legt nichts doppelt an.

export const dynamic = "force-dynamic";

const MAX_BYTES = 512 * 1024;

const schema = z.object({
  messageId: z.string().trim().min(1).max(500),
  from: z.string().trim().min(3).max(320),
  fromName: z.string().max(200).nullish(),
  to: z.string().max(320).nullish(),
  subject: z.string().max(1000).nullish(),
  text: z.string().max(MAX_BYTES).nullish(),
  html: z.string().max(MAX_BYTES).nullish(),
  receivedAt: z.string().max(40).nullish(),
});

function matches(given: string | null, expected: string): boolean {
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function POST(request: Request) {
  const secret = process.env.INBOUND_EMAIL_SECRET ?? "";
  if (secret.length < 8) return NextResponse.json({ ok: false, error: "Eingehende E-Mails sind nicht eingerichtet: INBOUND_EMAIL_SECRET fehlt oder ist kürzer als 8 Zeichen." }, { status: 503 });
  const bearer = request.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1] ?? null;
  if (!matches(request.headers.get("x-inbound-secret") ?? bearer, secret)) {
    await recordInboundCall(false, "Eine Zustellung wurde abgelehnt: falsches oder fehlendes Geheimnis.").catch(() => undefined);
    return NextResponse.json({ ok: false, error: "Nicht berechtigt." }, { status: 401 });
  }
  const raw = await request.text();
  if (raw.length > MAX_BYTES) return NextResponse.json({ ok: false, error: "Die Nachricht ist zu groß (höchstens 512 KB Text)." }, { status: 413 });
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return NextResponse.json({ ok: false, error: "Erwartet wird JSON mit messageId, from, subject und text." }, { status: 400 });
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) return NextResponse.json({ ok: false, error: "Die Angaben sind unvollständig: messageId und from sind Pflicht.", felder: parsed.error.issues.map((i) => i.path.join(".")) }, { status: 400 });
  const received = parsed.data.receivedAt ? new Date(parsed.data.receivedAt) : null;
  try {
    const { email, duplicate } = await receiveInboundEmail({ ...parsed.data, receivedAt: received && !Number.isNaN(received.getTime()) ? received : null });
    await recordInboundCall(true).catch(() => undefined);
    return NextResponse.json({ ok: true, id: email.id, doppelt: duplicate, zustand: email.status }, { status: duplicate ? 200 : 201 });
  } catch (error) {
    if (error instanceof ActionError) return NextResponse.json({ ok: false, error: error.message }, { status: 400 });
    console.error("[Eingehende E-Mail] Annahme fehlgeschlagen:", error instanceof Error ? error.message : error);
    await recordInboundCall(false, "Eine Zustellung konnte nicht gespeichert werden.").catch(() => undefined);
    return NextResponse.json({ ok: false, error: "Die Nachricht konnte nicht angenommen werden." }, { status: 500 });
  }
}
