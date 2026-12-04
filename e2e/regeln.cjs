// Browserprüfung: Regeln ändern, testen, pausieren · SMTP-Prüfung ohne echten Server ·
// eingehende E-Mail zustellen und zuordnen · fehlendes Recht.
// Aufruf: E2E_BASE=http://localhost:3000 node e2e/regeln.cjs [bildordner]
// Braucht INBOUND_EMAIL_SECRET in der Umgebung oder in .env (wird nie ausgegeben).
require("dotenv").config({ path: require("node:path").join(__dirname, "..", ".env"), quiet: true });
const path = require("node:path");
const { open, go, shot } = require("./lib.cjs");

const BASE = process.env.E2E_BASE || "http://localhost:3000";
const OUT = process.argv[2] || path.join(__dirname, ".artifacts");
const OWNER = "inhaberin@shield-digital.example";
const LEAD = "projektleitung@shield-digital.example";
let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FEHL"} ${name}${detail ? ` – ${detail}` : ""}`);
};
const text = (page) => page.evaluate(() => document.body.innerText);
const overflow = (page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

(async () => {
  const s = await open({ user: OWNER, viewport: "desktop" });
  const { page } = s;
  try {
    // 1 Regel ändern
    await go(page, "/einstellungen/automationen");
    check("Regelliste zeigt acht Regeln", (await page.locator("ol > li h2").count()) === 8);
    await go(page, "/einstellungen/automationen/material_incomplete");
    await page.fill("#condition-maxReminders", "4");
    await page.getByRole("button", { name: "Regel speichern" }).click();
    await page.getByText("gespeichert").first().waitFor({ timeout: 15000 });
    await go(page, "/einstellungen/automationen/material_incomplete");
    check("Bedingung geändert und im Satz sichtbar", (await text(page)).includes("weniger als 4 Erinnerungen"));
    await page.fill("#condition-maxReminders", "99");
    await page.getByRole("button", { name: "Regel speichern" }).click();
    await page.getByText(/zwischen 1 und 10/i).first().waitFor({ timeout: 15000 });
    check("Ungültiger Wert wird am Feld abgelehnt", true);
    await page.fill("#condition-maxReminders", "3");
    await page.getByRole("button", { name: "Regel speichern" }).click();
    await page.getByText("gespeichert").first().waitFor({ timeout: 15000 });

    // 2 Probelauf am gewählten Auftrag
    await go(page, "/einstellungen/automationen/material_incomplete");
    const option = await page.locator('select[name="orderId"] option', { hasText: "AU-2026-0002" }).first().getAttribute("value");
    await page.selectOption('select[name="orderId"]', option);
    await page.getByRole("button", { name: "Probelauf starten" }).click();
    await page.waitForURL(/lauf=/, { timeout: 20000 });
    await page.getByText("Es wurde nichts verändert").waitFor({ timeout: 15000 });
    check("Probelauf zeigt Schritte ohne Wirkung", (await text(page)).includes("würde ausgeführt") || (await text(page)).includes("Hinweis"));
    await shot(page, path.join(OUT, "w19-regel-probelauf-d.png"));

    // 3 Pausieren und fortsetzen
    await page.getByRole("button", { name: "Regel pausieren" }).click();
    await page.getByRole("button", { name: "Regel fortsetzen" }).waitFor({ timeout: 15000 });
    check("Regel ist pausiert, Hinweis nennt den Handweg", (await text(page)).includes("Offene Punkte erinnern"));
    await shot(page, path.join(OUT, "w19-regel-pausiert-d.png"));
    await page.getByRole("button", { name: "Regel fortsetzen" }).click();
    await page.getByRole("button", { name: "Regel pausieren" }).waitFor({ timeout: 15000 });
    check("Regel läuft wieder", true);

    // 4 SMTP gegen einen Port, an dem nichts lauscht
    await go(page, "/einstellungen/integrationen");
    await page.fill('input[name="host"]', "127.0.0.1");
    await page.fill('input[name="port"]', "2525");
    await page.fill('input[name="password"]', "nur-ein-test-kennwort");
    await page.getByRole("button", { name: "Zugangsdaten speichern" }).click();
    await page.getByText("Zugangsdaten gespeichert").first().waitFor({ timeout: 15000 });
    await go(page, "/einstellungen/integrationen");
    check("Passwort wird nicht zurückgegeben", !(await page.content()).includes("nur-ein-test-kennwort") && (await page.inputValue('input[name="password"]')) === "");
    check("Stand: hinterlegt, nicht geprüft", (await text(page)).includes("hinterlegt, nicht geprüft"));
    await page.locator("#email-versand").getByRole("button", { name: "Verbindung prüfen" }).click();
    await page.getByText("nimmt auf diesem Port keine Verbindung an").first().waitFor({ timeout: 30000 });
    await go(page, "/einstellungen/integrationen");
    const body = await text(page);
    check("Fehler der SMTP-Prüfung steht verständlich da, Stand „gestört“", body.includes("nimmt auf diesem Port keine Verbindung an") && body.includes("gestört"));
    check("Echter Versand bleibt gesperrt", await page.getByRole("button", { name: "Echten Versand einschalten" }).isDisabled());
    await page.getByRole("button", { name: "Jetzt ausführen" }).click();
    await page.getByText(/Zeitgeber ist einmal durchgelaufen/).first().waitFor({ timeout: 60000 });
    await go(page, "/einstellungen/integrationen");
    check("Zeitgeber: letzter Lauf mit Ergebnis je Auftrag", (await text(page)).includes("Keine Kontoverbindung eingerichtet"));
    await shot(page, path.join(OUT, "w19-integrationen-d.png"));

    // 5 Eingehende E-Mail zustellen (zweimal) und zuordnen
    const secret = process.env.INBOUND_EMAIL_SECRET || "";
    const messageId = `<e2e-${Date.now()}@druckerei-fremd.example>`;
    const mail = { messageId, from: "info@druckerei-fremd.example", fromName: "Druckerei Fremd", subject: "Rückfrage zu AU-2026-0002: Druckdaten", text: "Guten Tag,\nwir brauchen die Druckdaten bis Freitag." };
    const post = (headers) => fetch(`${BASE}/api/inbound/email`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(mail) });
    check("Ohne Geheimnis: 401", (await post({})).status === 401);
    const first = await post({ "x-inbound-secret": secret });
    const second = await post({ "x-inbound-secret": secret });
    const secondBody = await second.json();
    check("Zustellung angenommen (201), Wiederholung legt nichts an (200, doppelt)", first.status === 201 && second.status === 200 && secondBody.doppelt === true, `${first.status}/${second.status}`);
    await go(page, "/eingang/e-mails");
    const item = page.locator("li", { hasText: "Druckdaten" }).first();
    check("E-Mail steht einmal unter „Zu prüfen“ mit Vorschlag", (await page.locator("li h2", { hasText: "Druckdaten" }).count()) === 1 && (await item.getByRole("button", { name: "AU-2026-0002 zuordnen" }).count()) === 1);
    await shot(page, path.join(OUT, "w19-emails-d.png"));
    await item.getByRole("button", { name: "AU-2026-0002 zuordnen" }).click();
    await page.getByText(/steht jetzt im Verlauf/).first().waitFor({ timeout: 15000 });
    await go(page, "/eingang/e-mails?zustand=zugeordnet");
    const link = page.locator("li", { hasText: "Druckdaten" }).first().getByRole("link", { name: "AU-2026-0002" });
    const href = await link.getAttribute("href");
    await go(page, href);
    check("Zugeordnete E-Mail steht im Verlauf des Auftrags", (await text(page)).includes("E-Mail: Rückfrage zu AU-2026-0002: Druckdaten"), href);
  } finally {
    await s.close();
  }

  // 6 Projektleitung: kein Zugriff auf Integrationen und Regeln
  const l = await open({ user: LEAD, viewport: "desktop" });
  try {
    for (const url of ["/einstellungen/integrationen", "/einstellungen/automationen", "/einstellungen/automationen/material_incomplete"]) {
      const response = await go(l.page, url);
      check(`Projektleitung erhält 403 auf ${url}`, response.status() === 403, String(response.status()));
    }
    const response = await go(l.page, "/eingang/e-mails");
    check("Projektleitung sieht eingegangene E-Mails (Zugriff auf alle Aufträge)", response.status() === 200);
  } finally {
    await l.close();
  }

  // 7 Smartphone
  const p = await open({ user: OWNER, viewport: "phone" });
  try {
    for (const [name, url] of [["automationen", "/einstellungen/automationen"], ["regel", "/einstellungen/automationen/material_incomplete"], ["integrationen", "/einstellungen/integrationen"], ["emails", "/eingang/e-mails?zustand=zugeordnet"]]) {
      await go(p.page, url);
      const over = await overflow(p.page);
      check(`390 px ohne waagerechtes Scrollen: ${url}`, over <= 0, over > 0 ? `${over} px` : "");
      await shot(p.page, path.join(OUT, `w19-${name}-p.png`));
    }
    check("Keine Konsolenfehler", p.errors.length === 0, p.errors.slice(0, 2).join(" | "));
  } finally {
    await p.close();
  }
  process.exit(failed ? 1 : 0);
})().catch((error) => {
  console.error("FEHL Ablauf abgebrochen:", error.message.split("\n")[0]);
  process.exit(1);
});
