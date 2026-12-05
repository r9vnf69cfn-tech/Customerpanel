// Betreuung, Verträge, Zeiten – Abnahme 3 im Browser.
//   E2E_BASE=http://localhost:3000 node e2e/betreuung.cjs [bildordner]
// Erwartet frische Demodaten (`npm run db:seed`). Dort wartet bei Lindgrün (AU-2026-0002) bereits
// eine Preisänderung auf 690 € ab Februar 2027 auf Bestätigung, für März 2027 ist eine Pause
// vereinbart, und die Website-Wartung von Albers ist zum 31.07.2027 gekündigt. Der Ablauf prüft
// diesen Stand, verwirft den offenen Vorschlag, ändert das Honorar von 650 € auf 750 € ab dem
// nächsten Monat, fragt Zusatzbudget an, lässt den
// Kunden im Portal entscheiden und prüft, was andere Rollen sehen und dürfen.
const path = require("node:path");
const { open, go, shot, overflowX } = require("./lib.cjs");

const OUT = process.argv[2] || null;
const failures = [];
const check = (ok, text) => {
  console.log(`${ok ? "ok  " : "FEHL"} ${text}`);
  if (!ok) failures.push(text);
};
const snap = async (page, name) => {
  if (OUT) await shot(page, path.join(OUT, `w11-${name}.png`));
  const over = await overflowX(page);
  check(over.length === 0, `kein waagerechter Überlauf: ${name}${over.length ? " – " + over[0] : ""}`);
};
const text = (page, selector = "main") => page.locator(selector).first().innerText();

/** Öffnet einen Dialog über seine Schaltfläche, füllt ihn und sendet ab. true, wenn er sich schließt. */
async function dialog(page, trigger, fill, submit, { expectError = false } = {}) {
  await page.locator(`button:has-text("${trigger}")`).first().click();
  const d = page.locator("dialog.dialog[open]");
  await d.waitFor();
  if (fill) await fill(d);
  await d.locator(`button[type=submit]:has-text("${submit}")`).click();
  try {
    await page.waitForSelector("dialog.dialog[open]", { state: "detached", timeout: expectError ? 2500 : 12000 });
    await page.waitForTimeout(600);
    return true;
  } catch {
    const alert = await d.locator("[role=alert]").first().textContent().catch(() => "");
    if (!expectError) console.log("     Meldung:", (alert || "").trim());
    await page.keyboard.press("Escape");
    await page.waitForTimeout(200);
    return false;
  }
}

async function contractHref(page, company, title) {
  await go(page, "/vertrieb/vertraege");
  return page.locator("main li", { hasText: company }).filter({ hasText: title }).locator("a[href*='/betreuung']").first().getAttribute("href");
}

(async () => {
  // ── 1. Inhaberin: Preisänderung 650 € → 750 € bei genau einem Kunden ──────────────────
  const owner = await open({ user: "inhaberin@shield-digital.example" });
  const page = owner.page;
  page.on("dialog", (d) => d.accept());
  const lindgruen = await contractHref(page, "Lindgrün", "Google Ads Betreuung");
  const albers = await contractHref(page, "Albers", "Google Ads Betreuung");
  const albersWartung = await contractHref(page, "Albers", "Website-Wartung Plus");
  check(!!lindgruen && !!albers && !!albersWartung, "Vertragsübersicht nennt die drei laufenden Verträge");
  const orderLindgruen = lindgruen.split("/")[2];
  const orderAlbers = albers.split("/")[2];
  await snap(page, "vertraege-vorher");

  await go(page, lindgruen);
  let body = await text(page);
  check(/Gilt in \S+ \d{4}\s+650,00\s€/i.test(body.replace(/\n/g, " ")), "Ausgangslage Lindgrün: 650,00 € je Monat");
  // Belegnummern je Monat aus der Tabelle der Zeiträume (der offene Vorschlag nennt sie zusätzlich im Text).
  const periodInvoices = async () => (await page.locator("table.tbl").last().locator("tbody tr").allInnerTexts()).map((r) => `${r.split("\t")[0].trim()}:${(r.match(/RE-\d{4}-\d{4}/g) || []).join("+")}`).filter((r) => /RE-/.test(r)).sort().join(",");
  const invoicesBefore = await periodInvoices();
  check(invoicesBefore.length > 0, `abgerechnete Monate tragen Belegnummern (${invoicesBefore})`);

  // Ausgangslage der Demodaten: Ein Vorschlag (690,00 € ab Februar 2027) wartet auf Bestätigung.
  // Solange er offen ist, lässt sich kein zweiter anlegen – erst verwerfen, dann neu vorschlagen.
  const flat = body.replace(/\s+/g, " ");
  check(/Wartet auf Bestätigung Bisher 650,00\s€ → neu 690,00\s€ je Monat ab Februar 2027/.test(flat), "offener Vorschlag der Demodaten: 690,00 € ab Februar 2027 wartet auf Bestätigung");
  check(await page.locator('button:has-text("Preisänderung vorschlagen")').first().isDisabled(), "solange ein Vorschlag offen ist, lässt sich kein zweiter anlegen");
  await go(page, "/vertrieb/vertraege?merkmal=preis");
  body = (await text(page)).replace(/\s+/g, " ");
  check(/Lindgrün/.test(body) && /Preisänderung ab Februar 2027 wartet auf Bestätigung \(690,00\s€\)/.test(body) && !/Albers/.test(body), "Filter „Preisänderung offen“ zeigt genau den Vertrag von Lindgrün");
  await go(page, lindgruen);
  await page.locator('button:has-text("Verwerfen")').first().click();
  await page.locator('button:has-text("Preisänderung vorschlagen"):not([disabled])').first().waitFor({ timeout: 12000 });
  body = (await text(page)).replace(/\s+/g, " ");
  check(!/Wartet auf Bestätigung/.test(body) && /Gilt in \S+ \d{4} 650,00\s€/i.test(body), "Vorschlag verworfen: weiter 650,00 €, ein neuer Vorschlag ist möglich");

  // Vorschau im Dialog: bisher, neu, ab wann, was unverändert bleibt
  await page.locator('button:has-text("Preisänderung vorschlagen")').first().click();
  const d = page.locator("dialog.dialog[open]");
  await d.waitFor();
  const focused = await page.evaluate(() => document.activeElement && document.activeElement.getAttribute("name"));
  check(focused === "newPrice", "Dialog fokussiert das Feld für den neuen Preis");
  await d.locator("[name=newPrice]").fill("750");
  const month = await d.locator("[name=effectiveFrom] option").first().innerText();
  const preview = (await d.innerText()).replace(/\s+/g, " ");
  check(/Bisher 650,00\s€ → neu 750,00\s€ je Monat ab/.test(preview), `Vorschau: bisher 650,00 €, neu 750,00 € ab ${month}`);
  check(/Unverändert:.*Belege RE-/.test(preview), "Vorschau nennt unveränderte Monate und ausgestellte Belege");
  check(/Andere Kunden und Verträge sind nicht betroffen/.test(preview), "Vorschau: andere Kunden nicht betroffen");
  if (OUT) await shot(page, path.join(OUT, "w11-preis-vorschau.png"), { fullPage: false });
  await d.locator('button[type=submit]:has-text("Preisänderung vorschlagen")').click();
  await page.waitForTimeout(400);
  check((await d.locator("[role=alert], [aria-invalid=true]").count()) > 0, "ohne Anlass: Fehler am Feld, nichts gespeichert");
  await d.locator("[name=reason]").fill("Zweite Kampagne ab Januar, besprochen mit Frau Hofstetter");
  await d.locator('button[type=submit]:has-text("Preisänderung vorschlagen")').click();
  await page.waitForSelector("dialog.dialog[open]", { state: "detached", timeout: 12000 });
  await page.waitForTimeout(600);

  body = (await text(page)).replace(/\s+/g, " ");
  check(/Wartet auf Bestätigung/.test(body) && /Gilt in \S+ \d{4} 650,00\s€/i.test(body), "vorgeschlagen: bis zur Bestätigung gilt weiter 650,00 €");
  await snap(page, "preis-vorgeschlagen");

  check(!(await dialog(page, "Bestätigung dokumentieren", async (dd) => {
    await dd.locator("[name=method]").selectOption("E-Mail");
  }, "Preisänderung wirksam machen", { expectError: true })), "Bestätigung ohne Häkchen wird abgelehnt");
  check(await dialog(page, "Bestätigung dokumentieren", async (dd) => {
    await dd.locator("[name=confirmedByName]").fill("Marlene Hofstetter");
    await dd.locator("[name=method]").selectOption("E-Mail");
    await dd.locator("[name=note]").fill("E-Mail vom 04.12.2026");
    await dd.locator("[name=acknowledged]").check();
  }, "Preisänderung wirksam machen"), "Bestätigung mit Person und Weg dokumentiert");

  await go(page, lindgruen);
  body = (await text(page)).replace(/\s+/g, " ");
  check(/Gilt in \S+ \d{4} 650,00\s€/i.test(body), "laufender Monat bleibt bei 650,00 €");
  check(new RegExp(`Ab ${month} 750,00\\s€`, "i").test(body), `ab ${month} gelten 750,00 €`);
  check(/Bestätigt Marlene Hofstetter \(E-Mail\)/.test(body), "Bestätigungsstand steht in der Liste der Preisänderungen");
  check((await periodInvoices()) === invoicesBefore, "ausgestellte Belege unverändert zugeordnet");
  const rows = await page.locator("table.tbl").last().locator("tbody tr").allInnerTexts();
  check(rows.length > 0 && rows.every((r) => /650,00/.test(r) && !/750,00/.test(r)), "alle bisherigen Monate stehen weiter mit 650,00 €");
  await snap(page, "preis-bestaetigt");

  await go(page, albers);
  body = (await text(page)).replace(/\s+/g, " ");
  check(/Gilt in \S+ \d{4} 650,00\s€/i.test(body) && !/750,00/.test(body) && /Bisher keine Preisänderung/.test(body), "anderer Kunde (Albers) unverändert bei 650,00 €");

  await go(page, "/vertrieb/vertraege");
  body = (await text(page)).replace(/\s+/g, " ");
  check(new RegExp(`Neuer Preis ab ${month}: 750,00\\s€`).test(body), "Vertragsübersicht zeigt den kommenden Preis");
  await go(page, "/vertrieb/vertraege?merkmal=preis");
  check(/Kein Vertrag passt/.test(await text(page)), "Filter „Preisänderung offen“ ist nach der Bestätigung leer");

  // ── 2. Zusatzbudget anfragen, Pause eintragen und aufheben ───────────────────────────
  await go(page, lindgruen);
  check(await dialog(page, "Zusatzbudget anfragen", async (dd) => {
    await dd.locator("[name=hours]").fill("2");
    await dd.locator("[name=reason]").fill("Zusätzliche Anzeigengruppe für das Frühjahrsangebot");
  }, "Anfrage an den Kunden senden"), "Zusatzbudget beim Kunden angefragt");
  check(/Wartet auf den Kunden/.test(await text(page)), "Anfrage steht als offen in der Akte");
  check(!(await dialog(page, "Pause eintragen", async (dd) => {
    await dd.locator("[name=fromDate]").fill("2027-03-15");
    await dd.locator("[name=toDate]").fill("2027-04-15");
    await dd.locator("[name=reason]").fill("Betriebsferien");
  }, "Pause eintragen", { expectError: true })), "Pause, die sich mit der vereinbarten Märzpause überschneidet, wird abgelehnt");
  check(await dialog(page, "Pause eintragen", async (dd) => {
    await dd.locator("[name=fromDate]").fill("2027-08-01");
    await dd.locator("[name=toDate]").fill("2027-08-31");
    await dd.locator("[name=reason]").fill("Betriebsferien");
  }, "Pause eintragen"), "Pause für August 2027 eingetragen");
  const august = /01\.08\.2027\s*–\s*31\.08\.2027/;
  const march = /01\.03\.2027\s*–\s*31\.03\.2027/;
  body = await text(page);
  check(august.test(body) && march.test(body), "neue Pause steht neben der vereinbarten Märzpause am Vertrag");
  await page.locator("main li", { hasText: august }).locator('button:has-text("Pause aufheben")').click();
  await page.locator("main li", { hasText: august }).first().waitFor({ state: "detached", timeout: 12000 });
  body = await text(page);
  check((await page.locator('button:has-text("Pause aufheben")').count()) === 1 && march.test(body) && !/Keine Pause vereinbart/.test(body), "Augustpause aufgehoben, Märzpause bleibt bestehen");

  // Zweiter Vorschlag beim anderen Kunden – er entscheidet selbst im Portal
  await go(page, albersWartung);
  check(await dialog(page, "Preisänderung vorschlagen", async (dd) => {
    await dd.locator("[name=newPrice]").fill("199");
    await dd.locator("[name=reason]").fill("Zusätzliche Sicherung der Praxis-Website");
  }, "Preisänderung vorschlagen"), "Preisänderung für Website-Wartung vorgeschlagen (Kunde entscheidet im Portal)");
  await owner.close();

  // ── 3. Rolle ohne Finanzrecht: keine Beträge, keine Preisänderung ────────────────────
  const staff = await open({ user: "freelancer@shield-digital.example", viewport: "phone" });
  let res = await go(staff.page, "/vertrieb/vertraege");
  check(res.status() === 403, "Freelancer: Vertragsübersicht gesperrt (403)");
  res = await go(staff.page, lindgruen);
  body = await text(staff.page);
  check(res.status() === 200 && !/€/.test(body) && !/Preisänderung vorschlagen|Vertrag bearbeiten|Zusatzbudget anfragen/.test(body), "Freelancer: Betreuung ohne Beträge und ohne Vertragsaktionen");
  await snap(staff.page, "betreuung-freelancer-phone");
  res = await go(staff.page, `/auftraege/${orderLindgruen}/verlauf`);
  check(!/750,00|690,00|650,00|€/.test(await text(staff.page)), "Verlauf nennt die Preisänderung ohne Beträge");
  res = await go(staff.page, albers);
  check(res.status() === 404, "Freelancer: fremder Auftrag nicht erreichbar (404)");
  await go(staff.page, "/zeiten");
  await staff.page.locator('button:has-text("Zeit nachtragen")').first().click();
  const fd = staff.page.locator("dialog.dialog[open]");
  await fd.waitFor();
  const options = (await fd.locator("[name=orderId] option").allInnerTexts()).filter((o) => /AU-/.test(o));
  const orderField = await fd.locator("[name=orderId]").count();
  check((orderField === 0 && /AU-2026-0002/.test(await fd.innerText())) || (options.length === 1 && /AU-2026-0002/.test(options[0])), "Freelancer bucht nur auf den eigenen Auftrag");
  check(!/€/.test(await fd.innerText()), "Zeiterfassung des Freelancers zeigt keine Sätze");
  await staff.page.keyboard.press("Escape");
  await staff.close();

  // ── 4. Portal, 390 px: ohne Budgetbefugnis ───────────────────────────────────────────
  const reader = await open({ user: "t.reuter@lindgruen-gartenbau.example", viewport: "phone" });
  res = await go(reader.page, `/portal/auftraege/${orderLindgruen}/betreuung`);
  body = await text(reader.page, "body");
  check(res.status() === 200 && /2:00 Std\. zusätzliche Zeit/.test(body), "Portal ohne Budgetbefugnis: Anfrage sichtbar");
  check((await reader.page.locator('button:has-text("freigeben")').count()) === 0 && /entscheidet eine andere Person/.test(body), "Portal ohne Budgetbefugnis: keine Freigabe möglich");
  check(!/€/.test(body.split("Shield Digital").slice(0, -1).join("")) || !/650,00|690,00|750,00/.test(body), "Portal ohne Budgetbefugnis: kein Honorar");
  await snap(reader.page, "portal-ohne-befugnis-phone");
  res = await go(reader.page, `/portal/auftraege/${orderAlbers}/betreuung`);
  check(res.status() === 404, "Portal: Betreuung eines fremden Kunden nicht erreichbar (404)");
  await reader.close();

  // ── 5. Portal, 390 px: mit Budgetbefugnis ────────────────────────────────────────────
  const decider = await open({ user: "m.hofstetter@lindgruen-gartenbau.example", viewport: "phone" });
  await go(decider.page, `/portal/auftraege/${orderLindgruen}/betreuung`);
  check(/Wartet auf Ihre Entscheidung/i.test(await text(decider.page, "body")), "Portal mit Budgetbefugnis: Entscheidung steht oben");
  await snap(decider.page, "portal-anfrage-phone");
  // Zweites Fenster mit derselben offenen Anfrage: doppelte Freigabe wirkt einmal.
  const second = await decider.context.newPage();
  await go(second, `/portal/auftraege/${orderLindgruen}/betreuung`);
  check(await dialog(decider.page, "2:00 Std. freigeben", null, "Verbindlich freigeben"), "Kunde gibt 2:00 Std. frei");
  await dialog(second, "2:00 Std. freigeben", null, "Verbindlich freigeben");
  await go(decider.page, `/portal/auftraege/${orderLindgruen}/betreuung`);
  body = (await text(decider.page, "body")).replace(/\s+/g, " ");
  check(/von 7:00 Std\. verbraucht/.test(body) && /2:00 Std\. freigegebenes Zusatzbudget/.test(body), "doppelte Freigabe erhöht das Kontingent genau einmal (5:00 → 7:00 Std.)");
  await snap(decider.page, "portal-freigegeben-phone");
  await decider.close();

  const albersReader = await open({ user: "verwaltung@praxis-albers.example", viewport: "phone" });
  await go(albersReader.page, `/portal/auftraege/${orderAlbers}/betreuung`);
  body = await text(albersReader.page, "body");
  check(/Preisänderung ab/.test(body) && !/199,00|189,00/.test(body) && (await albersReader.page.locator('button:has-text("Neuen Preis bestätigen")').count()) === 0, "Portal ohne Budgetbefugnis: Preisänderung ohne Betrag und ohne Bestätigung");
  await albersReader.close();

  const albersDecider = await open({ user: "h.albers@praxis-albers.example", viewport: "phone" });
  await go(albersDecider.page, `/portal/auftraege/${orderAlbers}/betreuung`);
  body = (await text(albersDecider.page, "body")).replace(/\s+/g, " ");
  check(/Bisher je Monat 189,00\s€/.test(body) && /199,00\s€/.test(body), "Portal mit Budgetbefugnis: bisheriger und neuer Preis");
  await snap(albersDecider.page, "portal-preis-phone");
  check(!(await dialog(albersDecider.page, "Neuen Preis bestätigen", null, "Verbindlich bestätigen", { expectError: true })), "Portal: Bestätigung ohne Häkchen wird abgelehnt");
  check(await dialog(albersDecider.page, "Neuen Preis bestätigen", async (dd) => dd.locator("[name=agree]").check(), "Verbindlich bestätigen"), "Kunde bestätigt den neuen Preis im Portal");
  body = await text(albersDecider.page, "body");
  check(!/Wartet auf Ihre Bestätigung/i.test(body), "Portal: Preisänderung ist nicht mehr offen");
  await albersDecider.close();

  // ── 6. Inhaberin: Ergebnis der Kundenentscheidungen in der Akte ──────────────────────
  const again = await open({ user: "inhaberin@shield-digital.example" });
  await go(again.page, lindgruen);
  body = (await text(again.page)).replace(/\s+/g, " ");
  check(/von 7:00 Std\. verbraucht/.test(body) && /Marlene Hofstetter \(Kundenportal\)/.test(body), "Akte: Zusatzbudget mit wer/wie/wann dokumentiert");
  await snap(again.page, "betreuung-nachher");
  await go(again.page, albersWartung);
  body = (await text(again.page)).replace(/\s+/g, " ");
  check(/Bestätigt .*\(Kundenportal\)/.test(body) && /Gilt in \S+ \d{4} 189,00\s€/i.test(body), "Akte Albers: Bestätigung aus dem Portal, laufender Monat unverändert 189,00 €");
  await go(again.page, albers);
  check(/Gilt in \S+ \d{4} 650,00\s€/i.test((await text(again.page)).replace(/\s+/g, " ")), "Albers Google Ads weiter bei 650,00 €");
  const errors = [...owner.errors, ...again.errors].filter((e) => !/403|404|Failed to load resource/.test(e));
  check(errors.length === 0, `keine Konsolenfehler${errors.length ? ": " + errors[0] : ""}`);
  await again.close();

  console.log(failures.length ? `\n${failures.length} Prüfung(en) fehlgeschlagen.` : "\nAlle Prüfungen bestanden.");
  process.exit(failures.length ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
