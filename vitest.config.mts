import path from "node:path";
import { defineConfig } from "vitest/config";

// Die Tests laufen gegen eine eigene PostgreSQL-Datenbank (TEST_DATABASE_URL) und prüfen die
// Fachfunktionen so, wie sie auch die Oberfläche aufruft.
export default defineConfig({
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "src"),
      "server-only": path.resolve(import.meta.dirname, "tests/stubs/server-only.ts"),
    },
  },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    globalSetup: ["tests/global-setup.ts"],
    setupFiles: ["tests/setup.ts"],
    fileParallelism: false,
    pool: "forks",
    testTimeout: 90_000,
    hookTimeout: 180_000,
  },
});
