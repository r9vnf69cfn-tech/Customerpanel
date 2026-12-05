// Einstellungen: Agenturdaten (Logo, Zahlungsziel) als Entwurf und Veröffentlichung, Einladung
// einer Mitarbeiterin über das Testpostfach, Annahme, Anmeldung in zwei Schritten, Rechte.
//   E2E_BASE=http://localhost:3000 node e2e/einstellungen.cjs [bildordner]
// Verändert die Demodaten (Zahlungsziel, Logo, ein neues Konto) – danach bei Bedarf neu aufbauen.
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const { BASE, open, go, shot, overflowX } = require("./lib.cjs");

const OUT = process.argv[2] || null;
const OWNER = "inhaberin@shield-digital.example";
const LEAD = "projektleitung@shield-digital.example";
const NEW_PASSWORD = "Fensterbank-Lesezeichen-41";
const CHANGED_PASSWORD = "Regenrinne-Notizblock-58";

const failures = [];
const check = (ok, text) => {
  console.log(`${ok ? "ok  " : "FEHL"} ${text}`);
  if (!ok) failures.push(text);
};
const picture = async (page, name) => {
  if (OUT) await shot(page, path.join(OUT, `w16-${name}.png`));
};
const toastText = async (page, text) => {
  try {
    await page.waitForSelector(`[role=status] >> text=${text}`, { timeout: 15000 });
    return true;
  } catch {
    return false;
  }
};

/** Kleines einfarbiges PNG mit Balken – als Logo zum Hochladen. */
function samplePng(width = 240, height = 64) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const head = Buffer.alloc(4);
    head.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE(crc(body));
    return Buffer.concat([head, body, tail]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 3 + 1);
    for (let x = 0; x < width; x++) {
      const dark = x < 64 || (y > 24 && y < 40);
      raw.set(dark ? [22, 34, 58] : [31, 69, 201], row + 1 + x * 3);
    }
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

/** Zeitbasierter Einmalcode (RFC 6238, SHA-1, 6 Ziffern, 30 Sekunden) aus dem Base32-Geheimnis. */
function totp(secretBase32, at = Date.now()) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const ch of secretBase32.replace(/[\s=]/g, "").toUpperCase()) bits += alphabet.indexOf(ch).toString(2).padStart(5, "0");
  const key = Buffer.from((bits.match(/.{8}/g) || []).map((b) => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 30000)));
  const mac = crypto.createHmac("sha1", key).update(counter).digest();
  const offset = mac[mac.length - 1] & 0xf;
  return String((mac.readUInt32BE(offset) & 0x7fffffff) % 1000000).padStart(6, "0");
}

/** Wartet, falls der Code gleich abläuft, damit er bei der Prüfung noch gilt. */
async function freshCode(secret) {
  const left = 30000 - (Date.now() % 30000);
  if (left < 4000) await new Promise((r) => setTimeout(r, left + 300));
  return totp(secret);
}

(async () => {
  const stamp = Date.now().toString(36);
  const inviteEmail = `paula.neumann.${stamp}@shield-digital.example`;
  const logoFile = path.join(os.tmpdir(), `logo-${stamp}.png`);
  fs.writeFileSync(logoFile, samplePng());

  // ── 1. Inhaberin: Logo und Zahlungsziel als Entwurf, Vorschau, Veröffentlichung ──
  const owner = await open({ user: OWNER });
  let page = owner.page;
  page.on("dialog", (d) => d.accept());
  await go(page, "/einstellungen/agentur");
  const termBefore = await page.inputValue("[name=paymentTermDays]");
  const termAfter = termBefore === "21" ? "28" : "21";
  await page.setInputFiles("input[type=file][name=logo]", logoFile);
  await page.click("button:has-text('Logo in den Entwurf übernehmen')");
  check(await toastText(page, "Logo in den Entwurf übernommen"), "Logo liegt im Entwurf");
  await go(page, "/einstellungen/agentur");
  await page.fill("[name=paymentTermDays]", termAfter);
  await page.click("button[type=submit]:has-text('Entwurf speichern')");
  check(await toastText(page, "Entwurf gespeichert"), `Zahlungsziel ${termBefore} → ${termAfter} Tage als Entwurf gespeichert`);
  await go(page, "/einstellungen/agentur");
  check((await page.locator("text=noch nicht veröffentlicht").count()) > 0, "Entwurf ist als nicht veröffentlicht gekennzeichnet");
  await picture(page, "agentur-entwurf");
  const preview = await go(page, "/einstellungen/agentur/vorschau");
  check(preview.status() === 200, "Vorschau mit Beispieldaten lädt");
  await picture(page, "agentur-vorschau-entwurf");
  const pdf = await page.request.get(BASE + "/einstellungen/agentur/vorschau/pdf");
  check(pdf.status() === 200 && (pdf.headers()["content-type"] || "").includes("pdf"), "Vorschau-PDF des Entwurfs wird ausgeliefert");
  await go(page, "/einstellungen/agentur");
  await page.click("button:has-text('Veröffentlichen …')");
  await page.waitForSelector("dialog.dialog[open]");
  await picture(page, "agentur-veroeffentlichen");
  await page.click("dialog.dialog[open] button[type=submit]");
  // Die Meldung der Aktion abwarten – der Entwurfshinweis („noch nicht veröffentlicht“) ist ebenfalls
  // ein Statusbereich und stünde sonst schon vor dem Abschluss der Veröffentlichung für „veröffentlicht“.
  check(await toastText(page, "2 Änderungen veröffentlicht. Neue Belege"), "Entwurf mit Logo und Zahlungsziel veröffentlicht");
  await go(page, "/einstellungen/agentur");
  check((await page.inputValue("[name=paymentTermDays]")) === termAfter && (await page.locator("text=noch nicht veröffentlicht").count()) === 0, "Veröffentlichter Stand zeigt das neue Zahlungsziel, kein Entwurf mehr offen");
  await go(page, "/einstellungen/agentur/protokoll");
  check((await page.locator("main").innerText()).includes("Zahlungsziel"), "Protokoll nennt die Änderung des Zahlungsziels");
  await picture(page, "agentur-protokoll-nachher");

  // ── 2. Einladung einer Mitarbeiterin, E-Mail im Testpostfach ──
  await go(page, "/einstellungen/benutzer");
  await page.click("button:has-text('Person einladen')");
  await page.waitForSelector("dialog.dialog[open] form");
  check(await page.evaluate(() => document.activeElement?.getAttribute("name") === "name"), "Einladungsdialog fokussiert das Namensfeld");
  await page.fill("dialog.dialog[open] [name=name]", "Paula Neumann");
  await page.fill("dialog.dialog[open] [name=email]", inviteEmail);
  await page.selectOption("dialog.dialog[open] [name=role]", "STAFF");
  await page.click("dialog.dialog[open] button[type=submit]");
  check(await toastText(page, "Einladung an Paula Neumann"), "Einladung erstellt");
  await go(page, "/einstellungen/benutzer");
  check((await page.locator("#einladungen").innerText()).includes(inviteEmail), "Offene Einladung steht in der Liste");
  await picture(page, "benutzer-einladung");

  await go(page, `/einstellungen/testpostfach?q=${encodeURIComponent(inviteEmail)}`);
  check((await page.locator("[data-testid=mail-mode]").innerText()).includes("Testbetrieb"), "Testpostfach nennt den Testbetrieb");
  await page.click("ul[aria-label=Nachrichten] a");
  await page.waitForSelector("[data-testid=mail-text]");
  const link = await page.locator("[data-testid=mail-text] a[href*='/einladung/']").first().getAttribute("href");
  check(!!link, "Einladungs-E-Mail mit Link liegt im Testpostfach");
  check((await page.locator("button:has-text('Erneut zustellen')").count()) === 0, "Im Testbetrieb gibt es keine Schaltfläche „Erneut zustellen“");
  await picture(page, "testpostfach-nachricht");
  await owner.close();
  if (!link) throw new Error("Ohne Einladungslink geht es nicht weiter.");

  // ── 3. Annahme, zweiter Schritt, Anmeldung mit Code ──
  const guest = await open({});
  page = guest.page;
  await go(page, link);
  await picture(page, "einladung-annehmen");
  await page.fill("[name=password]", NEW_PASSWORD);
  await page.fill("[name=passwordRepeat]", NEW_PASSWORD);
  await page.click("button[type=submit]");
  await page.waitForURL((u) => !u.pathname.startsWith("/einladung"), { timeout: 20000 }).catch(() => undefined);
  check(new URL(page.url()).pathname === "/heute", "Annahme setzt das Passwort und meldet an (Heute)");
  check((await go(page, "/einstellungen/agentur")).status() === 403, "Neue Mitarbeiterin erhält 403 auf Stammdaten");

  await go(page, "/einstellungen/konto");
  await page.click("button:has-text('Zweiten Schritt einrichten')");
  await page.fill("#zwei-schritte [name=password]", "falsches-passwort-00");
  await page.click("button:has-text('Weiter zum QR-Code')");
  await page.waitForSelector("#zwei-schritte [role=alert]");
  check((await page.locator("#zwei-schritte [role=alert]").innerText()).includes("stimmt nicht"), "Einrichtung verlangt das richtige Passwort");
  await page.fill("#zwei-schritte [name=password]", NEW_PASSWORD);
  await page.click("button:has-text('Weiter zum QR-Code')");
  await page.waitForSelector("[data-testid=totp-secret]");
  const secret = (await page.locator("[data-testid=totp-secret]").innerText()).replace(/\s/g, "");
  check((await page.locator("img[alt^='QR-Code']").count()) === 1 && secret.length >= 16, "QR-Code und Geheimnis werden zur Einrichtung gezeigt");
  await picture(page, "konto-zwei-schritte-einrichten");
  const codes = await page.locator("[data-testid=backup-codes] li").allInnerTexts();
  check(codes.length >= 5, `Wiederherstellungscodes werden bei der Einrichtung einmal angezeigt (${codes.length})`);
  await page.fill("#zwei-schritte [name=code]", "000000");
  await page.click("button:has-text('Code bestätigen und einschalten')");
  await page.waitForSelector("#zwei-schritte form [role=alert]");
  check(true, "Falscher Code wird abgelehnt");
  await page.fill("#zwei-schritte [name=code]", await freshCode(secret));
  await page.click("button:has-text('Code bestätigen und einschalten')");
  await page.waitForSelector("#zwei-schritte .state-ok", { timeout: 20000 });
  check(new URL(page.url()).pathname === "/einstellungen/konto", "Nach der Bestätigung bleibt die Person angemeldet, der zweite Schritt ist eingeschaltet");
  const html = await page.content();
  check(!html.includes(secret) && !codes.some((c) => html.includes(c)), "Geheimnis und Codes stehen danach nicht mehr in der Seite");
  check((await page.locator("#geraete li").count()) >= 1 && (await page.locator("#geraete").innerText()).includes("dieses Gerät"), "Angemeldete Geräte nennen dieses Gerät");
  await picture(page, "konto-eingeschaltet");

  await guest.context.clearCookies();
  await page.goto(BASE + "/anmelden");
  await page.fill("#email", inviteEmail);
  await page.fill("#password", NEW_PASSWORD);
  await page.click("button[type=submit]");
  await page.waitForSelector("#code", { timeout: 20000 });
  check(true, "Anmeldung fragt nach dem Passwort den Code ab");
  await picture(page, "anmelden-code");
  check((await go(page, "/heute")).url().includes("/anmelden"), "Ohne Code bleibt die Agentursoftware verschlossen");
  await page.goto(BASE + "/anmelden");
  await page.fill("#email", inviteEmail);
  await page.fill("#password", NEW_PASSWORD);
  await page.click("button[type=submit]");
  await page.waitForSelector("#code", { timeout: 20000 });
  await page.fill("#code", await freshCode(secret));
  await page.click("button[type=submit]");
  await page.waitForURL((u) => !u.pathname.startsWith("/anmelden"), { timeout: 20000 }).catch(() => undefined);
  check(!new URL(page.url()).pathname.startsWith("/anmelden"), "Anmeldung mit zweitem Faktor gelingt");
  await go(page, link);
  check((await page.locator("main").innerText()).includes("Ihr Zugang ist eingerichtet") && (await page.locator("[name=password]").count()) === 0, "Der Einladungslink lässt sich kein zweites Mal verwenden");
  await go(page, "/einstellungen/konto");
  await page.fill("[name=currentPassword]", NEW_PASSWORD);
  await page.fill("[name=newPassword]", CHANGED_PASSWORD);
  await page.fill("[name=newPasswordRepeat]", CHANGED_PASSWORD);
  await page.click("button[type=submit]:has-text('Passwort ändern')");
  await page.waitForSelector("#passwort .notice-ok", { timeout: 20000 }).catch(() => undefined);
  check((await page.locator("#passwort .notice-ok").count()) === 1 && new URL(page.url()).pathname === "/einstellungen/konto", "Passwort geändert, die Person bleibt an diesem Gerät angemeldet");

  // ── 4. Projektleitung: keine Agentur- und Benutzerseiten, eigenes Konto ja ──
  const lead = await open({ user: LEAD });
  page = lead.page;
  for (const url of ["/einstellungen/agentur", "/einstellungen/agentur/vorschau", "/einstellungen/agentur/protokoll", "/einstellungen/nummernkreise", "/einstellungen/arbeitszeiten", "/einstellungen/benutzer", "/einstellungen/protokoll"]) {
    check((await go(page, url)).status() === 403, `Projektleitung erhält 403 auf ${url}`);
  }
  check((await page.request.get(BASE + "/einstellungen/agentur/vorschau/pdf")).status() === 403, "Projektleitung erhält 403 auf das Vorschau-PDF");
  await picture(page, "agentur-403");
  check((await go(page, "/einstellungen/konto")).status() === 200, "Projektleitung öffnet das eigene Konto");
  check((await go(page, "/einstellungen/testpostfach?art=einladung")).status() === 200 && (await page.locator("ul[aria-label=Nachrichten] a").count()) === 0, "Projektleitung sieht im Testpostfach keine Einladungen (Zugangslinks)");
  await lead.close();

  // ── 5. Inhaberin: Benutzerakte, Historie, Smartphone ──
  const admin = await open({ user: OWNER });
  page = admin.page;
  await go(page, `/einstellungen/benutzer?q=${encodeURIComponent(inviteEmail)}`);
  const userHref = await page.locator("main ul a[href^='/einstellungen/benutzer/']").first().getAttribute("href");
  check(!!userHref && (await page.locator("main").innerText()).includes("in zwei Schritten"), "Neues Konto steht in der Benutzerliste, Anmeldung in zwei Schritten");
  await go(page, userHref);
  check((await page.locator("#historie").innerText()).includes("zwei Schritten"), "Historie des Kontos nennt die Einrichtung des zweiten Schritts");
  await picture(page, "benutzerakte");
  await admin.close();

  // Abschalten des zweiten Schritts: nur mit dem (neuen) Passwort.
  page = guest.page;
  await go(page, "/einstellungen/konto");
  await page.click("button:has-text('Zweiten Schritt abschalten')");
  await page.waitForSelector("dialog.dialog[open] [name=password]");
  await page.fill("dialog.dialog[open] [name=password]", NEW_PASSWORD);
  await page.click("dialog.dialog[open] button[type=submit]");
  await page.waitForSelector("dialog.dialog[open] [role=alert]");
  check((await page.locator("#zwei-schritte .state-ok").count()) === 1, "Abschalten mit falschem Passwort wird abgelehnt");
  await page.fill("dialog.dialog[open] [name=password]", CHANGED_PASSWORD);
  await page.click("dialog.dialog[open] button[type=submit]");
  await page.waitForSelector("#zwei-schritte .state-warn", { timeout: 20000 }).catch(() => undefined);
  check((await page.locator("#zwei-schritte .state-warn").count()) === 1 && new URL(page.url()).pathname === "/einstellungen/konto", "Zweiter Schritt mit Passwort abgeschaltet");
  await guest.close();

  const phone = await open({ user: OWNER, viewport: "phone" });
  page = phone.page;
  const mailId = await (async () => {
    await go(page, "/einstellungen/testpostfach");
    return new URL(await page.locator("ul[aria-label=Nachrichten] a").first().getAttribute("href"), BASE).searchParams.get("nachricht");
  })();
  const phonePages = { agentur: "/einstellungen/agentur", "agentur-vorschau": "/einstellungen/agentur/vorschau", nummernkreise: "/einstellungen/nummernkreise", arbeitszeiten: "/einstellungen/arbeitszeiten", benutzer: "/einstellungen/benutzer", benutzerakte: userHref, konto: "/einstellungen/konto", testpostfach: "/einstellungen/testpostfach", "testpostfach-nachricht": `/einstellungen/testpostfach?nachricht=${mailId}`, protokoll: "/einstellungen/protokoll" };
  for (const [name, url] of Object.entries(phonePages)) {
    const response = await go(page, url);
    const over = await overflowX(page);
    check(response.status() === 200 && over.length === 0, `Smartphone 390 px ohne Überlauf: ${url.split("?")[0]}${over.length ? " – " + over.slice(0, 3).join("; ") : ""}`);
    await picture(page, `phone-${name}`);
  }
  await phone.close();
  fs.rmSync(logoFile, { force: true });

  console.log(failures.length ? `\n${failures.length} Prüfung(en) fehlgeschlagen.` : "\nAlle Prüfungen bestanden.");
  process.exit(failures.length ? 1 : 0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
