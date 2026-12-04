// Freigabecenter: Prüftisch der Agentur und Freigabe im Kundenportal (Abnahme 5).
//   E2E_BASE=http://localhost:3000 node e2e/freigaben.cjs
// Spielt den Ablauf über die Oberfläche durch – mit eigenen Ergebnissen, damit er wiederholbar ist:
//   1. Agentur legt in AU-2026-0003 vier Motive an, legt sie als Sammelfreigabe vor, erinnert den
//      Kunden und sieht die Freigabe in der Vorschau des Portals (nur lesend).
//   2. Die Kundin prüft auf dem Smartphone (390 px): Änderung ohne Kommentar wird abgelehnt, eine
//      Stelle wird markiert, drei Motive werden freigegeben, eines geht zurück. Dasselbe noch einmal
//      von einem zweiten Gerät legt nichts doppelt an; eine abweichende Entscheidung auf veraltetem
//      Stand überschreibt nichts.
//   3. Agentur sieht die Entscheidung, lädt Version 2 hoch (Kommentare bleiben an Version 1), prüft
//      intern und legt neu vor.
//   4. Die Kundin sieht Version 1 samt Entscheidung, vergleicht beide Versionen, liest den Hinweis
//      zur zusätzlichen Korrekturrunde und gibt Version 2 frei.
//   5. Beide Entscheidungen sind in der Agentur nachvollziehbar (wer, wann, welche Version).
//   6. Demodaten von AU-2026-0002: „Design der Startseite“ – Version 1 Änderung, Version 2 frei.
//   7. Rechte: Kontakt ohne Freigaberecht sieht nur, fremder Kunde und freie Mitarbeit ohne Zuweisung
//      erreichen nichts (404), nicht vorgelegte Versionen bleiben intern, Buchhaltung sieht nur.
// Bilder landen in E2E_OUT (Standard e2e/.artifacts), Namensvorsatz über E2E_PREFIX (Standard
// „freigaben-“). Die Prüfung legt Ergebnisse, Freigaben und Kommentare an; `npm run db:seed` stellt
// den Ausgangsstand wieder her.
const { BASE, open, go, shot, overflowX } = require("./lib.cjs");

const LEAD = "projektleitung@shield-digital.example";
const ACCOUNTING = "buchhaltung@shield-digital.example";
const FREELANCER = "freelancer@shield-digital.example"; // nur AU-2026-0002 zugewiesen
const CLIENT = "selin@roesterei-morgenrot.example"; // gibt in AU-2026-0003 frei
const CLIENT_2 = "m.hofstetter@lindgruen-gartenbau.example"; // gibt in AU-2026-0002 frei
const READER = "t.reuter@lindgruen-gartenbau.example"; // AU-2026-0002 ohne Freigaberecht
const STRANGER = "h.albers@praxis-albers.example"; // anderer Kunde
const PREFIX = process.env.E2E_PREFIX || "freigaben-";

const failures = [];
const check = (ok, text) => {
  console.log(`${ok ? "ok  " : "FEHL"} ${text}`);
  if (!ok) failures.push(text);
};

const OPEN = "dialog.dialog[open]";
const BIG = "dialog[open]:not(.dialog)"; // große Ansicht des Entwurfs
const text = (page, selector = "main") => page.locator(selector).first().innerText();
const until = (page, fn, arg) => page.waitForFunction(fn, arg, { timeout: 15000 }).then(() => true, () => false);
const status = async (page, url) => (await page.request.get(url.startsWith("http") ? url : BASE + url, { maxRedirects: 0 })).status();
const snap = (page, name, options) => shot(page, `${PREFIX}${name}`, options);

async function findOrder(page, number) {
  await go(page, "/auftraege");
  const rows = await page.$$eval("main a[href^='/auftraege/']", (links) => links.map((a) => [a.getAttribute("href"), a.textContent || ""]));
  const hit = rows.find(([href, label]) => /^\/auftraege\/[^/]+$/.test(href) && label.includes(number));
  return hit ? hit[0] : null;
}

/** Ein Bild als Entwurf: ein beschriftetes Feld, vom Browser selbst gezeichnet. */
async function picture(context, label, color) {
  const page = await context.newPage();
  await page.setViewportSize({ width: 720, height: 720 });
  await page.setContent(`<body style="margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:${color};color:#fff;font:700 54px/1.2 system-ui;text-align:center">${label}</body>`);
  const buffer = await page.screenshot();
  await page.close();
  return { name: `${label.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.png`, mimeType: "image/png", buffer };
}

/** Wählt eine Datei im offenen Dialog und wartet, bis sie übertragen ist. */
async function attach(page, file) {
  await page.locator(`${OPEN} input[type=file]`).setInputFiles(file);
  await page.waitForFunction(() => !!document.querySelector("dialog.dialog[open] input[type=hidden][name=fileId]"), null, { timeout: 20000 });
}

/** Sendet den offenen Dialog ab. Bleibt er offen, steht die Meldung im Protokoll. */
async function submit(page, button) {
  await page.click(`${OPEN} button[type=submit]:has-text("${button}")`);
  try {
    await page.waitForSelector(OPEN, { state: "detached", timeout: 20000 });
    return true;
  } catch {
    console.log("     Meldung:", ((await page.locator(`${OPEN} [role=alert]`).first().textContent().catch(() => "")) || "").trim());
    await page.keyboard.press("Escape");
    return false;
  }
}

const section = (page, title) => page.locator("section[id^='ergebnis-']", { hasText: title }).first();
const choose = (page, title, label) => section(page, title).locator("label", { hasText: label }).locator("input[type=radio]").check();

/** „Prüfen und absenden“ → Zusammenfassung → „Verbindlich absenden“. Liefert den Text der Zusammenfassung. */
async function sendDecision(page, { twice = false, picture: name } = {}) {
  await page.click("button:has-text('Prüfen und absenden')");
  await page.waitForSelector(OPEN);
  if (name) {
    await page.waitForTimeout(500); // der Dialog fährt von unten ein
    await snap(page, name, { fullPage: false });
  }
  const summary = await page.locator(OPEN).innerText();
  const send = page.locator(`${OPEN} button:has-text("Verbindlich absenden")`);
  if (twice) await send.dblclick();
  else await send.click();
  await page.waitForSelector(OPEN, { state: "detached", timeout: 20000 }).catch(() => undefined);
  return summary;
}

(async () => {
  const stamp = Date.now().toString(36);
  const names = ["A", "B", "C", "D"].map((letter) => `Motiv ${letter} ${stamp}`);
  const last = names[3];
  const bundle = `Sammelfreigabe ${stamp}`;
  const wish = `Bitte die Öffnungszeiten größer setzen (${stamp}).`;
  const remark = `Diese Zeile ist zu klein (${stamp}).`;

  // ── 1. Agentur: Ergebnisse anlegen, als Sammelfreigabe vorlegen, erinnern ──
  const lead = await open({ user: LEAD });
  const page = lead.page;
  page.on("dialog", (dialog) => dialog.accept());

  const orderHref = await findOrder(page, "AU-2026-0003");
  if (!orderHref) {
    console.log("Der Auftrag AU-2026-0003 fehlt – bitte die Demodaten aufbauen (npm run db:seed).");
    await lead.close();
    process.exit(2);
  }
  const base = `${orderHref}/freigaben`;
  await go(page, base);
  check((await text(page)).includes("Ergebnisse"), "Freigaben-Reiter der Auftragsakte zeigt die Ergebnisse");

  const colors = ["#8a3b2a", "#2f5d50", "#3b4a7a", "#7a5a1e"];
  for (const [index, name] of names.entries()) {
    await page.locator("main button:has-text('Ergebnis anlegen')").first().click();
    await page.waitForSelector(`${OPEN} form`);
    await page.fill(`${OPEN} [name=title]`, name);
    // Der Leistung „Anzeigenmotive“ zuordnen, damit Korrekturrunden gezählt werden.
    const target = await page.$$eval(`${OPEN} select[name=target] option`, (options) => {
      const items = options.filter((o) => o.value.startsWith("item:"));
      const hit = items.find((o) => /motiv/i.test(`${o.parentElement?.getAttribute("label") || ""} ${o.textContent || ""}`)) || items[0];
      return hit ? hit.value : "";
    });
    if (target) await page.selectOption(`${OPEN} select[name=target]`, target);
    await attach(page, await picture(lead.context, `${name} V1`, colors[index]));
    await page.fill(`${OPEN} [name=placement]`, "Feed 1:1");
    await page.fill(`${OPEN} [name=note]`, "Erste Fassung.");
    if (!(await submit(page, "Ergebnis anlegen"))) break;
  }
  check(await until(page, (all) => all.every((name) => (document.querySelector("main")?.innerText || "").includes(name)), names), "Vier Ergebnisse angelegt – jedes beginnt mit Version 1");

  await page.locator("main button:has-text('Zur Freigabe vorlegen')").first().click();
  await page.waitForSelector(`${OPEN} form`);
  for (const name of names) await page.locator(`${OPEN} label`, { hasText: name }).locator("input[type=checkbox]").check();
  await page.fill(`${OPEN} [name=title]`, bundle);
  await page.fill(`${OPEN} [name=dueDate]`, new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10));
  await page.fill(`${OPEN} [name=message]`, "Bitte entscheiden Sie jedes Motiv einzeln.");
  check(await submit(page, "Zur Freigabe vorlegen"), "Vier Ergebnisse als Sammelfreigabe vorgelegt");
  await until(page, (title) => !!Array.from(document.querySelectorAll("main a")).find((a) => (a.textContent || "").includes(title)), bundle);
  const requestHref = await page.locator(`main a[href*="/freigaben/"]`, { hasText: bundle }).first().getAttribute("href");
  const requestId = requestHref ? requestHref.split("/").pop() : null;
  check(!!requestId && (await text(page)).includes("Beim Kunden"), "Die Freigabe steht unter „Beim Kunden“");
  await snap(page, "01-uebersicht-desktop");
  check((await overflowX(page)).length === 0, "Übersicht ohne waagerechten Überlauf (1440 px)");

  const proofHref = {};
  for (const name of names) proofHref[name] = ((await page.locator(`main a[href*="/freigaben/entwurf/"]`, { hasText: name }).first().getAttribute("href")) || "").split("?")[0];
  const portalHref = `/portal/freigaben/${requestId}`;

  // Erinnerung: steht im E-Mail-Ausgang und im Verlauf – höchstens einmal am Tag
  await go(page, requestHref);
  await page.locator("main button:has-text('Kunden erinnern')").first().click();
  check(await until(page, () => document.body.innerText.includes("Zuletzt erinnert am") && Array.from(document.querySelectorAll("ol li")).some((li) => (li.textContent || "").includes("Erinnerung an"))), "Kunden erinnert – die Erinnerung steht im Verlauf der Freigabe");
  check(await page.locator("main button:has-text('Kunden erinnern')").first().isDisabled(), "Am selben Tag lässt sich nicht noch einmal erinnern");

  // Vorschau des Portals als Kontakt: sehen, aber nichts entscheiden
  await go(page, orderHref);
  const company = ((await page.locator("main a[href^='/kunden/']").first().getAttribute("href").catch(() => "")) || "").match(/^\/kunden\/[^/?#]+/);
  if (company) await go(page, `${company[0]}/kontakte`);
  const previewButton = page.locator("button", { hasText: "Portal als Selin ansehen" }).first();
  if (company && (await previewButton.count()) > 0) {
    await previewButton.click();
    await page.waitForURL((url) => url.pathname.startsWith("/portal"), { timeout: 15000 }).catch(() => undefined);
    await go(page, portalHref);
    const preview = await text(page, "body");
    check(preview.includes("Vorschau als Selin") && (await page.locator("section[id^='ergebnis-']").count()) === 4 && (await page.locator("input[type=radio]").count()) === 0 && (await page.locator("button:has-text('Anmerkung schreiben')").count()) === 0, "Vorschau als Kontakt: Freigabe sichtbar, Entscheiden und Anmerken gesperrt");
    await snap(page, "02-portal-vorschau-desktop", { fullPage: false });
    check((await overflowX(page)).length === 0, "Freigabe im Portal ohne waagerechten Überlauf (1440 px)");
    await page.locator("button:has-text('Vorschau beenden')").first().click();
    await page.waitForURL((url) => !url.pathname.startsWith("/portal"), { timeout: 15000 }).catch(() => undefined);
  } else {
    check(false, "Schaltfläche „Portal als Selin ansehen“ in der Kundenakte gefunden");
  }

  // ── 2. Kundin auf dem Smartphone: drei freigeben, eines zurückgeben ────────
  const client = await open({ user: CLIENT, viewport: "phone" });
  const cp = client.page;
  await go(cp, "/portal");
  const point = cp.locator("a", { hasText: bundle }).first();
  check((await point.count()) > 0 && (await point.getAttribute("href").catch(() => "")) === portalHref, "Im Portal steht die Freigabe als offener Punkt und führt zur Freigabe");
  await go(cp, portalHref);
  check((await cp.locator("section[id^='ergebnis-']").count()) === 4, "Die Kundin sieht vier Ergebnisse, jedes mit eigener Entscheidung");
  check(await until(cp, () => Array.from(document.querySelectorAll("section[id^='ergebnis-'] img")).filter((img) => img.complete && img.naturalWidth > 0).length === 4), "Alle vier Entwürfe werden angezeigt");
  check((await overflowX(cp)).length === 0, "Freigabe im Portal ohne waagerechten Überlauf (390 px)");
  const stageWidth = await section(cp, names[0]).locator("img").first().evaluate((img) => img.getBoundingClientRect().width);
  check(stageWidth >= 380, `Der Entwurf nutzt auf dem Smartphone die volle Breite (${Math.round(stageWidth)} px)`);
  check(/korrekturrunden\s+anzeigenmotive\s+(\d+ von \d+ vereinbarten verbraucht|\d+ vereinbart, \d+ verbraucht)/i.test(await text(cp)), "Vereinbarte und verbrauchte Korrekturrunden stehen über den Entwürfen");
  await snap(cp, "03-portal-offen-phone");

  // Zwei weitere Geräte mit demselben, bald veralteten Stand
  const same = await client.context.newPage();
  const stale = await client.context.newPage();
  await go(same, portalHref);
  await go(stale, portalHref);

  for (const name of names.slice(0, 3)) await choose(cp, name, "Freigeben");
  await choose(cp, last, "Änderung verlangen");
  await cp.click("button:has-text('Prüfen und absenden')");
  await cp.waitForTimeout(400);
  check((await cp.locator(OPEN).count()) === 0 && (await section(cp, last).innerText()).includes("Bitte beschreiben Sie, was wir ändern sollen."), "Änderung ohne Kommentar: Hinweis am Feld, nichts wird abgesendet");
  check(/Korrekturrunde/.test(await section(cp, last).innerText()), "Bei „Änderung verlangen“ steht, was der Wunsch für die Korrekturrunden bedeutet");

  // Stelle im Entwurf markieren: große Ansicht öffnet sich, Tippen setzt die Markierung
  await section(cp, last).locator("button:has-text('Stelle markieren')").first().click();
  await cp.waitForSelector(`${BIG} [aria-label^='Stelle wählen']`);
  await snap(cp, "04-portal-markieren-phone", { fullPage: false });
  const sheet = cp.locator(`${BIG} [aria-label^='Stelle wählen']`);
  const box = await sheet.boundingBox();
  await sheet.tap({ position: { x: box.width * 0.5, y: box.height * 0.75 } });
  await cp.waitForSelector(BIG, { state: "hidden" });
  check((await section(cp, last).innerText()).includes("Stelle markiert"), "Die markierte Stelle wird in die Anmerkung übernommen");
  await section(cp, last).locator("textarea[name=body]").fill(remark);
  await section(cp, last).locator("button:has-text('Anmerkung senden')").click();
  check(await until(cp, () => document.querySelectorAll("section[id^='ergebnis-'] [data-pin]").length === 1), "Die Anmerkung sitzt als Markierung im Entwurf");

  await section(cp, last).locator("textarea[id^='aenderung-']").fill(wish);
  const summary = await sendDecision(cp, { twice: true, picture: "05-portal-zusammenfassung-phone" });
  check((summary.match(/Freigeben/g) || []).length === 3 && summary.includes("Änderung verlangen") && summary.includes(wish), "Zusammenfassung vor dem Absenden: drei freigeben, eines mit Änderungswunsch");
  check(await until(cp, () => /beleg der entscheidung/i.test(document.body.innerText)), "Nach dem Absenden steht der Beleg der Entscheidung");
  const receipt = await text(cp);
  check((receipt.match(/Freigegeben von Ihnen am/g) || []).length === 3 && (receipt.match(/Änderung verlangt von Ihnen am/g) || []).length === 1, "Beleg nennt je Ergebnis Entscheidung, Person und Zeitpunkt");
  check((await cp.locator("input[type=radio]").count()) === 0 && (await cp.locator("button:has-text('Prüfen und absenden')").count()) === 0, "Entschiedenes lässt sich nicht mehr ändern");
  await snap(cp, "06-portal-beleg-phone");

  // Zweites Gerät, dieselbe Entscheidung: nichts wird doppelt festgehalten
  for (const name of names.slice(0, 3)) await choose(same, name, "Freigeben");
  await choose(same, last, "Änderung verlangen");
  await section(same, last).locator("textarea[id^='aenderung-']").fill(wish);
  await sendDecision(same);
  check(await until(same, () => document.body.innerText.includes("bereits festgehalten")), "Dieselbe Entscheidung von einem zweiten Gerät: bereits festgehalten, nichts doppelt");

  // Veralteter Stand mit abweichender Entscheidung: wird abgewiesen
  for (const name of names) await choose(stale, name, "Freigeben");
  await sendDecision(stale);
  check(await until(stale, () => /bereits (abgeschlossen|freigegeben|mit Änderungswunsch zurückgegeben)/.test(document.body.innerText)), "Abweichende Entscheidung auf veraltetem Stand wird abgewiesen");
  check(await until(stale, () => /beleg der entscheidung/i.test(document.body.innerText) && document.body.innerText.includes("Änderung verlangt von Ihnen am")), "Der veraltete Stand zeigt danach die geltende Entscheidung");
  await same.close();
  await stale.close();

  // ── 3. Agentur: Entscheidung sehen, Version 2, interner Kommentar ──────────
  await go(page, requestHref);
  const state = await text(page);
  check(state.includes("3 freigegeben, 1 mit Änderungswunsch"), "Stand der Freigabe: drei freigegeben, eines mit Änderungswunsch");
  const decisions = await page.$$eval("ol li", (items) => items.filter((li) => /Version 1 (freigegeben|mit Änderungswunsch zurückgegeben)/.test(li.textContent || "")).length);
  check(decisions === 4, `Verlauf nennt genau vier Entscheidungen – keine doppelt (${decisions})`);
  check(state.includes("Selin") && state.includes(wish), "Wer entschieden hat und der Kommentar stehen am Ergebnis");
  await snap(page, "07-stand-desktop");
  check((await overflowX(page)).length === 0, "Stand der Freigabe ohne waagerechten Überlauf (1440 px)");

  await go(page, base);
  check(/Runde \d+/.test(await text(page)), "Der Änderungswunsch zählt als Korrekturrunde der Leistung");

  await go(page, `${proofHref[last]}?version=1`);
  const deskV1 = await text(page);
  check(deskV1.includes("Änderung verlangt") && deskV1.includes(remark) && deskV1.includes(wish), "Prüftisch Version 1: Änderungswunsch und markierte Anmerkung der Kundin");
  check((await page.locator("main [data-pin]").count()) === 1, "Die Markierung der Kundin sitzt im Entwurf der Agentur");
  await snap(page, "08-tisch-v1-desktop", { fullPage: false });
  const areas = await page.evaluate(() => {
    const aside = document.querySelector("[data-pruefstand] aside");
    const stage = aside ? aside.previousElementSibling : null;
    const area = (el) => el.getBoundingClientRect().width * el.getBoundingClientRect().height;
    return aside && stage ? [area(stage), area(aside)] : null;
  });
  check(!!areas && areas[0] > areas[1] * 1.5, "Der Entwurf bekommt auf dem Prüftisch die größte Fläche");

  await page.locator("main button:has-text('Version 2 hochladen')").first().click();
  await page.waitForSelector(`${OPEN} form`);
  await attach(page, await picture(lead.context, `${last} V2`, "#1f6a52"));
  await page.fill(`${OPEN} [name=note]`, "Öffnungszeiten größer gesetzt.");
  await page.click(`${OPEN} button[type=submit]:has-text("Version 2 hochladen")`);
  check(await until(page, () => document.body.innerText.includes("Hochgeladen am") && document.body.innerText.includes("Version 3 hochladen")), "Version 2 hochgeladen – sie ist in Arbeit");
  const deskV2 = await text(page);
  check(!deskV2.includes(wish) && deskV2.includes("Noch kein Kommentar zu dieser Version."), "Kommentare bleiben an Version 1 – Version 2 beginnt ohne");
  const v2Src = (await page.locator("[data-pruefstand] img").first().getAttribute("src")) || "";
  const v2Id = (v2Src.split("/datei/")[1] || "").split("?")[0];
  check(!!v2Id && (await status(cp, `/portal/freigaben/${requestId}/datei/${v2Id}`)) === 404, "Die nicht vorgelegte Version 2 ist für die Kundin nicht abrufbar (404)");

  // Interner Kommentar mit Markierung: Klick in den Entwurf
  const image = page.locator("[data-pruefstand] img").first();
  const frame = await image.boundingBox();
  await image.click({ position: { x: frame.width * 0.3, y: frame.height * 0.3 } });
  await page.locator("[data-pruefstand] textarea[name=body]").fill(`Intern: Schriftgröße gegen das Raster prüfen (${stamp}).`);
  await page.click("[data-pruefstand] button:has-text('Kommentar speichern')");
  check(await until(page, () => document.body.innerText.includes("Nur intern") && document.querySelectorAll("[data-pruefstand] [data-pin]").length === 1), "Interner Kommentar mit Markierung gespeichert – bleibt intern");

  await page.click("[data-pruefstand] button:has-text('Als intern geprüft markieren')");
  check(await until(page, () => document.body.innerText.includes("Intern geprüft")), "Version 2 als intern geprüft markiert");

  await page.locator("[data-pruefstand] button:has-text('Zur Freigabe vorlegen')").first().click();
  await page.waitForSelector(`${OPEN} form`);
  const second = `${last} – Version 2`;
  check((await page.inputValue(`${OPEN} [name=title]`)) === second, "Titel der neuen Freigabe nennt Version 2");
  check(await submit(page, "Zur Freigabe vorlegen"), "Version 2 braucht eine eigene Freigabe – vorgelegt");

  // ── 4. Kundin: Version 1 ansehen, vergleichen, Version 2 freigeben ─────────
  await go(cp, "/portal");
  const nextPoint = cp.locator("a", { hasText: second }).first();
  check((await nextPoint.count()) > 0, "Die neue Version erscheint als eigener offener Punkt");
  const secondHref = (await nextPoint.getAttribute("href").catch(() => "")) || "";
  await go(cp, secondHref);
  const v2Page = await text(cp);
  check(!v2Page.includes("Intern:") && (await cp.locator("section[id^='ergebnis-'] [data-pin]").count()) === 0, "Interne Kommentare sieht die Kundin nicht");
  check(/frühere versionen\s+version 1\s+änderung verlangt/i.test(v2Page), "Version 1 mit ihrer Entscheidung bleibt abrufbar");
  await cp.locator("a:has-text('Vergleichen')").first().click();
  check(await until(cp, () => location.search.includes("vergleich=") && !!document.querySelector("section[aria-label='Version 1']")), "Version 1 und Version 2 lassen sich vergleichen");
  await cp.locator("[aria-label='Gezeigte Version'] button:has-text('Version 1')").click();
  check(await until(cp, (wishText) => (document.querySelector("section[aria-label='Version 1']")?.innerText || "").includes(wishText), wish), "Im Vergleich stehen die Anmerkungen bei ihrer Version");
  await snap(cp, "09-portal-vergleich-phone");
  check((await overflowX(cp)).length === 0, "Vergleich ohne waagerechten Überlauf (390 px)");
  await cp.locator("a:has-text('Vergleich beenden')").first().click();
  await until(cp, () => !location.search.includes("vergleich="));
  // Die vereinbarte Korrekturrunde ist verbraucht: Hinweis vor einer weiteren Änderung
  await choose(cp, last, "Änderung verlangen");
  check((await section(cp, last).innerText()).includes("kann zusätzlich berechnet werden"), "Vereinbarte Korrekturrunden verbraucht: Hinweis auf die zusätzliche Runde vor der Entscheidung");
  await section(cp, last).locator("[role=radiogroup]").scrollIntoViewIfNeeded();
  await snap(cp, "10-portal-zusatzrunde-phone", { fullPage: false });
  await choose(cp, last, "Freigeben");
  await sendDecision(cp);
  check(await until(cp, () => document.body.innerText.includes("Freigegeben von Ihnen am") && document.body.innerText.includes("Gilt für Version 2")), "Version 2 freigegeben – der Beleg nennt die Version");
  await snap(cp, "11-portal-v2-beleg-phone");
  await go(cp, portalHref);
  const firstAgain = await section(cp, last).innerText();
  check(firstAgain.includes("Änderung verlangt") && firstAgain.includes("Gilt für Version 1") && firstAgain.includes("Version 2"), "Die erste Freigabe behält die Entscheidung zu Version 1 und verweist auf Version 2");
  const v1Src = (await section(cp, last).locator("img").first().getAttribute("src")) || "";

  // ── 5. Agentur: beide Entscheidungen sind nachvollziehbar ──────────────────
  await go(page, `${proofHref[last]}?version=1`);
  const traceV1 = await text(page);
  await go(page, `${proofHref[last]}?version=2`);
  const traceV2 = await text(page);
  check(/Änderung verlangt[\s\S]*Selin/.test(traceV1) && /Freigegeben[\s\S]*Selin/.test(traceV2) && !traceV2.includes(wish), "Änderung an Version 1 und Freigabe von Version 2 stehen je an ihrer Version – mit Person und Zeitpunkt");
  await go(page, `${proofHref[last]}?version=2&vergleich=1`);
  check((await page.locator("main section[aria-label^='Version']").count()) === 2, "Agentur vergleicht Version 1 und Version 2 nebeneinander");
  await snap(page, "12-vergleich-desktop", { fullPage: false });
  await go(page, base);
  check((await overflowX(page)).length === 0, "Übersicht nach dem Ablauf ohne Überlauf (1440 px)");

  // Smartphone-Ansichten der Agentur
  const phone = await open({ user: LEAD, viewport: "phone" });
  for (const [label, url] of [["Übersicht", base], ["Stand der Freigabe", requestHref], ["Vergleich", `${proofHref[last]}?version=2&vergleich=1`], ["Prüftisch", `${proofHref[last]}?version=1`]]) {
    await go(phone.page, url);
    check((await overflowX(phone.page)).length === 0, `${label} der Agentur ohne waagerechten Überlauf (390 px)`);
  }
  await snap(phone.page, "13-tisch-phone");
  await phone.close();

  // ── 6. Demodaten AU-2026-0002: Version 1 Änderung, Version 2 freigegeben ───
  const order2 = await findOrder(page, "AU-2026-0002");
  await go(page, `${order2}/freigaben`);
  const links2 = await page.$$eval("main a[href*='/freigaben/']", (links) => links.map((a) => [a.getAttribute("href"), (a.textContent || "").trim()]).filter(([href]) => /\/freigaben\/[^/]+$/.test(href)));
  const idOf = (title) => ((links2.find(([, label]) => label === title) || [])[0] || "").split("/").pop();
  const first2 = idOf("Design der Startseite");
  const second2 = idOf("Design der Startseite – Version 2");
  const open2 = idOf("Unterseite Leistungen – Version 2");
  check(!!first2 && !!second2, "AU-2026-0002: beide Freigaben zum Design der Startseite stehen in der Akte");
  const owner = await open({ user: CLIENT_2, viewport: "phone" });
  if (first2 && second2) {
    await go(owner.page, `/portal/freigaben/${first2}`);
    const one = await text(owner.page);
    check(one.includes("Änderung verlangt von Ihnen am") && one.includes("Gilt für Version 1"), "Portal: Änderung an Designversion 1 steht als eigener Beleg");
    await snap(owner.page, "14-portal-startseite-v1-phone");
    await go(owner.page, `/portal/freigaben/${second2}`);
    const two = await text(owner.page);
    check(two.includes("Freigegeben von Ihnen am") && two.includes("Gilt für Version 2") && /frühere versionen\s+version 1\s+änderung verlangt/i.test(two), "Portal: Freigabe von Designversion 2 steht als eigener Beleg – Version 1 bleibt abrufbar");
    check((await overflowX(owner.page)).length === 0, "Beleg ohne waagerechten Überlauf (390 px)");
    await snap(owner.page, "15-portal-startseite-v2-phone");
  }
  await go(owner.page, "/portal/freigaben");
  check((await text(owner.page)).includes("Entschieden") && (await overflowX(owner.page)).length === 0, "Portal: Liste aller Freigaben mit offenen und entschiedenen");
  await snap(owner.page, "16-portal-liste-phone");
  await owner.close();

  // ── 7. Rechte ───────────────────────────────────────────────────────────────
  const reader = await open({ user: READER, viewport: "phone" });
  const readerTarget = open2 || second2;
  const readerResponse = await go(reader.page, `/portal/freigaben/${readerTarget}`);
  check(readerResponse.status() === 200 && (await reader.page.locator("section[id^='ergebnis-'] img").count()) > 0, "Kontakt ohne Freigaberecht sieht die Freigabe und den Entwurf");
  check((await reader.page.locator("input[type=radio]").count()) === 0 && (await reader.page.locator("button:has-text('Prüfen und absenden')").count()) === 0 && (await reader.page.locator("button:has-text('Anmerkung schreiben')").count()) === 0, "Kontakt ohne Freigaberecht kann nicht entscheiden oder anmerken");
  await snap(reader.page, "17-portal-ohne-recht-phone");
  check((await status(reader.page, portalHref)) === 404, "Kontakt eines anderen Kunden: Freigabe nicht gefunden (404)");
  await reader.close();

  const stranger = await open({ user: STRANGER, viewport: "phone" });
  check((await go(stranger.page, portalHref)).status() === 404, "Fremder Kunde erreicht die Freigabe nicht (404)");
  check(!!v1Src && (await status(stranger.page, v1Src)) === 404, "Fremder Kunde erreicht die Datei des Entwurfs nicht (404)");
  check(!!first2 && (await status(stranger.page, `/portal/freigaben/${first2}`)) === 404, "Fremder Kunde erreicht auch keine Freigabe von AU-2026-0002 (404)");
  await stranger.close();

  const internalFile = `${base}/datei/${v2Id}`;
  check((await status(cp, internalFile)) === 404, "Kundin erreicht die interne Dateiadresse nicht (404)");
  const anonymous = await open({});
  check((await status(anonymous.page, v1Src)) === 401 && (await status(anonymous.page, internalFile)) === 401, "Ohne Anmeldung keine Datei (401)");
  await anonymous.close();

  const freelancer = await open({ user: FREELANCER });
  check((await go(freelancer.page, base)).status() === 404 && (await status(freelancer.page, requestHref)) === 404 && (await status(freelancer.page, `${proofHref[last]}?version=2`)) === 404 && (await status(freelancer.page, internalFile)) === 404, "Freie Mitarbeit ohne Zuweisung: Freigaben, Prüftisch und Datei des Auftrags nicht gefunden (404)");
  await freelancer.close();

  const accounting = await open({ user: ACCOUNTING });
  const accountingResponse = await go(accounting.page, base);
  check(accountingResponse.status() === 200 && (await text(accounting.page)).includes(names[0]) && (await accounting.page.locator("main button:has-text('Ergebnis anlegen'), main button:has-text('Zur Freigabe vorlegen'), main button:has-text('Neue Version'), main button:has-text('Als Kulanz werten')").count()) === 0, "Buchhaltung (ohne „Freigaben einholen“) sieht die Freigaben, kann aber nichts vorlegen");
  await go(accounting.page, `${proofHref[last]}?version=2`);
  check((await accounting.page.locator("main button:has-text('hochladen'), main button:has-text('Zur Freigabe vorlegen'), main button:has-text('Erledigt')").count()) === 0, "Buchhaltung sieht den Prüftisch ohne Schaltflächen zum Vorlegen oder Erledigen");
  await accounting.close();

  const errors = [...lead.errors, ...client.errors].filter((message) => !/favicon|Failed to load resource/.test(message));
  check(errors.length === 0, `Keine Fehler in der Browserkonsole${errors.length ? `: ${errors.slice(0, 3).join(" | ")}` : ""}`);

  await client.close();
  await lead.close();

  console.log(failures.length ? `\n${failures.length} Prüfung(en) fehlgeschlagen.` : "\nAlle Prüfungen bestanden.");
  process.exit(failures.length ? 1 : 0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
