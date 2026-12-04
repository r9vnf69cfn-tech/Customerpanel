import "server-only";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/generated/prisma/client";

const globalForPrisma = globalThis as unknown as { __shieldPrisma?: PrismaClient };

function createClient(): PrismaClient {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL ist nicht gesetzt. Bitte .env anhand von .env.example anlegen.");
  }
  const adapter = new PrismaPg({ connectionString });
  return new PrismaClient({ adapter });
}

export const db: PrismaClient = globalForPrisma.__shieldPrisma ?? createClient();

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.__shieldPrisma = db;
}

/** Transaktions-Client, wie ihn `db.$transaction(async (tx) => …)` übergibt. */
export type Tx = Parameters<Parameters<PrismaClient["$transaction"]>[0]>[0];
/** Entweder der globale Client oder ein Transaktions-Client. */
export type Db = PrismaClient | Tx;
