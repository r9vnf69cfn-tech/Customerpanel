// Auftragsakte: Material, Dateien, Verlauf.
//   node e2e/material.cjs
// Spielt die Abnahme „Vom Hinweis in Heute zur Anforderung“ durch: Der Hinweis „Für den Launch
// fehlt das Logo.“ öffnet genau diese Materialanforderung; nach geprüftem Upload verschwindet
// genau diese Blockierung. Danach: Erinnerung, Zugang ohne Passwort, Rückfrage, Dateiablage
// (veröffentlichen, Downloadlink, zurücknehmen), Verlauf und die Rechte der Rollen.
//
// Die Prüfung verändert die Demodaten (das Logo ist danach geprüft). Vor einem zweiten Lauf
// die Demodaten neu aufbauen: npm run db:seed
const { BASE, open, go, shot, overflowX } = require("./lib.cjs");

const LEAD = "projektleitung@shield-digital.example";
const STAFF = "mitarbeit@shield-digital.example";
const FREELANCER = "freelancer@shield-digital.example";
const CLIENT = "m.hofstetter@lindgruen-gartenbau.example";
const LOGO = "Für den Launch fehlt das Logo.";
const OTHERS = ["Für den Launch fehlen die Angaben für Impressum und Datenschutz.", "Für den Launch fehlt der Zugang zur Domainverwaltung."];

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 40"><rect width="120" height="40" fill="#2f6b3c"/></svg>');

const failures = [];
const check = (ok, text) => {
  console.log(`${ok ? "ok  " : "FEHL"} ${text}`);
  if (!ok) failures.push(text);
};

const OPEN = "dialog.dialog[open]";
const text = (page, selector = "main") => page.locator(selector).first().innerText();
const readiness = (page) => page.locator("aside", { hasText: "Startbereitschaft" }).first().innerText();
const marked = (page) => page.$$eval("[data-hash-target]", (els) => els.map((el) => el.id));

/** Sendet den offenen Dialog ab. Bleibt er offen, steht die Meldung im Protokoll. */
async function submit(page, button) {
  await page.click(`${OPEN} button[type=submit]:has-text("${button}")`);
  try {
    await page.waitForSelector(OPEN, { state: "detached", timeout: 15000 });
    return true;
  } catch {
    console.log("     Meldung:", ((await page.locator(`${OPEN} [role=alert]`).first().textContent().catch(() => "")) || "").trim());
    await page.keyboard.press("Escape");
    return false;
  }
}

/** Wählt Dateien im offenen Dialog und wartet, bis sie übertragen sind. */
async function attach(page, files) {
  await page.locator(`${OPEN} input[type=file]`).setInputFiles(files);
  await page.waitForFunction((n) => document.querySelectorAll("dialog.dialog[open] li input[type=hidden]").length >= n && !document.querySelector("dialog.dialog[open] input[name='__uploading']"), files.length, { timeout: 20000 });
}

const until = (page, fn, arg) => page.waitForFunction(fn, arg, { timeout: 15000 }).then(() => true, () => false);

(async () => {
  const stamp = Date.now().toString(36);
  const lead = await open({ user: LEAD });
  const page = lead.page;
  // Rückfragen des Browsers („… veröffentlichen?“) werden bewusst bestätigt.
  page.on("dialog", (dialog) => dialog.accept());

  // ── Abnahme: von „Heute“ zur Anforderung ───────────────────────────────────
  await go(page, "/heute");
  const sentence = page.locator(`a:has-text("${LOGO}")`).first();
  if ((await sentence.count()) === 0) {
    console.log(`Der Hinweis „${LOGO}“ steht nicht in „Heute“ – die Demodaten sind nicht im Ausgangszustand.\nBitte neu aufbauen (npm run db:seed) und die Prüfung wiederholen.`);
    await lead.close();
    process.exit(2);
  }
  const target = /^\/auftraege\/([^/]+)\/material#(material-.+)$/.exec((await sentence.getAttribute("href")) || "");
  check(!!target, "Der Hinweis in „Heute“ zeigt auf eine Materialanforderung");
  if (!target) process.exit(1);
  const [, orderId, anchor] = target;
  const base = `/auftraege/${orderId}`;
  await sentence.click();
  check(await until(page, (hash) => location.pathname.endsWith("/material") && location.hash === hash && !!document.querySelector("[data-hash-target]"), `#${anchor}`), "Der Hinweis öffnet den Reiter „Material“ an der Anforderung");
  check((await marked(page)).join() === anchor, "Hervorgehoben ist genau diese eine Anforderung");
  const row = page.locator(`[id="${anchor}"]`);
  const rowText = await row.innerText();
  check(rowText.includes("Logo") && rowText.includes("Ersatz angefordert"), "Sie ist das Logo im Zustand „Ersatz angefordert“ – mit dem Grund für den Kunden");
  check(await row.evaluate((el) => el.getBoundingClientRect().top >= 0 && el.getBoundingClientRect().top < window.innerHeight), "Die Anforderung steht im sichtbaren Bereich");
  await shot(page, "material-sprungziel", { fullPage: false });

  await row.locator('button:has-text("Datei hinzufügen")').click();
  await attach(page, [{ name: `logo-lindgruen-${stamp}.svg`, mimeType: "image/svg+xml", buffer: SVG }]);
  await page.fill(`${OPEN} [name=note]`, "Per E-Mail von Frau Hofstetter, als Vektordatei.");
  check(await submit(page, "Zur Anforderung legen"), "Logo zur Anforderung hochgeladen");
  check(await until(page, (id) => (document.getElementById(id)?.innerText || "").includes("Eingegangen"), anchor), "Die Anforderung gilt als eingegangen und wartet auf die Prüfung");
  await go(page, "/heute");
  check(!(await text(page)).includes("Logo ist ungeeignet"), "Vor der Prüfung: „Heute“ nennt das Logo nicht mehr als ungeeignet");

  await go(page, `${base}/material#${anchor}`);
  await row.locator('button:has-text("Als geeignet prüfen")').click();
  check(await until(page, (id) => (document.getElementById(id)?.innerText || "").includes("Geprüft"), anchor), "Als geeignet geprüft");
  await go(page, "/heute");
  const today = await text(page);
  check(!today.includes(LOGO), `„${LOGO}“ ist aus „Heute“ verschwunden`);
  for (const other of OTHERS) check(today.includes(other), `Unberührt bleibt: „${other}“`);

  // ── Erinnerung: nur Offenes, höchstens einmal am Tag ───────────────────────
  await go(page, `${base}/material`);
  check(!(await readiness(page)).includes("Logo"), "Die Startbereitschaft nennt das Logo nicht mehr als fehlend");
  await page.click('button:has-text("An offene Punkte erinnern")');
  const reminder = await text(page, OPEN);
  check(reminder.includes("Angaben für Impressum und Datenschutz") && !reminder.includes("Logo") && !reminder.includes("Fotos von Team"), "Die Erinnerung nennt nur, was noch offen ist");
  check(reminder.includes("Testbetrieb"), "Im Testbetrieb ist gesagt, dass die Nachricht im Testpostfach bleibt");
  check(await submit(page, "Erinnerung senden"), "Erinnerung gesendet");
  await page.waitForTimeout(600);
  await page.click('button:has-text("An offene Punkte erinnern")');
  check((await text(page, OPEN)).includes("Heute wurde bereits erinnert") && (await page.locator(`${OPEN} button[type=submit]`).isDisabled()), "Eine zweite Erinnerung am selben Tag ist gesperrt");
  await page.keyboard.press("Escape");

  // ── Zugang: Sprungziel, kein Passwort ──────────────────────────────────────
  const accessId = await page.locator("[id^='zugang-']", { hasText: "Zugang zur Domainverwaltung" }).first().getAttribute("id");
  await go(page, `${base}/material#${accessId}`);
  check((await marked(page)).join() === accessId, "Sprungziel „Zugang zur Domainverwaltung“ ist hervorgehoben");
  check((await page.locator("input[type=password]").count()) === 0, "Nirgends ein Passwortfeld");
  await page.locator(`[id="${accessId}"] button:has-text("Stand ändern")`).click();
  await page.fill(`${OPEN} [name=notes]`, "Login admin, Passwort: Sommer2026!");
  await page.click(`${OPEN} button[type=submit]:has-text("Stand speichern")`);
  check(await until(page, () => /Passwörter werden hier nicht gespeichert/.test(document.querySelector("dialog.dialog[open]")?.innerText || "")), "Ein eingetragenes Passwort wird abgelehnt");
  await page.keyboard.press("Escape");
  await go(page, `${base}/material#${accessId}`);
  check(!(await text(page)).includes("Sommer2026"), "Das Passwort steht nach dem Neuladen nirgends");

  // ── Rückfrage: Sprungziel, Antwort festhalten ──────────────────────────────
  const queryId = await page.locator("[id^='rueckfrage-']", { hasText: "Teamfoto" }).first().getAttribute("id");
  await go(page, `${base}/material#${queryId}`);
  check((await marked(page)).join() === queryId, "Sprungziel „Rückfrage Teamfoto“ ist hervorgehoben");
  await page.locator(`[id="${queryId}"] button:has-text("Antwort eintragen")`).click();
  await page.fill(`${OPEN} [name=answer]`, "Herr Reuter am Telefon: Gruppenbild verwenden, das Teamfoto folgt im März.");
  check(await submit(page, "Antwort festhalten"), "Antwort des Kunden festgehalten");
  check(await until(page, (id) => (document.getElementById(id)?.innerText || "").includes("Beantwortet"), queryId), "Die Rückfrage ist beantwortet");
  check(!(await readiness(page)).includes("Teamfoto"), "Die beantwortete Rückfrage hält nichts mehr auf");

  // ── Dateien: intern, veröffentlichen, Downloadlink, zurücknehmen ───────────
  const client = await open({ user: CLIENT });
  const anon = await open({});
  await go(page, `${base}/dateien`);
  const list = await text(page);
  check(!/RE-\d{4}-\d+|\.xml\b/i.test(list), "In der Ablage stehen keine Rechnungen");
  const fileName = `startseite-${stamp}.png`;
  await page.click('button:has-text("Dateien hochladen")');
  await page.selectOption(`${OPEN} [name=category]`, "DESIGN");
  await attach(page, [{ name: fileName, mimeType: "image/png", buffer: PNG }, { name: `notizen-${stamp}.txt`, mimeType: "text/plain", buffer: Buffer.from("Notizen zum Termin") }]);
  check(await submit(page, "Dateien ablegen"), "Zwei Dateien abgelegt");
  // Der Name führt in die Akte der Datei (das Vorschaubild daneben öffnet die Datei selbst).
  await page.locator(`main a[href*="datei="]:has-text("${fileName}")`).first().click();
  check(await until(page, () => new URLSearchParams(location.search).has("datei") && !!document.querySelector('section[aria-label="Sichtbarkeit"]')), "Die Datei öffnet sich mit Vorschau und Angaben");
  const fileId = new URL(page.url()).searchParams.get("datei");
  const visibility = () => text(page, 'section[aria-label="Sichtbarkeit"]');
  check((await visibility()).includes("Der Kunde sieht diese Datei nicht."), "Neu abgelegte Dateien sind intern");
  const asClient = async () => (await client.page.request.get(`${BASE}/api/dateien/${fileId}`, { maxRedirects: 0 })).status();
  check([403, 404].includes(await asClient()), "Der Kundenkontakt erhält die interne Datei nicht");
  check((await anon.page.request.get(`${BASE}/api/dateien/${fileId}`, { maxRedirects: 0 })).status() !== 200, "Ohne Anmeldung gibt es die Datei nicht");

  await page.click('button:has-text("Für Kunden veröffentlichen")');
  check(await until(page, () => (document.querySelector('section[aria-label="Sichtbarkeit"]')?.innerText || "").includes("Für den Kunden sichtbar")), "Bewusst veröffentlicht");
  check(/Veröffentlicht am .* von Jonas Meier/.test(await visibility()), "Es steht dabei, wer wann veröffentlicht hat");
  check((await asClient()) === 200, "Der Kundenkontakt des Auftrags erhält die veröffentlichte Datei");
  await shot(page, "dateien-veroeffentlicht");

  await page.click('section[aria-label="Downloadlinks"] button:has-text("Downloadlink erstellen")');
  await page.click(`${OPEN} button[type=submit]:has-text("Downloadlink erstellen")`);
  await page.waitForSelector("#grant-url", { timeout: 15000 });
  const url = await page.inputValue("#grant-url");
  check(/\/download\/[\w-]{30,}$/.test(url), "Der Downloadlink wird einmal angezeigt");
  await page.keyboard.press("Escape");
  await go(anon.page, url);
  check((await text(anon.page, "body")).includes(fileName), "Die Downloadseite nennt die Datei – ohne Anmeldung");
  await shot(anon.page, "download-seite");
  const [download] = await Promise.all([anon.page.waitForEvent("download", { timeout: 15000 }), anon.page.click('button:has-text("Datei herunterladen")')]);
  check(download.suggestedFilename() === fileName, "Der Abruf liefert die Datei");
  await go(page, `${base}/dateien?datei=${fileId}`);
  check((await text(page, 'section[aria-label="Downloadlinks"]')).includes("1 von 5"), "Der Abruf ist gezählt (1 von 5)");
  await page.click('section[aria-label="Downloadlinks"] button:has-text("Widerrufen")');
  check(await until(page, () => /Widerrufen/.test(document.querySelector('section[aria-label="Downloadlinks"] li')?.innerText || "") && !document.querySelector('section[aria-label="Downloadlinks"] li button')), "Downloadlink widerrufen");
  await go(anon.page, url);
  const revoked = await text(anon.page, "body");
  check(/widerrufen|nicht mehr/i.test(revoked) && (await anon.page.locator('button:has-text("Datei herunterladen")').count()) === 0, "Der widerrufene Link bietet keinen Abruf mehr an");
  check((await anon.page.request.post(url.replace("/download/", "/api/dateien/freigabe/"), { maxRedirects: 0 })).status() === 303, "Auch der direkte Abruf liefert nichts");

  await page.click('button:has-text("Veröffentlichung zurücknehmen")');
  check(await until(page, () => (document.querySelector('section[aria-label="Sichtbarkeit"]')?.innerText || "").includes("Der Kunde sieht diese Datei nicht.")), "Veröffentlichung zurückgenommen");
  check([403, 404].includes(await asClient()), "Der Kundenkontakt erhält die Datei danach nicht mehr");
  const log = await text(page, 'section[aria-label="Protokoll"]');
  check(log.includes("Für den Kunden veröffentlicht") && log.includes("Veröffentlichung zurückgenommen") && log.includes("Downloadlink widerrufen"), "Jeder Schritt steht im Protokoll der Datei");

  await page.click('button:has-text("Neue Version")');
  await attach(page, [{ name: `startseite-neu-${stamp}.png`, mimeType: "image/png", buffer: PNG }]);
  check(await submit(page, "Als neue Version ablegen"), "Neue Version abgelegt");
  check(await until(page, () => /Version 2/.test(document.querySelector('section[aria-label="Versionen"]')?.innerText || "")), "Beide Fassungen sind abrufbar (Version 1 und 2)");

  // ── Verlauf: Eintrag, Filter, bewusst sichtbar machen ──────────────────────
  await go(page, `${base}/verlauf`);
  const decision = `Kontaktformular bleibt einspaltig ${stamp}`;
  await page.click('button:has-text("Eintrag schreiben")');
  await page.selectOption(`${OPEN} [name=type]`, "DECISION");
  await page.fill(`${OPEN} [name=title]`, decision);
  await page.fill(`${OPEN} [name=body]`, "Mit Frau Hofstetter am Telefon abgestimmt.");
  check(await submit(page, "Im Verlauf festhalten"), "Entscheidung im Verlauf festgehalten");
  await go(page, `${base}/verlauf?art=DECISION`);
  const entry = page.locator("[id^='eintrag-']", { hasText: decision }).first();
  check((await entry.count()) === 1, "Der Filter „Entscheidung“ zeigt den Eintrag");
  check(!(await text(page)).includes("Material eingegangen"), "… und keine Einträge anderer Art");
  const entryId = await entry.getAttribute("id");
  await entry.locator('button:has-text("Für den Kunden sichtbar machen")').click();
  check(await until(page, (id) => (document.getElementById(id)?.innerText || "").includes("Wieder intern stellen"), entryId), "Der Eintrag ist bewusst für den Kunden sichtbar gemacht");
  await go(page, `${base}/verlauf#${entryId}`);
  check(await until(page, (id) => document.querySelector("[data-hash-target]")?.id === id, entryId), "Sprungziel „#eintrag-…“ ist hervorgehoben");
  const wish = `Zusätzliche Seite für Stellenangebote ${stamp}`;
  await page.click('button:has-text("Eintrag schreiben")');
  await page.selectOption(`${OPEN} [name=type]`, "CUSTOMER_REQUEST");
  await page.fill(`${OPEN} [name=title]`, wish);
  check(await submit(page, "Im Verlauf festhalten"), "Kundenwunsch festgehalten");
  await go(page, `${base}/verlauf?art=CUSTOMER_REQUEST`);
  const wishLink = await page.locator("[id^='eintrag-']", { hasText: wish }).first().locator('a:has-text("Als Nachtrag anlegen")').getAttribute("href").catch(() => null);
  check(!!wishLink && wishLink.startsWith(`${base}/umfang?nachtrag=neu&wunsch=`), "Aus dem Kundenwunsch führt „Als Nachtrag anlegen“ in den Umfang");

  // ── Rechte ─────────────────────────────────────────────────────────────────
  await go(page, "/auftraege");
  const otherHref = (await page.$$eval("main a[href^='/auftraege/']", (as) => as.map((a) => a.getAttribute("href")))).find((href) => /^\/auftraege\/[a-z0-9]+$/.test(href) && href !== base);
  const staff = await open({ user: STAFF });
  await go(staff.page, `${base}/dateien?datei=${fileId}`);
  const staffView = await text(staff.page);
  check(!staffView.includes("Für Kunden veröffentlichen") && !staffView.includes("Downloadlink erstellen") && staffView.includes("der Projektleitung vorbehalten"), "Mitarbeit: kein Veröffentlichen, keine Downloadlinks");
  check(!staffView.includes("Auftragsbestätigung"), "Mitarbeit: die Auftragsbestätigung (mit Preisen) erscheint nicht");
  await go(staff.page, `${base}/verlauf`);
  check(!(await text(staff.page)).includes("€"), "Mitarbeit: der Verlauf nennt keine Beträge");
  const free = await open({ user: FREELANCER });
  check((await go(free.page, `${base}/material`)).status() === 200 && (await free.page.locator('button:has-text("Material anfordern")').count()) === 0, "Freie Mitarbeit: eigener Auftrag lesbar, ohne Aktionen");
  if (otherHref) {
    for (const tab of ["material", "dateien", "verlauf"]) check((await go(free.page, `${otherHref}/${tab}`)).status() === 404, `Freie Mitarbeit: fremder Auftrag, Reiter „${tab}“ → nicht gefunden`);
    await go(page, `${otherHref}/dateien`);
    const foreign = await page.locator("main a[href*='datei=']").first().getAttribute("href").catch(() => null);
    const foreignId = foreign ? new URL(foreign, BASE).searchParams.get("datei") : null;
    if (foreignId) {
      check((await free.page.request.get(`${BASE}/api/dateien/${foreignId}`, { maxRedirects: 0 })).status() === 404, "Freie Mitarbeit: Datei eines fremden Auftrags → nicht gefunden");
      check((await go(page, `${base}/dateien?datei=${foreignId}`)).status() === 200 && (await text(page)).includes("gibt es in diesem Auftrag nicht"), "Die Datei eines anderen Auftrags öffnet sich in dieser Akte nicht");
    }
  } else check(false, "Kein zweiter Auftrag für die Rechteprüfung gefunden");

  // ── Smartphone: nichts läuft waagerecht über ───────────────────────────────
  const phone = await open({ user: LEAD, viewport: "phone" });
  for (const [tab, address] of [["Material", `${base}/material#${anchor}`], ["Dateien", `${base}/dateien?datei=${fileId}`], ["Verlauf", `${base}/verlauf`]]) {
    await go(phone.page, address);
    const overflow = await overflowX(phone.page);
    check(overflow.length === 0, `390 px: „${tab}“ ohne waagerechtes Scrollen${overflow.length ? ` (${overflow.join("; ")})` : ""}`);
    await shot(phone.page, `${tab.toLowerCase()}-390`);
  }

  const sessions = { lead, client, anon, staff, free, phone };
  for (const [name, session] of Object.entries(sessions)) {
    // Erwartete Ablehnungen (404 für fremde Aufträge) sind keine Fehler der Seite.
    const errors = session.errors.filter((e) => !/404|403|Failed to load resource/.test(e));
    check(errors.length === 0, `Keine Fehler in der Browserkonsole (${name})${errors.length ? `: ${errors.slice(0, 3).join(" | ")}` : ""}`);
    await session.close();
  }

  console.log(failures.length ? `\n${failures.length} Prüfung(en) fehlgeschlagen.` : "\nAlle Prüfungen bestanden.");
  process.exit(failures.length ? 1 : 0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
