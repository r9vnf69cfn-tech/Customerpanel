import { z } from "zod";
import { parseDay } from "@/lib/dates";
import { parseHours, parseMoney, parsePercent, parseQuantity } from "@/lib/money";

// Bausteine für die Eingabeprüfung. Formularwerte kommen als Zeichenketten in deutscher
// Schreibweise an ("1.234,56", "04.12.2026") und werden hier in Festkommawerte gewandelt.

const MAX_CENTS = 1_000_000_000; // 10 Mio. € je Wert

const emptyToUndefined = (v: unknown) => (typeof v === "string" && v.trim() === "" ? undefined : v === null ? undefined : v);

export const zId = z.string().trim().min(1, "Auswahl fehlt.").max(64);
export const zOptionalId = z.preprocess(emptyToUndefined, z.string().max(64).optional());

export const zText = (max = 200, message = "Bitte ausfüllen.") => z.string({ error: message }).trim().min(1, message).max(max, `Höchstens ${max} Zeichen.`);
export const zOptionalText = (max = 5000) =>
  z.preprocess((v) => (v === null || v === undefined ? "" : v), z.string().trim().max(max, `Höchstens ${max} Zeichen.`));
export const zNullableText = (max = 5000) =>
  z.preprocess(emptyToUndefined, z.string().trim().max(max, `Höchstens ${max} Zeichen.`).optional()).transform((v) => v ?? null);

export const zEmail = z.string().trim().toLowerCase().pipe(z.email("Bitte eine gültige E-Mail-Adresse angeben."));
export const zOptionalEmail = z
  .preprocess(emptyToUndefined, z.string().trim().toLowerCase().pipe(z.email("Bitte eine gültige E-Mail-Adresse angeben.")).optional())
  .transform((v) => v ?? null);

export const zBool = z.preprocess((v) => v === "on" || v === "true" || v === true || v === "1", z.boolean());

const moneyBase = (allowNegative: boolean) =>
  z.string({ error: "Bitte einen Betrag angeben." }).transform((value, ctx) => {
    const cents = parseMoney(value);
    if (cents === null) {
      ctx.addIssue({ code: "custom", message: "Bitte einen Betrag angeben, zum Beispiel 1.250,00." });
      return z.NEVER;
    }
    if (!allowNegative && cents < 0) {
      ctx.addIssue({ code: "custom", message: "Der Betrag darf nicht negativ sein." });
      return z.NEVER;
    }
    if (Math.abs(cents) > MAX_CENTS) {
      ctx.addIssue({ code: "custom", message: "Der Betrag ist zu groß." });
      return z.NEVER;
    }
    return cents;
  });

/** Pflichtbetrag in Cent (≥ 0). */
export const zMoney = moneyBase(false);
/** Betrag in Cent, auch negativ. */
export const zSignedMoney = moneyBase(true);
/** Optionaler Betrag; leer wird zu null. */
export const zOptionalMoney = z.preprocess(emptyToUndefined, moneyBase(false).optional()).transform((v) => v ?? null);

export const zQuantity = z.string({ error: "Bitte eine Menge angeben." }).transform((value, ctx) => {
  const milli = parseQuantity(value);
  if (milli === null || milli <= 0) {
    ctx.addIssue({ code: "custom", message: "Bitte eine Menge größer als 0 angeben." });
    return z.NEVER;
  }
  if (milli > 100_000_000) {
    ctx.addIssue({ code: "custom", message: "Die Menge ist zu groß." });
    return z.NEVER;
  }
  return milli;
});

/** Prozentsatz in Basispunkten zwischen 0 und max. */
export const zPercent = (maxBp = 10000) =>
  z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? "0" : v),
    z.string().transform((value, ctx) => {
      const bp = parsePercent(value);
      if (bp === null || bp < 0 || bp > maxBp) {
        ctx.addIssue({ code: "custom", message: `Bitte einen Prozentsatz zwischen 0 und ${maxBp / 100} angeben.` });
        return z.NEVER;
      }
      return bp;
    }),
  );

/** Stundenangabe ("1,5" oder "1:30") in Minuten. */
export const zHours = z.string({ error: "Bitte eine Dauer angeben." }).transform((value, ctx) => {
  const minutes = parseHours(value);
  if (minutes === null || minutes < 0 || minutes > 100000 * 60) {
    ctx.addIssue({ code: "custom", message: "Bitte eine Dauer angeben, zum Beispiel 1,5 oder 1:30." });
    return z.NEVER;
  }
  return minutes;
});
export const zOptionalHours = z.preprocess(emptyToUndefined, zHours.optional()).transform((v) => v ?? null);

export const zDay = z.string({ error: "Bitte ein Datum angeben." }).transform((value, ctx) => {
  const date = parseDay(value);
  if (!date || date.getUTCFullYear() < 2000 || date.getUTCFullYear() > 2100) {
    ctx.addIssue({ code: "custom", message: "Bitte ein gültiges Datum angeben." });
    return z.NEVER;
  }
  return date;
});
export const zOptionalDay = z.preprocess(emptyToUndefined, zDay.optional()).transform((v) => v ?? null);

export const zInt = (min = 0, max = 1_000_000) =>
  z.preprocess(
    (v) => (typeof v === "string" ? v.trim() : v),
    z.coerce.number({ error: "Bitte eine ganze Zahl angeben." }).int("Bitte eine ganze Zahl angeben.").min(min, `Mindestens ${min}.`).max(max, `Höchstens ${max}.`),
  );
export const zOptionalInt = (min = 0, max = 1_000_000) => z.preprocess(emptyToUndefined, zInt(min, max).optional()).transform((v) => v ?? null);

export const zVersion = z.preprocess(emptyToUndefined, z.coerce.number().int().optional());

export const zStringList = z.preprocess(
  (v) => (Array.isArray(v) ? v : typeof v === "string" && v !== "" ? [v] : []),
  z.array(z.string().max(200)).max(500),
);

/** Zeilenweise Liste aus einem Textfeld. */
export const zLines = (maxItems = 100) =>
  z
    .preprocess((v) => (typeof v === "string" ? v : ""), z.string().max(20000))
    .transform((v) => v.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).slice(0, maxItems));

export const zUrlOptional = z
  .preprocess(emptyToUndefined, z.string().trim().max(500).optional())
  .transform((v, ctx) => {
    if (!v) return null;
    const candidate = /^https?:\/\//i.test(v) ? v : `https://${v}`;
    try {
      const url = new URL(candidate);
      if (!["http:", "https:"].includes(url.protocol)) throw new Error("protocol");
      return url.toString();
    } catch {
      ctx.addIssue({ code: "custom", message: "Bitte eine gültige Adresse angeben, zum Beispiel https://beispiel.de." });
      return z.NEVER;
    }
  });
