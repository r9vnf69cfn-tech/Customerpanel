import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Die Anwendung ist durchgehend angemeldet und nutzerspezifisch. Deshalb bleibt das
  // klassische dynamische Rendering aktiv (kein cacheComponents / Partial Prerendering).
  poweredByHeader: false,
  devIndicators: false,
  // Für eine zweite, getrennte Instanz im selben Verzeichnis (eigene Datenbank, eigener Port).
  distDir: process.env.NEXT_DIST_DIR || ".next",
  serverExternalPackages: ["@react-pdf/renderer", "pg", "nodemailer"],
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
  experimental: {
    authInterrupts: true,
    serverActions: {
      bodySizeLimit: "4mb",
    },
  },
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "same-origin" },
          { key: "X-Frame-Options", value: "SAMEORIGIN" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
        ],
      },
    ];
  },
};

export default nextConfig;
