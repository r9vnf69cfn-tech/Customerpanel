// Finanzen II: Liquidität, Buchhaltungsexport, Zahlungsimport, Rechnungen im Kundenportal.
//   node e2e/finanzen2.cjs
// Baut auf den Demodaten auf (jeder Lauf bucht einen Teilbetrag auf RE-2026-0007).
// Prüft mit der Buchhaltung den Export (ZIP abrufbar) und einen vollständigen CSV-Import samt
// Wiederholung ohne Doppel, mit der Projektleitung die fehlenden Rechte und mit drei Kundenkontakten
// die Rechnungsliste und den Belegdownload. Bilder: E2E_OUT (Standard e2e/.artifacts), Vorsilbe E2E_PREFIX.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { open, go, shot, overflowX } = require("./lib.cjs");

const PREFIX = process.env.E2E_PREFIX || "finanzen2-";
const failures = [];
const check = (ok, text) => {
  console.log(`${ok ? "ok  " : "FEHL"} ${text}`);
  if (!ok) failures.push(text);
};

async function view(session, url, name, expectStatus = 200) {
  const response = await go(session.page, url);
  const status = response ? response.status() : 0;
  check(status === expectStatus, `${url} → ${status} (erwartet ${expectStatus})`);
  const over = await overflowX(session.page);
  check(over.length === 0, `${url} ohne waagerechten Überlauf${over.length ? ": " + over.join(" | ") : ""}`);
  if (name) await shot(session.page, `${PREFIX}${name}`);
  return status;
}

(async () => {
  const stamp = Date.now().toString(36);
  // Eigene Beträge je Lauf: Ein früherer Lauf am selben Tag gälte sonst zu Recht als „mögliches Doppel“.
  const euro = () => `${10 + Math.floor(Math.random() * 40)},${String(Math.floor(Math.random() * 100)).padStart(2, "0")}`;
  const [partial, unknown] = [euro(), euro()];

  // ── Buchhaltung, 1440 px ────────────────────────────────────────────────
  const desk = await open({ user: "buchhaltung@shield-digital.example", viewport: "desktop" });
  const page = desk.page;

  await view(desk, "/finanzen/ausgaben", "ausgaben-desktop");
  await view(desk, "/finanzen/liquiditaet", "liquiditaet-desktop");
  const body = await page.textContent("main");
  check(/Fällige Forderungen/.test(body) && /Geplante Abrechnung/.test(body) && /Eingegangen/.test(body), "Liquidität trennt Eingegangen, fällige Forderungen und geplante Abrechnung");
  await page.selectOption("select[name=raster]", "month");
  await page.selectOption("select[name=verzug]", "14");
  await page.fill("input[name=kontostand]", "10.000,00");
  await page.click("button:has-text('Vorschau neu berechnen')");
  await page.waitForURL(/raster=month/);
  check(/verzug=14/.test(page.url()) && /kontostand=/.test(page.url()), "Annahmen stehen in der Adresse");
  check(/Kontostand voraussichtlich/.test(await page.textContent("main")), "Kontostand wird als Annahme übernommen");
  await page.locator("main details summary").nth(3).click();
  await shot(page, `${PREFIX}liquiditaet-monate-desktop`);

  // Export
  await view(desk, "/finanzen/export?von=2026-01-01&bis=2026-12-31", "export-desktop");
  check((await page.locator("text=RE-2026-0003").count()) > 0, "Belegprüfung nennt die Belege des Zeitraums");
  await page.click("button:has-text('Export für diesen Zeitraum erstellen')");
  await page.waitForURL(/erstellt=/, { timeout: 30000 });
  const zipHref = await page.locator("#protokoll a[href^='/api/dateien/']").first().getAttribute("href");
  const zip = await page.context().request.get(new URL(zipHref, page.url()).toString());
  const zipBody = await zip.body();
  check(zip.status() === 200 && zipBody.subarray(0, 2).toString() === "PK", `Exportdatei ist als ZIP abrufbar (${zip.status()}, ${zipBody.length} Bytes)`);
  await shot(page, `${PREFIX}export-protokoll-desktop`);

  // Import: Vorschau, Buchen, Wiederholung
  const csv = path.join(os.tmpdir(), `kontoumsaetze-${stamp}.csv`);
  fs.writeFileSync(
    csv,
    [
      "Buchungstag;Betrag;Auftraggeber;Verwendungszweck",
      `01.12.2026;${partial};Zahnarztpraxis Dr. Albers & Kollegen;RE-2026-0007 Teilbetrag ${stamp}`,
      `02.12.2026;${unknown};Unbekannte Zahlerin ${stamp};Spende ${stamp}`,
      `02.12.2026;-50,00;Stadtwerke;Abschlag ${stamp}`,
      `32.13.2026;5,00;Fehlerhaft;Datum kaputt ${stamp}`,
    ].join("\r\n"),
  );
  await view(desk, "/finanzen/zahlungen/import", "import-start-desktop");
  await page.setInputFiles("input[name=file]", csv);
  await page.click("button:has-text('Datei einlesen und prüfen')");
  await page.waitForURL(/stapel=/, { timeout: 20000 });
  await page.waitForLoadState("networkidle");
  const batchUrl = page.url();
  let text = await page.textContent("main");
  check(/RE-2026-0007/.test(text) && /zuordnen:/.test(text), "Vorschau schlägt die Rechnung aus dem Verwendungszweck vor");
  check(/Kein Eingang/.test(text) && /Fehler/.test(text), "Fehlerbericht nennt Ausgang und unlesbare Zeile");
  check((await page.locator("input[name='lines[]']").count()) === 2, "Zwei Zeilen stehen zum Buchen bereit");
  check((await overflowX(page)).length === 0, "Importvorschau ohne waagerechten Überlauf");
  await shot(page, `${PREFIX}import-vorschau-desktop`);
  page.once("dialog", (d) => d.accept());
  await page.click("button:has-text('Ausgewählte Eingänge buchen')");
  await page.waitForSelector("text=Weitere Datei einlesen", { timeout: 30000 });
  text = await page.textContent("main");
  check(/Gebucht und zugeordnet/.test(text) && /noch keiner Rechnung zugeordnet/.test(text), "Zwei Eingänge gebucht, einer davon zugeordnet");
  await shot(page, `${PREFIX}import-ergebnis-desktop`);
  await go(page, `/finanzen/zahlungen?q=${stamp}`);
  check((await page.locator("main ul > li", { hasText: stamp }).count()) === 2, "Beide Eingänge stehen unter Zahlungen");

  await go(page, "/finanzen/zahlungen/import");
  await page.setInputFiles("input[name=file]", csv);
  await page.click("button:has-text('Datei einlesen und prüfen')");
  await page.waitForURL((u) => /stapel=/.test(u.search) && u.toString() !== batchUrl, { timeout: 20000 });
  await page.waitForLoadState("networkidle");
  text = await page.textContent("main");
  check(/schon einmal|wurde am/.test(text) && (await page.locator("input[name='lines[]']").count()) === 0, "Wiederholung derselben Datei bietet nichts zum Buchen an");
  await shot(page, `${PREFIX}import-wiederholung-desktop`);
  page.once("dialog", (d) => d.accept());
  await page.click("button:has-text('Import verwerfen')");
  await page.waitForURL((u) => !/stapel=/.test(u.search), { timeout: 20000 });
  await go(page, `/finanzen/zahlungen?q=${stamp}`);
  check((await page.locator("main ul > li", { hasText: stamp }).count()) === 2, "Nach der Wiederholung gibt es keinen doppelten Eingang");

  // Projektertrag in der Auftragsakte
  await go(page, "/auftraege?q=AU-2026-0002");
  const orderHref = await page.locator("main a[href^='/auftraege/']").first().getAttribute("href");
  const orderBase = orderHref.split("?")[0].split("/").slice(0, 3).join("/");
  await view(desk, `${orderBase}/finanzen`, "projektertrag-desktop");
  check(/Deckungsbeitrag/.test(await page.textContent("main")), "Auftragsreiter Finanzen zeigt den Projektertrag");
  check(desk.errors.length === 0, `Keine Konsolenfehler (Buchhaltung)${desk.errors.length ? ": " + desk.errors.slice(0, 3).join(" | ") : ""}`);
  await desk.close();

  // ── Buchhaltung, 390 px ─────────────────────────────────────────────────
  const phone = await open({ user: "buchhaltung@shield-digital.example", viewport: "phone" });
  await view(phone, "/finanzen/liquiditaet", "liquiditaet-phone");
  await view(phone, "/finanzen/export?von=2026-01-01&bis=2026-12-31", "export-phone");
  await view(phone, "/finanzen/zahlungen/import", "import-start-phone");
  await view(phone, batchUrl, "import-ergebnis-phone");
  await view(phone, "/finanzen/ausgaben", "ausgaben-phone");
  await view(phone, `${orderBase}/finanzen`, "projektertrag-phone");
  await phone.close();

  // ── Projektleitung: sieht Finanzen, exportiert und importiert nicht ─────
  const lead = await open({ user: "projektleitung@shield-digital.example", viewport: "desktop" });
  await view(lead, "/finanzen/liquiditaet", "liquiditaet-projektleitung");
  check((await lead.page.locator("nav a[href='/finanzen/export']").count()) === 0, "Projektleitung sieht den Buchhaltungsexport nicht in der Navigation");
  await view(lead, "/finanzen/export", "export-projektleitung", 403);
  await view(lead, "/finanzen/zahlungen/import", null, 403);
  const foreignZip = await lead.page.context().request.get(new URL(zipHref, lead.page.url()).toString());
  check(foreignZip.status() === 403 || foreignZip.status() === 404, `Projektleitung kann die Exportdatei nicht abrufen (${foreignZip.status()})`);
  await lead.close();

  // ── Kundenportal ────────────────────────────────────────────────────────
  const customer = await open({ user: "buchhaltung@lindgruen-gartenbau.example", viewport: "phone" });
  await view(customer, "/portal/rechnungen", "portal-rechnungen-phone");
  text = await customer.page.textContent("main");
  check(/RE-2026-0003/.test(text) && /RE-2026-0008/.test(text), "Kundin sieht die Rechnungen ihrer Firma");
  check(!/RE-2026-0007/.test(text) && !/RE-2026-0001/.test(text), "Rechnungen anderer Kunden erscheinen nicht");
  check(/Teilweise bezahlt/.test(text), "Teilzahlung ist als „Teilweise bezahlt“ benannt");
  const pdfHref = await customer.page.locator("a[href^='/api/dokumente/rechnung/']").first().getAttribute("href");
  const pdfUrl = new URL(pdfHref, customer.page.url()).toString();
  const pdf = await customer.page.context().request.get(pdfUrl);
  check(pdf.status() === 200 && (await pdf.body()).subarray(0, 4).toString() === "%PDF", `Kundin lädt die Rechnung als PDF (${pdf.status()})`);
  const customerDesk = await open({ user: "buchhaltung@lindgruen-gartenbau.example", viewport: "desktop" });
  await view(customerDesk, "/portal/rechnungen", "portal-rechnungen-desktop");
  await customerDesk.close();
  await customer.close();

  const noRight = await open({ user: "t.reuter@lindgruen-gartenbau.example", viewport: "phone" });
  await view(noRight, "/portal/rechnungen", "portal-ohne-befugnis-phone", 404);
  check((await noRight.page.locator("a[href='/portal/rechnungen']").count()) === 0, "Kontakt ohne Rechnungsbefugnis hat keinen Menüpunkt „Rechnungen“");
  const denied = await noRight.page.context().request.get(pdfUrl);
  check(denied.status() === 404, `Kontakt ohne Rechnungsbefugnis erhält für das PDF 404 (${denied.status()})`);
  await noRight.close();

  const stranger = await open({ user: "selin@roesterei-morgenrot.example", viewport: "phone" });
  await view(stranger, "/portal/rechnungen", "portal-fremd-phone");
  check(!/RE-2026-000[38]|Lindgrün/.test(await stranger.page.textContent("main")), "Fremde Kundin sieht keine Rechnung der anderen Firma");
  const foreign = await stranger.page.context().request.get(pdfUrl);
  check(foreign.status() === 404, `Fremde Kundin erhält für das PDF 404 (${foreign.status()})`);
  await stranger.close();

  fs.rmSync(csv, { force: true });
  console.log(failures.length ? `\n${failures.length} Prüfung(en) fehlgeschlagen.` : "\nAlle Prüfungen bestanden.");
  process.exit(failures.length ? 1 : 0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
