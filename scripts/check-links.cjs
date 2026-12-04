// Prüfung gegen tote Verweise.
//   node scripts/check-links.cjs            (E2E_BASE, Vorgabe http://localhost:3000)
//   node scripts/check-links.cjs --tiefe 2  folgt gefundenen Verweisen eine Ebene weiter (Vorgabe 1)
//
// Meldet sich je Rolle an, öffnet die Startseiten dieser Rolle, sammelt dort und in der Navigation
// alle internen Verweise und ruft jeden einmal ab. Gemeldet werden 404 und 5xx sowie Seiten, die
// einen Anwendungsfehler zeigen. 403 ist kein Befund, solange der Verweis nicht aus einer
// Navigation (Kopf, Reiter, Seitenleiste) stammt – dort wäre es ein Verweis auf etwas, das die
// Rolle gar nicht öffnen darf. Startadressen, die einer Rolle fehlen, dürfen 403 liefern.
// Liest nur. Abmelden, Dateiabrufe mit Verbrauch (Freigabelinks) und externe Adressen bleiben aus.
// Rückgabewert 1 bei Befunden.
const path = require("node:path");
const { open, BASE } = require(path.join(__dirname, "..", "e2e", "lib.cjs"));

const args = process.argv.slice(2);
const DEPTH = Number(args[args.indexOf("--tiefe") + 1]) || 1;
const MAX_PER_ROLE = Number(process.env.LINKS_MAX || 400);

const STAFF_START = ["/heute", "/eingang", "/vertrieb", "/vertrieb/angebote", "/kunden", "/auftraege", "/kalender", "/finanzen", "/berichte", "/vorlagen", "/support", "/zeiten", "/einstellungen", "/suche?q=Lindgr%C3%BCn"];
const ROLES = [
  { user: "inhaberin@shield-digital.example", label: "Inhaberin", start: STAFF_START },
  { user: "projektleitung@shield-digital.example", label: "Projektleitung", start: STAFF_START },
  { user: "mitarbeit@shield-digital.example", label: "Mitarbeit", start: STAFF_START },
  { user: "buchhaltung@shield-digital.example", label: "Buchhaltung", start: STAFF_START },
  { user: "freelancer@shield-digital.example", label: "Freelancer", start: ["/heute", "/auftraege", "/zeiten", "/einstellungen"] },
  { user: "m.hofstetter@lindgruen-gartenbau.example", label: "Kundin", start: ["/portal"] },
];

const SKIP = [/^\/abmelden/, /^\/api\/auth/, /^\/api\/dateien\/freigabe\//, /^\/d\//, /[?&]download=1/, /^\/api\/cron/, /^\/api\/inbound/];

function normalize(href) {
  try {
    const url = new URL(href, BASE);
    if (url.origin !== new URL(BASE).origin) return null;
    url.hash = "";
    const out = url.pathname + url.search;
    return SKIP.some((re) => re.test(out)) ? null : out;
  } catch {
    return null;
  }
}

async function linksOn(page) {
  return page.$$eval("a[href]", (anchors) => anchors.map((a) => ({ href: a.getAttribute("href"), nav: !!a.closest("header, nav, aside") })));
}

(async () => {
  const findings = [];
  let total = 0;
  for (const role of ROLES) {
    const session = await open({ user: role.user });
    const { page, context } = session;
    const seen = new Map(); // adresse → { from, nav }
    let frontier = role.start.map((href) => ({ href, from: "Start", nav: false }));
    let checked = 0;
    let forbidden = 0;
    for (let depth = 0; depth <= DEPTH && frontier.length; depth += 1) {
      const next = [];
      for (const item of frontier) {
        const target = normalize(item.href);
        if (!target || seen.has(target) || checked >= MAX_PER_ROLE) continue;
        seen.set(target, item);
        checked += 1;
        const isPage = !target.startsWith("/api/");
        let status = 0;
        let broken = "";
        try {
          if (isPage && depth < DEPTH) {
            const response = await page.goto(BASE + target, { waitUntil: "domcontentloaded", timeout: 45000 });
            status = response ? response.status() : 0;
            if (status < 400) {
              // Die Startseiten jeder Rolle müssen sich öffnen lassen; ihre Verweise werden weiterverfolgt.
              for (const link of await linksOn(page)) next.push({ href: link.href, from: target, nav: link.nav });
              if (await page.locator("text=/Application error|Unhandled Runtime Error/").count()) broken = "Anwendungsfehler auf der Seite";
            }
          } else {
            const response = await context.request.get(BASE + target, { maxRedirects: 5, timeout: 45000 });
            status = response.status();
          }
        } catch (error) {
          broken = String(error.message).split("\n")[0];
        }
        if (status === 403) forbidden += 1;
        const bad = broken || status === 404 || status >= 500 || status === 0 || (status === 403 && item.nav && item.from !== "Start");
        if (bad) findings.push(`${role.label}: ${broken || status} ${target} (Verweis auf ${item.from}${item.nav ? ", Navigation" : ""})`);
      }
      frontier = next;
    }
    total += checked;
    console.log(`${findings.some((f) => f.startsWith(role.label + ":")) ? "FEHL" : "ok  "} ${role.label}: ${checked} Adressen geprüft, ${forbidden} davon ohne Recht (403)`);
    await session.close();
  }
  if (findings.length) {
    console.log(`\n${findings.length} Befunde:`);
    for (const f of findings) console.log("  FEHL " + f);
  }
  console.log(`\n${total} Adressen geprüft, ${findings.length} Befunde.`);
  process.exit(findings.length ? 1 : 0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
