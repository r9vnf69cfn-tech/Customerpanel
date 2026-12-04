// Gemeinsame Helfer für Browserprüfungen (Playwright).
// Basisadresse über E2E_BASE (Standard http://localhost:3000), Demopasswort über E2E_PASSWORD.
const { chromium } = require("playwright");
const path = require("node:path");
const fs = require("node:fs");

const BASE = process.env.E2E_BASE || "http://localhost:3000";
const PASSWORD = process.env.E2E_PASSWORD || "ShieldDemo!2026";
const ARTIFACTS = process.env.E2E_OUT || path.join(__dirname, ".artifacts");

const VIEWPORTS = {
  desktop: { width: 1440, height: 900 },
  tablet: { width: 834, height: 1112 },
  phone: { width: 390, height: 844 },
};

/**
 * Öffnet einen Browser, meldet den Benutzer an und liefert die Seite.
 * @param {{ user?: string, viewport?: keyof typeof VIEWPORTS | {width:number,height:number}, reducedMotion?: boolean }} opts
 */
async function open(opts = {}) {
  const viewport = typeof opts.viewport === "object" ? opts.viewport : VIEWPORTS[opts.viewport || "desktop"];
  const browser = await chromium.launch();
  const context = await browser.newContext({
    viewport,
    deviceScaleFactor: 1,
    locale: "de-DE",
    timezoneId: "Europe/Berlin",
    isMobile: viewport.width < 600,
    hasTouch: viewport.width < 600,
    reducedMotion: opts.reducedMotion ? "reduce" : "no-preference",
  });
  const page = await context.newPage();
  const errors = [];
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text());
  });
  page.on("pageerror", (e) => errors.push("PAGEERROR " + e.message));
  if (opts.user) await login(page, opts.user);
  return { browser, context, page, errors, close: () => browser.close() };
}

async function login(page, email) {
  await page.goto(BASE + "/anmelden");
  await page.fill("#email", email);
  await page.fill("#password", PASSWORD);
  await page.click("button[type=submit]");
  await page.waitForURL((u) => !u.pathname.startsWith("/anmelden"), { timeout: 20000 });
}

async function go(page, url) {
  const response = await page.goto(url.startsWith("http") ? url : BASE + url, { waitUntil: "networkidle" });
  await page.waitForTimeout(250);
  return response;
}

async function shot(page, name, { fullPage = true } = {}) {
  fs.mkdirSync(ARTIFACTS, { recursive: true });
  const file = path.isAbsolute(name) ? name : path.join(ARTIFACTS, name.endsWith(".png") ? name : name + ".png");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  await page.screenshot({ path: file, fullPage });
  return file;
}

/** Prüft, ob die Seite waagerecht überläuft (häufigster Fehler auf dem Smartphone). */
async function overflowX(page) {
  return page.evaluate(() => {
    const doc = document.documentElement;
    if (doc.scrollWidth <= doc.clientWidth + 1) return [];
    const out = [];
    for (const el of document.querySelectorAll("body *")) {
      const r = el.getBoundingClientRect();
      if (r.right > doc.clientWidth + 1 && r.width > 0) {
        let scrollable = false;
        for (let p = el.parentElement; p; p = p.parentElement) {
          const o = getComputedStyle(p).overflowX;
          if (o === "auto" || o === "scroll" || o === "hidden") { scrollable = true; break; }
        }
        if (!scrollable) out.push(`${el.tagName.toLowerCase()}.${String(el.className).slice(0, 60)} → ${Math.round(r.right)}px`);
      }
      if (out.length >= 8) break;
    }
    return out.length ? out : ["Seite breiter als der Bildschirm (Ursache nicht eindeutig)"];
  });
}

module.exports = { BASE, PASSWORD, ARTIFACTS, VIEWPORTS, open, login, go, shot, overflowX };
