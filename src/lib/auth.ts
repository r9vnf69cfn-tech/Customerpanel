import "server-only";
import { betterAuth } from "better-auth";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { nextCookies } from "better-auth/next-js";
import { twoFactor } from "better-auth/plugins";
import { db } from "@/lib/db";

const secret = process.env.APP_SECRET;
if (!secret && process.env.NODE_ENV === "production" && process.env.NEXT_PHASE !== "phase-production-build") {
  throw new Error("APP_SECRET ist nicht gesetzt.");
}

export const auth = betterAuth({
  appName: "Shield Digital",
  baseURL: process.env.APP_URL ?? "http://localhost:3000",
  secret: secret ?? "nur-fuer-den-build-nicht-produktiv-verwenden-000000",
  database: prismaAdapter(db, { provider: "postgresql" }),
  emailAndPassword: {
    enabled: true,
    // Konten entstehen ausschließlich über Einladungen oder die Benutzerverwaltung.
    disableSignUp: true,
    minPasswordLength: 10,
    maxPasswordLength: 128,
    autoSignIn: false,
  },
  session: {
    expiresIn: 60 * 60 * 24 * 7,
    updateAge: 60 * 60 * 12,
    cookieCache: { enabled: false },
  },
  rateLimit: {
    enabled: process.env.NODE_ENV === "production",
    window: 60,
    max: 30,
  },
  advanced: {
    cookiePrefix: "shield",
    useSecureCookies: (process.env.APP_URL ?? "").startsWith("https://"),
    database: { generateId: false },
  },
  trustedOrigins: [process.env.APP_URL ?? "http://localhost:3000"],
  plugins: [twoFactor({ issuer: "Shield Digital" }), nextCookies()],
});
