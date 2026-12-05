// Google Ads und Werbedaten am Demoauftrag AU-2026-0002 (Lindgrün).
//   node e2e/google-ads.cjs            (E2E_SHOTS=/pfad legt zusätzlich Bilder ab)
// Prüft alle Bereiche auf 1440 und 390 px, einen Textentwurf mit Zeichengrenze, Journal,
// Budgetänderung (nur Plan), CSV-Import zweimal ohne Verdopplung, die Rückmeldung des Kunden
// zur Anfragequalität im Portal und dass Mitarbeit und Freelancer kein Honorar sehen.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { open, go, shot, overflowX } = require("./lib.cjs");

const SHOTS = process.env.E2E_SHOTS || "";
const AREAS = ["stand", "plan", "texte", "messung", "budget", "journal", "anfragen"];
const failures = [];
const check = (ok, text) => {
  console.log(`${ok ? "ok  " : "FEHL"} ${text}`);
  if (!ok) failures.push(text);
};
const text = (page) => page.locator("main").innerText();
const dialog = (page) => page.locator("dialog.dialog[open]");
/** Wartet, bis der Text nach dem Speichern auf der Seite steht. */
const appears = (page, needle) => page.locator("main").getByText(needle).first().waitFor({ timeout: 15000 }).catch(() => {});

async function openDialog(page, trigger) {
  await page.locator(`main button:has-text("${trigger}")`).first().click();
  await page.waitForSelector("dialog.dialog[open]");
  return dialog(page);
}

async function submitDialog(page, button) {
  await dialog(page).locator(`button[type=submit]:has-text("${button}")`).click();
  try {
    await page.waitForSelector("dialog.dialog[open]", { state: "detached", timeout: 15000 });
    await page.waitForLoadState("networkidle");
    return true;
  } catch {
    return false;
  }
}

async function pictures(session, base, suffix) {
  for (const area of AREAS) {
    const response = await go(session.page, `${base}/google-ads?bereich=${area}`);
    const over = await overflowX(session.page);
    check(response.status() === 200 && over.length === 0, `${area} (${suffix}): Status ${response.status()}${over.length ? `, Überlauf: ${over.join("; ")}` : ", kein Überlauf"}`);
    if (SHOTS) await shot(session.page, path.join(SHOTS, `w12-${area}-${suffix}.png`));
  }
  const response = await go(session.page, `${base}/werbedaten?plattform=google`);
  const over = await overflowX(session.page);
  check(response.status() === 200 && over.length === 0, `werbedaten (${suffix}): Status ${response.status()}${over.length ? `, Überlauf: ${over.join("; ")}` : ", kein Überlauf"}`);
  if (SHOTS) await shot(session.page, path.join(SHOTS, `w12-werbedaten-${suffix}.png`));
}

(async () => {
  const stamp = Date.now().toString(36);
  const lead = await open({ user: "projektleitung@shield-digital.example" });
  const page = lead.page;
  page.on("dialog", (d) => d.accept());
  await go(page, "/auftraege?q=AU-2026-0002");
  const orderHref = await page.evaluate(() => {
    const hit = [...document.querySelectorAll("main a[href^='/auftraege/']")].find((a) => (a.closest("tr, li, article") || a).textContent.includes("AU-2026-0002"));
    return hit ? hit.getAttribute("href").split("?")[0].split("/").slice(0, 3).join("/") : null;
  });
  check(!!orderHref, `Auftrag AU-2026-0002 gefunden (${orderHref})`);
  if (!orderHref) process.exit(1);
  const orderId = orderHref.split("/")[2];

  // ── Alle Bereiche, Desktop ────────────────────────────────────────────────
  await pictures(lead, orderHref, "desktop");
  await go(page, `${orderHref}/google-ads`);
  let body = await text(page);
  check(body.includes("nichts an Google übertragen"), "Seite ist als Planung gekennzeichnet");
  check(body.includes("nicht verbunden"), "Fehlende Kontoverbindung wird genannt");
  check(body.includes("Kein Umsatz der Agentur") && body.includes("Honorar der Agentur"), "Werbebudget und Honorar stehen getrennt");
  for (const area of AREAS) {
    await go(page, `${orderHref}/google-ads?bereich=${area}`);
    const risky = await page.locator("main button, main a.btn").evaluateAll((els) => els.map((e) => e.textContent.trim()).filter((t) => /veröffentlich|schalten|live stellen|budget ausgeben|an google (senden|übertragen)/i.test(t)));
    if (risky.length) check(false, `${area}: Schaltfläche mit Außenwirkung gefunden (${risky.join(", ")})`);
  }
  check(true, "Keine Schaltfläche veröffentlicht Anzeigen oder gibt Budget aus");

  // ── Textwerkstatt: Zeichengrenze greift im Zähler und auf dem Server ──────
  await go(page, `${orderHref}/google-ads?bereich=texte`);
  let d = await openDialog(page, "Variante schreiben");
  const titles = d.locator("input[name='headlines[]']");
  await titles.nth(0).fill("Dieser Anzeigentitel ist eindeutig viel zu lang");
  check((await d.innerText()).includes("47/30"), "Zeichenzähler zeigt 47/30");
  await titles.nth(1).fill("Gartenbau vom Meisterbetrieb");
  await d.locator("textarea[name='descriptions[]']").nth(0).fill("Planung, Bau und Pflege aus einer Hand. Jetzt Termin vereinbaren.");
  await d.locator("input[name=label]").fill(`Prüfvariante ${stamp}`);
  check(!(await submitDialog(page, "Variante anlegen")) && /zu lang/.test(await dialog(page).innerText()), "Zu langer Titel wird abgelehnt, Fehler steht am Feld");
  await titles.nth(0).fill("Gartenbau in Bonn anfragen");
  check((await dialog(page).innerText()).includes("Gartenbau in Bonn anfragen | Gartenbau vom Meisterbetrieb"), "Vorschau schreibt mit");
  check(await submitDialog(page, "Variante anlegen"), "Variante innerhalb der Grenzen angelegt");
  await appears(page, `Prüfvariante ${stamp}`);
  body = await text(page);
  check(body.includes(`Prüfvariante ${stamp}`) && body.includes("Entwurf") && body.includes("Vor der Vorlage beim Kunden fehlt noch"), "Entwurf erscheint mit Hinweis auf fehlende Angaben");
  const block = page.locator("article", { hasText: `Prüfvariante ${stamp}` });
  await block.locator("textarea[name=body]").fill(`Bitte Telefonnummer ergänzen ${stamp}`);
  await block.locator("button:has-text('Kommentar speichern')").click();
  await page.waitForSelector(`text=Bitte Telefonnummer ergänzen ${stamp}`, { timeout: 15000 }).catch(() => {});
  check((await text(page)).includes(`Bitte Telefonnummer ergänzen ${stamp}`), "Interner Kommentar gespeichert");
  await block.locator(`button[aria-label='Prüfvariante ${stamp} entfernen']`).click();
  await page.waitForSelector(`text=Prüfvariante ${stamp}`, { state: "detached", timeout: 15000 }).catch(() => {});
  check(!(await text(page)).includes(`Prüfvariante ${stamp}`), "Variante wieder entfernt");

  // ── Journal ───────────────────────────────────────────────────────────────
  await go(page, `${orderHref}/google-ads?bereich=journal`);
  d = await openDialog(page, "Änderung festhalten");
  await d.locator("[name=change]").fill(`Gebote für Mobilgeräte gesenkt ${stamp}`);
  await d.locator("[name=hypothesis]").fill("Weniger Klicks ohne Anfrage, gleiche Zahl an Formularen.");
  check(await submitDialog(page, "Im Journal festhalten"), "Journaleintrag gespeichert");
  await appears(page, `Gebote für Mobilgeräte gesenkt ${stamp}`);
  check((await text(page)).includes(`Gebote für Mobilgeräte gesenkt ${stamp}`), "Journaleintrag steht in der Liste");

  // ── Budget: bewusste Änderung, nur im Plan, mit Verlauf ───────────────────
  await go(page, `${orderHref}/google-ads?bereich=budget`);
  d = await openDialog(page, "Budgetplan ändern");
  await d.locator("[name=newMonthly]").fill("2.400,00");
  await d.locator("[name=effectiveFrom]").fill("2027-02-01");
  await d.locator("[name=reason]").fill(`Saisonstart im Frühjahr ${stamp}`);
  await d.locator("[name=confirmed]").check();
  check(await submitDialog(page, "Budgetplan ändern"), "Budgetänderung eingetragen");
  await appears(page, `Saisonstart im Frühjahr ${stamp}`);
  body = await text(page);
  check(body.includes(`Saisonstart im Frühjahr ${stamp}`) && body.includes("2.400,00") && body.includes("ab 01.02.2027") && body.includes("Jonas Meier"), "Verlauf nennt wer, wann, vorher, nachher und Grund");
  check(body.includes("So wird die Prognose gerechnet"), "Rechenweg der Prognose ist einsehbar");
  await page.locator("main button:has-text('Zurückziehen')").first().click();
  await page.waitForSelector(`text=Saisonstart im Frühjahr ${stamp}`, { state: "detached", timeout: 15000 }).catch(() => {});
  check(!(await text(page)).includes(`Saisonstart im Frühjahr ${stamp}`), "Geplante Änderung zurückgezogen");

  // ── CSV-Import zweimal ────────────────────────────────────────────────────
  const csv = path.join(os.tmpdir(), `w12-import-${stamp}.csv`);
  // Die Demodaten enthalten für Lindgrün Tageswerte bis 03.12.2026 (dort 538 Impressionen, 54,34 €,
  // 3 Conversions für „Gartenbau Bonn – Suche“). Die Datei berichtigt diesen Tag ohne Angabe der
  // Conversions, bringt den 04.12.2026 neu (einmal ohne, einmal mit Conversions) und eine Fehlerzeile.
  fs.writeFileSync(csv, ["Tag;Kampagne;Impressionen;Klicks;Kosten;Conversions", "03.12.2026;Gartenbau Bonn – Suche;512;31;41,20;", "04.12.2026;Gartenbau Bonn – Suche;498;27;38,75;", "04.12.2026;Gartenpflege – Suche;240;12;14,10;2", "kein Datum;Gartenbau Bonn – Suche;1;1;1,00;0"].join("\n"), "utf8");
  const importOnce = async () => {
    await go(page, `${orderHref}/werbedaten?plattform=google`);
    const dlg = await openDialog(page, "CSV importieren");
    await dlg.locator("input[type=file]").setInputFiles(csv);
    await dlg.locator("section[aria-label='Vorschau']").waitFor({ timeout: 20000 });
    const preview = await dlg.innerText();
    const skip = dlg.locator("input[type=checkbox]");
    if (await skip.count()) await skip.first().check();
    await dlg.locator("button.btn-primary:has-text('übernehmen')").click();
    await dlg.locator("button:has-text('Fertig')").waitFor({ timeout: 20000 });
    const outcome = await dlg.innerText();
    await dlg.locator("button:has-text('Fertig')").click();
    await page.waitForLoadState("networkidle");
    return { preview, outcome };
  };
  const first = await importOnce();
  check(/Zeile 5/.test(first.preview), "Vorschau meldet die fehlerhafte Zeile mit Zeilennummer");
  check(/Neu angelegt\s+2\b/.test(first.outcome) && /Berichtigt\s+1\b/.test(first.outcome), "Import nennt zwei neue und einen berichtigten Tageswert");
  const dayRow = (day, campaign) => page.locator("main table.tbl tbody tr", { hasText: day }).filter({ hasText: campaign }).first();
  await dayRow("04.12.2026", "Gartenbau Bonn – Suche").waitFor({ timeout: 15000 }).catch(() => {});
  body = await text(page);
  const rowsAfterFirst = (body.match(/0[34]\.12\.2026\s+Gartenbau Bonn – Suche/g) || []).length;
  check(rowsAfterFirst === 2, `Zwei Tageswerte der Kampagne stehen in der Liste (${rowsAfterFirst})`);
  const cells = async (row) => (await row.locator("td").allInnerTexts()).map((c) => c.trim());
  const emptyRow = await cells(dayRow("04.12.2026", "Gartenbau Bonn – Suche"));
  check(emptyRow[2] === "498" && /^38,75/.test(emptyRow[4]) && emptyRow[5] === "–", `Leere Conversion-Zelle eines neuen Tages bleibt „–“, nicht 0 (${emptyRow[5]})`);
  const fullRow = await cells(dayRow("04.12.2026", "Gartenpflege – Suche"));
  check(fullRow[2] === "240" && fullRow[5] === "2", "Genannte Conversions werden übernommen");
  const fixedRow = await cells(dayRow("03.12.2026", "Gartenbau Bonn – Suche"));
  check(fixedRow[2] === "512" && /^41,20/.test(fixedRow[4]) && fixedRow[5] === "3", `Berichtigter Tag: neue Werte, die leere Zelle überschreibt die bekannten 3 Conversions nicht (${fixedRow[5]})`);
  const second = await importOnce();
  check(/nichts geändert und nichts doppelt angelegt/.test(second.outcome), "Zweiter Import ändert nichts");
  body = await text(page);
  const rowsAfterSecond = (body.match(/0[34]\.12\.2026\s+Gartenbau Bonn – Suche/g) || []).length;
  check(rowsAfterSecond === 2 && (await page.locator("main table.tbl tbody tr", { hasText: "04.12.2026" }).count()) === 2, `Nach dem zweiten Import weiterhin zwei Zeilen (${rowsAfterSecond})`);
  check(body.includes("Nicht verbunden."), "Werbedaten nennen die fehlende Verbindung und den Datenstand");
  fs.unlinkSync(csv);

  // ── Anfrage erfassen, Kunde bewertet im Portal ────────────────────────────
  await go(page, `${orderHref}/google-ads?bereich=anfragen`);
  d = await openDialog(page, "Anfrage erfassen");
  await d.locator("[name=label]").fill(`Anfrage Teichbau ${stamp}`);
  check(await submitDialog(page, "Anfrage erfassen"), "Anfrage intern erfasst");
  body = await text(page);
  check(body.includes("Kosten je qualifizierter Anfrage werden nicht berechnet") || /Gerechnet: Werbekosten/.test(body), "Kosten je qualifizierter Anfrage: Wert mit Rechenweg oder „–“ mit Begründung");

  const client = await open({ user: "m.hofstetter@lindgruen-gartenbau.example", viewport: "phone" });
  const portal = `/portal/auftraege/${orderId}/anfragen`;
  const portalResponse = await go(client.page, portal);
  const portalOver = await overflowX(client.page);
  check(portalResponse.status() === 200 && portalOver.length === 0, `Portal Anfragen (390 px): Status ${portalResponse.status()}${portalOver.length ? `, Überlauf: ${portalOver.join("; ")}` : ", kein Überlauf"}`);
  if (SHOTS) await shot(client.page, path.join(SHOTS, "w12-portal-anfragen-phone.png"));
  await client.page.locator(`button[aria-label='„Anfrage Teichbau ${stamp}“: qualifiziert']`).click();
  await client.page.waitForSelector(`#bewertet ~ ul li:has-text("Anfrage Teichbau ${stamp}")`, { timeout: 15000 }).catch(() => {});
  const rated = await client.page.locator("li", { hasText: `Anfrage Teichbau ${stamp}` }).first().innerText();
  check(/qualifiziert/.test(rated) && /von Ihnen/.test(rated), "Kunde hat die Anfrage als qualifiziert gemeldet");
  check(!/650,00|Honorar|Tagesbudget/.test(await client.page.locator("main").innerText()), "Portal zeigt keine internen Zahlen");
  await client.close();
  await go(page, `${orderHref}/google-ads?bereich=anfragen`);
  const internal = await page.locator("li", { hasText: `Anfrage Teichbau ${stamp}` }).first().innerText();
  check(/qualifiziert/.test(internal) && /gemeldet von Marlene Hofstetter/.test(internal), "Rückmeldung steht intern mit Namen des Kunden");
  await lead.close();

  const stranger = await open({ user: "c.wessel@hotel-seeblick.example" });
  await go(stranger.page, portal);
  check(!(await stranger.page.locator("body").innerText()).includes("Anfrage Teichbau"), "Anderer Kunde sieht die Anfragen nicht");
  await stranger.close();

  // ── Smartphone ────────────────────────────────────────────────────────────
  const phone = await open({ user: "projektleitung@shield-digital.example", viewport: "phone" });
  await pictures(phone, orderHref, "phone");
  await phone.close();

  // ── Rollen ohne Finanzrecht ───────────────────────────────────────────────
  for (const email of ["mitarbeit@shield-digital.example", "freelancer@shield-digital.example"]) {
    const session = await open({ user: email });
    const seen = [];
    for (const area of ["stand", "budget"]) {
      const response = await go(session.page, `${orderHref}/google-ads?bereich=${area}`);
      seen.push(response.status());
      const content = await text(session.page);
      if (/Honorar der Agentur|650,00/.test(content)) check(false, `${email}: Honorar sichtbar in „${area}“`);
      if (await session.page.locator("main button:has-text('Budgetplan ändern')").count()) check(false, `${email}: darf den Budgetplan ändern`);
    }
    check(seen.every((s) => s === 200), `${email.split("@")[0]}: Bereich erreichbar, kein Honorar, keine Budgetänderung`);
    if (SHOTS) await shot(session.page, path.join(SHOTS, `w12-budget-${email.split("@")[0]}.png`));
    await session.close();
  }

  console.log(failures.length ? `\n${failures.length} Prüfung(en) fehlgeschlagen.` : "\nGoogle Ads: alle Prüfungen bestanden.");
  process.exit(failures.length ? 1 : 0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
