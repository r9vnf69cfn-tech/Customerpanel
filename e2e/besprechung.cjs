// Besprechungsmodus: Ergebnisse festhalten, abschließen, Protokoll bearbeiten, Kundenupdate veröffentlichen.
//   node e2e/besprechung.cjs [bilder-ordner]
// Plant dafür eine eigene Besprechung. Verändert Demodaten – danach bei Bedarf `npm run db:seed`.
const path = require("node:path");
const { open, go, shot, overflowX } = require("./lib.cjs");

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
    await page.waitForFunction((t) => document.querySelector("main")?.textContent.includes(t), text, { timeout });
    return true;
  } catch {
    return false;
  }
}

/** Öffnet das Erfassungsformular am Gesprächspunkt (oder unter „Weitere Ergebnisse“) und hält ein Ergebnis fest. */
async function capture(page, scope, kind, text, extra) {
  const box = page.locator(scope);
  if ((await box.locator("form:has([name=kind])").count()) === 0) await box.locator("button:has-text('Ergebnis festhalten')").click();
  const form = box.locator("form:has([name=kind])");
  await form.locator(`button[aria-pressed]:has-text('${kind}')`).click();
  await form.locator("[name=text]").fill(text);
  if (extra) await extra(form);
  await form.locator("button[type=submit]").click();
  return hasText(page, text);
}

(async () => {
  const stamp = Date.now().toString(36);
  const title = `Abstimmung Unterseiten ${stamp}`;
  const lead = await open({ user: "projektleitung@shield-digital.example" });
  const page = lead.page;

  // Besprechung planen und Kundenkontakt eintragen
  await go(page, "/kalender");
  await page.click("main button:has-text('Besprechung planen')");
  await page.waitForSelector("dialog.dialog[open] form");
  let d = page.locator("dialog.dialog[open]");
  await d.locator("[name=title]").fill(title);
  const target = await d.locator("[name=target] option").evaluateAll((options) => options.find((o) => o.textContent.includes("AU-2026-0002"))?.value ?? "");
  await d.locator("[name=target]").selectOption(target);
  await d.locator("[name=day]").fill("2026-12-04");
  await d.locator("[name=time]").fill("11:00");
  await d.locator("[name=agenda]").fill("Leistungsseiten\nReferenzen\nTermin für den Launch");
  await page.click("dialog.dialog[open] button[type=submit]");
  await page.waitForURL(/\/kalender\/termin\//, { timeout: 15000 });
  await page.waitForLoadState("networkidle");
  const meetingUrl = new URL(page.url()).pathname;
  await page.click("main button:has-text('Besprechung ändern')");
  await page.waitForSelector("dialog.dialog[open] form");
  await page.locator("dialog.dialog[open] [name='contactIds[]']").first().check();
  await page.click("dialog.dialog[open] button[type=submit]");
  await page.waitForSelector("dialog.dialog[open]", { state: "detached", timeout: 10000 });

  // Führen
  await page.click("main a:has-text('Besprechung führen')");
  await page.waitForURL(/\/fuehren$/, { timeout: 15000 });
  await page.waitForLoadState("networkidle");
  const main = await page.locator("main").textContent();
  check(main.includes("Besprechung läuft") && main.includes("Offene Zusagen") && main.includes("Letzte Entscheidungen") && main.includes("Ergebnisse des Auftrags"), "Besprechungsmodus zeigt Gesprächspunkte und den Stand des Auftrags");

  const point = (n) => `main ol > li:nth-child(${n})`;
  check(await capture(page, point(1), "Entscheidung", `Leistungsseiten starten mit drei Leistungen ${stamp}`), "Entscheidung am Gesprächspunkt festgehalten");
  check(await capture(page, point(1), "Aufgabe", `Texte der Leistungsseiten gegenlesen ${stamp}`, async (form) => {
    const lea = await form.locator("[name=assigneeId] option").evaluateAll((options) => options.find((o) => o.textContent.includes("Lea Sommer"))?.value ?? "");
    await form.locator("[name=assigneeId]").selectOption(lea);
    await form.locator("[name=dueDate]").fill("2026-12-10");
  }), "Aufgabe mit Zuständigkeit und Frist festgehalten");
  // Zusage ohne Termin: Fehler am Feld, nichts gespeichert
  const form2 = page.locator(`${point(2)}`);
  await form2.locator("button:has-text('Ergebnis festhalten')").click();
  await form2.locator("button[aria-pressed]:has-text('Zusage')").click();
  await form2.locator("[name=text]").fill(`Referenzliste schicken ${stamp}`);
  await form2.locator("[name=dueDate]").evaluate((el) => el.removeAttribute("required"));
  await form2.locator("button[type=submit]").click();
  await form2.locator("[role=alert]").first().waitFor({ timeout: 8000 }).catch(() => {});
  check((await form2.locator("[name=dueDate][aria-invalid=true]").count()) === 1, "Zusage ohne Termin zeigt den Fehler am Feld");
  await form2.locator("[name=dueDate]").fill("2026-12-09");
  await form2.locator("button[type=submit]").click();
  check(await hasText(page, "bis 09.12.2026"), "Zusage mit Termin festgehalten");
  check(await capture(page, "main section[aria-label='Gesprächspunkte'] > div:last-child", "Notiz", `Frau Hofstetter ist ab 21.12. im Urlaub ${stamp}`), "Notiz ohne Gesprächspunkt festgehalten");

  await page.locator(`${point(1)} input[type=checkbox]`).check();
  await page.locator(`${point(2)} input[type=checkbox]`).check();
  await page.locator("main form:has([name=title]) [name=title]").fill(`Karriere-Seite ${stamp}`);
  await page.locator("main form:has([name=title]) button[type=submit]").click();
  check(await hasText(page, `Karriere-Seite ${stamp}`), "Gesprächspunkt während der Besprechung ergänzt");
  check((await page.locator("main ol > li").count()) === 4, "Vier Gesprächspunkte");
  check((await overflowX(page)).length === 0, "Besprechungsmodus läuft am Desktop nicht über");
  await picture(page, "besprechung-fuehren.png");

  // Smartphone: dieselbe Seite
  const phone = await open({ user: "projektleitung@shield-digital.example", viewport: "phone" });
  await go(phone.page, `${meetingUrl}/fuehren`);
  check((await overflowX(phone.page)).length === 0, "Besprechungsmodus läuft auf dem Smartphone nicht über");
  await phone.page.locator("main ol > li:nth-child(3) button:has-text('Ergebnis festhalten')").click();
  await picture(phone.page, "besprechung-fuehren-phone.png");
  check((await overflowX(phone.page)).length === 0, "Erfassungsformular läuft auf dem Smartphone nicht über");
  await phone.close();

  // Abschließen
  await page.reload({ waitUntil: "networkidle" });
  await page.click("main button:has-text('Besprechung abschließen')");
  await page.waitForSelector("dialog.dialog[open] form");
  const summary = await page.locator("dialog.dialog[open]").textContent();
  check(/Aufgaben werden angelegt\s*1/.test(summary) && summary.includes("nicht als besprochen abgehakt"), "Abschluss nennt, was entsteht, und die offenen Punkte");
  check(await page.locator("dialog.dialog[open] [name=clientUpdate]").isChecked(), "Kundenupdate ist vorgeschlagen, weil der Kunde teilnimmt");
  await picture(page, "besprechung-abschluss.png", false);
  await page.click("dialog.dialog[open] button[type=submit]");
  await page.waitForURL((u) => u.pathname === meetingUrl, { timeout: 15000 });
  await page.waitForLoadState("networkidle");
  const heldText = await page.locator("main").textContent();
  check(heldText.includes("hat stattgefunden") && heldText.includes("Protokoll") && heldText.includes("3. Termin für den Launch – nicht besprochen"), "Protokoll erzeugt, offene Punkte benannt");
  check(heldText.includes("Entwurf – bisher nur intern sichtbar") && heldText.includes("Das übernehmen wir"), "Kundenupdate liegt als Entwurf vor");
  check(!heldText.split("Kundenupdate")[1]?.includes("im Urlaub"), "Notizen stehen nicht im Kundenupdate");
  check((await go(page, `${meetingUrl}/fuehren`)).url().endsWith(meetingUrl) || new URL(page.url()).pathname === meetingUrl, "Abgeschlossene Besprechung lässt sich nicht weiterführen");
  await go(page, meetingUrl);

  // Aufgabe ist entstanden und verweist auf die Besprechung
  const taskLink = page.locator(`main a:has-text('Texte der Leistungsseiten gegenlesen ${stamp}')`);
  check((await taskLink.count()) === 1 && /aufgabe=/.test(await taskLink.getAttribute("href")), "Ergebnis verweist auf die angelegte Aufgabe");

  // Protokoll bearbeiten
  await page.click("main button:has-text('Protokoll bearbeiten')");
  await page.waitForSelector("dialog.dialog[open] form");
  const area = page.locator("dialog.dialog[open] [name=protocol]");
  await area.fill(`${await area.inputValue()}\n\nNachtrag: Der Launch-Termin wird am 15.12. festgelegt. ${stamp}`);
  await page.click("dialog.dialog[open] button[type=submit]");
  await page.waitForSelector("dialog.dialog[open]", { state: "detached", timeout: 10000 });
  check(await hasText(page, `Der Launch-Termin wird am 15.12. festgelegt. ${stamp}`), "Protokoll bearbeitet");

  // Kundenupdate bearbeiten und veröffentlichen
  await page.click("main button:has-text('Entwurf bearbeiten')");
  await page.waitForSelector("dialog.dialog[open] form");
  const body = page.locator("dialog.dialog[open] [name=body]");
  await body.fill((await body.inputValue()).replace("Viele Grüße", `Den Termin für den Launch stimmen wir kommende Woche ab. ${stamp}\n\nViele Grüße`));
  await page.click("dialog.dialog[open] button[type=submit]");
  await page.waitForSelector("dialog.dialog[open]", { state: "detached", timeout: 10000 });
  check(await hasText(page, `stimmen wir kommende Woche ab. ${stamp}`), "Entwurf des Kundenupdates bearbeitet");
  await picture(page, "besprechung-gehalten.png");
  page.once("dialog", (dlg) => dlg.accept());
  await page.click("main button:has-text('Für den Kunden veröffentlichen')");
  check(await hasText(page, "Veröffentlicht am"), "Kundenupdate veröffentlicht");
  check((await page.locator("main button:has-text('Entwurf bearbeiten')").count()) === 0 && (await page.locator("main button:has-text('Für den Kunden veröffentlichen')").count()) === 0, "Veröffentlichtes Update lässt sich nicht mehr ändern");
  await lead.close();

  // Mitarbeiterin ohne Veröffentlichungsrecht: sieht den Termin, aber keine Veröffentlichung
  const staff = await open({ user: "mitarbeit@shield-digital.example", viewport: "phone" });
  await go(staff.page, meetingUrl);
  check((await staff.page.locator("main").textContent()).includes("hat stattgefunden") && (await staff.page.locator("main button:has-text('Für den Kunden veröffentlichen')").count()) === 0, "Ohne Recht keine Veröffentlichung");
  check((await overflowX(staff.page)).length === 0, "Gehaltene Besprechung läuft auf dem Smartphone nicht über");
  await picture(staff.page, "besprechung-gehalten-phone.png");
  await staff.close();

  // Kunde: sieht das Update im Portal, aber keine internen Notizen
  const client = await open({ user: "m.hofstetter@lindgruen-gartenbau.example", viewport: "phone" });
  await go(client.page, "/portal");
  const orderHref = await client.page.locator("main a[href^='/portal/auftraege/']").first().getAttribute("href").catch(() => null);
  if (orderHref) {
    await go(client.page, orderHref.split("?")[0].split("/").slice(0, 4).join("/"));
    const portal = await client.page.locator("body").textContent();
    check(portal.includes(`stimmen wir kommende Woche ab. ${stamp}`) || portal.includes(`Besprechung vom 04.12.2026: ${title}`), "Kunde findet das Update im Portal");
    check(!portal.includes(`im Urlaub ${stamp}`), "Interne Notiz erscheint nicht im Portal");
  } else {
    check(false, "Kunde findet das Update im Portal (kein Auftrag im Portal gefunden)");
  }
  check((await go(client.page, meetingUrl)).status() === 403 || !new URL(client.page.url()).pathname.startsWith("/kalender"), "Kunde erreicht den internen Termin nicht");
  await client.close();

  console.log(failures.length ? `\n${failures.length} Prüfung(en) fehlgeschlagen.` : "\nAlle Prüfungen bestanden.");
  process.exit(failures.length ? 1 : 0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
