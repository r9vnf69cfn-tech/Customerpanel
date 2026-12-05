// Daten und Aufbewahrung: Kundenexport, Archiv, Fristen, Offboarding (Einstellungen → Daten).
//   E2E_BASE=http://localhost:3000 node e2e/daten.cjs      (E2E_SHOTS=/pfad legt Bilder w20-*.png ab)
// Erwartet frische Demodaten und verändert sie: erstellt einen Export für Lindgrün, ändert eine
// Frist, sperrt im Offboarding die Portalzugänge von Lindgrün und übergibt und sperrt das Konto
// der Mitarbeit. Danach `npm run db:seed`.
const path = require("node:path");
const { unzipSync, strFromU8 } = require("fflate");
const { open, go, shot, overflowX, BASE, PASSWORD } = require("./lib.cjs");

const SHOTS = process.env.E2E_SHOTS;
const failures = [];
const check = (ok, text) => {
  console.log(`${ok ? "ok  " : "FEHL"} ${text}`);
  if (!ok) failures.push(text);
};
const snap = async (page, name) => {
  if (SHOTS) await shot(page, path.join(SHOTS, `w20-${name}.png`));
};
const DATA = "/einstellungen/daten";
const TABS = ["", "/archiv", "/aufbewahrung", "/offboarding", "/sicherung"];

async function status(page, url) {
  const response = await go(page, url);
  return response ? response.status() : 0;
}

async function canLogIn(email) {
  const session = await open({});
  await session.page.goto(BASE + "/anmelden");
  await session.page.fill("#email", email);
  await session.page.fill("#password", PASSWORD);
  await session.page.click("button[type=submit]");
  await session.page.waitForTimeout(3500);
  const inside = !new URL(session.page.url()).pathname.startsWith("/anmelden");
  await session.close();
  return inside;
}

(async () => {
  // ── Inhaberin: Export erstellen und herunterladen ─────────────────────────
  const owner = await open({ user: "inhaberin@shield-digital.example" });
  const page = owner.page;
  page.on("dialog", (dialog) => dialog.accept());

  for (const tab of TABS) {
    const code = await status(page, DATA + tab);
    const overflow = await overflowX(page);
    check(code === 200 && overflow.length === 0, `Inhaberin öffnet ${DATA + tab} auf 1440 px (Status ${code}${overflow.length ? ", Überlauf" : ""})`);
    await snap(page, `desktop-${tab.slice(1) || "export"}`);
  }

  await go(page, `${DATA}?q=Lindgr%C3%BCn`);
  await page.click("button[aria-label^='Export für Lindgrün']");
  await page.waitForSelector("dialog.dialog[open] form");
  const focused = await page.evaluate(() => document.activeElement && document.activeElement.getAttribute("name"));
  check(focused === "files", "Dialog fokussiert das erste Feld");
  await snap(page, "desktop-export-dialog");
  await page.click("dialog.dialog[open] button[type=submit]");
  await page.waitForSelector("dialog.dialog[open]", { state: "detached", timeout: 60000 });
  await go(page, DATA);
  const link = page.locator("a:has-text('ZIP herunterladen')").first();
  check((await link.count()) === 1, "Export steht unter „Erstellte Exporte“ mit Download");
  const href = await link.getAttribute("href");
  const download = await owner.context.request.get(BASE + href);
  const body = await download.body();
  check(download.status() === 200 && body[0] === 0x50 && body[1] === 0x4b, `Download liefert eine ZIP-Datei (${body.length} Bytes)`);
  check(/attachment/.test(download.headers()["content-disposition"] || ""), "Download kommt als Anhang");
  const zip = unzipSync(new Uint8Array(body));
  const names = Object.keys(zip);
  check(names.every((n) => n.startsWith("K-00002_")), "Archiv enthält nur den Ordner des gewählten Kunden");
  for (const wanted of ["kontakte.csv", "auftraege.csv", "verlauf.csv", "belege.csv", "dateien.csv", "daten.json", "uebersicht.txt"]) check(names.some((n) => n.endsWith("/" + wanted)), `Archiv enthält ${wanted}`);
  check(names.some((n) => /\/belege\/.+\.pdf$/.test(n)), "Archiv enthält Beleg-PDFs");
  const text = names.filter((n) => /\.(csv|json|txt)$/.test(n)).map((n) => strFromU8(zip[n])).join("\n");
  check(text.includes("Lindgrün") && !text.includes("Morgenrot") && !text.includes("Albers"), "Archiv nennt keinen anderen Kunden");
  check(!/costRate|internalCostRate|tokenHash|password/i.test(text), "Archiv enthält keine Kostensätze, Tokens oder Passwörter");
  await snap(page, "desktop-export-liste");

  // Frist ändern
  await go(page, `${DATA}/aufbewahrung`);
  await page.fill("input[name=documentYears]", "5");
  await page.click("button:has-text('Fristen speichern')");
  await page.waitForTimeout(1200);
  check((await page.locator("text=Zwischen 8 und 30").count()) > 0 || (await page.locator("[aria-invalid=true]").count()) > 0 || !(await page.$eval("input[name=documentYears]", (el) => el.checkValidity())), "Belegfrist unter 8 Jahren wird abgelehnt");
  await go(page, `${DATA}/aufbewahrung`);
  await page.fill("input[name=exportDays]", "21");
  await page.click("button:has-text('Fristen speichern')");
  await page.waitForSelector("text=Fristen gespeichert", { timeout: 10000 }).catch(() => undefined);
  await go(page, `${DATA}/aufbewahrung`);
  check((await page.inputValue("input[name=exportDays]")) === "21" && (await page.inputValue("input[name=documentYears]")) === "10", "Frist für Exportdateien gespeichert, Belegfrist unverändert");
  // Die Demodaten enthalten zwei 2025 abgeschlossene Aufträge; deren E-Mail-Kopien sind älter als
  // 180 Tage. Fällig ist deshalb genau diese eine Regel – alle anderen lassen sich nicht wählen.
  const run = "button:has-text('Gewählte Regeln jetzt ausführen')";
  const selectable = await page.locator("input[name='rules[]']:not([disabled])").evaluateAll((els) => els.map((el) => el.value));
  check(selectable.join(",") === "outbox" && (await page.locator("input[name='rules[]'][disabled]").count()) === 4 && (await page.locator(run).count()) === 1, `Nur die Regel mit fälligen Datensätzen (alte E-Mail-Kopien) lässt sich wählen (${selectable.join(",")})`);
  await page.click(run);
  await page.waitForTimeout(1200);
  await go(page, `${DATA}/aufbewahrung`);
  check(/Noch kein Lauf bestätigt/.test(await page.locator("main").innerText()) && (await page.locator("input[name='rules[]']:not([disabled])").count()) === 1, "Lauf ohne Auswahl und Bestätigung löscht nichts");
  await page.check("input[name='rules[]'][value=outbox]");
  await page.check("input[name=confirmed]");
  await page.click(run);
  const done = await page.waitForSelector("text=Lauf abgeschlossen: 0 Dateien, 0 Anfragen, 10 E-Mails, 0 Exportdateien, 0 Kunden", { timeout: 15000 }).then(() => true, () => false);
  await go(page, `${DATA}/aufbewahrung`);
  const after = await page.locator("main").innerText();
  check(done && (await page.locator(run).count()) === 0 && (await page.locator("input[name='rules[]']:not([disabled])").count()) === 0 && /Derzeit ist nichts fällig/.test(after) && !/Noch kein Lauf bestätigt/.test(after), "Bestätigter Lauf entfernt die 10 E-Mail-Kopien und steht im Protokoll; ohne fällige Datensätze wird kein Lauf angeboten");

  // ── Offboarding Kunde ─────────────────────────────────────────────────────
  await go(page, `${DATA}/offboarding`);
  await page.click("li:has-text('Lindgrün') a");
  await page.waitForURL(/kunde=/);
  check((await page.locator("text=Alle Portalzugänge sperren").count()) === 0, "Vor Beginn bietet die Prüfliste keine Schritte an");
  await page.click("button:has-text('Offboarding beginnen')");
  await page.waitForSelector("button:has-text('Alle Portalzugänge sperren')", { timeout: 15000 });
  await snap(page, "desktop-offboarding-kunde");
  await page.click("button:has-text('Alle Portalzugänge sperren')");
  await page.waitForSelector("text=Kein Ansprechpartner kann sich mehr im Kundenportal anmelden", { timeout: 15000 });
  check(!(await canLogIn("m.hofstetter@lindgruen-gartenbau.example")), "Kundin kann sich nach dem Sperren nicht mehr anmelden");
  check(await canLogIn("selin@roesterei-morgenrot.example"), "Zugang eines anderen Kunden bleibt bestehen");
  await go(page, page.url());
  check((await page.locator("text=noch nicht möglich").count()) === 1 && (await page.locator("button:has-text('Offboarding abschließen')").count()) === 0, "Mit laufendem Auftrag lässt sich das Offboarding nicht abschließen");
  check((await page.locator("li:has-text('laufender Auftrag')").count()) > 0, "Die Prüfliste nennt den laufenden Auftrag als Hindernis");

  // ── Offboarding Mitarbeitende ─────────────────────────────────────────────
  await go(page, `${DATA}/offboarding`);
  await page.click("li:has-text('Lea Sommer') a:has-text('Prüfliste öffnen')");
  await page.waitForURL(/person=/);
  await snap(page, "desktop-offboarding-person");
  const handover = page.locator("button:has-text('Alles übergeben')");
  if (await handover.count()) {
    check(await page.locator("button:has-text('Zugang sperren')").isDisabled(), "Sperren ist erst nach der Übergabe möglich");
    await page.selectOption("select[name=toUserId]", { label: "Jonas Meier (Projektleitung)" });
    await handover.click();
  }
  const unlocked = await page.waitForSelector("button:has-text('Zugang sperren'):not([disabled])", { timeout: 15000 }).then(() => true, () => false);
  check(unlocked, "Nach der Übergabe hängt nichts Offenes mehr an der Person");
  await page.click("button:has-text('Zugang sperren')");
  await page.waitForSelector("text=Das Konto ist gesperrt", { timeout: 15000 });
  check(!(await canLogIn("mitarbeit@shield-digital.example")), "Gesperrte Mitarbeiterin kann sich nicht mehr anmelden");

  // ── Smartphone ────────────────────────────────────────────────────────────
  const phone = await open({ user: "inhaberin@shield-digital.example", viewport: "phone" });
  for (const tab of TABS) {
    const code = await status(phone.page, DATA + tab);
    const overflow = await overflowX(phone.page);
    check(code === 200 && overflow.length === 0, `390 px: ${DATA + tab} ohne waagerechtes Scrollen${overflow.length ? " – " + overflow[0] : ""}`);
    await snap(phone.page, `phone-${tab.slice(1) || "export"}`);
  }
  const companyUrl = new URL(page.url());
  await go(phone.page, `${DATA}/offboarding`);
  await phone.page.click("li:has-text('Lindgrün') a");
  await phone.page.waitForURL(/kunde=/);
  await phone.page.waitForTimeout(400);
  check((await overflowX(phone.page)).length === 0, "390 px: Prüfliste Kunde ohne waagerechtes Scrollen");
  await snap(phone.page, "phone-offboarding-kunde");
  await go(phone.page, companyUrl.pathname + companyUrl.search);
  check((await overflowX(phone.page)).length === 0, "390 px: Prüfliste Mitarbeitende ohne waagerechtes Scrollen");
  check(phone.errors.length === 0 && owner.errors.length === 0, `Keine Fehler in der Konsole${owner.errors.concat(phone.errors).length ? ": " + owner.errors.concat(phone.errors).join(" | ").slice(0, 400) : ""}`);
  await phone.close();

  // ── Buchhaltung: Export ja, Agenturrechte nein ────────────────────────────
  const accounting = await open({ user: "buchhaltung@shield-digital.example" });
  check((await status(accounting.page, DATA)) === 200, "Buchhaltung öffnet den Kundenexport");
  check((await accounting.page.locator("nav[aria-label='Daten und Aufbewahrung'] a").allTextContents()).join("|") === "Kundenexport|Archiv", "Buchhaltung sieht nur die Reiter Kundenexport und Archiv");
  check((await accounting.page.locator("text=nur für Katharina Brandt abrufbar").count()) === 1, "Fremder Export ist sichtbar, aber nicht abrufbar");
  check((await accounting.page.locator("a:has-text('ZIP herunterladen')").count()) === 0, "Buchhaltung bekommt keinen Download für den Export der Inhaberin");
  await snap(accounting.page, "desktop-buchhaltung");
  check((await accounting.context.request.get(BASE + href)).status() === 404, "Direkter Abruf der fremden Exportdatei: 404");
  check((await status(accounting.page, `${DATA}/archiv`)) === 200, "Buchhaltung öffnet das Archiv");
  for (const tab of ["/aufbewahrung", "/offboarding", "/sicherung"]) check((await status(accounting.page, DATA + tab)) === 403, `Buchhaltung ohne Agenturrecht: ${DATA + tab} → 403`);
  await accounting.close();

  // ── Ohne Recht ────────────────────────────────────────────────────────────
  const lead = await open({ user: "projektleitung@shield-digital.example" });
  check((await status(lead.page, DATA)) === 403, "Projektleitung: Daten und Aufbewahrung → 403");
  check((await lead.context.request.get(BASE + href)).status() === 404, "Projektleitung: Exportdatei → 404");
  await lead.close();
  const client = await open({ user: "selin@roesterei-morgenrot.example" });
  await go(client.page, DATA);
  check(new URL(client.page.url()).pathname.startsWith("/portal"), "Kundin wird ins Portal geleitet");
  check((await client.context.request.get(BASE + href)).status() === 404, "Kundin: Exportdatei → 404");
  await client.close();
  const anonymous = await open({});
  check([401, 404].includes((await anonymous.context.request.get(BASE + href, { maxRedirects: 0 })).status()), "Ohne Anmeldung: Exportdatei nicht abrufbar");
  await anonymous.close();

  await owner.close();
  console.log(failures.length ? `\n${failures.length} Prüfung(en) fehlgeschlagen` : "\nAlle Prüfungen bestanden");
  process.exit(failures.length ? 1 : 0);
})().catch((error) => {
  console.error("FEHL Abbruch:", error.message);
  process.exit(1);
});
