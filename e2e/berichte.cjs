// Berichte und Agenturauswertung im Browser.
//   E2E_BASE=http://localhost:3000 node e2e/berichte.cjs [bildordner]
// Erwartet frische Demodaten (`npm run db:seed`): Die Projektleitung legt für AU-2026-0002 einen
// Monatsbericht (November 2026) an, füllt ihn, trägt ein Ereignis ein und veröffentlicht ihn; die
// Kundin liest ihn auf dem Smartphone; dazu Rechte von Mitarbeit, Buchhaltung und fremdem Kunden.
const path = require("node:path");
const { BASE, open, go, shot, overflowX } = require("./lib.cjs");

const OUT = process.argv[2] || null;
const failures = [];
const check = (ok, text) => {
  console.log(`${ok ? "ok  " : "FEHL"} ${text}`);
  if (!ok) failures.push(text);
};
const snap = async (page, name) => {
  if (OUT) await shot(page, path.join(OUT, `w18-${name}.png`));
  const over = await overflowX(page);
  check(over.length === 0, `kein waagerechter Überlauf: ${name}${over.length ? " – " + over[0] : ""}`);
};
const text = (page, selector = "main") => page.locator(selector).first().innerText();

async function dialog(page, trigger, fill, submit) {
  await page.locator(`button:has-text("${trigger}")`).first().click();
  const d = page.locator("dialog.dialog[open]");
  await d.waitFor();
  if (fill) await fill(d);
  await d.locator(`button[type=submit]:has-text("${submit}")`).click();
  try {
    await page.waitForSelector("dialog.dialog[open]", { state: "detached", timeout: 15000 });
    await page.waitForTimeout(700);
    return true;
  } catch {
    console.log("     Meldung:", ((await d.locator("[role=alert]").first().textContent().catch(() => "")) || "").trim());
    await page.keyboard.press("Escape");
    return false;
  }
}

(async () => {
  // ── Projektleitung: Bericht anlegen, füllen, Ereignis, Kundensicht, veröffentlichen ──
  let s = await open({ user: "projektleitung@shield-digital.example" });
  let page = s.page;
  await go(page, "/berichte");
  await snap(page, "liste");
  check((await text(page)).includes("Betreuungsmonat"), "Liste zeigt die Berichtszeiträume der Betreuungsmonate");
  await page.locator('button:has-text("Bericht anlegen")').first().click();
  const d = page.locator("dialog.dialog[open]");
  await d.waitFor();
  check(await d.locator("select[name=orderId]").evaluate((el) => el === document.activeElement), "Dialog fokussiert die Auftragswahl");
  await d.locator("select[name=orderId]").selectOption({ label: await d.locator("select[name=orderId] option", { hasText: "AU-2026-0002" }).first().innerText() });
  await d.locator("input[name=periodStart]").fill("2026-11-01");
  await d.locator("input[name=periodEnd]").fill("2026-11-30");
  await d.locator("input[name=title]").fill("Monatsbericht November 2026 – Lindgrün");
  await d.locator("button[type=submit]").click();
  await page.waitForURL(/\/berichte\/c[a-z0-9]+$/, { timeout: 15000 });
  const reportUrl = new URL(page.url()).pathname;
  const reportId = reportUrl.split("/").pop();
  let body = await text(page);
  check(body.includes("Google Ads") && body.includes("Datenstand") && body.includes("CSV-Import"), "Kennzahlen nennen Quelle und Datenstand");
  // Für Lindgrün liegen seit dem 17.09.2026 von Hand gepflegte Website-Tageswerte vor: Im November
  // erscheinen sie mit Quelle, nichts fehlt. Der August liegt vor allen Tageswerten des Auftrags.
  check(body.includes("Website") && body.includes("von Hand gepflegt") && !body.includes("keine Messwerte"), "Website-Werte des Zeitraums stehen mit Quelle am Bericht");
  await go(page, "/berichte");
  await page.locator('button:has-text("Bericht anlegen")').first().click();
  await d.waitFor();
  await d.locator("select[name=orderId]").selectOption({ label: await d.locator("select[name=orderId] option", { hasText: "AU-2026-0002" }).first().innerText() });
  await d.locator("input[name=periodStart]").fill("2026-08-01");
  await d.locator("input[name=periodEnd]").fill("2026-08-31");
  await d.locator("input[name=title]").fill("Monatsbericht August 2026 – Lindgrün");
  await d.locator("button[type=submit]").click();
  await page.waitForURL((u) => /\/berichte\/c[a-z0-9]+$/.test(u.pathname) && u.pathname !== reportUrl, { timeout: 15000 });
  const emptyBody = await text(page);
  const gap = page.locator("[data-platform-missing=WEBSITE]");
  check((await gap.count()) === 1 && (await gap.innerText()).includes("keine Messwerte") && !emptyBody.includes("Sitzungen") && !emptyBody.includes("von Hand gepflegt"), "fehlende Website-Werte bleiben leer und sind benannt");
  await go(page, reportUrl);
  check((await page.locator("[data-hinweis=zuschreibung]").count()) === 1, "Hinweis auf Überschneidung zugeschriebener Conversions");

  await page.locator('button:has-text("Leere Abschnitte aus Projektdaten füllen")').click();
  await page.waitForTimeout(2500);
  const work = await page.locator("textarea[name=workDone]").inputValue();
  check(work.length > 20 && !/€/.test(work), "geleistete Arbeit aus Projektdaten, ohne Beträge");
  check((await text(page, "aside")).includes("Nachtrag NT-2026-001"), "offene Entscheidungen des Kunden stehen am Bericht");
  await page.locator("textarea[name=insights]").fill("Die Suchkampagne „Gartenbau Bonn“ bringt die meisten Anfragen.");
  await page.locator('button[type=submit]:has-text("Entwurf speichern")').click();
  await page.waitForTimeout(2000);
  check(await dialog(page, "Ereignis eintragen", async (dl) => {
    await dl.locator("input[name=date]").fill("2026-11-10");
    await dl.locator("select[name=kind]").selectOption("Budget");
    await dl.locator("input[name=title]").fill("Tagesbudget angehoben");
  }, "Ereignis eintragen"), "Ereignis eingetragen");
  check((await text(page)).includes("Tagesbudget angehoben"), "Ereignis im Verlauf markiert");
  await snap(page, "entwurf");

  await go(page, `${reportUrl}?ansicht=kunde`);
  check((await text(page)).includes("Vorschau der Kundensicht"), "Vorschau der Kundensicht");
  await snap(page, "vorschau");
  await go(page, reportUrl);
  check(await dialog(page, "Bericht veröffentlichen", async (dl) => dl.locator("input[name=confirm]").check(), "Jetzt veröffentlichen"), "Bericht bewusst veröffentlicht");
  body = await text(page);
  check(body.includes("Der Stand ist festgehalten") && (await page.locator("textarea").count()) === 0, "veröffentlichter Bericht ist nicht mehr bearbeitbar");
  await snap(page, "veroeffentlicht");
  let res = await page.request.get(`${BASE}/api/dokumente/bericht/${reportId}`);
  check(res.status() === 200 && (await res.body()).subarray(0, 4).toString() === "%PDF", "PDF für die Projektleitung");

  // Wochenupdate vorbereiten
  await go(page, "/berichte/updates");
  await page.locator('button:has-text("Update vorbereiten")').first().click();
  const du = page.locator("dialog.dialog[open]");
  await du.waitFor();
  await du.locator("select[name=orderId]").selectOption({ label: await du.locator("select[name=orderId] option", { hasText: "AU-2026-0002" }).first().innerText() });
  await du.locator("button[type=submit]").click();
  await page.waitForURL(/\/berichte\/updates\/c[a-z0-9]+$/, { timeout: 15000 });
  const updateBody = await page.locator("textarea[name=body]").inputValue();
  check(/Wartet auf Sie:/.test(updateBody), "Wochenupdate aus Projektdaten vorbereitet (wartet auf den Kunden)");
  await snap(page, "update");
  await go(page, "/berichte/updates");
  check((await text(page)).includes("Wochenupdate"), "Entwurf steht in der Übersicht");
  await s.browser.close();

  // ── Kundin auf dem Smartphone ──
  s = await open({ user: "m.hofstetter@lindgruen-gartenbau.example", viewport: "phone" });
  page = s.page;
  await go(page, "/portal/berichte");
  check((await text(page, "body")).includes("Monatsbericht November 2026"), "Portal listet den veröffentlichten Bericht");
  check(!(await text(page, "body")).includes("Dezember 2026"), "Portal zeigt keine Entwürfe");
  await snap(page, "portal-liste");
  await go(page, `/portal/berichte/${reportId}`);
  body = await text(page, "body");
  check(body.includes("Tagesbudget angehoben") && body.includes("bei Veröffentlichung festgehalten"), "Kundin liest Bericht mit Ereignis und festem Datenstand");
  const decision = page.locator("[data-entscheidungen=offen] a").first();
  check((await decision.count()) === 1 && /\/portal\//.test(await decision.getAttribute("href")), "Entscheidung führt zur Handlung im Portal");
  await snap(page, "portal-bericht");
  res = await page.request.get(`${BASE}/api/dokumente/bericht/${reportId}`);
  check(res.status() === 200, "PDF für die Kundin");
  await s.browser.close();

  // ── Fremder Kunde ──
  s = await open({ user: "selin@roesterei-morgenrot.example", viewport: "phone" });
  page = s.page;
  let r = await page.goto(`${BASE}/portal/berichte/${reportId}`);
  check(r.status() === 404, "fremder Kunde: Bericht 404");
  res = await page.request.get(`${BASE}/api/dokumente/bericht/${reportId}`);
  check(res.status() === 404, "fremder Kunde: PDF 404");
  await s.browser.close();

  // ── Agenturauswertung: Inhaberin, Buchhaltung, Mitarbeit ──
  s = await open({ user: "inhaberin@shield-digital.example" });
  page = s.page;
  // Belege des Jahres 2026 ohne Entwurf: RE-2026-0001 bis -0010 samt Gutschrift RK-2026-0001 und
  // Storno RK-2026-0002 (hebt RE-2026-0010 auf) – netto 6.495,00 €, kein Werbebudget berechnet.
  await go(page, "/berichte/agentur?von=2026-01-01&bis=2026-12-04");
  body = await text(page);
  check(/Umsatz\s+aus 12 Belegen\s+6\.495,00/.test(body) && body.includes("Deckungsbeitrag") && body.includes("keines berechnet"), "Inhaberin: Umsatz 6.495,00 € aus 12 Belegen ohne Werbebudget, Deckungsbeitrag");
  await snap(page, "agentur");
  await page.locator('a[href*="zeige=umsatz"]').first().click();
  await page.waitForSelector("#vorgaenge");
  body = await text(page, "#vorgaenge");
  check(body.includes("RE-2026-0003") && body.includes("RE-2026-0008"), "Sprung vom Umsatz zu den Belegpositionen");
  await page.locator('a[href*="zeige=zeiten"][href*="person="]').first().click();
  await page.waitForURL(/person=/);
  check((await text(page, "#vorgaenge")).includes("Zeiteinträge"), "Sprung von der Auslastung zu den Zeiteinträgen");
  await snap(page, "agentur-vorgaenge");
  await s.browser.close();

  s = await open({ user: "inhaberin@shield-digital.example", viewport: "phone" });
  await go(s.page, "/berichte/agentur");
  await snap(s.page, "agentur-phone");
  await go(s.page, reportUrl);
  await snap(s.page, "veroeffentlicht-phone");
  await s.browser.close();

  s = await open({ user: "buchhaltung@shield-digital.example" });
  page = s.page;
  r = await page.goto(`${BASE}/berichte`);
  check(/\/berichte\/agentur/.test(page.url()) && (await text(page)).includes("Umsatz"), "Buchhaltung landet in der Agenturauswertung");
  r = await page.goto(`${BASE}${reportUrl}`);
  check(r.status() === 403, "Buchhaltung: Kundenbericht 403");
  await s.browser.close();

  s = await open({ user: "mitarbeit@shield-digital.example" });
  page = s.page;
  r = await page.goto(`${BASE}/berichte/agentur`);
  check(r.status() === 403, "Mitarbeit: Agenturauswertung 403");
  const draftHref = await (async () => {
    await go(page, "/berichte?zustand=entwurf");
    return page.locator("main ul a[href^='/berichte/c']").first().getAttribute("href");
  })();
  await go(page, draftHref);
  check((await page.locator('button:has-text("Bericht veröffentlichen")').count()) === 0 && (await text(page)).includes("Projektleitung"), "Mitarbeit bearbeitet Entwürfe, veröffentlicht aber nicht");
  await s.browser.close();

  console.log(failures.length ? `\n${failures.length} Fehler` : "\nAlles in Ordnung");
  process.exit(failures.length ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
