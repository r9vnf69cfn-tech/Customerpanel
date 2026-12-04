// Vorbereitung für Skripte außerhalb von Next.js (Demodaten, Hintergrundaufgaben, Sicherung).
//
// 1. Lädt die Konfiguration aus .env.
// 2. Macht das Paket „server-only“ wirkungslos. Es verhindert in der Anwendung, dass
//    Servermodule in den Browser gelangen, und würde in einem Node-Skript sonst abbrechen.
require("dotenv/config");
const resolved = require.resolve("server-only");
require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports: {}, children: [], paths: [] };
