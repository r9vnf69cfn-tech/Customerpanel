// Kalender, Auslastung und Vertretung.
//   node e2e/kalender.cjs
// Plant, ändert und sagt eine Besprechung ab, trägt eine Abwesenheit ein, reserviert Zeit,
// übernimmt eine Aufgabe als Vertretung und prüft die Rechte von Freelancer und Kunde.
// Verändert Demodaten – danach bei Bedarf `npm run db:seed`.
const { open, go, overflowX } = require("./lib.cjs");

const failures = [];
const check = (ok, text) => {
  console.log(`${ok ? "ok  " : "FEHL"} ${text}`);
  if (!ok) failures.push(text);
};

/** Öffnet einen Dialog über seine Schaltfläche und liefert ihn. */
async function dialog(page, button) {
  await page.click(`main button:has-text('${button}')`);
  await page.waitForSelector("dialog.dialog[open] form");
  return page.locator("dialog.dialog[open]");
}

/** Sendet den offenen Dialog; true, wenn er sich danach schließt. */
async function submit(page, button) {
  await page.click(`dialog.dialog[open] button[type=submit]:has-text('${button}')`);
  try {
    await page.waitForSelector("dialog.dialog[open]", { state: "detached", timeout: 10000 });
    await page.waitForLoadState("networkidle");
    return true;
  } catch {
    return false;
  }
}

/** Wartet, bis der Text im Hauptbereich steht (nach dem Speichern lädt die Seite ihre Daten neu). */
async function hasText(page, text, timeout = 8000) {
  try {
    await page.waitForFunction((t) => document.querySelector("main")?.textContent.includes(t), text, { timeout });
    return true;
  } catch {
    return false;
  }
}

(async () => {
  const stamp = Date.now().toString(36);
  const title = `Abstimmung Bildauswahl ${stamp}`;

  // ── Projektleitung: Besprechung planen, ändern, absagen ────────────────────
  const lead = await open({ user: "projektleitung@shield-digital.example" });
  const page = lead.page;
  await go(page, "/kalender");
  let d = await dialog(page, "Besprechung planen");
  await d.locator("[name=title]").fill(title);
  const target = await d.locator("[name=target] option").evaluateAll((options) => options.find((o) => o.textContent.includes("AU-2026-0003"))?.value ?? "");
  await d.locator("[name=target]").selectOption(target);
  await d.locator("[name=day]").fill("2026-12-15");
  await d.locator("[name=time]").fill("14:00");
  await d.locator("[name=agenda]").fill("Bildauswahl Startseite\nReihenfolge der Referenzen");
  await page.click("dialog.dialog[open] button[type=submit]:has-text('Besprechung planen')");
  await page.waitForURL(/\/kalender\/termin\//, { timeout: 15000 });
  await page.waitForLoadState("networkidle");
  const meetingUrl = new URL(page.url()).pathname;
  check((await page.locator("h1").textContent()).includes(title), "Besprechung geplant, Termin geöffnet");
  check((await page.locator("main").textContent()).includes("14:00–14:45 Uhr"), "Zeit und Dauer stehen im Termin");
  check((await page.locator("main ol > li").count()) === 2, "Zwei Gesprächspunkte übernommen");

  d = await dialog(page, "Besprechung ändern");
  await d.locator("[name=time]").fill("15:30");
  const contact = d.locator("[name='contactIds[]']").first();
  const hasContact = (await contact.count()) === 1;
  if (hasContact) await contact.check();
  check(hasContact, "Kontakte des Kunden stehen zur Auswahl");
  check(await submit(page, "Änderungen speichern"), "Änderung gespeichert");
  check(await hasText(page, "15:30–16:15 Uhr"), "Neue Uhrzeit steht im Termin");
  check((await page.locator("main section:has(h2:has-text('Teilnehmende')) li").count()) >= 2, "Kundenkontakt als Teilnehmer eingetragen");

  await go(page, "/kalender?monat=2026-12");
  check((await page.locator(`main a[href='${meetingUrl}']`).count()) >= 1, "Besprechung steht im Kalender");
  await go(page, "/auftraege");
  await go(page, meetingUrl);

  // Leerer Titel: Fehler am Feld, Dialog bleibt offen
  d = await dialog(page, "Besprechung ändern");
  await d.locator("[name=title]").fill("");
  await d.locator("[name=title]").evaluate((el) => el.removeAttribute("required"));
  await page.click("dialog.dialog[open] button[type=submit]");
  await page.waitForSelector("dialog.dialog[open] [role=alert]");
  check((await page.locator("dialog.dialog[open] [name=title][aria-invalid=true]").count()) === 1, "Leerer Titel zeigt den Fehler am Feld");
  await page.keyboard.press("Escape");

  d = await dialog(page, "Absagen");
  await d.locator("[name=reason]").fill("Kunde ist verhindert");
  await page.click("dialog.dialog[open] button[type=submit]:has-text('Besprechung absagen')");
  await page.waitForURL(/\/kalender(\?|$)/, { timeout: 15000 });
  await go(page, "/kalender?monat=2026-12");
  check((await page.locator(`main a[href='${meetingUrl}']`).count()) === 0, "Abgesagte Besprechung steht nicht mehr im Kalender");
  await go(page, meetingUrl);
  check((await page.locator("main").textContent()).includes("abgesagt") && (await page.locator("main button:has-text('Besprechung ändern')").count()) === 0, "Termin zeigt „abgesagt“ und lässt sich nicht mehr ändern");

  // ── Projektleitung: Zeit reservieren ───────────────────────────────────────
  await go(page, "/kalender/auslastung");
  d = await dialog(page, "Zeit reservieren");
  const timo = await d.locator("[name=userId] option").evaluateAll((options) => options.find((o) => o.textContent.includes("Timo Aksoy"))?.value ?? "");
  await d.locator("[name=userId]").selectOption(timo);
  await d.locator("[name=weekOf]").fill("2026-12-09");
  await d.locator("[name=minutes]").fill("8");
  await d.locator("[name=note]").fill(`Akquise ${stamp}`);
  check(await submit(page, "Zeit reservieren"), "Zeit reserviert");
  await go(page, `/kalender/auslastung?person=${timo}&woche=2026-12-07`);
  check((await hasText(page, `Akquise ${stamp}`)) && (await page.locator("#woche").textContent()).includes("reserviert 8:00 Std."), "Reservierung steht in der Woche und in der Summe");
  page.once("dialog", (dlg) => dlg.accept());
  await page.locator("#woche button[aria-label='Reservierung entfernen']").first().click();
  await page.waitForFunction((text) => !document.querySelector("#woche")?.textContent.includes(text), `Akquise ${stamp}`, { timeout: 10000 }).catch(() => {});
  check(!(await page.locator("#woche").textContent()).includes(`Akquise ${stamp}`), "Reservierung entfernt");

  // ── Vertretung: Stand sehen, Aufgabe übernehmen ────────────────────────────
  await go(page, "/kalender/vertretung");
  const cover = await page.locator("main").textContent();
  check(/person=/.test(page.url()) && cover.includes("Lea Sommer") && cover.includes("Vertretung: Jonas Meier"), "Vertretungsansicht öffnet die Person, die ich vertrete");
  check(cover.includes("Letzter Stand") && cover.includes("Ansprechpartner") && cover.includes("Offene Risiken"), "Stand, Ansprechpartner und Risiken je Auftrag");
  const takeButtons = page.locator("main button:has-text('Übernehmen')");
  const before = await takeButtons.count();
  if (before > 0) {
    await takeButtons.first().click();
    await page.waitForFunction((n) => document.querySelectorAll("main button").length > 0 && [...document.querySelectorAll("main button")].filter((b) => b.textContent.includes("Übernehmen")).length < n, before, { timeout: 10000 }).catch(() => {});
  }
  check(before > 0 && (await takeButtons.count()) === before - 1, "Aufgabe als Vertretung übernommen");
  check((await overflowX(page)).length === 0, "Vertretungsansicht läuft nicht über");
  await lead.close();

  // ── Mitarbeiterin: eigene Abwesenheit, Überschneidung wird abgelehnt ───────
  const staff = await open({ user: "mitarbeit@shield-digital.example", viewport: "phone" });
  const sp = staff.page;
  await go(sp, "/kalender/auslastung");
  check((await sp.locator("main button:has-text('Zeit reservieren')").count()) === 0, "Ohne Auftragsführung keine Reservierung");
  d = await dialog(sp, "Abwesenheit eintragen");
  check((await d.locator("select[name=userId]").count()) === 0, "Mitarbeiterin trägt nur die eigene Abwesenheit ein");
  await d.locator("[name=fromDate]").fill("2027-01-11");
  await d.locator("[name=toDate]").fill("2027-01-12");
  await d.locator("[name=kind]").selectOption("Fortbildung");
  await d.locator("[name=note]").fill(`Schulung ${stamp}`);
  check(await submit(sp, "Abwesenheit eintragen"), "Abwesenheit eingetragen");
  check(await hasText(sp, `Schulung ${stamp}`), "Abwesenheit steht in der Liste");
  d = await dialog(sp, "Abwesenheit eintragen");
  await d.locator("[name=fromDate]").fill("2027-01-12");
  await d.locator("[name=toDate]").fill("2027-01-13");
  await sp.click("dialog.dialog[open] button[type=submit]");
  await sp.waitForSelector("dialog.dialog[open] [role=alert]");
  check(true, "Überschneidende Abwesenheit wird abgelehnt");
  await sp.keyboard.press("Escape");
  sp.once("dialog", (dlg) => dlg.accept());
  await sp.locator(`main li:has-text('Schulung ${stamp}') button[aria-label='Abwesenheit entfernen']`).click();
  await sp.waitForFunction((text) => !document.querySelector("main")?.textContent.includes(text), `Schulung ${stamp}`, { timeout: 10000 }).catch(() => {});
  check(!(await sp.locator("main").textContent()).includes(`Schulung ${stamp}`), "Abwesenheit entfernt");
  for (const url of ["/kalender", "/kalender?ansicht=liste", "/kalender/auslastung"]) {
    await go(sp, url);
    check((await overflowX(sp)).length === 0, `${url} läuft auf dem Smartphone nicht über`);
  }
  await staff.close();

  // ── Freelancer: nur Eigenes ────────────────────────────────────────────────
  const free = await open({ user: "freelancer@shield-digital.example" });
  const fp = free.page;
  await go(fp, "/kalender?sicht=team&monat=2026-12");
  const freeText = await fp.locator("main").textContent();
  check((await fp.locator("main a:has-text('Team')").count()) === 0, "Freelancer hat keine Teamsicht");
  check(!freeText.includes("Wiedervorlage") && !freeText.includes("RE-2026-"), "Freelancer sieht weder Wiedervorlagen noch Rechnungstermine");
  check((await fp.locator("main nav a:has-text('Vertretung')").count()) === 0, "Freelancer hat keinen Reiter „Vertretung“");
  check((await go(fp, "/kalender/vertretung")).status() === 403, "Vertretungsansicht ohne Recht: 403");
  await go(fp, "/kalender/auslastung");
  const rows = await fp.locator("main table tbody tr").count();
  check(rows === 1 && (await fp.locator("main table tbody").textContent()).includes("Timo Aksoy"), "Auslastung zeigt dem Freelancer nur die eigene Zeile");
  check((await go(fp, meetingUrl)).status() === 404, "Besprechung eines fremden Auftrags: 404");
  await free.close();

  // ── Kunde und ohne Anmeldung ───────────────────────────────────────────────
  const client = await open({ user: "m.hofstetter@lindgruen-gartenbau.example" });
  const response = await go(client.page, "/kalender");
  check(response.status() === 403 || !new URL(client.page.url()).pathname.startsWith("/kalender"), "Kunde erreicht den Kalender nicht");
  await client.close();
  const anonymous = await open({});
  await go(anonymous.page, "/kalender/auslastung");
  check(new URL(anonymous.page.url()).pathname.startsWith("/anmelden"), "Ohne Anmeldung führt die Auslastung zur Anmeldung");
  await anonymous.close();

  console.log(failures.length ? `\n${failures.length} Prüfung(en) fehlgeschlagen.` : "\nAlle Prüfungen bestanden.");
  process.exit(failures.length ? 1 : 0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
