// Website, Support und Pflege (Paket 14).
//   node e2e/website.cjs
// Spielt am Demoauftrag AU-2026-0002 durch: Inventar und Launch-Prüfliste als Projektleitung,
// die Kundin liefert Inhalte auf dem Smartphone und meldet ein Anliegen mit Bildschirmfoto, die
// Mitarbeit gibt Rückmeldung am Feld, das Ticket wird eingeordnet und Zeit gegen das Kontingent
// gebucht. Ein fremder Kunde und ein freier Mitarbeiter sehen davon nichts.
// Bilder landen in E2E_OUT (Vorgabe e2e/.artifacts), wenn E2E_SHOTS=1 gesetzt ist.
const path = require("node:path");
const { open, go, shot, overflowX, ARTIFACTS } = require("./lib.cjs");

const failures = [];
const check = (ok, text) => {
  console.log(`${ok ? "ok  " : "FEHL"} ${text}`);
  if (!ok) failures.push(text);
};
const SHOTS = process.env.E2E_SHOTS === "1";
const snap = async (page, name) => {
  if (SHOTS) await shot(page, path.join(ARTIFACTS, `w14-${name}.png`));
};
const noOverflow = async (page, label) => {
  const over = await overflowX(page);
  check(over.length === 0, `${label}: kein waagerechter Überlauf${over.length ? ` (${over[0]})` : ""}`);
};
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
const toastText = (page, text) => page.waitForSelector(`text=${text}`, { timeout: 15000 }).then(() => true, () => false);

(async () => {
  const stamp = Date.now().toString(36);
  const headline = `Gärten, die bleiben ${stamp}`;
  const ticketTitle = `Kontaktformular sendet nicht ${stamp}`;

  // ── Projektleitung: Inventar, Unterseite, Launch-Prüfliste ────────────────
  const lead = await open({ user: "projektleitung@shield-digital.example" });
  let page = lead.page;
  await go(page, "/auftraege?q=AU-2026-0002");
  const orderHref = await page.$eval("main a[href^='/auftraege/c']", (a) => a.getAttribute("href"));
  const website = `${orderHref}/website`;
  let res = await go(page, website);
  check(res.status() === 200, "Projektleitung öffnet den Reiter Website");
  const rows = await page.locator("li[id^='seite-']").count();
  check(rows >= 6, `Seiteninventar zeigt die sechs Unterseiten (${rows})`);
  check((await page.locator("ol > li").count()) === 7, "Sieben Abschnitte von Struktur bis Übergabe");
  check(await page.locator("text=vereinbarten Runden verbraucht").isVisible(), "Korrekturrunden werden gezählt");
  await snap(page, "website-desktop");
  const pageHref = await page.$eval("li[id^='seite-'] a[href*='/website/seite/']", (a) => a.getAttribute("href"));
  res = await go(page, pageHref);
  check(res.status() === 200 && (await page.locator("text=Seite archivieren").first().isVisible()), "Unterseite mit Inhalten, Angaben, Design und Abnahme");
  await snap(page, "seite-desktop");
  res = await go(page, `${website}/launch`);
  const released = await page.locator("text=Der Launch ist freigegeben").count();
  if (!released) {
    const open = await page.locator("text=/fehl(t|en) noch/").count();
    const canRelease = await page.locator("button:has-text('Launch freigeben')").count();
    check(open > 0 ? canRelease === 0 : canRelease === 1, "„Launch freigeben“ erscheint erst, wenn kein Punkt mehr offen ist");
  }
  await snap(page, "launch-desktop");
  await lead.close();

  // ── Kundin auf dem Smartphone: Inhalte liefern ────────────────────────────
  const client = await open({ user: "m.hofstetter@lindgruen-gartenbau.example", viewport: "phone" });
  page = client.page;
  const portalOrder = `/portal${orderHref}`;
  res = await go(page, `${portalOrder}/inhalte`);
  check(res.status() === 200, "Kundin öffnet „Inhalte“ im Portal");
  await noOverflow(page, "Portal Inhalte 390 px");
  const first = page.locator("details[id^='seite-']").first();
  if ((await first.getAttribute("open")) === null) await first.locator("summary").click();
  const input = first.locator("input[type=text]").first();
  const editable = (await input.count()) > 0;
  if (editable) {
    await input.fill(headline);
    await first.locator("button:has-text('Zwischenstand speichern')").click();
    check(await toastText(page, "Zwischenstand gespeichert"), "Zwischenstand wird gespeichert");
    await go(page, `${portalOrder}/inhalte`);
    const again = page.locator("details[id^='seite-']").first();
    if ((await again.getAttribute("open")) === null) await again.locator("summary").click();
    check((await again.locator("input[type=text]").first().inputValue()) === headline, "Zwischenstand steht nach erneutem Öffnen im Feld");
    await snap(page, "inhalte-phone");
    await again.locator("button:has-text('Inhalte dieser Seite senden')").click();
    check(await toastText(page, "Gesendet"), "Inhalte der Seite werden gesendet");
  } else {
    check(true, "Überschrift der ersten Seite ist bereits angenommen (früherer Lauf)");
  }

  // ── Kundin: Anliegen mit Adresse und Bildschirmfoto melden ───────────────
  res = await go(page, "/portal/support/neu");
  check(res.status() === 200, "Kundin öffnet „Anliegen melden“");
  await noOverflow(page, "Portal Anliegen melden 390 px");
  await page.fill("[name=title]", ticketTitle);
  await page.fill("textarea[name=description]", "Nach dem Absenden erscheint keine Bestätigung, und bei uns kommt nichts an.");
  await page.fill("[name=url]", "www.lindgruen-gartenbau.example/kontakt");
  await page.setInputFiles("input[type=file]", { name: "formular.png", mimeType: "image/png", buffer: PNG });
  await page.waitForSelector("input[name=screenshotFileId]", { state: "attached", timeout: 20000 });
  await snap(page, "anliegen-phone");
  await page.click("button[type=submit]:has-text('Anliegen senden')");
  await page.waitForURL(/\/portal\/support\/c/, { timeout: 20000 });
  const portalTicket = new URL(page.url()).pathname;
  check(await page.locator(`h1:has-text('${ticketTitle}')`).isVisible(), "Anliegen ist gemeldet und zeigt Stand, Adresse und Bildschirmfoto");
  check(await page.locator("text=formular.png").isVisible(), "Bildschirmfoto hängt am Anliegen");
  await noOverflow(page, "Portal Anliegen 390 px");
  await snap(page, "anliegen-detail-phone");
  await client.close();

  // ── Mitarbeit: Rückmeldung am Feld, keine Rechte der Projektleitung ──────
  const staff = await open({ user: "mitarbeit@shield-digital.example" });
  page = staff.page;
  await go(page, pageHref);
  check((await page.locator("text=Seite archivieren").count()) === 0, "Mitarbeit kann keine Seite archivieren");
  if (editable) {
    check(await page.locator(`text=${headline}`).first().isVisible(), "Gelieferter Inhalt steht am Feld der Unterseite");
    await page.locator("li[id='feld-headline'] button:has-text('Überarbeitung erbitten')").click();
    await page.fill("dialog.dialog[open] [name=feedback]", "Bitte ohne Zusatz am Ende.");
    await page.click("dialog.dialog[open] button[type=submit]");
    check(await toastText(page, "Rückmeldung"), "Rückmeldung „bitte überarbeiten“ wird gespeichert");
  }
  await go(page, `${website}/launch`);
  check((await page.locator("button:has-text('Launch freigeben')").count()) === 0, "Mitarbeit kann den Launch nicht freigeben");
  const ticketsRes = await go(page, `/support?q=${encodeURIComponent(stamp)}`);
  check(ticketsRes.status() === 200 && (await page.locator(`text=${ticketTitle}`).count()) === 1, "Ticket aus dem Portal steht in der Supportliste");
  await page.click(`a:has-text('${ticketTitle}')`);
  await page.waitForURL(/\/support\/c/);
  const ticketHref = new URL(page.url()).pathname;
  await page.locator("li:has-text('Enthaltene Wartung') button:has-text('Wählen')").click();
  check(await toastText(page, "Einordnung gespeichert"), "Ticket als enthaltene Wartung eingeordnet");
  await page.waitForSelector("[name=hours]");
  await page.fill("[name=hours]", "0:30");
  await page.fill("form:has([name=hours]) [name=description]", "Empfängeradresse des Formulars korrigiert");
  await page.click("button[type=submit]:has-text('Zeit buchen')");
  check(await toastText(page, "Im Kontingent bleiben"), "Zeit läuft gegen das Kontingent des Vertrags");
  page.once("dialog", (d) => d.accept());
  await page.fill("form:has([name=waitForCustomer]) [name=body]", "Das Formular sendet wieder. Bitte testen Sie es einmal.");
  await page.click("button[type=submit]:has-text('Antwort an Kunden senden')");
  check(await toastText(page, "Antwort gesendet"), "Antwort an die Kundin wird bewusst gesendet");
  await go(page, ticketHref);
  await snap(page, "ticket-desktop");
  res = await go(page, "/support/pflege");
  check(res.status() === 200 && (await page.locator("article[id^='website-']").count()) >= 1, "Pflegeübersicht zeigt betreute Websites und Verlängerungen");
  check((await page.locator("text=Kosten je Zeitraum").count()) === 0 && (await page.locator("article >> text=€").count()) === 0, "Mitarbeit sieht keine Kosten der Verlängerungen");
  await snap(page, "pflege-desktop");
  await staff.close();

  // ── Kundin sieht Rückmeldung und Antwort ─────────────────────────────────
  const client2 = await open({ user: "m.hofstetter@lindgruen-gartenbau.example", viewport: "phone" });
  page = client2.page;
  if (editable) {
    await go(page, `${portalOrder}/inhalte`);
    check(await page.locator("text=Bitte ohne Zusatz am Ende.").first().isVisible(), "Rückmeldung steht im Portal direkt am Feld");
    await snap(page, "inhalte-rueckmeldung-phone");
  }
  await go(page, portalTicket);
  check(await page.locator("text=Das Formular sendet wieder").isVisible(), "Antwort der Agentur erscheint im Anliegen");
  check((await page.locator("text=/Enthaltene Wartung|Empfängeradresse/").count()) === 0, "Einordnung und Zeiten bleiben intern");
  await client2.close();

  // ── Fremder Kunde und freier Mitarbeiter ─────────────────────────────────
  const stranger = await open({ user: "selin@roesterei-morgenrot.example", viewport: "phone" });
  page = stranger.page;
  check((await go(page, `${portalOrder}/inhalte`)).status() === 404, "Fremder Kunde: Inhalte des Auftrags nicht gefunden");
  check((await go(page, portalTicket)).status() === 404, "Fremder Kunde: Anliegen nicht gefunden");
  await go(page, "/portal/support");
  check((await page.locator(`text=${ticketTitle}`).count()) === 0, "Fremder Kunde sieht das Anliegen nicht in seiner Liste");
  await stranger.close();

  const freelancer = await open({ user: "freelancer@shield-digital.example" });
  page = freelancer.page;
  check((await go(page, "/support")).status() === 403, "Freier Mitarbeiter: Support verweigert");
  check((await go(page, "/support/pflege")).status() === 403, "Freier Mitarbeiter: Pflege verweigert");
  check((await go(page, ticketHref)).status() === 403, "Freier Mitarbeiter: Ticket verweigert");
  // Im Demoauftrag arbeitet der freie Mitarbeiter mit: Er sieht den Reiter, verwaltet aber nichts.
  const freeRes = await go(page, website);
  check(freeRes.status() === 404 || (await page.locator("button:has-text('Seite anlegen')").count()) === 0, "Freier Mitarbeiter: Website nur lesend oder nicht gefunden");
  check(freeRes.status() === 404 || (await page.locator("button[aria-label^='Abschnitt']").count()) === 0, "Freier Mitarbeiter: keine Meilensteine änderbar");
  await freelancer.close();

  console.log(failures.length ? `\n${failures.length} Prüfung(en) fehlgeschlagen.` : "\nWebsite, Support, Pflege: alle Prüfungen bestanden.");
  process.exit(failures.length ? 1 : 0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
