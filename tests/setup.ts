import "dotenv/config";
import path from "node:path";

// Vor jedem Import der Anwendung: Tests arbeiten nie auf der Entwicklungsdatenbank.
const url = process.env.TEST_DATABASE_URL;
if (!url || !/test/i.test(new URL(url).pathname)) throw new Error("TEST_DATABASE_URL fehlt oder zeigt nicht auf eine Testdatenbank.");
process.env.DATABASE_URL = url;
process.env.APP_MODE = "test";
process.env.STORAGE_DIR = process.env.TEST_STORAGE_DIR ?? path.resolve(__dirname, "../storage-test");
process.env.APP_URL = "http://localhost:3000";
