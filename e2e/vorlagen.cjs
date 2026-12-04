// Vorlagen: Entwurf → Test → Veröffentlichung → neuer Auftrag, bestehender Auftrag, gezielte Übernahme.
//   E2E_BASE=http://localhost:3000 node e2e/vorlagen.cjs [bildordner]
// Die Inhaberin ändert Korrekturrunden und ergänzt eine Briefingfrage der Website-Vorlage, testet
// und veröffentlicht. Ein neuer Auftrag (Auftragsassistent) trägt die neue Frage, AU-2026-0002
// nicht – bis sie gezielt übernommen wird. Mitarbeit ohne Recht erhält 403.
const path = require("node:path");
const { open, go, shot } = require("./lib.cjs");

const OUT = process.argv[2] || null;
const failures = [];
const check = (ok, text) => {
  console.log(`${ok ? "ok  " : "FEHL"} ${text}`);
  if (!ok) failures.push(text);
};
const snap = async (page, name) => {
  if (OUT) await shot(page, path.join(OUT, `w17-${name}.png`));
};
const overflow = (page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
const toast = async (page, pattern) => {
  try {
    await page.waitForFunction((source) => new RegExp(source).test(document.body.innerText), pattern.source, { timeout: 15000 });
    return true;
  } catch {
    return false;
  }
};

(async () => {
  const stamp = Date.now().toString(36);
  const question = `Soll die Website barrierefrei umgesetzt werden? (${stamp})`;
  const owner = await open({ user: "inhaberin@shield-digital.example" });
  const page = owner.page;

  // ── Übersicht und Editor ──────────────────────────────────────────────────
  await go(page, "/vorlagen");
  check((await page.locator("main").innerText()).includes("Website-Projekt"), "Übersicht nennt die Website-Vorlage mit Stand und Aufträgen je Fassung");
  await snap(page, "01-uebersicht");
  await page.click("main a:has-text('Website-Projekt')");
  await page.waitForURL(/\/vorlagen\/[^/]+$/);
  const base = new URL(page.url()).pathname;
  await page.waitForSelector("button:has-text('Entwurf speichern')");

  // Korrekturrunden ändern
  await page.click("nav[aria-label='Bereiche der Vorlage'] button:has-text('Freigabe und Fristen')");
  const revisions = page.locator("label:has-text('Enthaltene Korrekturrunden') input");
  const current = await revisions.inputValue();
  const nextRevisions = current === "3" ? "4" : "3";
  await revisions.fill(nextRevisions);

  // Briefingfrage ergänzen
  await page.click("nav[aria-label='Bereiche der Vorlage'] button:has-text('Briefing')");
  const section = page.locator("section[aria-label='Abschnitt 2']");
  const countBefore = await section.locator("button[data-grip]").count();
  await section.locator("button:has-text('Frage hinzufügen')").click();
  const body = section.locator("li").nth(countBefore);
  await body.locator("label:has-text('Frage') input").first().fill(question);
  await body.locator("label:has-text('Feldtyp') select").selectOption("yesno");
  await body.locator("label:has-text('Pflichtfeld') input[type=checkbox]").check();
  await body.locator("label:has-text('Hilfetext') textarea").fill("Öffentliche Stellen sind dazu verpflichtet.");
  await body.locator("label:has-text('Hilfetext') textarea").press("Tab");

  // Fehler am Feld: doppelte Kennung
  const keyInput = body.locator("label:has-text('Kennung') input").last();
  const ownKey = await keyInput.inputValue();
  check(/^soll_die_website/.test(ownKey), `Kennung folgt dem Fragetext (${ownKey})`);
  await keyInput.fill("website_goal");
  check(await body.locator("[role=alert]:has-text('trägt schon eine andere Frage')").isVisible(), "doppelte Kennung steht als Fehler am Feld");
  check(/1 Fehler/.test(await page.locator("nav[aria-label='Bereiche der Vorlage']").innerText()), "Bereich „Briefing“ zählt den Fehler");
  await snap(page, "02-editor-fehler");
  await keyInput.fill(ownKey);
  check((await body.locator("[role=alert]").count()) === 0, "nach der Korrektur ist der Fehler weg");

  // Reihenfolge per Tastatur: neue Frage eine Stelle nach oben und wieder zurück
  const grip = section.locator(`button[data-grip='${countBefore}']`);
  await grip.focus();
  await page.keyboard.press("Alt+ArrowUp");
  const moved = await section.locator("li").nth(countBefore - 1).innerText();
  check(moved.includes(question) || (await section.locator("li").nth(countBefore - 1).locator("input").first().inputValue().catch(() => "")) === question, "Alt+Pfeil verschiebt die Frage per Tastatur");
  await page.keyboard.press("Alt+ArrowDown");

  await page.click("button:has-text('Entwurf speichern')");
  check(await toast(page, /Entwurf für Fassung \d+ gespeichert/), "Entwurf gespeichert (Meldung)");
  await page.waitForSelector("text=noch nicht veröffentlicht");
  await snap(page, "03-editor-entwurf");

  // ── Testen ────────────────────────────────────────────────────────────────
  await go(page, `${base}/testen`);
  const testText = await page.locator("main").innerText();
  check(testText.includes(question), "Test zeigt die neue Frage im Briefing des Kundenportals");
  check(new RegExp(`Enthaltene Korrekturrunden\\s*${nextRevisions}`).test(testText), `Test nennt ${nextRevisions} Korrekturrunden`);
  await page.locator("[aria-label='Vorschau des Briefings im Kundenportal'] label:has-text('Gibt es bereits eine Website?')").first().scrollIntoViewIfNeeded();
  const visibleBefore = await page.locator("[aria-label='Vorschau des Briefings im Kundenportal'] label:has-text('Was soll von der bisherigen Website')").count();
  await page.locator("[aria-label='Vorschau des Briefings im Kundenportal'] [role=radiogroup][aria-label='Gibt es bereits eine Website?'] label:has-text('Ja')").click();
  const visibleAfter = await page.locator("[aria-label='Vorschau des Briefings im Kundenportal'] label:has-text('Was soll von der bisherigen Website')").count();
  check(visibleBefore === 0 && visibleAfter === 1, "bedingte Frage erscheint in der Vorschau erst nach der passenden Antwort");
  await snap(page, "04-testen");

  // ── Veröffentlichen ───────────────────────────────────────────────────────
  await go(page, `${base}/veroeffentlichen`);
  const diffText = await page.locator("main").innerText();
  check(diffText.includes("Kommt hinzu") && diffText.includes(question), "Vergleich nennt die neue Frage unter „Kommt hinzu“");
  check(/Enthaltene Korrekturrunden: .+ → /.test(diffText), "Vergleich nennt die geänderten Korrekturrunden");
  await snap(page, "05-vergleich");
  await page.click("button[type=submit]:has-text('veröffentlichen')");
  await page.waitForTimeout(400);
  check(/Fassung \d+ veröffentlichen/.test(await page.locator("main").innerText()), "ohne Änderungsvermerk wird nichts veröffentlicht");
  await page.fill("textarea[name=changeNote]", `Barrierefreiheit abfragen, ${nextRevisions} Korrekturrunden (${stamp})`);
  await page.click("button[type=submit]:has-text('veröffentlichen')");
  check(await toast(page, /Fassung \d+ veröffentlicht\. Neue Aufträge/), "Veröffentlichung gemeldet");
  await page.waitForSelector("text=Kein Entwurf");
  await snap(page, "06-veroeffentlicht");

  // ── Bestehender Auftrag AU-2026-0002 behält seinen Stand ──────────────────
  await go(page, "/auftraege");
  const existingHref = await page.locator("main a:has-text('AU-2026-0002')").first().getAttribute("href");
  await go(page, `${existingHref}/material`);
  check(!(await page.locator("main").innerText()).includes(question), "AU-2026-0002 zeigt die neue Frage nicht");

  // ── Neuer Auftrag über den Auftragsassistenten ────────────────────────────
  await go(page, "/auftraege/neu");
  const company = await page.locator("select[name=kunde] option").evaluateAll((options) => options.map((o) => ({ value: o.value, text: o.textContent })).find((o) => /Hotel|Seeblick/.test(o.text || "")) ?? options.map((o) => ({ value: o.value, text: o.textContent })).filter((o) => o.value).pop());
  const serviceId = await page.locator("label:has-text('Website mit sechs Unterseiten')").first().getAttribute("for");
  await go(page, `/auftraege/neu?kunde=${company.value}&l=${(serviceId || "").replace(/^l-/, "")}`);
  const wizard = await page.locator("main").innerText();
  check(new RegExp(`${nextRevisions} Korrekturrunden enthalten`).test(wizard), `Assistent nennt ${nextRevisions} Korrekturrunden für die Website`);
  await snap(page, "07-assistent");
  await page.fill("input[name=title]", `Website ${stamp}`);
  await page.locator("button[type=submit].btn-lg").click();
  await page.waitForURL(/\/auftraege\/(?!neu)[^/?]+/, { timeout: 30000 });
  const newOrder = new URL(page.url()).pathname.split("/").slice(0, 3).join("/");
  await go(page, `${newOrder}/material`);
  check((await page.locator("main").innerText()).includes(question), "neuer Auftrag trägt die neue Briefingfrage");
  await snap(page, "08-neuer-auftrag");

  // ── Gezielte Übernahme ────────────────────────────────────────────────────
  await go(page, `${base}/auftraege`);
  const row = page.locator("main li:has-text('AU-2026-0002')").first();
  check(await row.isVisible(), "AU-2026-0002 steht unter den laufenden Aufträgen mit älterer Fassung");
  await row.locator("a:has-text('ansehen')").click();
  await page.waitForSelector("button[type=submit]:has-text('Auf Auftrag AU-2026-0002 übernehmen')");
  await snap(page, "09-uebernahme-vorschau");
  const picks = page.locator("input[name='pick[]']");
  const n = await picks.count();
  for (let i = 0; i < n; i++) {
    const label = await picks.nth(i).evaluate((el) => el.closest("label").innerText);
    if (!label.includes(question)) await picks.nth(i).uncheck();
  }
  page.once("dialog", (dialog) => dialog.accept());
  await page.click("button[type=submit]:has-text('Auf Auftrag AU-2026-0002 übernehmen')");
  check(await toast(page, /1 Teil in AU-2026-0002 übernommen/), "nur die ausgewählte Frage wurde übernommen");
  await go(page, `${existingHref}/material`);
  check((await page.locator("main").innerText()).includes(question), "AU-2026-0002 zeigt die Frage nach der gezielten Übernahme");

  // ── E-Mail-Vorlage ────────────────────────────────────────────────────────
  await go(page, "/vorlagen/e-mails/briefing.sent");
  const subject = `Ihr Briefing für „{auftrag}“ – ${stamp}`;
  await page.fill("input[name=subject]", "Briefing {kunde}");
  await page.click("button[type=submit]:has-text('Entwurf speichern')");
  check(await page.getByText(/Unbekannter Platzhalter \{kunde\}/).first().waitFor({ timeout: 10000 }).then(() => true, () => false), "unbekannter Platzhalter steht als Fehler am Betreff");
  await page.fill("input[name=subject]", subject);
  await page.click("button[type=submit]:has-text('Entwurf speichern')");
  check(await toast(page, /Entwurf gespeichert\. Versendet wird weiter/), "E-Mail-Entwurf gespeichert");
  await page.waitForSelector("text=Entwurf – noch nicht veröffentlicht");
  check((await page.locator("main").innerText()).includes(`Ihr Briefing für „Neue Website und Google Ads“ – ${stamp}`), "Vorschau setzt Beispielwerte in den Entwurf ein");
  await page.click("button:has-text('Test-E-Mail an mich senden')");
  check(await toast(page, /liegt mit Beispielwerten im Testpostfach/), "Test-E-Mail liegt im Testpostfach");
  await snap(page, "10-e-mail-entwurf");
  await page.click("button:has-text('Veröffentlichen …')");
  await page.click("dialog.dialog[open] button[type=submit]");
  check(await toast(page, /veröffentlicht\. Neue Nachrichten/), "E-Mail-Vorlage veröffentlicht");
  await go(page, "/einstellungen/testpostfach");
  check((await page.locator("main").innerText()).includes(`[Test] Ihr Briefing für „Neue Website und Google Ads“ – ${stamp}`), "Testpostfach zeigt die Test-E-Mail");
  check(owner.errors.filter((e) => !/403|favicon/.test(e)).length === 0, `keine Konsolenfehler (${owner.errors.slice(0, 2).join(" | ")})`);
  await owner.close();

  // ── Smartphone 390 px ─────────────────────────────────────────────────────
  const phone = await open({ user: "inhaberin@shield-digital.example", viewport: "phone" });
  for (const [name, url] of [
    ["uebersicht", "/vorlagen"],
    ["editor", base],
    ["testen", `${base}/testen`],
    ["veroeffentlichen", `${base}/veroeffentlichen`],
    ["auftraege", `${base}/auftraege`],
    ["vorschlaege", `${base}/vorschlaege`],
    ["e-mails", "/vorlagen/e-mails"],
    ["e-mail", "/vorlagen/e-mails/briefing.sent"],
  ]) {
    await go(phone.page, url);
    if (name === "editor") {
      await phone.page.locator("section[aria-label='Abschnitt 1'] li button[aria-expanded]").first().click();
      await phone.page.waitForTimeout(150);
    }
    const over = await overflow(phone.page);
    check(over <= 0, `390 px ohne waagerechten Überlauf: ${url}${over > 0 ? ` (+${over}px)` : ""}`);
    await snap(phone.page, `phone-${name}`);
  }
  await phone.close();

  // ── Ohne Recht ────────────────────────────────────────────────────────────
  const staff = await open({ user: "mitarbeit@shield-digital.example" });
  for (const url of ["/vorlagen", base, `${base}/testen`, `${base}/veroeffentlichen`, `${base}/auftraege`, "/vorlagen/e-mails", "/vorlagen/e-mails/briefing.sent"]) {
    const response = await go(staff.page, url);
    check(response.status() === 403, `Mitarbeit erhält 403: ${url} (${response.status()})`);
  }
  await snap(staff.page, "11-ohne-recht");
  await staff.close();

  console.log(failures.length ? `\n${failures.length} Prüfung(en) fehlgeschlagen.` : "\nAlle Prüfungen bestanden.");
  process.exit(failures.length ? 1 : 0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
