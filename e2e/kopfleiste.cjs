// Kopfleiste: Befehlssuche und Schnellerfassung.
//   node e2e/kopfleiste.cjs
// Legt über die Oberfläche je eine Telefonnotiz, Aufgabe, Zeit, einen Kundenwunsch, eine Ausgabe
// und einen Zahlungseingang an und prüft, dass die Suche nur Erlaubtes zeigt.
const { open, go } = require("./lib.cjs");

const failures = [];
const check = (ok, text) => {
  console.log(`${ok ? "ok  " : "FEHL"} ${text}`);
  if (!ok) failures.push(text);
};

async function capture(page, label, fill, button) {
  await page.click("button[aria-label='Schnell erfassen']");
  await page.click(`[role=menuitem]:has-text('${label}')`);
  await page.waitForSelector("dialog.dialog[open] form");
  await fill(page.locator("dialog.dialog[open]"));
  await page.click(`dialog.dialog[open] button[type=submit]:has-text('${button}')`);
  try {
    await page.waitForSelector("dialog.dialog[open]", { state: "detached", timeout: 10000 });
    return true;
  } catch {
    const alert = await page.locator("dialog.dialog[open] [role=alert]").first().textContent().catch(() => "");
    console.log("     Meldung:", (alert || "").trim());
    await page.keyboard.press("Escape");
    return false;
  }
}

(async () => {
  // Inhaberin: alle sechs Arten
  const owner = await open({ user: "inhaberin@shield-digital.example" });
  const page = owner.page;
  await go(page, "/auftraege");
  // Ein laufender Auftrag – abgeschlossene Altaufträge nehmen keine Zusagen und Kundenwünsche mehr an.
  await go(page, "/auftraege?q=AU-2026-0002");
  const orderHref = await page.locator("main a[href^='/auftraege/c']").first().getAttribute("href");
  await go(page, orderHref);
  const stamp = Date.now().toString(36);

  check(await capture(page, "Telefonnotiz", async (d) => {
    await d.locator("[name=partner]").fill("Frau Beispiel");
    await d.locator("[name=note]").fill(`Rückruf wegen Bildauswahl ${stamp}`);
    await d.locator("[name=commitment]").fill(`Bildvorschläge schicken ${stamp}`);
    await d.locator("[name=commitmentDue]").fill("2026-12-08");
  }, "Telefonnotiz speichern"), "Telefonnotiz mit Zusage gespeichert");

  check(await capture(page, "Aufgabe", async (d) => {
    await d.locator("[name=title]").fill(`Bildauswahl vorbereiten ${stamp}`);
    await d.locator("[name=dueDate]").fill("2026-12-09");
    await d.locator("[name=estimate]").fill("1,5");
  }, "Aufgabe anlegen"), "Aufgabe angelegt");

  check(await capture(page, "Zeit", async (d) => {
    await d.locator("[name=minutes]").fill("0:45");
    await d.locator("[name=description]").fill(`Abstimmung am Telefon ${stamp}`);
  }, "Zeit buchen"), "Zeit gebucht");

  check(await capture(page, "Kundenwunsch", async (d) => {
    await d.locator("[name=request]").fill(`Zusätzliche Unterseite für Stellenangebote ${stamp}`);
  }, "Kundenwunsch festhalten"), "Kundenwunsch festgehalten");

  check(await capture(page, "Ausgabe", async (d) => {
    await d.locator("[name=vendor]").fill(`Bildagentur Beispiel ${stamp}`);
    await d.locator("[name=net]").fill("49,00");
    await d.locator("[name=tax]").fill("9,31");
  }, "Ausgabe erfassen"), "Ausgabe erfasst");

  check(await capture(page, "Zahlungseingang", async (d) => {
    await d.locator("[name=amount]").fill("12,34");
    await d.locator("[name=payerName]").fill(`Unbekannter Zahler ${stamp}`);
  }, "Zahlungseingang buchen"), "Zahlungseingang ohne Rechnung gebucht");

  // Pflichtangaben: leere Telefonnotiz bleibt mit Feldfehler offen
  await page.click("button[aria-label='Schnell erfassen']");
  await page.click("[role=menuitem]:has-text('Telefonnotiz')");
  await page.waitForSelector("dialog.dialog[open] form");
  await page.click("dialog.dialog[open] button[type=submit]");
  await page.waitForSelector("dialog.dialog[open] [role=alert]");
  check(await page.locator("dialog.dialog[open] [name=note][aria-invalid=true]").count() === 1, "Leere Telefonnotiz zeigt den Fehler am Feld");
  await page.keyboard.press("Escape");

  // Die Akte des Auftrags zeigt Notiz und Wunsch im Verlauf
  await go(page, orderHref);
  const body = await page.locator("main").textContent();
  check(body.includes(`Rückruf wegen Bildauswahl ${stamp}`), "Telefonnotiz steht im Verlauf des Auftrags");
  check(body.includes(`Stellenangebote ${stamp}`), "Kundenwunsch steht im Verlauf des Auftrags");

  // Befehlssuche: Tastatur, Treffer, Sprung
  await go(page, "/heute");
  await page.keyboard.press("Control+k");
  await page.waitForSelector("dialog[open] input[role=combobox]");
  await page.keyboard.type("RE-2026");
  await page.waitForSelector("dialog[open] [role=option]:has-text('RE-2026')");
  check(true, "Inhaberin findet Rechnungen über die Befehlssuche");
  await page.keyboard.press("Escape");
  check(owner.errors.length === 0, `Keine Browserfehler (${owner.errors.slice(0, 2).join(" | ")})`);
  await owner.close();

  // Freelancer: keine Finanzarten, keine fremden Kunden, keine Rechnungen
  const free = await open({ user: "freelancer@shield-digital.example" });
  await go(free.page, "/heute");
  await free.page.click("button[aria-label='Schnell erfassen']");
  const kinds = await free.page.$$eval("[role=menu] [role=menuitem]", (els) => els.map((e) => e.textContent.trim()));
  check(!kinds.includes("Ausgabe") && !kinds.includes("Zahlungseingang"), `Freelancer sieht keine Finanzerfassung (${kinds.join(", ")})`);
  await free.page.keyboard.press("Escape");
  const search = await free.page.evaluate(async () => (await fetch("/api/suche?q=RE-2026")).json());
  check(!search.groups.some((g) => g.key === "rechnungen" || g.key === "angebote"), "Freelancer findet weder Rechnungen noch Angebote");
  const all = await free.page.evaluate(async () => (await fetch("/api/suche?q=GmbH")).json());
  const options = await free.page.evaluate(async () => (await fetch("/api/schnell/optionen")).json());
  const allowed = new Set(options.companies.map((c) => c.id));
  check((all.groups.find((g) => g.key === "kunden")?.hits ?? []).every((h) => allowed.has(h.id)), "Freelancer findet nur Kunden der eigenen Aufträge");
  check(options.invoices.length === 0, "Freelancer erhält keine Rechnungsliste");
  await free.close();

  // Kundenkontakt: kein Zugriff auf die interne Suche
  const client = await open({ user: "m.hofstetter@lindgruen-gartenbau.example" });
  const status = await client.page.evaluate(async () => [(await fetch("/api/suche?q=Lind")).status, (await fetch("/api/schnell/optionen")).status]);
  check(status[0] === 403 && status[1] === 403, `Kundenkontakt erhält keine internen Treffer (${status.join(", ")})`);
  await client.close();

  // Ohne Anmeldung
  const anon = await open({});
  await anon.page.goto((process.env.E2E_BASE || "http://localhost:3000") + "/anmelden");
  const anonStatus = await anon.page.evaluate(async () => (await fetch("/api/suche?q=Lind")).status);
  check(anonStatus === 401, `Ohne Anmeldung keine Suche (${anonStatus})`);
  await anon.close();

  console.log(failures.length ? `\n${failures.length} Prüfung(en) fehlgeschlagen.` : "\nKopfleiste: alle Prüfungen bestanden.");
  process.exit(failures.length ? 1 : 0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
