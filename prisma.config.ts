import "dotenv/config";
import { defineConfig, env } from "prisma/config";

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: {
    path: "prisma/migrations",
    seed: "tsx --require ./scripts/register-server.cjs prisma/seed.ts",
  },
  datasource: {
    url: env("DATABASE_URL"),
  },
});
