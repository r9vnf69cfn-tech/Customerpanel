import "server-only";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

// Verschlüsselung für Integrationsgeheimnisse (SMTP-Passwort, OAuth-Token).
// AES-256-GCM, Schlüssel abgeleitet aus APP_SECRET. Geheimnisse verlassen den Server nie.

function key(): Buffer {
  const secret = process.env.APP_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error("APP_SECRET fehlt oder ist kürzer als 32 Zeichen. Geheimnisse können nicht verschlüsselt werden.");
  }
  return createHash("sha256").update(`shield-secrets:${secret}`).digest();
}

export function encryptSecrets(values: Record<string, string>): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(values), "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), data.toString("base64")].join(":");
}

export function decryptSecrets(payload: string | null | undefined): Record<string, string> {
  if (!payload) return {};
  const [version, iv, tag, data] = payload.split(":");
  if (version !== "v1" || !iv || !tag || !data) return {};
  try {
    const decipher = createDecipheriv("aes-256-gcm", key(), Buffer.from(iv, "base64"));
    decipher.setAuthTag(Buffer.from(tag, "base64"));
    const plain = Buffer.concat([decipher.update(Buffer.from(data, "base64")), decipher.final()]);
    return JSON.parse(plain.toString("utf8")) as Record<string, string>;
  } catch {
    return {};
  }
}

/** Hash für Einladungs- und Download-Token; gespeichert wird nur der Hash. */
export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function newToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}
