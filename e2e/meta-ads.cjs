// Arbeitsbereich Meta Ads in der Auftragsakte (Demoauftrag AU-2026-0003, Kaffeerösterei Morgenrot).
//   E2E_BASE=http://localhost:3000 node e2e/meta-ads.cjs
// Spielt als Projektleitung einen Ablauf durch: Motiv anlegen, mit Tastatur und Maus weiterführen,
// Fassung hochladen, Ergebnis eintragen, Vertrag und Test anlegen, dem Kunden vorlegen. Prüft
// danach, dass die Mitarbeit keine Honorare sieht und ein Freelancer den fremden Auftrag nicht
// öffnen kann. Bilder entstehen, wenn E2E_SHOTS auf einen Ordner zeigt (Dateien w13-*.png).
const path = require("node:path");
const { open, go, shot, overflowX } = require("./lib.cjs");

const SHOTS = process.env.E2E_SHOTS || null;
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
const failures = [];
const check = (ok, text) => {
  console.log(`${ok ? "ok  " : "FEHL"} ${text}`);
  if (!ok) failures.push(text);
};
const picture = async (page, name) => {
  if (SHOTS) await shot(page, path.join(SHOTS, `w13-${name}.png`));
};
const text = (page) => page.locator("main").innerText();

async function submitDialog(page, button) {
  await page.click(`dialog.dialog[open] button[type=submit]:has-text('${button}')`);
  try {
    await page.waitForSelector("dialog.dialog[open]", { state: "detached", timeout: 15000 });
    await page.waitForTimeout(400);
    return true;
  } catch {
    console.log("     Meldung:", ((await page.locator("dialog.dialog[open] [role=alert]").first().textContent().catch(() => "")) || "").trim());
    await page.keyboard.press("Escape");
    return false;
  }
}

(async () => {
  const stamp = Date.now().toString(36);
  const title = `Geschenkidee ${stamp}`;
  const hook = `Für Kaffeefreunde ${stamp}`;

  // ── Projektleitung, Desktop ────────────────────────────────────────────────
  const lead = await open({ user: "projektleitung@shield-digital.example" });
  const page = lead.page;
  await go(page, "/auftraege");
  const orderHref = await page.locator("main a[href^='/auftraege/']").filter({ hasText: /Meta Ads Kampagnenstart|AU-2026-0003/ }).first().getAttribute("href");
  const base = `${orderHref.split("?")[0]}/meta-ads`;

  let response = await go(page, base);
  check(response.status() === 200, "Übersicht lädt");
  let body = await text(page);
  check(/Motiven? einsatzbereit|Motive einsatzbereit/.test(body), "Bestand einsatzbereiter Motive steht oben");
  check(/agenturhonorar/i.test(body) && /werbebudget/i.test(body) && body.includes("Zahlt der Kunde direkt an Meta"), "Budget und Honorar getrennt, Budget als Geld des Kunden");
  check(body.includes("Noch kein Konto zugeordnet") || /verbunden|Verbindung/.test(body), "Kontozuordnung ehrlich (kein Konto oder Verbindungsstand)");
  check(body.includes("Zugriff besteht"), "Zugangsstatus sichtbar");
  check(["Materialprüfung", "Produktion", "Tracking", "Freigabe", "Start", "Auswertung"].every((p) => body.includes(p)), "Aufgabenpaket mit sechs Abschnitten");
  check(await page.locator("li[data-stage] img").count() >= 4, "Motive zeigen ihr tatsächliches Bild");
  check((await page.locator("main button, main a.btn").allInnerTexts()).every((t) => !/veröffentlich|schalten|Budget ausgeben|Anzeige starten/i.test(t)), "Keine Schaltfläche, die Anzeigen veröffentlicht oder Budget ausgibt");
  check((await overflowX(page)).length === 0, "Übersicht ohne Überlauf (1440)");
  await picture(page, "uebersicht-desktop");

  // Motiv anlegen
  await page.click("main button:has-text('Motiv anlegen')");
  await page.waitForSelector("dialog.dialog[open] form");
  await page.click("dialog.dialog[open] button[type=submit]");
  await page.waitForTimeout(500);
  check(await page.locator("dialog.dialog[open]").count() === 1, "Leeres Formular wird nicht abgeschickt (Name fehlt)");
  await page.fill("dialog.dialog[open] [name=title]", title);
  await page.fill("dialog.dialog[open] [name=hook]", hook);
  await page.fill("dialog.dialog[open] [name=audience]", "Schenkende, bundesweit");
  await page.click("dialog.dialog[open] button[type=submit]:has-text('Motiv anlegen')");
  await page.waitForURL(/\/meta-ads\/motive\//, { timeout: 15000 });
  await page.waitForTimeout(500);
  const motifUrl = new URL(page.url()).pathname;
  body = await text(page);
  check(body.includes(title) && body.includes("Idee") && /Zusätzlich zum Umfang/i.test(body), "Motiv als Idee angelegt, als zusätzlich erkennbar");
  check(body.includes("Feed fehlt") && body.includes("Story fehlt") && body.includes("Nicht geplant"), "Fehlende und nicht geplante Formate sichtbar");
  const code = (body.match(/MOTIV (M\d+)/i) || [])[1];

  // Mit der Tastatur weiterführen
  await page.locator(`button[aria-label='Motiv ${code} weiterführen']`).focus();
  await page.keyboard.press("Enter");
  await page.waitForSelector("[role=menu]");
  const first = await page.evaluate(() => document.activeElement && document.activeElement.textContent);
  await page.keyboard.press("Enter");
  await page.waitForSelector("text=Skript", { timeout: 10000 });
  await page.waitForTimeout(600);
  check(/Skript/.test(first || "") && (await text(page)).includes("Skript"), "Per Tastatur über das Menü nach „Skript“ gestellt");

  // Fassung hochladen
  await page.click("#format-feed button:has-text('Fassung hochladen')");
  await page.waitForSelector("dialog.dialog[open] input[type=file]");
  await page.setInputFiles("dialog.dialog[open] input[type=file]", { name: `geschenk-feed-${stamp}.png`, mimeType: "image/png", buffer: PNG });
  await page.waitForSelector("dialog.dialog[open] input[name=fileId]", { state: "attached", timeout: 15000 });
  await page.fill("dialog.dialog[open] [name=note]", "Erste Fassung");
  check(await submitDialog(page, "Fassung ablegen"), "Feed-Fassung hochgeladen");
  await page.waitForSelector("#format-feed img", { timeout: 10000 }).catch(() => {});
  body = await text(page);
  check(body.includes("Interne Prüfung") && /Fassung\s+1/.test(body) && await page.locator("#format-feed img").count() === 1, "Motiv steht in der internen Prüfung und zeigt die Fassung");

  // Ergebnis eintragen: fehlende Werte bleiben leer
  await page.click("main button:has-text('Ergebnis eintragen')");
  await page.waitForSelector("dialog.dialog[open] form");
  await page.fill("dialog.dialog[open] [name=from]", "2026-11-20");
  await page.fill("dialog.dialog[open] [name=to]", "2026-11-26");
  await page.fill("dialog.dialog[open] [name=cost]", "84,50");
  await page.fill("dialog.dialog[open] [name=impressions]", "12000");
  check(await submitDialog(page, "Ergebnis eintragen"), "Ergebnis eingetragen");
  const row = await page.locator("#ergebnisse tbody tr").first().innerText();
  check(row.includes("84,50") && row.includes("12.000") && (row.match(/–/g) || []).length >= 4 && !/\t0\t/.test(row), "Kosten und Impressionen stehen da, alles andere bleibt „–“ (keine 0)");
  check((await text(page)).includes("von Hand gepflegt") && /Datenstand/.test(await text(page)), "Quelle und Datenstand genannt");
  await picture(page, "motiv-desktop");

  // Überschneidender Zeitraum wird am Feld abgelehnt
  await page.click("main button:has-text('Ergebnis eintragen')");
  await page.fill("dialog.dialog[open] [name=from]", "2026-11-25");
  await page.fill("dialog.dialog[open] [name=to]", "2026-11-30");
  await page.fill("dialog.dialog[open] [name=cost]", "10");
  await page.click("dialog.dialog[open] button[type=submit]");
  await page.waitForSelector("dialog.dialog[open] [role=alert]", { timeout: 10000 });
  check((await page.locator("dialog.dialog[open]").innerText()).includes("überschneiden"), "Überschneidender Zeitraum wird mit Begründung abgelehnt");
  await page.keyboard.press("Escape");

  // Ergebnisse neben dem Motiv
  await go(page, `${base}/ergebnisse`);
  body = await text(page);
  check(body.includes(title) && body.includes("84,50") && /Zeitraum/.test(body) && /Quelle/.test(body) && await page.locator("main li img").count() >= 1, "Ergebnisseite zeigt Motiv, Kosten, Zeitraum und Quelle");
  check((await overflowX(page)).length === 0, "Ergebnisse ohne Überlauf (1440)");
  await picture(page, "ergebnisse-desktop");

  // Varianten filtern
  await go(page, `${base}?ansicht=liste&hook=${encodeURIComponent(hook)}`);
  check(await page.locator("#motive li[data-variante]").count() === 1 && (await text(page)).includes(title), "Variantenliste filtert nach Hook");
  await go(page, `${base}?ansicht=liste`);
  check(await page.locator("#motive li[data-variante]").count() >= 5, "Variantenliste zeigt alle Motive mit ihren Merkmalen");
  await picture(page, "varianten-desktop");

  // Mit der Maus in eine andere Station ziehen
  await go(page, base);
  await page.locator("li[data-stage='CLIENT_APPROVAL'] li[data-motiv]").first().dragTo(page.locator("li[data-stage='LIVE']"));
  await page.waitForSelector("text=liegt dem Kunden zur Freigabe vor", { timeout: 10000 }).catch(() => {});
  await page.waitForTimeout(300);
  const refused = (await page.locator("[aria-live]").allInnerTexts()).join(" ");
  check(refused.includes("liegt dem Kunden zur Freigabe vor"), `Unerlaubter Schritt wird mit Begründung abgelehnt${refused.includes("Freigabe vor") ? "" : ` (Meldung: ${refused.trim().slice(0, 160)})`}`);
  await go(page, base); // Meldungen liegen unten über der Seite und würden das Ziel verdecken
  await page.locator(`li[data-motiv='${code}']`).dragTo(page.locator("li[data-stage='PRODUCTION']"));
  await page.waitForSelector(`li[data-stage='PRODUCTION'] li[data-motiv='${code}']`, { timeout: 10000 }).catch(() => {});
  check(await page.locator(`li[data-stage='PRODUCTION'] li[data-motiv='${code}']`).count() === 1, "Motiv mit der Maus nach „Schnitt“ gezogen");

  // Creator mit Honorar und Nutzungsrechten
  await go(page, `${base}/creator`);
  await page.click("main button:has-text('Vertrag anlegen')");
  await page.waitForSelector("dialog.dialog[open] form");
  const creator = `Mara Lind ${stamp}`;
  await page.fill("dialog.dialog[open] [name=name]", creator);
  await page.fill("dialog.dialog[open] [name=agreedWork]", "Drei Videos à 20 Sekunden, hochkant");
  await page.fill("dialog.dialog[open] [name=deliveryDate]", "2026-12-11");
  await page.fill("dialog.dialog[open] [name=fee]", "450,00");
  await page.fill("dialog.dialog[open] [name=usageScope]", "Bezahlte Anzeigen auf Meta, Deutschland");
  // Ablauf der Nutzungsrechte 16 Tage nach dem heutigen Kalendertag (Europe/Berlin, wie die Anwendung
  // rechnet) – ein festes Datum stimmte nur an einem einzigen Tag mit „noch 16 Tage“ überein.
  const [ty, tm, td] = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Berlin" }).format(new Date()).split("-").map(Number);
  const usageEnd = new Date(Date.UTC(ty, tm - 1, td + 16)).toISOString().slice(0, 10);
  const usageEndShown = usageEnd.split("-").reverse().join(".");
  await page.fill("dialog.dialog[open] [name=usageEnd]", usageEnd);
  await page.locator("dialog.dialog[open] label", { hasText: title }).locator("input").check();
  check(await submitDialog(page, "Vertrag anlegen"), "Vertrag mit Creator angelegt");
  // Die Demodaten enthalten bereits einen Vertrag (Mara Lindqvist, ebenfalls 450,00 €) – geprüft wird
  // deshalb nur der Eintrag des neu angelegten Vertrags.
  const contractRow = page.locator("main li", { hasText: creator });
  await contractRow.first().waitFor({ timeout: 10000 }).catch(() => {});
  body = (await contractRow.count()) === 1 ? await contractRow.innerText() : "";
  if (!body.includes("noch 16 Tage")) console.log("     Eintrag:", body.replace(/\s+/g, " ").slice(0, 400));
  check(body.includes("450,00") && body.includes("11.12.2026") && body.includes(usageEndShown) && body.includes("noch 16 Tage") && body.includes(title), "Vertrag zeigt Honorar, Liefertermin, Nutzungsrechte mit Ablauf und Motiv");
  await page.locator("main li", { hasText: creator }).locator("button:has-text('Beauftragung vermerken')").click();
  await page.waitForSelector(`main li:has-text('${creator}') >> text=Beauftragt`, { timeout: 10000 }).catch(() => {});
  check((await page.locator("main li", { hasText: creator }).innerText()).includes("Beauftragt"), "Beauftragung vermerkt");
  await picture(page, "creator-desktop");
  await go(page, base);
  check((await text(page)).includes(`Nutzungserlaubnis für Motiv ${code} endet in 16 Tagen`), "Hinweis auf auslaufende Nutzungserlaubnis in der Übersicht");

  // Testkalender
  await go(page, `${base}/tests`);
  await page.click("main button:has-text('Test planen')");
  await page.waitForSelector("dialog.dialog[open] form");
  const test = `Hook-Test ${stamp}`;
  await page.fill("dialog.dialog[open] [name=name]", test);
  await page.click("dialog.dialog[open] button[type=submit]");
  await page.waitForSelector("dialog.dialog[open] [role=alert]", { timeout: 10000 });
  check((await page.locator("dialog.dialog[open]").innerText()).includes("mindestens zwei"), "Test ohne zwei Varianten wird abgelehnt");
  await page.fill("dialog.dialog[open] [name=hypothesis]", "Der Preis im Hook senkt die Kosten je Kauf.");
  const boxes = page.locator("dialog.dialog[open] input[name='creativeIds[]']");
  await boxes.nth(0).check();
  await boxes.nth(1).check();
  await page.fill("dialog.dialog[open] [name=startDate]", "2026-12-07");
  await page.fill("dialog.dialog[open] [name=endDate]", "2026-12-20");
  await page.fill("dialog.dialog[open] [name=budget]", "300");
  await page.fill("dialog.dialog[open] [name=criterion]", "Niedrigere Kosten je Kauf bei mindestens 20 Käufen.");
  check(await submitDialog(page, "Test planen"), "Test geplant");
  // Der Eintrag wird über seine Überschrift gefunden: Der Test der Demodaten („Frische gegen
  // Probierpaket“, 11.12.–24.12.2026) nutzt dieselben Varianten und nennt den neuen Test deshalb
  // in seinem Hinweis auf die Überschneidung.
  const testEntry = (name) => page.locator("main li[id^='test-']").filter({ has: page.locator("h3", { hasText: name }) });
  const testRow = testEntry(test);
  body = await testRow.innerText();
  const seededTest = await testEntry("Frische gegen Probierpaket").innerText();
  check(body.includes("Überschneidet sich mit „Frische gegen Probierpaket“") && seededTest.includes(`Überschneidet sich mit „${test}“`), "Beide Tests nennen die Überschneidung derselben Varianten");
  check(body.includes("Geplant") && body.includes("14 Tage") && body.includes("300,00") && body.includes("Niedrigere Kosten") && await testRow.locator("img").count() === 2, "Test zeigt Hypothese, Varianten mit Bild, Laufzeit, Budget und Kriterium");
  await testRow.locator("button:has-text('Start vermerken')").click();
  await page.waitForSelector("text=Noch nicht einsatzbereit", { timeout: 10000 }).catch(() => {});
  check(await page.locator("text=Noch nicht einsatzbereit").count() >= 1, "Start wird abgelehnt, solange Varianten nicht freigegeben sind");
  await picture(page, "tests-desktop");

  // Dem Kunden vorlegen → Freigabecenter
  await go(page, base);
  await page.click("main button:has-text('Zur Freigabe vorlegen')");
  await page.waitForSelector("dialog.dialog[open] form");
  check((await page.locator("dialog.dialog[open]").innerText()).includes("fehlt noch: Story"), "Vorlage nennt das fehlende Format");
  await page.click("dialog.dialog[open] button[type=submit]:has-text('Dem Kunden vorlegen')");
  await page.waitForURL(/\/freigaben\//, { timeout: 15000 });
  check(true, "Vorlage führt in das Freigabecenter");
  await go(page, base);
  check(await page.locator(`li[data-stage='CLIENT_APPROVAL'] li[data-motiv='${code}']`).count() === 1, "Motiv wartet in „Kundenfreigabe“");
  await picture(page, "uebersicht-nach-ablauf-desktop");
  check(lead.errors.filter((e) => !/Failed to load resource/.test(e)).length === 0, `Keine Konsolenfehler (${lead.errors.slice(0, 2).join(" | ")})`);
  await lead.close();

  // ── Projektleitung, Smartphone ─────────────────────────────────────────────
  const phone = await open({ user: "projektleitung@shield-digital.example", viewport: "phone" });
  for (const [name, url] of [["uebersicht", base], ["varianten", `${base}?ansicht=liste`], ["motiv", motifUrl], ["creator", `${base}/creator`], ["tests", `${base}/tests`], ["ergebnisse", `${base}/ergebnisse`]]) {
    await go(phone.page, url);
    const over = await overflowX(phone.page);
    check(over.length === 0, `${name} ohne Überlauf (390)${over.length ? ": " + over[0] : ""}`);
    await picture(phone.page, `${name}-phone`);
  }
  await phone.close();

  // ── Mitarbeit: arbeitet mit, sieht keine Honorare, vermerkt keinen Einsatz ─
  const staff = await open({ user: "mitarbeit@shield-digital.example" });
  response = await go(staff.page, base);
  body = await text(staff.page);
  check(response.status() === 200 && !/agenturhonorar/i.test(body) && !body.includes("1.200,00") && /werbebudget/i.test(body), "Mitarbeit sieht die Übersicht ohne Agenturhonorar");
  check(await staff.page.locator("main button:has-text('Nachschub planen')").count() === 0 && await staff.page.locator("main button:has-text('Motiv anlegen')").count() === 1, "Mitarbeit legt Motive an, plant aber nicht den Nachschub");
  await go(staff.page, `${base}/creator`);
  body = await text(staff.page);
  check(body.includes(creator) && body.includes("Mara Lindqvist") && !body.includes("450,00") && !/Honorar/.test(body), "Mitarbeit sieht beide Verträge (neu und Demodaten) ohne Honorar");
  await staff.page.locator("main li", { hasText: creator }).first().locator("button:has-text('Bearbeiten')").click();
  await staff.page.waitForSelector("dialog.dialog[open] form");
  check(await staff.page.locator("dialog.dialog[open] [name=fee]").count() === 0, "Formular der Mitarbeit hat kein Honorarfeld");
  await staff.page.keyboard.press("Escape");
  await picture(staff.page, "creator-mitarbeit-desktop");
  await staff.close();

  // ── Freelancer: fremder Auftrag ───────────────────────────────────────────
  const freelancer = await open({ user: "freelancer@shield-digital.example" });
  for (const url of [base, motifUrl, `${base}/creator`, `${base}/tests`, `${base}/ergebnisse`]) {
    response = await go(freelancer.page, url);
    check(response.status() === 404, `Freelancer erhält 404 für ${url.replace(orderHref, "…")}`);
  }
  await picture(freelancer.page, "freelancer-desktop");
  await freelancer.close();

  console.log(failures.length ? `\n${failures.length} Prüfung(en) fehlgeschlagen` : "\nAlle Prüfungen bestanden");
  process.exit(failures.length ? 1 : 0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
