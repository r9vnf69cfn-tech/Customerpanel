import "dotenv/config";
import { execSync } from "node:child_process";

/** Bringt die Testdatenbank vor dem Lauf auf den Stand der Migrationen. */
export default function setup() {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error("TEST_DATABASE_URL ist nicht gesetzt (siehe .env.example).");
  if (!/test/i.test(new URL(url).pathname)) throw new Error("TEST_DATABASE_URL muss auf eine eigene Testdatenbank zeigen (Name enthält „test“).");
  execSync("npx prisma migrate deploy", { stdio: "pipe", env: { ...process.env, DATABASE_URL: url } });
}
