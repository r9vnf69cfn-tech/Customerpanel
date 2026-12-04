// Umfang, Nachträge, Team, Abschluss und Auftragsassistent (Abnahme 6).
//   node e2e/nachtraege.cjs
// Legt einen Nachtrag an und bietet ihn an, prüft im Portal auf 390 px, dass nur bestätigen
// kann, wer über das Budget entscheidet, bestätigt als Geschäftsführung und prüft, dass der
// Nachtrag danach genau einmal vereinbarte Leistung und abrechenbar ist. Danach Team,
// Abschluss und ein neuer Auftrag über den Assistenten samt Abschließen und Stornieren.
// Verändert Demodaten – danach bei Bedarf `npm run db:seed`.
const { open, go, shot, overflowX } = require("./lib.cjs");

const LEAD = "projektleitung@shield-digital.example";
const STAFF = "mitarbeit@shield-digital.example";
const FREELANCER = "freelancer@shield-digital.example";
const OWNER = "m.hofstetter@lindgruen-gartenbau.example";
const MARKETING = "t.reuter@lindgruen-gartenbau.example";

const failures = [];
const check = (ok, text) => {
  console.log(`${ok ? "ok  " : "FEHL"} ${text}`);
  if (!ok) failures.push(text);
};

async function hasText(page, text, timeout = 10000) {
  try {
    await page.waitForFunction((t) => document.body.textContent.includes(t), text, { timeout });
    return true;
  } catch {
    return false;
  }
}

const bodyText = (page) => page.evaluate(() => document.querySelector("main")?.innerText ?? document.body.innerText);
const noOverflow = async (page, name) => {
  const over = await overflowX(page);
  check(over.length === 0, `${name}: kein waagerechter Überlauf${over.length ? ` (${over.join("; ")})` : ""}`);
};

/** Öffnet einen Dialog über seine Schaltfläche im Hauptbereich. */
async function dialog(page, button) {
  await page.locator(`main button:has-text('${button}')`).first().click();
  await page.waitForSelector("dialog.dialog[open] form");
  return page.locator("dialog.dialog[open]");
}

/** Internes Benutzerfenster, das Rückfragen des Browsers („Wirklich …?“) bestätigt. */
async function staff(user, viewport = "desktop") {
  const session = await open({ user, viewport });
  session.page.on("dialog", (d) => d.accept());
  return session;
}

/** Auftrag über den Assistenten anlegen; liefert die Kennung der neuen Akte. */
async function createOrder(page, { customer, pick, title }) {
  await go(page, "/auftraege/neu");
  const company = await page.locator("select[name=kunde] option").evaluateAll((options, name) => options.find((o) => o.textContent.includes(name))?.value ?? "", customer);
  await page.selectOption("select[name=kunde]", company);
  await page.waitForURL(/kunde=/, { timeout: 15000 });
  await pick(page);
  await page.waitForFunction(() => document.querySelector("input[name=title]") !== null, null, { timeout: 15000 });
  await page.fill("input[name=title]", title);
  return page;
}

(async () => {
  const stamp = Date.now().toString(36);
  const out = {};

  // ── Projektleitung: Nachtrag anlegen und anbieten ──────────────────────────
  const lead = await staff(LEAD);
  let page = lead.page;
  await go(page, "/auftraege");
  const orderId = await page.evaluate((nr) => {
    for (const a of document.querySelectorAll("a[href^='/auftraege/']")) {
      const row = a.closest("tr, li, article") ?? a;
      if (row.textContent.includes(nr)) return a.getAttribute("href").split("/")[2].split("?")[0];
    }
    return null;
  }, "AU-2026-0002");
  check(!!orderId, "Auftrag AU-2026-0002 in der Liste gefunden");
  if (!orderId) throw new Error("Auftrag AU-2026-0002 fehlt – bitte Demodaten neu aufbauen.");
  check((await page.locator("a[href='/auftraege/neu']").count()) === 1, "Auftragsliste: „Neuer Auftrag“ für die Projektleitung");
  const umfang = `/auftraege/${orderId}/umfang`;

  const freshTitle = `Unterseite Presse ${stamp}`;
  await go(page, `${umfang}?nachtrag=neu`);
  const form = page.locator("#nachtrag-neu form");
  await form.locator("[name=title]").fill(freshTitle);
  await form.locator("[name=customerWish]").fill("Wir möchten Presseberichte auf einer eigenen Seite zeigen.");
  await form.locator("[name=addition]").fill("Eine weitere Unterseite „Presse“ im freigegebenen Design.");
  const service = await form.locator("[name=serviceId] option").evaluateAll((options) => options.find((o) => o.textContent.includes("Zusätzliche Unterseite"))?.value ?? "");
  await form.locator("[name=serviceId]").selectOption(service);
  check((await form.locator("[name=unitPrice]").inputValue()) === "480,00", "Nachtrag: Preis der Katalogleistung am Stichtag übernommen (480,00)");
  await form.locator("[name=extraHours]").fill("5");
  await form.locator("[name=scheduleImpactDays]").fill("2");
  await form.locator("[name=deliverableTitles]").fill(`Presse ${stamp}`);
  await form.locator("button[type=submit]").click();
  check(await hasText(page, "Entwurf – der Kunde sieht ihn noch nicht."), "Nachtrag als Entwurf gespeichert");
  await page.waitForLoadState("networkidle");
  const freshId = await page.evaluate((title) => [...document.querySelectorAll("article[id^='nachtrag-']")].find((a) => a.textContent.includes(title))?.id.slice(9) ?? null, freshTitle);
  check(!!freshId, "Entwurf steht unter „Nachträge“");
  const fresh = page.locator(`#nachtrag-${freshId}`);
  await fresh.locator("button:has-text('Nachtrag anbieten')").click();
  await page.waitForFunction((id) => document.getElementById(`nachtrag-${id}`)?.textContent.includes("Beim Kunden"), freshId, { timeout: 15000 }).catch(() => {});
  check((await fresh.innerText()).includes("Beim Kunden"), "Nachtrag angeboten: Zustand „Beim Kunden“");

  // Für die Abnahme den vorbereiteten NT-2026-001 nehmen, solange er offen ist – sonst den neuen.
  await go(page, umfang);
  const seeded = await page.evaluate(() => {
    const el = [...document.querySelectorAll("article[id^='nachtrag-']")].find((a) => a.textContent.includes("NT-2026-001") && a.textContent.includes("Beim Kunden"));
    return el ? { id: el.id.slice(9), title: el.querySelector("h3, h4")?.textContent.trim() ?? "" } : null;
  });
  const target = seeded ?? { id: freshId, title: freshTitle };
  const targetTitle = seeded ? "Karriere" : freshTitle;
  console.log(`     Abnahme mit ${seeded ? "NT-2026-001" : "dem neu angelegten Nachtrag"} (${target.id})`);

  const itemsBefore = await page.locator("article[id^='leistung-']").count();
  const agreedBefore = await page.evaluate(() => [...document.querySelectorAll("article[id^='leistung-']")].map((a) => a.querySelector("h3")?.textContent ?? "").join(" | "));
  check(!agreedBefore.includes(targetTitle), "Vor der Bestätigung: Nachtrag steht nicht unter den vereinbarten Leistungen");
  check((await page.locator(`#nachtrag-${target.id}`).innerText()).includes("Bestätigung dokumentieren"), "Vor der Bestätigung: intern lässt sich eine Bestätigung dokumentieren");
  out.umfangDesktop = await shot(page, "w9-umfang-desktop");

  // ── Portal, 390 px: Marketing ohne Budgetbefugnis ───────────────────────────
  const portalUrl = `/portal/auftraege/${orderId}/nachtraege/${target.id}`;
  const reuter = await open({ user: MARKETING, viewport: "phone" });
  let response = await go(reuter.page, portalUrl);
  check(response.status() === 200, "Portal (Marketing): Nachtrag ist lesbar");
  let text = await bodyText(reuter.page);
  check(!/480,00|571,20/.test(text), "Portal (Marketing): kein Preis sichtbar");
  check((await reuter.page.locator("button:has-text('Nachtrag bestätigen')").count()) === 0, "Portal (Marketing): keine Schaltfläche zum Bestätigen");
  check((await reuter.page.locator("button:has-text('Ablehnen')").count()) === 0, "Portal (Marketing): keine Schaltfläche zum Ablehnen");
  check(text.includes("Marlene Hofstetter"), "Portal (Marketing): nennt, wer entscheidet");
  await noOverflow(reuter.page, "Portal (Marketing) 390 px");
  out.portalReuter = await shot(reuter.page, "w9-portal-nachtrag-marketing-phone");
  await reuter.close();

  // ── Portal, 390 px: Geschäftsführung bestätigt ──────────────────────────────
  const owner = await open({ user: OWNER, viewport: "phone" });
  await go(owner.page, "/portal");
  check((await owner.page.locator(`a[href$='/nachtraege/${target.id}']`).count()) > 0, "Portal (Geschäftsführung): Startseite führt zum offenen Nachtrag");
  await go(owner.page, portalUrl);
  text = await bodyText(owner.page);
  const lower = text.toLowerCase();
  check(lower.includes("bisher vereinbart") && lower.includes("was hinzukommt") && lower.includes("auswirkung auf den termin"), "Portal: vereinbarter Umfang, Ergänzung und Terminauswirkung stehen untereinander");
  check(/480,00/.test(text) && /571,20/.test(text), "Portal (Geschäftsführung): Preis netto und brutto sichtbar");
  await noOverflow(owner.page, "Portal (Geschäftsführung) 390 px");
  out.portalOwner = await shot(owner.page, "w9-portal-nachtrag-phone");
  await owner.page.locator("input[name=agree]").check();
  await owner.page.locator("button:has-text('Nachtrag bestätigen')").click();
  check(await hasText(owner.page, "Bestätigt am"), "Portal: Bestätigung mit Beleg (wer, wann, wie)");
  await go(owner.page, portalUrl);
  text = await bodyText(owner.page);
  check(text.includes("Bestätigt am") && text.includes("Marlene Hofstetter") && text.includes("Kundenportal"), "Portal: Beleg bleibt nach dem Neuladen stehen");
  check((await owner.page.locator("button:has-text('Nachtrag bestätigen')").count()) === 0, "Portal: ein zweites Bestätigen ist nicht mehr möglich");
  await noOverflow(owner.page, "Portal nach der Bestätigung 390 px");
  out.portalDone = await shot(owner.page, "w9-portal-nachtrag-bestaetigt-phone");
  await owner.close();

  // ── Intern danach: genau einmal Leistung und abrechenbar ───────────────────
  for (const round of ["nach der Bestätigung", "nach erneutem Laden"]) {
    await go(page, umfang);
    const agreed = await page.evaluate((title) => [...document.querySelectorAll("article[id^='leistung-']")].filter((a) => (a.querySelector("h3")?.textContent ?? "").includes(title)).map((a) => a.innerText), targetTitle);
    check(agreed.length === 1, `Umfang ${round}: Nachtrag ist genau einmal vereinbarte Leistung`);
    check((await page.locator("article[id^='leistung-']").count()) === itemsBefore + 1, `Umfang ${round}: eine Leistung mehr als vorher`);
    check(agreed.length === 1 && /480,00/.test(agreed[0]), `Umfang ${round}: 480,00 € beim Nachtrag ausgewiesen`);
  }
  const confirmed = await page.locator(`#nachtrag-${target.id}`).innerText();
  check(confirmed.includes("Bestätigt") && confirmed.includes("Marlene Hofstetter"), "Umfang: Nachtrag zeigt, wer wie bestätigt hat");
  check(!confirmed.includes("In den Auftrag übernehmen"), "Umfang: Übernahme ist bereits geschehen (keine zweite möglich)");
  response = await go(page, `/auftraege/${orderId}/finanzen`);
  if (response.status() === 200) {
    const finance = await bodyText(page);
    check(finance.includes(targetTitle), "Finanzen: Nachtrag erscheint als eigene Position");
  }

  // Den zweiten, noch offenen Nachtrag zurückziehen (nur wenn er nicht für die Abnahme gebraucht wurde).
  if (seeded) {
    await go(page, umfang);
    await page.locator(`#nachtrag-${freshId} button:has-text('Zurückziehen')`).click();
    await page.waitForFunction((id) => document.getElementById(`nachtrag-${id}`)?.textContent.includes("Zurückgezogen"), freshId, { timeout: 15000 }).catch(() => {});
    check((await page.locator(`#nachtrag-${freshId}`).innerText()).includes("Zurückgezogen"), "Angebotener Nachtrag lässt sich zurückziehen");
    const withdrawn = await open({ user: OWNER, viewport: "phone" });
    await go(withdrawn.page, `/portal/auftraege/${orderId}/nachtraege/${freshId}`);
    check((await withdrawn.page.locator("button:has-text('Nachtrag bestätigen')").count()) === 0 && (await bodyText(withdrawn.page)).includes("zurückgezogen"), "Portal: zurückgezogener Nachtrag ist nicht mehr bestätigbar");
    await withdrawn.close();
  }

  // ── Team und Befugnisse ────────────────────────────────────────────────────
  const team = `/auftraege/${orderId}/team`;
  await go(page, team);
  const row = () => page.locator("form", { hasText: "Tobias Reuter" }).first();
  const budget = () => row().locator("input[name=canApproveBudget]");
  const initial = await budget().isChecked();
  await budget().setChecked(!initial);
  await row().locator("button[type=submit]").click();
  check(await hasText(page, "Befugnisse gespeichert."), "Team: Befugnis „Budget“ gespeichert");
  await go(page, team);
  check((await budget().isChecked()) === !initial, "Team: Befugnis bleibt nach dem Neuladen");
  await budget().setChecked(initial);
  await row().locator("button[type=submit]").click();
  await hasText(page, "Befugnisse gespeichert.");
  await go(page, team);
  check((await budget().isChecked()) === initial, "Team: Befugnis zurückgestellt");
  out.teamDesktop = await shot(page, "w9-team-desktop");

  // ── Abschluss: Prüfung, Übergabe, Wiedervorlage ────────────────────────────
  const closing = `/auftraege/${orderId}/abschluss`;
  await go(page, closing);
  text = await bodyText(page);
  check(text.includes("Der Auftrag kann noch nicht abgeschlossen werden.") && text.includes("Laufende Betreuung"), "Abschluss: laufende Betreuung verhindert den Abschluss – mit Begründung, ohne tote Schaltfläche");
  check((await page.locator("main button:has-text('Auftrag abschließen')").count()) === 0, "Abschluss: keine Schaltfläche, solange etwas den Abschluss verhindert");
  const suggest = page.locator("main button:has-text('übernehmen')").first();
  if (await suggest.count()) {
    await suggest.click();
    check(await hasText(page, "übernommen."), "Abschluss: Vorschläge für die Übergabe übernommen");
    await page.waitForLoadState("networkidle");
  }
  await go(page, closing);
  const toggle = page.locator("#uebergabe button[aria-label$='als erledigt markieren']").first();
  if (await toggle.count()) {
    await toggle.click();
    check(await hasText(page, "erledigt, noch nicht mitgeteilt"), "Abschluss: Punkt der Übergabe als erledigt markiert");
  }
  await page.locator("#folgeauftrag [name=note]").fill(`Pflegevertrag ansprechen (${stamp})`);
  await page.locator("#folgeauftrag button[type=submit]").click();
  check(await hasText(page, "Wiedervorlage am"), "Abschluss: Wiedervorlage für den Folgeauftrag geplant");
  await go(page, closing);
  out.abschlussDesktop = await shot(page, "w9-abschluss-desktop");

  // ── Auftragsassistent ──────────────────────────────────────────────────────
  const orderTitle = `Website Hotel Seeblick ${stamp}`;
  await createOrder(page, {
    customer: "Hotel Seeblick",
    title: orderTitle,
    pick: async (p) => {
      const pkg = await p.locator("#paket option").evaluateAll((options) => options.find((o) => o.textContent.includes("Website und Google Ads"))?.value ?? "");
      await p.selectOption("#paket", pkg);
      await p.waitForURL(/[?&]l=/, { timeout: 15000 });
    },
  });
  text = await bodyText(page);
  check(text.includes("Vorschau der Akte") && text.includes("Launch") && text.includes("Aufgaben ansehen"), "Assistent: Vorschau zeigt Meilensteine und Aufgaben");
  check(/gestellt werden sie nur einmal|gestellt wird sie nur einmal/.test(text), "Assistent: gemeinsame Fragen werden nur einmal gestellt");
  check(text.includes("Anzahlung 30 %") && text.includes("Kein Honorar der Agentur"), "Assistent: Zahlungsmeilensteine und Werbebudget getrennt");
  await page.locator("#zp-abschluss").check();
  await page.waitForURL(/zp=abschluss/, { timeout: 15000 });
  await page.waitForFunction(() => !document.getElementById("vorschau").innerText.includes("Anzahlung"), null, { timeout: 15000 }).catch(() => {});
  const preview = await page.locator("#vorschau").innerText();
  check(!preview.includes("Anzahlung") && preview.includes("bei Abschluss"), "Assistent: geänderter Zahlungsplan wirkt in der Vorschau");
  await page.locator("#zp-vorgabe").check();
  await page.waitForURL((u) => !u.search.includes("zp=abschluss"), { timeout: 15000 });
  await page.waitForLoadState("networkidle");
  await page.fill("input[name=title]", orderTitle);
  out.assistentDesktop = await shot(page, "w9-assistent-desktop");
  const assistantUrl = page.url();
  await page.locator("button:has-text('Auftrag anlegen')").click();
  await page.waitForURL((u) => /^\/auftraege\/(?!neu)[^/]+$/.test(u.pathname), { timeout: 30000 });
  await page.waitForLoadState("networkidle");
  const newOrderId = new URL(page.url()).pathname.split("/")[2];
  check((await bodyText(page)).includes(orderTitle), "Assistent: neue Akte angelegt und geöffnet");
  await go(page, `/auftraege/${newOrderId}/umfang`);
  text = await bodyText(page);
  check(text.includes("Website mit sechs Unterseiten") && text.includes("Google Ads Betreuung") && text.includes("Website-Projekt"), "Neue Akte: Leistungen mit der verwendeten Vorlage und Fassung");
  await go(page, `/auftraege/${newOrderId}/aufgaben`);
  check((await bodyText(page)).length > 400, "Neue Akte: Aufgaben sind angelegt");

  // Kleiner Auftrag ohne Vertrag: abschließen und – ein zweiter – stornieren.
  const single = async (title) => {
    await createOrder(page, {
      customer: "Hotel Seeblick",
      title,
      pick: async (p) => {
        await p.locator("label[for^='l-']", { has: p.locator("span", { hasText: /^Beratung$/ }) }).click();
        await p.waitForURL(/[?&]l=/, { timeout: 15000 });
      },
    });
    await page.locator("button:has-text('Auftrag anlegen')").click();
    await page.waitForURL((u) => /^\/auftraege\/(?!neu)[^/]+$/.test(u.pathname), { timeout: 30000 });
    await page.waitForLoadState("networkidle");
    return new URL(page.url()).pathname.split("/")[2];
  };
  const closeId = await single(`Beratung Abschluss ${stamp}`);
  await go(page, `/auftraege/${closeId}/abschluss`);
  check((await bodyText(page)).includes("Nichts verhindert den Abschluss."), "Abschluss: Auftrag ohne offene Punkte ist abschließbar");
  let d = await dialog(page, "Auftrag abschließen");
  await d.locator("[name=summary]").fill("Beratungstermin durchgeführt, Protokoll übergeben.");
  await d.locator("[name=confirm]").check();
  await d.locator("button[type=submit]").click();
  check(await hasText(page, "Abgeschlossen am"), "Abschluss: Auftrag bewusst abgeschlossen (Vermerk und Bestätigung)");
  await go(page, `/auftraege/${closeId}/abschluss`);
  text = await bodyText(page);
  check(text.includes("Abgeschlossen am") && text.includes("Beratungstermin durchgeführt"), "Abschluss: Vermerk steht in der Akte");
  check((await page.locator("main button:has-text('Auftrag stornieren')").count()) === 0, "Abschluss: abgeschlossener Auftrag lässt sich nicht stornieren");

  const cancelId = await single(`Beratung Storno ${stamp}`);
  await go(page, `/auftraege/${cancelId}/abschluss`);
  d = await dialog(page, "Auftrag stornieren");
  await d.locator("button[type=submit]").click();
  await page.waitForTimeout(300);
  check((await page.locator("dialog.dialog[open]").count()) === 1, "Stornieren: ohne Grund wird nichts gesendet");
  await d.locator("[name=reason]").fill("Kunde hat den Termin abgesagt.");
  await d.locator("[name=confirm]").check();
  await d.locator("button[type=submit]").click();
  check(await hasText(page, "Storniert am"), "Stornieren: Auftrag mit Begründung storniert");
  check((await bodyText(page)).includes("Kunde hat den Termin abgesagt."), "Stornieren: Grund steht in der Akte");
  await lead.close();

  // ── Smartphone: interne Ansichten ohne Überlauf ────────────────────────────
  const phone = await staff(LEAD, "phone");
  for (const [name, url] of [
    ["Umfang", umfang],
    ["Nachtrag anlegen", `${umfang}?nachtrag=neu`],
    ["Team", team],
    ["Abschluss", closing],
    ["Assistent", assistantUrl.replace(/^https?:\/\/[^/]+/, "")],
  ]) {
    await go(phone.page, url);
    await noOverflow(phone.page, `${name} 390 px`);
    await shot(phone.page, `w9-${name.toLowerCase().replace(/[^a-z]+/g, "-")}-phone`);
  }
  await phone.close();

  // ── Rechte: Mitarbeit ohne Auftragsverwaltung und Finanzen, Freelancer ─────
  const member = await open({ user: STAFF });
  await go(member.page, umfang);
  text = await bodyText(member.page);
  check((await member.page.locator("a:has-text('Nachtrag anlegen'), button:has-text('Bestätigung dokumentieren'), button:has-text('Leistung abnehmen')").count()) === 0, "Mitarbeit: Umfang ohne Aktionen");
  check(!/\d,\d\d\s?€/.test(text), "Mitarbeit: Umfang ohne Beträge");
  response = await go(member.page, `${umfang}?nachtrag=neu`);
  check((await member.page.locator("#nachtrag-neu form").count()) === 0, "Mitarbeit: kein Formular für Nachträge über die Adresse");
  await go(member.page, team);
  check((await member.page.locator("main button[type=submit]").count()) === 0, "Mitarbeit: Team nur lesbar");
  await go(member.page, closing);
  check((await member.page.locator("main button[type=submit], main button:has-text('Auftrag abschließen'), main button:has-text('Auftrag stornieren'), main button:has-text('Punkt hinzufügen'), main button:has-text('übernehmen')").count()) === 0, "Mitarbeit: Abschluss nur lesbar");
  check(!/\d,\d\d\s?€/.test(await bodyText(member.page)), "Mitarbeit: Abschluss ohne Beträge");
  response = await go(member.page, "/auftraege/neu");
  check(response.status() === 403, "Mitarbeit: Auftragsassistent gesperrt (403)");
  check((await member.page.locator("a[href='/auftraege/neu']").count()) === 0, "Mitarbeit: kein Verweis auf den Assistenten");
  await member.close();

  const free = await open({ user: FREELANCER });
  response = await go(free.page, closing);
  check(response.status() === 403, "Freelancer: Abschluss gesperrt (403)");
  response = await go(free.page, `/auftraege/${newOrderId}/umfang`);
  check(response.status() === 404, "Freelancer: fremder Auftrag nicht vorhanden (404)");
  await free.close();

  const customer = await open({ user: MARKETING, viewport: "phone" });
  response = await go(customer.page, umfang);
  check(response.status() !== 200 || !customer.page.url().includes("/auftraege/"), "Kunde: interne Umfangsseite nicht erreichbar");
  await customer.close();

  console.log("\nBilder:");
  for (const file of Object.values(out)) console.log("  " + file);
  if (failures.length) {
    console.log(`\n${failures.length} Prüfung(en) fehlgeschlagen:`);
    for (const f of failures) console.log("  - " + f);
    process.exit(1);
  }
  console.log("\nAlle Prüfungen bestanden.");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
