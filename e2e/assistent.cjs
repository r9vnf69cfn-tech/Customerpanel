// Assistent: Zusammenstellungen mit Quellen, Vorschläge aus Notizen, Rechte.
//   E2E_BASE=http://localhost:3000 node e2e/assistent.cjs [bildordner]
// Projektleitung fragt für Lindgrün nach dem Versprochenen, prüft den Start, lässt aus Notizen
// Vorschläge erstellen und übernimmt je einen als Aufgabe und als Nachtragsentwurf.
// Mitarbeit und Freelancer sehen keine Beträge; der Freelancer erreicht keinen fremden Kunden.
const path = require("node:path");
const { BASE, open, go, overflowX } = require("./lib.cjs");

const OUT = process.argv[2] || null;
const failures = [];
const check = (ok, text) => {
  console.log(`${ok ? "ok  " : "FEHL"} ${text}`);
  if (!ok) failures.push(text);
};
const snap = async (page, name) => {
  if (OUT) await page.screenshot({ path: path.join(OUT, `w21-${name}.png`), fullPage: true });
};
const noOverflow = async (page, label) => {
  const over = await overflowX(page);
  check(!over || over.length === 0, `${label}: kein waagerechter Überlauf`);
};
const AMOUNT = /\d[\d.]*,\d{2}\s?€/;

(async () => {
  const stamp = Date.now().toString(36);
  // ── Projektleitung, 1440 px ──
  const lead = await open({ user: "projektleitung@shield-digital.example", viewport: "desktop" });
  const page = lead.page;
  await go(page, "/assistent");
  check(await page.locator("h1:has-text('Wozu möchten Sie etwas wissen?')").isVisible(), "Assistent ohne Bezug bietet die laufenden Aufträge an");
  const pick = await page.locator("main li:has-text('Lindgrün') a[href^='/assistent?auftrag=']").first().getAttribute("href");
  const orderId = new URL(pick, BASE).searchParams.get("auftrag");
  await go(page, `/auftraege/${orderId}`);
  await page.click("main a:has-text('Assistent')");
  await page.waitForURL(/\/assistent\?auftrag=/);
  check(await page.locator("h2:has-text('Was haben wir in diesem Auftrag versprochen?')").isVisible(), "Einstieg aus der Auftragsakte öffnet die Frage nach dem Versprochenen");
  const main = page.locator("main");
  check(await main.locator("#gruppe-zusagen-offen").isVisible() && (await main.locator("section:has(#gruppe-zusagen-offen) li").count()) > 0, "Offene Zusagen sind gelistet");
  const source = await main.locator("section:has(#gruppe-zusagen-offen) li a.link").first().getAttribute("href");
  check(/\/verlauf\?eintrag=\w+#eintrag-/.test(source || ""), "Zusage nennt den Verlaufseintrag als Quelle");
  check(AMOUNT.test(await main.locator("section:has(#gruppe-umfang)").innerText()), "Projektleitung sieht den vereinbarten Betrag");
  check((await main.locator("section:has(#gruppe-umfang) a[href^='/vertrieb/angebote/']").count()) > 0, "Umfang verweist auf das Angebot");
  check((await main.innerText()).includes("Nicht eingerichtet"), "KI-Zusammenfassung ist ehrlich als nicht eingerichtet ausgewiesen");
  check((await page.locator("button:has-text('zusammenfassen')").count()) === 0, "Ohne Anbieter gibt es keine Schaltfläche zum Zusammenfassen");
  await noOverflow(page, "Versprochenes 1440");
  await snap(page, "versprechen-1440");
  // Quelle öffnen
  await page.goto(new URL(source, page.url()).toString());
  check((await page.locator(`#${source.split("#")[1]}`).count()) === 1, "Der Quellenlink führt zum Eintrag im Verlauf");

  // Startprüfung
  await go(page, `/assistent?auftrag=${orderId}&thema=start`);
  check(await page.locator("#pruefung-entscheider").isVisible() && await page.locator("#pruefung-zahlungsplan").isVisible(), "Startprüfung zeigt Entscheider und Zahlungsplan");
  check((await page.locator("main a[href$='/team']").count()) > 0, "Prüfpunkte verlinken auf Team und Befugnisse");
  await snap(page, "start-1440");

  // Gespräch
  await go(page, `/assistent?auftrag=${orderId}&thema=gespraech`);
  check(await page.locator("a:has-text('Besprechung führen')").isVisible(), "Gesprächsvorbereitung führt in den Besprechungsmodus");
  check((await page.locator("section:has(#gruppe-anliegen) li").count()) > 0, "Offene Anliegen sind gelistet");
  await noOverflow(page, "Gespräch 1440");
  await snap(page, "gespraech-1440");

  // Notizen → Vorschläge → Übernahme
  await go(page, `/assistent?auftrag=${orderId}&thema=notizen`);
  await page.click("button:has-text('Vorschläge erstellen')");
  check(await page.locator("[role=alert]:has-text('Bitte zuerst Notizen einfügen')").isVisible(), "Leere Notizen: Fehler am Feld");
  const taskTitle = `Teamfotos beim Kunden anfragen ${stamp}`;
  await page.fill("#assistent-notizen", `- ${taskTitle} bis 14.12.\nKundin war zufrieden mit dem Entwurf.\nKunde möchte zusätzlich eine Karriere-Seite ${stamp}`);
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await page.waitForSelector("[data-vorschlag]");
  check((await page.locator("[data-vorschlag]").count()) === 2, "Zwei Vorschläge, der Satz ohne Handlung bleibt außen vor");
  check((await page.locator("[data-vorschlag='v1'] input[name=dueDate]").inputValue()) === "2026-12-14", "Frist aus der Notiz erkannt");
  await snap(page, "notizen-vorschlaege-1440");
  await page.click("[data-vorschlag='v1'] button:has-text('Als Aufgabe anlegen')");
  await page.waitForSelector("[data-vorschlag='v1'] a:has-text('Aufgabe öffnen')");
  check(true, "Vorschlag als Aufgabe angelegt (mit Rückmeldung und Link)");
  await page.click("[data-vorschlag='v2'] button:has-text('Als Nachtrag vorbereiten')");
  await page.waitForSelector("[data-vorschlag='v2'] a:has-text('im Umfang öffnen')");
  check(true, "Vorschlag als Nachtragsentwurf vorbereitet");
  await snap(page, "notizen-uebernommen-1440");
  const taskHref = await page.locator("[data-vorschlag='v1'] a:has-text('Aufgabe öffnen')").getAttribute("href");
  const changeHref = await page.locator("[data-vorschlag='v2'] a:has-text('im Umfang öffnen')").getAttribute("href");
  await page.goto(new URL(taskHref, page.url()).toString());
  check((await page.locator("main").innerText()).includes(taskTitle), "Die Aufgabe steht in den Aufgaben des Auftrags");
  await page.goto(new URL(changeHref, page.url()).toString());
  const draft = page.locator(`#${changeHref.split("#")[1]}`);
  const draftValues = await draft.locator("input, textarea").evaluateAll((fields) => fields.map((f) => f.value).join("\n"));
  check(draftValues.includes(`Karriere-Seite ${stamp}`) && (await draft.locator("button:has-text('Entwurf speichern')").count()) === 1, "Der Nachtrag steht als Entwurf im Umfang (nicht angeboten)");

  // Abschluss / Vorlage
  await go(page, `/assistent?auftrag=${orderId}&thema=abschluss`);
  check(await page.locator("h2:has-text('Was fehlt in der Vorlage?')").isVisible(), "Vorlagenhinweise öffnen");
  await snap(page, "abschluss-1440");
  // Tastatur: Fragen sind per Tab erreichbar
  await go(page, `/assistent?auftrag=${orderId}`);
  await page.locator("nav[aria-label='Fragen an den Assistenten'] a").first().focus();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await page.waitForURL(/thema=gespraech/);
  check(true, "Fragen sind mit der Tastatur wählbar");
  await lead.browser.close();

  // ── Mitarbeit, 390 px: keine Beträge ──
  const staff = await open({ user: "mitarbeit@shield-digital.example", viewport: "phone" });
  await go(staff.page, `/assistent?auftrag=${orderId}`);
  const staffText = await staff.page.locator("main").innerText();
  check(!AMOUNT.test(staffText) && staffText.includes("Beträge sind ausgelassen"), "Mitarbeit: keine Beträge in der Zusammenstellung");
  check((await staff.page.locator("main a[href^='/vertrieb'], main a[href^='/finanzen']").count()) === 0, "Mitarbeit: keine Links in Vertrieb oder Finanzen");
  await noOverflow(staff.page, "Versprochenes 390");
  await snap(staff.page, "versprechen-390");
  await go(staff.page, `/assistent?auftrag=${orderId}&thema=start`);
  check((await staff.page.locator("main").innerText()).includes("Nicht geprüft"), "Mitarbeit: Zahlungsplan wird nicht geprüft und nicht gezeigt");
  await noOverflow(staff.page, "Startprüfung 390");
  await snap(staff.page, "start-390");
  await go(staff.page, `/assistent?auftrag=${orderId}&thema=notizen`);
  await staff.page.fill("#assistent-notizen", "Texte bis Freitag schicken\nZusätzlich ein Fotoshooting, nicht im Angebot");
  await staff.page.click("button:has-text('Vorschläge erstellen')");
  await staff.page.waitForSelector("[data-vorschlag]");
  check((await staff.page.locator("button:has-text('Als Nachtrag vorbereiten')").count()) === 0 && (await staff.page.locator("button:has-text('Als Aufgabe anlegen')").count()) === 2, "Mitarbeit: darf Aufgaben anlegen, aber keinen Nachtrag vorbereiten");
  await noOverflow(staff.page, "Notizen 390");
  await snap(staff.page, "notizen-390");
  await go(staff.page, `/assistent?auftrag=${orderId}&thema=gespraech`);
  await noOverflow(staff.page, "Gespräch 390");
  await snap(staff.page, "gespraech-390");
  await staff.browser.close();

  // ── Freelancer: eigener Auftrag ja, fremder Kunde nein ──
  const free = await open({ user: "freelancer@shield-digital.example", viewport: "phone" });
  const own = await go(free.page, `/assistent?auftrag=${orderId}`);
  check(own.status() === 200 && !AMOUNT.test(await free.page.locator("main").innerText()), "Freelancer: eigener Auftrag ohne Beträge");
  await go(free.page, "/assistent");
  const listed = await free.page.locator("main li a[href^='/assistent?auftrag=']").evaluateAll((links) => [...new Set(links.map((a) => new URL(a.href).searchParams.get("auftrag")))]);
  check(listed.length === 1 && listed[0] === orderId, "Freelancer: Auswahl zeigt nur den eigenen Auftrag");
  await snap(free.page, "freelancer-auswahl-390");
  // Fremden Auftrag und Kunden ermitteln (als Inhaberin) und mit dem Freelancer aufrufen.
  const owner = await open({ user: "inhaberin@shield-digital.example" });
  await go(owner.page, "/assistent");
  const foreign = await owner.page.locator("main li a[href^='/assistent?auftrag=']").evaluateAll((links, mine) => links.map((a) => new URL(a.href).searchParams.get("auftrag")).find((id) => id !== mine), orderId);
  await go(owner.page, `/assistent?auftrag=${foreign}`);
  const foreignCompany = (await owner.page.locator("main a[href^='/kunden/']").first().getAttribute("href")).split("/")[2];
  await owner.browser.close();
  const r1 = await free.page.goto(`${BASE}/assistent?auftrag=${foreign}`);
  check(r1.status() === 404, `Freelancer: fremder Auftrag → 404 (ist ${r1.status()})`);
  const r2 = await free.page.goto(`${BASE}/assistent?kunde=${foreignCompany}&thema=gespraech`);
  check(r2.status() === 404, `Freelancer: fremder Kunde → 404 (ist ${r2.status()})`);
  await snap(free.page, "freelancer-fremd-390");
  await free.browser.close();

  console.log(failures.length ? `\n${failures.length} Fehler` : "\nAlles in Ordnung");
  process.exit(failures.length ? 1 : 0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
