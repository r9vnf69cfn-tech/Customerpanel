// Erzeugt die Demo-Dateien (Entwürfe, Motive, Material) für prisma/seed/assets.
// Einmalig ausgeführt und eingecheckt; nur bei Änderungen an den Entwürfen erneut nötig:
//   node scripts/demo-assets/build.cjs
// Benötigt Playwright (Chromium) und für das Video ffmpeg. Alle Inhalte sind frei erfunden.
const { chromium } = require("playwright");
const path = require("node:path");
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");

const root = path.resolve(__dirname, "../..");
const out = path.join(root, "prisma/seed/assets");
const fonts = path.join(root, "assets/fonts");
const font = (file) => `url("file://${path.join(fonts, file)}") format("woff")`;

const base = `
@font-face { font-family: "Sans"; font-weight: 400; src: ${font("instrument-sans-latin-400-normal.woff")}; }
@font-face { font-family: "Sans"; font-weight: 500; src: ${font("instrument-sans-latin-500-normal.woff")}; }
@font-face { font-family: "Sans"; font-weight: 600; src: ${font("instrument-sans-latin-600-normal.woff")}; }
@font-face { font-family: "Sans"; font-weight: 700; src: ${font("instrument-sans-latin-700-normal.woff")}; }
@font-face { font-family: "Serif"; font-weight: 400; src: ${font("instrument-serif-latin-400-normal.woff")}; }
* { box-sizing: border-box; margin: 0; padding: 0; }
body { font-family: "Sans", sans-serif; -webkit-font-smoothing: antialiased; }
`;

// Gezeichnete „Fotos“: Gartenmotive aus einfachen Formen, damit keine fremden Bilder nötig sind.
function garden(variant, w = "100%", h = "100%") {
  const palettes = [
    { sky: "#dfe9e2", far: "#9db8a0", mid: "#5f8a66", near: "#2f5a3b", path: "#d9cdb8", accent: "#e9b949" },
    { sky: "#e9e6da", far: "#b3c4a3", mid: "#7a9a63", near: "#3d6238", path: "#cdbfa6", accent: "#d96c4f" },
    { sky: "#dde7ea", far: "#a9c0b4", mid: "#6b917a", near: "#28503a", path: "#e0d6c2", accent: "#f0d27a" },
    { sky: "#efe9df", far: "#c2ccb0", mid: "#8ea27a", near: "#4b6b45", path: "#d2c4ac", accent: "#b85c7a" },
  ];
  const p = palettes[variant % palettes.length];
  return `<svg viewBox="0 0 800 500" preserveAspectRatio="xMidYMid slice" style="width:${w};height:${h};display:block">
    <rect width="800" height="500" fill="${p.sky}"/>
    <ellipse cx="${180 + variant * 90}" cy="250" rx="330" ry="120" fill="${p.far}"/>
    <ellipse cx="${640 - variant * 60}" cy="290" rx="300" ry="130" fill="${p.far}" opacity=".8"/>
    <rect y="300" width="800" height="200" fill="${p.mid}"/>
    <path d="M${330 + variant * 20} 500 C ${380 + variant * 10} 400, ${470 - variant * 15} 360, ${430 + variant * 12} 300 L ${470 + variant * 12} 300 C ${540 - variant * 10} 370, ${520 + variant * 8} 420, ${560 + variant * 20} 500 Z" fill="${p.path}"/>
    <circle cx="${120 + variant * 30}" cy="270" r="74" fill="${p.near}"/>
    <rect x="${112 + variant * 30}" y="300" width="16" height="90" fill="#5b4632"/>
    <circle cx="${690 - variant * 25}" cy="250" r="92" fill="${p.near}"/>
    <rect x="${682 - variant * 25}" y="300" width="16" height="110" fill="#5b4632"/>
    ${Array.from({ length: 9 }, (_, i) => `<circle cx="${210 + i * 26 + (variant * 13) % 20}" cy="${410 + ((i * 37) % 50)}" r="9" fill="${p.accent}"/>`).join("")}
    ${Array.from({ length: 7 }, (_, i) => `<circle cx="${590 + i * 24}" cy="${420 + ((i * 29) % 44)}" r="7" fill="#f4efe4"/>`).join("")}
  </svg>`;
}

const LEAF = `<svg viewBox="0 0 40 40" width="34" height="34"><path d="M6 34 C6 14 18 6 34 6 C34 22 26 34 6 34 Z" fill="#2f5a3b"/><path d="M8 32 L26 14" stroke="#f4efe4" stroke-width="2" fill="none"/></svg>`;

function homepage(v) {
  const green = v === 1 ? "#1f3d2a" : "#3f7a52";
  const phoneTop = v === 2;
  return `<!doctype html><html><head><meta charset="utf-8"><style>${base}
  body { width: 1440px; background: #f7f4ec; color: #1d2a22; }
  header { display: flex; align-items: center; justify-content: space-between; padding: 26px 72px; background: #f7f4ec; border-bottom: 1px solid #e3ddcf; }
  .logo { display: flex; align-items: center; gap: 12px; font-weight: 700; font-size: 22px; letter-spacing: -.01em; }
  nav { display: flex; gap: 34px; font-size: 16px; font-weight: 500; align-items: center; }
  .phone { font-weight: 700; font-size: 18px; color: ${green}; padding: 10px 18px; border: 2px solid ${green}; border-radius: 999px; }
  .hero { position: relative; height: ${v === 1 ? 560 : 640}px; }
  .hero .photo { position: absolute; inset: 0; }
  .hero .veil { position: absolute; inset: 0; background: ${v === 1 ? "rgba(20,40,28,.62)" : "linear-gradient(90deg, rgba(247,244,236,.94) 0%, rgba(247,244,236,.86) 38%, rgba(247,244,236,0) 62%)"}; }
  .hero .copy { position: absolute; ${v === 1 ? "inset: 0; display:flex; flex-direction:column; align-items:center; justify-content:center; text-align:center; color:#fff;" : "left: 72px; top: 120px; width: 560px;"} }
  h1 { font-family: "Serif", serif; font-weight: 400; font-size: ${v === 1 ? 76 : 84}px; line-height: 1.02; letter-spacing: -.01em; }
  .hero p { font-size: 21px; line-height: 1.5; margin-top: 22px; max-width: 560px; ${v === 1 ? "opacity:.92" : "color:#3a4a40"} }
  .cta { display: inline-block; margin-top: 34px; background: ${v === 1 ? "#e9b949" : green}; color: ${v === 1 ? "#1d2a22" : "#fff"}; font-weight: 600; font-size: 18px; padding: 18px 30px; border-radius: 6px; }
  section { padding: 96px 72px; }
  h2 { font-family: "Serif", serif; font-weight: 400; font-size: 50px; letter-spacing: -.01em; }
  .lead { font-size: 19px; line-height: 1.6; color: #4a5a50; max-width: 640px; margin-top: 16px; }
  .cards { display: grid; grid-template-columns: repeat(3, 1fr); gap: 28px; margin-top: 52px; }
  .card { background: #fff; border: 1px solid #e3ddcf; border-radius: 8px; overflow: hidden; }
  .card .img { height: 210px; }
  .card h3 { font-size: 22px; font-weight: 600; padding: 22px 24px 6px; }
  .card p { font-size: 16px; line-height: 1.55; color: #55645a; padding: 0 24px 26px; }
  .band { background: ${green}; color: #fff; display: grid; grid-template-columns: 1fr 1fr; gap: 64px; align-items: center; }
  .band h2 { color: #fff; }
  .band .lead { color: rgba(255,255,255,.86); }
  .quote { font-family: "Serif", serif; font-size: 34px; line-height: 1.25; }
  .refs { display: grid; grid-template-columns: 1.4fr 1fr 1fr; gap: 20px; margin-top: 48px; height: 380px; }
  .refs > div { border-radius: 8px; overflow: hidden; }
  footer { background: #17251c; color: #c9d3cb; padding: 56px 72px; display: flex; justify-content: space-between; font-size: 15px; line-height: 1.7; }
  </style></head><body>
  <header><div class="logo">${LEAF}Lindgrün</div><nav><span>Leistungen</span><span>Über uns</span><span>Referenzen</span><span>Kontakt</span>${phoneTop ? '<span class="phone">0228 555 01 77</span>' : ""}</nav></header>
  <div class="hero"><div class="photo">${garden(v === 1 ? 0 : 2)}</div><div class="veil"></div>
    <div class="copy"><h1>Gärten, die bleiben.</h1><p>Wir planen, bauen und pflegen Privatgärten in Bonn und im Rhein-Sieg-Kreis – vom ersten Entwurf bis zum letzten Staudenbeet.</p><span class="cta">${v === 1 ? "Mehr erfahren" : "Beratungstermin vereinbaren"}</span></div></div>
  <section><h2>Was wir für Ihren Garten tun</h2><p class="lead">Drei Leistungen, ein Ansprechpartner: Sie sprechen von Anfang bis Ende mit derselben Person.</p>
    <div class="cards">
      <div class="card"><div class="img">${garden(1)}</div><h3>Gartenplanung</h3><p>Entwurf mit Pflanzplan, Materialvorschlag und verbindlichem Angebot.</p></div>
      <div class="card"><div class="img">${garden(2)}</div><h3>Gartenbau</h3><p>Wege, Terrassen, Mauern und Bepflanzung aus einer Hand.</p></div>
      <div class="card"><div class="img">${garden(3)}</div><h3>Gartenpflege</h3><p>Regelmäßige Pflege im Jahresvertrag oder einmalig zum Saisonstart.</p></div>
    </div></section>
  <section class="band"><div><h2>Seit 1998 in Bonn zu Hause</h2><p class="lead">Vierzehn Gärtnerinnen und Gärtner, zwei Meister, ein Ausbildungsbetrieb. Über 600 Gärten zwischen Bad Godesberg und Siegburg tragen unsere Handschrift.</p></div><div class="quote">„Der Garten sieht nach drei Jahren besser aus als am ersten Tag. Genau so war es versprochen.“<div style="font-family:Sans;font-size:16px;margin-top:18px;opacity:.8">Familie Brenner, Bonn-Beuel</div></div></section>
  <section><h2>Ausgewählte Gärten</h2><div class="refs"><div>${garden(3)}</div><div>${garden(0)}</div><div>${garden(1)}</div></div></section>
  <footer><div><b style="color:#fff">Lindgrün Garten- und Landschaftsbau GmbH</b><br>Am Mühlenbach 7 · 53229 Bonn</div><div>0228 555 01 77<br>info@lindgruen-gartenbau.example</div><div>Impressum<br>Datenschutz</div></footer>
  </body></html>`;
}

function subpage(v) {
  const green = "#3f7a52";
  return `<!doctype html><html><head><meta charset="utf-8"><style>${base}
  body { width: 1440px; background: #f7f4ec; color: #1d2a22; }
  header { display: flex; align-items: center; justify-content: space-between; padding: 26px 72px; border-bottom: 1px solid #e3ddcf; }
  .logo { display: flex; align-items: center; gap: 12px; font-weight: 700; font-size: 22px; }
  nav { display: flex; gap: 34px; font-size: 16px; font-weight: 500; align-items: center; }
  .phone { font-weight: 700; font-size: 18px; color: ${green}; padding: 10px 18px; border: 2px solid ${green}; border-radius: 999px; }
  .intro { padding: 88px 72px 56px; display: grid; grid-template-columns: 1.1fr 1fr; gap: 72px; align-items: end; }
  h1 { font-family: "Serif", serif; font-weight: 400; font-size: 78px; line-height: 1.03; }
  .intro p { font-size: 20px; line-height: 1.6; color: #4a5a50; }
  .row { display: grid; grid-template-columns: ${v === 1 ? "1fr 1fr" : "5fr 7fr"}; gap: 56px; padding: 44px 72px; align-items: center; }
  .row.flip > :first-child { order: 2; }
  .row .img { height: ${v === 1 ? 320 : 380}px; border-radius: 8px; overflow: hidden; }
  .row h2 { font-family: "Serif", serif; font-weight: 400; font-size: 44px; }
  .row p { font-size: 18px; line-height: 1.6; color: #4a5a50; margin-top: 14px; }
  .row ul { margin: 18px 0 0 20px; font-size: 17px; line-height: 1.9; color: #33443a; }
  .price { display: inline-block; margin-top: 20px; font-weight: 600; color: ${green}; border-bottom: 2px solid ${green}; padding-bottom: 2px; }
  .steps { margin: 56px 72px 88px; padding: 44px; background: #fff; border: 1px solid #e3ddcf; border-radius: 8px; display: grid; grid-template-columns: repeat(4, 1fr); gap: 32px; }
  .steps b { display: block; font-family: "Serif", serif; font-weight: 400; font-size: 40px; color: ${green}; }
  .steps span { font-size: 16px; line-height: 1.5; color: #4a5a50; display: block; margin-top: 8px; }
  footer { background: #17251c; color: #c9d3cb; padding: 56px 72px; font-size: 15px; }
  </style></head><body>
  <header><div class="logo">${LEAF}Lindgrün</div><nav><span>Leistungen</span><span>Über uns</span><span>Referenzen</span><span>Kontakt</span><span class="phone">0228 555 01 77</span></nav></header>
  <div class="intro"><h1>Leistungen</h1><p>Vom ersten Gespräch im Garten bis zur Pflege im Jahresvertrag. Jede Leistung können Sie einzeln beauftragen.</p></div>
  ${[
    ["Gartenplanung", "Wir vermessen, hören zu und zeichnen einen Entwurf, den Sie verstehen – mit Pflanzplan und Materialliste.", ["Bestandsaufnahme vor Ort", "Entwurf in zwei Varianten", "Pflanzplan und Kostenschätzung"], 1],
    ["Gartenbau", "Unsere eigenen Kolonnen bauen Wege, Terrassen und Mauern. Subunternehmer setzen wir nur für Elektrik ein.", ["Erd- und Pflasterarbeiten", "Naturstein und Holz", "Bepflanzung und Rasen"], 2],
    ["Gartenpflege", "Regelmäßig oder einmalig: Schnitt, Düngung, Rasenpflege und der Blick des Fachmanns.", ["Jahresvertrag mit festen Terminen", "Frühjahrs- und Herbstschnitt", "Bewässerung einstellen"], 3],
  ]
    .map(
      ([title, text, bullets, g], i) => `<div class="row ${i % 2 ? "flip" : ""}"><div class="img">${garden(g)}</div><div><h2>${title}</h2><p>${text}</p><ul>${bullets.map((b) => `<li>${b}</li>`).join("")}</ul>${v === 2 ? `<span class="price">${["ab 480 € je Entwurf", "nach Aufmaß", "ab 95 € je Monat"][i]}</span>` : ""}</div></div>`,
    )
    .join("")}
  <div class="steps"><div><b>1</b><span>Termin im Garten, kostenlos und unverbindlich</span></div><div><b>2</b><span>Entwurf und Angebot innerhalb von zwei Wochen</span></div><div><b>3</b><span>Bau durch unsere eigenen Kolonnen</span></div><div><b>4</b><span>Übergabe mit Pflegeplan</span></div></div>
  <footer>Lindgrün Garten- und Landschaftsbau GmbH · Am Mühlenbach 7 · 53229 Bonn</footer>
  </body></html>`;
}

function photo(variant) {
  return `<!doctype html><html><head><meta charset="utf-8"><style>${base} body { width: 1600px; height: 1000px; overflow: hidden; }</style></head><body>${garden(variant, "1600px", "1000px")}</body></html>`;
}

function smallLogo() {
  return `<!doctype html><html><head><meta charset="utf-8"><style>${base} body { width: 180px; height: 56px; background: #fff; display:flex; align-items:center; gap:6px; padding: 8px; font-weight: 700; font-size: 20px; color:#1d2a22 } svg { width: 26px; height: 26px }</style></head><body>${LEAF}Lindgrün</body></html>`;
}

// Kaffeerösterei Morgenrot – Anzeigenmotive 1080 × 1080
function cup(color) {
  return `<svg viewBox="0 0 400 400" style="width:100%;height:100%"><ellipse cx="200" cy="330" rx="150" ry="22" fill="rgba(0,0,0,.14)"/><path d="M90 150 H310 L290 300 C286 326 268 340 244 340 H156 C132 340 114 326 110 300 Z" fill="${color}"/><path d="M308 180 C372 176 372 262 298 262" stroke="${color}" stroke-width="22" fill="none"/><ellipse cx="200" cy="150" rx="110" ry="26" fill="#3b2418"/><ellipse cx="200" cy="146" rx="92" ry="17" fill="#6b3f26"/><path d="M170 96 C150 70 190 56 172 26 M214 100 C196 72 236 60 218 28" stroke="rgba(255,255,255,.75)" stroke-width="7" fill="none" stroke-linecap="round"/></svg>`;
}
function bag(color, label) {
  return `<svg viewBox="0 0 400 460" style="width:100%;height:100%"><ellipse cx="200" cy="430" rx="140" ry="18" fill="rgba(0,0,0,.14)"/><path d="M110 60 H290 L312 420 H88 Z" fill="${color}"/><path d="M110 60 H290 L282 100 H118 Z" fill="rgba(0,0,0,.18)"/><rect x="132" y="180" width="136" height="150" rx="6" fill="#f6efe3"/><text x="200" y="232" text-anchor="middle" font-family="Serif" font-size="${label.length > 9 ? 25 : 32}" fill="#3b2418">${label}</text><text x="200" y="270" text-anchor="middle" font-family="Sans" font-weight="600" font-size="13" letter-spacing="2" fill="#a2472b">MORGENROT</text><circle cx="200" cy="300" r="10" fill="#d9632f"/></svg>`;
}
function creative(n, v) {
  const frame = (bg, inner) => `<!doctype html><html><head><meta charset="utf-8"><style>${base} body { width:1080px; height:1080px; overflow:hidden; background:${bg}; position:relative; } .brand { position:absolute; left:64px; top:56px; font-weight:700; letter-spacing:.18em; font-size:22px; } h1 { font-family:"Serif",serif; font-weight:400; line-height:1; } .pill { display:inline-block; font-weight:600; border-radius:999px; }</style></head><body>${inner}</body></html>`;
  if (n === 1) {
    return frame("#f1e4d3", `<div class="brand" style="color:#a2472b">MORGENROT</div><div style="position:absolute;right:20px;bottom:40px;width:620px;height:620px">${cup("#d9632f")}</div><h1 style="position:absolute;left:64px;top:190px;font-size:124px;color:#3b2418;width:640px">Frisch geröstet. Jeden Dienstag.</h1><span class="pill" style="position:absolute;left:64px;bottom:84px;background:#3b2418;color:#f6efe3;font-size:30px;padding:22px 38px">Jetzt probieren</span>`);
  }
  if (n === 2) {
    const dark = v === 1;
    return frame(dark ? "#3b2418" : "#a2472b", `<div class="brand" style="color:#f1e4d3">MORGENROT</div><div style="position:absolute;left:${dark ? 300 : 360}px;top:${dark ? 250 : 210}px;width:${dark ? 480 : 420}px;height:${dark ? 560 : 500}px">${bag(dark ? "#d9632f" : "#f1e4d3", "Äthiopien")}</div><h1 style="position:absolute;left:64px;top:140px;font-size:${dark ? 92 : 108}px;color:#f6efe3;width:${dark ? 500 : 720}px">${dark ? "Probierpaket" : "3 Sorten probieren"}</h1><span class="pill" style="position:absolute;left:64px;bottom:84px;background:#f1e4d3;color:#3b2418;font-size:${dark ? 26 : 34}px;padding:22px 38px">${dark ? "3 × 250 g für 19,90 €" : "19,90 € · versandkostenfrei"}</span>`);
  }
  if (n === 3) {
    const head = v === 1 ? "Kaffee im Abo" : v === 2 ? "Dein Kaffee kommt von allein." : "Nie wieder leerer Kaffeeschrank.";
    const bg = v === 3 ? "#e9d3b4" : "#f6efe3";
    return frame(bg, `<div class="brand" style="color:#a2472b">MORGENROT</div><div style="position:absolute;right:40px;top:${v === 1 ? 330 : 380}px;width:380px;height:440px">${bag("#3b2418", "Hausröstung")}</div>${v >= 2 ? `<div style="position:absolute;right:300px;top:560px;width:300px;height:300px">${cup("#a2472b")}</div>` : ""}<h1 style="position:absolute;left:64px;top:170px;font-size:${v === 1 ? 110 : 96}px;color:#3b2418;width:${v === 1 ? 560 : 700}px">${head}</h1><div style="position:absolute;left:64px;bottom:84px;font-size:30px;color:#3b2418;font-weight:500">${v === 1 ? "Ab 9,90 € im Monat" : "Alle zwei oder vier Wochen · jederzeit kündbar"}</div>`);
  }
  return frame("#d9632f", `<div class="brand" style="color:#3b2418">MORGENROT</div><h1 style="position:absolute;left:64px;top:210px;font-size:150px;color:#3b2418;width:900px">Samstags offen: Rösterei­verkauf</h1><div style="position:absolute;left:64px;bottom:84px;font-size:34px;color:#3b2418;font-weight:600">Hafenstraße 22, Münster · 10 bis 14 Uhr</div><div style="position:absolute;right:30px;bottom:30px;width:300px;height:300px">${cup("#3b2418")}</div>`);
}
function reelFrame(i) {
  const lines = ["Dienstag ist Rösttag.", "Kleine Chargen. 14 Minuten.", "Mittwoch bei dir."];
  const bgs = ["#3b2418", "#a2472b", "#f1e4d3"];
  const fg = i === 2 ? "#3b2418" : "#f6efe3";
  return `<!doctype html><html><head><meta charset="utf-8"><style>${base} body { width:540px; height:960px; overflow:hidden; background:${bgs[i]}; position:relative } h1 { font-family:"Serif",serif; font-weight:400; font-size:72px; line-height:1.02; color:${fg}; position:absolute; left:40px; top:120px; width:440px } .b { position:absolute; left:40px; top:48px; font-weight:700; letter-spacing:.18em; font-size:16px; color:${fg} }</style></head><body><div class="b">MORGENROT</div><h1>${lines[i]}</h1><div style="position:absolute;left:70px;bottom:120px;width:400px;height:400px">${i === 1 ? bag("#f1e4d3", "Röstung 14") : cup(i === 0 ? "#d9632f" : "#a2472b")}</div></body></html>`;
}

function textsPdf() {
  const pages = [
    ["Startseite", ["Überschrift: Gärten, die bleiben.", "Einleitung: Wir planen, bauen und pflegen Privatgärten in Bonn und im Rhein-Sieg-Kreis.", "Drei Leistungen kurz anreißen, jeweils mit Verweis auf die Leistungsseite.", "Kundenstimme Familie Brenner (Freigabe liegt vor)."]],
    ["Leistungen", ["Gartenplanung: Bestandsaufnahme, Entwurf in zwei Varianten, Pflanzplan, Kostenschätzung.", "Gartenbau: Erd- und Pflasterarbeiten, Naturstein, Holz, Bepflanzung, Rasen.", "Gartenpflege: Jahresvertrag, Frühjahrs- und Herbstschnitt, Bewässerung.", "Preise: nur „ab“-Angaben, keine Preisliste."]],
    ["Über uns", ["Gegründet 1998 von Marlene Hofstetter und Georg Lind.", "14 Gärtnerinnen und Gärtner, zwei Meister, Ausbildungsbetrieb.", "Einzugsgebiet: Bonn, Rhein-Sieg-Kreis, Köln-Süd.", "Teamfoto folgt im März nach dem Saisonstart."]],
  ];
  return `<!doctype html><html><head><meta charset="utf-8"><style>${base} @page { size: A4; margin: 24mm 22mm; } body { color:#1d2a22; font-size: 12pt; line-height: 1.6 } h1 { font-family:"Serif",serif; font-weight:400; font-size: 30pt; margin-bottom: 6mm } .p { page-break-after: always } .p:last-child { page-break-after: auto } .k { font-size: 9pt; letter-spacing:.14em; text-transform:uppercase; color:#55645a; margin-bottom: 10mm } li { margin: 0 0 4mm 6mm }</style></head><body>${pages.map(([t, items]) => `<div class="p"><div class="k">Lindgrün · Texte für die Website · Stichpunkte</div><h1>${t}</h1><ul>${items.map((i) => `<li>${i}</li>`).join("")}</ul></div>`).join("")}</body></html>`;
}

const LOGO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 520 140" width="520" height="140"><path d="M20 120 C20 50 62 22 118 22 C118 78 90 120 20 120 Z" fill="#2f5a3b"/><path d="M28 112 L92 48" stroke="#f4efe4" stroke-width="6" fill="none"/><text x="150" y="92" font-family="Georgia, serif" font-size="68" fill="#1d2a22">Lindgrün</text><text x="152" y="122" font-family="Arial, sans-serif" font-size="17" letter-spacing="3" fill="#55645a">GARTEN- UND LANDSCHAFTSBAU</text></svg>\n`;

(async () => {
  fs.mkdirSync(out, { recursive: true });
  const browser = await chromium.launch();
  const scratch = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "demo-"));
  let counter = 0;
  const load = async (page, html) => {
    const file = path.join(scratch, `seite-${counter++}.html`);
    fs.writeFileSync(file, html);
    await page.goto(`file://${file}`, { waitUntil: "load" });
    await page.evaluate(() => document.fonts.ready);
  };
  const shot = async (html, file, viewport, opts = {}) => {
    const page = await browser.newPage({ viewport, deviceScaleFactor: 1 });
    await load(page, html);
    await page.screenshot({ path: path.join(out, file), fullPage: opts.fullPage ?? true, type: file.endsWith(".jpg") ? "jpeg" : "png", ...(file.endsWith(".jpg") ? { quality: 82 } : {}) });
    await page.close();
  };
  await shot(homepage(1), "lindgruen-startseite-v1.png", { width: 1440, height: 900 });
  await shot(homepage(2), "lindgruen-startseite-v2.png", { width: 1440, height: 900 });
  await shot(subpage(1), "lindgruen-leistungen-v1.png", { width: 1440, height: 900 });
  await shot(subpage(2), "lindgruen-leistungen-v2.png", { width: 1440, height: 900 });
  await shot(smallLogo(), "lindgruen-logo-klein.png", { width: 180, height: 56 }, { fullPage: false });
  for (const i of [0, 1, 2]) await shot(photo(i + 1), `lindgruen-foto-${i + 1}.jpg`, { width: 1600, height: 1000 }, { fullPage: false });
  for (const [n, v] of [[1, 1], [2, 1], [2, 2], [3, 1], [3, 2], [3, 3], [4, 1]]) await shot(creative(n, v), `morgenrot-motiv-${n}-v${v}.png`, { width: 1080, height: 1080 }, { fullPage: false });
  for (const i of [0, 1]) await shot(photo(i === 0 ? 0 : 3).replace(/#[0-9a-f]{6}/gi, (c) => c), `morgenrot-rohmaterial-${i + 1}.jpg`, { width: 1600, height: 1000 }, { fullPage: false });

  const pdfPage = await browser.newPage();
  await load(pdfPage, textsPdf());
  await pdfPage.pdf({ path: path.join(out, "lindgruen-texte.pdf"), format: "A4", printBackground: true });
  await pdfPage.close();

  // Kurzes Hochkant-Video (6 Sekunden) aus drei Standbildern
  const tmp = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "reel-"));
  for (const i of [0, 1, 2]) {
    const page = await browser.newPage({ viewport: { width: 540, height: 960 }, deviceScaleFactor: 1 });
    await load(page, reelFrame(i));
    await page.screenshot({ path: path.join(tmp, `f${i}.png`) });
    await page.close();
  }
  await browser.close();
  try {
    fs.writeFileSync(path.join(tmp, "list.txt"), [0, 1, 2].map((i) => `file '${path.join(tmp, `f${i}.png`)}'\nduration 2`).join("\n") + `\nfile '${path.join(tmp, "f2.png")}'\n`);
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", path.join(tmp, "list.txt"), "-vf", "fps=12,format=yuv420p", "-c:v", "libx264", "-preset", "veryslow", "-crf", "30", "-movflags", "+faststart", path.join(out, "morgenrot-reel-v1.mp4")]);
  } catch (error) {
    console.warn("Video übersprungen (ffmpeg nicht verfügbar):", error.message);
  }
  fs.writeFileSync(path.join(root, "docs/demo-dateien/lindgruen-logo.svg"), LOGO_SVG);
  fs.writeFileSync(path.join(out, "lindgruen-logo.svg"), LOGO_SVG);
  for (const f of fs.readdirSync(out)) console.log(String(fs.statSync(path.join(out, f)).size).padStart(8), f);
})();
