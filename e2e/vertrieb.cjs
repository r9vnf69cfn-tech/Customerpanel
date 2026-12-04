// Vertrieb und Angebotsportal (Abnahme 1): Anfrageformular → Pipeline → Anfrageakte mit Kunde,
// Gespräch nach Leitfaden und Angebot → Annahme im Kundenportal auf dem Smartphone → Auftrag.
//   node e2e/vertrieb.cjs [bilder-ordner]
// Braucht frische Demodaten (`npm run db:seed`) und verändert sie.
const path = require("node:path");
const { BASE, open, go, shot, overflowX } = require("./lib.cjs");

const failures = [];
const check = (ok, text) => {
  console.log(`${ok ? "ok  " : "FEHL"} ${text}`);
  if (!ok) failures.push(text);
};
const shots = process.argv[2];
const picture = async (page, name, fullPage = true) => {
  if (shots) await shot(page, path.join(shots, name), { fullPage });
};

async function hasText(page, text, timeout = 8000) {
  try {
    await page.waitForFunction((t) => document.body.textContent.includes(t), text, { timeout });
    return true;
  } catch {
    return false;
  }
}

async function fits(page, label) {
  const overflow = await overflowX(page);
  check(overflow.length === 0, `${label}: kein waagerechtes Scrollen${overflow.length ? ` (${overflow.join("; ")})` : ""}`);
}

const isoIn = (days) => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);

(async () => {
  const stamp = Date.now().toString(36);
  const company = `Hotel Seeblick ${stamp}`;
  const mail = `empfang-${stamp}@hotel-seeblick.example`;
  const quoteTitle = `Website für das Hotel ${stamp}`;

  // ── 1. Öffentliches Anfrageformular auf dem Smartphone, ohne Anmeldung ────────────────
  const anon = await open({ viewport: "phone" });
  let page = anon.page;
  let response = await go(page, "/vertrieb");
  check(new URL(page.url()).pathname === "/anmelden", "Ohne Anmeldung führt /vertrieb zur Anmeldung");

  // Ein Programm füllt auch das unsichtbare Feld aus: gleiche Bestätigung, aber keine Anfrage.
  response = await go(page, "/anfrage");
  check(response.status() === 200, "/anfrage ist ohne Anmeldung erreichbar");
  await page.check("input[name='services[]'][value=website]");
  await page.fill("[name=companyName]", `Roboter ${stamp}`);
  await page.fill("[name=contactName]", "Automat");
  await page.fill("[name=email]", `roboter-${stamp}@spam.example`);
  await page.evaluate(() => {
    document.querySelector("input[name=homepage]").value = "https://spam.example";
  });
  await page.check("input[name=consent]");
  await page.waitForTimeout(2700);
  await page.click("main button[type=submit]");
  await page.waitForURL(/\/anfrage\/danke/, { timeout: 15000 }).catch(() => {});
  check(new URL(page.url()).pathname === "/anfrage/danke", "Automatische Einsendung erhält dieselbe Bestätigung");

  await go(page, "/anfrage");
  await fits(page, "/anfrage (390 px)");
  check((await page.locator("[name^='q:']").count()) === 0, "Folgefragen erscheinen erst mit der gewählten Leistung");
  await page.check("input[name='services[]'][value=website]");
  await page.check("input[name='services[]'][value=google-ads]");
  const followUps = page.locator("select[name^='q:']");
  check((await followUps.count()) >= 2, "Gewählte Leistungen blenden ihre Folgefragen ein");
  await followUps.first().selectOption({ index: 1 });
  const followUpAnswer = await followUps.first().evaluate((el) => el.options[el.selectedIndex].textContent);
  await page.selectOption("[name=budgetRange]", { index: 2 });
  await page.selectOption("[name=desiredStart]", { index: 2 });
  await page.fill("[name=message]", `Wir möchten eine neue Website für das Hotel. Kennung ${stamp}`);
  await page.fill("[name=companyName]", company);
  await page.fill("[name=contactName]", "Carolin Wessel");
  await page.fill("[name=email]", "carolin@hotel");
  await page.fill("[name=phone]", "04521 555 01 20");
  await page.selectOption("[name=origin]", { label: "Empfehlung" });
  await page.check("input[name=consent]");
  await picture(page, "w10-anfrage-ausgefuellt-phone.png");
  await page.waitForTimeout(2700);
  await page.click("main button[type=submit]");
  check(await hasText(page, "gültige E-Mail-Adresse"), "Ungültige E-Mail-Adresse: Fehler steht am Feld, Eingaben bleiben");
  check((await page.inputValue("[name=companyName]")) === company, "Nach dem Fehler sind die Eingaben noch da");
  await page.fill("[name=email]", mail);
  await page.click("main button[type=submit]");
  await page.waitForURL(/\/anfrage\/danke/, { timeout: 15000 }).catch(() => {});
  check(new URL(page.url()).pathname === "/anfrage/danke" && (await hasText(page, "Vielen Dank")), "Anfrage gesendet, Bestätigungsseite erscheint");
  check(!(await page.locator("body").innerText()).includes("Betriebs GmbH"), "Die Bestätigung verrät nichts über bestehende Kunden");
  await fits(page, "/anfrage/danke (390 px)");
  await picture(page, "w10-anfrage-danke-phone.png");
  await anon.close();

  // ── 2. Ohne Vertriebsrecht kein Zugang ────────────────────────────────────────────────
  const staff = await open({ user: "mitarbeit@shield-digital.example" });
  for (const url of ["/vertrieb", "/vertrieb/auswertung", "/vertrieb/leitfaeden"]) {
    response = await go(staff.page, url);
    check(response.status() === 403, `Mitarbeit ohne Vertriebsrecht: ${url} → 403`);
  }
  await staff.close();

  // ── 3. Pipeline ───────────────────────────────────────────────────────────────────────
  const boss = await open({ user: "inhaberin@shield-digital.example" });
  page = boss.page;
  page.on("dialog", (dialog) => dialog.accept());
  await go(page, "/vertrieb");
  const fresh = page.locator("section[aria-label='Phase Neu'] li[data-lead]", { hasText: company });
  check((await fresh.count()) === 1, "Neue Anfrage steht in der Phase „Neu“");
  const leadId = await fresh.getAttribute("data-lead");
  const leadUrl = `/vertrieb/anfragen/${leadId}`;
  check((await fresh.innerText()).includes("Dublette"), "Karte weist auf mögliche Dubletten hin");
  check((await fresh.innerText()).includes("Kein nächster Schritt"), "Karte zeigt, dass der nächste Schritt fehlt");
  await picture(page, "w10-pipeline-desktop.png");

  // Verschieben über das Menü (Tastaturweg)
  const card = page.locator(`li[data-lead='${leadId}']`);
  await card.locator("button").first().click();
  await page.locator("[role=menuitem]", { hasText: "Qualifiziert" }).click();
  const moved = await page
    .waitForSelector(`section[aria-label='Phase Qualifiziert'] li[data-lead='${leadId}']`, { timeout: 10000 })
    .then(() => true)
    .catch(() => false);
  check(moved, "Über das Menü nach „Qualifiziert“ verschoben");

  // „Verloren“ verlangt einen Verlustgrund
  await card.locator("button").first().click();
  await page.locator("[role=menuitem]", { hasText: "Verloren" }).click();
  await page.waitForSelector("dialog.dialog[open] [name=lostReasonId]");
  await page.click("dialog.dialog[open] button[type=submit]");
  await page.waitForTimeout(400);
  check((await page.locator("dialog.dialog[open] [name=lostReasonId]").count()) === 1 && (await page.locator(`section[aria-label='Phase Qualifiziert'] li[data-lead='${leadId}']`).count()) === 1, "„Verloren“ ohne Verlustgrund wird nicht gespeichert");
  await page.locator("dialog.dialog[open] button", { hasText: "Abbrechen" }).click();

  // Verschieben mit der Maus
  await card.dragTo(page.locator("section[aria-label='Phase Neu']"));
  const dragged = await page
    .waitForSelector(`section[aria-label='Phase Neu'] li[data-lead='${leadId}']`, { timeout: 10000 })
    .then(() => true)
    .catch(() => false);
  check(dragged, "Mit der Maus zurück nach „Neu“ gezogen");

  await go(page, `/vertrieb?ansicht=liste&status=alle&q=${encodeURIComponent(`Roboter ${stamp}`)}`);
  check((await page.locator("main a[href^='/vertrieb/anfragen/']").count()) === 0, "Aus der automatischen Einsendung ist keine Anfrage entstanden");
  await go(page, `/vertrieb?ansicht=liste&q=${encodeURIComponent(company)}`);
  check((await page.locator(`main a[href='${leadUrl}']`).count()) === 1, "Listenansicht mit Suche findet die Anfrage");
  await picture(page, "w10-pipeline-liste-desktop.png");

  // Phasen anlegen und löschen
  await go(page, "/vertrieb");
  await page.locator("main button", { hasText: "Phasen" }).first().click();
  await page.waitForSelector("dialog.dialog[open] section[aria-label=Phasen]");
  const stageName = `Prüfphase ${stamp}`;
  const newStage = page.locator("dialog.dialog[open] form:has(button:has-text('Phase anlegen'))");
  await newStage.locator("[name=name]").fill(stageName);
  await newStage.locator("button[type=submit]").click();
  check(await hasText(page, "Phase angelegt"), "Neue Phase angelegt");
  const column = await page
    .waitForSelector(`section[aria-label='Phase ${stageName}']`, { state: "attached", timeout: 10000 })
    .then(() => true)
    .catch(() => false);
  check(column, "Die neue Phase erscheint als Spalte der Pipeline");
  await page.locator(`dialog.dialog[open] button[aria-label='${stageName} löschen']`).click();
  check(await hasText(page, "Phase gelöscht"), "Leere Phase wieder gelöscht");
  await page.keyboard.press("Escape");

  // Anfrage von Hand erfassen, Verlauf und Angaben pflegen, als unseriös aussortieren
  const manual = `Prüfkontakt ${stamp}`;
  await page.locator("main button", { hasText: "Anfrage erfassen" }).first().click();
  await page.waitForSelector("dialog.dialog[open] [name=companyName]");
  await page.fill("dialog.dialog[open] [name=companyName]", manual);
  const source = page.locator("dialog.dialog[open] [name=source]");
  if ((await source.evaluate((el) => el.tagName)) === "SELECT") await source.selectOption({ index: 1 });
  else await source.fill("Telefon");
  await page.locator("dialog.dialog[open] form:has([name=companyName]) button[type=submit]").click();
  await page.waitForURL(/\/vertrieb\/anfragen\/[^/]+$/, { timeout: 15000 }).catch(() => {});
  check(/\/vertrieb\/anfragen\/[^/]+$/.test(new URL(page.url()).pathname) && (await hasText(page, manual)), "Anfrage von Hand erfasst – die Akte öffnet sich");
  const entry = page.locator("form:has([name=body]):has(button:has-text('Festhalten'))");
  await entry.locator("[name=body]").fill(`Rückruf vereinbart ${stamp}`);
  await entry.locator("button[type=submit]").click();
  check(await hasText(page, `Rückruf vereinbart ${stamp}`), "Telefonat im Verlauf festgehalten");
  await page.locator("main button", { hasText: "Angaben bearbeiten" }).click();
  await page.waitForSelector("dialog.dialog[open] [name=phone]");
  await page.fill("dialog.dialog[open] [name=phone]", "0221 555 01 55");
  await page.locator("dialog.dialog[open] form:has([name=phone]) button[type=submit]").click();
  check(await hasText(page, "0221 555 01 55"), "Angaben der Anfrage geändert");
  await page.locator("main button", { hasText: "Als unseriös markieren" }).click();
  await page.waitForURL((url) => url.pathname === "/vertrieb", { timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(400);
  check(new URL(page.url()).pathname === "/vertrieb" && (await page.locator("li[data-lead]", { hasText: manual }).count()) === 0, "Als unseriös markierte Anfrage verschwindet aus der Pipeline");

  // ── 4. Dubletten prüfen und zusammenführen, Kunden anlegen ────────────────────────────
  await go(page, `/vertrieb?ansicht=liste&q=${encodeURIComponent("Bergmann & Söhne")}`);
  const carpenter = page.locator("main a[href^='/vertrieb/anfragen/']").first();
  if ((await carpenter.count()) === 0) {
    check(false, "Demoanfrage „Tischlerei Bergmann & Söhne“ gefunden (frische Demodaten nötig)");
  } else {
    await carpenter.click();
    await page.waitForURL(/\/vertrieb\/anfragen\/[^/]+$/);
    await page.waitForLoadState("networkidle");
    const dupes = page.locator("#dubletten");
    check((await dupes.count()) === 1 && (await dupes.innerText()).includes("gleiche E-Mail-Adresse"), "Anfrageakte nennt die frühere Anfrage und den Grund der Übereinstimmung");
    await picture(page, "w10-anfrage-dubletten-desktop.png");
    await dupes.locator("button", { hasText: "Hierher zusammenführen" }).first().click();
    check(await hasText(page, "zusammengeführt"), "Zusammengeführt – der Verlauf hält es fest");
    await page.waitForLoadState("networkidle");
    check((await page.locator("#dubletten button", { hasText: "Hierher zusammenführen" }).count()) === 0, "Nach dem Zusammenführen bleibt keine offene Dublette");
    await page.locator("#kunde button", { hasText: "Kunden anlegen" }).click();
    await page.waitForSelector("dialog.dialog[open] form");
    await page.locator("dialog.dialog[open] button[type=submit]").click();
    const linked = await page
      .waitForSelector("#kunde a[href^='/kunden/']", { timeout: 10000 })
      .then(() => true)
      .catch(() => false);
    check(linked, "Kunde aus der Anfrage angelegt und zugeordnet");
  }

  // ── 5. Anfrageakte: Kunde zuordnen, nächster Schritt, Gespräch, Angebot ───────────────
  await go(page, leadUrl);
  const body = await page.locator("main").innerText();
  check(body.includes(`Kennung ${stamp}`) && body.includes(followUpAnswer.trim()), "Anfrageakte zeigt Anliegen und Antworten aus dem Formular");
  const hit = page.locator("#kunde li", { hasText: "Hotel Seeblick Betriebs GmbH" });
  check((await hit.count()) >= 1, "Intern erscheint der bestehende Kunde als Treffer");
  await hit.first().locator("button", { hasText: "Zuordnen" }).click();
  const assigned = await page
    .waitForSelector("#kunde a[href^='/kunden/']:has-text('Hotel Seeblick Betriebs GmbH')", { timeout: 10000 })
    .then(() => true)
    .catch(() => false);
  check(assigned, "Bestehender Kunde zugeordnet");
  const companyHref = assigned ? await page.locator("#kunde a[href^='/kunden/']").first().getAttribute("href") : null;

  const stepForm = page.locator("form:has([name=nextStep])");
  await stepForm.locator("[name=nextStep]").fill("Erstgespräch führen");
  await stepForm.locator("[name=followUpAt]").fill(isoIn(3));
  await stepForm.locator("[name=ownerId]").selectOption({ label: "Katharina Brandt" });
  await stepForm.locator("button[type=submit]").click();
  check(await hasText(page, "Gespeichert"), "Nächster Schritt, Wiedervorlage und Verantwortliche gespeichert");
  await picture(page, "w10-anfrage-akte-desktop.png");

  await page.locator("#gespraech button[type=submit]").click();
  await page.waitForURL(/\/gespraech\//, { timeout: 15000 });
  await page.waitForLoadState("networkidle");
  await page.fill("[name='a:summary']", `Hotel mit 48 Zimmern am See. Kennung ${stamp}`);
  await page.fill("[name='a:zielgruppe']", `Urlaubsgäste und Tagungen. Kennung ${stamp}`);
  await page.selectOption("[name='a:budget']", { index: 2 });
  await page.fill("[name=notes]", "Entscheidung bis Monatsende.");
  await page.locator("form:has([name=sessionId]) button[type=submit]").click();
  check(await hasText(page, "Antworten gespeichert"), "Antworten des Gesprächs gespeichert");
  await page.waitForLoadState("networkidle");
  await picture(page, "w10-gespraech-desktop.png");
  await page.locator("#uebernahme button", { hasText: "in die Kundenakte übernehmen" }).click();
  check(await hasText(page, "Übernommen am"), "Antworten in die Kundenakte übernommen");
  if (companyHref) {
    await go(page, `${companyHref}/wissen`);
    check(await hasText(page, `Kennung ${stamp}`, 5000), "Kundenakte (Wissen) enthält die Antworten aus dem Gespräch");
  }

  // Angebot über den Editor anlegen, Paket mit Optionen einfügen, senden
  let quoteId = null;
  await go(page, leadUrl);
  try {
    await page.locator("main a", { hasText: "Angebot anlegen" }).first().click();
    await page.waitForURL(/\/vertrieb\/angebote\/neu/, { timeout: 15000 });
    await page.waitForLoadState("networkidle");
    await page.fill("[name=title]", quoteTitle);
    await page.locator("form:has([name=title]) button[type=submit]").click();
    await page.waitForURL(/\/vertrieb\/angebote\/(?!neu)[^/?]+/, { timeout: 15000 });
    await page.waitForLoadState("networkidle");
    quoteId = new URL(page.url()).pathname.split("/").pop();
    await page.locator("main button", { hasText: "Paket einfügen" }).first().click();
    await page.locator("dialog.dialog[open] li", { hasText: "Website und Google Ads" }).first().locator("button[type=submit]").click();
    if (!(await hasText(page, "Positionen eingefügt", 10000))) throw new Error("Das Paket wurde nicht eingefügt.");
    // Neu laden, damit der Sendedialog sicher den Stand mit den Positionen prüft.
    await go(page, `/vertrieb/angebote/${quoteId}`);
    await page.locator("main button", { hasText: "Angebot senden" }).first().click();
    await page.waitForSelector("dialog.dialog[open]");
    const sendable = (await page.locator("dialog.dialog[open] form [name=versionId]").count()) > 0;
    if (!sendable) throw new Error(`Senden gesperrt: ${(await page.locator("dialog.dialog[open]").innerText()).replace(/\s+/g, " ").slice(0, 300)}`);
    await page.locator("dialog.dialog[open] form button[type=submit]").click();
    await page.waitForSelector("dialog.dialog[open]", { state: "detached", timeout: 15000 }).catch(() => {});
    await page.waitForLoadState("networkidle");
    check(true, "Angebot aus der Anfrage angelegt, Paket mit Optionen eingefügt und gesendet (Editor von Paket 1)");
  } catch (error) {
    check(false, `Angebot über den Editor anlegen und senden: ${String(error.message).split("\n")[0]}`);
  }
  await go(page, leadUrl);
  check(!quoteId || (await page.locator(`main a[href='/vertrieb/angebote/${quoteId}']`).count()) >= 1, "Anfrageakte führt das neue Angebot");

  // ── 6. Kundenportal auf dem Smartphone: prüfen, wählen, fragen, annehmen ──────────────
  const client = await open({ user: "c.wessel@hotel-seeblick.example", viewport: "phone" });
  const portal = client.page;
  await go(portal, "/portal/angebote");
  await fits(portal, "/portal/angebote (390 px)");
  await picture(portal, "w10-portal-angebote-phone.png");
  const withOptions = quoteId && (await portal.locator(`a[href='/portal/angebote/${quoteId}']`).count()) === 1;
  check(!!withOptions, "Das neue Angebot steht im Portal der Empfängerin");
  let target = withOptions ? `/portal/angebote/${quoteId}` : await portal.locator("a[href^='/portal/angebote/']").first().getAttribute("href");
  let orderHref = null;
  let chosenTitle = null;
  let versionPdf = null;
  if (!target) {
    check(false, "Im Portal liegt ein offenes Angebot");
  } else {
    await go(portal, target);
    await fits(portal, "Angebot im Portal (390 px)");
    check(await hasText(portal, "Gültig bis"), "Angebot zeigt die Gültigkeit der Fassung");
    versionPdf = await portal.locator("a[href^='/api/dokumente/angebot/']").first().getAttribute("href");
    const pdf = await portal.request.get(BASE + versionPdf);
    check(pdf.status() === 200 && (pdf.headers()["content-type"] || "").includes("pdf"), "PDF der Fassung lässt sich laden");
    const oneTime = portal.locator("[data-total=einmalig]");
    const monthly = portal.locator("[data-total=monatlich]");
    if (withOptions) {
      const before = await oneTime.innerText();
      const option = portal.locator("li[data-item]:has(input[type=checkbox])").first();
      chosenTitle = (await option.locator("label").innerText()).trim();
      await option.locator("input[type=checkbox]").check();
      const after = await oneTime.innerText();
      check(before !== after, `Option gewählt: Summe rechnet sofort neu (${before} → ${after})`);
      const monthlyBefore = await monthly.innerText();
      await portal.locator("li[data-item] input[type=radio]").nth(1).check();
      const monthlyAfter = await monthly.innerText();
      check(monthlyBefore !== monthlyAfter, `Variante gewählt: monatliche Summe rechnet neu (${monthlyBefore} → ${monthlyAfter})`);
      check((await portal.locator("li[data-item] input[type=radio]:checked").count()) === 1, "Aus einer Variantengruppe ist genau eine gewählt");
    }
    await picture(portal, "w10-portal-angebot-auswahl-phone.png");

    // Frage zu einer einzelnen Position
    await portal.locator("li[data-item] button", { hasText: "Frage zu dieser Position" }).first().click();
    await portal.waitForSelector("dialog.dialog[open] [name=body]");
    await portal.fill("dialog.dialog[open] [name=body]", `Ist die Abnahme vor Ort möglich? ${stamp}`);
    await portal.click("dialog.dialog[open] button[type=submit]");
    check(await hasText(portal, `Ist die Abnahme vor Ort möglich? ${stamp}`), "Frage zur Position steht am Angebot");
    await portal.waitForLoadState("networkidle");

    // Annehmen: ohne Bestätigung nicht, mit Bestätigung genau einmal
    const shown = await oneTime.innerText();
    await portal.click("#annahme button[type=submit]");
    await portal.waitForTimeout(500);
    check((await portal.locator("[data-annahme=bestaetigt]").count()) === 0, "Ohne Häkchen bei der Bestätigung wird nichts angenommen");
    await portal.check("#annahme input[name=confirm]");
    await picture(portal, "w10-portal-angebot-annahme-phone.png");
    await portal.click("#annahme button[type=submit]");
    const accepted = await portal
      .waitForSelector("[data-annahme=bestaetigt]", { timeout: 20000 })
      .then(() => true)
      .catch(() => false);
    check(accepted, "Angebot verbindlich angenommen");
    await portal.waitForLoadState("networkidle");
    const receipt = accepted ? await portal.locator("[data-annahme=bestaetigt]").innerText() : "";
    check(receipt.replace(/\s/g, "").includes(shown.replace(/\s/g, "")), `Bestätigter Betrag entspricht der angezeigten Summe (${shown})`);
    check(receipt.includes("Carolin Wessel"), "Die Bestätigung nennt, wer angenommen hat");
    check((await portal.locator("#annahme").count()) === 0, "Ein angenommenes Angebot lässt sich nicht noch einmal annehmen");
    if (chosenTitle) check((await portal.locator("li[data-item]", { hasText: chosenTitle }).innerText()).includes("Gewählt"), "Die gewählte Option ist an der Fassung festgehalten");
    await fits(portal, "Angenommenes Angebot (390 px)");
    await picture(portal, "w10-portal-angebot-angenommen-phone.png");
    const orderLink = portal.locator("[data-annahme=bestaetigt] a[href^='/portal/auftraege/']");
    if ((await orderLink.count()) === 1) {
      orderHref = await orderLink.getAttribute("href");
      response = await go(portal, orderHref);
      check(response.status() === 200, "Der Auftrag ist im Portal erreichbar");
      await fits(portal, "Auftrag im Portal (390 px)");
    } else {
      check(false, "Die Bestätigung führt zum Auftrag");
    }
  }
  await client.close();

  // ── 7. Fremder Kunde erreicht weder Angebot noch PDF ──────────────────────────────────
  if (target) {
    const other = await open({ user: "m.hofstetter@lindgruen-gartenbau.example", viewport: "phone" });
    response = await go(other.page, target);
    check(response.status() === 404, "Fremder Kunde: Angebot → 404");
    if (versionPdf) {
      const pdf = await other.page.request.get(BASE + versionPdf);
      check(pdf.status() === 404 || pdf.status() === 403, `Fremder Kunde: PDF → ${pdf.status()}`);
    }
    await other.close();
  }

  // ── 8. Ergebnis intern: Anfrage gewonnen, Auftrag vorhanden ───────────────────────────
  await go(page, leadUrl);
  check(await hasText(page, "Gewonnen", 5000), "Die Anfrage gilt nach der Annahme als gewonnen");
  await picture(page, "w10-anfrage-gewonnen-desktop.png");
  if (orderHref) {
    const orderId = orderHref.split("/").pop();
    response = await go(page, `/auftraege/${orderId}`);
    check(response.status() === 200 && (await hasText(page, withOptions ? quoteTitle : "Hotel Seeblick", 5000)), "Auftragsakte zum angenommenen Angebot ist vorhanden");
    await picture(page, "w10-auftrag-desktop.png");
  }

  // ── 9. Auswertung: jede Zahl führt zur Liste dahinter ─────────────────────────────────
  await go(page, "/vertrieb/auswertung");
  const total = page.locator("section[aria-labelledby=ueberblick] p.statement a").first();
  const count = Number((await total.innerText()).trim());
  check(count > 0 && (await hasText(page, "So wird gerechnet")), "Auswertung zeigt die Zahl der Anfragen und erklärt die Rechnung");
  await picture(page, "w10-auswertung-desktop.png");
  const won = page.locator("section[aria-labelledby=ueberblick] p.statement a").nth(2);
  const wonCount = Number((await won.innerText()).trim());
  await won.click();
  await page.waitForURL(/ansicht=liste/, { timeout: 10000 });
  await page.waitForLoadState("networkidle");
  check((await page.locator("main a[href^='/vertrieb/anfragen/']").count()) === wonCount, `Zahl „gewonnen“ (${wonCount}) führt zur Liste mit genau diesen Anfragen`);
  await go(page, "/vertrieb/auswertung?zeitraum=monat");
  const sold = page.locator("table.tbl a[href*='angebote=']").first();
  if ((await sold.count()) === 1) {
    const soldCount = Number((await sold.innerText()).trim());
    await sold.click();
    await page.waitForURL(/angebote=/, { timeout: 10000 });
    await page.waitForLoadState("networkidle");
    check((await page.locator("#angebote a[href^='/vertrieb/angebote/']").count()) === soldCount, `Verkaufte Leistung (${soldCount}) führt zu den angenommenen Angeboten`);
  } else {
    check(false, "Auswertung nennt verkaufte Leistungen dieses Monats");
  }

  // ── 10. Gesprächsleitfaden pflegen ────────────────────────────────────────────────────
  await go(page, "/vertrieb/leitfaeden");
  await page.locator("main a", { hasText: "Erstgespräch" }).first().click();
  await page.waitForURL(/\/vertrieb\/leitfaeden\/[^/]+$/);
  await page.waitForLoadState("networkidle");
  const guideUrl = new URL(page.url()).pathname;
  await page.locator("main button", { hasText: "Frage hinzufügen" }).click();
  const labels = page.locator("form:has([name=questions]) input[placeholder]:not([name])");
  await labels.last().fill(`Prüffrage ${stamp}`);
  await picture(page, "w10-leitfaden-desktop.png");
  await page.locator("form:has([name=questions]) button[type=submit]").click();
  check(await hasText(page, "Leitfaden gespeichert"), "Leitfaden gespeichert");
  await go(page, guideUrl);
  const values = await labels.evaluateAll((inputs) => inputs.map((input) => input.value));
  check(values.includes(`Prüffrage ${stamp}`), "Neue Frage steht nach dem Neuladen im Leitfaden");
  await page.locator("main button[aria-label$='entfernen']").last().click();
  await page.locator("form:has([name=questions]) button[type=submit]").click();
  await hasText(page, "Leitfaden gespeichert");
  await boss.close();

  // ── 11. Interne Seiten auf dem Smartphone ─────────────────────────────────────────────
  const phone = await open({ user: "inhaberin@shield-digital.example", viewport: "phone" });
  for (const [url, name] of [
    ["/vertrieb", "pipeline"],
    ["/vertrieb?ansicht=liste&status=alle", "pipeline-liste"],
    [leadUrl, "anfrage-akte"],
    ["/vertrieb/auswertung", "auswertung"],
    ["/vertrieb/leitfaeden", "leitfaeden"],
    [guideUrl, "leitfaden"],
  ]) {
    response = await go(phone.page, url);
    check(response.status() === 200, `${url} lädt auf dem Smartphone`);
    await fits(phone.page, `${url} (390 px)`);
    await picture(phone.page, `w10-${name}-phone.png`);
  }
  await phone.close();

  const consoleErrors = [...anon.errors, ...boss.errors, ...client.errors, ...phone.errors].filter((e) => !/favicon|Failed to load resource/.test(e));
  check(consoleErrors.length === 0, `Keine Fehler in der Browserkonsole${consoleErrors.length ? `: ${consoleErrors.slice(0, 3).join(" | ")}` : ""}`);

  console.log(failures.length ? `\n${failures.length} Prüfung(en) fehlgeschlagen.` : "\nAlle Prüfungen bestanden.");
  process.exit(failures.length ? 1 : 0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
