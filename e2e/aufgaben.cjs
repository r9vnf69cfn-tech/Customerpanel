// Aufgaben und Terminverschiebung in der Auftragsakte.
//   E2E_BASE=http://localhost:3000 node e2e/aufgaben.cjs
// Spielt den Ablauf über die Oberfläche durch: zwei Aufgaben anlegen, abhängig machen, blockierten
// Start bestätigen, Kreis abweisen, Termin mit Vorschau verschieben und übernehmen, Board per
// Tastatur und Maus, Checkliste, Zeit, Meilenstein erreichen und wieder öffnen – danach die Sicht
// der Buchhaltung (ohne „Aufgaben verwalten“) und des Freelancers sowie alle Ansichten bei 390 px.
// Bilder landen in E2E_OUT (Standard e2e/.artifacts) als aufgaben-*.png.
// Die Prüfung verändert die Demodaten des Auftrags: Sie legt zwei Aufgaben an (eine wird gelöscht,
// eine entfällt mit 30 Minuten gebuchter Zeit) und hinterlässt Einträge im Verlauf.
// `npm run db:seed` stellt den Ausgangsstand wieder her.
const { open, go, shot, overflowX, BASE } = require("./lib.cjs");

const ORDER_NUMBER = process.env.E2E_ORDER || "AU-2026-0002";
const failures = [];
const check = (ok, text) => {
  console.log(`${ok ? "ok  " : "FEHL"} ${text}`);
  if (!ok) failures.push(text);
};

const iso = (date) => date.toISOString().slice(0, 10);
/** Tag in n Werktagen (nur Wochenenden übersprungen – Feiertage rechnet der Server). */
function workday(n) {
  const date = new Date(Date.UTC(new Date().getFullYear(), new Date().getMonth(), new Date().getDate()));
  let left = n;
  while (left > 0) {
    date.setUTCDate(date.getUTCDate() + 1);
    if (date.getUTCDay() !== 0 && date.getUTCDay() !== 6) left--;
  }
  return date;
}
const german = (isoDay) => `${isoDay.slice(8, 10)}.${isoDay.slice(5, 7)}.${isoDay.slice(0, 4)}`;

async function findOrder(page) {
  await go(page, "/auftraege");
  const rows = await page.$$eval("main a[href^='/auftraege/']", (links) => links.map((a) => [a.getAttribute("href"), a.textContent || ""]));
  const hit = rows.find(([href, text]) => /^\/auftraege\/[^/]+$/.test(href) && text.includes(ORDER_NUMBER));
  return hit ? hit[0] : null;
}

/** Klickt etwas an, das eine Rückfrage (confirm) auslöst, und beantwortet sie. Liefert deren Text. */
async function withConfirm(page, accept, action) {
  let message = null;
  const handler = async (dialog) => {
    message = dialog.message();
    if (accept) await dialog.accept();
    else await dialog.dismiss();
  };
  page.once("dialog", handler);
  await action();
  await page.waitForTimeout(700);
  page.off("dialog", handler);
  return message;
}

/** Wartet, bis read() den erwarteten Wert liefert. */
async function until(read, want, timeout = 15000) {
  const end = Date.now() + timeout;
  for (;;) {
    if ((await read()) === want) return true;
    if (Date.now() > end) return false;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

const detail = (page) => page.locator("article[id^='aufgabe-']");
/** Zeile der Liste bzw. Karte im Board zu genau diesem Titel (nicht die, die nur auf ihn wartet). */
const row = (page, title) => page.locator(`li[id^='zeile-']:has(a:text-is("${title}"))`);
const card = (page, title) => page.locator(`article[id^='zeile-']:has(a:text-is("${title}"))`);
const openTask = async (page, title) => {
  await row(page, title).locator(`a:text-is("${title}")`).click();
  await page.waitForFunction((t) => document.querySelector("article[id^='aufgabe-'] h2")?.textContent?.includes(t), title, { timeout: 15000 });
};

(async () => {
  const stamp = Date.now().toString(36);
  const titleA = `Texte gegenlesen ${stamp}`;
  const titleB = `Texte einpflegen ${stamp}`;

  // ── Projektleitung: der ganze Ablauf ──────────────────────────────────
  const lead = await open({ user: "projektleitung@shield-digital.example" });
  const page = lead.page;
  const orderHref = await findOrder(page);
  check(!!orderHref, `Auftrag ${ORDER_NUMBER} gefunden`);
  if (!orderHref) throw new Error("Ohne Auftrag keine Prüfung.");
  const base = `${orderHref}/aufgaben`;

  await go(page, base);
  check((await page.locator("li[id^='zeile-']").count()) > 0, "Liste zeigt Aufgaben, nach Meilenstein gegliedert");
  check((await page.locator("aside[aria-label='Meilensteine und Termine'] ol li").count()) > 0, "Randspalte zeigt die Meilensteine");
  check((await overflowX(page)).length === 0, "Liste läuft bei 1440 px nicht über");
  await shot(page, "aufgaben-liste-desktop");

  await go(page, `${base}?ansicht=board`);
  check((await page.locator("section[data-spalte]").count()) === 4, "Board zeigt vier Spalten");
  check((await overflowX(page)).length === 0, "Board läuft bei 1440 px nicht über");
  await shot(page, "aufgaben-board-desktop");

  await go(page, `${base}?ansicht=kalender`);
  check((await page.locator("ol.grid-cols-7 > li").count()) >= 28, "Kalender zeigt das Monatsraster");
  check((await overflowX(page)).length === 0, "Kalender läuft bei 1440 px nicht über");
  await shot(page, "aufgaben-kalender-desktop");

  // Zwei Aufgaben hintereinander anlegen; die zweite braucht die erste.
  await go(page, base);
  await page.click("main button:has-text('Aufgabe anlegen')");
  const dialog = page.locator("dialog.dialog[open]");
  await dialog.waitFor();
  await dialog.locator("[name=title]").fill(titleA);
  await dialog.locator("[name=dueDate]").fill(iso(workday(6)));
  await dialog.locator("[name=estimate]").fill("1,5");
  await dialog.locator("[name=assigneeId]").selectOption({ label: "Jonas Meier" });
  await dialog.locator("button[type=submit]:has-text('Anlegen und weitere erfassen')").click();
  await dialog.locator("text=in diesem Durchgang angelegt").waitFor({ timeout: 15000 });
  check((await dialog.locator("[name=title]").inputValue()) === "", "Nach „Anlegen und weitere erfassen“ bleibt der Dialog offen und leer");
  await dialog.locator(`select[name=dependsOnId] option:has-text("${titleA}")`).waitFor({ state: "attached", timeout: 15000 });
  await dialog.locator("[name=title]").fill(titleB);
  await dialog.locator("[name=dueDate]").fill(iso(workday(8)));
  await dialog.locator("[name=assigneeId]").selectOption({ label: "Jonas Meier" });
  await dialog.locator("select[name=dependsOnId]").selectOption({ label: titleA });
  await dialog.locator("[name=checklist]").fill("Startseite\nLeistungen");
  await dialog.locator("button[type=submit]:has-text('Aufgabe anlegen')").click();
  await dialog.waitFor({ state: "detached", timeout: 15000 });
  await row(page, titleB).waitFor({ timeout: 15000 });
  check((await row(page, titleB).textContent()).includes(`Wartet auf: ${titleA}`), "Die abhängige Aufgabe zeigt in der Liste, worauf sie wartet");

  // Blockierter Start: Der Server nennt den Grund; erst die Bestätigung beginnt die Aufgabe.
  await openTask(page, titleB);
  check((await detail(page).textContent()).includes("Braucht vorher") && (await detail(page).locator(`a:has-text("${titleA}")`).count()) > 0, "Akte der Aufgabe nennt den Vorgänger");
  const refused = await withConfirm(page, false, () => detail(page).locator("button:has-text('Beginnen')").click());
  check(!!refused && refused.includes(titleA), "Beginnen fragt nach und nennt den offenen Vorgänger");
  check((await detail(page).locator(".state").first().textContent()).includes("Offen"), "Ohne Bestätigung bleibt die Aufgabe offen");
  await withConfirm(page, true, () => detail(page).locator("button:has-text('Beginnen')").click());
  await detail(page).locator(".state:has-text('In Arbeit')").waitFor({ timeout: 15000 });
  check(true, "Mit Bestätigung beginnt die Aufgabe trotz offener Voraussetzung");

  // Kreis: Der Vorgänger kann nicht seinerseits von der Aufgabe abhängen.
  await detail(page).locator(`a:has-text("${titleA}")`).first().click();
  await page.waitForFunction((t) => document.querySelector("article[id^='aufgabe-'] h2")?.textContent?.includes(t), titleA, { timeout: 15000 });
  await detail(page).locator("select[name=dependsOnId]").selectOption({ label: titleB });
  await detail(page).locator("button:has-text('Abhängig machen')").click();
  await page.locator("[role=status] :text('Kreis')").first().waitFor({ timeout: 15000 });
  check(true, "Ein Kreis aus Abhängigkeiten wird abgewiesen");

  // Termin verschieben: erst Vorschau, dann übernehmen.
  const aId = (await detail(page).getAttribute("id")).replace("aufgabe-", "");
  await detail(page).locator("a:has-text('Termin verschieben')").click();
  await page.waitForURL((u) => u.searchParams.get("verschieben") === `a-${aId}`, { timeout: 15000 });
  check((await page.locator("main").textContent()).includes("Wählen Sie den neuen Termin"), "Verschiebung beginnt mit der Eingabe, ohne etwas zu ändern");
  await page.locator("input[aria-labelledby='verschiebung-werktage']").fill("3");
  await page.locator("text=Vorschau – noch ist nichts geändert").waitFor({ timeout: 15000 });
  const rows = await page.$$eval("ul[aria-label='Aufgaben mit neuem Termin'] > li", (items) =>
    items.map((li) => {
      const times = li.querySelectorAll("time");
      return { title: (li.querySelector("a")?.textContent || "").trim(), from: (times[0]?.textContent || "").trim(), to: (times[1]?.textContent || "").trim() };
    }),
  );
  const previewA = rows.find((r) => r.title === titleA);
  const previewB = rows.find((r) => r.title === titleB);
  check(!!previewA && !!previewB, "Vorschau nennt die Aufgabe und die davon abhängige");
  check(!!previewA && previewA.from === german(iso(workday(6))) && previewA.to !== previewA.from, `Vorschau zeigt alt → neu (${previewA ? `${previewA.from} → ${previewA.to}` : "–"})`);
  check((await page.locator("section:has(h2:has-text('Personen'))").count()) === 1 && (await page.locator("section:has(h2:has-text('Personen'))").textContent()).includes("Jonas Meier"), "Vorschau zeigt die Auslastung der betroffenen Person");
  check((await page.locator("h2:has-text('Kundentermine')").count()) === 1 && (await page.locator("h2:has-text('Geplante Abrechnung')").count()) === 1, "Vorschau führt Kundentermine und geplante Abrechnung auf");
  await shot(page, "aufgaben-verschiebung-desktop");
  // Solange nichts übernommen ist, steht in einer zweiten Ansicht noch die alte Frist.
  const second = await lead.context.newPage();
  await go(second, `${base}?aufgabe=${aId}`);
  check((await second.locator("article[id^='aufgabe-'] dl").textContent()).includes(previewA ? previewA.from : "?"), "Die Vorschau ändert nichts: Die Frist ist unverändert");
  await second.close();
  // Ohne Grund wird nicht übernommen.
  await page.click("button[type=submit]:has-text('Verschiebung übernehmen')");
  await page.locator("[name=reason][aria-invalid=true]").waitFor({ timeout: 15000 });
  check(true, "Ohne Grund wird die Verschiebung nicht übernommen");
  await page.locator("[name=reason]").fill(`Prüfung ${stamp}: Texte kommen später`);
  await page.click("button[type=submit]:has-text('Verschiebung übernehmen')");
  await page.waitForURL((u) => !u.searchParams.has("verschieben"), { timeout: 20000 });
  await page.waitForFunction((t) => document.querySelector("article[id^='aufgabe-'] h2")?.textContent?.includes(t), titleA, { timeout: 15000 });
  check((await detail(page).locator("dl").textContent()).includes(previewA ? previewA.to : "?"), "Nach dem Übernehmen trägt die Aufgabe die neue Frist");
  await detail(page).locator(`a:has-text("${titleB}")`).first().click();
  await page.waitForFunction((t) => document.querySelector("article[id^='aufgabe-'] h2")?.textContent?.includes(t), titleB, { timeout: 15000 });
  check((await detail(page).locator("dl").textContent()).includes(previewB ? previewB.to : "?"), "Die abhängige Aufgabe ist mitgewandert");
  await go(page, orderHref);
  check((await page.locator("main").textContent()).includes(`Termine verschoben: ${titleA}`), "Die Verschiebung steht im Verlauf des Auftrags");

  // Board: per Tastatur über das Menü, danach mit der Maus ziehen.
  await go(page, `${base}?ansicht=board`);
  await card(page, titleA).locator("button[aria-haspopup=menu]").focus();
  await page.keyboard.press("Enter");
  await page.locator("[role=menu] [role=menuitem]").first().waitFor();
  const firstTarget = (await page.locator("[role=menu] [role=menuitem]").first().textContent()).trim();
  await page.keyboard.press("Enter");
  await page.locator(`section[data-spalte=DOING] article:has(a:text-is("${titleA}"))`).waitFor({ timeout: 15000 });
  check(firstTarget === "In Arbeit", "Board: Karte per Tastatur über „Verschieben nach“ in „In Arbeit“ bewegt");
  await page.dragAndDrop(`article[id^='zeile-']:has(a:text-is("${titleA}"))`, "section[data-spalte=REVIEW] ul");
  await page.locator(`section[data-spalte=REVIEW] article:has(a:text-is("${titleA}"))`).waitFor({ timeout: 15000 });
  check(true, "Board: Karte mit der Maus nach „In Prüfung“ gezogen");
  await shot(page, "aufgaben-board-bewegt-desktop");

  // Checkliste und Zeit direkt an der Aufgabe.
  await card(page, titleA).locator("a").first().click();
  await page.waitForFunction((t) => document.querySelector("article[id^='aufgabe-'] h2")?.textContent?.includes(t), titleA, { timeout: 15000 });
  await detail(page).locator("input[name=text]").fill(`Rechtschreibung ${stamp}`);
  await detail(page).locator("button:has-text('Hinzufügen')").click();
  await detail(page).locator(`li:has-text("Rechtschreibung ${stamp}") input[type=checkbox]`).waitFor({ timeout: 15000 });
  await detail(page).locator(`li:has-text("Rechtschreibung ${stamp}") input[type=checkbox]`).check();
  await detail(page).locator("text=1 von 1").waitFor({ timeout: 15000 });
  check(true, "Checkliste: Punkt hinzugefügt und abgehakt");
  await detail(page).locator("button:has-text('Zeit buchen')").click();
  const timeDialog = page.locator("dialog.dialog[open]");
  await timeDialog.locator("[name=minutes]").fill("0:30");
  await timeDialog.locator("[name=description]").fill(`Korrekturlauf ${stamp}`);
  await timeDialog.locator("button[type=submit]:has-text('Zeit buchen')").click();
  await timeDialog.waitFor({ state: "detached", timeout: 15000 });
  await detail(page).locator(`text=Korrekturlauf ${stamp}`).waitFor({ timeout: 15000 });
  check((await detail(page).textContent()).includes("0:30 Std."), "Zeit direkt auf die Aufgabe gebucht");
  await shot(page, "aufgaben-aufgabe-desktop", { fullPage: false });

  // Gleichzeitige Bearbeitung: Ein älterer Stand überschreibt den neueren nicht.
  const other = await lead.context.newPage();
  await go(other, `${base}?aufgabe=${aId}`);
  await other.locator("article[id^='aufgabe-'] button:has-text('Bearbeiten')").click();
  await other.locator("dialog.dialog[open] [name=title]").waitFor();
  await detail(page).locator("button:has-text('Bearbeiten')").click();
  await page.locator("dialog.dialog[open] [name=estimate]").fill("2");
  await page.locator("dialog.dialog[open] button[type=submit]").click();
  await page.locator("dialog.dialog[open]").waitFor({ state: "detached", timeout: 15000 });
  await other.locator("dialog.dialog[open] [name=description]").fill("Älterer Stand");
  await other.locator("dialog.dialog[open] button[type=submit]").click();
  await other.locator("dialog.dialog[open] [role=alert]:has-text('Gleichzeitige Bearbeitung')").waitFor({ timeout: 15000 });
  check(true, "Speichern eines veralteten Formulars meldet den Konflikt, statt zu überschreiben");
  await other.close();

  // Meilenstein erreichen (mit offenen Aufgaben nur nach Rückfrage) und wieder öffnen. Genommen wird
  // ein interner Meilenstein, damit im Verlauf des Kunden nichts erscheint.
  await go(page, base);
  const rail = page.locator("aside[aria-label='Meilensteine und Termine']");
  const reach = rail.locator("button:has-text('Meilenstein erreicht')");
  const plannedBefore = await reach.count();
  const internal = rail.locator("ol").first().locator("> li", { hasText: "· intern" }).first();
  if ((await internal.count()) === 0) {
    console.log("--   Kein interner Meilenstein geplant – „erreicht“ und „wieder öffnen“ übersprungen");
  } else {
    const name = (await internal.locator("a").first().textContent()).trim();
    const progress = /(\d+) von (\d+)\s+Aufgaben erledigt/.exec(await internal.textContent());
    const hasOpen = !!progress && Number(progress[1]) < Number(progress[2]);
    const asked = await withConfirm(page, true, () => internal.locator("button:has-text('Meilenstein erreicht')").click());
    check(await until(() => reach.count(), plannedBefore - 1), `Meilenstein „${name}“ als erreicht markiert`);
    if (hasOpen) check(!!asked && asked.includes("noch offen"), "„Meilenstein erreicht“ fragt nach und nennt die offenen Aufgaben");
    await rail.locator("details summary").click();
    await withConfirm(page, true, () => rail.locator("details li", { hasText: name }).locator("button:has-text('wieder öffnen')").click());
    check(await until(() => reach.count(), plannedBefore), "Meilenstein wieder geöffnet");
  }

  // Aufräumen über die Oberfläche: abhängige Aufgabe löschen, die mit Zeit entfällt.
  await openTask(page, titleB);
  await withConfirm(page, true, () => detail(page).locator("button:has-text('Aufgabe löschen')").click());
  await page.waitForURL((u) => !u.searchParams.has("aufgabe"), { timeout: 15000 });
  check((await row(page, titleB).count()) === 0, "Von Hand angelegte Aufgabe gelöscht, zurück in der Liste");
  await openTask(page, titleA);
  check((await detail(page).locator("button:has-text('Aufgabe löschen')").count()) === 0, "Eine Aufgabe mit gebuchter Zeit lässt sich nicht löschen");
  await withConfirm(page, true, () => detail(page).locator("button:has-text('Aufgabe entfällt')").click());
  await detail(page).locator(".state:has-text('Entfallen')").waitFor({ timeout: 15000 });
  check(true, "Aufgabe mit gebuchter Zeit entfällt und bleibt erhalten");
  check(lead.errors.length === 0, `Keine Browserfehler (${lead.errors.slice(0, 2).join(" | ")})`);
  await lead.close();

  // ── Buchhaltung: sieht alles, verwaltet keine Aufgaben ─────────────────
  const accounting = await open({ user: "buchhaltung@shield-digital.example" });
  await go(accounting.page, base);
  check((await accounting.page.locator("main button:has-text('Aufgabe anlegen')").count()) === 0, "Buchhaltung: kein „Aufgabe anlegen“");
  const checks = accounting.page.locator("li[id^='zeile-'] [role=checkbox]");
  check((await checks.count()) > 0 && (await accounting.page.locator("li[id^='zeile-'] [role=checkbox]:not([aria-disabled=true])").count()) === 0, "Buchhaltung: fremde Aufgaben lassen sich nicht abhaken");
  check((await accounting.page.locator("aside button:has-text('Meilenstein erreicht')").count()) === 0, "Buchhaltung: keine Meilenstein-Aktionen");
  await accounting.page.locator("li[id^='zeile-'] a").first().click();
  await accounting.page.locator("article[id^='aufgabe-']").waitFor({ timeout: 15000 });
  const sheet = accounting.page.locator("article[id^='aufgabe-']");
  check((await sheet.locator("button:has-text('Bearbeiten')").count()) === 0 && (await sheet.locator("button:has-text('Beginnen')").count()) === 0 && (await sheet.locator("a:has-text('Termin verschieben')").count()) === 0, "Buchhaltung: Akte ohne Bearbeiten, Beginnen, Verschieben");
  check((await sheet.locator("button:has-text('Zeit buchen')").count()) === 1, "Buchhaltung: Zeit buchen bleibt möglich");
  await shot(accounting.page, "aufgaben-buchhaltung-desktop", { fullPage: false });
  const taskId = (await sheet.getAttribute("id")).replace("aufgabe-", "");
  const forbidden = await accounting.page.goto(`${BASE}${base}?verschieben=a-${taskId}&tage=2`);
  check(forbidden.status() === 403, `Buchhaltung: Vorschau der Verschiebung ist gesperrt (${forbidden.status()})`);
  await accounting.close();

  // ── Freelancer: nur der eigene Auftrag, nur die eigene Aufgabe ─────────
  const free = await open({ user: "freelancer@shield-digital.example" });
  await go(free.page, "/auftraege");
  const visible = await free.page.$$eval("main a[href^='/auftraege/']", (links) => [...new Set(links.map((a) => a.getAttribute("href")).filter((h) => /^\/auftraege\/[^/]+$/.test(h)))]);
  check(visible.length === 1 && visible[0] === orderHref, `Freelancer sieht genau seinen Auftrag (${visible.length})`);
  await go(free.page, base);
  check((await free.page.locator("main button:has-text('Aufgabe anlegen')").count()) === 0, "Freelancer: kein „Aufgabe anlegen“");
  const own = await free.page.locator("li[id^='zeile-'] [role=checkbox]:not([aria-disabled=true])").count();
  const foreign = await free.page.locator("li[id^='zeile-'] [role=checkbox][aria-disabled=true]").count();
  check(own >= 1 && foreign >= 1, `Freelancer: eigene Aufgaben änderbar (${own}), fremde nicht (${foreign})`);
  await shot(free.page, "aufgaben-freelancer-desktop");
  const lists = await open({ user: "inhaberin@shield-digital.example" });
  await go(lists.page, "/auftraege");
  const all = await lists.page.$$eval("main a[href^='/auftraege/']", (links) => [...new Set(links.map((a) => a.getAttribute("href")).filter((h) => /^\/auftraege\/[^/]+$/.test(h)))]);
  await lists.close();
  const foreignOrder = all.find((href) => href !== orderHref);
  if (foreignOrder) {
    const response = await free.page.goto(`${BASE}${foreignOrder}/aufgaben`);
    check(response.status() === 404, `Freelancer: Aufgaben eines fremden Auftrags sind nicht erreichbar (${response.status()})`);
  }
  await free.close();

  // ── Smartphone: alle Ansichten ohne waagerechtes Scrollen ──────────────
  const phone = await open({ user: "projektleitung@shield-digital.example", viewport: "phone" });
  for (const [name, url] of [["liste", base], ["board", `${base}?ansicht=board`], ["kalender", `${base}?ansicht=kalender`]]) {
    await go(phone.page, url);
    const overflow = await overflowX(phone.page);
    check(overflow.length === 0, `Smartphone: ${name} ohne waagerechtes Scrollen${overflow.length ? ` (${overflow[0]})` : ""}`);
    await shot(phone.page, `aufgaben-${name}-phone`);
  }
  check((await phone.page.locator("ol.grid-cols-7").isVisible()) === false, "Smartphone: Kalender als Tagesliste statt Raster");
  await go(phone.page, base);
  await phone.page.locator("li[id^='zeile-'] a").first().click();
  await phone.page.locator("article[id^='aufgabe-']").waitFor({ timeout: 15000 });
  check((await phone.page.locator("li[id^='zeile-']").first().isVisible()) === false, "Smartphone: Die geöffnete Aufgabe steht an Stelle der Liste");
  check((await overflowX(phone.page)).length === 0, "Smartphone: Aufgabe ohne waagerechtes Scrollen");
  await shot(phone.page, "aufgaben-aufgabe-phone");
  const openId = (await phone.page.locator("article[id^='aufgabe-']").getAttribute("id")).replace("aufgabe-", "");
  await go(phone.page, `${base}?verschieben=a-${openId}&tage=3`);
  check((await overflowX(phone.page)).length === 0, "Smartphone: Vorschau der Verschiebung ohne waagerechtes Scrollen");
  await shot(phone.page, "aufgaben-verschiebung-phone");
  check(phone.errors.length === 0, `Keine Browserfehler am Smartphone (${phone.errors.slice(0, 2).join(" | ")})`);
  await phone.close();

  console.log(failures.length ? `\n${failures.length} Prüfung(en) fehlgeschlagen.` : "\nAufgaben: alle Prüfungen bestanden.");
  process.exit(failures.length ? 1 : 0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
